import type { McpServer } from '@modelcontextprotocol/server';
import { registerAnalyticsTools } from './analytics-tools.js';
import { registerBrowserTools } from './browser-tools.js';
import { registerConfigTools } from './config-tools.js';
import { registerPatchTools } from './patch-tools.js';
import { registerTaskTools } from './task-tools.js';
import type { NeonRuntimeContext } from './tool-helpers.js';

export type { NeonRuntimeContext } from './tool-helpers.js';

export function registerNeonTools(server: McpServer, ctx: NeonRuntimeContext): void {
  registerBrowserTools(server, ctx);
  registerConfigTools(server, ctx);
  registerTaskTools(server, ctx);
  registerPatchTools(server, ctx);
  registerAnalyticsTools(server, ctx);
}
