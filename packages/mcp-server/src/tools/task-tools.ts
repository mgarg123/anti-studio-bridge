import fs from 'node:fs';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  AntiStudioBridgeError,
  AwaitTaskInputSchema,
  type DelegateTaskInput,
  DelegateTaskInputSchema,
  GetResultInputSchema,
  PlanTaskInputSchema,
  PrepareTaskInputSchema,
  PruneTasksInputSchema,
  RouteTaskInputSchema,
  SubmitTaskInputSchema,
  type TasksToolInput,
  TasksToolInputSchema,
} from '@anti-studio-bridge/shared';
import { previewPatch } from '@anti-studio-bridge/patch-engine';
import {
  TaskOrchestrator,
  buildAnalyticsReport,
  deleteTaskAndArtifacts,
  getArtifactDirectoryDiskSummary,
  planTaskDeterministically,
  pruneOldTasks,
  routeTaskDeterministically,
} from '@anti-studio-bridge/task-engine';
import { type AiStudioRuntimeContext, errorResult, jsonTextResult } from './tool-helpers.js';

export interface ToolProgressContext {
  mcpReq?: {
    _meta?: { progressToken?: string | number };
    signal?: AbortSignal;
    notify?: (notification: {
      method: 'notifications/progress';
      params: {
        progressToken: string | number;
        progress: number;
        total: number;
        message?: string;
      };
    }) => Promise<void>;
  };
}

function createProgressSender(toolCtx?: ToolProgressContext) {
  const progressToken = toolCtx?.mcpReq?._meta?.progressToken;
  const notify = toolCtx?.mcpReq?.notify;
  const sendProgress = (progress: number, total: number, message: string): void => {
    if (progressToken === undefined || !notify) {
      return;
    }
    void notify({
      method: 'notifications/progress',
      params: {
        progressToken,
        progress,
        total,
        message,
      },
    }).catch(() => undefined);
  };
  return { progressToken, sendProgress };
}

function resolveExplicitTaskOverrides(input: {
  model?: string | null | undefined;
  selected_model?: string | null | undefined;
  selectedModel?: string | null | undefined;
  thinking_level?: z.infer<typeof PrepareTaskInputSchema>['thinking_level'];
  thinkingLevel?: z.infer<typeof PrepareTaskInputSchema>['thinkingLevel'];
}): {
  selectedModel?: string | null;
  thinkingLevel?: z.infer<typeof PrepareTaskInputSchema>['thinking_level'];
} {
  const modelCandidates = [input.model, input.selected_model, input.selectedModel].filter(
    (v) => v !== undefined,
  );
  if (modelCandidates.length > 1 && new Set(modelCandidates).size > 1) {
    throw new AntiStudioBridgeError(
      'INVALID_INPUT',
      `Conflicting model override parameters: ${modelCandidates.map((m) => JSON.stringify(m)).join(' vs ')}.`,
    );
  }
  const thinkingCandidates = [input.thinking_level, input.thinkingLevel].filter(
    (v) => v !== undefined,
  );
  if (thinkingCandidates.length > 1 && new Set(thinkingCandidates).size > 1) {
    throw new AntiStudioBridgeError(
      'INVALID_INPUT',
      `Conflicting thinking_level override parameters: ${thinkingCandidates.map((t) => JSON.stringify(t)).join(' vs ')}.`,
    );
  }

  return {
    ...(modelCandidates.length > 0 ? { selectedModel: modelCandidates[0]! } : {}),
    ...(thinkingCandidates.length > 0 ? { thinkingLevel: thinkingCandidates[0]! } : {}),
  };
}

function prepareTaskWithRouting(
  ctx: Pick<AiStudioRuntimeContext, 'settingsStore' | 'taskManager'>,
  input: z.infer<typeof PrepareTaskInputSchema>,
) {
  const overrides = resolveExplicitTaskOverrides(input);
  let routingDecision = null;
  let effectiveBudget = input.context_budget;

  if (input.auto_route) {
    routingDecision = routeTaskDeterministically({
      taskType: input.task_type,
      taskDescription: input.task_description,
      ...(input.included_files ? { includedFiles: input.included_files } : {}),
      ...(input.focus_symbols ? { focusSymbols: input.focus_symbols } : {}),
    });
    const current = ctx.settingsStore.getSettings();
    ctx.settingsStore.updateSettings({
      ...(current.selectedModel === null
        ? { selectedModel: routingDecision.recommendedModel }
        : {}),
      ...(current.thinkingLevel === null
        ? {
            presetName: routingDecision.recommendedPreset,
            thinkingLevel: routingDecision.recommendedThinkingLevel,
          }
        : {}),
      systemProfileId: routingDecision.recommendedProfileId,
    });
    if (!effectiveBudget) {
      effectiveBudget = routingDecision.recommendedContextBudget;
    }
  }

  const prepared = ctx.taskManager.prepareTask({
    taskDescription: input.task_description,
    taskType: input.task_type,
    ...(input.repository_root ? { repositoryRoot: input.repository_root } : {}),
    ...(input.included_files ? { includedFiles: input.included_files } : {}),
    ...(input.excluded_files ? { excludedFiles: input.excluded_files } : {}),
    ...(input.attachments ? { attachments: input.attachments } : {}),
    ...(input.reference_urls ? { referenceUrls: input.reference_urls } : {}),
    ...(effectiveBudget ? { contextBudget: effectiveBudget } : {}),
    ...(input.context_upload_threshold_tokens !== undefined
      ? { contextUploadThresholdTokens: input.context_upload_threshold_tokens }
      : {}),
    ...(input.previous_task_id ? { previousTaskId: input.previous_task_id } : {}),
    ...(input.chat_url ? { chatUrl: input.chat_url } : {}),
    contextMode: input.context_mode,
    sliceLargeFiles: input.slice_large_files,
    strictIncludedOnly: input.strict_included_only,
    ...(input.max_pull_rounds !== undefined ? { maxPullRounds: input.max_pull_rounds } : {}),
    ...(overrides.selectedModel !== undefined ? { selectedModel: overrides.selectedModel } : {}),
    ...(overrides.thinkingLevel !== undefined ? { thinkingLevel: overrides.thinkingLevel } : {}),
    ...(input.focus_symbols ? { focusSymbols: input.focus_symbols } : {}),
    ...(input.title ? { title: input.title } : {}),
  });

  return { prepared, routingDecision };
}

export async function executeTasksTool(
  ctx: Pick<AiStudioRuntimeContext, 'paths' | 'taskStore' | 'settingsStore' | 'taskManager' | 'taskQueue'>,
  input: TasksToolInput,
): Promise<unknown> {
  switch (input.action) {
    case 'status': {
      if (!input.task_id) {
        throw new AntiStudioBridgeError('INVALID_INPUT', 'task_id is required for action="status".');
      }
      return ctx.taskStore.getTaskOrThrow(input.task_id);
    }

    case 'list': {
      const tasks = ctx.taskStore.listTasks({
        ...(input.status ? { status: input.status } : {}),
        limit: input.limit ?? 20,
      });
      return {
        count: tasks.length,
        tasks: tasks.map((t) => ({
          id: t.id,
          taskType: t.taskType,
          title: t.title,
          status: t.status,
          selectedModel: t.selectedModel,
          thinkingLevel: t.thinkingLevel,
          createdAt: t.createdAt,
          completedAt: t.completedAt,
        })),
      };
    }

    case 'cancel': {
      if (!input.task_id) {
        throw new AntiStudioBridgeError('INVALID_INPUT', 'task_id is required for action="cancel".');
      }
      const task = ctx.taskStore.getTaskOrThrow(input.task_id);
      const queueCancel = ctx.taskQueue.cancel(input.task_id);

      if (queueCancel === 'cancelled_queued') {
        const cancelled = ctx.taskManager.cancelTask(input.task_id, 'Cancelled while queued');
        return {
          cancelled: true,
          task_id: cancelled.id,
          status: cancelled.status,
        };
      }

      if (queueCancel === 'aborted_active') {
        await new Promise((r) => setTimeout(r, 400));
        const updated = ctx.taskStore.getTaskOrThrow(input.task_id);
        return {
          cancelled: updated.status === 'CANCELLED',
          task_id: updated.id,
          status: updated.status,
        };
      }

      if (task.status === 'COMPLETED' || task.status === 'CANCELLED') {
        throw new AntiStudioBridgeError(
          'INVALID_STATE_TRANSITION',
          `Cannot cancel task ${input.task_id} because it is already ${task.status}.`,
        );
      }

      const cancelled = ctx.taskManager.cancelTask(
        input.task_id,
        'Cancelled via anti_studio_tasks(action="cancel")',
      );
      return {
        cancelled: true,
        task_id: cancelled.id,
        status: cancelled.status,
      };
    }

    case 'prune': {
      const parsed = PruneTasksInputSchema.safeParse({
        ...(input.delete_task_id !== undefined ? { delete_task_id: input.delete_task_id } : {}),
        ...(input.older_than_days !== undefined ? { older_than_days: input.older_than_days } : {}),
        ...(input.keep_recent !== undefined ? { keep_recent: input.keep_recent } : {}),
        ...(input.dry_run !== undefined ? { dry_run: input.dry_run } : {}),
      });
      if (!parsed.success) {
        throw new AntiStudioBridgeError('INVALID_INPUT', parsed.error.issues.map((i) => i.message).join('; '));
      }
      if (parsed.data.delete_task_id) {
        return deleteTaskAndArtifacts(ctx.taskStore, ctx.paths, parsed.data.delete_task_id);
      }
      return pruneOldTasks(ctx.taskStore, ctx.paths, {
        olderThanDays: parsed.data.older_than_days,
        keepRecent: parsed.data.keep_recent,
        dryRun: parsed.data.dry_run,
      });
    }

    case 'analytics': {
      const report = buildAnalyticsReport(ctx.taskStore, input.window_days);
      const disk = getArtifactDirectoryDiskSummary(ctx.paths);
      return { ...report, disk };
    }

    case 'route': {
      const parsed = RouteTaskInputSchema.safeParse({
        task_description: input.task_description,
        ...(input.task_type !== undefined ? { task_type: input.task_type } : {}),
        ...(input.apply_settings !== undefined ? { apply_settings: input.apply_settings } : {}),
      });
      if (!parsed.success) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
        );
      }
      const decision = routeTaskDeterministically({
        taskType: parsed.data.task_type,
        taskDescription: parsed.data.task_description,
      });
      if (parsed.data.apply_settings) {
        const current = ctx.settingsStore.getSettings();
        ctx.settingsStore.updateSettings({
          ...(current.selectedModel === null ? { selectedModel: decision.recommendedModel } : {}),
          ...(current.thinkingLevel === null
            ? {
                presetName: decision.recommendedPreset,
                thinkingLevel: decision.recommendedThinkingLevel,
              }
            : {}),
          systemProfileId: decision.recommendedProfileId,
        });
      }
      return {
        ...decision,
        applied: parsed.data.apply_settings,
      };
    }

    case 'plan': {
      const parsed = PlanTaskInputSchema.safeParse({
        task_description: input.task_description,
        repository_root: input.repository_root,
        ...(input.task_type !== undefined ? { task_type: input.task_type } : {}),
        ...(input.context_budget !== undefined ? { context_budget: input.context_budget } : {}),
        ...(input.included_files !== undefined ? { included_files: input.included_files } : {}),
        ...(input.excluded_files !== undefined ? { excluded_files: input.excluded_files } : {}),
      });
      if (!parsed.success) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '),
        );
      }
      const defaults = ctx.settingsStore.getDefaults();
      return planTaskDeterministically({
        repositoryRoot: parsed.data.repository_root,
        taskDescription: parsed.data.task_description,
        taskType: parsed.data.task_type,
        budgetTokens: parsed.data.context_budget ?? defaults.defaultContextBudgetTokens,
        configDir: ctx.paths.configDir,
        includedFiles: parsed.data.included_files,
        excludedFiles: parsed.data.excluded_files,
      });
    }
  }
}

export async function executeDelegateTask(
  ctx: AiStudioRuntimeContext,
  input: DelegateTaskInput,
  toolCtx?: ToolProgressContext,
): Promise<Record<string, unknown>> {
  const { progressToken, sendProgress } = createProgressSender(toolCtx);
  sendProgress(5, 100, 'Routing task and preparing deterministic context...');

  const { prepared, routingDecision } = prepareTaskWithRouting(ctx, input);
  const taskId = prepared.task.id;
  sendProgress(
    15,
    100,
    `Prepared ${taskId} (${prepared.manifest.files.length} files, ~${prepared.manifest.estimatedTokens} est. tokens)`,
  );

  const task = ctx.taskManager.beginSubmission(taskId, false);
  const orchestrator = new TaskOrchestrator(
    ctx.taskStore,
    ctx.artifactStore,
    ctx.settingsStore,
    ctx.taskManager,
    ctx.paths.configDir,
  );

  const scaledProgress = (progress: number, total: number, message: string): void => {
    const ratio = total > 0 ? Math.max(0, Math.min(1, progress / total)) : 0;
    const mapped = Math.round(20 + ratio * 75);
    sendProgress(mapped, 100, message);
  };

  const queued = ctx.taskQueue.enqueue(
    task.id,
    async (signal) => {
      await orchestrator.executeTask({
        taskId: task.id,
        browserClient: ctx.browserClient,
        ...(input.continue_session !== undefined ? { continueSession: input.continue_session } : {}),
        ...(input.chat_url ? { chatUrl: input.chat_url } : {}),
        ...(input.timeout_ms !== undefined ? { timeoutMs: input.timeout_ms } : {}),
        ...(input.max_pull_rounds !== undefined ? { maxPullRounds: input.max_pull_rounds } : {}),
        signal,
        onProgress: scaledProgress,
      });
    },
    input.priority,
  );

  if (!input.wait_for_completion) {
    queued.promise.catch(() => undefined);
    return {
      task_id: task.id,
      status: 'SUBMITTING',
      queuePosition: queued.position,
      ...(routingDecision ? { autoRouting: routingDecision } : {}),
      estimatedTokens: prepared.manifest.estimatedTokens,
      selectedFilesCount: prepared.manifest.files.length,
      message:
        'Task prepared and queued. Call anti_studio_await_task to wait efficiently (or anti_studio_tasks(action="status") + anti_studio_get_result).',
    };
  }

  sendProgress(20, 100, `Queued task ${task.id} (position ${queued.position})`);
  let heartbeatProgress = 35;
  const heartbeatTimer =
    progressToken !== undefined
      ? setInterval(() => {
          heartbeatProgress = Math.min(95, heartbeatProgress + 5);
          const latest = ctx.taskStore.getTask(task.id);
          sendProgress(heartbeatProgress, 100, `Task ${task.id}: ${latest?.status ?? 'RUNNING'}`);
        }, 10_000)
      : null;
  heartbeatTimer?.unref?.();

  const reqSignal = toolCtx?.mcpReq?.signal;
  const onClientAbort = () => {
    ctx.taskQueue.cancel(task.id);
  };
  reqSignal?.addEventListener('abort', onClientAbort, { once: true });

  const waitBudgetMs = Math.min(input.timeout_ms ?? 120_000, 120_000);
  let timedOut = false;
  let softTimer: ReturnType<typeof setTimeout> | null = null;

  try {
    await Promise.race([
      queued.promise,
      new Promise<void>((resolve) => {
        softTimer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, waitBudgetMs);
        softTimer.unref?.();
      }),
    ]);
  } finally {
    if (softTimer !== null) {
      clearTimeout(softTimer);
    }
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
    }
    reqSignal?.removeEventListener('abort', onClientAbort);
  }

  if (timedOut) {
    queued.promise.catch(() => undefined);
    const latest = ctx.taskStore.getTask(task.id);
    return {
      completed: false,
      task_id: task.id,
      status: latest?.status ?? 'GENERATING',
      ...(routingDecision ? { autoRouting: routingDecision } : {}),
      estimatedTokens: prepared.manifest.estimatedTokens,
      selectedFilesCount: prepared.manifest.files.length,
      message:
        'Task is still running in AI Studio; call anti_studio_await_task to continue waiting without hitting the MCP client timeout.',
    };
  }

  const completed = ctx.taskStore.getTaskOrThrow(task.id);
  sendProgress(100, 100, `Completed task ${completed.id}`);

  return buildCompactTaskCompletionPayload(ctx, completed, {
    routingDecision,
    estimatedTokens: prepared.manifest.estimatedTokens,
    budgetTokens: prepared.manifest.budgetTokens,
    selectedFilesCount: prepared.manifest.files.length,
    allowDirty: input.allow_dirty,
    includeDiff: input.include_diff,
  });
}

export function buildCompactTaskCompletionPayload(
  ctx: Pick<AiStudioRuntimeContext, 'taskStore' | 'artifactStore'>,
  completed: ReturnType<AiStudioRuntimeContext['taskStore']['getTaskOrThrow']>,
  options?: {
    routingDecision?: unknown;
    estimatedTokens?: number;
    budgetTokens?: number;
    selectedFilesCount?: number;
    allowDirty?: boolean;
    includeDiff?: boolean;
  },
): Record<string, unknown> {
  const compact = ctx.artifactStore.readResult(completed, 'compact');
  const telemetry =
    typeof ctx.taskStore.getTaskTelemetry === 'function'
      ? ctx.taskStore.getTaskTelemetry(completed.id)
      : null;

  let patchPreview: Record<string, unknown> | undefined;
  if (completed.repositoryRoot) {
    try {
      const patchText = ctx.artifactStore.readPatch(completed, completed.repositoryRoot);
      const preview = previewPatch(patchText, completed.repositoryRoot, {
        allowDirtyFiles: options?.allowDirty ?? true,
      });
      patchPreview = {
        patchPath: completed.patchPath,
        valid: preview.valid,
        canApplySafely: preview.canApplySafely,
        files: preview.files,
        totalInsertions: preview.totalInsertions,
        totalDeletions: preview.totalDeletions,
        dirtyFiles: preview.dirtyFiles,
        issues: preview.issues,
        ...(options?.includeDiff ? { patchText: preview.patchText } : {}),
      };
    } catch {
      // No patch present in response (e.g. review/Q&A tasks)
    }
  }

  const effectiveEstimatedTokens =
    options?.estimatedTokens ??
    (telemetry && telemetry.estimatedPromptTokens > 0
      ? telemetry.estimatedPromptTokens
      : undefined);
  const effectiveSelectedFilesCount =
    options?.selectedFilesCount ??
    (telemetry && telemetry.filesBundled > 0 ? telemetry.filesBundled : undefined);
  const actualTokens =
    telemetry && telemetry.actualTokens > 0 ? telemetry.actualTokens : undefined;
  const tokenDelta =
    telemetry && (telemetry.tokenDelta > 0 || telemetry.actualTokens > 0)
      ? telemetry.tokenDelta > 0
        ? telemetry.tokenDelta
        : telemetry.actualTokens
      : undefined;

  return {
    completed: true,
    task_id: completed.id,
    status: completed.status,
    ...(completed.previousTaskId ? { previousTaskId: completed.previousTaskId } : {}),
    ...(completed.chatUrl ? { chatUrl: completed.chatUrl } : {}),
    ...(options?.routingDecision ? { autoRouting: options.routingDecision } : {}),
    ...(effectiveEstimatedTokens !== undefined ? { estimatedTokens: effectiveEstimatedTokens } : {}),
    ...(options?.budgetTokens !== undefined ? { budgetTokens: options.budgetTokens } : {}),
    ...(effectiveSelectedFilesCount !== undefined
      ? { selectedFilesCount: effectiveSelectedFilesCount }
      : {}),
    ...(actualTokens !== undefined ? { aiStudioTokens: actualTokens } : {}),
    ...(tokenDelta !== undefined ? { aiStudioTokenDelta: tokenDelta } : {}),
    compactResult: compact.text,
    ...(patchPreview
      ? {
          patchPreview,
          nextStep:
            `Present patchPreview to the user and only call anti_studio_patch(action="apply", task_id="${completed.id}", approved=true) after explicit user approval.`,
        }
      : {}),
  };
}

export function registerTaskTools(server: McpServer, ctx: AiStudioRuntimeContext): void {
  server.registerTool(
    'anti_studio_prepare_task',
    {
      title: 'Prepare Anti-Studio Task',
      description:
        'Prepare a task prompt and manifest locally in SQLite and data/tasks/, returning a compact manifest and task_id.',
      inputSchema: PrepareTaskInputSchema,
    },
    async (input) => {
      try {
        const { prepared, routingDecision } = prepareTaskWithRouting(ctx, input);
        return jsonTextResult({
          task_id: prepared.task.id,
          status: prepared.task.status,
          ...(prepared.task.previousTaskId ? { previousTaskId: prepared.task.previousTaskId } : {}),
          ...(prepared.task.chatUrl ? { chatUrl: prepared.task.chatUrl } : {}),
          estimatedTokens: prepared.manifest.estimatedTokens,
          budgetTokens: prepared.manifest.budgetTokens,
          tokenCountNote: prepared.manifest.tokenCountNote,
          ...(routingDecision ? { autoRouting: routingDecision } : {}),
          selectedFiles: prepared.manifest.files.map((f) => ({
            path: f.relativePath,
            lines: f.lineCount,
            estTokens: f.estimatedTokens,
            reason: f.reason,
          })),
          ...(prepared.task.attachments.length > 0
            ? { attachments: prepared.task.attachments.map((p) => path.basename(p)) }
            : {}),
          ...(prepared.task.contextBundlePath
            ? {
                contextBundledAsFile: true,
                contextBundleFile: path.basename(prepared.task.contextBundlePath),
              }
            : {}),
          ...(prepared.task.referenceUrls && prepared.task.referenceUrls.length > 0
            ? {
                referenceUrls: prepared.task.referenceUrls,
                urlContextAutoEnabled: true,
              }
            : {}),
          ...(prepared.task.mediaResolution ? { mediaResolution: prepared.task.mediaResolution } : {}),
          warnings: prepared.manifest.warnings,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_inspect_context',
    {
      title: 'Inspect Prepared Task Context',
      description:
        'Inspect the exact file manifest, token estimates, and summary prepared for a task before submitting to AI Studio.',
      inputSchema: z.object({
        task_id: z.string().min(1).max(128),
        include_prompt_preview: z.boolean().optional(),
      }),
    },
    async ({ task_id, include_prompt_preview }) => {
      try {
        const task = ctx.taskStore.getTaskOrThrow(task_id);
        const manifest =
          task.contextManifestPath && fs.existsSync(task.contextManifestPath)
            ? (JSON.parse(fs.readFileSync(task.contextManifestPath, 'utf8')) as unknown)
            : null;
        const summary =
          task.contextSummaryPath && fs.existsSync(task.contextSummaryPath)
            ? fs.readFileSync(task.contextSummaryPath, 'utf8')
            : null;
        const promptPreview =
          include_prompt_preview && fs.existsSync(task.promptPath)
            ? fs.readFileSync(task.promptPath, 'utf8').slice(0, 4000)
            : undefined;
        return jsonTextResult({
          task_id: task.id,
          status: task.status,
          promptPath: task.promptPath,
          manifest,
          summary,
          ...(promptPreview !== undefined ? { promptPreview } : {}),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_submit_task',
    {
      title: 'Submit Anti-Studio Task',
      description:
        'Queue and submit a previously prepared task to Google AI Studio. Supports priority ordering, follow-up thread continuation, and async polling.',
      inputSchema: SubmitTaskInputSchema,
    },
    async (input, toolCtx) => {
      try {
        const overrides = resolveExplicitTaskOverrides(input);
        const task = ctx.taskManager.beginSubmission(input.task_id, input.force_resubmit, overrides);
        const orchestrator = new TaskOrchestrator(
          ctx.taskStore,
          ctx.artifactStore,
          ctx.settingsStore,
          ctx.taskManager,
          ctx.paths.configDir,
        );

        const { progressToken, sendProgress } = createProgressSender(toolCtx);

        const queued = ctx.taskQueue.enqueue(
          task.id,
          async (signal) => {
            await orchestrator.executeTask({
              taskId: task.id,
              browserClient: ctx.browserClient,
              ...(input.continue_session !== undefined ? { continueSession: input.continue_session } : {}),
              ...(input.chat_url ? { chatUrl: input.chat_url } : {}),
              ...(input.timeout_ms !== undefined ? { timeoutMs: input.timeout_ms } : {}),
              ...(input.max_pull_rounds !== undefined ? { maxPullRounds: input.max_pull_rounds } : {}),
              signal,
              onProgress: sendProgress,
            });
          },
          input.priority,
        );

        if (!input.wait_for_completion) {
          queued.promise.catch(() => undefined);
          return jsonTextResult({
            task_id: task.id,
            status: 'SUBMITTING',
            queuePosition: queued.position,
            message:
              'Task queued for execution. Call anti_studio_await_task to wait efficiently (or poll anti_studio_tasks(action="status") + anti_studio_get_result).',
          });
        }

        sendProgress(5, 100, `Queued task ${task.id} (position ${queued.position})`);
        let heartbeatProgress = 30;
        const heartbeatTimer =
          progressToken !== undefined
            ? setInterval(() => {
                heartbeatProgress = Math.min(95, heartbeatProgress + 5);
                const latest = ctx.taskStore.getTask(task.id);
                sendProgress(
                  heartbeatProgress,
                  100,
                  `Task ${task.id}: ${latest?.status ?? 'RUNNING'}`,
                );
              }, 10_000)
            : null;
        heartbeatTimer?.unref?.();

        const reqSignal = toolCtx?.mcpReq?.signal;
        const onClientAbort = () => {
          ctx.taskQueue.cancel(task.id);
        };
        reqSignal?.addEventListener('abort', onClientAbort, { once: true });

        try {
          await queued.promise;
        } finally {
          if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer);
          }
          reqSignal?.removeEventListener('abort', onClientAbort);
        }

        sendProgress(100, 100, `Completed task ${task.id}`);
        const completed = ctx.taskStore.getTaskOrThrow(task.id);
        const compact = ctx.artifactStore.readResult(completed, 'compact');

        return {
          content: [{ type: 'text' as const, text: compact.text }],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_await_task',
    {
      title: 'Await Anti-Studio Task Completion',
      description:
        'Wait up to timeout_ms (default 45s) for a running task to finish, returning immediately on completion with the compact result.',
      inputSchema: AwaitTaskInputSchema,
    },
    async (input, toolCtx) => {
      try {
        const result = await executeAwaitTask(ctx, input, toolCtx);
        return jsonTextResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_get_result',
    {
      title: 'Get Anti-Studio Task Result',
      description: 'Retrieve a completed task response in compact (default) or full mode.',
      inputSchema: GetResultInputSchema,
    },
    async ({ task_id, mode }) => {
      try {
        const task = ctx.taskStore.getTaskOrThrow(task_id);
        const result = ctx.artifactStore.readResult(task, mode);
        return {
          content: [{ type: 'text' as const, text: result.text }],
        };
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_tasks',
    {
      title: 'Anti-Studio Task Lifecycle, Telemetry, Routing & Planning',
      description:
        'Action-dispatched task management, telemetry, routing, and planning tool (action: status | list | cancel | prune | analytics | route | plan).',
      inputSchema: TasksToolInputSchema,
    },
    async (input) => {
      try {
        const result = await executeTasksTool(ctx, input);
        return jsonTextResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_delegate',
    {
      title: 'One-Shot Anti-Studio Task Delegation',
      description:
        'Compound one-shot delegation tool that routes, prepares deterministic context, submits to AI Studio, awaits completion (emitting MCP notifications/progress when progressToken is provided), returns the compact result, and automatically attaches a non-destructive patch preview when a diff is detected.',
      inputSchema: DelegateTaskInputSchema,
    },
    async (input, toolCtx) => {
      try {
        const result = await executeDelegateTask(ctx, input, toolCtx);
        return jsonTextResult(result);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

export async function executeAwaitTask(
  ctx: Pick<AiStudioRuntimeContext, 'taskStore' | 'artifactStore'>,
  input: z.infer<typeof AwaitTaskInputSchema>,
  toolCtx?: ToolProgressContext,
): Promise<Record<string, unknown>> {
  const { task_id, timeout_ms, poll_interval_ms } = input;
  const startedAt = Date.now();
  const deadline = startedAt + timeout_ms;
  const progressToken = toolCtx?.mcpReq?._meta?.progressToken;
  const reqSignal = toolCtx?.mcpReq?.signal;
  let lastStatus = '';

  while (true) {
    const task = ctx.taskStore.getTaskOrThrow(task_id);

    if (task.status === 'COMPLETED') {
      return buildCompactTaskCompletionPayload(ctx, task);
    }

    if (task.status === 'FAILED' || task.status === 'CANCELLED') {
      return {
        completed: true,
        task_id: task.id,
        status: task.status,
        error: task.error ?? null,
      };
    }

    if (progressToken !== undefined && task.status !== lastStatus) {
      lastStatus = task.status;
      void toolCtx?.mcpReq
        ?.notify?.({
          method: 'notifications/progress',
          params: {
            progressToken,
            progress:
              task.status === 'GENERATING'
                ? 65
                : task.status === 'FETCHING_CONTEXT'
                  ? 50
                  : task.status === 'THINKING'
                    ? 35
                    : 15,
            total: 100,
            message: `Task ${task.id}: ${task.status}`,
          },
        })
        .catch(() => undefined);
    }

    if (Date.now() >= deadline || reqSignal?.aborted) {
      return {
        completed: false,
        task_id: task.id,
        status: task.status,
        elapsedMs: Date.now() - startedAt,
        message:
          'Task is still running; call anti_studio_await_task again to continue waiting.',
      };
    }

    await new Promise<void>((resolve) => {
      const waitMs = Math.min(poll_interval_ms, Math.max(50, deadline - Date.now()));
      const timer = setTimeout(() => {
        reqSignal?.removeEventListener('abort', onAbort);
        resolve();
      }, waitMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      reqSignal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
