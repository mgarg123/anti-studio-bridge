export type LineIntervalTuple = [number, number];

export interface ComputeUnifiedDiffDeltaOptions {
  relativePath: string;
  previousContent: string;
  currentContent: string;
  contextLines?: number;
  maxChangeRatio?: number;
}

export interface DiffDeltaResult {
  kind: 'unchanged' | 'diff' | 'fallback_too_large';
  diffText: string;
  addedLines: number;
  removedLines: number;
  changeRatio: number;
}

type DiffOp = { type: 'equal' | 'delete' | 'insert'; line: string; oldLine: number; newLine: number };

const DEFAULT_CONTEXT_LINES = 3;
const DEFAULT_MAX_CHANGE_RATIO = 0.5;
const MAX_DP_CELLS = 2_500_000;

export function computeUnifiedDiffDelta(options: ComputeUnifiedDiffDeltaOptions): DiffDeltaResult {
  const contextLines = options.contextLines ?? DEFAULT_CONTEXT_LINES;
  const maxChangeRatio = options.maxChangeRatio ?? DEFAULT_MAX_CHANGE_RATIO;

  if (options.previousContent === options.currentContent) {
    return {
      kind: 'unchanged',
      diffText: '',
      addedLines: 0,
      removedLines: 0,
      changeRatio: 0,
    };
  }

  const oldLines = splitLinesPreserveEmpty(options.previousContent);
  const newLines = splitLinesPreserveEmpty(options.currentContent);

  // Trim identical prefix and suffix so localized edits in huge files run in O(N)
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const oldMid = oldLines.slice(prefix, oldLines.length - suffix);
  const newMid = newLines.slice(prefix, newLines.length - suffix);

  // Guard against quadratic memory blowup on massive rewritten files
  if (oldMid.length * newMid.length > MAX_DP_CELLS) {
    const approxChanged = Math.max(oldMid.length, newMid.length);
    const total = Math.max(1, newLines.length);
    const ratio = approxChanged / total;
    return {
      kind: 'fallback_too_large',
      diffText: '',
      addedLines: newMid.length,
      removedLines: oldMid.length,
      changeRatio: ratio,
    };
  }

  const midOps = computeLcsOps(oldMid, newMid, prefix + 1, prefix + 1);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'equal', line: oldLines[i]!, oldLine: i + 1, newLine: i + 1 });
  }
  ops.push(...midOps);
  const oldSuffixStart = oldLines.length - suffix;
  const newSuffixStart = newLines.length - suffix;
  for (let i = 0; i < suffix; i++) {
    ops.push({
      type: 'equal',
      line: oldLines[oldSuffixStart + i]!,
      oldLine: oldSuffixStart + i + 1,
      newLine: newSuffixStart + i + 1,
    });
  }

  let addedLines = 0;
  let removedLines = 0;
  for (const op of ops) {
    if (op.type === 'insert') addedLines += 1;
    else if (op.type === 'delete') removedLines += 1;
  }

  if (addedLines === 0 && removedLines === 0) {
    return {
      kind: 'unchanged',
      diffText: '',
      addedLines: 0,
      removedLines: 0,
      changeRatio: 0,
    };
  }

  const hunks = buildUnifiedHunks(ops, contextLines);
  const diffText = [
    `--- a/${options.relativePath}`,
    `+++ b/${options.relativePath}`,
    ...hunks,
  ].join('\n');

  const charRatio = diffText.length / Math.max(1, options.currentContent.length);
  const lineRatio = (addedLines + removedLines) / Math.max(1, Math.max(oldLines.length, newLines.length));
  const changeRatio = Math.max(charRatio, lineRatio);

  if (changeRatio > maxChangeRatio) {
    return {
      kind: 'fallback_too_large',
      diffText: '',
      addedLines,
      removedLines,
      changeRatio,
    };
  }

  return {
    kind: 'diff',
    diffText,
    addedLines,
    removedLines,
    changeRatio,
  };
}

export function mergeIntervals(intervals: LineIntervalTuple[], gapTolerance = 0): LineIntervalTuple[] {
  if (intervals.length === 0) {
    return [];
  }
  const normalized = intervals
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && s > 0 && e >= s)
    .map(([s, e]): LineIntervalTuple => [Math.floor(s), Math.floor(e)])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const merged: LineIntervalTuple[] = [];
  for (const [start, end] of normalized) {
    const last = merged[merged.length - 1];
    if (!last || start > last[1] + gapTolerance + 1) {
      merged.push([start, end]);
    } else {
      last[1] = Math.max(last[1], end);
    }
  }
  return merged;
}

export function subtractIntervals(
  requested: LineIntervalTuple[],
  alreadySent: LineIntervalTuple[],
): LineIntervalTuple[] {
  const reqMerged = mergeIntervals(requested, 0);
  const sentMerged = mergeIntervals(alreadySent, 0);
  if (reqMerged.length === 0 || sentMerged.length === 0) {
    return reqMerged;
  }

  const result: LineIntervalTuple[] = [];
  for (const [reqStart, reqEnd] of reqMerged) {
    let cursor = reqStart;
    for (const [sentStart, sentEnd] of sentMerged) {
      if (sentEnd < cursor) {
        continue;
      }
      if (sentStart > reqEnd) {
        break;
      }
      if (sentStart > cursor) {
        result.push([cursor, Math.min(reqEnd, sentStart - 1)]);
      }
      cursor = Math.max(cursor, sentEnd + 1);
      if (cursor > reqEnd) {
        break;
      }
    }
    if (cursor <= reqEnd) {
      result.push([cursor, reqEnd]);
    }
  }
  return result;
}

function splitLinesPreserveEmpty(content: string): string[] {
  if (content.length === 0) {
    return [];
  }
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function computeLcsOps(
  oldLines: string[],
  newLines: string[],
  oldOffset: number,
  newOffset: number,
): DiffOp[] {
  const n = oldLines.length;
  const m = newLines.length;
  const width = m + 1;
  const dp = new Int32Array((n + 1) * width);

  for (let i = n - 1; i >= 0; i--) {
    const rowOff = i * width;
    const nextRowOff = (i + 1) * width;
    const oldLine = oldLines[i]!;
    for (let j = m - 1; j >= 0; j--) {
      if (oldLine === newLines[j]!) {
        dp[rowOff + j] = dp[nextRowOff + j + 1]! + 1;
      } else {
        const down = dp[nextRowOff + j]!;
        const right = dp[rowOff + j + 1]!;
        dp[rowOff + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i]! === newLines[j]!) {
      ops.push({
        type: 'equal',
        line: oldLines[i]!,
        oldLine: oldOffset + i,
        newLine: newOffset + j,
      });
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) {
      ops.push({
        type: 'delete',
        line: oldLines[i]!,
        oldLine: oldOffset + i,
        newLine: newOffset + j,
      });
      i += 1;
    } else {
      ops.push({
        type: 'insert',
        line: newLines[j]!,
        oldLine: oldOffset + i,
        newLine: newOffset + j,
      });
      j += 1;
    }
  }
  while (i < n) {
    ops.push({ type: 'delete', line: oldLines[i]!, oldLine: oldOffset + i, newLine: newOffset + j });
    i += 1;
  }
  while (j < m) {
    ops.push({ type: 'insert', line: newLines[j]!, oldLine: oldOffset + i, newLine: newOffset + j });
    j += 1;
  }
  return ops;
}

function buildUnifiedHunks(ops: DiffOp[], contextLines: number): string[] {
  const changeRanges: Array<{ start: number; end: number }> = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== 'equal') {
      const start = Math.max(0, i - contextLines);
      const end = Math.min(ops.length - 1, i + contextLines);
      const prev = changeRanges[changeRanges.length - 1];
      if (prev && start <= prev.end + 1) {
        prev.end = Math.max(prev.end, end);
      } else {
        changeRanges.push({ start, end });
      }
    }
  }

  const out: string[] = [];
  for (const range of changeRanges) {
    const slice = ops.slice(range.start, range.end + 1);
    let oldStart = 0;
    let newStart = 0;
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];

    for (const op of slice) {
      if (op.type === 'equal') {
        if (oldStart === 0) oldStart = op.oldLine;
        if (newStart === 0) newStart = op.newLine;
        oldCount += 1;
        newCount += 1;
        body.push(` ${op.line}`);
      } else if (op.type === 'delete') {
        if (oldStart === 0) oldStart = op.oldLine;
        if (newStart === 0) newStart = op.newLine;
        oldCount += 1;
        body.push(`-${op.line}`);
      } else {
        if (oldStart === 0) oldStart = op.oldLine;
        if (newStart === 0) newStart = op.newLine;
        newCount += 1;
        body.push(`+${op.line}`);
      }
    }

    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`, ...body);
  }

  return out;
}
