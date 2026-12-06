import fs from 'node:fs';
import path from 'node:path';
import {
  AiStudioBridgeError,
  assertRealpathWithinBase,
  normalizeAiStudioToolbarGlue,
} from '@aistudio-bridge/shared';
import { z } from 'zod';
import { splitLinesPreservingStructure } from '../validator/patch-validator.js';

const JsonEditOperationSchema = z.object({
  target: z.string().min(1),
  replacement: z.string(),
});

const JsonFilePatchEntrySchema = z.object({
  path: z.string().min(1),
  mode: z.enum(['edit', 'patch', 'overwrite', 'create', 'delete']),
  edits: z.array(JsonEditOperationSchema).optional(),
  content: z.string().optional(),
  full_content: z.string().optional(),
});

export const JsonPatchResponseSchema = z.object({
  summary: z.string().optional(),
  files: z.array(JsonFilePatchEntrySchema).min(1),
});

export type JsonPatchResponse = z.infer<typeof JsonPatchResponseSchema>;
export type JsonFilePatchEntry = z.infer<typeof JsonFilePatchEntrySchema>;

const FORBIDDEN_JSON_TARGETS: readonly RegExp[] = [
  /^\.git(?:\/|$)/,
  /^\.env(?:\.|$)/,
  /(?:^|\/)\.env(?:\.|$)/,
  /\.(?:pem|key|p12|pfx|crt)$/i,
  /(?:^|\/)id_(?:rsa|ed25519)$/i,
];

/**
 * Extracts a structured JSON edit payload (`{ files: [...] }`) from raw JSON or fenced ```json blocks.
 */
export function extractJsonPatchFromResponse(responseText: string): JsonPatchResponse | null {
  const trimmed = normalizeAiStudioToolbarGlue(responseText).trim();
  if (!trimmed) {
    return null;
  }

  const candidates: string[] = [];
  if (trimmed.startsWith('{')) {
    candidates.push(trimmed);
  }

  const fenceRe = /```(?:json|jsonc)?\s*\r?\n([\s\S]*?)```/gi;
  for (const match of trimmed.matchAll(fenceRe)) {
    const body = match[1]?.trim();
    if (body && body.startsWith('{') && body.includes('"files"')) {
      candidates.push(body);
    }
  }

  for (const raw of candidates) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      const validated = JsonPatchResponseSchema.safeParse(parsed);
      if (validated.success) {
        return validated.data;
      }
    } catch {
      // Try next candidate block
    }
  }

  return null;
}

/**
 * Validates JSON file operations against repositoryRoot, applies edits in memory,
 * and computes a deterministic unified diff patch with exact hunk counts.
 */
export function buildUnifiedDiffFromJsonPatch(
  jsonPatch: JsonPatchResponse,
  repositoryRoot: string,
): string {
  const resolvedRoot = path.resolve(repositoryRoot);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new AiStudioBridgeError('NOT_FOUND', `Repository root does not exist: ${repositoryRoot}`);
  }

  const fileDiffs: string[] = [];

  for (const entry of jsonPatch.files) {
    const relPath = entry.path.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!relPath || relPath === '/dev/null') {
      throw new AiStudioBridgeError('INVALID_INPUT', `Invalid target path in JSON patch: "${entry.path}"`);
    }
    if (FORBIDDEN_JSON_TARGETS.some((re) => re.test(relPath))) {
      throw new AiStudioBridgeError(
        'PATH_TRAVERSAL',
        `Refusing to modify protected/sensitive path: ${relPath}`,
      );
    }

    const absTarget = assertRealpathWithinBase(resolvedRoot, relPath);
    const exists = fs.existsSync(absTarget);
    const originalContent = exists ? fs.readFileSync(absTarget, 'utf8') : null;

    let oldLines: string[] = [];
    let newLines: string[] = [];
    let oldHeader = `a/${relPath}`;
    let newHeader = `b/${relPath}`;

    if (entry.mode === 'delete') {
      if (!exists || originalContent === null) {
        throw new AiStudioBridgeError(
          'NOT_FOUND',
          `Cannot delete "${relPath}" because it does not exist.`,
        );
      }
      oldLines = splitLinesPreservingStructure(originalContent);
      newLines = [];
      newHeader = '/dev/null';
    } else if (entry.mode === 'create') {
      if (exists) {
        throw new AiStudioBridgeError(
          'INVALID_INPUT',
          `Cannot create "${relPath}" because it already exists. Use mode "edit" or "overwrite".`,
        );
      }
      const nextContent = entry.full_content ?? entry.content ?? '';
      oldHeader = '/dev/null';
      oldLines = [];
      newLines = splitLinesPreservingStructure(nextContent);
    } else if (entry.mode === 'overwrite') {
      const nextContent = entry.full_content ?? entry.content;
      if (nextContent === undefined) {
        throw new AiStudioBridgeError(
          'INVALID_INPUT',
          `JSON patch entry for "${relPath}" with mode "overwrite" requires "content" or "full_content".`,
        );
      }
      if (!exists || originalContent === null) {
        oldHeader = '/dev/null';
        oldLines = [];
      } else {
        oldLines = splitLinesPreservingStructure(originalContent);
      }
      newLines = splitLinesPreservingStructure(nextContent);
    } else {
      // mode: 'edit' | 'patch'
      if (!exists || originalContent === null) {
        throw new AiStudioBridgeError(
          'NOT_FOUND',
          `Cannot edit "${relPath}" because it does not exist. Use mode "create" or "overwrite".`,
        );
      }
      const edits = entry.edits ?? [];
      if (edits.length === 0) {
        throw new AiStudioBridgeError(
          'INVALID_INPUT',
          `JSON patch entry for "${relPath}" with mode "${entry.mode}" must include non-empty "edits".`,
        );
      }

      const updatedContent = applySearchReplaceEdits(relPath, originalContent, edits);
      oldLines = splitLinesPreservingStructure(originalContent);
      newLines = splitLinesPreservingStructure(updatedContent);
    }

    const diffBlock = createUnifiedDiffForFile(oldHeader, newHeader, oldLines, newLines);
    if (diffBlock) {
      fileDiffs.push(diffBlock);
    }
  }

  if (fileDiffs.length === 0) {
    throw new AiStudioBridgeError(
      'INVALID_INPUT',
      'JSON patch produced no file changes relative to current disk contents.',
    );
  }

  return `${fileDiffs.join('\n')}\n`;
}

function applySearchReplaceEdits(
  relPath: string,
  originalContent: string,
  edits: Array<{ target: string; replacement: string }>,
): string {
  let current = originalContent.replace(/\r\n/g, '\n');

  for (let idx = 0; idx < edits.length; idx++) {
    const edit = edits[idx]!;
    const target = edit.target.replace(/\r\n/g, '\n');
    const replacement = edit.replacement.replace(/\r\n/g, '\n');

    const exactIdx = current.indexOf(target);
    if (exactIdx !== -1) {
      current =
        current.slice(0, exactIdx) +
        replacement +
        current.slice(exactIdx + target.length);
      continue;
    }

    // Whitespace-tolerant fallback: match trimmed line sequence when indentation differs slightly
    const matched = replaceWithTrimmedLineFallback(current, target, replacement);
    if (matched !== null) {
      current = matched;
      continue;
    }

    const snippet = target.split('\n')[0]?.slice(0, 80) ?? '';
    throw new AiStudioBridgeError(
      'INVALID_INPUT',
      `Edit #${idx + 1} target not found in ${relPath} (starts with: ${JSON.stringify(snippet)}).`,
    );
  }

  return current;
}

function replaceWithTrimmedLineFallback(
  source: string,
  target: string,
  replacement: string,
): string | null {
  const srcLines = source.split('\n');
  const tgtLines = target.split('\n').map((l) => l.trim());
  if (tgtLines.length === 0 || tgtLines.every((l) => l === '')) {
    return null;
  }

  const matches: number[] = [];
  for (let i = 0; i <= srcLines.length - tgtLines.length; i++) {
    let ok = true;
    for (let j = 0; j < tgtLines.length; j++) {
      if (srcLines[i + j]!.trim() !== tgtLines[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push(i);
    }
  }

  if (matches.length !== 1) {
    return null;
  }

  const start = matches[0]!;
  const repLines = replacement.split('\n');
  const updated = [...srcLines];
  updated.splice(start, tgtLines.length, ...repLines);
  return updated.join('\n');
}

interface DiffOp {
  type: 'context' | 'delete' | 'add';
  line: string;
}

export function createUnifiedDiffForFile(
  oldHeader: string,
  newHeader: string,
  oldLines: string[],
  newLines: string[],
): string | null {
  if (oldHeader === '/dev/null') {
    if (newLines.length === 0) {
      return [
        `--- ${oldHeader}`,
        `+++ ${newHeader}`,
        '@@ -0,0 +0,0 @@',
      ].join('\n');
    }
    return [
      `--- ${oldHeader}`,
      `+++ ${newHeader}`,
      `@@ -0,0 +1,${newLines.length} @@`,
      ...newLines.map((l) => `+${l}`),
    ].join('\n');
  }

  if (newHeader === '/dev/null') {
    if (oldLines.length === 0) {
      return [
        `--- ${oldHeader}`,
        `+++ ${newHeader}`,
        '@@ -0,0 +0,0 @@',
      ].join('\n');
    }
    return [
      `--- ${oldHeader}`,
      `+++ ${newHeader}`,
      `@@ -1,${oldLines.length} +0,0 @@`,
      ...oldLines.map((l) => `-${l}`),
    ].join('\n');
  }

  const ops = computeLineDiffOps(oldLines, newLines);
  if (!ops.some((op) => op.type !== 'context')) {
    return null;
  }

  const hunks = groupOpsIntoUnifiedHunks(ops, 3);
  return [
    `--- ${oldHeader}`,
    `+++ ${newHeader}`,
    ...hunks,
  ].join('\n');
}

function computeLineDiffOps(oldLines: string[], newLines: string[]): DiffOp[] {
  let prefixLen = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefixLen < minLen && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    oldLines[oldLines.length - 1 - suffixLen] === newLines[newLines.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const midOld = oldLines.slice(prefixLen, oldLines.length - suffixLen);
  const midNew = newLines.slice(prefixLen, newLines.length - suffixLen);

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefixLen; i++) {
    ops.push({ type: 'context', line: oldLines[i]! });
  }

  if (midOld.length * midNew.length <= 400_000) {
    const m = midOld.length;
    const n = midNew.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const width = n + 1;

    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) {
          dp[i * width + j] = 1 + dp[(i + 1) * width + (j + 1)]!;
        } else {
          const down = dp[(i + 1) * width + j]!;
          const right = dp[i * width + (j + 1)]!;
          dp[i * width + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'context', line: midOld[i]! });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j]! >= dp[i * width + (j + 1)]!) {
        ops.push({ type: 'delete', line: midOld[i]! });
        i += 1;
      } else {
        ops.push({ type: 'add', line: midNew[j]! });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: 'delete', line: midOld[i++]! });
    }
    while (j < n) {
      ops.push({ type: 'add', line: midNew[j++]! });
    }
  } else {
    for (const line of midOld) {
      ops.push({ type: 'delete', line });
    }
    for (const line of midNew) {
      ops.push({ type: 'add', line });
    }
  }

  for (let i = oldLines.length - suffixLen; i < oldLines.length; i++) {
    ops.push({ type: 'context', line: oldLines[i]! });
  }

  return ops;
}

function groupOpsIntoUnifiedHunks(ops: DiffOp[], contextLines: number): string[] {
  const changeIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]!.type !== 'context') {
      changeIndices.push(i);
    }
  }

  if (changeIndices.length === 0) {
    return [];
  }

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const last = ranges[ranges.length - 1];
    if (last && start <= last.end + 1) {
      last.end = Math.max(last.end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  // Precompute 1-based old/new line numbers before each op index
  const oldLineBefore = new Int32Array(ops.length + 1);
  const newLineBefore = new Int32Array(ops.length + 1);
  let oldCursor = 1;
  let newCursor = 1;
  for (let i = 0; i < ops.length; i++) {
    oldLineBefore[i] = oldCursor;
    newLineBefore[i] = newCursor;
    const t = ops[i]!.type;
    if (t === 'context' || t === 'delete') {
      oldCursor += 1;
    }
    if (t === 'context' || t === 'add') {
      newCursor += 1;
    }
  }

  const out: string[] = [];
  for (const range of ranges) {
    const slice = ops.slice(range.start, range.end + 1);
    const oldCount = slice.filter((o) => o.type !== 'add').length;
    const newCount = slice.filter((o) => o.type !== 'delete').length;
    const oldStart = oldCount === 0 ? Math.max(0, oldLineBefore[range.start]! - 1) : oldLineBefore[range.start]!;
    const newStart = newCount === 0 ? Math.max(0, newLineBefore[range.start]! - 1) : newLineBefore[range.start]!;

    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const prefix = op.type === 'context' ? ' ' : op.type === 'add' ? '+' : '-';
      out.push(`${prefix}${op.line}`);
    }
  }

  return out;
}
