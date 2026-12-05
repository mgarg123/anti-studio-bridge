import { parseSync } from 'oxc-parser';

export interface AstSymbolRange {
  name: string;
  kind: 'import' | 'type' | 'function' | 'class' | 'method' | 'variable' | 'other';
  startLine: number;
  endLine: number;
  exported: boolean;
  textLower: string;
}

export interface TsAstAnalysis {
  imports: string[];
  exportedSymbols: string[];
  ranges: AstSymbolRange[];
}

export interface SlicedFileResult {
  formattedContent: string;
  keptLines: number;
  totalLines: number;
  wasSliced: boolean;
}

const TS_JS_EXT_SET = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

export function isTsJsExtension(ext: string): boolean {
  return TS_JS_EXT_SET.has(ext.toLowerCase());
}

export function analyzeTypeScriptAst(filePath: string, content: string): TsAstAnalysis {
  const result = parseSync(filePath, content, { sourceType: 'unambiguous' });
  const lineOffsets = computeLineStartOffsets(content);
  const toLine = (offset: number): number => offsetToLine(lineOffsets, offset);

  const imports = new Set<string>();
  const exportedSymbols = new Set<string>();
  const ranges: AstSymbolRange[] = [];

  for (const imp of result.module.staticImports) {
    if (imp.moduleRequest?.value) {
      imports.add(imp.moduleRequest.value);
    }
  }

  for (const exp of result.module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.moduleRequest?.value) {
        imports.add(entry.moduleRequest.value);
      }
      if (entry.exportName.name && entry.exportName.name !== 'default') {
        exportedSymbols.add(entry.exportName.name);
      }
    }
  }

  for (const dyn of result.module.dynamicImports) {
    const raw = content.slice(dyn.moduleRequest.start, dyn.moduleRequest.end).trim();
    const match = /^['"]([^'"]+)['"]$/.exec(raw);
    if (match?.[1]) {
      imports.add(match[1]);
    }
  }

  // Also detect CommonJS require('...') via AST walk on CallExpression nodes
  collectCommonJsRequires(result.program, imports);

  for (const stmt of result.program.body) {
    const startLine = toLine(stmt.start);
    const endLine = toLine(Math.max(stmt.start, stmt.end - 1));
    const textLower = content.slice(stmt.start, stmt.end).toLowerCase();

    if (stmt.type === 'ImportDeclaration') {
      ranges.push({
        name: stmt.source.value,
        kind: 'import',
        startLine,
        endLine,
        exported: false,
        textLower,
      });
      continue;
    }

    if (stmt.type === 'ExportAllDeclaration') {
      ranges.push({
        name: stmt.source.value,
        kind: 'import',
        startLine,
        endLine,
        exported: true,
        textLower,
      });
      continue;
    }

    const exported =
      stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration';
    const decl =
      stmt.type === 'ExportNamedDeclaration' || stmt.type === 'ExportDefaultDeclaration'
        ? stmt.declaration
        : stmt;

    if (!decl) {
      ranges.push({
        name: '(re-export)',
        kind: 'import',
        startLine,
        endLine,
        exported: true,
        textLower,
      });
      continue;
    }

    if (decl.type === 'FunctionDeclaration') {
      const name = decl.id?.name ?? '(default)';
      if (exported && decl.id?.name) {
        exportedSymbols.add(decl.id.name);
      }
      ranges.push({ name, kind: 'function', startLine, endLine, exported, textLower });
      continue;
    }

    if (decl.type === 'ClassDeclaration') {
      const name = decl.id?.name ?? '(default)';
      if (exported && decl.id?.name) {
        exportedSymbols.add(decl.id.name);
      }
      const classLineCount = endLine - startLine + 1;
      if (classLineCount > 100 && decl.body?.body) {
        ranges.push({
          name: `${name} (header)`,
          kind: 'class',
          startLine,
          endLine: Math.min(endLine, startLine + 2),
          exported,
          textLower: name.toLowerCase(),
        });
        for (const member of decl.body.body) {
          const mStart = toLine(member.start);
          const mEnd = toLine(Math.max(member.start, member.end - 1));
          const mName =
            'key' in member && member.key && member.key.type === 'Identifier'
              ? member.key.name
              : '(member)';
          ranges.push({
            name: `${name}.${mName}`,
            kind: 'method',
            startLine: mStart,
            endLine: mEnd,
            exported,
            textLower: content.slice(member.start, member.end).toLowerCase(),
          });
        }
        ranges.push({
          name: `${name} (closing)`,
          kind: 'class',
          startLine: endLine,
          endLine,
          exported,
          textLower: '',
        });
      } else {
        ranges.push({ name, kind: 'class', startLine, endLine, exported, textLower });
      }
      continue;
    }

    if (
      decl.type === 'TSInterfaceDeclaration' ||
      decl.type === 'TSTypeAliasDeclaration' ||
      decl.type === 'TSEnumDeclaration'
    ) {
      const name = decl.id.name;
      if (exported) {
        exportedSymbols.add(name);
      }
      ranges.push({ name, kind: 'type', startLine, endLine, exported, textLower });
      continue;
    }

    if (decl.type === 'VariableDeclaration') {
      const names: string[] = [];
      for (const d of decl.declarations) {
        if (d.id.type === 'Identifier') {
          names.push(d.id.name);
          if (exported) {
            exportedSymbols.add(d.id.name);
          }
        }
      }
      ranges.push({
        name: names.join(', ') || '(var)',
        kind: 'variable',
        startLine,
        endLine,
        exported,
        textLower,
      });
      continue;
    }

    ranges.push({ name: '(stmt)', kind: 'other', startLine, endLine, exported, textLower });
  }

  return {
    imports: Array.from(imports),
    exportedSymbols: Array.from(exportedSymbols),
    ranges,
  };
}

export function sliceLargeSourceFile(params: {
  filePath: string;
  extension: string;
  content: string;
  keywords: string[];
  minLinesToSlice?: number;
}): SlicedFileResult {
  const lines = params.content.split(/\r?\n/);
  const totalLines = lines.length;
  const threshold = params.minLinesToSlice ?? 220;

  if (totalLines <= threshold || !isTsJsExtension(params.extension)) {
    return {
      formattedContent: formatNumberedLines(lines),
      keptLines: totalLines,
      totalLines,
      wasSliced: false,
    };
  }

  const analysis = analyzeTypeScriptAst(params.filePath, params.content);
  const selectedIntervals: Array<{ start: number; end: number }> = [];

  for (const r of analysis.ranges) {
    if (r.kind === 'import' || r.kind === 'class') {
      selectedIntervals.push({ start: r.startLine, end: r.endLine });
      continue;
    }
    if (r.kind === 'type' && r.exported && r.endLine - r.startLine <= 30) {
      selectedIntervals.push({ start: r.startLine, end: r.endLine });
      continue;
    }
    const nameLower = r.name.toLowerCase();
    const matchesKeyword = params.keywords.some(
      (kw) => nameLower.includes(kw) || r.textLower.includes(kw),
    );
    if (matchesKeyword) {
      selectedIntervals.push({ start: r.startLine, end: r.endLine });
    }
  }

  if (selectedIntervals.length === 0) {
    return {
      formattedContent: formatNumberedLines(lines),
      keptLines: totalLines,
      totalLines,
      wasSliced: false,
    };
  }

  const merged = mergeLineIntervals(selectedIntervals, 2);
  const keptLines = merged.reduce((sum, iv) => sum + (iv.end - iv.start + 1), 0);

  if (keptLines > totalLines * 0.75) {
    return {
      formattedContent: formatNumberedLines(lines),
      keptLines: totalLines,
      totalLines,
      wasSliced: false,
    };
  }

  const width = String(totalLines).length;
  const outLines: string[] = [];
  let cursor = 1;

  for (const iv of merged) {
    if (iv.start > cursor) {
      outLines.push(`// ... [omitted lines ${cursor}-${iv.start - 1} of ${totalLines}]`);
    }
    for (let ln = iv.start; ln <= iv.end; ln++) {
      const text = lines[ln - 1] ?? '';
      outLines.push(`${String(ln).padStart(width, ' ')}: ${text}`);
    }
    cursor = iv.end + 1;
  }
  if (cursor <= totalLines) {
    outLines.push(`// ... [omitted lines ${cursor}-${totalLines} of ${totalLines}]`);
  }

  return {
    formattedContent: outLines.join('\n'),
    keptLines,
    totalLines,
    wasSliced: true,
  };
}

function computeLineStartOffsets(content: string): number[] {
  const offsets = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function offsetToLine(lineOffsets: number[], offset: number): number {
  let lo = 0;
  let hi = lineOffsets.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineOffsets[mid]! <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hi + 1;
}

function mergeLineIntervals(
  intervals: Array<{ start: number; end: number }>,
  gapTolerance: number,
): Array<{ start: number; end: number }> {
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number }> = [];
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

export function formatNumberedLines(lines: string[]): string {
  const width = String(lines.length).length;
  return lines
    .map((line, index) => `${String(index + 1).padStart(width, ' ')}: ${line}`)
    .join('\n');
}

function collectCommonJsRequires(root: unknown, imports: Set<string>): void {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') {
      continue;
    }
    if (Array.isArray(node)) {
      for (const item of node) {
        stack.push(item);
      }
      continue;
    }

    const record = node as Record<string, unknown>;
    if (record['type'] === 'CallExpression') {
      const callee = record['callee'] as Record<string, unknown> | undefined;
      const args = record['arguments'] as Array<Record<string, unknown>> | undefined;
      if (
        callee?.['type'] === 'Identifier' &&
        callee['name'] === 'require' &&
        args &&
        args.length > 0 &&
        args[0]?.['type'] === 'Literal' &&
        typeof args[0]['value'] === 'string' &&
        args[0]['value'].length > 0
      ) {
        imports.add(args[0]['value']);
      }
    }

    for (const value of Object.values(record)) {
      if (value && typeof value === 'object') {
        stack.push(value);
      }
    }
  }
}
