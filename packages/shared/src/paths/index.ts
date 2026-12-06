import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AntiStudioBridgeError } from '../errors/index.js';

export interface AntiStudioPaths {
  rootDir: string;
  configDir: string;
  dataDir: string;
  tasksDir: string;
  resultsDir: string;
  patchesDir: string;
  browserProfileDir: string;
  databasePath: string;
}

export function findProjectRoot(startDir?: string): string {
  const envRoot = process.env['ANTI_STUDIO_BRIDGE_HOME'];
  if (envRoot && fs.existsSync(envRoot)) {
    return path.resolve(envRoot);
  }

  let current = path.resolve(
    startDir ?? path.dirname(fileURLToPath(import.meta.url)),
  );

  for (let i = 0; i < 10; i++) {
    const pkgPath = path.join(current, 'package.json');
    const configDir = path.join(current, 'config');
    if (fs.existsSync(pkgPath) && fs.existsSync(configDir)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  return process.cwd();
}

export function resolveAntiStudioPaths(rootDir?: string): AntiStudioPaths {
  const resolvedRoot = path.resolve(rootDir ?? findProjectRoot());
  const dataDir = process.env['ANTI_STUDIO_DATA_DIR']
    ? path.resolve(process.env['ANTI_STUDIO_DATA_DIR'])
    : path.join(resolvedRoot, 'data');

  return {
    rootDir: resolvedRoot,
    configDir: path.join(resolvedRoot, 'config'),
    dataDir,
    tasksDir: path.join(dataDir, 'tasks'),
    resultsDir: path.join(dataDir, 'results'),
    patchesDir: path.join(dataDir, 'patches'),
    browserProfileDir: path.join(dataDir, 'browser-profile'),
    databasePath: path.join(dataDir, 'anti-studio-bridge.db'),
  };
}

export function ensureDirExists(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true });
}

export function atomicWriteFileSync(filePath: string, content: string): void {
  ensureDirExists(path.dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Resolves a relative path inside a base directory and rejects any path traversal.
 */
export function resolveSafeSubpath(baseDir: string, unsafeRelativePath: string): string {
  if (path.isAbsolute(unsafeRelativePath)) {
    throw new AntiStudioBridgeError('PATH_TRAVERSAL', `Absolute path not allowed: ${unsafeRelativePath}`);
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, unsafeRelativePath);
  const rel = path.relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new AntiStudioBridgeError(
      'PATH_TRAVERSAL',
      `Path escapes allowed directory: ${unsafeRelativePath}`,
    );
  }
  return resolvedTarget;
}

/**
 * Verifies that a target path (and any existing ancestor) does not escape baseDir via symlinks.
 */
export function assertRealpathWithinBase(baseDir: string, unsafeRelativePath: string): string {
  const lexicalTarget = resolveSafeSubpath(baseDir, unsafeRelativePath);
  const resolvedBase = path.resolve(baseDir);
  const realBase = fs.existsSync(resolvedBase) ? fs.realpathSync(resolvedBase) : resolvedBase;

  // Walk up from lexicalTarget until an existing filesystem path is found, rejecting symlinks escaping realBase
  let probe = lexicalTarget;
  const pendingSegments: string[] = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) {
      break;
    }
    pendingSegments.unshift(path.basename(probe));
    probe = parent;
  }

  // Also check if any existing intermediate segment is a symlink pointing outside realBase
  if (fs.existsSync(probe)) {
    const stat = fs.lstatSync(probe);
    if (stat.isSymbolicLink()) {
      const linkTarget = fs.realpathSync(probe);
      const relLink = path.relative(realBase, linkTarget);
      if (relLink.startsWith('..') || path.isAbsolute(relLink)) {
        throw new AntiStudioBridgeError(
          'PATH_TRAVERSAL',
          `Symlink escapes allowed directory: ${unsafeRelativePath}`,
        );
      }
    }
    const realProbe = fs.realpathSync(probe);
    const relReal = path.relative(realBase, realProbe);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      throw new AntiStudioBridgeError(
        'PATH_TRAVERSAL',
        `Resolved path escapes allowed directory: ${unsafeRelativePath}`,
      );
    }
    return path.join(realProbe, ...pendingSegments);
  }

  return lexicalTarget;
}
