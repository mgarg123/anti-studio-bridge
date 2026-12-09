import type { McpServer } from '@modelcontextprotocol/server';
import {
  AntiStudioBridgeError,
  type PatchToolInput,
  PatchToolInputSchema,
  type VerifyPatchInput,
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

export type PostPatchVerificationResult = Awaited<ReturnType<typeof runPostPatchVerification>>;

export type VerifyPatchToolInput = Omit<VerifyPatchInput, 'prepare_repair_on_failure'> & {
  prepare_repair_on_failure?: boolean;
};

export interface VerifyPatchRepairSummary {
  task_id: string;
  status: string;
  previousTaskId?: string;
  chatUrl?: string;
  estimatedTokens: number;
  budgetTokens: number;
  selectedFiles: Array<{
    path: string;
    lines: number;
    estTokens: number;
    reason: string;
  }>;
  continue_session: boolean;
  nextStep: string;
}

export interface VerifyPatchToolResult extends PostPatchVerificationResult {
  repair_task_id?: string;
  repair_task?: VerifyPatchRepairSummary;
  repair_warning?: string;
}

export function buildVerificationRepairDescription(
  result: PostPatchVerificationResult,
  sourceTask?: { id: string; title: string } | null,
): string {
  const lines: string[] = [
    'Post-patch verification failed. Diagnose the root cause and provide a minimal, directly applicable repair patch (unified diff or JSON search/replace edits) to make verification pass.',
    '',
    `- Verification command: \`${result.command}\``,
    `- Exit code: ${result.exitCode}`,
    `- Summary: ${result.summary}`,
  ];
  if (sourceTask) {
    lines.push(`- Previous task: ${sourceTask.id} (${sourceTask.title})`);
  }
  lines.push(
    '',
    '## Failing Verification Output (`tailOutput`)',
    '```text',
    result.tailOutput.trim() || '(no output captured)',
    '```',
  );
  return lines.join('\n');
}

export async function executeVerifyPatch(
  ctx: Pick<AiStudioRuntimeContext, 'taskStore' | 'taskManager'>,
  input: VerifyPatchToolInput,
): Promise<VerifyPatchToolResult> {
  const res = await runPostPatchVerification({
    repositoryRoot: input.repository_root,
    ...(input.runner ? { runner: input.runner } : {}),
    ...(input.npm_script ? { npmScript: input.npm_script } : {}),
    ...(input.test_paths ? { testPaths: input.test_paths } : {}),
    ...(input.timeout_ms ? { timeoutMs: input.timeout_ms } : {}),
  });

  if (res.passed || !input.prepare_repair_on_failure) {
    return res;
  }

  const sourceTask = input.task_id ? ctx.taskStore.getTask(input.task_id) : null;
  const repairWarning =
    input.task_id && !sourceTask
      ? `Source task "${input.task_id}" was not found; prepared standalone repair task without inheriting thread context.`
      : undefined;

  const prepared = ctx.taskManager.prepareTask({
    taskDescription: buildVerificationRepairDescription(res, sourceTask),
    taskType: 'debugging',
    repositoryRoot: input.repository_root,
    ...(sourceTask ? { previousTaskId: sourceTask.id } : {}),
    ...(sourceTask?.chatUrl ? { chatUrl: sourceTask.chatUrl } : {}),
    contextMode: 'auto',
    title: sourceTask
      ? `Repair verification failure for ${sourceTask.id}`
      : `Repair verification failure (${res.command})`,
  });

  const continueSession = Boolean(prepared.task.previousTaskId || prepared.task.chatUrl);

  return {
    ...res,
    repair_task_id: prepared.task.id,
    repair_task: {
      task_id: prepared.task.id,
      status: prepared.task.status,
      ...(prepared.task.previousTaskId ? { previousTaskId: prepared.task.previousTaskId } : {}),
      ...(prepared.task.chatUrl ? { chatUrl: prepared.task.chatUrl } : {}),
      estimatedTokens: prepared.manifest.estimatedTokens,
      budgetTokens: prepared.manifest.budgetTokens,
      selectedFiles: prepared.manifest.files.map((f) => ({
        path: f.relativePath,
        lines: f.lineCount,
        estTokens: f.estimatedTokens,
        reason: f.reason,
      })),
      continue_session: continueSession,
      nextStep: `Call anti_studio_submit_task with task_id="${prepared.task.id}" to request a repair patch${continueSession ? ' in the same AI Studio thread' : ''}.`,
    },
    ...(repairWarning ? { repair_warning: repairWarning } : {}),
  };
}

export async function executePatchTool(
  ctx: Pick<AiStudioRuntimeContext, 'paths' | 'taskStore' | 'artifactStore' | 'taskManager'>,
  input: PatchToolInput,
): Promise<unknown> {
  switch (input.action) {
    case 'preview': {
      if (!input.task_id) {
        throw new AntiStudioBridgeError('INVALID_INPUT', 'task_id is required for action="preview".');
      }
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
      return {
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
      };
    }

    case 'apply': {
      if (!input.task_id) {
        throw new AntiStudioBridgeError('INVALID_INPUT', 'task_id is required for action="apply".');
      }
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
      return applyPatchSafely({
        taskId: task.id,
        patchText,
        repositoryRoot: repoRoot,
        patchesDir: ctx.paths.patchesDir,
        approved: input.approved === true,
        allowDirtyFiles: input.allow_dirty,
      });
    }

    case 'rollback': {
      if (!input.task_id) {
        throw new AntiStudioBridgeError('INVALID_INPUT', 'task_id is required for action="rollback".');
      }
      const task = ctx.taskStore.getTaskOrThrow(input.task_id);
      return rollbackPatch(
        task.id,
        ctx.paths.patchesDir,
        input.repository_root ?? task.repositoryRoot ?? undefined,
      );
    }

    case 'verify': {
      const parsed = VerifyPatchInputSchema.safeParse({
        repository_root: input.repository_root,
        ...(input.runner !== undefined ? { runner: input.runner } : {}),
        ...(input.npm_script !== undefined ? { npm_script: input.npm_script } : {}),
        ...(input.timeout_ms !== undefined ? { timeout_ms: input.timeout_ms } : {}),
        ...(input.test_paths !== undefined ? { test_paths: input.test_paths } : {}),
        ...(input.task_id !== undefined ? { task_id: input.task_id } : {}),
        prepare_repair_on_failure: input.prepare_repair_on_failure,
      });
      if (!parsed.success) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
        );
      }
      return executeVerifyPatch(ctx, parsed.data);
    }
  }
}

export function registerPatchTools(server: McpServer, ctx: AiStudioRuntimeContext): void {
  server.registerTool(
    'anti_studio_patch',
    {
      title: 'Anti-Studio Patch Preview, Apply, Rollback & Verify',
      description:
        'Action-dispatched safe patch lifecycle tool (action: preview | apply | rollback | verify). Applying a patch strictly requires explicit user authorization (approved=true) and creates a rollback backup. Verification supports allowlisted runners and optional prepare_repair_on_failure=true (with optional task_id) to bundle failing tailOutput into a follow-up repair_task_id without modifying files.',
      inputSchema: PatchToolInputSchema,
    },
    async (input) => {
      try {
        const res = await executePatchTool(ctx, input);
        return jsonTextResult(res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
