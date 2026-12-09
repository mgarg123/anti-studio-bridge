import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AiStudioBrowserClient } from '../../packages/browser/src/index.js';
import {
  ConfigToolInputSchema,
  DelegateTaskInputSchema,
  PatchToolInputSchema,
  TasksToolInputSchema,
  resolveAntiStudioPaths,
} from '../../packages/shared/src/index.js';
import {
  SettingsStore,
  TaskArtifactStore,
  TaskExecutionQueue,
  TaskManager,
  TaskStore,
} from '../../packages/task-engine/src/index.js';
import { executeConfigTool } from '../../packages/mcp-server/src/tools/config-tools.js';
import { executePatchTool } from '../../packages/mcp-server/src/tools/patch-tools.js';
import { executeDelegateTask, executeTasksTool } from '../../packages/mcp-server/src/tools/task-tools.js';
import type { AiStudioRuntimeContext } from '../../packages/mcp-server/src/tools/tool-helpers.js';

const tempDirs: string[] = [];
const openStores: TaskStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createMockBrowserClient(responseText: string): AiStudioBrowserClient {
  return {
    isBusy: () => false,
    isHeadless: () => true,
    getIdleTimeoutMs: () => 120_000,
    launchForAuth: async () => ({
      browserLaunched: true,
      chromeExecutablePath: '/usr/bin/chrome',
      profileDir: '/tmp/profile',
      currentUrl: 'https://aistudio.google.com/prompts/consolidated-thread',
      authState: 'authenticated',
      pageState: 'playground_ready',
      selectedModel: 'Gemini 2.5 Pro',
      availableThinkingLevels: ['High', 'Medium', 'Low'],
    }),
    getHealthStatus: async () => ({
      browserLaunched: false,
      chromeExecutablePath: '/usr/bin/chrome',
      profileDir: '/tmp/profile',
      currentUrl: null,
      authState: 'unknown',
      pageState: 'not_launched',
      selectedModel: null,
      availableThinkingLevels: [],
    }),
    listModels: async () => [{ name: 'Gemini 2.5 Pro', selected: true }],
    verifySelectors: async () => ({
      ok: true,
      checkedAt: new Date().toISOString(),
      url: 'https://aistudio.google.com/prompts/new_chat',
      checks: [],
    }),
    discoverRunSettings: async () => ({
      selectedModel: 'Gemini 2.5 Pro',
      thinkingLevel: 'High',
      availableThinkingLevels: ['High', 'Medium', 'Low'],
      tools: {
        structuredOutputs: { available: false, enabled: false },
        codeExecution: { available: false, enabled: false },
        functionCalling: { available: false, enabled: false },
        googleSearchGrounding: { available: true, enabled: false },
        urlContext: { available: true, enabled: false },
      },
      advanced: {
        mediaResolution: { available: false, current: null, options: [] },
        maxOutputTokens: { available: true, current: 65536 },
        stopSequences: { available: false },
        safetySettings: { available: false },
        temperature: { available: true, current: 1 },
      },
      discoveredAt: new Date().toISOString(),
    }),
    applySettingsLive: async () => ({
      selectedModel: 'Gemini 2.5 Pro',
      thinkingLevel: 'High',
      availableThinkingLevels: ['High', 'Medium', 'Low'],
      systemInstructionsApplied: true,
      toolsApplied: {},
      advancedApplied: {},
      warnings: [],
    }),
    executePrompt: async (req, onStarted, onPhase) => {
      onStarted?.('Gemini 2.5 Pro');
      onPhase?.('THINKING', 'Gemini 2.5 Pro');
      onPhase?.('GENERATING', 'Gemini 2.5 Pro');
      return {
        taskId: req.taskId,
        modelUsed: 'Gemini 2.5 Pro',
        thinkingLevel: 'High',
        responseText,
        thinkingText: null,
        durationMs: 120,
        appliedSettings: {
          selectedModel: 'Gemini 2.5 Pro',
          thinkingLevel: 'High',
          availableThinkingLevels: ['High', 'Medium', 'Low'],
          systemInstructionsApplied: true,
          toolsApplied: {},
          advancedApplied: {},
          warnings: [],
        },
        extractedAt: new Date().toISOString(),
        chatUrl: 'https://aistudio.google.com/prompts/consolidated-thread',
      };
    },
    close: async () => undefined,
  };
}

function createRuntime(responseText: string): AiStudioRuntimeContext {
  const dataDir = makeTempDir('asb-consolidate-data-');
  const basePaths = resolveAntiStudioPaths(process.cwd());
  const paths = {
    ...basePaths,
    dataDir,
    databasePath: path.join(dataDir, 'anti-studio-bridge.db'),
    tasksDir: path.join(dataDir, 'tasks'),
    patchesDir: path.join(dataDir, 'patches'),
    resultsDir: path.join(dataDir, 'results'),
    browserProfileDir: path.join(dataDir, 'browser-profile'),
  };
  fs.mkdirSync(paths.tasksDir, { recursive: true });
  fs.mkdirSync(paths.patchesDir, { recursive: true });
  fs.mkdirSync(paths.resultsDir, { recursive: true });

  const taskStore = new TaskStore(paths.databasePath);
  openStores.push(taskStore);
  const artifactStore = new TaskArtifactStore(paths);
  const settingsStore = new SettingsStore(paths, taskStore);
  const taskManager = new TaskManager(taskStore, artifactStore, settingsStore, paths.configDir);
  const taskQueue = new TaskExecutionQueue();
  const browserClient = createMockBrowserClient(responseText);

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

function createFixtureRepo(): { repoDir: string; greetingPath: string } {
  const repoDir = makeTempDir('asb-consolidate-repo-');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  const greetingPath = path.join(repoDir, 'src', 'greet.ts');
  fs.writeFileSync(
    greetingPath,
    'export function greet(name: string): string {\n  return `Hi ${name}`;\n}\n',
    'utf8',
  );
  return { repoDir, greetingPath };
}

afterEach(() => {
  while (openStores.length > 0) {
    openStores.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('MCP Tool Consolidation', () => {
  it('dispatches anti_studio_config actions (get_settings, set_settings, list_models, manage_profiles, manage_presets)', async () => {
    const ctx = createRuntime('ok');

    const initial = (await executeConfigTool(ctx, ConfigToolInputSchema.parse({ action: 'get_settings' }))) as {
      currentSettings: { thinkingLevel: string | null };
    };
    expect(initial.currentSettings).toBeDefined();

    const updated = (await executeConfigTool(
      ctx,
      ConfigToolInputSchema.parse({ action: 'set_settings', thinkingLevel: 'Medium' }),
    )) as { updated: boolean; settings: { thinkingLevel: string } };
    expect(updated.updated).toBe(true);
    expect(updated.settings.thinkingLevel).toBe('Medium');

    const models = (await executeConfigTool(
      ctx,
      ConfigToolInputSchema.parse({ action: 'list_models' }),
    )) as { source: string; count: number };
    expect(models.source).toBe('live_ui');
    expect(models.count).toBe(1);

    const created = (await executeConfigTool(
      ctx,
      ConfigToolInputSchema.parse({
        action: 'manage_profiles',
        operation: 'create',
        id: 'perf-auditor',
        name: 'Performance Auditor',
        instructions: 'Focus on latency and allocations.',
      }),
    )) as { created: { id: string } };
    expect(created.created.id).toBe('perf-auditor');
  });

  it('executes anti_studio_delegate end-to-end with progress notifications and automatic non-destructive patch preview', async () => {
    const { repoDir, greetingPath } = createFixtureRepo();
    const originalContent = fs.readFileSync(greetingPath, 'utf8');
    const patchMarkdown = [
      'Updated greeting to say Hello.',
      '',
      '```diff',
      '--- a/src/greet.ts',
      '+++ b/src/greet.ts',
      '@@ -1,3 +1,3 @@',
      ' export function greet(name: string): string {',
      '-  return `Hi ${name}`;',
      '+  return `Hello ${name}`;',
      ' }',
      '```',
    ].join('\n');

    const ctx = createRuntime(patchMarkdown);
    const progressEvents: Array<{ progress: number; total: number; message?: string }> = [];

    const result = await executeDelegateTask(
      ctx,
      DelegateTaskInputSchema.parse({
        task_description: 'Change greet() to return Hello instead of Hi',
        task_type: 'code_generation',
        repository_root: repoDir,
        allow_dirty: true,
      }),
      {
        mcpReq: {
          _meta: { progressToken: 'prog-1' },
          notify: async (notification) => {
            progressEvents.push({
              progress: notification.params.progress,
              total: notification.params.total,
              message: notification.params.message,
            });
          },
        },
      },
    );

    expect(result['status']).toBe('COMPLETED');
    expect(result['chatUrl']).toBe('https://aistudio.google.com/prompts/consolidated-thread');
    expect(result['compactResult']).toBeTypeOf('string');
    expect(progressEvents.length).toBeGreaterThanOrEqual(3);
    expect(progressEvents[progressEvents.length - 1]?.progress).toBe(100);

    const preview = result['patchPreview'] as { valid?: boolean; totalInsertions?: number; totalDeletions?: number };
    expect(preview).toBeDefined();
    expect(preview.valid).toBe(true);
    expect(preview.totalInsertions).toBe(1);
    expect(preview.totalDeletions).toBe(1);

    // Must remain non-destructive until explicit anti_studio_patch(action="apply", approved=true)
    expect(fs.readFileSync(greetingPath, 'utf8')).toBe(originalContent);

    // Applying without approved=true must be rejected
    await expect(
      executePatchTool(
        ctx,
        PatchToolInputSchema.parse({
          action: 'apply',
          task_id: String(result['task_id']),
          repository_root: repoDir,
          allow_dirty: true,
        }),
      ),
    ).rejects.toThrow(/Patch application requires explicit/i);

    // anti_studio_tasks(action="list") and analytics work on the delegated task
    const listed = (await executeTasksTool(ctx, TasksToolInputSchema.parse({ action: 'list' }))) as { count: number };
    expect(listed.count).toBeGreaterThanOrEqual(1);
  });
});
