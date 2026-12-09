import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type ContextPullItem,
  redactSensitiveText,
  resolveSafeSubpath,
} from '@anti-studio-bridge/shared';
import { buildDependencyGraph } from '../dependency/dependency-graph.js';
import { analyzeTypeScriptAst, isTsJsExtension } from '../dependency/ts-ast.js';
import { PathFilter, loadExclusionsConfig, normalizeRelPath } from '../filtering/exclusions.js';
import {
  type DeliveredContextRecord,
  type PriorLedgerEntry,
  estimateTokens,
} from '../packaging/bundler.js';
import {
  type LineIntervalTuple,
  mergeIntervals,
  subtractIntervals,
} from '../packaging/diff-delta.js';
import { RepositoryScanner, type ScannedFile } from '../scanner/repo-scanner.js';

export type PullItemStatus =
  | 'fulfilled'
  | 'deduplicated'
  | 'denied'
  | 'not_found'
  | 'budget_exceeded'
  | 'invalid';

export interface ResolvedPullItem {
  request: ContextPullItem;
  status: PullItemStatus;
  relativePath?: string;
  content?: string;
  note?: string;
  estimatedTokens: number;
  deliveredRecord?: DeliveredContextRecord;
  totalMatches?: number;
  shownMatches?: number;
  truncated?: boolean;
}

export interface ResolveContextBatchInput {
  repositoryRoot: string;
  requests: ContextPullItem[];
  configDir?: string;
  excludedFiles?: string[];
  previousLedger?: Map<string, PriorLedgerEntry>;
  maxRoundTokens?: number;
}

export interface ResolveContextBatchResult {
  items: ResolvedPullItem[];
  totalEstimatedTokens: number;
  fulfilledCount: number;
  deduplicatedCount: number;
  deniedCount: number;
  deliveredRecords: DeliveredContextRecord[];
  warnings: string[];
}

const DEFAULT_MAX_ROUND_TOKENS = 8_000;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_LINES_PER_RANGE = 250;
const DEFAULT_TREE_MAX_ENTRIES = 120;
const MAX_TREE_ENTRIES = 500;
const DEFAULT_GIT_LOG_LIMIT = 15;
const MAX_GIT_LOG_LIMIT = 50;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 1024 * 1024;

const GIT_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const GIT_DIFF_HEADER_PREFIX = 'diff ' + '--git ';
const GIT_DIFF_SECTION_SPLIT_RE = new RegExp('(?=^' + GIT_DIFF_HEADER_PREFIX + ')', 'm');
const GIT_DIFF_HEADER_RE = new RegExp(
  '^' + GIT_DIFF_HEADER_PREFIX + '(?:"a/([^"\\n]+)"|a/(\\S+)) (?:"b/([^"\\n]+)"|b/(\\S+))$',
);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SENSITIVE_DIR_SEGMENTS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.turbo',
  '.cache',
]);
const SENSITIVE_BASENAME_RES: RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|crt|cer|jks|keystore)$/i,
  /^(?:id_rsa|id_ed25519|id_dsa|id_ecdsa)(?:\.pub)?$/i,
  /credentials.*\.json$/i,
  /secrets?.*\.json$/i,
  /^\.(?:npmrc|netrc|pypirc|dockercfg)$/i,
];

function isSensitiveGitPath(relPath: string): boolean {
  const normalized = normalizeRelPath(relPath).replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized === '.') {
    return false;
  }
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (SENSITIVE_DIR_SEGMENTS.has(segment)) {
      return true;
    }
  }
  const baseName = segments[segments.length - 1] ?? '';
  return SENSITIVE_BASENAME_RES.some((re) => re.test(baseName));
}

function unquoteGitPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function isGitPathPermitted(
  relPath: string,
  resolvedRoot: string,
  allowedFiles: Set<string>,
): boolean {
  const normalized = normalizeRelPath(unquoteGitPath(relPath)).replace(/^\/+|\/+$/g, '');
  if (!normalized || normalized.startsWith('..') || normalized.startsWith('-')) {
    return false;
  }
  if (isSensitiveGitPath(normalized)) {
    return false;
  }
  try {
    const absPath = resolveSafeSubpath(resolvedRoot, normalized);
    if (fs.existsSync(absPath)) {
      const stat = fs.lstatSync(absPath);
      if (stat.isFile()) {
        return allowedFiles.has(normalized);
      }
      if (stat.isSymbolicLink()) {
        const realRoot = fs.realpathSync(resolvedRoot);
        const realTarget = fs.realpathSync(absPath);
        const relReal = path.relative(realRoot, realTarget);
        if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
          return false;
        }
      }
    }
  } catch {
    return false;
  }
  return true;
}

function filterGitStatusOutput(
  rawOutput: string,
  resolvedRoot: string,
  allowedFiles: Set<string>,
): { text: string; omittedCount: number } {
  const rawLines = rawOutput.split(/\r?\n/).filter((line) => line.length > 0);
  const kept: string[] = [];
  let omittedCount = 0;

  for (const line of rawLines) {
    const pathPortion = line.length >= 3 ? line.slice(3) : line.trim();
    const paths = pathPortion.includes(' -> ') ? pathPortion.split(' -> ') : [pathPortion];
    const allAllowed = paths.every((p) => isGitPathPermitted(p, resolvedRoot, allowedFiles));
    if (!allAllowed) {
      omittedCount += 1;
      continue;
    }
    kept.push(redactSensitiveText(line));
  }

  if (omittedCount > 0) {
    kept.push(`[${omittedCount} excluded/sensitive path(s) omitted]`);
  }
  return { text: kept.join('\n'), omittedCount };
}

function filterGitDiffOutput(
  rawOutput: string,
  resolvedRoot: string,
  allowedFiles: Set<string>,
): { text: string; omittedCount: number } {
  const sections = rawOutput.split(GIT_DIFF_SECTION_SPLIT_RE).filter((s) => s.length > 0);
  const kept: string[] = [];
  let omittedCount = 0;

  for (const section of sections) {
    const firstLine = section.split(/\r?\n/, 1)[0] ?? '';
    const headerMatch = firstLine.match(GIT_DIFF_HEADER_RE);
    const aPath = headerMatch?.[1] ?? headerMatch?.[2] ?? null;
    const bPath = headerMatch?.[3] ?? headerMatch?.[4] ?? null;

    const pathsBlocked =
      (aPath !== null && !isGitPathPermitted(aPath, resolvedRoot, allowedFiles)) ||
      (bPath !== null && !isGitPathPermitted(bPath, resolvedRoot, allowedFiles));

    if (pathsBlocked || GIT_PRIVATE_KEY_RE.test(section)) {
      omittedCount += 1;
      kept.push('[diff omitted for excluded/sensitive file]');
      continue;
    }
    kept.push(redactSensitiveText(section.trimEnd()));
  }

  return { text: kept.join('\n'), omittedCount };
}

function truncateTextToTokenBudget(
  text: string,
  remainingTokens: number,
): { content: string; estimatedTokens: number; truncated: boolean } | null {
  const fullTokens = estimateTokens(text);
  if (fullTokens <= remainingTokens) {
    return { content: text, estimatedTokens: fullTokens, truncated: false };
  }

  const suffix = '\n... [truncated to fit round token budget]';
  const suffixTokens = estimateTokens(suffix);
  if (remainingTokens <= suffixTokens + 16) {
    return null;
  }

  const lines = text.split(/\r?\n/);
  const kept: string[] = [];
  let runningChars = 0;
  const charBudget = Math.max(64, (remainingTokens - suffixTokens) * 4);

  for (const line of lines) {
    const nextChars = runningChars + line.length + (kept.length > 0 ? 1 : 0);
    if (nextChars > charBudget && kept.length > 0) {
      break;
    }
    if (nextChars > charBudget) {
      kept.push(line.slice(0, charBudget));
      break;
    }
    kept.push(line);
    runningChars = nextChars;
  }

  const content = `${kept.join('\n')}${suffix}`;
  const estimatedTokens = estimateTokens(content);
  if (estimatedTokens > remainingTokens) {
    return null;
  }
  return { content, estimatedTokens, truncated: true };
}

type SafeReadResult =
  | { ok: true; relativePath: string; content: string; lines: string[]; sha256: string; extension: string }
  | { ok: false; status: 'denied' | 'not_found' | 'invalid'; note: string };

export class ContextResolver {
  public resolveBatch(input: ResolveContextBatchInput): ResolveContextBatchResult {
    const resolvedRoot = path.resolve(input.repositoryRoot);
    const exclusions = loadExclusionsConfig(input.configDir);
    const pathFilter = new PathFilter(resolvedRoot, exclusions, input.excludedFiles ?? []);
    const maxRoundTokens = input.maxRoundTokens ?? DEFAULT_MAX_ROUND_TOKENS;

    const workingLedger = new Map<string, PriorLedgerEntry>();
    for (const [k, v] of input.previousLedger ?? []) {
      workingLedger.set(k, {
        ...v,
        intervals: v.intervals.map(([s, e]): LineIntervalTuple => [s, e]),
      });
    }

    let cachedScanFiles: ScannedFile[] | null = null;
    const getScannedFiles = (): ScannedFile[] => {
      if (cachedScanFiles === null) {
        const scanner = new RepositoryScanner(resolvedRoot, pathFilter);
        cachedScanFiles = scanner.scan().files;
      }
      return cachedScanFiles;
    };

    const items: ResolvedPullItem[] = [];
    const deliveredRecords: DeliveredContextRecord[] = [];
    const warnings: string[] = [];
    let usedTokens = 0;
    let fulfilledCount = 0;
    let deduplicatedCount = 0;
    let deniedCount = 0;

    const recordDelivery = (rec: DeliveredContextRecord): void => {
      deliveredRecords.push(rec);
      const prev = workingLedger.get(rec.relativePath);
      if (prev && prev.contentSha256 === rec.contentSha256) {
        const nextFidelity =
          fidelityRank(prev.fidelity) >= fidelityRank(rec.fidelity) ? prev.fidelity : rec.fidelity;
        workingLedger.set(rec.relativePath, {
          ...prev,
          fidelity: nextFidelity,
          intervals: mergeIntervals([...prev.intervals, ...rec.intervals], 0),
          snapshotText: rec.snapshotText ?? prev.snapshotText,
        });
      } else {
        workingLedger.set(rec.relativePath, {
          relativePath: rec.relativePath,
          fidelity: rec.fidelity,
          intervals: mergeIntervals(rec.intervals, 0),
          contentSha256: rec.contentSha256,
          snapshotText: rec.snapshotText,
        });
      }
    };

    for (const req of input.requests) {
      const remainingTokens = Math.max(0, maxRoundTokens - usedTokens);
      if (remainingTokens < 80) {
        items.push({
          request: req,
          status: 'budget_exceeded',
          note: `Per-round token budget (${maxRoundTokens}) reached.`,
          estimatedTokens: 0,
        });
        continue;
      }

      let resolved: ResolvedPullItem;
      switch (req.kind) {
        case 'lines':
          resolved = this.resolveLines(req, resolvedRoot, pathFilter, workingLedger, remainingTokens);
          break;
        case 'symbol':
          resolved = this.resolveSymbol(req, resolvedRoot, pathFilter, workingLedger, remainingTokens);
          break;
        case 'file':
          resolved = this.resolveFile(req, resolvedRoot, pathFilter, workingLedger, remainingTokens);
          break;
        case 'search':
          resolved = this.resolveSearch(req, getScannedFiles(), remainingTokens);
          break;
        case 'references':
          resolved = this.resolveReferences(req, getScannedFiles(), remainingTokens);
          break;
        case 'tree':
          resolved = this.resolveTree(req, getScannedFiles(), remainingTokens);
          break;
        case 'git':
          resolved = this.resolveGit(req, resolvedRoot, getScannedFiles(), remainingTokens);
          break;
      }

      items.push(resolved);
      if (resolved.status === 'fulfilled') {
        usedTokens += resolved.estimatedTokens;
        fulfilledCount += 1;
        if (resolved.deliveredRecord) {
          recordDelivery(resolved.deliveredRecord);
        }
      } else if (resolved.status === 'deduplicated') {
        deduplicatedCount += 1;
      } else if (resolved.status === 'denied') {
        deniedCount += 1;
        warnings.push(`Denied context pull request: ${resolved.note ?? 'unsafe or excluded path'}`);
      }
    }

    return {
      items,
      totalEstimatedTokens: usedTokens,
      fulfilledCount,
      deduplicatedCount,
      deniedCount,
      deliveredRecords,
      warnings,
    };
  }

  private resolveTree(
    req: Extract<ContextPullItem, { kind: 'tree' }>,
    scannedFiles: ScannedFile[],
    remainingTokens: number,
  ): ResolvedPullItem {
    let globRe: RegExp | null = null;
    if (req.glob) {
      try {
        globRe = globToRegExp(req.glob);
      } catch {
        return {
          request: req,
          status: 'invalid',
          note: `Invalid glob pattern: ${req.glob}`,
          estimatedTokens: 0,
        };
      }
    }

    const matching = scannedFiles
      .filter((file) => !globRe || globRe.test(file.relativePath))
      .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    const totalMatches = matching.length;
    if (totalMatches === 0) {
      return {
        request: req,
        status: 'not_found',
        note: req.glob ? `No eligible files matched glob "${req.glob}".` : 'No eligible repository files found.',
        estimatedTokens: 0,
        totalMatches: 0,
        shownMatches: 0,
        truncated: false,
      };
    }

    const maxEntries = Math.max(1, Math.min(MAX_TREE_ENTRIES, req.maxEntries ?? DEFAULT_TREE_MAX_ENTRIES));
    const shownLines: string[] = [];
    let usedTokens = 0;

    for (const file of matching.slice(0, maxEntries)) {
      const lineCount = file.content.length === 0 ? 0 : file.content.split(/\r?\n/).length;
      const entryLine = `${file.relativePath} (${lineCount}L)`;
      const candidate = shownLines.length === 0 ? entryLine : `${shownLines.join('\n')}\n${entryLine}`;
      const candidateTokens = estimateTokens(candidate);
      if (candidateTokens > remainingTokens) {
        break;
      }
      shownLines.push(entryLine);
      usedTokens = candidateTokens;
    }

    if (shownLines.length === 0) {
      return {
        request: req,
        status: 'budget_exceeded',
        note: `Tree listing exceeds remaining round token budget (${remainingTokens} tokens).`,
        estimatedTokens: 0,
        totalMatches,
        shownMatches: 0,
        truncated: true,
      };
    }

    const shownMatches = shownLines.length;
    const truncated = shownMatches < totalMatches;
    return {
      request: req,
      status: 'fulfilled',
      content: shownLines.join('\n'),
      estimatedTokens: usedTokens,
      totalMatches,
      shownMatches,
      truncated,
    };
  }

  private resolveGit(
    req: Extract<ContextPullItem, { kind: 'git' }>,
    resolvedRoot: string,
    scannedFiles: ScannedFile[],
    remainingTokens: number,
  ): ResolvedPullItem {
    const allowedFiles = new Set(scannedFiles.map((f) => normalizeRelPath(f.relativePath)));
    let safeRelPath: string | null = null;

    if (req.path !== undefined) {
      const trimmed = req.path.trim();
      if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
        return {
          request: req,
          status: 'denied',
          note: 'Invalid git path parameter.',
          estimatedTokens: 0,
        };
      }
      // Guard against git flag injection (leading '-') and git pathspec magic (leading ':')
      if (trimmed.startsWith('-') || trimmed.startsWith(':')) {
        return {
          request: req,
          status: 'denied',
          note: `Blocked unsafe git path argument "${trimmed}" (flag or pathspec injection guard).`,
          estimatedTokens: 0,
        };
      }

      let absPath: string;
      try {
        absPath = resolveSafeSubpath(resolvedRoot, trimmed);
      } catch {
        return {
          request: req,
          status: 'denied',
          note: `Blocked git path outside repository root: "${trimmed}".`,
          estimatedTokens: 0,
        };
      }

      const normalized = normalizeRelPath(path.relative(resolvedRoot, absPath));
      if (normalized && normalized !== '.') {
        if (normalized.startsWith('-') || normalized.startsWith('..')) {
          return {
            request: req,
            status: 'denied',
            note: `Blocked unsafe normalized git path: "${normalized}".`,
            estimatedTokens: 0,
          };
        }
        if (!isGitPathPermitted(normalized, resolvedRoot, allowedFiles)) {
          return {
            request: req,
            status: 'denied',
            note: `Blocked excluded or sensitive git path: "${normalized}".`,
            estimatedTokens: 0,
          };
        }
        safeRelPath = normalized;
      }
    }

    const runGit = (args: string[]): string =>
      execFileSync('git', args, {
        cwd: resolvedRoot,
        encoding: 'utf8',
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_MAX_BUFFER_BYTES,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    try {
      let processedText = '';
      const noteParts: string[] = [];

      if (req.mode === 'status') {
        const args = ['status', '--porcelain=v1', '-uall', ...(safeRelPath ? ['--', safeRelPath] : [])];
        const raw = runGit(args);
        const filtered = filterGitStatusOutput(raw, resolvedRoot, allowedFiles);
        processedText = filtered.text.length > 0 ? filtered.text : '(clean working tree)';
        if (filtered.omittedCount > 0) {
          noteParts.push(`${filtered.omittedCount} excluded/sensitive path(s) omitted`);
        }
      } else if (req.mode === 'diff') {
        const baseArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];
        let raw = runGit([...baseArgs, ...(safeRelPath ? ['--', safeRelPath] : [])]);
        if (!raw.trim()) {
          raw = runGit([...baseArgs, '--cached', ...(safeRelPath ? ['--', safeRelPath] : [])]);
          if (raw.trim()) {
            noteParts.push('staged diff');
          }
        }
        if (!raw.trim()) {
          processedText = '(no diff)';
        } else {
          const filtered = filterGitDiffOutput(raw, resolvedRoot, allowedFiles);
          processedText = filtered.text.length > 0 ? filtered.text : '(no diff)';
          if (filtered.omittedCount > 0) {
            noteParts.push(`${filtered.omittedCount} sensitive file diff(s) omitted`);
          }
        }
      } else {
        const limit = Math.max(1, Math.min(MAX_GIT_LOG_LIMIT, req.limit ?? DEFAULT_GIT_LOG_LIMIT));
        const args = [
          'log',
          '--no-color',
          '-n',
          String(limit),
          '--pretty=format:%h %ad %an: %s',
          '--date=short',
          ...(safeRelPath ? ['--', safeRelPath] : []),
        ];
        const raw = runGit(args);
        processedText = raw.trim().length > 0 ? redactSensitiveText(raw.trimEnd()) : '(no commits)';
      }

      const budgeted = truncateTextToTokenBudget(processedText, remainingTokens);
      if (!budgeted) {
        return {
          request: req,
          status: 'budget_exceeded',
          note: `Git ${req.mode} output exceeds remaining round token budget (${remainingTokens} tokens).`,
          estimatedTokens: 0,
          truncated: true,
        };
      }

      if (budgeted.truncated) {
        noteParts.push('truncated to fit round token budget');
      }

      const note = noteParts.length > 0 ? noteParts.join('; ') : undefined;
      return {
        request: req,
        status: 'fulfilled',
        ...(safeRelPath ? { relativePath: safeRelPath } : {}),
        content: budgeted.content,
        ...(note ? { note } : {}),
        estimatedTokens: budgeted.estimatedTokens,
        truncated: budgeted.truncated,
      };
    } catch (err) {
      const stderr =
        err && typeof err === 'object' && 'stderr' in err && typeof (err as { stderr?: unknown }).stderr === 'string'
          ? (err as { stderr: string }).stderr.trim()
          : '';
      const detail = stderr || (err instanceof Error ? err.message : String(err));
      const lower = detail.toLowerCase();
      if (lower.includes('not a git repository')) {
        return {
          request: req,
          status: 'not_found',
          note: 'Repository root is not a git repository.',
          estimatedTokens: 0,
        };
      }
      if (lower.includes('does not have any commits yet') || lower.includes('bad default revision')) {
        return {
          request: req,
          status: 'not_found',
          note: 'Git repository has no commits yet.',
          estimatedTokens: 0,
        };
      }
      return {
        request: req,
        status: 'invalid',
        note: `Git ${req.mode} failed: ${redactSensitiveText(detail.slice(0, 240))}`,
        estimatedTokens: 0,
      };
    }
  }

  private resolveLines(
    req: Extract<ContextPullItem, { kind: 'lines' }>,
    resolvedRoot: string,
    pathFilter: PathFilter,
    ledger: Map<string, PriorLedgerEntry>,
    remainingTokens: number,
  ): ResolvedPullItem {
    const read = safeReadRepoFile(resolvedRoot, req.path, pathFilter);
    if (!read.ok) {
      return { request: req, status: read.status, note: read.note, estimatedTokens: 0 };
    }
    const totalLines = read.lines.length;
    if (totalLines === 0) {
      return { request: req, status: 'not_found', relativePath: read.relativePath, note: 'File is empty.', estimatedTokens: 0 };
    }

    const startLine = Math.max(1, Math.min(totalLines, req.startLine));
    const endLine = Math.max(startLine, Math.min(totalLines, Math.min(req.endLine, startLine + MAX_LINES_PER_RANGE - 1)));
    const requested: LineIntervalTuple[] = [[startLine, endLine]];

    const prior = ledger.get(read.relativePath);
    let toEmit = requested;
    if (prior && prior.contentSha256 === read.sha256) {
      if (prior.fidelity === 'full') {
        return {
          request: req,
          status: 'deduplicated',
          relativePath: read.relativePath,
          note: `Full file already delivered in this thread.`,
          estimatedTokens: 0,
        };
      }
      toEmit = subtractIntervals(requested, prior.intervals);
      if (toEmit.length === 0) {
        return {
          request: req,
          status: 'deduplicated',
          relativePath: read.relativePath,
          note: `Lines ${startLine}-${endLine} already delivered in this thread.`,
          estimatedTokens: 0,
        };
      }
    }

    const formatted = formatIntervals(read.lines, toEmit);
    const tokens = estimateTokens(formatted);
    if (tokens > remainingTokens) {
      return {
        request: req,
        status: 'budget_exceeded',
        relativePath: read.relativePath,
        note: `Requested range (~${tokens} est. tokens) exceeds remaining round budget (${remainingTokens}).`,
        estimatedTokens: 0,
      };
    }

    const combinedIntervals =
      prior && prior.contentSha256 === read.sha256
        ? mergeIntervals([...prior.intervals, ...toEmit], 1)
        : toEmit;
    const coversWholeFile =
      combinedIntervals.length === 1 &&
      combinedIntervals[0]![0] === 1 &&
      combinedIntervals[0]![1] >= totalLines;

    return {
      request: req,
      status: 'fulfilled',
      relativePath: read.relativePath,
      content: formatted,
      estimatedTokens: tokens,
      deliveredRecord: {
        relativePath: read.relativePath,
        fidelity: coversWholeFile ? 'full' : 'sliced',
        intervals: toEmit,
        contentSha256: read.sha256,
        snapshotText: coversWholeFile ? read.content : null,
      },
    };
  }

  private resolveSymbol(
    req: Extract<ContextPullItem, { kind: 'symbol' }>,
    resolvedRoot: string,
    pathFilter: PathFilter,
    ledger: Map<string, PriorLedgerEntry>,
    remainingTokens: number,
  ): ResolvedPullItem {
    const read = safeReadRepoFile(resolvedRoot, req.path, pathFilter);
    if (!read.ok) {
      return { request: req, status: read.status, note: read.note, estimatedTokens: 0 };
    }

    const targetLower = req.symbol.trim().toLowerCase();
    let matchedRange: { startLine: number; endLine: number; name: string } | null = null;
    const availableNames: string[] = [];

    if (isTsJsExtension(read.extension)) {
      try {
        const ast = analyzeTypeScriptAst(read.relativePath, read.content);
        for (const r of ast.ranges) {
          if (r.kind === 'import') continue;
          availableNames.push(r.name);
          const rLower = r.name.toLowerCase();
          if (
            rLower === targetLower ||
            rLower.endsWith(`.${targetLower}`) ||
            targetLower.endsWith(`.${rLower}`)
          ) {
            matchedRange = { startLine: r.startLine, endLine: r.endLine, name: r.name };
            break;
          }
        }
      } catch {
        // Fall through to regex symbol lookup
      }
    }

    if (!matchedRange) {
      const escaped = req.symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`\\b(?:function|class|interface|type|enum|const|let|def|func|fn|struct|trait|mixin|public|private|protected|async)\\b[^\\n]*\\b${escaped}\\b`);
      for (let i = 0; i < read.lines.length; i++) {
        if (re.test(read.lines[i] ?? '')) {
          const start = i + 1;
          const end = Math.min(read.lines.length, start + 60);
          matchedRange = { startLine: start, endLine: end, name: req.symbol };
          break;
        }
      }
    }

    if (!matchedRange) {
      const hint = availableNames.length > 0 ? ` Available symbols: ${availableNames.slice(0, 12).join(', ')}.` : '';
      return {
        request: req,
        status: 'not_found',
        relativePath: read.relativePath,
        note: `Symbol "${req.symbol}" not found in ${read.relativePath}.${hint}`,
        estimatedTokens: 0,
      };
    }

    const lineReq: Extract<ContextPullItem, { kind: 'lines' }> = {
      kind: 'lines',
      path: read.relativePath,
      startLine: Math.max(1, matchedRange.startLine - 2),
      endLine: Math.min(read.lines.length, matchedRange.endLine + 2),
    };
    const result = this.resolveLines(lineReq, resolvedRoot, pathFilter, ledger, remainingTokens);
    return {
      ...result,
      request: req,
      ...(result.status === 'fulfilled'
        ? { note: `Symbol ${matchedRange.name} (L${matchedRange.startLine}-L${matchedRange.endLine})` }
        : {}),
    };
  }

  private resolveFile(
    req: Extract<ContextPullItem, { kind: 'file' }>,
    resolvedRoot: string,
    pathFilter: PathFilter,
    ledger: Map<string, PriorLedgerEntry>,
    remainingTokens: number,
  ): ResolvedPullItem {
    const read = safeReadRepoFile(resolvedRoot, req.path, pathFilter);
    if (!read.ok) {
      return { request: req, status: read.status, note: read.note, estimatedTokens: 0 };
    }

    const prior = ledger.get(read.relativePath);
    if (prior && prior.contentSha256 === read.sha256) {
      if (prior.fidelity === 'full') {
        return {
          request: req,
          status: 'deduplicated',
          relativePath: read.relativePath,
          note: 'File already delivered in full in this thread.',
          estimatedTokens: 0,
        };
      }
      if (req.mode === 'skeleton' && prior.fidelity === 'skeleton') {
        return {
          request: req,
          status: 'deduplicated',
          relativePath: read.relativePath,
          note: 'File skeleton already delivered in this thread.',
          estimatedTokens: 0,
        };
      }
    }

    if (req.mode === 'full') {
      const fullFormatted = formatIntervals(read.lines, [[1, read.lines.length]]);
      const fullTokens = estimateTokens(fullFormatted);
      if (fullTokens <= remainingTokens) {
        return {
          request: req,
          status: 'fulfilled',
          relativePath: read.relativePath,
          content: fullFormatted,
          estimatedTokens: fullTokens,
          deliveredRecord: {
            relativePath: read.relativePath,
            fidelity: 'full',
            intervals: read.lines.length > 0 ? [[1, read.lines.length]] : [],
            contentSha256: read.sha256,
            snapshotText: read.content,
          },
        };
      }
      // Auto-downgrade to skeleton if full file overflows remaining round budget
      const skel = buildSkeletonSummary(read.relativePath, read.extension, read.content, read.lines);
      const skelTokens = estimateTokens(skel);
      if (skelTokens <= remainingTokens) {
        return {
          request: req,
          status: 'fulfilled',
          relativePath: read.relativePath,
          content: skel,
          note: `Full file (~${fullTokens} est. tokens) exceeded remaining round budget; returned skeleton. Request specific symbols or lines.`,
          estimatedTokens: skelTokens,
          deliveredRecord: {
            relativePath: read.relativePath,
            fidelity: 'skeleton',
            intervals: [],
            contentSha256: read.sha256,
            snapshotText: null,
          },
        };
      }
      return {
        request: req,
        status: 'budget_exceeded',
        relativePath: read.relativePath,
        note: `File exceeds remaining round budget (${remainingTokens} est. tokens).`,
        estimatedTokens: 0,
      };
    }

    const skel = buildSkeletonSummary(read.relativePath, read.extension, read.content, read.lines);
    const skelTokens = estimateTokens(skel);
    if (skelTokens > remainingTokens) {
      return {
        request: req,
        status: 'budget_exceeded',
        relativePath: read.relativePath,
        note: `Skeleton (~${skelTokens} est. tokens) exceeds remaining round budget (${remainingTokens}).`,
        estimatedTokens: 0,
      };
    }
    return {
      request: req,
      status: 'fulfilled',
      relativePath: read.relativePath,
      content: skel,
      estimatedTokens: skelTokens,
      deliveredRecord: {
        relativePath: read.relativePath,
        fidelity: 'skeleton',
        intervals: [],
        contentSha256: read.sha256,
        snapshotText: null,
      },
    };
  }

  private resolveSearch(
    req: Extract<ContextPullItem, { kind: 'search' }>,
    scannedFiles: ScannedFile[],
    remainingTokens: number,
  ): ResolvedPullItem {
    const queryLower = req.query.toLowerCase();
    const globRe = req.glob ? globToRegExp(req.glob) : null;
    const maxResults = req.maxResults ?? 12;
    const matches: string[] = [];

    for (const file of scannedFiles) {
      if (globRe && !globRe.test(file.relativePath)) {
        continue;
      }
      const sanitized = redactSensitiveText(file.content);
      if (!sanitized.toLowerCase().includes(queryLower)) {
        continue;
      }
      const lines = sanitized.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if ((lines[i] ?? '').toLowerCase().includes(queryLower)) {
          matches.push(`${file.relativePath}:${i + 1}: ${(lines[i] ?? '').trim()}`);
          if (matches.length >= maxResults) {
            break;
          }
        }
      }
      if (matches.length >= maxResults) {
        break;
      }
    }

    if (matches.length === 0) {
      return {
        request: req,
        status: 'not_found',
        note: `No matches found for "${req.query}"${req.glob ? ` in ${req.glob}` : ''}.`,
        estimatedTokens: 0,
      };
    }

    const content = matches.join('\n');
    const tokens = estimateTokens(content);
    if (tokens > remainingTokens) {
      return {
        request: req,
        status: 'budget_exceeded',
        note: `Search output (~${tokens} est. tokens) exceeds remaining round budget (${remainingTokens}).`,
        estimatedTokens: 0,
      };
    }
    return {
      request: req,
      status: 'fulfilled',
      content,
      note: `${matches.length} match(es) for "${req.query}"`,
      estimatedTokens: tokens,
    };
  }

  private resolveReferences(
    req: Extract<ContextPullItem, { kind: 'references' }>,
    scannedFiles: ScannedFile[],
    remainingTokens: number,
  ): ResolvedPullItem {
    const graph = buildDependencyGraph(scannedFiles);
    const symLower = req.symbol.toLowerCase();
    const definers: string[] = [];
    const callerSet = new Set<string>();

    for (const [relPath, exportsList] of graph.exportedSymbols) {
      if (exportsList.some((s) => s.toLowerCase() === symLower)) {
        definers.push(relPath);
        for (const caller of graph.importedBy.get(relPath) ?? []) {
          callerSet.add(caller);
        }
      }
    }

    const occurrences: string[] = [];
    const escaped = req.symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const symRe = new RegExp(`\\b${escaped}\\b`);
    for (const file of scannedFiles) {
      if (req.path && file.relativePath === normalizeRelPath(req.path)) {
        continue;
      }
      const sanitized = redactSensitiveText(file.content);
      if (!symRe.test(sanitized)) {
        continue;
      }
      const lines = sanitized.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (symRe.test(lines[i] ?? '')) {
          occurrences.push(`${file.relativePath}:${i + 1}: ${(lines[i] ?? '').trim()}`);
          if (occurrences.length >= 20) break;
        }
      }
      if (occurrences.length >= 20) break;
    }

    if (definers.length === 0 && occurrences.length === 0) {
      return {
        request: req,
        status: 'not_found',
        note: `No definitions or references found for "${req.symbol}".`,
        estimatedTokens: 0,
      };
    }

    const parts: string[] = [];
    if (definers.length > 0) {
      parts.push(`Defined/exported in: ${definers.join(', ')}`);
    }
    if (callerSet.size > 0) {
      parts.push(`Imported by: ${Array.from(callerSet).slice(0, 15).join(', ')}`);
    }
    if (occurrences.length > 0) {
      parts.push('Occurrences:', ...occurrences);
    }
    const content = parts.join('\n');
    const tokens = estimateTokens(content);
    if (tokens > remainingTokens) {
      return {
        request: req,
        status: 'budget_exceeded',
        note: `References output (~${tokens} est. tokens) exceeds remaining round budget (${remainingTokens}).`,
        estimatedTokens: 0,
      };
    }
    return {
      request: req,
      status: 'fulfilled',
      content,
      estimatedTokens: tokens,
    };
  }
}

function safeReadRepoFile(
  resolvedRoot: string,
  rawPath: string,
  pathFilter: PathFilter,
): SafeReadResult {
  const trimmed = rawPath.trim();
  if (!trimmed || path.isAbsolute(trimmed)) {
    return { ok: false, status: 'denied', note: `Path is excluded or outside repository root: ${rawPath}` };
  }

  let absPath: string;
  try {
    absPath = resolveSafeSubpath(resolvedRoot, trimmed);
  } catch {
    return { ok: false, status: 'denied', note: `Path escapes repository root: ${rawPath}` };
  }

  const relPath = normalizeRelPath(path.relative(resolvedRoot, absPath));
  if (!relPath || relPath.startsWith('..')) {
    return { ok: false, status: 'denied', note: `Path escapes repository root: ${rawPath}` };
  }

  // Walk parent dirs to load nested .gitignore and block excluded directories
  const parts = relPath.split('/');
  for (let i = 0; i < parts.length - 1; i++) {
    const dirRel = parts.slice(0, i + 1).join('/');
    pathFilter.loadDirectoryGitignore(dirRel);
    if (pathFilter.isExcludedDirectory(dirRel)) {
      return { ok: false, status: 'denied', note: `Path is inside excluded directory: ${relPath}` };
    }
  }

  if (pathFilter.isSecretOrExcludedFile(relPath)) {
    return { ok: false, status: 'denied', note: `Path is excluded or secret: ${relPath}` };
  }

  if (!fs.existsSync(absPath)) {
    return { ok: false, status: 'not_found', note: `File not found: ${relPath}` };
  }

  // Symlink containment check
  let realPath: string;
  let realRoot: string;
  try {
    realPath = fs.realpathSync(absPath);
    realRoot = fs.realpathSync(resolvedRoot);
  } catch {
    return { ok: false, status: 'denied', note: `Unable to resolve real path safely: ${relPath}` };
  }
  const relReal = path.relative(realRoot, realPath);
  if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
    return { ok: false, status: 'denied', note: `Symlink escapes repository root: ${relPath}` };
  }

  const stat = fs.statSync(realPath);
  if (!stat.isFile()) {
    return { ok: false, status: 'not_found', note: `Not a regular file: ${relPath}` };
  }
  if (stat.size > MAX_FILE_BYTES) {
    return { ok: false, status: 'invalid', note: `File exceeds max readable size (${MAX_FILE_BYTES} bytes): ${relPath}` };
  }

  const buf = fs.readFileSync(realPath);
  const sampleLen = Math.min(buf.length, 512);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) {
      return { ok: false, status: 'denied', note: `Binary file cannot be read: ${relPath}` };
    }
  }

  const rawContent = buf.toString('utf8');
  if (pathFilter.isSecretContent(rawContent)) {
    return { ok: false, status: 'denied', note: `File contains private key material: ${relPath}` };
  }

  const content = redactSensitiveText(rawContent);
  const sha256 = crypto.createHash('sha256').update(content).digest('hex');
  const lines = content.length === 0 ? [] : content.split(/\r?\n/);
  const extension = path.posix.extname(relPath).toLowerCase();

  return { ok: true, relativePath: relPath, content, lines, sha256, extension };
}

function formatIntervals(lines: string[], intervals: LineIntervalTuple[]): string {
  const width = String(Math.max(1, lines.length)).length;
  const merged = mergeIntervals(intervals, 1);
  const out: string[] = [];
  for (let idx = 0; idx < merged.length; idx++) {
    const [start, end] = merged[idx]!;
    if (idx > 0) {
      out.push(`// ...`);
    }
    for (let ln = Math.max(1, start); ln <= Math.min(lines.length, end); ln++) {
      out.push(`${String(ln).padStart(width, ' ')}: ${lines[ln - 1] ?? ''}`);
    }
  }
  return out.join('\n');
}

function buildSkeletonSummary(
  relativePath: string,
  extension: string,
  content: string,
  lines: string[],
): string {
  const out: string[] = [`// [SKELETON] ${relativePath} (${lines.length} lines)`];
  if (isTsJsExtension(extension)) {
    try {
      const ast = analyzeTypeScriptAst(relativePath, content);
      if (ast.imports.length > 0) {
        out.push(`// Imports: ${ast.imports.slice(0, 12).join(', ')}`);
      }
      for (const r of ast.ranges) {
        if (r.kind === 'import') continue;
        const header = (lines[r.startLine - 1] ?? '').trim().replace(/\s*\{\s*$/, '');
        const span = Math.max(1, r.endLine - r.startLine + 1);
        out.push(`${header || r.name} // L${r.startLine}-L${r.endLine} (${span}L)`);
      }
      if (out.length > 1) return out.join('\n');
    } catch {
      // Fall back to head preview
    }
  }
  const preview = Math.min(15, lines.length);
  for (let i = 0; i < preview; i++) {
    out.push(`${i + 1}: ${lines[i] ?? ''}`);
  }
  if (lines.length > preview) {
    out.push(`// ... [L${preview + 1}-L${lines.length} omitted]`);
  }
  return out.join('\n');
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<<DOUBLE_STAR>>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<<DOUBLE_STAR>>>/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function fidelityRank(fidelity: PriorLedgerEntry['fidelity']): number {
  switch (fidelity) {
    case 'index':
      return 0;
    case 'skeleton':
      return 1;
    case 'sliced':
      return 2;
    case 'full':
      return 3;
  }
}
