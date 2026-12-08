import { estimateTokens } from '../packaging/tokens.js';
import type { FileOutline, LineInterval, SlicedFileResult, SymbolOutline } from './types.js';

export type { SlicedFileResult } from './types.js';

export interface SliceSourceFileParams {
  outline: FileOutline;
  content: string;
  keywords: string[];
  keywordWeights?: Map<string, number>;
  focusSymbols?: string[];
  focusLines?: number[];
  minLinesToSlice?: number;
  maxTokens?: number;
  compactLineNumbers?: boolean;
}

const DEFAULT_MIN_LINES_TO_SLICE = 180;
const DEFAULT_MAX_FILE_TOKENS = 2800;

export function formatNumberedLines(lines: string[]): string {
  const width = String(lines.length).length;
  return lines
    .map((line, index) => `${String(index + 1).padStart(width, ' ')}: ${line}`)
    .join('\n');
}

export function formatCompactNumberedLines(lines: string[], startLine = 1): string {
  return lines.map((line, idx) => `${startLine + idx}|${line}`).join('\n');
}

function formatLineSlice(
  lines: string[],
  startLine: number,
  endLine: number,
  compact: boolean,
  width: number,
): string[] {
  const result: string[] = [];
  const clampedStart = Math.max(1, startLine);
  const clampedEnd = Math.min(lines.length, endLine);
  for (let ln = clampedStart; ln <= clampedEnd; ln++) {
    const text = lines[ln - 1] ?? '';
    result.push(compact ? `${ln}|${text}` : `${String(ln).padStart(width, ' ')}: ${text}`);
  }
  return result;
}

interface ScoreUnit {
  key: string;
  symbol: SymbolOutline;
  parentClass?: SymbolOutline;
  score: number;
  tokenCost: number;
}

export function sliceSourceFileByOutline(params: SliceSourceFileParams): SlicedFileResult {
  const lines = params.content.split(/\r?\n/);
  const totalLines = lines.length;
  const minLines = params.minLinesToSlice ?? DEFAULT_MIN_LINES_TO_SLICE;
  const maxTokens = params.maxTokens ?? DEFAULT_MAX_FILE_TOKENS;
  const compact = params.compactLineNumbers ?? true;
  const width = String(totalLines).length;

  const fullFormatted = compact
    ? formatCompactNumberedLines(lines, 1)
    : formatNumberedLines(lines);
  const fullTokens = estimateTokens(fullFormatted, 'code');

  // Keep concise files whole when they fit both line and token ceilings
  if (totalLines <= minLines && fullTokens <= maxTokens) {
    return {
      formattedContent: fullFormatted,
      keptLines: totalLines,
      totalLines,
      wasSliced: false,
      keptIntervals: [{ start: 1, end: totalLines }],
    };
  }

  const nonImportSymbols = params.outline.symbols.filter((s) => s.kind !== 'import');
  if (nonImportSymbols.length === 0) {
    return sliceUnstructuredLines(lines, params.keywords, params.focusLines, maxTokens, compact, width);
  }

  const focusSymbolSet = new Set((params.focusSymbols ?? []).map((s) => s.toLowerCase()));
  const focusLines = params.focusLines ?? [];

  // Build scoreable units (top-level symbols + individual class children)
  const units: ScoreUnit[] = [];
  for (const sym of nonImportSymbols) {
    if (sym.children && sym.children.length > 0) {
      for (const child of sym.children) {
        const bodyText = sliceRawText(lines, child.startLine, child.endLine);
        const score = scoreSymbolUnit(
          child,
          bodyText,
          params.keywords,
          params.keywordWeights,
          focusSymbolSet,
          focusLines,
        );
        units.push({
          key: `${child.id}:${child.startLine}`,
          symbol: child,
          parentClass: sym,
          score,
          tokenCost: estimateTokens(bodyText, 'code') + 12,
        });
      }
    } else {
      const bodyText = sliceRawText(lines, sym.startLine, sym.endLine);
      const score = scoreSymbolUnit(
        sym,
        bodyText,
        params.keywords,
        params.keywordWeights,
        focusSymbolSet,
        focusLines,
      );
      units.push({
        key: `${sym.id}:${sym.startLine}`,
        symbol: sym,
        score,
        tokenCost: estimateTokens(bodyText, 'code') + 12,
      });
    }
  }

  // Sort units by score desc, then line order asc
  const rankedUnits = [...units].sort(
    (a, b) => b.score - a.score || a.symbol.startLine - b.symbol.startLine,
  );

  // Reserve budget for compact import summary + skeleton stubs of non-selected symbols
  const stubOverhead = Math.min(600, units.length * 14 + 40);
  let remainingTokens = Math.max(300, maxTokens - stubOverhead);
  const selectedKeys = new Set<string>();

  for (const unit of rankedUnits) {
    // Always take at least the single highest-ranked symbol even if it exceeds remainingTokens
    if (selectedKeys.size === 0) {
      selectedKeys.add(unit.key);
      remainingTokens = Math.max(0, remainingTokens - unit.tokenCost);
      continue;
    }
    if (unit.score <= 0) {
      continue;
    }
    if (unit.tokenCost <= remainingTokens) {
      selectedKeys.add(unit.key);
      remainingTokens -= unit.tokenCost;
    }
  }

  // If every single unit fit and was selected, emit full content only if within maxTokens
  if (selectedKeys.size === units.length && fullTokens <= maxTokens) {
    return {
      formattedContent: fullFormatted,
      keptLines: totalLines,
      totalLines,
      wasSliced: false,
      keptIntervals: [{ start: 1, end: totalLines }],
    };
  }

  const outLines: string[] = [];
  const keptIntervals: LineInterval[] = [];
  let keptLines = 0;

  // Include imports compactly (full if <= 20 lines, else 1-line summary)
  const importSyms = params.outline.symbols.filter((s) => s.kind === 'import');
  if (importSyms.length > 0) {
    const importLineTotal = importSyms.reduce((sum, s) => sum + (s.endLine - s.startLine + 1), 0);
    if (importLineTotal <= 20) {
      for (const imp of importSyms) {
        outLines.push(...formatLineSlice(lines, imp.startLine, imp.endLine, compact, width));
        keptIntervals.push({ start: imp.startLine, end: imp.endLine });
        keptLines += imp.endLine - imp.startLine + 1;
      }
    } else {
      const firstImp = importSyms[0]!.startLine;
      const lastImp = importSyms[importSyms.length - 1]!.endLine;
      outLines.push(
        `// [omitted imports L${firstImp}-L${lastImp}] ${params.outline.imports.slice(0, 12).join(', ')}`,
      );
    }
  }

  // Emit symbols in original file order; unselected symbols become 1-line skeleton stubs
  for (const sym of nonImportSymbols) {
    if (sym.children && sym.children.length > 0) {
      const anyChildSelected = sym.children.some((c) =>
        selectedKeys.has(`${c.id}:${c.startLine}`),
      );
      if (!anyChildSelected) {
        const span = sym.endLine - sym.startLine + 1;
        outLines.push(
          `// [omitted] ${sym.signature} { /* ${sym.children.length} members, L${sym.startLine}-L${sym.endLine} (${span}L) */ }`,
        );
        continue;
      }

      // Emit class header line(s)
      const firstChildStart = sym.children[0]!.startLine;
      const headerEnd = Math.min(sym.endLine, Math.max(sym.startLine, firstChildStart - 1));
      outLines.push(...formatLineSlice(lines, sym.startLine, headerEnd, compact, width));
      keptIntervals.push({ start: sym.startLine, end: headerEnd });
      keptLines += headerEnd - sym.startLine + 1;

      for (const child of sym.children) {
        const key = `${child.id}:${child.startLine}`;
        if (selectedKeys.has(key)) {
          const rendered = emitBoundedSymbolLines(
            lines,
            child.startLine,
            child.endLine,
            maxTokens,
            compact,
            width,
          );
          outLines.push(...rendered.lines);
          keptIntervals.push({ start: child.startLine, end: rendered.actualEndLine });
          keptLines += rendered.actualEndLine - child.startLine + 1;
        } else {
          const cSpan = child.endLine - child.startLine + 1;
          outLines.push(
            `  // [omitted] ${child.signature} // L${child.startLine}-L${child.endLine} (${cSpan}L)`,
          );
        }
      }

      // Closing brace of class
      outLines.push(...formatLineSlice(lines, sym.endLine, sym.endLine, compact, width));
      keptIntervals.push({ start: sym.endLine, end: sym.endLine });
      keptLines += 1;
      continue;
    }

    const key = `${sym.id}:${sym.startLine}`;
    if (selectedKeys.has(key)) {
      const rendered = emitBoundedSymbolLines(
        lines,
        sym.startLine,
        sym.endLine,
        maxTokens,
        compact,
        width,
      );
      outLines.push(...rendered.lines);
      keptIntervals.push({ start: sym.startLine, end: rendered.actualEndLine });
      keptLines += rendered.actualEndLine - sym.startLine + 1;
    } else {
      const span = sym.endLine - sym.startLine + 1;
      outLines.push(`// [omitted] ${sym.signature} // L${sym.startLine}-L${sym.endLine} (${span}L)`);
    }
  }

  return {
    formattedContent: outLines.join('\n'),
    keptLines,
    totalLines,
    wasSliced: true,
    keptIntervals: mergeLineIntervals(keptIntervals, 1),
  };
}

function scoreSymbolUnit(
  sym: SymbolOutline,
  bodyText: string,
  keywords: string[],
  keywordWeights: Map<string, number> | undefined,
  focusSymbolSet: Set<string>,
  focusLines: number[],
): number {
  let score = 0;
  const nameLower = sym.name.toLowerCase();
  const idLower = sym.id.toLowerCase();
  const bodyLower = bodyText.toLowerCase();
  const span = Math.max(1, sym.endLine - sym.startLine + 1);

  // Concise exported types/interfaces/enums are high-leverage contracts
  if (
    sym.exported &&
    (sym.kind === 'interface' || sym.kind === 'type' || sym.kind === 'enum') &&
    span <= 25
  ) {
    score += 35;
  }

  // Exact focus symbol match
  for (const fs of focusSymbolSet) {
    if (idLower === fs || nameLower === fs || idLower.endsWith(`.${fs}`)) {
      score += 200;
    }
  }

  // Stack-trace / explicit focus line proximity
  for (const fl of focusLines) {
    if (fl >= sym.startLine && fl <= sym.endLine) {
      score += 250;
    }
  }

  // IDF-weighted keyword matching (normalized by symbol size so huge methods do not dominate)
  const lengthNorm = Math.log2(2 + span / 12);
  let kwScore = 0;
  for (const kw of keywords) {
    const weight = keywordWeights?.get(kw) ?? 1.0;
    if (weight < 0.35) {
      continue;
    }
    if (nameLower.includes(kw) || idLower.includes(kw)) {
      kwScore += 18 * weight;
    } else if (bodyLower.includes(kw)) {
      kwScore += 5 * weight;
    }
  }
  score += kwScore / lengthNorm;

  return score;
}

function emitBoundedSymbolLines(
  lines: string[],
  startLine: number,
  endLine: number,
  maxTokens: number,
  compact: boolean,
  width: number,
): { lines: string[]; actualEndLine: number } {
  const maxChars = Math.max(1200, maxTokens * 3.3);
  const out: string[] = [];
  let accChars = 0;
  let actualEndLine = startLine;
  const clampedEnd = Math.min(lines.length, endLine);

  for (let ln = Math.max(1, startLine); ln <= clampedEnd; ln++) {
    const text = lines[ln - 1] ?? '';
    const formatted = compact ? `${ln}|${text}` : `${String(ln).padStart(width, ' ')}: ${text}`;
    if (out.length > 0 && accChars + formatted.length + 1 > maxChars) {
      out.push(`// ... [truncated symbol at L${ln}-L${clampedEnd} to fit per-file token cap]`);
      break;
    }
    out.push(formatted);
    accChars += formatted.length + 1;
    actualEndLine = ln;
  }
  return { lines: out, actualEndLine };
}

function sliceUnstructuredLines(
  lines: string[],
  keywords: string[],
  focusLines: number[] | undefined,
  maxTokens: number,
  compact: boolean,
  width: number,
): SlicedFileResult {
  const totalLines = lines.length;
  const intervals: LineInterval[] = [];

  for (const fl of focusLines ?? []) {
    intervals.push({ start: Math.max(1, fl - 15), end: Math.min(totalLines, fl + 15) });
  }

  if (intervals.length === 0 && keywords.length > 0) {
    for (let i = 0; i < lines.length; i++) {
      const lower = (lines[i] ?? '').toLowerCase();
      if (keywords.some((kw) => kw.length >= 4 && lower.includes(kw))) {
        intervals.push({ start: Math.max(1, i - 4), end: Math.min(totalLines, i + 6) });
      }
      if (intervals.length >= 12) break;
    }
  }

  if (intervals.length === 0) {
    intervals.push({ start: 1, end: Math.min(totalLines, 80) });
  }

  const merged = mergeLineIntervals(intervals, 3);
  const maxChars = Math.max(1200, maxTokens * 3.3);
  const outLines: string[] = [];
  const keptIntervals: LineInterval[] = [];
  let accChars = 0;
  let keptLines = 0;
  let cursor = 1;

  for (const iv of merged) {
    if (iv.start > cursor) {
      outLines.push(`// ... [omitted L${cursor}-L${iv.start - 1} of ${totalLines}]`);
    }
    let ivEnd = iv.start - 1;
    for (let ln = iv.start; ln <= iv.end; ln++) {
      const text = lines[ln - 1] ?? '';
      const formatted = compact ? `${ln}|${text}` : `${String(ln).padStart(width, ' ')}: ${text}`;
      if (outLines.length > 0 && accChars + formatted.length + 1 > maxChars) {
        break;
      }
      outLines.push(formatted);
      accChars += formatted.length + 1;
      keptLines += 1;
      ivEnd = ln;
    }
    if (ivEnd >= iv.start) {
      keptIntervals.push({ start: iv.start, end: ivEnd });
      cursor = ivEnd + 1;
    }
  }
  if (cursor <= totalLines) {
    outLines.push(`// ... [omitted L${cursor}-L${totalLines} of ${totalLines}]`);
  }

  return {
    formattedContent: outLines.join('\n'),
    keptLines,
    totalLines,
    wasSliced: keptLines < totalLines,
    keptIntervals,
  };
}

function sliceRawText(lines: string[], startLine: number, endLine: number): string {
  return lines.slice(Math.max(0, startLine - 1), Math.min(lines.length, endLine)).join('\n');
}

export function mergeLineIntervals(intervals: LineInterval[], gapTolerance: number): LineInterval[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: LineInterval[] = [];
  for (const iv of sorted) {
    const last = merged[merged.length - 1];
    if (!last || iv.start > last.end + gapTolerance + 1) {
      merged.push({ ...iv });
    } else {
      last.end = Math.max(last.end, iv.end);
    }
  }
  return merged;
}
