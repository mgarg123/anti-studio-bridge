import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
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
}
