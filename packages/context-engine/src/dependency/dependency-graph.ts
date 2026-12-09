import path from 'node:path';
import type { FileOutline } from '../ast/types.js';
import type { CachedFileMetadata } from '../index/ast-cache.js';
import type { ScannedFile } from '../scanner/repo-scanner.js';
import { analyzeTypeScriptAst, isTsJsExtension } from './ts-ast.js';

export interface DependencyGraph {
  importsOf: Map<string, string[]>;
  importedBy: Map<string, string[]>;
  exportedSymbols: Map<string, string[]>;
  pairedTests: Map<string, string[]>;
  outlines?: Map<string, FileOutline>;
  centrality?: Map<string, number>;
}

export interface BuildDependencyGraphOptions {
  cachedMetadata?: Map<string, CachedFileMetadata>;
  onFileAnalyzed?: (info: {
    file: ScannedFile;
    imports: string[];
    exportedSymbols: string[];
    symbolOutlineJson: string;
    fromCache: boolean;
  }) => void;
}

const JS_IMPORT_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|(?:require|import)\(\s*['"]([^'"]+)['"]\s*\)/g;
const PY_IMPORT_RE = /^(?:from\s+([a-zA-Z0-9_.]+)\s+import|import\s+([a-zA-Z0-9_.]+))/gm;
const EXPORT_SYMBOL_RE =
  /export\s+(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;

const TS_JS_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

export function buildDependencyGraph(
  files: ScannedFile[],
  options?: BuildDependencyGraphOptions,
): DependencyGraph {
  const byPath = new Map<string, ScannedFile>();
  for (const file of files) {
    byPath.set(file.relativePath, file);
  }

  const workspaceEntries = discoverWorkspacePackageEntries(files);
  const importsOf = new Map<string, string[]>();
  const importedBySet = new Map<string, Set<string>>();
  const exportedSymbols = new Map<string, string[]>();
  const pairedTests = new Map<string, string[]>();

  const rawImportsByPath = new Map<string, string[]>();
  for (const file of files) {
    importsOf.set(file.relativePath, []);
    importedBySet.set(file.relativePath, new Set());

    const cached = options?.cachedMetadata?.get(file.relativePath);
    if (
      cached &&
      !cached.hasSecretContent &&
      file.mtimeMs !== undefined &&
      cached.mtimeMs === file.mtimeMs &&
      cached.byteSize === file.byteSize
    ) {
      exportedSymbols.set(file.relativePath, cached.exportedSymbols);
      rawImportsByPath.set(file.relativePath, cached.imports);
      options?.onFileAnalyzed?.({
        file,
        imports: cached.imports,
        exportedSymbols: cached.exportedSymbols,
        symbolOutlineJson: cached.symbolOutlineJson,
        fromCache: true,
      });
      continue;
    }

    if (isTsJsExtension(file.extension)) {
      const ast = analyzeTypeScriptAst(file.relativePath, file.content);
      rawImportsByPath.set(file.relativePath, ast.imports);
      exportedSymbols.set(file.relativePath, ast.exportedSymbols);
      const outlineItems = ast.ranges
        .filter((r) => r.kind !== 'import')
        .map((r) => ({ name: r.name, kind: r.kind, startLine: r.startLine, endLine: r.endLine }));
      options?.onFileAnalyzed?.({
        file,
        imports: ast.imports,
        exportedSymbols: ast.exportedSymbols,
        symbolOutlineJson: JSON.stringify(outlineItems),
        fromCache: false,
      });
    } else {
      const syms = extractExportedSymbols(file.content);
      const specs = extractImportSpecifiers(file);
      rawImportsByPath.set(file.relativePath, specs);
      exportedSymbols.set(file.relativePath, syms);
      options?.onFileAnalyzed?.({
        file,
        imports: specs,
        exportedSymbols: syms,
        symbolOutlineJson: '[]',
        fromCache: false,
      });
    }
  }

  for (const file of files) {
    const resolvedDeps = new Set<string>();
    const rawSpecs = rawImportsByPath.get(file.relativePath) ?? extractImportSpecifiers(file);

    for (const spec of rawSpecs) {
      if (spec.startsWith('.')) {
        const resolved = resolveRelativeImport(file.relativePath, spec, byPath);
        if (resolved && resolved !== file.relativePath) {
          resolvedDeps.add(resolved);
        }
      } else {
        const pkgEntry = workspaceEntries.get(spec);
        if (pkgEntry && pkgEntry !== file.relativePath) {
          resolvedDeps.add(pkgEntry);
        }
      }
    }

    const depList = Array.from(resolvedDeps).sort();
    importsOf.set(file.relativePath, depList);
    for (const dep of depList) {
      importedBySet.get(dep)?.add(file.relativePath);
    }
  }

  const importedBy = new Map<string, string[]>();
  for (const [k, set] of importedBySet) {
    importedBy.set(k, Array.from(set).sort());
  }

  // Pair source files with test files by stem or direct import
  const testFiles = files.filter((f) => f.isTestFile);
  for (const file of files) {
    if (file.isTestFile) {
      continue;
    }
    const stem = stripCodeExtensions(path.posix.basename(file.relativePath));
    const matches: string[] = [];
    for (const testFile of testFiles) {
      const testDeps = importsOf.get(testFile.relativePath) ?? [];
      const testBase = path.posix.basename(testFile.relativePath);
      if (
        testDeps.includes(file.relativePath) ||
        (stem.length >= 3 && testBase.toLowerCase().includes(stem.toLowerCase()))
      ) {
        matches.push(testFile.relativePath);
      }
    }
    if (matches.length > 0) {
      pairedTests.set(file.relativePath, matches.sort());
    }
  }

  return {
    importsOf,
    importedBy,
    exportedSymbols,
    pairedTests,
  };
}

function discoverWorkspacePackageEntries(files: ScannedFile[]): Map<string, string> {
  const map = new Map<string, string>();
  const byPath = new Set(files.map((f) => f.relativePath));

  for (const file of files) {
    if (path.posix.basename(file.relativePath) !== 'package.json') {
      continue;
    }
    try {
      const parsed = JSON.parse(file.content) as { name?: string };
      if (!parsed.name) {
        continue;
      }
      const pkgDir = path.posix.dirname(file.relativePath);
      const candidates = [
        path.posix.join(pkgDir, 'src/index.ts'),
        path.posix.join(pkgDir, 'src/index.tsx'),
        path.posix.join(pkgDir, 'index.ts'),
        path.posix.join(pkgDir, 'src/index.js'),
      ];
      const entry = candidates.find((c) => byPath.has(c));
      if (entry) {
        map.set(parsed.name, entry);
      }
    } catch {
      // Ignore malformed package.json
    }
  }
  return map;
}

function extractImportSpecifiers(file: ScannedFile): string[] {
  const specs: string[] = [];
  if (file.extension === '.py') {
    for (const match of file.content.matchAll(PY_IMPORT_RE)) {
      const mod = match[1] ?? match[2];
      if (mod) {
        specs.push(mod);
      }
    }
    return specs;
  }

  for (const match of file.content.matchAll(JS_IMPORT_RE)) {
    const spec = match[1] ?? match[2];
    if (spec) {
      specs.push(spec);
    }
  }
  return specs;
}

function resolveRelativeImport(
  fromRelPath: string,
  specifier: string,
  byPath: Map<string, ScannedFile>,
): string | null {
  const fromDir = path.posix.dirname(fromRelPath);
  const rawJoined = path.posix.normalize(path.posix.join(fromDir, specifier));

  if (byPath.has(rawJoined)) {
    return rawJoined;
  }

  // TypeScript ESM imports often end in .js/.mjs/.cjs while source is .ts/.mts/.cts
  const withoutJsExt = rawJoined.replace(/\.(?:js|jsx|mjs|cjs)$/i, '');
  const candidates: string[] = [];

  for (const ext of TS_JS_EXTENSIONS) {
    candidates.push(`${withoutJsExt}${ext}`);
  }
  for (const ext of TS_JS_EXTENSIONS) {
    candidates.push(path.posix.join(rawJoined, `index${ext}`));
  }

  for (const candidate of candidates) {
    if (byPath.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

function extractExportedSymbols(content: string): string[] {
  const symbols = new Set<string>();
  for (const match of content.matchAll(EXPORT_SYMBOL_RE)) {
    if (match[1]) {
      symbols.add(match[1]);
    }
  }
  return Array.from(symbols);
}

function stripCodeExtensions(fileName: string): string {
  return fileName.replace(/\.(?:test|spec)?\.[a-z0-9]+$/i, '');
}
