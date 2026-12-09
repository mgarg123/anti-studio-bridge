import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import { buildAnalyticsReport, getArtifactDirectoryDiskSummary } from '@anti-studio-bridge/task-engine';
import type { AiStudioRuntimeContext } from '../tools/tool-helpers.js';

export function registerAiStudioResources(server: McpServer, ctx: AiStudioRuntimeContext): void {
  server.registerResource(
    'analytics-summary',
    'anti-studio://analytics/summary',
    {
      title: 'Anti-Studio Bridge Analytics Summary',
      description: 'Local task usage telemetry, error breakdown, and estimated quota savings.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const report = buildAnalyticsReport(ctx.taskStore);
      const disk = getArtifactDirectoryDiskSummary(ctx.paths);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify({ ...report, disk }, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    'active-config',
    'anti-studio://config/active',
    {
      title: 'Anti-Studio Bridge Active Configuration',
      description:
        'Active RunSettings, available system instruction profile IDs, configuration presets, and cached model discovery metadata.',
      mimeType: 'application/json',
    },
    async (uri) => {
      const settings = ctx.settingsStore.getSettings();
      const profiles = ctx.settingsStore.listSystemProfiles().map((p) => ({
        id: p.id,
        name: p.name,
        builtIn: p.builtIn,
      }));
      const presets = ctx.settingsStore.listPresets().map((p) => ({
        name: p.name,
        thinkingLevel: p.thinkingLevel,
        builtIn: p.builtIn,
      }));
      const cachedModels = ctx.settingsStore.getCachedDiscoveredModels();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(
              {
                currentSettings: settings,
                systemInstructionProfiles: profiles,
                presets,
                cachedModelCount: cachedModels.discoveredModels.length,
                lastDiscoveredModelsAt: cachedModels.lastDiscoveredAt,
                lastDiscoveredSettingsAt:
                  ctx.settingsStore.getLastDiscoveredSettings()?.discoveredAt ?? null,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerResource(
    'task-response',
    new ResourceTemplate('anti-studio://tasks/{taskId}/response', { list: undefined }),
    {
      title: 'Anti-Studio Task Full Response',
      description: 'Full markdown response produced by the selected AI Studio model.',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const taskId = String(variables['taskId'] ?? '');
      const task = ctx.taskStore.getTaskOrThrow(taskId);
      const res = ctx.artifactStore.readResult(task, 'full');
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: res.text,
          },
        ],
      };
    },
  );

  server.registerResource(
    'task-patch',
    new ResourceTemplate('anti-studio://tasks/{taskId}/patch', { list: undefined }),
    {
      title: 'Anti-Studio Task Patch',
      description: 'Unified diff patch extracted from the AI Studio response.',
      mimeType: 'text/x-diff',
    },
    async (uri, variables) => {
      const taskId = String(variables['taskId'] ?? '');
      const task = ctx.taskStore.getTaskOrThrow(taskId);
      const patch = ctx.artifactStore.readPatch(task);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/x-diff',
            text: patch,
          },
        ],
      };
    },
  );

  server.registerResource(
    'task-manifest',
    new ResourceTemplate('anti-studio://tasks/{taskId}/manifest', { list: undefined }),
    {
      title: 'Anti-Studio Task Context Manifest',
      description: 'JSON manifest of files, line counts, and estimated tokens prepared for the task.',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const taskId = String(variables['taskId'] ?? '');
      const task = ctx.taskStore.getTaskOrThrow(taskId);
      const text = ctx.artifactStore.readContextManifest(task);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text,
          },
        ],
      };
    },
  );
}
