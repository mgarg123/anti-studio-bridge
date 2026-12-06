import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { DiscoverSettingsInputSchema } from '@anti-studio-bridge/shared';
import { type AiStudioRuntimeContext, errorResult, jsonTextResult } from './tool-helpers.js';

export function registerBrowserTools(server: McpServer, ctx: AiStudioRuntimeContext): void {
  server.registerTool(
    'anti_studio_status',
    {
      title: 'Anti-Studio Bridge Status',
      description:
        'Check Anti-Studio Bridge MCP health, Chrome browser availability, AI Studio authentication state, and selected model.',
      inputSchema: z.object({
        launch_browser: z
          .boolean()
          .optional()
          .describe('If true, launch the persistent Chrome browser to check live AI Studio auth state.'),
        close_browser: z
          .boolean()
          .optional()
          .describe('If true, close the active persistent Chrome browser context to release the profile lock.'),
        verify_selectors: z
          .boolean()
          .optional()
          .describe('If true, run non-destructive UI landmark checks on the live AI Studio page.'),
      }),
    },
    async ({ launch_browser, close_browser, verify_selectors }) => {
      try {
        if (close_browser && !launch_browser && !verify_selectors) {
          await ctx.browserClient.close();
        }
        if (launch_browser) {
          await ctx.browserClient.launchForAuth();
        }
        const selectorHealth = verify_selectors
          ? await ctx.browserClient.verifySelectors()
          : undefined;
        const browserHealth = await ctx.browserClient.getHealthStatus();
        if (close_browser && (launch_browser || verify_selectors)) {
          await ctx.browserClient.close();
        }
        const settings = ctx.settingsStore.getSettings();
        const cachedModels = ctx.settingsStore.getCachedDiscoveredModels();

        return jsonTextResult({
          server: 'anti-studio-bridge-mcp',
          status: 'ok',
          browser: {
            ...browserHealth,
            headless: ctx.browserClient.isHeadless(),
            idleTimeoutMs: ctx.browserClient.getIdleTimeoutMs(),
          },
          ...(selectorHealth ? { selectorHealth } : {}),
          queue: ctx.taskQueue.getSnapshot(),
          settings: {
            selectedModel: settings.selectedModel,
            thinkingLevel: settings.thinkingLevel,
            presetName: settings.presetName,
            systemProfileId: settings.systemProfileId,
          },
          cachedModelCount: cachedModels.discoveredModels.length,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_list_models',
    {
      title: 'List AI Studio Models',
      description:
        'Discover available models directly from the visible Google AI Studio interface and cache them locally.',
      inputSchema: z.object({
        use_cache: z
          .boolean()
          .optional()
          .describe('Return locally cached discovered models without opening the browser.'),
        include_descriptions: z
          .boolean()
          .optional()
          .describe('If true, include full marketing descriptions (omitted by default to save quota).'),
      }),
    },
    async ({ use_cache, include_descriptions }) => {
      try {
        const formatModels = (
          models: Array<{
            name: string;
            identifier?: string;
            description?: string;
            selected?: boolean;
          }>,
        ) =>
          models.map((m) => ({
            name: m.name,
            ...(m.identifier ? { identifier: m.identifier } : {}),
            ...(m.selected !== undefined ? { selected: m.selected } : {}),
            ...(include_descriptions && m.description ? { description: m.description } : {}),
          }));

        if (use_cache) {
          const cached = ctx.settingsStore.getCachedDiscoveredModels();
          return jsonTextResult({
            source: 'cache',
            lastDiscoveredAt: cached.lastDiscoveredAt,
            count: cached.discoveredModels.length,
            models: formatModels(cached.discoveredModels),
          });
        }

        const models = await ctx.browserClient.listModels();
        ctx.settingsStore.saveDiscoveredModels(models);

        return jsonTextResult({
          source: 'live_ui',
          discoveredAt: new Date().toISOString(),
          count: models.length,
          models: formatModels(models),
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  server.registerTool(
    'anti_studio_discover_settings',
    {
      title: 'Discover AI Studio Run Settings',
      description:
        'Dynamically inspect the visible Run Settings in Google AI Studio for the current or specified model (thinking levels, tools, and advanced settings).',
      inputSchema: DiscoverSettingsInputSchema,
    },
    async ({ model }) => {
      try {
        const discovered = await ctx.browserClient.discoverRunSettings(model);
        ctx.settingsStore.saveDiscoveredSettings(discovered);
        return jsonTextResult(discovered);
      } catch (err) {
        return errorResult(err);
      }
    },
  );
}
