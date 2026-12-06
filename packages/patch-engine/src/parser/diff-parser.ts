import { AiStudioBridgeError } from '@aistudio-bridge/shared';

export interface DiffHunkLine {
  type: 'context' | 'add' | 'delete';
  content: string;
}

export interface DiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: DiffHunkLine[];
}

export interface ParsedFilePatch {
  oldPath: string;
  newPath: string;
  targetPath: string;
  kind: 'modify' | 'create' | 'delete';
  hunks: DiffHunk[];
  rawHeaderLines: string[];
}

export interface ParsedPatch {
  files: ParsedFilePatch[];
  rawPatch: string;
}

const FENCED_DIFF_RE = /```(?:diff|patch|udiff)\s*\r?\n([\s\S]*?)```/gi;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Extracts unified diff content from a Markdown response or raw diff string.
 */
export function extractUnifiedDiffFromResponse(responseText: string): string | null {
  const blocks: string[] = [];
  for (const match of responseText.matchAll(FENCED_DIFF_RE)) {
    const body = match[1]?.trim();
    if (body && (body.includes('--- ') || body.includes('diff --git'))) {
      blocks.push(body);
    }
  }

  if (blocks.length > 0) {
    return `${blocks.join('\n\n')}\n`;
  }

  // Fallback: detect raw unified diff starting with diff --git or --- a/ and stop before trailing prose
  const lines = responseText.split(/\r?\n/);
  const startIdx = lines.findIndex(
    (line, idx) =>
      line.startsWith('diff --git ') ||
      (line.startsWith('--- ') && (lines[idx + 1]?.startsWith('+++ ') ?? false)),
  );
  if (startIdx === -1) {
    return null;
  }

  const collected: string[] = [];
  let inHunk = false;
  let remOld = 0;
  let remNew = 0;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i]!;
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('index ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ')
    ) {
      inHunk = false;
      collected.push(line);
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      inHunk = true;
      remOld = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      remNew = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      collected.push(line);
      continue;
    }

    if (inHunk) {
      if (line === '\\ No newline at end of file') {
        collected.push(line);
        continue;
      }
      if (remOld > 0 || remNew > 0) {
        if (line.startsWith('+')) {
          remNew -= 1;
          collected.push(line);
          continue;
        }
        if (line.startsWith('-')) {
          remOld -= 1;
          collected.push(line);
          continue;
        }
        if (line.startsWith(' ') || line === '') {
          remOld -= 1;
          remNew -= 1;
          collected.push(line);
          continue;
        }
      }
      inHunk = false;
    }

    if (line.trim() === '') {
      collected.push(line);
      continue;
    }

    // Stop when non-diff prose appears outside an active hunk
    break;
  }

  const joined = collected.join('\n').trim();
  return joined ? `${joined}\n` : null;
}

export function parseUnifiedDiff(patchText: string): ParsedPatch {
  const normalized = patchText.replace(/\r\n/g, '\n').trim();
  if (!normalized) {
    throw new AiStudioBridgeError('INVALID_INPUT', 'Patch content is empty.');
  }

  const lines = normalized.split('\n');
  const files: ParsedFilePatch[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Skip blank lines or preamble lines before next diff header
    if (!line.startsWith('diff --git ') && !line.startsWith('--- ')) {
      i += 1;
      continue;
    }

    const rawHeaderLines: string[] = [];
    if (line.startsWith('diff --git ')) {
      rawHeaderLines.push(line);
      i += 1;
      while (
        i < lines.length &&
        !lines[i]!.startsWith('--- ') &&
        !lines[i]!.startsWith('diff --git ')
      ) {
        rawHeaderLines.push(lines[i]!);
        i += 1;
      }
    }

    const oldLine = lines[i];
    const newLine = lines[i + 1];
    if (!oldLine?.startsWith('--- ') || !newLine?.startsWith('+++ ')) {
      throw new AiStudioBridgeError(
        'INVALID_INPUT',
        `Malformed unified diff header near line ${i + 1}: expected '---' followed by '+++'`,
      );
    }

    const oldPath = parseDiffPath(oldLine.slice(4));
    const newPath = parseDiffPath(newLine.slice(4));
    rawHeaderLines.push(oldLine, newLine);
    i += 2;

    const kind: ParsedFilePatch['kind'] =
      oldPath === '/dev/null' ? 'create' : newPath === '/dev/null' ? 'delete' : 'modify';
    const targetPath = kind === 'delete' ? oldPath : newPath;

    const hunks: DiffHunk[] = [];
    while (
      i < lines.length &&
      !lines[i]!.startsWith('diff --git ') &&
      !(lines[i]!.startsWith('--- ') && (lines[i + 1]?.startsWith('+++ ') ?? false))
    ) {
      const current = lines[i]!;
      if (!current.startsWith('@@ ')) {
        if (current.trim() === '') {
          i += 1;
          continue;
        }
        throw new AiStudioBridgeError(
          'INVALID_INPUT',
          `Unexpected line outside hunk in diff for ${targetPath} at line ${i + 1}: ${current}`,
        );
      }

      const match = HUNK_HEADER_RE.exec(current);
      if (!match) {
        throw new AiStudioBridgeError(
          'INVALID_INPUT',
          `Invalid hunk header in ${targetPath} at line ${i + 1}: ${current}`,
        );
      }

      const oldStart = Number(match[1]);
      const oldCount = match[2] !== undefined ? Number(match[2]) : 1;
      const newStart = Number(match[3]);
      const newCount = match[4] !== undefined ? Number(match[4]) : 1;
      const hunkLines: DiffHunkLine[] = [];
      let seenOld = 0;
      let seenNew = 0;
      i += 1;

      while (i < lines.length) {
        const hLine = lines[i]!;
        if (
          hLine.startsWith('@@ ') ||
          hLine.startsWith('diff --git ') ||
          (hLine.startsWith('--- ') && (lines[i + 1]?.startsWith('+++ ') ?? false))
        ) {
          break;
        }
        if (hLine === '\\ No newline at end of file') {
          i += 1;
          continue;
        }

        // If hunk counts are already satisfied and we hit an empty separator line, stop this hunk
        if (hLine === '' && seenOld >= oldCount && seenNew >= newCount) {
          break;
        }

        if (hLine.startsWith('+')) {
          hunkLines.push({ type: 'add', content: hLine.slice(1) });
          seenNew += 1;
        } else if (hLine.startsWith('-')) {
          hunkLines.push({ type: 'delete', content: hLine.slice(1) });
          seenOld += 1;
        } else if (hLine.startsWith(' ')) {
          hunkLines.push({ type: 'context', content: hLine.slice(1) });
          seenOld += 1;
          seenNew += 1;
        } else if (hLine === '') {
          // Markdown formatters sometimes strip the leading space on empty context lines inside a hunk
          hunkLines.push({ type: 'context', content: '' });
          seenOld += 1;
          seenNew += 1;
        } else {
          break;
        }
        i += 1;
      }

      hunks.push({
        oldStart,
        oldCount,
        newStart,
        newCount,
        header: current,
        lines: hunkLines,
      });
    }

    if (hunks.length === 0) {
      throw new AiStudioBridgeError(
        'INVALID_INPUT',
        `File patch for ${targetPath} contains no hunks.`,
      );
    }

    files.push({
      oldPath,
      newPath,
      targetPath,
      kind,
      hunks,
      rawHeaderLines,
    });
  }

  if (files.length === 0) {
    throw new AiStudioBridgeError('INVALID_INPUT', 'No valid unified diff file entries found.');
  }

  return {
    files,
    rawPatch: `${normalized}\n`,
  };
}

function parseDiffPath(raw: string): string {
  const token = raw.trim().split(/\t/)[0]?.trim() ?? '';
  if (token === '/dev/null') {
    return token;
  }
  return token.replace(/^[ab]\//, '');
}
