import { AntiStudioBridgeError, normalizeAiStudioToolbarGlue } from '@anti-studio-bridge/shared';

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

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Extracts fenced diff blocks using line-by-line fence depth/char tracking so inner backticks
 * (or backtick lines inside markdown diffs) do not prematurely truncate extraction.
 */
function extractFencedDiffBlocks(responseText: string): string[] {
  const lines = responseText.split(/\r?\n/);
  const blocks: string[] = [];
  let inFence = false;
  let fenceLen = 0;
  let isDiffFence = false;
  let buffer: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!inFence) {
      const openMatch = /^(`{3,})\s*([a-z0-9_-]+)?\s*$/i.exec(line.trim());
      if (openMatch) {
        inFence = true;
        fenceLen = openMatch[1]!.length;
        const lang = (openMatch[2] ?? '').toLowerCase();
        isDiffFence = lang === 'diff' || lang === 'patch' || lang === 'udiff';
        buffer = [];
      }
      continue;
    }

    const closeMatch = /^(`{3,})\s*$/.exec(line.trim());
    if (closeMatch && closeMatch[1]!.length >= fenceLen) {
      // Only close if the following line does not clearly continue the unified diff
      const nextLine = lines[i + 1];
      const continuesDiff =
        nextLine !== undefined &&
        (/^[+\-\\]/.test(nextLine) ||
          nextLine.startsWith('@@ ') ||
          nextLine.startsWith('diff --git ') ||
          (nextLine.startsWith('--- ') && (lines[i + 2]?.startsWith('+++ ') ?? false)));
      if (!continuesDiff) {
        if (isDiffFence) {
          const body = buffer.join('\n').trim();
          if (body && (body.includes('--- ') || body.includes('diff --git'))) {
            blocks.push(body);
          }
        }
        inFence = false;
        isDiffFence = false;
        buffer = [];
        continue;
      }
    }

    buffer.push(line);
  }

  // Handle unclosed trailing diff fence gracefully
  if (inFence && isDiffFence && buffer.length > 0) {
    const body = buffer.join('\n').trim();
    if (body && (body.includes('--- ') || body.includes('diff --git'))) {
      blocks.push(body);
    }
  }

  return blocks;
}

export function extractUnifiedDiffFromResponse(responseText: string): string | null {
  const cleanedText = normalizeAiStudioToolbarGlue(responseText);
  const blocks = extractFencedDiffBlocks(cleanedText);

  if (blocks.length > 0) {
    return `${blocks.join('\n\n')}\n`;
  }

  // Fallback: detect raw unified diff starting with diff --git or --- a/ and stop before trailing prose
  const lines = cleanedText.split(/\r?\n/);
  const startIdx = lines.findIndex((line, idx) => {
    const next = lines[idx + 1] ?? '';
    if (line.startsWith('diff --git ')) {
      return (
        next.startsWith('--- ') ||
        next.startsWith('index ') ||
        next.startsWith('new file ') ||
        next.startsWith('deleted file ') ||
        next.startsWith('old mode ') ||
        next.startsWith('new mode ') ||
        next.startsWith('rename ') ||
        next.startsWith('similarity ') ||
        next.startsWith('Binary files ')
      );
    }
    return line.startsWith('--- ') && next.startsWith('+++ ');
  });
  if (startIdx === -1) {
    return null;
  }

  const collected: string[] = [];
  let inHunk = false;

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

    if (HUNK_HEADER_RE.test(line)) {
      inHunk = true;
      collected.push(line);
      continue;
    }

    if (inHunk) {
      if (
        line === '\\ No newline at end of file' ||
        line.startsWith('+') ||
        line.startsWith('-') ||
        line.startsWith(' ')
      ) {
        collected.push(line);
        continue;
      }
      if (line === '') {
        // Blank line could be a context line inside the hunk or a separator before next file/prose
        const nextLine = lines[i + 1];
        if (
          nextLine !== undefined &&
          (nextLine.startsWith('+') ||
            nextLine.startsWith('-') ||
            nextLine.startsWith(' ') ||
            nextLine.startsWith('@@ ') ||
            nextLine.startsWith('diff --git ') ||
            (nextLine.startsWith('--- ') && (lines[i + 2]?.startsWith('+++ ') ?? false)))
        ) {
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
    throw new AntiStudioBridgeError('INVALID_INPUT', 'Patch content is empty.');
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
      throw new AntiStudioBridgeError(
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
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          `Unexpected line outside hunk in diff for ${targetPath} at line ${i + 1}: ${current}`,
        );
      }

      const match = HUNK_HEADER_RE.exec(current);
      if (!match) {
        throw new AntiStudioBridgeError(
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

        // Only stop on an empty separator line if header counts are satisfied and the next line is not a hunk line
        const nextHunkLine = lines[i + 1];
        const nextIsBoundary =
          nextHunkLine === undefined ||
          nextHunkLine.startsWith('@@ ') ||
          nextHunkLine.startsWith('diff --git ') ||
          (nextHunkLine.startsWith('--- ') && (lines[i + 2]?.startsWith('+++ ') ?? false));
        const nextContinuesHunk =
          !nextIsBoundary &&
          (nextHunkLine.startsWith('+') ||
            nextHunkLine.startsWith('-') ||
            nextHunkLine.startsWith(' ') ||
            nextHunkLine === '\\ No newline at end of file');
        if (hLine === '' && seenOld >= oldCount && seenNew >= newCount && !nextContinuesHunk) {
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
      throw new AntiStudioBridgeError(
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
    throw new AntiStudioBridgeError('INVALID_INPUT', 'No valid unified diff file entries found.');
  }

  return {
    files,
    rawPatch: `${normalized}\n`,
  };
}

/**
 * Recomputes `@@ -oldStart,oldCount +newStart,newCount @@` line counts from the actual hunk
 * body lines so minor LLM line-counting mistakes do not fail valid diffs.
 */
export function repairHunkCounts(parsed: ParsedPatch): ParsedPatch {
  const repairedFiles: ParsedFilePatch[] = parsed.files.map((file) => {
    const repairedHunks: DiffHunk[] = file.hunks.map((hunk) => {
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
      const match = HUNK_HEADER_RE.exec(hunk.header);
      const suffix = match?.[5] ?? '';
      const header = `@@ -${hunk.oldStart},${actualOld} +${hunk.newStart},${actualNew} @@${suffix}`;
      return {
        ...hunk,
        oldCount: actualOld,
        newCount: actualNew,
        header,
      };
    });

    return {
      ...file,
      hunks: repairedHunks,
    };
  });

  return {
    files: repairedFiles,
    rawPatch: formatParsedPatch(repairedFiles),
  };
}

export function recountUnifiedDiff(patchText: string): string {
  return repairHunkCounts(parseUnifiedDiff(patchText)).rawPatch;
}

function formatParsedPatch(files: ParsedFilePatch[]): string {
  const chunks: string[] = [];
  for (const file of files) {
    chunks.push(...file.rawHeaderLines);
    for (const hunk of file.hunks) {
      chunks.push(hunk.header);
      for (const line of hunk.lines) {
        const prefix = line.type === 'context' ? ' ' : line.type === 'add' ? '+' : '-';
        chunks.push(`${prefix}${line.content}`);
      }
    }
  }
  return `${chunks.join('\n')}\n`;
}

function parseDiffPath(raw: string): string {
  const token = raw.trim().split(/\t/)[0]?.trim() ?? '';
  if (token === '/dev/null') {
    return token;
  }
  return token.replace(/^[ab]\//, '');
}
