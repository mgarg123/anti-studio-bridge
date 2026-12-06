import type { McpServer } from '@modelcontextprotocol/server';
import { AnalyticsInputSchema, PruneTasksInputSchema } from '@aistudio-bridge/shared';
import {
  buildAnalyticsReport,
  deleteTaskAndArtifacts,
  getArtifactDirectoryDiskSummary,
  pruneOldTasks,
} from '@aistudio-bridge/task-engine';
import { type AiStudioRuntimeContext, errorResult, jsonTextResult } from './tool-helpers.js';

export function registerAnalyticsTools(server: McpServer, ctx: AiStudioRuntimeContext): void {
  server.registerTool(
    'aistudio_analytics',
    {
      title: 'AIStudio Bridge Usage & Quota Analytics',
      description:
        'Retrieve local SQLite telemetry: task counts, model usage, error rates, and estimated Antigravity quota savings.',
      inputSchema: AnalyticsInputSchema,
    },
    async ({ window_days }) => {
      try {
        const report = buildAnalyticsReport(ctx.taskStore, window_days);
        const disk = getArtifactDirectoryDiskSummary(ctx.paths);
        return jsonTextResult({ ...report, disk });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'aistudio_prune_tasks',
    {
      title: 'Delete or Prune AIStudio Tasks',
      description:
        'Delete a single task by ID or prune old completed/failed tasks and their artifacts (dry_run=true by default).',
      inputSchema: PruneTasksInputSchema,
    },
    async (input) => {
      try {
        if (input.delete_task_id) {
          const deleted = deleteTaskAndArtifacts(
            ctx.taskStore,
            ctx.paths,
            input.delete_task_id,
          );
          return jsonTextResult(deleted);
        }

        const pruned = pruneOldTasks(ctx.taskStore, ctx.paths, {
          olderThanDays: input.older_than_days,
          keepRecent: input.keep_recent,
          dryRun: input.dry_run,
        });
        return jsonTextResult(pruned);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
