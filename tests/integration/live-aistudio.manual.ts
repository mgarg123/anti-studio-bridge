/**
 * Manual Live Integration Test for Google AI Studio.
 * Excluded from default `npm test` (requires prior manual authentication via `npm run cli -- auth`).
 *
 * Run manually with:
 *   node apps/cli/dist/index.js list-models
 *   node apps/cli/dist/index.js discover-settings
 *   node apps/cli/dist/index.js e2e
 */
import assert from 'node:assert/strict';
import { resolveAntiStudioPaths } from '@anti-studio-bridge/shared';
import { AiStudioClient } from '@anti-studio-bridge/browser';
import { SettingsStore, TaskArtifactStore, TaskManager, TaskStore } from '@anti-studio-bridge/task-engine';

async function runManualLiveIntegration(): Promise<void> {
  const paths = resolveAntiStudioPaths();
  const taskStore = new TaskStore(paths.databasePath);
  const artifactStore = new TaskArtifactStore(paths);
  const settingsStore = new SettingsStore(paths, taskStore);
  const taskManager = new TaskManager(taskStore, artifactStore, settingsStore, paths.configDir);
  const defaults = settingsStore.getDefaults();

  const client = new AiStudioClient(
    {
      profileDir: paths.browserProfileDir,
      chromeExecutablePath: defaults.chromeExecutablePath,
      headless: false,
      navigationTimeoutMs: defaults.navigationTimeoutMs,
      actionTimeoutMs: defaults.actionTimeoutMs,
    },
    defaults.aiStudioUrl,
  );

  try {
    const models = await client.listModels();
    assert.ok(models.length > 0, 'Expected at least 1 visible model in AI Studio');

    const firstModel = models[0]!.name;
    const discovered = await client.discoverRunSettings(firstModel);
    assert.equal(discovered.selectedModel, firstModel);

    const prepared = taskManager.prepareTask({
      taskDescription: 'Reply with exactly: LIVE_MANUAL_TEST_OK',
      taskType: 'general_question',
    });
    const active = taskManager.beginSubmission(prepared.task.id, true);
    const result = await client.executePrompt({
      taskId: active.id,
      promptText: artifactStore.readPrompt(active),
      requestedModel: firstModel,
      thinkingLevel: 'Low',
      systemInstructions: 'Reply concisely.',
      timeoutMs: defaults.generationTimeoutMs,
    });
    taskManager.completeTask(active.id, result);

    assert.ok(result.responseText.includes('LIVE_MANUAL_TEST_OK'));
    console.log('Manual live AI Studio integration test passed:', {
      model: result.modelUsed,
      durationMs: result.durationMs,
    });
  } finally {
    await client.close();
    taskStore.close();
  }
}

runManualLiveIntegration().catch((err) => {
  console.error(err);
  process.exit(1);
});
