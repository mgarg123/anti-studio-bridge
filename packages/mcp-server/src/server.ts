import { McpServer } from '@modelcontextprotocol/server';
import {
  createLogger,
  resolveAntiStudioPaths,
} from '@anti-studio-bridge/shared';
import { createBrowserClient } from '@anti-studio-bridge/browser';
import {
  SettingsStore,
  TaskArtifactStore,
  TaskExecutionQueue,
  TaskManager,
  TaskStore,
} from '@anti-studio-bridge/task-engine';
import { type AiStudioRuntimeContext, registerAiStudioTools } from './tools/register-tools.js';
import { registerAiStudioResources } from './resources/register-resources.js';
import { registerAiStudioPrompts } from './prompts/register-prompts.js';

const logger = createLogger('mcp-server');

export function createAiStudioRuntime(rootDir?: string): AiStudioRuntimeContext {
  const paths = resolveAntiStudioPaths(rootDir);
  const taskStore = new TaskStore(paths.databasePath);
  const artifactStore = new TaskArtifactStore(paths);
  const settingsStore = new SettingsStore(paths, taskStore);
  const taskManager = new TaskManager(taskStore, artifactStore, settingsStore, paths.configDir);
  const taskQueue = new TaskExecutionQueue();
  const defaults = settingsStore.getDefaults();

  const browserClient = createBrowserClient(
    {
      profileDir: paths.browserProfileDir,
      chromeExecutablePath: defaults.chromeExecutablePath,
      headless: defaults.headless,
      idleTimeoutMs: defaults.browserIdleTimeoutMs ?? 120_000,
      navigationTimeoutMs: defaults.navigationTimeoutMs,
      actionTimeoutMs: defaults.actionTimeoutMs,
    },
    defaults.aiStudioUrl,
  );

  return {
    paths,
    taskStore,
    artifactStore,
    settingsStore,
    taskManager,
    taskQueue,
    browserClient,
  };
}

export function createAiStudioMcpServer(runtime: AiStudioRuntimeContext): McpServer {
  const server = new McpServer(
    {
      name: 'anti-studio-bridge',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
    },
  );

  registerAiStudioTools(server, runtime);
  registerAiStudioResources(server, runtime);
  registerAiStudioPrompts(server);
  logger.info({ rootDir: runtime.paths.rootDir }, 'Initialized Anti-Studio Bridge MCP server');
  return server;
}

export async function shutdownRuntime(runtime: AiStudioRuntimeContext): Promise<void> {
  const affectedTaskIds = runtime.taskQueue.cancelAll('MCP server shutting down');
  for (const taskId of affectedTaskIds) {
    try {
      const task = runtime.taskStore.getTask(taskId);
      if (
        task &&
        (task.status === 'READY' ||
          task.status === 'SUBMITTING' ||
          task.status === 'THINKING' ||
          task.status === 'GENERATING' ||
          task.status === 'FETCHING_CONTEXT')
      ) {
        runtime.taskManager.cancelTask(taskId, 'MCP server shut down cleanly');
      }
    } catch (err) {
      logger.warn({ err, taskId }, 'Failed to mark queued/active task cancelled during shutdown');
    }
  }

  const cleanupBrowser = runtime.browserClient.disconnect
    ? runtime.browserClient.disconnect()
    : runtime.browserClient.close();
  await cleanupBrowser.catch((err) => {
    logger.warn({ err }, 'Error disconnecting browser client during shutdown');
  });
  runtime.taskStore.close();
}
