import type { McpServer } from '@modelcontextprotocol/server';
import { registerAnalyticsTools } from './analytics-tools.js';
import { registerBrowserTools } from './browser-tools.js';
import { registerConfigTools } from './config-tools.js';
import { registerPatchTools } from './patch-tools.js';
import { registerTaskTools } from './task-tools.js';
import type { AiStudioRuntimeContext } from './tool-helpers.js';

export type { AiStudioRuntimeContext } from './tool-helpers.js';

export function registerAiStudioTools(server: McpServer, ctx: AiStudioRuntimeContext): void {
  registerBrowserTools(server, ctx);
  registerConfigTools(server, ctx);
  registerTaskTools(server, ctx);
  registerPatchTools(server, ctx);
  registerAnalyticsTools(server, ctx);
}
