import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AntiStudioBridgeError, assertRealpathWithinBase } from '@anti-studio-bridge/shared';
import type { DiffHunk, ParsedFilePatch, ParsedPatch } from '../parser/diff-parser.js';

export interface FileValidationIssue {
  filePath: string;
  severity: 'error' | 'warning';
  code: string;
  message: string;
}

export interface PatchValidationResult {
  valid: boolean;
  canApplySafely: boolean;
  issues: FileValidationIssue[];
  dirtyFiles: string[];
  resolvedTargets: Map<string, string>;
}

const FORBIDDEN_TARGET_PATTERNS: readonly RegExp[] = [
  /^\.git(?:\/|$)/,
  /^\.env(?:\.|$)/,
  /(?:^|\/)\.env(?:\.|$)/,
  /\.(?:pem|key|p12|pfx|crt)$/i,
  /(?:^|\/)id_(?:rsa|ed25519)$/i,
];

export function validateParsedPatch(
  parsed: ParsedPatch,
  repositoryRoot: string,
  options?: { allowDirtyFiles?: boolean },
): PatchValidationResult {
  const resolvedRoot = path.resolve(repositoryRoot);
  if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
    throw new AntiStudioBridgeError(
      'NOT_FOUND',
      `Repository root does not exist: ${repositoryRoot}`,
    );
  }

  const issues: FileValidationIssue[] = [];
  const resolvedTargets = new Map<string, string>();
  const targetPaths: string[] = [];

  for (const filePatch of parsed.files) {
    const rel = filePatch.targetPath;

    if (!rel || rel === '/dev/null') {
      issues.push({
        filePath: rel || '(empty)',
        severity: 'error',
        code: 'INVALID_PATH',
        message: 'Target file path is missing or invalid.',
      });
      continue;
    }

    if (FORBIDDEN_TARGET_PATTERNS.some((re) => re.test(rel))) {
      issues.push({
        filePath: rel,
        severity: 'error',
        code: 'FORBIDDEN_TARGET',
        message: `Refusing to modify protected/sensitive path: ${rel}`,
      });
      continue;
    }

    let absTarget: string;
    try {
      absTarget = assertRealpathWithinBase(resolvedRoot, rel);
    } catch (err) {
      issues.push({
        filePath: rel,
        severity: 'error',
        code: 'PATH_TRAVERSAL',
        message: err instanceof Error ? err.message : `Path traversal blocked: ${rel}`,
      });
      continue;
    }

    resolvedTargets.set(rel, absTarget);
    targetPaths.push(rel);

    validateHunkCounts(filePatch, issues);
    validateFileCompatibility(filePatch, absTarget, issues);
  }

  const dirtyFiles = detectDirtyGitFiles(resolvedRoot, targetPaths);
  if (dirtyFiles.length > 0 && !options?.allowDirtyFiles) {
    for (const dirty of dirtyFiles) {
      issues.push({
        filePath: dirty,
        severity: 'error',
        code: 'UNCOMMITTED_CHANGES',
        message: `Target file "${dirty}" has uncommitted changes in git. Commit/stash or pass allow_dirty=true to apply.`,
      });
    }
  }

  const hasErrors = issues.some((issue) => issue.severity === 'error');
  return {
    valid: !hasErrors,
    canApplySafely: !hasErrors,
    issues,
    dirtyFiles,
    resolvedTargets,
  };
}

function validateHunkCounts(filePatch: ParsedFilePatch, issues: FileValidationIssue[]): void {
  for (const hunk of filePatch.hunks) {
    let actualOld = 0;
    let actualNew = 0;
    for (const line of hunk.lines) {
      if (line.type === 'context') {
        actualOld += 1;
        actualNew += 1;
      } else if (line.type === 'delete') {
        actualOld += 1;
      } else if (line.type === 'add') {
        actualNew += 1;
      }
    }

    if (actualOld !== hunk.oldCount || actualNew !== hunk.newCount) {
      issues.push({
        filePath: filePatch.targetPath,
        severity: 'error',
        code: 'HUNK_COUNT_MISMATCH',
        message: `Hunk ${hunk.header} line counts do not match body (expected -${hunk.oldCount}/+${hunk.newCount}, got -${actualOld}/+${actualNew}).`,
      });
    }
  }
}

function validateFileCompatibility(
  filePatch: ParsedFilePatch,
  absTarget: string,
  issues: FileValidationIssue[],
): void {
  const exists = fs.existsSync(absTarget);

  if (filePatch.kind === 'create') {
    if (exists) {
      issues.push({
        filePath: filePatch.targetPath,
        severity: 'error',
        code: 'TARGET_ALREADY_EXISTS',
        message: `Cannot create new file "${filePatch.targetPath}" because it already exists.`,
      });
    }
    return;
  }

  if (!exists) {
    issues.push({
      filePath: filePatch.targetPath,
      severity: 'error',
      code: 'TARGET_MISSING',
      message: `Target file "${filePatch.targetPath}" does not exist.`,
    });
    return;
  }

  const original = fs.readFileSync(absTarget, 'utf8');
  const sourceLines = splitLinesPreservingStructure(original);

  try {
    applyHunksInMemory(sourceLines, filePatch.hunks);
  } catch (err) {
    issues.push({
      filePath: filePatch.targetPath,
      severity: 'error',
      code: 'HUNK_CONTEXT_MISMATCH',
      message:
        err instanceof Error
          ? err.message
          : `Hunks failed to match existing file ${filePatch.targetPath}`,
    });
  }
}

export function splitLinesPreservingStructure(content: string): string[] {
  if (content === '') {
    return [];
  }
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

export function applyHunksInMemory(originalLines: string[], hunks: DiffHunk[]): string[] {
  const result = [...originalLines];
  let cumulativeDelta = 0;

  for (const hunk of hunks) {
    const expectedLines = hunk.lines
      .filter((l) => l.type === 'context' || l.type === 'delete')
      .map((l) => l.content);

    const replacementLines = hunk.lines
      .filter((l) => l.type === 'context' || l.type === 'add')
      .map((l) => l.content);

    // Pure insertion at line 0 (empty file or start of file)
    const approxIndex =
      hunk.oldStart === 0 ? 0 : Math.max(0, hunk.oldStart - 1 + cumulativeDelta);

    const matchedIndex = findHunkMatchIndex(result, expectedLines, approxIndex);
    if (matchedIndex === -1) {
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        `Hunk ${hunk.header} does not match file content around line ${hunk.oldStart}.`,
      );
    }

    result.splice(matchedIndex, expectedLines.length, ...replacementLines);
    cumulativeDelta += replacementLines.length - expectedLines.length;
  }

  return result;
}

function findHunkMatchIndex(
  fileLines: string[],
  expectedLines: string[],
  approxIndex: number,
): number {
  if (expectedLines.length === 0) {
    return Math.min(approxIndex, fileLines.length);
  }

  const maxOffset = 40;
  for (let offset = 0; offset <= maxOffset; offset++) {
    const forward = approxIndex + offset;
    if (matchesAt(fileLines, expectedLines, forward)) {
      return forward;
    }
    if (offset > 0) {
      const backward = approxIndex - offset;
      if (backward >= 0 && matchesAt(fileLines, expectedLines, backward)) {
        return backward;
      }
    }
  }
  return -1;
}

function matchesAt(fileLines: string[], expected: string[], startIndex: number): boolean {
  if (startIndex < 0 || startIndex + expected.length > fileLines.length) {
    return false;
  }
  for (let i = 0; i < expected.length; i++) {
    if (fileLines[startIndex + i] !== expected[i]) {
      return false;
    }
  }
  return true;
}

export function detectDirtyGitFiles(repositoryRoot: string, relPaths: string[]): string[] {
  if (relPaths.length === 0) {
    return [];
  }
  try {
    const inside = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (inside !== 'true') {
      return [];
    }

    const out = execFileSync('git', ['status', '--porcelain', '--', ...relPaths], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    return out
      .split(/\r?\n/)
      .map((line) => line.slice(3).trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}
