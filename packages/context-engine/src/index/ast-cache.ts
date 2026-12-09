import crypto from 'node:crypto';
import { redactSensitiveText } from '@anti-studio-bridge/shared';
import { analyzeTypeScriptAst, isTsJsExtension } from '../dependency/ts-ast.js';
import type { ScannedFile } from '../scanner/repo-scanner.js';

export const FILE_METADATA_EXTRACTOR_VERSION = 'v1';

export interface CachedFileMetadata {
  repoRoot: string;
  relativePath: string;
  mtimeMs: number;
  byteSize: number;
  sha256: string;
  extractorVersion: string;
  lineCount: number;
  estimatedTokens: number;
  hasSecretContent: boolean;
  hasInlineRedactions: boolean;
  imports: string[];
  exportedSymbols: string[];
  symbolOutlineJson: string;
  skeletonText: string;
}

export interface FileCacheStats {
  hits: number;
  misses: number;
}

export interface FileMetadataCache {
  getCachedFileMetadataByStat(params: {
    repoRoot: string;
    relativePath: string;
    mtimeMs: number;
    byteSize: number;
    extractorVersion: string;
  }): CachedFileMetadata | null;
  getCachedFileMetadataBatch?(params: {
    repoRoot: string;
    extractorVersion: string;
  }): Map<string, CachedFileMetadata>;
  upsertCachedFileMetadata(entries: CachedFileMetadata[]): void;
}

const GENERIC_EXPORT_RE =
  /export\s+(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
const GENERIC_JS_IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
const GENERIC_PY_IMPORT_RE = /^(?:from\s+([a-zA-Z0-9_.]+)\s+import|import\s+([a-zA-Z0-9_.]+))/gm;

export function buildFileMetadataRecord(params: {
  repoRoot: string;
  file: ScannedFile;
  extractorVersion?: string;
  precomputedImports?: string[];
  precomputedExports?: string[];
  precomputedOutlineJson?: string;
  skeletonText?: string;
}): CachedFileMetadata {
  const sanitized = redactSensitiveText(params.file.content);
  const hasInlineRedactions = sanitized !== params.file.content;
  const sha256 = crypto.createHash('sha256').update(sanitized).digest('hex');
  const lines = sanitized.length === 0 ? [] : sanitized.split(/\r?\n/);

  let imports = params.precomputedImports;
  let exportedSymbols = params.precomputedExports;
  let symbolOutlineJson = params.precomputedOutlineJson;
  let skeletonText = params.skeletonText;

  if (!imports || !exportedSymbols || !symbolOutlineJson || skeletonText === undefined) {
    const skeletonLines: string[] = [`// [SKELETON] ${params.file.relativePath} (${lines.length} lines)`];
    if (isTsJsExtension(params.file.extension)) {
      const ast = analyzeTypeScriptAst(params.file.relativePath, sanitized);
      imports = imports ?? ast.imports;
      exportedSymbols = exportedSymbols ?? ast.exportedSymbols;
      const outlineItems = ast.ranges
        .filter((r) => r.kind !== 'import')
        .map((r) => ({ name: r.name, kind: r.kind, startLine: r.startLine, endLine: r.endLine }));
      symbolOutlineJson = symbolOutlineJson ?? JSON.stringify(outlineItems);
      if (ast.imports.length > 0) {
        skeletonLines.push(`// Imports: ${ast.imports.slice(0, 12).join(', ')}`);
      }
      for (const range of outlineItems) {
        const headerLine = (lines[range.startLine - 1] ?? '').trim().replace(/\s*\{\s*$/, '');
        const span = Math.max(1, range.endLine - range.startLine + 1);
        skeletonLines.push(`${headerLine || range.name} // L${range.startLine}-L${range.endLine} (${span}L)`);
      }
      if (skeletonText === undefined && skeletonLines.length > 1) {
        skeletonText = skeletonLines.join('\n');
      }
    } else {
      if (!imports) {
        const extracted: string[] = [];
        const re = params.file.extension === '.py' ? GENERIC_PY_IMPORT_RE : GENERIC_JS_IMPORT_RE;
        for (const m of sanitized.matchAll(re)) {
          const spec = m[1] ?? m[2];
          if (spec) extracted.push(spec);
        }
        imports = extracted;
      }
      if (!exportedSymbols) {
        const syms = new Set<string>();
        for (const m of sanitized.matchAll(GENERIC_EXPORT_RE)) {
          if (m[1]) syms.add(m[1]);
        }
        exportedSymbols = Array.from(syms);
      }
      symbolOutlineJson = symbolOutlineJson ?? '[]';
    }

    if (skeletonText === undefined) {
      const previewCount = Math.min(12, lines.length);
      for (let i = 0; i < previewCount; i++) {
        skeletonLines.push(`${i + 1}: ${lines[i] ?? ''}`);
      }
      if (lines.length > previewCount) {
        skeletonLines.push(`// ... [L${previewCount + 1}-L${lines.length} omitted]`);
      }
      skeletonText = skeletonLines.join('\n');
    }
  }

  return {
    repoRoot: params.repoRoot,
    relativePath: params.file.relativePath,
    mtimeMs: params.file.mtimeMs ?? 0,
    byteSize: params.file.byteSize,
    sha256,
    extractorVersion: params.extractorVersion ?? FILE_METADATA_EXTRACTOR_VERSION,
    lineCount: params.file.lineCount,
    estimatedTokens: Math.max(1, Math.ceil(sanitized.length / 4)),
    hasSecretContent: false,
    hasInlineRedactions,
    imports,
    exportedSymbols,
    symbolOutlineJson,
    skeletonText,
  };
}
