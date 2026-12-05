import type { McpServer } from '@modelcontextprotocol/server';
import {
  ApplyPatchInputSchema,
  NeonBridgeError,
  PreviewPatchInputSchema,
  RollbackPatchInputSchema,
  VerifyPatchInputSchema,
} from '@neon-bridge/shared';
import {
  applyPatchSafely,
  previewPatch,
  rollbackPatch,
  runPostPatchVerification,
} from '@neon-bridge/patch-engine';
import { type NeonRuntimeContext, errorResult, jsonTextResult } from './tool-helpers.js';

export function registerPatchTools(server: McpServer, ctx: NeonRuntimeContext): void {
  server.registerTool(
    'neon_preview_patch',
    {
      title: 'Preview Neon Patch',
      description:
        'Extract and validate a proposed unified diff for a task without modifying any project files.',
      inputSchema: PreviewPatchInputSchema,
    },
    async (input) => {
      try {
        const task = ctx.taskStore.getTaskOrThrow(input.task_id);
        const repoRoot = input.repository_root ?? task.repositoryRoot;
        if (!repoRoot) {
          throw new NeonBridgeError(
            'INVALID_INPUT',
            'repository_root is required to preview and validate a patch.',
          );
        }
        const patchText = input.patch_text ?? ctx.artifactStore.readPatch(task);
        const preview = previewPatch(patchText, repoRoot, {
          allowDirtyFiles: input.allow_dirty,
        });
        return jsonTextResult({
          task_id: task.id,
          patchPath: task.patchPath,
          valid: preview.valid,
          canApplySafely: preview.canApplySafely,
          files: preview.files,
          totalInsertions: preview.totalInsertions,
          totalDeletions: preview.totalDeletions,
          dirtyFiles: preview.dirtyFiles,
          issues: preview.issues,
          ...(input.include_diff ? { patchText: preview.patchText } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'neon_apply_patch',
    {
      title: 'Apply Approved Neon Patch',
      description:
        'Apply a validated unified diff to the repository ONLY after explicit user authorization (approved=true). Automatically creates a backup for rollback.',
      inputSchema: ApplyPatchInputSchema,
    },
    async (input) => {
      try {
        const task = ctx.taskStore.getTaskOrThrow(input.task_id);
        const repoRoot = input.repository_root ?? task.repositoryRoot;
        if (!repoRoot) {
          throw new NeonBridgeError(
            'INVALID_INPUT',
            'repository_root is required to apply a patch.',
          );
        }
        const patchText = input.patch_text ?? ctx.artifactStore.readPatch(task);
        const result = applyPatchSafely({
          taskId: task.id,
          patchText,
          repositoryRoot: repoRoot,
          patchesDir: ctx.paths.patchesDir,
          approved: input.approved,
          allowDirtyFiles: input.allow_dirty,
        });
        return jsonTextResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'neon_rollback_patch',
    {
      title: 'Rollback Applied Neon Patch',
      description:
        'Restore original file contents and remove newly created files from a previously applied Neon patch backup.',
      inputSchema: RollbackPatchInputSchema,
    },
    async (input) => {
      try {
        const task = ctx.taskStore.getTaskOrThrow(input.task_id);
        const result = rollbackPatch(
          task.id,
          ctx.paths.patchesDir,
          input.repository_root ?? task.repositoryRoot ?? undefined,
        );
        return jsonTextResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'neon_verify_patch',
    {
      title: 'Verify Repository Tests After Patch',
      description:
        'Run the repository test suite safely (no shell injection) and return a compact pass/fail summary.',
      inputSchema: VerifyPatchInputSchema,
    },
    async (input) => {
      try {
        const res = await runPostPatchVerification({
          repositoryRoot: input.repository_root,
          ...(input.npm_script ? { npmScript: input.npm_script } : {}),
          ...(input.timeout_ms ? { timeoutMs: input.timeout_ms } : {}),
        });
        return jsonTextResult(res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
