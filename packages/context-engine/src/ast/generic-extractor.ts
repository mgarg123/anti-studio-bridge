import { extractLeadingDocComment, extractTypeScriptOutline, isTsJsExtension } from './ts-extractor.js';
import type { FileOutline, SupportedLanguage, SymbolOutline } from './types.js';

export function detectLanguage(ext: string): SupportedLanguage {
  switch (ext.toLowerCase()) {
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.dart':
      return 'dart';
    case '.py':
    case '.pyi':
      return 'python';
    case '.go':
      return 'go';
    case '.rs':
      return 'rust';
    case '.md':
    case '.mdx':
      return 'markdown';
    case '.json':
    case '.jsonc':
      return 'json';
    case '.yaml':
    case '.yml':
      return 'yaml';
    default:
      return 'other';
  }
}

export function extractFileOutline(params: {
  relativePath: string;
  extension: string;
  byteSize: number;
  mtimeMs: number;
  content: string;
}): FileOutline {
  if (isTsJsExtension(params.extension)) {
    return extractTypeScriptOutline(params);
  }
  return extractGenericOutline(params);
}

export function extractGenericOutline(params: {
  relativePath: string;
  extension: string;
  byteSize: number;
  mtimeMs: number;
  content: string;
}): FileOutline {
  const language = detectLanguage(params.extension);
  const lines = params.content.split(/\r?\n/);
  const lineCount = params.content.length === 0 ? 0 : lines.length;

  switch (language) {
    case 'dart':
      return extractDartOutline(params, lines, lineCount);
    case 'python':
      return extractPythonOutline(params, lines, lineCount);
    case 'go':
      return extractGoOutline(params, lines, lineCount);
    case 'rust':
      return extractRustOutline(params, lines, lineCount);
    case 'markdown':
      return extractMarkdownOutline(params, lines, lineCount);
    case 'json':
      return extractJsonOutline(params, lines, lineCount);
    case 'yaml':
      return extractYamlOutline(params, lines, lineCount);
    default:
      return {
        relativePath: params.relativePath,
        extension: params.extension,
        byteSize: params.byteSize,
        mtimeMs: params.mtimeMs,
        lineCount,
        language,
        imports: [],
        exportedSymbols: [],
        symbols: [],
      };
  }
}

function extractDartOutline(
  params: { relativePath: string; extension: string; byteSize: number; mtimeMs: number },
  lines: string[],
  lineCount: number,
): FileOutline {
  const imports = new Set<string>();
  const exportedSymbols = new Set<string>();
  const symbols: SymbolOutline[] = [];

  const importRe = /^\s*(?:import|export|part(?:\s+of)?)\s+['"]([^'"]+)['"]/; 
  const typeDeclRe =
    /^\s*(?:(?:abstract|base|sealed|final|interface|mixin)\s+)*(class|mixin|enum|extension)\s+([A-Za-z_][A-Za-z0-9_]*)?/;
  const typedefRe = /^\s*typedef\s+([A-Za-z_][A-Za-z0-9_]*)/;
  const topFuncRe =
    /^\s*(?:[A-Za-z_][A-Za-z0-9_<>,?\s]*\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^>]+>)?\s*\([^;]*$/;
  const memberRe =
    /^\s*(?:@(?:override|protected|visibleForTesting|deprecated)\s+)?(?:static\s+|final\s+|const\s+|late\s+)?(?:[A-Za-z_][A-Za-z0-9_<>,?\s]*\s+)?(?:(?:get|set)\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\.[A-Za-z_][A-Za-z0-9_]*)?\s*(?:<[^>]+>)?\s*\(/;
  const dartKeywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'super', 'this', 'else', 'try', 'assert', 'new']);

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) {
      i += 1;
      continue;
    }

    const impMatch = importRe.exec(raw);
    if (impMatch?.[1]) {
      imports.add(impMatch[1]);
      symbols.push({
        id: `import:${impMatch[1]}`,
        name: impMatch[1],
        kind: 'import',
        exported: trimmed.startsWith('export'),
        startLine: i + 1,
        endLine: i + 1,
        signature: compactSig(trimmed, 160),
      });
      i += 1;
      continue;
    }

    const tdMatch = typedefRe.exec(raw);
    if (tdMatch?.[1]) {
      const name = tdMatch[1];
      const exported = !name.startsWith('_');
      if (exported) exportedSymbols.add(name);
      symbols.push({
        id: name,
        name,
        kind: 'type',
        exported,
        startLine: i + 1,
        endLine: i + 1,
        signature: compactSig(trimmed, 180),
      });
      i += 1;
      continue;
    }

    const declMatch = typeDeclRe.exec(raw);
    if (declMatch) {
      const kw = declMatch[1]!;
      const name = declMatch[2] ?? `(extension_L${i + 1})`;
      const exported = !name.startsWith('_');
      if (exported && declMatch[2]) exportedSymbols.add(name);
      const endLine = findBraceBlockEnd(lines, i);
      const docComment = extractLeadingDocComment(lines, i + 1);
      const children: SymbolOutline[] = [];

      // Scan class/mixin/extension members at inner depth
      if (kw !== 'enum' && endLine > i + 1) {
        let m = i + 1;
        while (m < endLine - 1) {
          const mRaw = lines[m] ?? '';
          const mTrim = mRaw.trim();
          if (!mTrim || mTrim.startsWith('//') || mTrim.startsWith('/*') || mTrim.startsWith('*') || mTrim.startsWith('@')) {
            m += 1;
            continue;
          }
          const mMatch = memberRe.exec(mRaw);
          if (mMatch?.[1] && !dartKeywords.has(mMatch[1])) {
            const mName = mMatch[1];
            const mEnd = findDartMemberEnd(lines, m, endLine - 1);
            const mDoc = extractLeadingDocComment(lines, m + 1);
            children.push({
              id: `${name}.${mName}`,
              name: mName,
              kind: 'method',
              exported: exported && !mName.startsWith('_'),
              startLine: m + 1,
              endLine: mEnd,
              signature: compactSig(mTrim.replace(/\s*\{\s*$/, ''), 180),
              ...(mDoc ? { docComment: mDoc } : {}),
            });
            m = Math.max(m + 1, mEnd);
            continue;
          }
          m += 1;
        }
      }

      symbols.push({
        id: name,
        name,
        kind: kw === 'mixin' ? 'mixin' : kw === 'enum' ? 'enum' : 'class',
        exported,
        startLine: i + 1,
        endLine,
        signature: compactSig(trimmed.replace(/\s*\{\s*$/, ''), 180),
        ...(docComment ? { docComment } : {}),
        ...(children.length > 0 ? { children } : {}),
      });
      i = Math.max(i + 1, endLine);
      continue;
    }

    // Top-level function
    if (!raw.startsWith(' ') && !raw.startsWith('\t')) {
      const fnMatch = topFuncRe.exec(raw);
      if (fnMatch?.[1] && !dartKeywords.has(fnMatch[1])) {
        const name = fnMatch[1];
        const exported = !name.startsWith('_');
        if (exported) exportedSymbols.add(name);
        const endLine = findDartMemberEnd(lines, i, lines.length);
        const docComment = extractLeadingDocComment(lines, i + 1);
        symbols.push({
          id: name,
          name,
          kind: 'function',
          exported,
          startLine: i + 1,
          endLine,
          signature: compactSig(trimmed.replace(/\s*\{\s*$/, ''), 180),
          ...(docComment ? { docComment } : {}),
        });
        i = Math.max(i + 1, endLine);
        continue;
      }
    }

    i += 1;
  }

  return {
    ...params,
    lineCount,
    language: 'dart',
    imports: Array.from(imports),
    exportedSymbols: Array.from(exportedSymbols),
    symbols,
  };
}

function findDartMemberEnd(lines: string[], startIdx: number, maxLine: number): number {
  // Check for arrow or brace within first few lines of signature
  const limit = Math.min(lines.length, maxLine);
  for (let i = startIdx; i < Math.min(limit, startIdx + 6); i++) {
    const line = lines[i] ?? '';
    if (line.includes('{')) {
      return Math.min(limit, findBraceBlockEnd(lines, i));
    }
    if (line.includes(';')) {
      return i + 1;
    }
  }
  return startIdx + 1;
}

function extractPythonOutline(
  params: { relativePath: string; extension: string; byteSize: number; mtimeMs: number },
  lines: string[],
  lineCount: number,
): FileOutline {
  const imports = new Set<string>();
  const exportedSymbols = new Set<string>();
  const symbols: SymbolOutline[] = [];

  const pyImportRe = /^(?:from\s+([a-zA-Z0-9_.]+)\s+import|import\s+([a-zA-Z0-9_.]+))/;
  const classRe = /^(\s*)class\s+([A-Za-z_][A-Za-z0-9_]*)/;
  const defRe = /^(\s*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/;

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }

    const impMatch = pyImportRe.exec(trimmed);
    if (impMatch) {
      const mod = impMatch[1] ?? impMatch[2];
      if (mod) {
        imports.add(mod);
        symbols.push({
          id: `import:${mod}`,
          name: mod,
          kind: 'import',
          exported: false,
          startLine: i + 1,
          endLine: i + 1,
          signature: compactSig(trimmed, 160),
        });
      }
      i += 1;
      continue;
    }

    const clsMatch = classRe.exec(raw);
    if (clsMatch && (clsMatch[1]?.length ?? 0) === 0) {
      const name = clsMatch[2]!;
      const exported = !name.startsWith('_');
      if (exported) exportedSymbols.add(name);
      const startIdx = rewindPythonDecorators(lines, i, 0);
      const endLine = findPythonBlockEnd(lines, i, 0);
      const sig = readPythonSignature(lines, i);
      const docComment = extractPythonDocstring(lines, i, endLine);
      const children: SymbolOutline[] = [];

      let m = i + 1;
      while (m < endLine) {
        const mRaw = lines[m] ?? '';
        const mMatch = defRe.exec(mRaw);
        if (mMatch && (mMatch[1]?.length ?? 0) > 0) {
          const indent = mMatch[1]!.length;
          const mName = mMatch[2]!;
          const mStartIdx = rewindPythonDecorators(lines, m, indent);
          const mEnd = findPythonBlockEnd(lines, m, indent);
          const mSig = readPythonSignature(lines, m);
          const mDoc = extractPythonDocstring(lines, m, mEnd);
          children.push({
            id: `${name}.${mName}`,
            name: mName,
            kind: 'method',
            exported: exported && !mName.startsWith('_'),
            startLine: mStartIdx + 1,
            endLine: mEnd,
            signature: mSig,
            ...(mDoc ? { docComment: mDoc } : {}),
          });
          m = Math.max(m + 1, mEnd);
          continue;
        }
        m += 1;
      }

      symbols.push({
        id: name,
        name,
        kind: 'class',
        exported,
        startLine: startIdx + 1,
        endLine,
        signature: sig,
        ...(docComment ? { docComment } : {}),
        ...(children.length > 0 ? { children } : {}),
      });
      i = Math.max(i + 1, endLine);
      continue;
    }

    const fnMatch = defRe.exec(raw);
    if (fnMatch && (fnMatch[1]?.length ?? 0) === 0) {
      const name = fnMatch[2]!;
      const exported = !name.startsWith('_');
      if (exported) exportedSymbols.add(name);
      const startIdx = rewindPythonDecorators(lines, i, 0);
      const endLine = findPythonBlockEnd(lines, i, 0);
      const sig = readPythonSignature(lines, i);
      const docComment = extractPythonDocstring(lines, i, endLine);
      symbols.push({
        id: name,
        name,
        kind: 'function',
        exported,
        startLine: startIdx + 1,
        endLine,
        signature: sig,
        ...(docComment ? { docComment } : {}),
      });
      i = Math.max(i + 1, endLine);
      continue;
    }

    i += 1;
  }

  return {
    ...params,
    lineCount,
    language: 'python',
    imports: Array.from(imports),
    exportedSymbols: Array.from(exportedSymbols),
    symbols,
  };
}

function rewindPythonDecorators(lines: string[], declIdx: number, indent: number): number {
  let cur = declIdx;
  while (cur > 0) {
    const prev = lines[cur - 1] ?? '';
    const leading = prev.length - prev.trimStart().length;
    if (prev.trimStart().startsWith('@') && leading === indent) {
      cur -= 1;
    } else {
      break;
    }
  }
  return cur;
}

function readPythonSignature(lines: string[], startIdx: number): string {
  const parts: string[] = [];
  for (let i = startIdx; i < Math.min(lines.length, startIdx + 5); i++) {
    const t = (lines[i] ?? '').trim();
    parts.push(t);
    if (t.endsWith(':')) {
      break;
    }
  }
  return compactSig(parts.join(' ').replace(/:$/, ''), 180);
}

function findPythonBlockEnd(lines: string[], startIdx: number, baseIndent: number): number {
  // Move past multi-line header ending with ':'
  let headerEnd = startIdx;
  while (headerEnd < Math.min(lines.length - 1, startIdx + 8)) {
    if ((lines[headerEnd] ?? '').trim().endsWith(':')) {
      break;
    }
    headerEnd += 1;
  }
  let lastNonEmpty = headerEnd + 1;
  for (let i = headerEnd + 1; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const indent = raw.length - raw.trimStart().length;
    if (indent <= baseIndent && !trimmed.startsWith('#')) {
      return lastNonEmpty;
    }
    lastNonEmpty = i + 1;
  }
  return lastNonEmpty;
}

function extractPythonDocstring(lines: string[], startIdx: number, endLine: number): string | undefined {
  const maxCheck = Math.min(endLine, startIdx + 5);
  for (let i = startIdx + 1; i < maxCheck; i++) {
    const t = (lines[i] ?? '').trim();
    if (!t) continue;
    const match = /^(?:["']{3})(.*?)(?:["']{3})?$/.exec(t);
    if (match) {
      const inner = (match[1] ?? '').trim();
      if (inner) return compactSig(inner, 120);
      const next = (lines[i + 1] ?? '').trim();
      if (next && !next.startsWith('"""') && !next.startsWith("'''")) {
        return compactSig(next, 120);
      }
    }
    break;
  }
  return undefined;
}

function extractGoOutline(
  params: { relativePath: string; extension: string; byteSize: number; mtimeMs: number },
  lines: string[],
  lineCount: number,
): FileOutline {
  const imports = new Set<string>();
  const exportedSymbols = new Set<string>();
  const symbols: SymbolOutline[] = [];

  const singleImportRe = /^\s*import\s+(?:[A-Za-z_.]\w*\s+)?"([^"]+)"/;
  const typeRe = /^\s*type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface|\S+)/;
  const funcRe = /^\s*func\s+(?:\([^)]*\*?([A-Za-z_][A-Za-z0-9_]*)\)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/;

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//')) {
      i += 1;
      continue;
    }

    if (/^\s*import\s*\(/.test(raw)) {
      const startLine = i + 1;
      i += 1;
      while (i < lines.length && !(lines[i] ?? '').trim().startsWith(')')) {
        const m = /"([^"]+)"/.exec(lines[i] ?? '');
        if (m?.[1]) imports.add(m[1]);
        i += 1;
      }
      symbols.push({
        id: `imports:L${startLine}`,
        name: 'imports',
        kind: 'import',
        exported: false,
        startLine,
        endLine: Math.min(lines.length, i + 1),
        signature: `import (${imports.size} packages)`,
      });
      i += 1;
      continue;
    }

    const simp = singleImportRe.exec(raw);
    if (simp?.[1]) {
      imports.add(simp[1]);
      symbols.push({
        id: `import:${simp[1]}`,
        name: simp[1],
        kind: 'import',
        exported: false,
        startLine: i + 1,
        endLine: i + 1,
        signature: compactSig(trimmed, 160),
      });
      i += 1;
      continue;
    }

    const tMatch = typeRe.exec(raw);
    if (tMatch?.[1]) {
      const name = tMatch[1];
      const kindToken = tMatch[2] ?? '';
      const exported = /^[A-Z]/.test(name);
      if (exported) exportedSymbols.add(name);
      const endLine = raw.includes('{') ? findBraceBlockEnd(lines, i) : i + 1;
      const docComment = extractLeadingDocComment(lines, i + 1);
      symbols.push({
        id: name,
        name,
        kind: kindToken === 'struct' ? 'struct' : kindToken === 'interface' ? 'interface' : 'type',
        exported,
        startLine: i + 1,
        endLine,
        signature: compactSig(trimmed.replace(/\s*\{\s*$/, ''), 180),
        ...(docComment ? { docComment } : {}),
      });
      i = Math.max(i + 1, endLine);
      continue;
    }

    const fMatch = funcRe.exec(raw);
    if (fMatch?.[2]) {
      const recv = fMatch[1];
      const name = fMatch[2];
      const exported = /^[A-Z]/.test(name);
      if (exported) exportedSymbols.add(recv ? `${recv}.${name}` : name);
      const endLine = findBraceBlockEnd(lines, i);
      const docComment = extractLeadingDocComment(lines, i + 1);
      symbols.push({
        id: recv ? `${recv}.${name}` : name,
        name,
        kind: recv ? 'method' : 'function',
        exported,
        startLine: i + 1,
        endLine,
        signature: compactSig(trimmed.replace(/\s*\{\s*$/, ''), 180),
        ...(docComment ? { docComment } : {}),
      });
      i = Math.max(i + 1, endLine);
      continue;
    }

    i += 1;
  }

  return {
    ...params,
    lineCount,
    language: 'go',
    imports: Array.from(imports),
    exportedSymbols: Array.from(exportedSymbols),
    symbols,
  };
}

function extractRustOutline(
  params: { relativePath: string; extension: string; byteSize: number; mtimeMs: number },
  lines: string[],
  lineCount: number,
): FileOutline {
  const imports = new Set<string>();
  const exportedSymbols = new Set<string>();
  const symbols: SymbolOutline[] = [];

  const useRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?use\s+([^;]+);/;
  const itemRe =
    /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+)?(struct|enum|trait|fn|type)\s+([A-Za-z_][A-Za-z0-9_]*)/;
  const implRe = /^\s*(?:unsafe\s+)?impl(?:<[^>]*>)?\s+(?:([A-Za-z_][A-Za-z0-9_:]*)\s+for\s+)?([A-Za-z_][A-Za-z0-9_:]*)/;
  const fnInnerRe = /^\s*(pub(?:\([^)]*\))?\s+)?(?:async\s+|unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/;

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i] ?? '';
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//')) {
      i += 1;
      continue;
    }

    const uMatch = useRe.exec(raw);
    if (uMatch?.[1]) {
      imports.add(uMatch[1].trim());
      symbols.push({
        id: `use:${uMatch[1].trim()}`,
        name: uMatch[1].trim(),
        kind: 'import',
        exported: trimmed.startsWith('pub'),
        startLine: i + 1,
        endLine: i + 1,
        signature: compactSig(trimmed, 160),
      });
      i += 1;
      continue;
    }

    const imMatch = implRe.exec(raw);
    if (imMatch?.[2] && !raw.startsWith(' ') && !raw.startsWith('\t')) {
      const target = imMatch[2];
      const traitName = imMatch[1];
      const label = traitName ? `${traitName} for ${target}` : target;
      const endLine = findBraceBlockEnd(lines, i);
      const children: SymbolOutline[] = [];
      let m = i + 1;
      while (m < endLine - 1) {
        const mRaw = lines[m] ?? '';
        const fnM = fnInnerRe.exec(mRaw);
        if (fnM?.[2]) {
          const mName = fnM[2];
          const mEnd = findBraceBlockEnd(lines, m);
          const mDoc = extractLeadingDocComment(lines, m + 1);
          children.push({
            id: `${target}.${mName}`,
            name: mName,
            kind: 'method',
            exported: Boolean(fnM[1]),
            startLine: m + 1,
            endLine: mEnd,
            signature: compactSig(mRaw.trim().replace(/\s*\{\s*$/, ''), 180),
            ...(mDoc ? { docComment: mDoc } : {}),
          });
          m = Math.max(m + 1, mEnd);
          continue;
        }
        m += 1;
      }
      symbols.push({
        id: `impl:${label}`,
        name: label,
        kind: 'class',
        exported: true,
        startLine: i + 1,
        endLine,
        signature: compactSig(trimmed.replace(/\s*\{\s*$/, ''), 180),
        ...(children.length > 0 ? { children } : {}),
      });
      i = Math.max(i + 1, endLine);
      continue;
    }

    const itMatch = itemRe.exec(raw);
    if (itMatch?.[2] && itMatch[3] && !raw.startsWith(' ') && !raw.startsWith('\t')) {
      const exported = Boolean(itMatch[1]);
      const kindToken = itMatch[2];
      const name = itMatch[3];
      if (exported) exportedSymbols.add(name);
      const endLine = raw.includes(';') && !raw.includes('{') ? i + 1 : findBraceBlockEnd(lines, i);
      const docComment = extractLeadingDocComment(lines, i + 1);
      symbols.push({
        id: name,
        name,
        kind:
          kindToken === 'struct'
            ? 'struct'
            : kindToken === 'enum'
              ? 'enum'
              : kindToken === 'trait'
                ? 'trait'
                : kindToken === 'fn'
                  ? 'function'
                  : 'type',
        exported,
        startLine: i + 1,
        endLine,
        signature: compactSig(trimmed.replace(/\s*\{\s*$/, ''), 180),
        ...(docComment ? { docComment } : {}),
      });
      i = Math.max(i + 1, endLine);
      continue;
    }

    i += 1;
  }

  return {
    ...params,
    lineCount,
    language: 'rust',
    imports: Array.from(imports),
    exportedSymbols: Array.from(exportedSymbols),
    symbols,
  };
}

function extractMarkdownOutline(
  params: { relativePath: string; extension: string; byteSize: number; mtimeMs: number },
  lines: string[],
  lineCount: number,
): FileOutline {
  const headings: Array<{ level: number; title: string; startLine: number }> = [];
  let inFence = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? '').trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      continue;
    }
    const match = /^(#{1,3})\s+(.+)$/.exec(trimmed);
    if (match?.[1] && match[2]) {
      headings.push({
        level: match[1].length,
        title: match[2].replace(/\s+#+\s*$/, '').trim(),
        startLine: i + 1,
      });
    }
  }

  const symbols: SymbolOutline[] = [];
  const exportedSymbols: string[] = [];
  for (let i = 0; i < headings.length; i++) {
    const curr = headings[i]!;
    let endLine = lineCount;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= curr.level) {
        endLine = headings[j]!.startLine - 1;
        break;
      }
    }
    if (curr.level <= 2) {
      exportedSymbols.push(curr.title);
    }
    symbols.push({
      id: `section:${curr.title}`,
      name: curr.title,
      kind: 'section',
      exported: curr.level <= 2,
      startLine: curr.startLine,
      endLine: Math.max(curr.startLine, endLine),
      signature: `${'#'.repeat(curr.level)} ${compactSig(curr.title, 120)}`,
    });
  }

  return {
    ...params,
    lineCount,
    language: 'markdown',
    imports: [],
    exportedSymbols,
    symbols,
  };
}

function extractJsonOutline(
  params: { relativePath: string; extension: string; byteSize: number; mtimeMs: number },
  lines: string[],
  lineCount: number,
): FileOutline {
  const symbols: SymbolOutline[] = [];
  const exportedSymbols: string[] = [];
  const topKeyRe = /^\s{1,4}"([^"]+)"\s*:/;

  let depth = 0;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    if (depth === 1) {
      const m = topKeyRe.exec(raw);
      if (m?.[1]) {
        const key = m[1];
        const endLine = findJsonValueEnd(lines, i);
        exportedSymbols.push(key);
        symbols.push({
          id: key,
          name: key,
          kind: 'section',
          exported: true,
          startLine: i + 1,
          endLine,
          signature: compactSig(raw.trim(), 120),
        });
      }
    }
    depth += countNetBraces(raw);
  }

  return {
    ...params,
    lineCount,
    language: 'json',
    imports: [],
    exportedSymbols,
    symbols,
  };
}

function extractYamlOutline(
  params: { relativePath: string; extension: string; byteSize: number; mtimeMs: number },
  lines: string[],
  lineCount: number,
): FileOutline {
  const keys: Array<{ name: string; startLine: number; sig: string }> = [];
  const topKeyRe = /^([A-Za-z0-9_.-]+)\s*:/;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? '';
    const m = topKeyRe.exec(raw);
    if (m?.[1]) {
      keys.push({ name: m[1], startLine: i + 1, sig: compactSig(raw.trim(), 120) });
    }
  }

  const symbols: SymbolOutline[] = keys.map((k, idx) => {
    const nextStart = keys[idx + 1]?.startLine;
    const endLine = nextStart ? nextStart - 1 : lineCount;
    return {
      id: k.name,
      name: k.name,
      kind: 'section',
      exported: true,
      startLine: k.startLine,
      endLine: Math.max(k.startLine, endLine),
      signature: k.sig,
    };
  });

  return {
    ...params,
    lineCount,
    language: 'yaml',
    imports: [],
    exportedSymbols: keys.map((k) => k.name),
    symbols,
  };
}

function findBraceBlockEnd(lines: string[], startIdx: number): number {
  let depth = 0;
  let sawOpen = false;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i] ?? '';
    let inSingle = false;
    let inDouble = false;
    let inBacktick = false;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      const next = line[c + 1];
      if (!inSingle && !inDouble && !inBacktick && ch === '/' && next === '/') {
        break;
      }
      if (ch === '\\' && (inSingle || inDouble || inBacktick)) {
        c += 1;
        continue;
      }
      if (ch === "'" && !inDouble && !inBacktick) {
        inSingle = !inSingle;
      } else if (ch === '"' && !inSingle && !inBacktick) {
        inDouble = !inDouble;
      } else if (ch === '`' && !inSingle && !inDouble) {
        inBacktick = !inBacktick;
      } else if (!inSingle && !inDouble && !inBacktick) {
        if (ch === '{') {
          depth += 1;
          sawOpen = true;
        } else if (ch === '}') {
          depth -= 1;
          if (sawOpen && depth <= 0) {
            return i + 1;
          }
        }
      }
    }
    if (!sawOpen && line.includes(';')) {
      return i + 1;
    }
  }
  return lines.length;
}

function findJsonValueEnd(lines: string[], startIdx: number): number {
  let depth = 0;
  let sawOpen = false;
  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i] ?? '';
    let inStr = false;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (ch === '\\' && inStr) {
        c += 1;
        continue;
      }
      if (ch === '"') {
        inStr = !inStr;
      } else if (!inStr) {
        if (ch === '{' || ch === '[') {
          depth += 1;
          sawOpen = true;
        } else if (ch === '}' || ch === ']') {
          depth -= 1;
          if (sawOpen && depth <= 0) {
            return i + 1;
          }
        }
      }
    }
    if (!sawOpen) {
      return i + 1;
    }
  }
  return lines.length;
}

function countNetBraces(line: string): number {
  let delta = 0;
  let inStr = false;
  for (let c = 0; c < line.length; c++) {
    const ch = line[c];
    if (ch === '\\' && inStr) {
      c += 1;
      continue;
    }
    if (ch === '"') {
      inStr = !inStr;
    } else if (!inStr) {
      if (ch === '{') delta += 1;
      else if (ch === '}') delta -= 1;
    }
  }
  return delta;
}

function compactSig(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 3))}...`;
}
