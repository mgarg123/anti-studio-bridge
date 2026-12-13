import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AiStudioBrowserClient } from '../../packages/browser/src/index.js';
import {
  ConfigToolInputSchema,
  DelegateTaskInputSchema,
  PatchToolInputSchema,
  PrepareTaskInputSchema,
  SubmitTaskInputSchema,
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
        actualTokens: 420,
        tokenDelta: 420,
      };
    },
    close: async () => undefined,
  };
}

function createRuntime(responseText: string): AiStudioRuntimeContext {
  const rootDir = makeTempDir('asb-consolidate-data-');
  const dataDir = path.join(rootDir, 'data');
  const configDir = path.join(rootDir, 'config');
  const basePaths = resolveAntiStudioPaths(process.cwd());
  fs.mkdirSync(configDir, { recursive: true });
  for (const fileName of ['defaults.json', 'profiles.json', 'exclusions.json']) {
    const srcFile = path.join(basePaths.configDir, fileName);
    if (fs.existsSync(srcFile)) {
      fs.copyFileSync(srcFile, path.join(configDir, fileName));
    }
  }
  const paths = {
    ...basePaths,
    configDir,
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

import {
  ContextEngine,
  calibrateTokenBudget,
  calibrateTokenEstimate,
  computeTokenCalibrationMultiplier,
} from '../../packages/context-engine/src/index.js';
import { executeAwaitTask } from '../../packages/mcp-server/src/tools/task-tools.js';
import { errorResult, jsonTextResult } from '../../packages/mcp-server/src/tools/tool-helpers.js';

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
    )) as { updated: boolean; settings: { thinkingLevel: string; presetName: string | null } };
    expect(updated.updated).toBe(true);
    expect(updated.settings.thinkingLevel).toBe('Medium');
    expect(updated.settings.presetName).toBe('Custom');

    // Regression: set_settings accepts `model` alias (like LLM callers pass) and rejects no-op / conflicting calls
    const aliasedModel = (await executeConfigTool(
      ctx,
      ConfigToolInputSchema.parse({
        action: 'set_settings',
        model: 'gemini-4-neon',
        thinking_level: 'High',
      }),
    )) as { updated: boolean; settings: { selectedModel: string; thinkingLevel: string } };
    expect(aliasedModel.updated).toBe(true);
    expect(aliasedModel.settings.selectedModel).toBe('gemini-4-neon');
    expect(aliasedModel.settings.thinkingLevel).toBe('High');

    await expect(
      executeConfigTool(ctx, ConfigToolInputSchema.parse({ action: 'set_settings' })),
    ).rejects.toThrow(/requires at least one setting parameter/i);

    await expect(
      executeConfigTool(
        ctx,
        ConfigToolInputSchema.parse({
          action: 'set_settings',
          selected_model: 'gemini-4-hydrogen',
          model: 'gemini-4-neon',
        }),
      ),
    ).rejects.toThrow(/Conflicting model parameters/i);

    await expect(
      executeConfigTool(
        ctx,
        ConfigToolInputSchema.parse({
          action: 'set_settings',
          use_cache: true,
        }),
      ),
    ).rejects.toThrow(/Unsupported parameter/i);

    const discovered = (await executeConfigTool(
      ctx,
      ConfigToolInputSchema.parse({ action: 'discover_settings' }),
    )) as { selectedModel: string; persistedSettings: { selectedModel: string } };
    expect(discovered.selectedModel).toBe('Gemini 2.5 Pro');
    expect(discovered.persistedSettings.selectedModel).toBe('gemini-4-neon');

    const savedPreset = (await executeConfigTool(
      ctx,
      ConfigToolInputSchema.parse({
        action: 'manage_presets',
        operation: 'save',
        name: 'Neon High',
        preferred_model: 'gemini-4-neon',
        thinking_level: 'High',
      }),
    )) as { saved: { preferredModel: string | null; thinkingLevel: string | null } };
    expect(savedPreset.saved.preferredModel).toBe('gemini-4-neon');
    expect(savedPreset.saved.thinkingLevel).toBe('High');

    // Flexible pull rounds schema: accepts >4, null (unlimited), 0 (disabled), or omitted
    expect(DelegateTaskInputSchema.parse({ max_pull_rounds: 25 }).max_pull_rounds).toBe(25);
    expect(DelegateTaskInputSchema.parse({ max_pull_rounds: null }).max_pull_rounds).toBeNull();
    expect(DelegateTaskInputSchema.parse({ max_pull_rounds: 0 }).max_pull_rounds).toBe(0);
    expect(DelegateTaskInputSchema.parse({}).max_pull_rounds).toBeUndefined();

    // Strict schema rejects unknown keys instead of silently stripping them
    expect(() => DelegateTaskInputSchema.parse({ unknown_flag: true })).toThrow();
    expect(() => PrepareTaskInputSchema.parse({ unknown_flag: true })).toThrow();
    expect(() => SubmitTaskInputSchema.parse({ task_id: 't1', unknown_flag: true })).toThrow();
    expect(
      SubmitTaskInputSchema.parse({
        task_id: 't1',
        model: 'gemini-4-hydrogen',
        thinking_level: 'Extra High',
      }).model,
    ).toBe('gemini-4-hydrogen');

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

  it('emits compact single-line MCP JSON in jsonTextResult/errorResult and consistent payload shape across executeDelegateTask and executeAwaitTask', async () => {
    const samplePayload = {
      completed: true,
      task_id: 'task_compact_1',
      nested: { files: ['a.ts', 'b.ts'], count: 2 },
    };
    const compactRes = jsonTextResult(samplePayload);
    const rawText = compactRes.content[0]!.text;
    expect(rawText).not.toContain('\n');
    expect(rawText.length).toBeLessThan(JSON.stringify(samplePayload, null, 2).length);
    expect(JSON.parse(rawText)).toEqual(samplePayload);

    const errRes = errorResult(new Error('compact error check'));
    expect(errRes.isError).toBe(true);
    expect(errRes.content[0]!.text).not.toContain('\n');

    const { repoDir } = createFixtureRepo();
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

    const delegated = await executeDelegateTask(
      ctx,
      DelegateTaskInputSchema.parse({
        task_description: 'Update greet() to Hello',
        task_type: 'code_generation',
        repository_root: repoDir,
        allow_dirty: true,
      }),
    );

    const awaited = await executeAwaitTask(ctx, {
      task_id: String(delegated['task_id']),
      timeout_ms: 5_000,
      poll_interval_ms: 200,
    });

    expect(delegated['completed']).toBe(true);
    expect(awaited['completed']).toBe(true);
    expect(awaited['task_id']).toBe(delegated['task_id']);
    expect(awaited['status']).toBe('COMPLETED');
    expect(awaited['chatUrl']).toBe(delegated['chatUrl']);
    expect(awaited['compactResult']).toBe(delegated['compactResult']);
    expect(awaited['aiStudioTokens']).toBe(420);
    expect(awaited['aiStudioTokenDelta']).toBe(420);
    expect(awaited['patchPreview']).toBeDefined();
    expect((awaited['patchPreview'] as { valid?: boolean }).valid).toBe(true);
  });

  it('computes bounded token-estimator calibration multipliers per-repo/overall and applies them when packing context budgets', () => {
    // 1. Unit-level bounded multiplier & sample threshold checks
    expect(
      computeTokenCalibrationMultiplier([
        { estimatedTokens: 1000, actualTokens: 1200 },
        { estimatedTokens: 1000, actualTokens: 1200 },
      ]),
    ).toEqual({
      multiplier: 1,
      rawRatio: 1.2,
      sampleCount: 2,
      calibrated: false,
    });

    const highCal = computeTokenCalibrationMultiplier([
      { estimatedTokens: 1000, actualTokens: 1800 },
      { estimatedTokens: 1000, actualTokens: 1800 },
      { estimatedTokens: 1000, actualTokens: 1800 },
    ]);
    expect(highCal.calibrated).toBe(true);
    expect(highCal.rawRatio).toBe(1.8);
    expect(highCal.multiplier).toBe(1.35); // Clamped to MAX_TOKEN_CALIBRATION_MULTIPLIER

    const lowCal = computeTokenCalibrationMultiplier([
      { estimatedTokens: 1000, actualTokens: 500 },
      { estimatedTokens: 1000, actualTokens: 500 },
      { estimatedTokens: 1000, actualTokens: 500 },
    ]);
    expect(lowCal.calibrated).toBe(true);
    expect(lowCal.multiplier).toBe(0.75); // Clamped to MIN_TOKEN_CALIBRATION_MULTIPLIER

    expect(calibrateTokenBudget(10_000, 1.25)).toBe(8_000);
    expect(calibrateTokenEstimate(1_000, 1.25)).toBe(1_250);

    // 2. SQLite repo-scoped vs overall fallback + prepareTask integration
    const { repoDir } = createFixtureRepo();
    const otherRepoDir = makeTempDir('anti-studio-other-repo-');
    fs.mkdirSync(path.join(otherRepoDir, 'src'), { recursive: true });
    for (let i = 0; i < 6; i++) {
      fs.writeFileSync(
        path.join(repoDir, 'src', `module_${i}.ts`),
        `export function compute_${i}(x: number): number {\n${'  x += 1;\n'.repeat(60)}  return x;\n}\n`,
        'utf8',
      );
    }

    const ctx = createRuntime('ok');
    expect(ctx.taskStore.getTokenCalibrationMultiplier({ repositoryRoot: repoDir }).scope).toBe('none');

    // Seed 3 samples in repoDir where actual tokens are 1.3x estimated
    for (let i = 1; i <= 3; i++) {
      const prep = ctx.taskManager.prepareTask({
        taskDescription: `Seed task ${i}`,
        taskType: 'architecture_review',
        repositoryRoot: repoDir,
      });
      ctx.taskStore.recordTurnTokenTelemetry({
        taskId: prep.task.id,
        turnIndex: 1,
        estimatedTokens: 1000,
        actualTokens: 1300,
        tokenDelta: 1300,
      });
    }

    const repoCal = ctx.taskStore.getTokenCalibrationMultiplier({ repositoryRoot: repoDir });
    expect(repoCal.calibrated).toBe(true);
    expect(repoCal.scope).toBe('repository');
    expect(repoCal.multiplier).toBe(1.3);

    // Unseen repo falls back to overall calibration
    const fallbackCal = ctx.taskStore.getTokenCalibrationMultiplier({ repositoryRoot: otherRepoDir });
    expect(fallbackCal.calibrated).toBe(true);
    expect(fallbackCal.scope).toBe('overall');
    expect(fallbackCal.multiplier).toBe(1.3);

    // Verify ContextEngine.buildBundle packs more conservatively when multiplier > 1 vs < 1
    const engine = new ContextEngine();
    const looseBundle = engine.buildBundle({
      repositoryRoot: repoDir,
      taskDescription: 'Analyze all compute modules',
      taskType: 'architecture_review',
      budgetTokens: 1400,
      contextMode: 'full',
      tokenCalibrationMultiplier: 0.75,
    });
    const tightBundle = engine.buildBundle({
      repositoryRoot: repoDir,
      taskDescription: 'Analyze all compute modules',
      taskType: 'architecture_review',
      budgetTokens: 1400,
      contextMode: 'full',
      tokenCalibrationMultiplier: 1.35,
    });
    expect(tightBundle.calibratedBudgetTokens).toBeLessThan(looseBundle.calibratedBudgetTokens!);
    expect(tightBundle.manifest.estimatedTokens).toBeLessThan(looseBundle.manifest.estimatedTokens);
  });

  it('honors per-task model and thinking_level overrides in anti_studio_delegate even with auto_route and previous_task_id', async () => {
    const { repoDir } = createFixtureRepo();
    const ctx = createRuntime('Override succeeded');
    ctx.settingsStore.updateSettings({ selectedModel: 'gemini-4-neon', thinkingLevel: 'High' });

    const seenRequests: Array<{ requestedModel: string | null; thinkingLevel: string | null }> = [];
    const origExecute = ctx.browserClient.executePrompt.bind(ctx.browserClient);
    ctx.browserClient.executePrompt = async (req, onStarted, onPhase) => {
      seenRequests.push({ requestedModel: req.requestedModel, thinkingLevel: req.thinkingLevel });
      return origExecute(req, onStarted, onPhase);
    };

    const first = await executeDelegateTask(
      ctx,
      DelegateTaskInputSchema.parse({
        task_description: 'Initial turn on default Neon',
        task_type: 'code_generation',
        repository_root: repoDir,
        allow_dirty: true,
      }),
    );
    expect(seenRequests[0]).toEqual({ requestedModel: 'gemini-4-neon', thinkingLevel: 'High' });

    // Follow-up in same thread overriding model + thinking_level directly on delegate
    const followUp = await executeDelegateTask(
      ctx,
      DelegateTaskInputSchema.parse({
        task_description: 'Switch to Hydrogen Extra High for this follow-up',
        task_type: 'code_generation',
        repository_root: repoDir,
        previous_task_id: String(first['task_id']),
        model: 'gemini-4-hydrogen',
        thinking_level: 'Extra High',
        auto_route: true,
        allow_dirty: true,
      }),
    );
    expect(followUp['status']).toBe('COMPLETED');
    expect(seenRequests[1]).toEqual({ requestedModel: 'gemini-4-hydrogen', thinkingLevel: 'Extra High' });
    // Persisted global settings remain unchanged
    expect(ctx.settingsStore.getSettings().selectedModel).toBe('gemini-4-neon');

    // Conflicting model aliases reject cleanly
    await expect(
      executeDelegateTask(
        ctx,
        DelegateTaskInputSchema.parse({
          task_description: 'Conflict check',
          repository_root: repoDir,
          model: 'gemini-4-hydrogen',
          selected_model: 'gemini-4-neon',
        }),
      ),
    ).rejects.toThrow(/Conflicting model override/i);

    // Resubmitting a prepared/failed task via beginSubmission overrides model & thinkingLevel
    const prepared = ctx.taskManager.prepareTask({
      taskDescription: 'Prepare on Neon',
      taskType: 'debugging',
      repositoryRoot: repoDir,
      selectedModel: 'gemini-4-neon',
      thinkingLevel: 'High',
    });
    ctx.taskManager.failTask(prepared.task.id, { code: 'RATE_LIMITED', message: '429' });
    const resubmitted = ctx.taskManager.beginSubmission(prepared.task.id, true, {
      selectedModel: 'gemini-4-hydrogen',
      thinkingLevel: 'Extra High',
    });
    expect(resubmitted.selectedModel).toBe('gemini-4-hydrogen');
    expect(resubmitted.thinkingLevel).toBe('Extra High');
  });
});
