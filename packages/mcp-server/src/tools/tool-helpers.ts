import { toAiStudioBridgeError, type AiStudioPaths } from '@aistudio-bridge/shared';
import type { AiStudioBrowserClient } from '@aistudio-bridge/browser';
import type {
  SettingsStore,
  TaskArtifactStore,
  TaskExecutionQueue,
  TaskManager,
  TaskStore,
} from '@aistudio-bridge/task-engine';

export interface AiStudioRuntimeContext {
  paths: AiStudioPaths;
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
  const bridgeErr = toAiStudioBridgeError(err);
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
