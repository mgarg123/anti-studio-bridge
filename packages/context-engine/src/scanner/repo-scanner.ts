import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AntiStudioBridgeError } from '@anti-studio-bridge/shared';
import { PathFilter, normalizeRelPath } from '../filtering/exclusions.js';

export interface ScannedFile {
  relativePath: string;
  absolutePath: string;
  extension: string;
  byteSize: number;
  mtimeMs?: number;
  lineCount: number;
  content: string;
  isTestFile: boolean;
  isConfigFile: boolean;
}

export interface ScanOptions {
  maxFileBytes?: number;
  maxFilesToScan?: number;
  includedFiles?: string[];
  cachedSecretFilter?: Map<string, { mtimeMs: number; byteSize: number; hasSecretContent: boolean }>;
  onSecretFileDetected?: (info: {
    relativePath: string;
    mtimeMs: number;
    byteSize: number;
    sha256: string;
  }) => void;
}

const DEFAULT_MAX_FILE_BYTES = 512 * 1024;
const DEFAULT_MAX_FILES_TO_SCAN = 5000;

export class RepositoryScanner {
  constructor(
    private readonly repositoryRoot: string,
    private readonly pathFilter: PathFilter,
  ) {}

  public scan(options?: ScanOptions): {
    files: ScannedFile[];
    warnings: string[];
  } {
    const resolvedRoot = path.resolve(this.repositoryRoot);
    if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
      throw new AntiStudioBridgeError(
        'NOT_FOUND',
        `Repository root does not exist or is not a directory: ${this.repositoryRoot}`,
      );
    }

    const maxFileBytes = options?.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
    const maxFiles = options?.maxFilesToScan ?? DEFAULT_MAX_FILES_TO_SCAN;
    const files: ScannedFile[] = [];
    const seen = new Set<string>();
    const warnings: string[] = [];

    const visitDir = (dirAbs: string) => {
      if (files.length >= maxFiles) {
        return;
      }
      const dirRel = normalizeRelPath(path.relative(resolvedRoot, dirAbs));
      if (dirRel) {
        this.pathFilter.loadDirectoryGitignore(dirRel);
      }

      const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));

      for (const entry of entries) {
        if (files.length >= maxFiles) {
          break;
        }
        const absPath = path.join(dirAbs, entry.name);
        // Reject symlinks escaping repositoryRoot
        if (entry.isSymbolicLink()) {
          const real = safeRealpath(absPath);
          if (!real || !isInsideRoot(resolvedRoot, real)) {
            continue;
          }
        }

        const relPath = normalizeRelPath(path.relative(resolvedRoot, absPath));
        if (!relPath) {
          continue;
        }

        if (entry.isDirectory()) {
          if (!this.pathFilter.isExcludedDirectory(relPath)) {
            visitDir(absPath);
          }
          continue;
        }

        if (!entry.isFile()) {
          continue;
        }

        if (this.pathFilter.isSecretOrExcludedFile(relPath)) {
          continue;
        }

        const scanned = this.tryReadFile(absPath, relPath, maxFileBytes, warnings, options);
        if (scanned) {
          files.push(scanned);
          seen.add(relPath);
        }
      }
    };

    visitDir(resolvedRoot);

    if (files.length >= maxFiles) {
      warnings.push(
        `Repository scan capped at ${maxFiles} files; pass included_files to target specific paths.`,
      );
    }

    // Ensure explicitly included files are checked safely even if outside normal threshold
    for (const rawInc of options?.includedFiles ?? []) {
      const incRel = normalizeRelPath(rawInc);
      if (!incRel || seen.has(incRel)) {
        continue;
      }
      const absInc = path.resolve(resolvedRoot, incRel);
      if (!isInsideRoot(resolvedRoot, absInc)) {
        throw new AntiStudioBridgeError(
          'PATH_TRAVERSAL',
          `Included file escapes repository root: ${rawInc}`,
        );
      }
      if (!fs.existsSync(absInc) || !fs.statSync(absInc).isFile()) {
        warnings.push(`Included file not found: ${rawInc}`);
        continue;
      }
      if (this.pathFilter.isSecretOrExcludedFile(incRel)) {
        warnings.push(`Excluded secret/ignored file from included_files: ${rawInc}`);
        continue;
      }
      const scanned = this.tryReadFile(absInc, incRel, maxFileBytes * 2, warnings, options);
      if (scanned) {
        files.push(scanned);
        seen.add(incRel);
      }
    }

    return { files, warnings };
  }

  private tryReadFile(
    absPath: string,
    relPath: string,
    maxBytes: number,
    warnings: string[],
    options?: ScanOptions,
  ): ScannedFile | null {
    const stat = fs.statSync(absPath);
    if (stat.size > maxBytes) {
      warnings.push(`Skipped oversized file (${stat.size} bytes): ${relPath}`);
      return null;
    }

    // Fast stat() short-circuit for previously detected secret files
    const cachedSecret = options?.cachedSecretFilter?.get(relPath);
    if (
      cachedSecret &&
      cachedSecret.hasSecretContent &&
      cachedSecret.mtimeMs === stat.mtimeMs &&
      cachedSecret.byteSize === stat.size
    ) {
      warnings.push(`Excluded file containing private key material: ${relPath}`);
      return null;
    }

    const buffer = fs.readFileSync(absPath);
    if (looksBinary(buffer)) {
      return null;
    }

    const content = buffer.toString('utf8');
    if (this.pathFilter.isSecretContent(content)) {
      warnings.push(`Excluded file containing private key material: ${relPath}`);
      options?.onSecretFileDetected?.({
        relativePath: relPath,
        mtimeMs: stat.mtimeMs,
        byteSize: stat.size,
        sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
      });
      return null;
    }

    const lineCount = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    const ext = path.posix.extname(relPath).toLowerCase();

    return {
      relativePath: relPath,
      absolutePath: absPath,
      extension: ext,
      byteSize: stat.size,
      mtimeMs: stat.mtimeMs,
      lineCount,
      content,
      isTestFile: isTestPath(relPath),
      isConfigFile: isConfigPath(relPath),
    };
  }
}

function looksBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 512);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) {
      return true;
    }
  }
  return false;
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function safeRealpath(target: string): string | null {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

export function isTestPath(relPath: string): boolean {
  return (
    /(?:^|\/)(?:tests?|__tests__|spec|__mocks__)\//i.test(relPath) ||
    /\.(?:test|spec)\.[a-z0-9]+$/i.test(relPath)
  );
}

export function isConfigPath(relPath: string): boolean {
  const base = path.posix.basename(relPath).toLowerCase();
  return (
    base === 'package.json' ||
    base.startsWith('tsconfig') ||
    base.startsWith('vitest.config') ||
    base.startsWith('vite.config') ||
    base === 'cargo.toml' ||
    base === 'go.mod' ||
    base === 'pyproject.toml' ||
    relPath.startsWith('config/')
  );
}
