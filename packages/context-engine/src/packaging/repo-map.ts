import path from 'node:path';
import type { FileOutline } from '../ast/types.js';
import type { DependencyGraph } from '../dependency/dependency-graph.js';
import type { ScannedFile } from '../scanner/repo-scanner.js';
import { estimateTokens } from './tokens.js';

export interface BuildRepoMapParams {
  files: ScannedFile[];
  graph: DependencyGraph;
  outlines?: Map<string, FileOutline>;
  focusPaths?: Set<string>;
  maxTokens?: number;
  maxFiles?: number;
}

const DEFAULT_REPO_MAP_MAX_TOKENS = 1200;
const DEFAULT_REPO_MAP_MAX_FILES = 60;

export function buildRepoMap(params: BuildRepoMapParams): string {
  const maxTokens = params.maxTokens ?? DEFAULT_REPO_MAP_MAX_TOKENS;
  const maxFiles = params.maxFiles ?? DEFAULT_REPO_MAP_MAX_FILES;
  const focusPaths = params.focusPaths ?? new Set<string>();
  const outlines = params.outlines ?? params.graph.outlines;

  if (params.files.length === 0) {
    return '## Repository Map (0 files)';
  }

  // Rank files for architectural visibility: focus paths -> graph centrality -> exports -> non-test source
  const rankedForMap = [...params.files]
    .map((file) => {
      const centrality = params.graph.centrality?.get(file.relativePath) ?? 0;
      const exportsList = params.graph.exportedSymbols.get(file.relativePath) ?? [];
      const isFocus = focusPaths.has(file.relativePath);
      const isEntry =
        file.relativePath === 'package.json' ||
        file.relativePath.endsWith('/index.ts') ||
        file.relativePath.endsWith('/main.dart') ||
        file.relativePath.endsWith('/main.go') ||
        file.relativePath.endsWith('/main.rs') ||
        file.relativePath.endsWith('/__init__.py');

      let priority = centrality * 100 + Math.min(20, exportsList.length * 2);
      if (isFocus) priority += 1000;
      if (isEntry) priority += 25;
      if (file.isTestFile) priority -= 30;
      if (file.extension === '.md') priority -= 25;

      return { file, priority, exportsList };
    })
    .sort((a, b) => b.priority - a.priority || a.file.relativePath.localeCompare(b.file.relativePath));

  const header = `## Repository Map (${params.files.length} eligible files)`;
  const lines: string[] = [header];
  let usedTokens = estimateTokens(header, 'prose');

  // Group top candidates by scope directory for readability
  const topSlice = rankedForMap.slice(0, maxFiles);
  const groups = new Map<string, typeof topSlice>();
  for (const item of topSlice) {
    const scope = deriveMapScope(item.file.relativePath);
    const bucket = groups.get(scope) ?? [];
    bucket.push(item);
    groups.set(scope, bucket);
  }

  let includedCount = 0;
  for (const [scope, items] of groups) {
    const scopeHeader = `### ${scope}`;
    const scopeTok = estimateTokens(scopeHeader, 'prose') + 2;
    if (usedTokens + scopeTok > maxTokens) {
      break;
    }
    const groupLines: string[] = [scopeHeader];
    let groupTokens = scopeTok;

    for (const item of items) {
      const outline = outlines?.get(item.file.relativePath);
      const topSymbols = selectCompactSymbols(item.exportsList, outline);
      const symSuffix = topSymbols.length > 0 ? ` [${topSymbols.join(', ')}]` : '';
      const marker = focusPaths.has(item.file.relativePath) ? '*' : '-';
      const line = `${marker} \`${item.file.relativePath}\` (${item.file.lineCount}L)${symSuffix}`;
      const lineTok = estimateTokens(line, 'code') + 1;

      if (usedTokens + groupTokens + lineTok > maxTokens) {
        break;
      }
      groupLines.push(line);
      groupTokens += lineTok;
      includedCount += 1;
    }

    if (groupLines.length > 1) {
      lines.push(...groupLines);
      usedTokens += groupTokens;
    }
  }

  const remaining = params.files.length - includedCount;
  if (remaining > 0) {
    lines.push(`_(+${remaining} additional files omitted from map)_`);
  }

  return lines.join('\n');
}

function selectCompactSymbols(exportedSymbols: string[], outline?: FileOutline): string[] {
  if (exportedSymbols.length > 0) {
    return exportedSymbols.slice(0, 5);
  }
  if (outline && outline.symbols.length > 0) {
    return outline.symbols
      .filter((s) => s.kind !== 'import' && s.name !== '(stmt)')
      .map((s) => s.name)
      .slice(0, 4);
  }
  return [];
}

function deriveMapScope(relPath: string): string {
  const parts = relPath.split('/');
  if (parts.length >= 2 && (parts[0] === 'packages' || parts[0] === 'apps' || parts[0] === 'lib')) {
    return `${parts[0]}/${parts[1]}`;
  }
  const dir = path.posix.dirname(relPath);
  return dir === '.' ? 'root' : dir;
}
