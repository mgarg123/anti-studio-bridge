import { toNeonBridgeError, type NeonPaths } from '@neon-bridge/shared';
import type { AiStudioClient } from '@neon-bridge/browser';
import type {
  SettingsStore,
  TaskArtifactStore,
  TaskExecutionQueue,
  TaskManager,
  TaskStore,
} from '@neon-bridge/task-engine';

export interface NeonRuntimeContext {
  paths: NeonPaths;
  taskStore: TaskStore;
  artifactStore: TaskArtifactStore;
  settingsStore: SettingsStore;
  taskManager: TaskManager;
  taskQueue: TaskExecutionQueue;
  browserClient: AiStudioClient;
}

export function jsonTextResult(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

export function errorResult(err: unknown) {
  const bridgeErr = toNeonBridgeError(err);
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
