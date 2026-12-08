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

    return {
      request: req,
      status: 'fulfilled',
      relativePath: read.relativePath,
      content: formatted,
      estimatedTokens: tokens,
      deliveredRecord: {
        relativePath: read.relativePath,
        fidelity: startLine === 1 && endLine >= totalLines ? 'full' : 'sliced',
        intervals: toEmit,
        contentSha256: read.sha256,
        snapshotText: startLine === 1 && endLine >= totalLines ? read.content : null,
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
