import crypto from 'node:crypto';
import path from 'node:path';
import {
  type ContextFileEntry,
  type ContextManifest,
  type TaskType,
  redactSensitiveText,
} from '@anti-studio-bridge/shared';
import { extractFileOutline } from '../ast/generic-extractor.js';
import { renderFileSkeleton } from '../ast/skeletonizer.js';
import { buildDependencyGraph } from '../dependency/dependency-graph.js';
import {
  formatNumberedLines,
  sliceLargeSourceFile,
} from '../dependency/ts-ast.js';
import {
  type LineIntervalTuple,
  computeUnifiedDiffDelta,
  mergeIntervals,
  subtractIntervals,
} from './diff-delta.js';
import { type RankedFile, extractKeywords, rankFiles } from '../discovery/ranker.js';
import { PathFilter, loadExclusionsConfig, normalizeRelPath } from '../filtering/exclusions.js';
import {
  type CachedFileMetadata,
  FILE_METADATA_EXTRACTOR_VERSION,
  type FileCacheStats,
  type FileMetadataCache,
  buildFileMetadataRecord,
} from '../index/ast-cache.js';
import { RepositoryScanner, type ScannedFile } from '../scanner/repo-scanner.js';

export type DeliveredFidelity = 'index' | 'skeleton' | 'sliced' | 'full';

export interface PriorLedgerEntry {
  relativePath: string;
  fidelity: DeliveredFidelity;
  intervals: LineIntervalTuple[];
  contentSha256: string;
  snapshotText: string | null;
}

import {
  calibrateTokenBudget,
  calibrateTokenEstimate,
  clampTokenCalibrationMultiplier,
} from './tokens.js';

export interface DeliveredContextRecord {
  relativePath: string;
  fidelity: DeliveredFidelity;
  intervals: LineIntervalTuple[];
  contentSha256: string;
  snapshotText: string | null;
}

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
  previousLedger?: Map<string, PriorLedgerEntry>;
  fileFidelityOverrides?: Map<string, 'skeleton' | 'full'>;
  contextMode?: 'auto' | 'tiered' | 'explore_first' | 'full' | 'delta' | 'none';
  includeRepoMap?: boolean;
  fileCache?: FileMetadataCache;
  tokenCalibrationMultiplier?: number;
}

export interface ContextBundleResult {
  promptText: string;
  manifest: ContextManifest;
  summaryMarkdown: string;
  deliveredRecords: DeliveredContextRecord[];
  estimatedTokensSaved: number;
  cacheStats?: FileCacheStats;
  tokenCalibrationMultiplier?: number;
  calibratedBudgetTokens?: number;
  calibratedEstimatedTokens?: number;
}

const DEFAULT_MAX_FILES_IN_BUNDLE = 35;
const TIERED_MAX_PRIMARY_FILES = 3;
const TIERED_MAX_SKELETON_FILES = 10;
const EXPLORE_FIRST_MAX_SKELETON_FILES = 10;
const EXPLORE_FIRST_MAX_CONTEXT_TOKENS = 8_000;

export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

export function formatNumberedContent(content: string): string {
  return formatNumberedLines(content.split(/\r?\n/));
}

export class ContextEngine {
  public buildBundle(input: BuildContextBundleInput): ContextBundleResult {
    const resolvedRoot = path.resolve(input.repositoryRoot);
    const exclusions = loadExclusionsConfig(input.configDir);
    const filter = new PathFilter(
      input.repositoryRoot,
      exclusions,
      input.excludedFiles ?? [],
    );
    const scanner = new RepositoryScanner(input.repositoryRoot, filter);

    const cachedMetadataMap: Map<string, CachedFileMetadata> =
      input.fileCache?.getCachedFileMetadataBatch?.({
        repoRoot: resolvedRoot,
        extractorVersion: FILE_METADATA_EXTRACTOR_VERSION,
      }) ?? new Map<string, CachedFileMetadata>();

    const cacheStats: FileCacheStats = { hits: 0, misses: 0 };
    const cacheEntriesToPersist: CachedFileMetadata[] = [];

    const scanResult = scanner.scan({
      includedFiles: input.includedFiles,
      ...(cachedMetadataMap.size > 0 ? { cachedSecretFilter: cachedMetadataMap } : {}),
      ...(input.fileCache
        ? {
            onSecretFileDetected: (info) => {
              cacheStats.misses += 1;
              cacheEntriesToPersist.push({
                repoRoot: resolvedRoot,
                relativePath: info.relativePath,
                mtimeMs: info.mtimeMs,
                byteSize: info.byteSize,
                sha256: info.sha256,
                extractorVersion: FILE_METADATA_EXTRACTOR_VERSION,
                lineCount: 0,
                estimatedTokens: 0,
                hasSecretContent: true,
                hasInlineRedactions: false,
                imports: [],
                exportedSymbols: [],
                symbolOutlineJson: '[]',
                skeletonText: '',
              });
            },
          }
        : {}),
    });

    const warnings = [...scanResult.warnings];
    const graph = buildDependencyGraph(scanResult.files, {
      ...(input.fileCache ? { cachedMetadata: cachedMetadataMap } : {}),
      ...(input.fileCache
        ? {
            onFileAnalyzed: ({ file, imports, exportedSymbols, symbolOutlineJson, fromCache }) => {
              if (fromCache) {
                cacheStats.hits += 1;
              } else {
                cacheStats.misses += 1;
                const record = buildFileMetadataRecord({
                  repoRoot: resolvedRoot,
                  file,
                  precomputedImports: imports,
                  precomputedExports: exportedSymbols,
                  precomputedOutlineJson: symbolOutlineJson,
                });
                cachedMetadataMap.set(file.relativePath, record);
                cacheEntriesToPersist.push(record);
              }
            },
          }
        : {}),
    });
    if (input.fileCache && cacheEntriesToPersist.length > 0) {
      input.fileCache.upsertCachedFileMetadata(cacheEntriesToPersist);
    }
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
    const calibrationMultiplier = clampTokenCalibrationMultiplier(
      input.tokenCalibrationMultiplier ?? 1,
    );
    const calibratedBudgetTokens = calibrateTokenBudget(
      input.budgetTokens,
      calibrationMultiplier,
    );
    const basePromptHeader = buildPromptPreamble(input.taskType, input.taskDescription);
    const preambleTokens = estimateTokens(basePromptHeader);
    const repoMapSection =
      input.contextMode === 'none' || input.includeRepoMap === false
        ? ''
        : buildLightweightRepoMap(scanResult.files, ranked, calibratedBudgetTokens);
    const repoMapTokens = repoMapSection ? estimateTokens(repoMapSection) : 0;
    const remainingBudget = Math.max(
      256,
      calibratedBudgetTokens - preambleTokens - repoMapTokens - 120,
    );
    const isTieredMode = input.contextMode === 'tiered';
    const isExploreFirstMode = input.contextMode === 'explore_first';
    const effectiveContextBudget = isExploreFirstMode
      ? Math.min(
          remainingBudget,
          calibrateTokenBudget(EXPLORE_FIRST_MAX_CONTEXT_TOKENS, calibrationMultiplier),
        )
      : remainingBudget;

    const hasPriorContext =
      (input.previousLedger && input.previousLedger.size > 0) ||
      Boolean(input.previousFileHashes && input.previousFileHashes.size > 0);
    const relevantCandidates = ranked.filter((r) => r.score >= 12);
    let candidatePool: RankedFile[];
    if (input.deltaOnly && hasPriorContext) {
      candidatePool =
        explicitSet.size > 0
          ? ranked.filter((r) => explicitSet.has(r.file.relativePath))
          : ranked.filter(
              (r) =>
                Boolean(input.previousLedger?.has(r.file.relativePath)) ||
                Boolean(input.previousFileHashes?.has(r.file.relativePath)),
            );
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

    const explicitOneHopSet = new Set<string>();
    if ((isTieredMode || isExploreFirstMode) && explicitSet.size > 0 && !input.strictIncludedOnly) {
      for (const expPath of explicitSet) {
        for (const dep of graph.importsOf.get(expPath) ?? []) {
          if (!explicitSet.has(dep)) explicitOneHopSet.add(dep);
        }
        for (const caller of graph.importedBy.get(expPath) ?? []) {
          if (!explicitSet.has(caller)) explicitOneHopSet.add(caller);
        }
        for (const testPath of graph.pairedTests.get(expPath) ?? []) {
          if (!explicitSet.has(testPath)) explicitOneHopSet.add(testPath);
        }
      }
      if (explicitOneHopSet.size > 0) {
        const poolPaths = new Set(candidatePool.map((r) => r.file.relativePath));
        for (const r of ranked) {
          if (explicitOneHopSet.has(r.file.relativePath) && !poolPaths.has(r.file.relativePath)) {
            candidatePool.push(r);
            poolPaths.add(r.file.relativePath);
          }
        }
      }
    }

    const tieredPrimarySet = new Set<string>();
    const tieredPrimaryOneHopSet = new Set<string>();
    let topOrganicScore = 0;

    if (isTieredMode) {
      if (explicitSet.size > 0) {
        for (const expPath of explicitSet) {
          tieredPrimarySet.add(expPath);
        }
      } else {
        const organicCandidates = candidatePool.filter((r) => !explicitSet.has(r.file.relativePath));
        topOrganicScore = organicCandidates[0]?.score ?? 0;
        const directMatches = organicCandidates.filter((r) => hasDirectTargetSignal(r));
        const primaryPool = directMatches.length > 0 ? directMatches : organicCandidates;
        const primaryScoreFloor =
          directMatches.length > 0 ? topOrganicScore * 0.5 : topOrganicScore * 0.75;

        for (const cand of primaryPool) {
          if (tieredPrimarySet.size >= TIERED_MAX_PRIMARY_FILES) {
            break;
          }
          if (tieredPrimarySet.size === 0 || cand.score >= primaryScoreFloor) {
            tieredPrimarySet.add(cand.file.relativePath);
          }
        }
      }

      for (const primaryPath of tieredPrimarySet) {
        for (const dep of graph.importsOf.get(primaryPath) ?? []) {
          if (!tieredPrimarySet.has(dep)) tieredPrimaryOneHopSet.add(dep);
        }
        for (const caller of graph.importedBy.get(primaryPath) ?? []) {
          if (!tieredPrimarySet.has(caller)) tieredPrimaryOneHopSet.add(caller);
        }
        for (const testPath of graph.pairedTests.get(primaryPath) ?? []) {
          if (!tieredPrimarySet.has(testPath)) tieredPrimaryOneHopSet.add(testPath);
        }
      }
    }

    const selectedEntries: ContextFileEntry[] = [];
    const deliveredRecords: DeliveredContextRecord[] = [];
    const formattedFileBlocks: string[] = [];
    const unchangedOmitted: string[] = [];
    let usedContextTokens = 0;
    let skippedForBudget = 0;
    let estimatedTokensSaved = 0;
    let skeletonCount = 0;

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
      const isExplicit = explicitSet.has(candidate.file.relativePath);
      const fidelityOverride = input.fileFidelityOverrides?.get(candidate.file.relativePath);

      // When explicit includedFiles are provided, avoid padding unrelated organic files
      // (in tiered/explore_first without strictIncludedOnly, allow 1-hop neighbors as skeletons)
      if (
        explicitSet.size > 0 &&
        !isExplicit &&
        !fidelityOverride &&
        !explicitOneHopSet.has(candidate.file.relativePath)
      ) {
        continue;
      }

      let effectiveFidelityOverride: 'skeleton' | 'full' | undefined = fidelityOverride;
      if (!effectiveFidelityOverride) {
        if (isExploreFirstMode) {
          if (skeletonCount >= EXPLORE_FIRST_MAX_SKELETON_FILES) {
            skippedForBudget += 1;
            continue;
          }
          effectiveFidelityOverride = 'skeleton';
        } else if (isTieredMode && !tieredPrimarySet.has(candidate.file.relativePath)) {
          const isOneHopNeighbor =
            tieredPrimaryOneHopSet.has(candidate.file.relativePath) ||
            explicitOneHopSet.has(candidate.file.relativePath);
          const secondaryScoreFloor = Math.max(18, topOrganicScore * 0.25);
          if (!isOneHopNeighbor && candidate.score < secondaryScoreFloor) {
            continue;
          }
          if (skeletonCount >= TIERED_MAX_SKELETON_FILES) {
            skippedForBudget += 1;
            continue;
          }
          effectiveFidelityOverride = 'skeleton';
        }
      }
      const priorLedger = input.previousLedger?.get(candidate.file.relativePath);
      const fullBlockTokens = estimateTokens(
        formatFileBlock(
          candidate.file.relativePath,
          candidate.file.lineCount,
          formatNumberedContent(sanitizedContent),
        ),
      );

      // 1. Ledger-aware deduplication, skeleton->full upgrade, interval skipping, and diff-based delta
      if (priorLedger) {
        if (priorLedger.contentSha256 === sha256) {
          if (priorLedger.fidelity === 'full') {
            unchangedOmitted.push(candidate.file.relativePath);
            estimatedTokensSaved += fullBlockTokens;
            continue;
          }
          // Unchanged skeleton/index (and sliced in passive delta): skip unless explicitly requested for upgrade
          if (
            (priorLedger.fidelity === 'skeleton' ||
              priorLedger.fidelity === 'index' ||
              (priorLedger.fidelity === 'sliced' && input.deltaOnly)) &&
            !isExplicit &&
            effectiveFidelityOverride !== 'full'
          ) {
            unchangedOmitted.push(candidate.file.relativePath);
            continue;
          }
        } else if (
          priorLedger.fidelity === 'full' &&
          priorLedger.snapshotText !== null &&
          effectiveFidelityOverride !== 'skeleton'
        ) {
          // Previously delivered in full and now modified on disk -> emit compact unified diff delta
          const delta = computeUnifiedDiffDelta({
            relativePath: candidate.file.relativePath,
            previousContent: priorLedger.snapshotText,
            currentContent: sanitizedContent,
            maxChangeRatio: 0.5,
          });
          if (delta.kind === 'unchanged') {
            unchangedOmitted.push(candidate.file.relativePath);
            estimatedTokensSaved += fullBlockTokens;
            continue;
          }
          if (delta.kind === 'diff') {
            const diffBlock = formatDiffBlock(
              candidate.file.relativePath,
              candidate.file.lineCount,
              delta.diffText,
              delta.addedLines,
              delta.removedLines,
            );
            const diffTokens = estimateTokens(diffBlock);
            const baseReason = candidate.reasons.join('; ') || 'repository context';
            const reason = `${baseReason} (unified diff delta +${delta.addedLines}/-${delta.removedLines})`;
            const summaryLineOverhead = estimateTokens(
              `- \`${candidate.file.relativePath}\` (${candidate.file.lineCount} lines, ~${diffTokens} est. tokens — ${reason})\n`,
            );
            if (usedContextTokens + diffTokens + summaryLineOverhead <= effectiveContextBudget) {
              usedContextTokens += diffTokens + summaryLineOverhead;
              estimatedTokensSaved += Math.max(0, fullBlockTokens - diffTokens);
              selectedEntries.push({
                relativePath: candidate.file.relativePath,
                lineCount: candidate.file.lineCount,
                byteSize: candidate.file.byteSize,
                estimatedTokens: diffTokens,
                reason,
                sliced: true,
                keptLines: delta.addedLines + delta.removedLines,
                sha256,
              });
              deliveredRecords.push({
                relativePath: candidate.file.relativePath,
                fidelity: 'full',
                intervals: candidate.file.lineCount > 0 ? [[1, candidate.file.lineCount]] : [],
                contentSha256: sha256,
                snapshotText: sanitizedContent,
              });
              formattedFileBlocks.push(diffBlock);
              continue;
            }
          }
        }
      } else if (input.previousFileHashes?.get(candidate.file.relativePath) === sha256) {
        unchangedOmitted.push(candidate.file.relativePath);
        estimatedTokensSaved += fullBlockTokens;
        continue;
      }

      // 2. Explicit or tiered/explore_first skeleton fidelity delivery
      if (effectiveFidelityOverride === 'skeleton') {
        const cachedEntry = cachedMetadataMap.get(candidate.file.relativePath);
        const skeletonContent =
          cachedEntry &&
          cachedEntry.sha256 === sha256 &&
          cachedEntry.skeletonText.length > 0
            ? cachedEntry.skeletonText
            : buildCompactFileSkeleton(
                candidate.file.relativePath,
                candidate.file.extension,
                sanitizedContent,
              );
        const skeletonLines = skeletonContent.split('\n').length;
        const block = formatFileBlock(
          candidate.file.relativePath,
          candidate.file.lineCount,
          skeletonContent,
          'SKELETON',
        );
        const blockTokens = estimateTokens(block);
        const baseReason = candidate.reasons.join('; ') || 'repository context';
        const reason = `${baseReason} [skeleton ${skeletonLines}/${candidate.file.lineCount} lines]`;
        const summaryLineOverhead = estimateTokens(
          `- \`${candidate.file.relativePath}\` (${candidate.file.lineCount} lines, ~${blockTokens} est. tokens — ${reason})\n`,
        );
        if (usedContextTokens + blockTokens + summaryLineOverhead <= effectiveContextBudget) {
          usedContextTokens += blockTokens + summaryLineOverhead;
          estimatedTokensSaved += Math.max(0, fullBlockTokens - blockTokens);
          skeletonCount += 1;
          selectedEntries.push({
            relativePath: candidate.file.relativePath,
            lineCount: candidate.file.lineCount,
            byteSize: candidate.file.byteSize,
            estimatedTokens: blockTokens,
            reason,
            sliced: true,
            keptLines: skeletonLines,
            sha256,
          });
          deliveredRecords.push({
            relativePath: candidate.file.relativePath,
            fidelity: 'skeleton',
            intervals: [],
            contentSha256: sha256,
            snapshotText: null,
          });
          formattedFileBlocks.push(block);
          continue;
        }
        skippedForBudget += 1;
        continue;
      }

      // 3. Standard full or AST-sliced delivery (with unchanged-interval skipping for previously sliced files)
      const shouldSlice =
        allowSlicing &&
        effectiveFidelityOverride !== 'full' &&
        (!isExplicit || (priorLedger?.fidelity === 'sliced' && priorLedger.contentSha256 === sha256));

      const slicedResult = shouldSlice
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

      let formattedContent = slicedResult.formattedContent;
      let wasSliced = slicedResult.wasSliced;
      let keptLines = slicedResult.keptLines;
      let deliveredIntervals: LineIntervalTuple[] = wasSliced
        ? extractIntervalsFromFormatted(formattedContent)
        : candidate.file.lineCount > 0
          ? [[1, candidate.file.lineCount]]
          : [];

      // Subtract already-sent intervals when the file is unchanged and was previously sliced
      if (
        priorLedger &&
        priorLedger.contentSha256 === sha256 &&
        priorLedger.fidelity === 'sliced' &&
        priorLedger.intervals.length > 0
      ) {
        const unseenIntervals = subtractIntervals(deliveredIntervals, priorLedger.intervals);
        if (unseenIntervals.length === 0) {
          unchangedOmitted.push(candidate.file.relativePath);
          estimatedTokensSaved += estimateTokens(formattedContent);
          continue;
        }
        const rawLines = sanitizedContent.split(/\r?\n/);
        formattedContent = formatSelectedIntervals(
          rawLines,
          unseenIntervals,
          priorLedger.intervals,
        );
        keptLines = unseenIntervals.reduce((sum, [s, e]) => sum + (e - s + 1), 0);
        wasSliced = true;
        deliveredIntervals = mergeIntervals([...priorLedger.intervals, ...unseenIntervals], 1);
      }

      let block = formatFileBlock(
        candidate.file.relativePath,
        candidate.file.lineCount,
        formattedContent,
      );
      let blockTokens = estimateTokens(block);

      // If an explicitly included large file won't fit full, try AST slicing before dropping
      if (
        allowSlicing &&
        isExplicit &&
        usedContextTokens + blockTokens > effectiveContextBudget &&
        candidate.file.lineCount > 220
      ) {
        const slicedExplicit = sliceLargeSourceFile({
          filePath: candidate.file.relativePath,
          extension: candidate.file.extension,
          content: sanitizedContent,
          keywords,
        });
        if (slicedExplicit.wasSliced) {
          formattedContent = slicedExplicit.formattedContent;
          block = formatFileBlock(
            candidate.file.relativePath,
            candidate.file.lineCount,
            formattedContent,
          );
          blockTokens = estimateTokens(block);
          wasSliced = true;
          keptLines = slicedExplicit.keptLines;
          deliveredIntervals = extractIntervalsFromFormatted(formattedContent);
        }
      }

      const baseReason = candidate.reasons.join('; ') || 'repository context';
      const reason = wasSliced
        ? `${baseReason} (AST sliced ${keptLines}/${candidate.file.lineCount} lines)`
        : baseReason;

      const summaryLineOverhead = estimateTokens(
        `- \`${candidate.file.relativePath}\` (${candidate.file.lineCount} lines, ~${blockTokens} est. tokens — ${reason})\n`,
      );

      const coversWholeFile =
        !wasSliced ||
        (deliveredIntervals.length === 1 &&
          deliveredIntervals[0]![0] === 1 &&
          deliveredIntervals[0]![1] >= candidate.file.lineCount);

      if (usedContextTokens + blockTokens + summaryLineOverhead <= effectiveContextBudget) {
        usedContextTokens += blockTokens + summaryLineOverhead;
        if (wasSliced) {
          estimatedTokensSaved += Math.max(0, fullBlockTokens - blockTokens);
        }
        selectedEntries.push({
          relativePath: candidate.file.relativePath,
          lineCount: candidate.file.lineCount,
          byteSize: candidate.file.byteSize,
          estimatedTokens: blockTokens,
          reason,
          ...(wasSliced ? { sliced: true, keptLines } : {}),
          sha256,
        });
        deliveredRecords.push({
          relativePath: candidate.file.relativePath,
          fidelity: coversWholeFile ? 'full' : 'sliced',
          intervals: deliveredIntervals,
          contentSha256: sha256,
          snapshotText: coversWholeFile ? sanitizedContent : null,
        });
        formattedFileBlocks.push(block);
      } else if (selectedEntries.length === 0 && effectiveContextBudget >= 500) {
        const maxChars = (effectiveContextBudget - 80) * 4;
        const lines = formattedContent.split('\n');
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
        deliveredRecords.push({
          relativePath: candidate.file.relativePath,
          fidelity: 'sliced',
          intervals: keptPrefix.length > 0 ? [[1, keptPrefix.length]] : [],
          contentSha256: sha256,
          snapshotText: null,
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
      ...(repoMapSection ? ['', repoMapSection] : []),
    ].join('\n');

    const totalEstimatedTokens = estimateTokens(promptText);
    const calibratedEstimatedTokens = calibrateTokenEstimate(totalEstimatedTokens, calibrationMultiplier);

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
      deliveredRecords,
      estimatedTokensSaved,
      ...(input.fileCache ? { cacheStats } : {}),
      tokenCalibrationMultiplier: calibrationMultiplier,
      calibratedBudgetTokens,
      calibratedEstimatedTokens,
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

function formatFileBlock(
  relativePath: string,
  lineCount: number,
  numberedContent: string,
  tierLabel?: string,
): string {
  const suffix = tierLabel ? ` [${tierLabel}]` : '';
  return [
    `### File: \`${relativePath}\` (${lineCount} lines)${suffix}`,
    '```',
    numberedContent,
    '```',
  ].join('\n');
}

function formatDiffBlock(
  relativePath: string,
  lineCount: number,
  diffText: string,
  addedLines: number,
  removedLines: number,
): string {
  return [
    `### File Updated Since Prior Turn: \`${relativePath}\` (${lineCount} lines, +${addedLines}/-${removedLines} diff delta)`,
    '```diff',
    diffText,
    '```',
  ].join('\n');
}

function hasDirectTargetSignal(candidate: RankedFile): boolean {
  return candidate.reasons.some(
    (reason) =>
      reason === 'explicitly included' ||
      reason.startsWith('path match') ||
      reason.startsWith('symbol match'),
  );
}

function buildCompactFileSkeleton(
  relativePath: string,
  extension: string,
  content: string,
): string {
  try {
    const outline = extractFileOutline({
      relativePath,
      extension,
      byteSize: Buffer.byteLength(content, 'utf8'),
      mtimeMs: 0,
      content,
    });
    return renderFileSkeleton(outline, content);
  } catch {
    const lines = content.split(/\r?\n/);
    const out: string[] = [`// [SKELETON] ${relativePath} (${lines.length} lines)`];
    const previewCount = Math.min(12, lines.length);
    for (let i = 0; i < previewCount; i++) {
      out.push(`${i + 1}: ${lines[i] ?? ''}`);
    }
    if (lines.length > previewCount) {
      out.push(`// ... [L${previewCount + 1}-L${lines.length} omitted]`);
    }
    return out.join('\n');
  }
}

function extractIntervalsFromFormatted(formattedContent: string): LineIntervalTuple[] {
  const rawLines = formattedContent.split('\n');
  const lineNums: number[] = [];
  for (const line of rawLines) {
    const m = /^\s*(\d+)(?::\s|\|)/.exec(line);
    if (m?.[1]) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0) {
        lineNums.push(n);
      }
    }
  }
  if (lineNums.length === 0) {
    return [];
  }
  const tuples: LineIntervalTuple[] = lineNums.map((n) => [n, n]);
  return mergeIntervals(tuples, 0);
}

function formatSelectedIntervals(
  lines: string[],
  intervalsToEmit: LineIntervalTuple[],
  alreadySentIntervals: LineIntervalTuple[],
): string {
  const totalLines = lines.length;
  const width = String(totalLines).length;
  const sorted = mergeIntervals(intervalsToEmit, 1);
  const sentSet = mergeIntervals(alreadySentIntervals, 0);
  const out: string[] = [];
  let cursor = 1;

  const describesSentGap = (start: number, end: number): boolean =>
    sentSet.some(([s, e]) => s <= end && e >= start);

  for (const [start, end] of sorted) {
    if (start > cursor) {
      const label = describesSentGap(cursor, start - 1)
        ? `// ... [lines ${cursor}-${start - 1} already sent in prior turn or omitted]`
        : `// ... [omitted lines ${cursor}-${start - 1} of ${totalLines}]`;
      out.push(label);
    }
    const clampedStart = Math.max(1, start);
    const clampedEnd = Math.min(totalLines, end);
    for (let ln = clampedStart; ln <= clampedEnd; ln++) {
      out.push(`${String(ln).padStart(width, ' ')}: ${lines[ln - 1] ?? ''}`);
    }
    cursor = clampedEnd + 1;
  }

  if (cursor <= totalLines) {
    const label = describesSentGap(cursor, totalLines)
      ? `// ... [lines ${cursor}-${totalLines} already sent in prior turn or omitted]`
      : `// ... [omitted lines ${cursor}-${totalLines} of ${totalLines}]`;
    out.push(label);
  }

  return out.join('\n');
}

const MAX_REPO_MAP_TOKENS = 2_500;
const MIN_REPO_MAP_TOKENS = 300;
const REPO_MAP_BUDGET_RATIO = 0.15;

function buildLightweightRepoMap(
  scannedFiles: ScannedFile[],
  rankedFiles: RankedFile[],
  budgetTokens: number,
): string {
  if (scannedFiles.length === 0) {
    return '';
  }

  const tokenCap = Math.max(
    MIN_REPO_MAP_TOKENS,
    Math.min(MAX_REPO_MAP_TOKENS, Math.floor(budgetTokens * REPO_MAP_BUDGET_RATIO)),
  );
  const sortedAll = [...scannedFiles].sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  // 1. Prefer flat copy-paste-exact `relativePath (NL)` lines when within cap
  const flatBody = sortedAll.map((f) => `${f.relativePath} (${f.lineCount}L)`).join('\n');
  const flatSection = formatRepoMapSection(scannedFiles.length, flatBody);
  if (estimateTokens(flatSection) <= tokenCap) {
    return flatSection;
  }

  // 2. Fall back to compact directory-grouped format for larger repositories
  const groupedBody = renderDirectoryGroupedRepoMap(sortedAll);
  const groupedSection = formatRepoMapSection(scannedFiles.length, groupedBody);
  if (estimateTokens(groupedSection) <= tokenCap) {
    return groupedSection;
  }

  // 3. Budget-bounded subset prioritized by ranking score, rendered alphabetically
  const prioritized = rankedFiles.length > 0 ? rankedFiles.map((r) => r.file) : sortedAll;
  const kept: ScannedFile[] = [];
  let accTokens = 40;
  for (const file of prioritized) {
    const entryTokens = estimateTokens(`${file.relativePath} (${file.lineCount}L)\n`);
    if (kept.length > 0 && accTokens + entryTokens > tokenCap) {
      break;
    }
    kept.push(file);
    accTokens += entryTokens;
  }
  kept.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const omittedCount = Math.max(0, scannedFiles.length - kept.length);
  const subsetBody = [
    renderDirectoryGroupedRepoMap(kept),
    ...(omittedCount > 0
      ? [`... (+${omittedCount} more eligible file(s) omitted to fit Repo Map budget; use search to discover additional paths)`]
      : []),
  ].join('\n');
  return formatRepoMapSection(scannedFiles.length, subsetBody, kept.length);
}

function formatRepoMapSection(totalFiles: number, body: string, shownFiles?: number): string {
  const header =
    shownFiles !== undefined && shownFiles < totalFiles
      ? `## Repository Map (showing ${shownFiles} of ${totalFiles} files — path + line count)`
      : `## Repository Map (${totalFiles} file${totalFiles === 1 ? '' : 's'} — path + line count)`;
  return [header, '```text', body, '```'].join('\n');
}

function renderDirectoryGroupedRepoMap(files: ScannedFile[]): string {
  const byDir = new Map<string, string[]>();
  for (const file of files) {
    const lastSlash = file.relativePath.lastIndexOf('/');
    const dir = lastSlash === -1 ? '.' : `${file.relativePath.slice(0, lastSlash)}/`;
    const base = lastSlash === -1 ? file.relativePath : file.relativePath.slice(lastSlash + 1);
    const list = byDir.get(dir) ?? [];
    list.push(`${base} (${file.lineCount}L)`);
    byDir.set(dir, list);
  }
  const dirs = [...byDir.keys()].sort((a, b) => a.localeCompare(b));
  return dirs.map((dir) => `${dir}: ${byDir.get(dir)!.join(', ')}`).join('\n');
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
