import fs from 'node:fs';
import path from 'node:path';
import {
  AntiStudioBridgeError,
  assertRealpathWithinBase,
  ensureDirExists,
  resolveSafeSubpath,
} from '@anti-studio-bridge/shared';
import { parseUnifiedDiff, repairHunkCounts } from '../parser/diff-parser.js';
import {
  applyHunksInMemory,
  splitLinesPreservingStructure,
  validateParsedPatch,
} from '../validator/patch-validator.js';

export interface ApplyPatchOptions {
  taskId: string;
  patchText: string;
  repositoryRoot: string;
  patchesDir: string;
  approved: boolean;
  allowDirtyFiles?: boolean;
  repairHunks?: boolean;
}

export interface BackupEntry {
  relativePath: string;
  kind: 'modify' | 'create' | 'delete';
  existedBefore: boolean;
  originalContent: string | null;
}

export interface BackupManifest {
  taskId: string;
  repositoryRoot: string;
  createdAt: string;
  entries: BackupEntry[];
}

export interface ApplyPatchResult {
  applied: boolean;
  taskId: string;
  repositoryRoot: string;
  modifiedFiles: string[];
  createdFiles: string[];
  deletedFiles: string[];
  backupManifestPath: string;
}

export interface RollbackPatchResult {
  rolledBack: boolean;
  taskId: string;
  restoredFiles: string[];
  removedCreatedFiles: string[];
}

export function applyPatchSafely(options: ApplyPatchOptions): ApplyPatchResult {
  if (!options.approved) {
    throw new AntiStudioBridgeError(
      'INVALID_INPUT',
      'Patch application requires explicit user authorization (approved=true).',
      {
        remediation: 'Inspect the patch with anti_studio_preview_patch and pass approved=true after user approval.',
      },
    );
  }

  const resolvedRoot = path.resolve(options.repositoryRoot);
  const rawParsed = parseUnifiedDiff(options.patchText);
  const parsed = options.repairHunks === false ? rawParsed : repairHunkCounts(rawParsed);
  const validation = validateParsedPatch(parsed, resolvedRoot, {
    allowDirtyFiles: options.allowDirtyFiles,
  });

  if (!validation.valid) {
    throw new AntiStudioBridgeError(
      'INVALID_INPUT',
      `Patch validation failed: ${validation.issues.map((i) => `${i.filePath}: ${i.message}`).join('; ')}`,
      {
        details: {
          issues: validation.issues,
          dirtyFiles: validation.dirtyFiles,
        },
      },
    );
  }

  // Prepare backup before modifying any file
  const backupEntries: BackupEntry[] = [];
  const plannedWrites: Array<{
    relPath: string;
    absPath: string;
    kind: 'modify' | 'create' | 'delete';
    nextContent: string | null;
  }> = [];

  for (const filePatch of parsed.files) {
    const absTarget = validation.resolvedTargets.get(filePatch.targetPath);
    if (!absTarget) {
      throw new AntiStudioBridgeError(
        'INTERNAL_ERROR',
        `Missing resolved target path for ${filePatch.targetPath}`,
      );
    }

    const existedBefore = fs.existsSync(absTarget);
    const originalContent = existedBefore ? fs.readFileSync(absTarget, 'utf8') : null;

    backupEntries.push({
      relativePath: filePatch.targetPath,
      kind: filePatch.kind,
      existedBefore,
      originalContent,
    });

    if (filePatch.kind === 'delete') {
      plannedWrites.push({
        relPath: filePatch.targetPath,
        absPath: absTarget,
        kind: 'delete',
        nextContent: null,
      });
    } else {
      const origLines =
        originalContent !== null ? splitLinesPreservingStructure(originalContent) : [];
      const updatedLines = applyHunksInMemory(origLines, filePatch.hunks);
      const nextContent = updatedLines.length > 0 ? `${updatedLines.join('\n')}\n` : '';
      plannedWrites.push({
        relPath: filePatch.targetPath,
        absPath: absTarget,
        kind: filePatch.kind,
        nextContent,
      });
    }
  }

  const backupDir = resolveSafeSubpath(options.patchesDir, `${options.taskId}.backup`);
  ensureDirExists(backupDir);
  const backupManifestPath = path.join(backupDir, 'backup-manifest.json');
  const backupManifest: BackupManifest = {
    taskId: options.taskId,
    repositoryRoot: resolvedRoot,
    createdAt: new Date().toISOString(),
    entries: backupEntries,
  };
  fs.writeFileSync(backupManifestPath, JSON.stringify(backupManifest, null, 2), 'utf8');

  const modifiedFiles: string[] = [];
  const createdFiles: string[] = [];
  const deletedFiles: string[] = [];

  try {
    for (const write of plannedWrites) {
      if (write.kind === 'delete') {
        if (fs.existsSync(write.absPath)) {
          fs.unlinkSync(write.absPath);
        }
        deletedFiles.push(write.relPath);
      } else {
        ensureDirExists(path.dirname(write.absPath));
        fs.writeFileSync(write.absPath, write.nextContent ?? '', 'utf8');
        if (write.kind === 'create') {
          createdFiles.push(write.relPath);
        } else {
          modifiedFiles.push(write.relPath);
        }
      }
    }
  } catch (err) {
    // Rollback partial writes immediately
    restoreFromBackupManifest(backupManifest);
    throw new AntiStudioBridgeError(
      'INTERNAL_ERROR',
      `Failed while applying patch; rolled back partial changes: ${err instanceof Error ? err.message : String(err)}`,
      { cause: err },
    );
  }

  return {
    applied: true,
    taskId: options.taskId,
    repositoryRoot: resolvedRoot,
    modifiedFiles,
    createdFiles,
    deletedFiles,
    backupManifestPath,
  };
}

export function rollbackPatch(
  taskId: string,
  patchesDir: string,
  repositoryRoot?: string,
): RollbackPatchResult {
  const backupDir = resolveSafeSubpath(patchesDir, `${taskId}.backup`);
  const backupManifestPath = path.join(backupDir, 'backup-manifest.json');
  if (!fs.existsSync(backupManifestPath)) {
    throw new AntiStudioBridgeError(
      'NOT_FOUND',
      `No backup manifest found for task ${taskId} at ${backupManifestPath}`,
    );
  }

  const manifest = JSON.parse(
    fs.readFileSync(backupManifestPath, 'utf8'),
  ) as BackupManifest;

  if (repositoryRoot) {
    manifest.repositoryRoot = path.resolve(repositoryRoot);
  }

  return restoreFromBackupManifest(manifest);
}

function restoreFromBackupManifest(manifest: BackupManifest): RollbackPatchResult {
  const restoredFiles: string[] = [];
  const removedCreatedFiles: string[] = [];

  for (const entry of manifest.entries) {
    const absTarget = assertRealpathWithinBase(manifest.repositoryRoot, entry.relativePath);
    if (!entry.existedBefore) {
      if (fs.existsSync(absTarget)) {
        fs.unlinkSync(absTarget);
        removedCreatedFiles.push(entry.relativePath);
      }
    } else if (entry.originalContent !== null) {
      ensureDirExists(path.dirname(absTarget));
      fs.writeFileSync(absTarget, entry.originalContent, 'utf8');
      restoredFiles.push(entry.relativePath);
    }
  }

  return {
    rolledBack: true,
    taskId: manifest.taskId,
    restoredFiles,
    removedCreatedFiles,
  };
}
