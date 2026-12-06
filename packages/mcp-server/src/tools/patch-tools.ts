import type { McpServer } from '@modelcontextprotocol/server';
import {
  ApplyPatchInputSchema,
  AntiStudioBridgeError,
  PreviewPatchInputSchema,
  RollbackPatchInputSchema,
  VerifyPatchInputSchema,
} from '@anti-studio-bridge/shared';
import {
  applyPatchSafely,
  extractPatchFromResponse,
  previewPatch,
  rollbackPatch,
  runPostPatchVerification,
} from '@anti-studio-bridge/patch-engine';
import { type AiStudioRuntimeContext, errorResult, jsonTextResult } from './tool-helpers.js';

export function registerPatchTools(server: McpServer, ctx: AiStudioRuntimeContext): void {
  server.registerTool(
    'anti_studio_preview_patch',
    {
      title: 'Preview Anti-Studio Patch',
      description:
        'Extract and validate a proposed unified diff for a task without modifying any project files.',
      inputSchema: PreviewPatchInputSchema,
    },
    async (input) => {
      try {
        const task = ctx.taskStore.getTaskOrThrow(input.task_id);
        const repoRoot = input.repository_root ?? task.repositoryRoot;
        if (!repoRoot) {
          throw new AntiStudioBridgeError(
            'INVALID_INPUT',
            'repository_root is required to preview and validate a patch.',
          );
        }
        const patchText = input.patch_text
          ? (extractPatchFromResponse(input.patch_text, repoRoot)?.patchText ?? input.patch_text)
          : ctx.artifactStore.readPatch(task, repoRoot);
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
    'anti_studio_apply_patch',
    {
      title: 'Apply Approved Anti-Studio Patch',
      description:
        'Apply a validated unified diff to the repository ONLY after explicit user authorization (approved=true). Automatically creates a backup for rollback.',
      inputSchema: ApplyPatchInputSchema,
    },
    async (input) => {
      try {
        const task = ctx.taskStore.getTaskOrThrow(input.task_id);
        const repoRoot = input.repository_root ?? task.repositoryRoot;
        if (!repoRoot) {
          throw new AntiStudioBridgeError(
            'INVALID_INPUT',
            'repository_root is required to apply a patch.',
          );
        }
        const patchText = input.patch_text
          ? (extractPatchFromResponse(input.patch_text, repoRoot)?.patchText ?? input.patch_text)
          : ctx.artifactStore.readPatch(task, repoRoot);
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
    'anti_studio_rollback_patch',
    {
      title: 'Rollback Applied Anti-Studio Patch',
      description:
        'Restore original file contents and remove newly created files from a previously applied Anti-Studio patch backup.',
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
    'anti_studio_verify_patch',
    {
      title: 'Verify Repository Tests After Patch',
      description:
        'Run the repository test or analyzer suite safely via allowlisted runners (auto-detect, npm_script, flutter_analyze, flutter_test, dart_analyze, dart_test, cargo_test, go_test, pytest) and return a compact pass/fail summary.',
      inputSchema: VerifyPatchInputSchema,
    },
    async (input) => {
      try {
        const res = await runPostPatchVerification({
          repositoryRoot: input.repository_root,
          ...(input.runner ? { runner: input.runner } : {}),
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
