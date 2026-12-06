import fs from 'node:fs';
import path from 'node:path';
import { AntiStudioBridgeError, type AntiStudioPaths, resolveSafeSubpath } from '@anti-studio-bridge/shared';
import type { TaskStore } from './sqlite.js';

export interface DeleteTaskResult {
  deleted: boolean;
  taskId: string;
  removedArtifacts: string[];
}

export interface PruneTasksOptions {
  olderThanDays: number;
  keepRecent?: number;
  dryRun?: boolean;
}

export interface PruneTasksResult {
  dryRun: boolean;
  olderThanDays: number;
  candidateTaskIds: string[];
  deletedCount: number;
}

export function deleteTaskAndArtifacts(
  taskStore: TaskStore,
  paths: AntiStudioPaths,
  taskId: string,
): DeleteTaskResult {
  if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) {
    throw new AntiStudioBridgeError('INVALID_INPUT', `Invalid task ID format: ${taskId}`);
  }

  const task = taskStore.getTaskOrThrow(taskId);
  if (task.status === 'SUBMITTING' || task.status === 'THINKING' || task.status === 'GENERATING') {
    throw new AntiStudioBridgeError(
      'INVALID_STATE_TRANSITION',
      `Cannot delete active task ${taskId} (${task.status}). Cancel it first.`,
    );
  }

  const removedArtifacts: string[] = [];
  const taskDir = resolveSafeSubpath(paths.tasksDir, taskId);
  if (fs.existsSync(taskDir)) {
    fs.rmSync(taskDir, { recursive: true, force: true });
    removedArtifacts.push(taskDir);
  }

  const resultCopy = resolveSafeSubpath(paths.resultsDir, `${taskId}.md`);
  if (fs.existsSync(resultCopy)) {
    fs.rmSync(resultCopy, { force: true });
    removedArtifacts.push(resultCopy);
  }

  const patchFile = resolveSafeSubpath(paths.patchesDir, `${taskId}.patch`);
  if (fs.existsSync(patchFile)) {
    fs.rmSync(patchFile, { force: true });
    removedArtifacts.push(patchFile);
  }

  const backupDir = resolveSafeSubpath(paths.patchesDir, `${taskId}.backup`);
  if (fs.existsSync(backupDir)) {
    fs.rmSync(backupDir, { recursive: true, force: true });
    removedArtifacts.push(backupDir);
  }

  const deleted = taskStore.deleteTaskRow(taskId);
  return {
    deleted,
    taskId,
    removedArtifacts,
  };
}

export function pruneOldTasks(
  taskStore: TaskStore,
  paths: AntiStudioPaths,
  options: PruneTasksOptions,
): PruneTasksResult {
  const cutoffIso = new Date(
    Date.now() - options.olderThanDays * 24 * 60 * 60 * 1000,
  ).toISOString();
  const keepRecent = options.keepRecent ?? 20;
  const candidates = taskStore
    .listTasksOlderThan(cutoffIso, keepRecent)
    .filter((t) => t.status !== 'SUBMITTING' && t.status !== 'THINKING' && t.status !== 'GENERATING');

  if (options.dryRun) {
    return {
      dryRun: true,
      olderThanDays: options.olderThanDays,
      candidateTaskIds: candidates.map((c) => c.id),
      deletedCount: 0,
    };
  }

  let deletedCount = 0;
  for (const candidate of candidates) {
    const res = deleteTaskAndArtifacts(taskStore, paths, candidate.id);
    if (res.deleted) {
      deletedCount += 1;
    }
  }

  return {
    dryRun: false,
    olderThanDays: options.olderThanDays,
    candidateTaskIds: candidates.map((c) => c.id),
    deletedCount,
  };
}

export function getArtifactDirectoryDiskSummary(paths: AntiStudioPaths): {
  tasksCount: number;
  patchesCount: number;
} {
  const tasksCount = fs.existsSync(paths.tasksDir)
    ? fs
        .readdirSync(paths.tasksDir, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.')).length
    : 0;
  const patchesCount = fs.existsSync(paths.patchesDir)
    ? fs
        .readdirSync(paths.patchesDir, { withFileTypes: true })
        .filter((d) => d.isFile() && d.name.endsWith('.patch')).length
    : 0;
  return { tasksCount, patchesCount };
}
