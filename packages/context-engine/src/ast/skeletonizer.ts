import type { FileOutline, SymbolOutline } from './types.js';

export interface SkeletonizeOptions {
  maxInlineTypeLines?: number;
  maxSkeletonLines?: number;
  includeNonExported?: boolean;
}

const DEFAULT_MAX_INLINE_TYPE_LINES = 25;
const DEFAULT_MAX_SKELETON_LINES = 120;

export function renderFileSkeleton(
  outline: FileOutline,
  content: string,
  options?: SkeletonizeOptions,
): string {
  const maxInlineTypeLines = options?.maxInlineTypeLines ?? DEFAULT_MAX_INLINE_TYPE_LINES;
  const maxSkeletonLines = options?.maxSkeletonLines ?? DEFAULT_MAX_SKELETON_LINES;
  const includeNonExported = options?.includeNonExported ?? true;

  const sourceLines = content.split(/\r?\n/);
  const out: string[] = [];

  out.push(
    `// [SKELETON] ${outline.relativePath} (${outline.lineCount} lines, ${outline.language})`,
  );

  if (outline.imports.length > 0) {
    const preview = outline.imports.slice(0, 12).join(', ');
    const suffix = outline.imports.length > 12 ? `, ... (+${outline.imports.length - 12} more)` : '';
    out.push(`// Imports: ${preview}${suffix}`);
  }

  const bodySymbols = outline.symbols.filter((sym) => {
    if (sym.kind === 'import') {
      return false;
    }
    if (!includeNonExported && !sym.exported) {
      return false;
    }
    return true;
  });

  if (bodySymbols.length === 0) {
    const headCount = Math.min(15, sourceLines.length);
    for (let i = 0; i < headCount; i++) {
      out.push(`${i + 1}|${sourceLines[i] ?? ''}`);
    }
    if (sourceLines.length > headCount) {
      out.push(
        `// ... [L${headCount + 1}-L${sourceLines.length} omitted (${sourceLines.length - headCount}L)]`,
      );
    }
    return out.join('\n');
  }

  let omittedCount = 0;
  for (const sym of bodySymbols) {
    if (out.length >= maxSkeletonLines) {
      omittedCount += 1;
      continue;
    }
    renderSymbolEntry(sym, sourceLines, maxInlineTypeLines, maxSkeletonLines, out);
  }

  if (omittedCount > 0) {
    out.push(`// ... [${omittedCount} additional symbol(s) omitted]`);
  }

  return out.join('\n');
}

function renderSymbolEntry(
  sym: SymbolOutline,
  sourceLines: string[],
  maxInlineTypeLines: number,
  maxSkeletonLines: number,
  out: string[],
): void {
  const span = Math.max(1, sym.endLine - sym.startLine + 1);
  const rangeTag = `// L${sym.startLine}-L${sym.endLine} (${span}L)`;

  if (sym.docComment) {
    out.push(`// ${sym.docComment}`);
  }

  // Keep concise exported type/interface/enum/struct contracts inline
  if (
    sym.exported &&
    (sym.kind === 'interface' ||
      sym.kind === 'type' ||
      sym.kind === 'enum' ||
      sym.kind === 'struct') &&
    span <= maxInlineTypeLines &&
    out.length + span <= maxSkeletonLines
  ) {
    out.push(`// L${sym.startLine}-L${sym.endLine}`);
    for (let ln = sym.startLine; ln <= sym.endLine; ln++) {
      out.push(sourceLines[ln - 1] ?? '');
    }
    return;
  }

  if (sym.children && sym.children.length > 0) {
    out.push(`${sym.signature} { ${rangeTag}`);
    let skippedChildren = 0;
    for (const child of sym.children) {
      if (out.length >= maxSkeletonLines - 1) {
        skippedChildren += 1;
        continue;
      }
      const cSpan = Math.max(1, child.endLine - child.startLine + 1);
      const cDoc = child.docComment ? ` — ${child.docComment}` : '';
      out.push(`  ${child.signature} // L${child.startLine}-L${child.endLine} (${cSpan}L)${cDoc}`);
    }
    if (skippedChildren > 0) {
      out.push(`  // ... [${skippedChildren} more member(s) omitted]`);
    }
    out.push('}');
    return;
  }

  out.push(`${sym.signature} ${rangeTag}`);
}
