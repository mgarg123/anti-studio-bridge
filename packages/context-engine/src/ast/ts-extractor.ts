import { parseSync } from 'oxc-parser';
import type { FileOutline, SupportedLanguage, SymbolOutline } from './types.js';

const TS_JS_EXT_SET = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const TS_EXT_SET = new Set(['.ts', '.tsx', '.mts', '.cts']);

export function isTsJsExtension(ext: string): boolean {
  return TS_JS_EXT_SET.has(ext.toLowerCase());
}

export function computeLineStartOffsets(content: string): number[] {
  const offsets = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

export function offsetToLine(lineOffsets: number[], offset: number): number {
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

export function extractLeadingDocComment(lines: string[], startLine: number): string | undefined {
  let idx = startLine - 2; // 0-based line directly above startLine
  while (idx >= 0 && (lines[idx] ?? '').trim() === '') {
    // Allow at most 1 blank line? Keep strict: only immediately preceding comment
    return undefined;
  }
  if (idx < 0) {
    return undefined;
  }
  const direct = (lines[idx] ?? '').trim();
  if (direct.startsWith('//') || direct.startsWith('#')) {
    const cleaned = direct.replace(/^(?:\/\/+|#+|\/\*+)\s*/, '').trim();
    return cleaned ? truncateInline(cleaned, 120) : undefined;
  }
  if (!direct.endsWith('*/')) {
    return undefined;
  }
  // Scan upwards for /** ... */
  const collected: string[] = [];
  let cursor = idx;
  const limit = Math.max(0, idx - 15);
  while (cursor >= limit) {
    const raw = (lines[cursor] ?? '').trim();
    collected.unshift(raw);
    if (raw.startsWith('/**') || raw.startsWith('/*')) {
      break;
    }
    cursor -= 1;
  }
  for (const raw of collected) {
    const cleaned = raw
      .replace(/^\/\*+\s*/, '')
      .replace(/\*+\/$/, '')
      .replace(/^\*\s?/, '')
      .trim();
    if (cleaned && !cleaned.startsWith('@')) {
      return truncateInline(cleaned, 120);
    }
  }
  return undefined;
}

export function extractTypeScriptOutline(params: {
  relativePath: string;
  extension: string;
  byteSize: number;
  mtimeMs: number;
  content: string;
}): FileOutline {
  const lines = params.content.split(/\r?\n/);
  const lineCount = params.content.length === 0 ? 0 : lines.length;
  const language: SupportedLanguage = TS_EXT_SET.has(params.extension.toLowerCase())
    ? 'typescript'
    : 'javascript';

  const imports = new Set<string>();
  const exportedSymbols = new Set<string>();
  const symbols: SymbolOutline[] = [];

  let parsed: ReturnType<typeof parseSync>;
  try {
    parsed = parseSync(params.relativePath, params.content, { sourceType: 'unambiguous' });
  } catch {
    return fallbackTsOutline(params, lines, lineCount, language);
  }

  const lineOffsets = computeLineStartOffsets(params.content);
  const toLine = (offset: number): number => offsetToLine(lineOffsets, offset);

  for (const imp of parsed.module.staticImports) {
    if (imp.moduleRequest?.value) {
      imports.add(imp.moduleRequest.value);
    }
  }

  for (const exp of parsed.module.staticExports) {
    for (const entry of exp.entries) {
      if (entry.moduleRequest?.value) {
        imports.add(entry.moduleRequest.value);
      }
      if (entry.exportName.name && entry.exportName.name !== 'default') {
        exportedSymbols.add(entry.exportName.name);
      }
    }
  }

  for (const dyn of parsed.module.dynamicImports) {
    const raw = params.content.slice(dyn.moduleRequest.start, dyn.moduleRequest.end).trim();
    const match = /^['"]([^'"]+)['"]$/.exec(raw);
    if (match?.[1]) {
      imports.add(match[1]);
    }
  }

  collectCommonJsRequires(parsed.program, imports);

  for (const stmt of parsed.program.body) {
    const startLine = toLine(stmt.start);
    const endLine = toLine(Math.max(stmt.start, stmt.end - 1));
    const docComment = extractLeadingDocComment(lines, startLine);

    if (stmt.type === 'ImportDeclaration') {
      symbols.push({
        id: `import:${stmt.source.value}`,
        name: stmt.source.value,
        kind: 'import',
        exported: false,
        startLine,
        endLine,
        signature: compactWhitespace(params.content.slice(stmt.start, stmt.end), 160),
      });
      continue;
    }

    if (stmt.type === 'ExportAllDeclaration') {
      symbols.push({
        id: `export:${stmt.source.value}`,
        name: stmt.source.value,
        kind: 'import',
        exported: true,
        startLine,
        endLine,
        signature: compactWhitespace(params.content.slice(stmt.start, stmt.end), 160),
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
      symbols.push({
        id: `re-export:L${startLine}`,
        name: '(re-export)',
        kind: 'import',
        exported: true,
        startLine,
        endLine,
        signature: compactWhitespace(params.content.slice(stmt.start, stmt.end), 160),
      });
      continue;
    }

    if (decl.type === 'FunctionDeclaration') {
      const name = decl.id?.name ?? '(default)';
      if (exported && decl.id?.name) {
        exportedSymbols.add(decl.id.name);
      }
      const bodyStart = readBodyStart(decl) ?? decl.end;
      const signature = extractHeaderSignature(params.content, stmt.start, bodyStart, 200);
      symbols.push({
        id: name,
        name,
        kind: 'function',
        exported,
        startLine,
        endLine,
        signature,
        ...(docComment ? { docComment } : {}),
      });
      continue;
    }

    if (decl.type === 'ClassDeclaration') {
      const name = decl.id?.name ?? '(default)';
      if (exported && decl.id?.name) {
        exportedSymbols.add(decl.id.name);
      }
      const bodyStart = readBodyStart(decl) ?? decl.end;
      const signature = extractHeaderSignature(params.content, stmt.start, bodyStart, 180);
      const children: SymbolOutline[] = [];

      if (decl.body?.body) {
        for (const member of decl.body.body) {
          const mStart = toLine(member.start);
          const mEnd = toLine(Math.max(member.start, member.end - 1));
          const mRec = member as unknown as Record<string, unknown>;
          const mName = extractMemberName(mRec);
          const mDoc = extractLeadingDocComment(lines, mStart);
          const memberBodyStart = readMemberBodyStart(mRec);
          const mKind = memberBodyStart !== null || mRec['type'] === 'MethodDefinition' || mRec['type'] === 'TSAbstractMethodDefinition'
            ? 'method'
            : 'variable';
          const mSig = extractHeaderSignature(
            params.content,
            member.start,
            memberBodyStart ?? member.end,
            180,
          );
          children.push({
            id: `${name}.${mName}`,
            name: mName,
            kind: mKind,
            exported,
            startLine: mStart,
            endLine: mEnd,
            signature: mSig,
            ...(mDoc ? { docComment: mDoc } : {}),
          });
        }
      }

      symbols.push({
        id: name,
        name,
        kind: 'class',
        exported,
        startLine,
        endLine,
        signature,
        ...(docComment ? { docComment } : {}),
        ...(children.length > 0 ? { children } : {}),
      });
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
      const kind =
        decl.type === 'TSInterfaceDeclaration'
          ? 'interface'
          : decl.type === 'TSEnumDeclaration'
            ? 'enum'
            : 'type';
      const bodyStart = readBodyStart(decl) ?? decl.end;
      const signature = extractHeaderSignature(params.content, stmt.start, bodyStart, 180);
      symbols.push({
        id: name,
        name,
        kind,
        exported,
        startLine,
        endLine,
        signature,
        ...(docComment ? { docComment } : {}),
      });
      continue;
    }

    if (decl.type === 'VariableDeclaration') {
      const names: string[] = [];
      let isFuncVar = false;
      let funcBodyStart: number | null = null;
      for (const d of decl.declarations) {
        if (d.id.type === 'Identifier') {
          names.push(d.id.name);
          if (exported) {
            exportedSymbols.add(d.id.name);
          }
        }
        const initRec = d.init as unknown as Record<string, unknown> | null | undefined;
        if (
          initRec &&
          (initRec['type'] === 'ArrowFunctionExpression' ||
            initRec['type'] === 'FunctionExpression')
        ) {
          isFuncVar = true;
          const bStart = readBodyStart(initRec);
          if (bStart !== null && funcBodyStart === null) {
            funcBodyStart = bStart;
          }
        }
      }
      const joinedName = names.join(', ') || '(var)';
      const signature = isFuncVar && funcBodyStart !== null
        ? extractHeaderSignature(params.content, stmt.start, funcBodyStart, 200)
        : extractVariableSignature(params.content, stmt.start, stmt.end, 160);
      symbols.push({
        id: joinedName,
        name: joinedName,
        kind: isFuncVar ? 'function' : 'variable',
        exported,
        startLine,
        endLine,
        signature,
        ...(docComment ? { docComment } : {}),
      });
      continue;
    }

    symbols.push({
      id: `stmt:L${startLine}`,
      name: '(stmt)',
      kind: 'other',
      exported,
      startLine,
      endLine,
      signature: extractHeaderSignature(params.content, stmt.start, stmt.end, 140),
      ...(docComment ? { docComment } : {}),
    });
  }

  return {
    relativePath: params.relativePath,
    extension: params.extension,
    byteSize: params.byteSize,
    mtimeMs: params.mtimeMs,
    lineCount,
    language,
    imports: Array.from(imports),
    exportedSymbols: Array.from(exportedSymbols),
    symbols,
  };
}

function fallbackTsOutline(
  params: {
    relativePath: string;
    extension: string;
    byteSize: number;
    mtimeMs: number;
    content: string;
  },
  _lines: string[],
  lineCount: number,
  language: SupportedLanguage,
): FileOutline {
  const imports = new Set<string>();
  const exportedSymbols = new Set<string>();
  const importRe =
    /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of params.content.matchAll(importRe)) {
    const spec = m[1] ?? m[2];
    if (spec) {
      imports.add(spec);
    }
  }
  const exportRe =
    /export\s+(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  for (const m of params.content.matchAll(exportRe)) {
    if (m[1]) {
      exportedSymbols.add(m[1]);
    }
  }
  return {
    relativePath: params.relativePath,
    extension: params.extension,
    byteSize: params.byteSize,
    mtimeMs: params.mtimeMs,
    lineCount,
    language,
    imports: Array.from(imports),
    exportedSymbols: Array.from(exportedSymbols),
    symbols: [],
  };
}

function readBodyStart(node: unknown): number | null {
  if (!node || typeof node !== 'object') {
    return null;
  }
  const rec = node as Record<string, unknown>;
  const body = rec['body'];
  if (body && typeof body === 'object' && typeof (body as Record<string, unknown>)['start'] === 'number') {
    return (body as Record<string, unknown>)['start'] as number;
  }
  return null;
}

function readMemberBodyStart(member: Record<string, unknown>): number | null {
  const value = member['value'];
  if (value && typeof value === 'object') {
    const bodyStart = readBodyStart(value);
    if (bodyStart !== null) {
      return bodyStart;
    }
  }
  return readBodyStart(member);
}

function extractMemberName(member: Record<string, unknown>): string {
  const key = member['key'] as Record<string, unknown> | undefined;
  if (key) {
    if (key['type'] === 'Identifier' && typeof key['name'] === 'string') {
      return key['name'];
    }
    if (key['type'] === 'PrivateIdentifier' && typeof key['name'] === 'string') {
      return `#${key['name']}`;
    }
    if (key['type'] === 'Literal' && (typeof key['value'] === 'string' || typeof key['value'] === 'number')) {
      return String(key['value']);
    }
  }
  if (member['type'] === 'StaticBlock') {
    return 'static';
  }
  return '(member)';
}

function extractHeaderSignature(content: string, start: number, end: number, maxLen: number): string {
  const raw = content.slice(start, Math.max(start, end)).trim();
  const cleaned = raw.replace(/\s*\{\s*$/, '').replace(/\s*;\s*$/, '');
  return compactWhitespace(cleaned, maxLen);
}

function extractVariableSignature(content: string, start: number, end: number, maxLen: number): string {
  const snippet = content.slice(start, Math.min(end, start + 300));
  const firstNewline = snippet.indexOf('\n');
  const firstLine = firstNewline >= 0 ? snippet.slice(0, firstNewline) : snippet;
  return compactWhitespace(firstLine.replace(/\s*\{\s*$/, ''), maxLen);
}

function compactWhitespace(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return truncateInline(collapsed, maxLen);
}

function truncateInline(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  return `${text.slice(0, Math.max(1, maxLen - 3))}...`;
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
