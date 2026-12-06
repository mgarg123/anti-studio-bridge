import { toAntiStudioBridgeError, type AntiStudioPaths } from '@anti-studio-bridge/shared';
import type { AiStudioBrowserClient } from '@anti-studio-bridge/browser';
import type {
  SettingsStore,
  TaskArtifactStore,
  TaskExecutionQueue,
  TaskManager,
  TaskStore,
} from '@anti-studio-bridge/task-engine';

export interface AiStudioRuntimeContext {
  paths: AntiStudioPaths;
  taskStore: TaskStore;
  artifactStore: TaskArtifactStore;
  settingsStore: SettingsStore;
  taskManager: TaskManager;
  taskQueue: TaskExecutionQueue;
  browserClient: AiStudioBrowserClient;
}

export function jsonTextResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

export function errorResult(err: unknown) {
  const bridgeErr = toAntiStudioBridgeError(err);
  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(bridgeErr.toJSON(), null, 2),
      },
    ],
  };
}
