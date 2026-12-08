import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AntiStudioPaths, GenerationResult } from '@anti-studio-bridge/shared';
import {
  type PromptExecutionRequest,
  type PromptExecutorClient,
  SettingsStore,
  TaskArtifactStore,
  TaskManager,
  TaskOrchestrator,
  TaskStore,
  parseContextPullRequest,
} from '@anti-studio-bridge/task-engine';

function createTempHarness(repoRoot: string): {
  tmpDir: string;
  paths: AntiStudioPaths;
  sampleRepo: string;
  taskStore: TaskStore;
  artifactStore: TaskArtifactStore;
  settingsStore: SettingsStore;
  taskManager: TaskManager;
  orchestrator: TaskOrchestrator;
} {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-orch-test-'));
  const dataDir = path.join(tmpDir, 'data');
  const sampleRepo = path.join(tmpDir, 'repo');
  fs.mkdirSync(path.join(sampleRepo, 'src'), { recursive: true });

  const paths: AntiStudioPaths = {
    rootDir: repoRoot,
    configDir: path.join(repoRoot, 'config'),
    dataDir,
    tasksDir: path.join(dataDir, 'tasks'),
    resultsDir: path.join(dataDir, 'results'),
    patchesDir: path.join(dataDir, 'patches'),
    browserProfileDir: path.join(dataDir, 'browser-profile'),
    databasePath: path.join(dataDir, 'anti-studio-bridge.db'),
  };

  const taskStore = new TaskStore(paths.databasePath);
  const artifactStore = new TaskArtifactStore(paths);
  const settingsStore = new SettingsStore(paths, taskStore);
  const taskManager = new TaskManager(taskStore, artifactStore, settingsStore, paths.configDir);
  const orchestrator = new TaskOrchestrator(
    taskStore,
    artifactStore,
    settingsStore,
    taskManager,
    paths.configDir,
  );

  return { tmpDir, paths, sampleRepo, taskStore, artifactStore, settingsStore, taskManager, orchestrator };
}

function makeResult(taskId: string, responseText: string, overrides?: Partial<GenerationResult>): GenerationResult {
  return {
    taskId,
    modelUsed: 'Gemini 4 Neon',
    thinkingLevel: 'High',
    responseText,
    thinkingText: null,
    durationMs: 250,
    tokenDelta: 400,
    chatUrl: 'https://aistudio.google.com/prompts/1testThreadUrl',
    appliedSettings: {
      selectedModel: 'Gemini 4 Neon',
      thinkingLevel: 'High',
      availableThinkingLevels: ['Low', 'Medium', 'High'],
      systemInstructionsApplied: true,
      toolsApplied: {},
      advancedApplied: {},
      warnings: [],
    },
    extractedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('TaskOrchestrator & ContextResolver Phase 3', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('runs a multi-round autonomous pull loop, fulfills symbol & search, and denies path-traversal/.env requests', async () => {
    const h = createTempHarness(path.resolve(process.cwd()));
    cleanups.push(() => {
      h.taskStore.close();
      fs.rmSync(h.tmpDir, { recursive: true, force: true });
    });

    fs.writeFileSync(
      path.join(h.sampleRepo, 'src', 'billing.ts'),
      [
        'export const TAX_RATE = 0.18;',
        'export function calculateTax(amount: number): number {',
        '  return Math.round(amount * TAX_RATE * 100) / 100;',
        '}',
      ].join('\n'),
    );
    fs.writeFileSync(path.join(h.sampleRepo, 'src', 'entry.ts'), 'export const appName = "demo";\n');
    fs.writeFileSync(path.join(h.sampleRepo, '.env'), 'SUPER_SECRET_KEY=do_not_leak_me\n');

    const prepared = h.taskManager.prepareTask({
      taskDescription: 'Verify tax calculation in billing module',
      taskType: 'debugging',
      repositoryRoot: h.sampleRepo,
      includedFiles: ['src/entry.ts'],
      strictIncludedOnly: true,
    });
    h.taskManager.beginSubmission(prepared.task.id);

    const calls: PromptExecutionRequest[] = [];
    const mockClient: PromptExecutorClient = {
      async executePrompt(req, onStarted, onPhase) {
        calls.push(req);
        onStarted?.('Gemini 4 Neon');
        onPhase?.('GENERATING', 'Gemini 4 Neon');
        if (calls.length === 1) {
          return makeResult(
            req.taskId,
            [
              '```anti-studio-context-request',
              JSON.stringify({
                reason: 'Need calculateTax symbol and TAX_RATE usage',
                requests: [
                  { kind: 'symbol', path: 'src/billing.ts', symbol: 'calculateTax' },
                  { kind: 'search', query: 'TAX_RATE' },
                  { kind: 'file', path: '../../../etc/passwd', mode: 'full' },
                  { kind: 'file', path: '.env', mode: 'full' },
                ],
              }),
              '```',
            ].join('\n'),
          );
        }
        return makeResult(req.taskId, '# Root Cause\n\n`calculateTax` uses `TAX_RATE = 0.18` correctly.');
      },
    };

    const out = await h.orchestrator.executeTask({
      taskId: prepared.task.id,
      browserClient: mockClient,
      maxPullRounds: 2,
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]?.newChat).toBe(true);
    expect(calls[1]?.newChat).toBe(false);
    expect(calls[1]?.targetChatUrl).toBe('https://aistudio.google.com/prompts/1testThreadUrl');
    expect(calls[1]?.promptText).toContain('calculateTax');
    expect(calls[1]?.promptText).toContain('TAX_RATE');
    expect(calls[1]?.promptText).not.toContain('do_not_leak_me');
    expect(calls[1]?.promptText).toContain('[denied]');

    expect(out.pullRounds).toBe(1);
    expect(out.roundsAudit[0]?.fulfilledCount).toBe(2);
    expect(out.roundsAudit[0]?.deniedCount).toBe(2);
    expect(out.roundsArtifactPath && fs.existsSync(out.roundsArtifactPath)).toBe(true);
    expect(out.task.status).toBe('COMPLETED');

    const telemetry = h.taskStore.listTelemetry().find((t) => t.taskId === out.task.id);
    expect(telemetry?.pullRounds).toBe(1);
  });

  it('escalates thinking level from Low to configured High in explore_first mode', async () => {
    const h = createTempHarness(path.resolve(process.cwd()));
    cleanups.push(() => {
      h.taskStore.close();
      fs.rmSync(h.tmpDir, { recursive: true, force: true });
    });

    fs.writeFileSync(path.join(h.sampleRepo, 'src', 'core.ts'), 'export const coreVersion = 2;\n');

    const prepared = h.taskManager.prepareTask({
      taskDescription: 'Explore architecture',
      taskType: 'architecture_review',
      repositoryRoot: h.sampleRepo,
      contextMode: 'explore_first',
    });
    h.taskManager.beginSubmission(prepared.task.id);

    const seenThinkingLevels: Array<string | null> = [];
    const mockClient: PromptExecutorClient = {
      async executePrompt(req, onStarted, onPhase) {
        seenThinkingLevels.push(req.thinkingLevel);
        onStarted?.('Gemini 4 Neon');
        onPhase?.('GENERATING', 'Gemini 4 Neon');
        if (seenThinkingLevels.length === 1) {
          return makeResult(
            req.taskId,
            '```anti-studio-context-request\n{"reason":"Inspect core.ts","requests":[{"kind":"file","path":"src/core.ts","mode":"full"}]}\n```',
          );
        }
        return makeResult(req.taskId, 'Architecture looks clean.');
      },
    };

    const out = await h.orchestrator.executeTask({
      taskId: prepared.task.id,
      browserClient: mockClient,
      maxPullRounds: 2,
      exploreFirst: true,
    });

    expect(seenThinkingLevels).toEqual(['Low', 'High']);
    expect(out.pullRounds).toBe(1);
    expect(out.task.status).toBe('COMPLETED');
  });

  it('guards against false-positive pull detection when response contains a final diff or substantial prose', async () => {
    const responseWithDiff = [
      'Here is the patch documenting the pull protocol:',
      '```anti-studio-context-request',
      '{"reason":"example","requests":[{"kind":"file","path":"src/a.ts","mode":"full"}]}',
      '```',
      '```diff',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,1 +1,1 @@',
      '-export const a = 1;',
      '+export const a = 2;',
      '```',
    ].join('\n');
    expect(parseContextPullRequest(responseWithDiff)).toEqual({ detected: false });

    const h = createTempHarness(path.resolve(process.cwd()));
    cleanups.push(() => {
      h.taskStore.close();
      fs.rmSync(h.tmpDir, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(h.sampleRepo, 'src', 'a.ts'), 'export const a = 1;\n');

    const prepared = h.taskManager.prepareTask({
      taskDescription: 'Update a.ts',
      taskType: 'code_generation',
      repositoryRoot: h.sampleRepo,
      includedFiles: ['src/a.ts'],
      strictIncludedOnly: true,
    });
    h.taskManager.beginSubmission(prepared.task.id);

    let callCount = 0;
    const mockClient: PromptExecutorClient = {
      async executePrompt(req, onStarted, onPhase) {
        callCount += 1;
        onStarted?.('Gemini 4 Neon');
        onPhase?.('GENERATING', 'Gemini 4 Neon');
        return makeResult(req.taskId, responseWithDiff);
      },
    };

    const out = await h.orchestrator.executeTask({
      taskId: prepared.task.id,
      browserClient: mockClient,
      maxPullRounds: 2,
    });
    expect(callCount).toBe(1);
    expect(out.pullRounds).toBe(0);
    expect(out.task.status).toBe('COMPLETED');
  });
});
