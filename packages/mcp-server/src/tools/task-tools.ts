import fs from 'node:fs';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  AwaitTaskInputSchema,
  GetResultInputSchema,
  ListTasksInputSchema,
  AntiStudioBridgeError,
  PlanTaskInputSchema,
  PrepareTaskInputSchema,
  RouteTaskInputSchema,
  SubmitTaskInputSchema,
  TaskIdInputSchema,
  toAntiStudioBridgeError,
} from '@anti-studio-bridge/shared';
import {
  planTaskDeterministically,
  routeTaskDeterministically,
} from '@anti-studio-bridge/task-engine';
import { type AiStudioRuntimeContext, errorResult, jsonTextResult } from './tool-helpers.js';

export function registerTaskTools(server: McpServer, ctx: AiStudioRuntimeContext): void {
  server.registerTool(
    'anti_studio_route_task',
    {
      title: 'Route Anti-Studio Task Deterministically',
      description:
        'Determine optimal preset, system instruction profile, thinking level, and context budget for a task using local rule-based routing (zero LLM quota).',
      inputSchema: RouteTaskInputSchema,
    },
    async (input) => {
      try {
        const decision = routeTaskDeterministically({
          taskType: input.task_type,
          taskDescription: input.task_description,
        });
        if (input.apply_settings) {
          const current = ctx.settingsStore.getSettings();
          ctx.settingsStore.updateSettings({
            ...(current.selectedModel === null ? { selectedModel: decision.recommendedModel } : {}),
            presetName: decision.recommendedPreset,
            systemProfileId: decision.recommendedProfileId,
            thinkingLevel: decision.recommendedThinkingLevel,
          });
        }
        return jsonTextResult({
          ...decision,
          applied: input.apply_settings,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_plan_task',
    {
      title: 'Plan Multi-Step Delegation',
      description:
        'Analyze repository context size for a task and split oversized workloads into budget-bounded sequential sub-tasks deterministically.',
      inputSchema: PlanTaskInputSchema,
    },
    async (input) => {
      try {
        const defaults = ctx.settingsStore.getDefaults();
        const plan = planTaskDeterministically({
          repositoryRoot: input.repository_root,
          taskDescription: input.task_description,
          taskType: input.task_type,
          budgetTokens: input.context_budget ?? defaults.defaultContextBudgetTokens,
          configDir: ctx.paths.configDir,
          includedFiles: input.included_files,
          excludedFiles: input.excluded_files,
        });
        return jsonTextResult(plan);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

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
        let routingDecision = null;
        let effectiveBudget = input.context_budget;

        if (input.auto_route) {
          routingDecision = routeTaskDeterministically({
            taskType: input.task_type,
            taskDescription: input.task_description,
          });
          const current = ctx.settingsStore.getSettings();
          ctx.settingsStore.updateSettings({
            ...(current.selectedModel === null
              ? { selectedModel: routingDecision.recommendedModel }
              : {}),
            presetName: routingDecision.recommendedPreset,
            systemProfileId: routingDecision.recommendedProfileId,
            thinkingLevel: routingDecision.recommendedThinkingLevel,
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
          ...(effectiveBudget ? { contextBudget: effectiveBudget } : {}),
          ...(input.previous_task_id ? { previousTaskId: input.previous_task_id } : {}),
          contextMode: input.context_mode,
          sliceLargeFiles: input.slice_large_files,
          strictIncludedOnly: input.strict_included_only,
          ...(input.title ? { title: input.title } : {}),
        });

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
        const task = ctx.taskManager.beginSubmission(input.task_id, input.force_resubmit);
        const settings = ctx.settingsStore.getSettings();
        const defaults = ctx.settingsStore.getDefaults();
        const promptText = ctx.artifactStore.readPrompt(task);
        const systemInstructions = ctx.settingsStore.resolveEffectiveSystemInstructions(settings);
        const requestedModel = task.selectedModel ?? settings.selectedModel ?? defaults.selectedModel;
        const thinkingLevel = task.thinkingLevel ?? settings.thinkingLevel;
        const timeoutMs = input.timeout_ms ?? defaults.generationTimeoutMs;
        const targetChatUrl =
          input.chat_url ??
          task.chatUrl ??
          (task.previousTaskId ? (ctx.taskStore.getTask(task.previousTaskId)?.chatUrl ?? null) : null);
        const shouldContinue =
          input.continue_session !== undefined
            ? input.continue_session
            : Boolean(targetChatUrl || task.previousTaskId);
        const threadKey = resolveRootThreadKey(ctx.taskStore, task);

        const progressToken = toolCtx?.mcpReq?._meta?.progressToken;
        const sendProgress = (progress: number, total: number, message: string): void => {
          if (progressToken === undefined) {
            return;
          }
          void toolCtx.mcpReq
            .notify({
              method: 'notifications/progress',
              params: {
                progressToken,
                progress,
                total,
                message,
              },
            })
            .catch(() => undefined);
        };

        const queued = ctx.taskQueue.enqueue(
          task.id,
          async (signal) => {
            try {
              const result = await ctx.browserClient.executePrompt(
                {
                  taskId: task.id,
                  promptText,
                  ...(task.attachments.length > 0 ? { attachments: task.attachments } : {}),
                  requestedModel,
                  thinkingLevel,
                  systemInstructions,
                  tools: settings.tools,
                  advanced: settings.advanced,
                  timeoutMs,
                  newChat: !shouldContinue,
                  ...(shouldContinue && targetChatUrl ? { targetChatUrl } : {}),
                  threadKey,
                  signal,
                },
                (activeModel) => {
                  if (thinkingLevel) {
                    ctx.taskManager.markThinking(task.id, activeModel);
                    sendProgress(
                      20,
                      100,
                      `Thinking in Google AI Studio (${activeModel ?? requestedModel ?? 'default'})`,
                    );
                  } else {
                    ctx.taskManager.markGenerating(task.id, activeModel);
                    sendProgress(
                      40,
                      100,
                      `Generating in Google AI Studio (${activeModel ?? requestedModel ?? 'default'})`,
                    );
                  }
                },
                (phase, activeModel) => {
                  if (phase === 'THINKING') {
                    ctx.taskManager.markThinking(task.id, activeModel);
                    sendProgress(
                      30,
                      100,
                      `Thinking in Google AI Studio (${activeModel ?? requestedModel ?? 'default'})`,
                    );
                  } else {
                    ctx.taskManager.markGenerating(task.id, activeModel);
                    sendProgress(
                      55,
                      100,
                      `Generating response in Google AI Studio (${activeModel ?? requestedModel ?? 'default'})`,
                    );
                  }
                },
              );
              ctx.taskManager.completeTask(task.id, result);
            } catch (err) {
              const bridgeErr = toAntiStudioBridgeError(err);
              if (bridgeErr.code === 'TASK_CANCELLED') {
                ctx.taskManager.cancelTask(task.id, bridgeErr.message);
              } else {
                ctx.taskManager.failTask(task.id, {
                  code: bridgeErr.code,
                  message: bridgeErr.message,
                  ...(bridgeErr.details ? { details: bridgeErr.details } : {}),
                });
              }
              throw bridgeErr;
            }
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
              'Task queued for execution. Call anti_studio_await_task to wait efficiently (or poll anti_studio_get_task_status + anti_studio_get_result).',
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
    async ({ task_id, timeout_ms, poll_interval_ms }, toolCtx) => {
      try {
        const startedAt = Date.now();
        const deadline = startedAt + timeout_ms;
        const progressToken = toolCtx?.mcpReq?._meta?.progressToken;
        const reqSignal = toolCtx?.mcpReq?.signal;
        let lastStatus = '';

        while (true) {
          const task = ctx.taskStore.getTaskOrThrow(task_id);

          if (task.status === 'COMPLETED') {
            const compact = ctx.artifactStore.readResult(task, 'compact');
            return {
              content: [{ type: 'text' as const, text: compact.text }],
            };
          }

          if (task.status === 'FAILED' || task.status === 'CANCELLED') {
            return jsonTextResult({
              completed: true,
              task_id: task.id,
              status: task.status,
              error: task.error ?? null,
            });
          }

          if (progressToken !== undefined && task.status !== lastStatus) {
            lastStatus = task.status;
            void toolCtx.mcpReq
              .notify({
                method: 'notifications/progress',
                params: {
                  progressToken,
                  progress:
                    task.status === 'GENERATING'
                      ? 65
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
            return jsonTextResult({
              completed: false,
              task_id: task.id,
              status: task.status,
              elapsedMs: Date.now() - startedAt,
              message:
                'Task is still running; call anti_studio_await_task again to continue waiting.',
            });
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
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_cancel_task',
    {
      title: 'Cancel Anti-Studio Task',
      description:
        'Cancel a queued, submitting, or generating Anti-Studio Bridge task (stopping live AI Studio generation if active).',
      inputSchema: TaskIdInputSchema,
    },
    async ({ task_id }) => {
      try {
        const task = ctx.taskStore.getTaskOrThrow(task_id);
        const queueCancel = ctx.taskQueue.cancel(task_id);

        if (queueCancel === 'cancelled_queued') {
          const cancelled = ctx.taskManager.cancelTask(task_id, 'Cancelled while queued');
          return jsonTextResult({
            cancelled: true,
            task_id: cancelled.id,
            status: cancelled.status,
          });
        }

        if (queueCancel === 'aborted_active') {
          // Wait briefly for active promise catch handler to persist CANCELLED state
          await new Promise((r) => setTimeout(r, 400));
          const updated = ctx.taskStore.getTaskOrThrow(task_id);
          return jsonTextResult({
            cancelled: updated.status === 'CANCELLED',
            task_id: updated.id,
            status: updated.status,
          });
        }

        if (task.status === 'COMPLETED' || task.status === 'CANCELLED') {
          throw new AntiStudioBridgeError(
            'INVALID_STATE_TRANSITION',
            `Cannot cancel task ${task_id} because it is already ${task.status}.`,
          );
        }

        const cancelled = ctx.taskManager.cancelTask(task_id, 'Cancelled via anti_studio_cancel_task');
        return jsonTextResult({
          cancelled: true,
          task_id: cancelled.id,
          status: cancelled.status,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_get_task_status',
    {
      title: 'Get Anti-Studio Task Status',
      description: 'Retrieve the current execution status and metadata of an Anti-Studio Bridge task.',
      inputSchema: TaskIdInputSchema,
    },
    async ({ task_id }) => {
      try {
        const task = ctx.taskStore.getTaskOrThrow(task_id);
        return jsonTextResult(task);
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
    'anti_studio_list_tasks',
    {
      title: 'List Anti-Studio Tasks',
      description: 'List recent Anti-Studio Bridge tasks stored in local SQLite persistence.',
      inputSchema: ListTasksInputSchema,
    },
    async ({ status, limit }) => {
      try {
        const tasks = ctx.taskStore.listTasks({
          ...(status ? { status } : {}),
          limit,
        });
        return jsonTextResult({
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
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}

function resolveRootThreadKey(
  taskStore: AiStudioRuntimeContext['taskStore'],
  task: { id: string; previousTaskId: string | null },
): string {
  const seen = new Set<string>([task.id]);
  let currentId = task.id;
  let prevId = task.previousTaskId;
  while (prevId && !seen.has(prevId)) {
    seen.add(prevId);
    const parent = taskStore.getTask(prevId);
    if (!parent) {
      return prevId;
    }
    currentId = parent.id;
    prevId = parent.previousTaskId;
  }
  return currentId;
}
