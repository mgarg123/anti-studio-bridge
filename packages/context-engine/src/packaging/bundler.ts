import crypto from 'node:crypto';
import {
  type ContextFileEntry,
  type ContextManifest,
  type TaskType,
  redactSensitiveText,
} from '@anti-studio-bridge/shared';
import { buildDependencyGraph } from '../dependency/dependency-graph.js';
import { formatNumberedLines, sliceLargeSourceFile } from '../dependency/ts-ast.js';
import { type RankedFile, extractKeywords, rankFiles } from '../discovery/ranker.js';
import { PathFilter, loadExclusionsConfig, normalizeRelPath } from '../filtering/exclusions.js';
import { RepositoryScanner } from '../scanner/repo-scanner.js';

export interface BuildContextBundleInput {
  repositoryRoot: string;
  taskDescription: string;
  taskType: TaskType;
  includedFiles?: string[];
  excludedFiles?: string[];
  budgetTokens: number;
  configDir?: string;
  maxFilesInBundle?: number;
  sliceLargeFiles?: boolean;
  strictIncludedOnly?: boolean;
  deltaOnly?: boolean;
  previousFileHashes?: Map<string, string>;
}

export interface ContextBundleResult {
  promptText: string;
  manifest: ContextManifest;
  summaryMarkdown: string;
}

const DEFAULT_MAX_FILES_IN_BUNDLE = 35;

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function formatNumberedContent(content: string): string {
  return formatNumberedLines(content.split(/\r?\n/));
}

export class ContextEngine {
  public buildBundle(input: BuildContextBundleInput): ContextBundleResult {
    const exclusions = loadExclusionsConfig(input.configDir);
    const filter = new PathFilter(
      input.repositoryRoot,
      exclusions,
      input.excludedFiles ?? [],
    );
    const scanner = new RepositoryScanner(input.repositoryRoot, filter);
    const scanResult = scanner.scan({
      includedFiles: input.includedFiles,
    });

    const warnings = [...scanResult.warnings];
    const graph = buildDependencyGraph(scanResult.files);
    const ranked = rankFiles({
      files: scanResult.files,
      graph,
      taskDescription: input.taskDescription,
      taskType: input.taskType,
      includedFiles: input.includedFiles,
    });

    const keywords = extractKeywords(input.taskDescription);
    const explicitSet = new Set((input.includedFiles ?? []).map((p) => normalizeRelPath(p)));
    const allowSlicing = input.sliceLargeFiles ?? true;

    const maxFiles = input.maxFilesInBundle ?? DEFAULT_MAX_FILES_IN_BUNDLE;
    const basePromptHeader = buildPromptPreamble(input.taskType, input.taskDescription);
    const preambleTokens = estimateTokens(basePromptHeader);
    const remainingBudget = Math.max(256, input.budgetTokens - preambleTokens - 120);

    const relevantCandidates = ranked.filter((r) => r.score >= 12);
    let candidatePool: RankedFile[];
    if (input.deltaOnly && input.previousFileHashes) {
      candidatePool =
        explicitSet.size > 0
          ? ranked.filter((r) => explicitSet.has(r.file.relativePath))
          : ranked.filter((r) => input.previousFileHashes!.has(r.file.relativePath));
    } else if (input.strictIncludedOnly && explicitSet.size > 0) {
      candidatePool = ranked.filter((r) => explicitSet.has(r.file.relativePath));
    } else {
      candidatePool =
        relevantCandidates.length > 0
          ? relevantCandidates
          : ranked.slice(0, Math.min(10, ranked.length));

      if (relevantCandidates.length === 0 && scanResult.files.length > 0) {
        warnings.push(
          'No strong keyword matches found; selected top entrypoint/config files. Use included_files to target specific paths.',
        );
      }
    }

    const selectedEntries: ContextFileEntry[] = [];
    const formattedFileBlocks: string[] = [];
    const unchangedOmitted: string[] = [];
    let usedContextTokens = 0;
    let skippedForBudget = 0;

    for (const candidate of candidatePool) {
      if (selectedEntries.length >= maxFiles) {
        skippedForBudget += 1;
        continue;
      }

      const sanitizedContent = redactSensitiveText(candidate.file.content);
      if (sanitizedContent !== candidate.file.content) {
        warnings.push(`Redacted potential inline token/secret pattern in ${candidate.file.relativePath}.`);
      }

      const sha256 = crypto.createHash('sha256').update(sanitizedContent).digest('hex');
      if (input.previousFileHashes?.get(candidate.file.relativePath) === sha256) {
        unchangedOmitted.push(candidate.file.relativePath);
        continue;
      }

      const isExplicit = explicitSet.has(candidate.file.relativePath);
      const slicedResult =
        allowSlicing && !isExplicit
          ? sliceLargeSourceFile({
              filePath: candidate.file.relativePath,
              extension: candidate.file.extension,
              content: sanitizedContent,
              keywords,
            })
          : {
              formattedContent: formatNumberedContent(sanitizedContent),
              keptLines: candidate.file.lineCount,
              totalLines: candidate.file.lineCount,
              wasSliced: false,
            };

      let block = formatFileBlock(
        candidate.file.relativePath,
        candidate.file.lineCount,
        slicedResult.formattedContent,
      );
      let blockTokens = estimateTokens(block);
      let wasSliced = slicedResult.wasSliced;
      let keptLines = slicedResult.keptLines;

      // If an explicitly included large file won't fit full, try AST slicing before dropping
      if (
        allowSlicing &&
        isExplicit &&
        usedContextTokens + blockTokens > remainingBudget &&
        candidate.file.lineCount > 220
      ) {
        const slicedExplicit = sliceLargeSourceFile({
          filePath: candidate.file.relativePath,
          extension: candidate.file.extension,
          content: sanitizedContent,
          keywords,
        });
        if (slicedExplicit.wasSliced) {
          block = formatFileBlock(
            candidate.file.relativePath,
            candidate.file.lineCount,
            slicedExplicit.formattedContent,
          );
          blockTokens = estimateTokens(block);
          wasSliced = true;
          keptLines = slicedExplicit.keptLines;
        }
      }

      const baseReason = candidate.reasons.join('; ') || 'repository context';
      const reason = wasSliced
        ? `${baseReason} (AST sliced ${keptLines}/${candidate.file.lineCount} lines)`
        : baseReason;

      const summaryLineOverhead = estimateTokens(
        `- \`${candidate.file.relativePath}\` (${candidate.file.lineCount} lines, ~${blockTokens} est. tokens — ${reason})\n`,
      );

      if (usedContextTokens + blockTokens + summaryLineOverhead <= remainingBudget) {
        usedContextTokens += blockTokens + summaryLineOverhead;
        selectedEntries.push({
          relativePath: candidate.file.relativePath,
          lineCount: candidate.file.lineCount,
          byteSize: candidate.file.byteSize,
          estimatedTokens: blockTokens,
          reason,
          ...(wasSliced ? { sliced: true, keptLines } : {}),
          sha256,
        });
        formattedFileBlocks.push(block);
      } else if (selectedEntries.length === 0 && remainingBudget >= 500) {
        const maxChars = (remainingBudget - 80) * 4;
        const lines = slicedResult.formattedContent.split('\n');
        const keptPrefix: string[] = [];
        let accChars = 0;
        for (const line of lines) {
          if (accChars + line.length + 1 > maxChars) {
            break;
          }
          keptPrefix.push(line);
          accChars += line.length + 1;
        }
        const truncBlock = `${formatFileBlock(
          candidate.file.relativePath,
          candidate.file.lineCount,
          keptPrefix.join('\n'),
        )}\n<!-- Truncated at line ${keptPrefix.length} of ${candidate.file.lineCount} to fit context budget -->`;
        const truncTokens = estimateTokens(truncBlock);
        usedContextTokens += truncTokens;
        selectedEntries.push({
          relativePath: candidate.file.relativePath,
          lineCount: candidate.file.lineCount,
          byteSize: candidate.file.byteSize,
          estimatedTokens: truncTokens,
          reason: `${baseReason} (truncated to budget)`,
          sliced: true,
          keptLines: keptPrefix.length,
          sha256,
        });
        formattedFileBlocks.push(truncBlock);
        warnings.push(`Truncated ${candidate.file.relativePath} at line ${keptPrefix.length} to fit context budget.`);
      } else {
        skippedForBudget += 1;
      }
    }

    if (unchangedOmitted.length > 0) {
      warnings.push(
        `Deduplicated ${unchangedOmitted.length} unchanged file(s) already present in referenced prior task: ${unchangedOmitted.join(', ')}.`,
      );
    }

    if (skippedForBudget > 0) {
      warnings.push(
        `${skippedForBudget} additional candidate file(s) omitted due to context budget (${input.budgetTokens} estimated tokens) or file cap (${maxFiles}).`,
      );
    }

    const repoOverview = buildCompactRepoMap(
      scanResult.files.length,
      selectedEntries,
      unchangedOmitted,
    );
    const promptText = [
      basePromptHeader,
      '',
      repoOverview,
      '',
      '## Selected Repository Context (with line numbers)',
      '',
      ...formattedFileBlocks,
    ].join('\n');

    const totalEstimatedTokens = estimateTokens(promptText);

    const manifest: ContextManifest = {
      repositoryRoot: input.repositoryRoot,
      taskType: input.taskType,
      budgetTokens: input.budgetTokens,
      estimatedTokens: totalEstimatedTokens,
      tokenCountNote: 'estimated',
      files: selectedEntries,
      warnings,
      generatedAt: new Date().toISOString(),
    };

    const summaryMarkdown = buildSummaryMarkdown(manifest, scanResult.files.length);

    return {
      promptText,
      manifest,
      summaryMarkdown,
    };
  }
}

function buildPromptPreamble(taskType: TaskType, description: string): string {
  const codeChangeGuidance = [
    '- Follow existing project conventions.',
    '- Preserve public interfaces unless explicitly requested otherwise.',
    '- Avoid unnecessary dependencies.',
    '- Include appropriate error handling.',
    '- Include tests where appropriate.',
    '- Explain important architectural decisions.',
    '- Return complete, directly applicable changes using either:',
    '  1. A ```json block matching `{ "summary": "...", "files": [{ "path": "relative/path", "mode": "edit", "edits": [{ "target": "exact old lines", "replacement": "new lines" }] }] }` (use `"mode": "overwrite"` or `"create"` with `"content"` for new/small files, or `"delete"` to remove a file), OR',
    '  2. A valid unified diff (` ```diff ` block with `--- a/...` and `+++ b/...` headers).',
  ].join('\n');

  const instructionsByType: Partial<Record<TaskType, string>> = {
    code_generation: codeChangeGuidance,
    refactoring: codeChangeGuidance,
    test_generation: codeChangeGuidance,
    debugging: [
      'Trace root cause using the exact file paths and line numbers provided, explain the failure mechanism, and provide a minimal verified fix:',
      codeChangeGuidance,
    ].join('\n'),
    code_review:
      'Cite exact file paths and line numbers. Group findings by severity (Critical, Major, Minor) and focus on correctness, security, and edge cases.',
    security_review:
      'Cite exact file paths and line numbers. Focus on auth/session boundaries, path traversal, secret exposure, injection, and unsafe state transitions.',
  };

  const extra = instructionsByType[taskType];
  return [
    `# Delegation Task (${taskType})`,
    '',
    description.trim(),
    ...(extra ? ['', '## Engineering Requirements', extra] : []),
  ].join('\n');
}

function formatFileBlock(relativePath: string, lineCount: number, numberedContent: string): string {
  return [
    `### File: \`${relativePath}\` (${lineCount} lines)`,
    '```',
    numberedContent,
    '```',
  ].join('\n');
}

function buildCompactRepoMap(
  totalScannedFiles: number,
  selected: ContextFileEntry[],
  unchangedOmitted: string[],
): string {
  const lines = selected.map(
    (f) => `- \`${f.relativePath}\` (${f.lineCount} lines, ~${f.estimatedTokens} est. tokens — ${f.reason})`,
  );
  const dedupNote =
    unchangedOmitted.length > 0
      ? [`Unchanged since prior task (omitted): ${unchangedOmitted.map((p) => `\`${p}\``).join(', ')}`]
      : [];
  return [
    `## Context Manifest Summary`,
    `Scanned ${totalScannedFiles} eligible repository files; included ${selected.length} highest-ranked files:`,
    ...lines,
    ...dedupNote,
  ].join('\n');
}

function buildSummaryMarkdown(manifest: ContextManifest, totalScanned: number): string {
  const fileLines = manifest.files.map(
    (f) => `- \`${f.relativePath}\` (${f.lineCount}L, ~${f.estimatedTokens} est. tok): ${f.reason}`,
  );
  const parts = [
    `Repository: \`${manifest.repositoryRoot}\``,
    `Scanned eligible files: ${totalScanned}`,
    `Selected files: ${manifest.files.length}`,
    `Estimated total tokens: ~${manifest.estimatedTokens} (estimated, budget: ${manifest.budgetTokens})`,
    '',
    'Selected Files:',
    ...(fileLines.length > 0 ? fileLines : ['- (none)']),
  ];
  if (manifest.warnings.length > 0) {
    parts.push('', 'Warnings:', ...manifest.warnings.map((w) => `- ${w}`));
  }
  return parts.join('\n');
}
