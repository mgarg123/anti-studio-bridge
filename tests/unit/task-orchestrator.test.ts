import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AntiStudioBridgeError, type AntiStudioPaths, type GenerationResult } from '@anti-studio-bridge/shared';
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

  it('supports unlimited context pull rounds (exceeding legacy 4/10 caps) and stops on consecutive invalid pull blocks', async () => {
    const h = createTempHarness(path.resolve(process.cwd()));
    cleanups.push(() => {
      h.taskStore.close();
      fs.rmSync(h.tmpDir, { recursive: true, force: true });
    });

    for (let i = 0; i < 7; i++) {
      fs.writeFileSync(path.join(h.sampleRepo, 'src', `hop_${i}.ts`), `export const hop${i} = ${i};\n`);
    }

    const prepared = h.taskManager.prepareTask({
      taskDescription: 'Traverse 6 files sequentially',
      taskType: 'architecture_review',
      repositoryRoot: h.sampleRepo,
      includedFiles: ['src/hop_0.ts'],
      strictIncludedOnly: true,
    });
    h.taskManager.beginSubmission(prepared.task.id);

    let turn = 0;
    const mockClient: PromptExecutorClient = {
      async executePrompt(req, onStarted, onPhase) {
        onStarted?.('Gemini 4 Neon');
        onPhase?.('GENERATING', 'Gemini 4 Neon');
        turn += 1;
        if (turn <= 6) {
          return makeResult(
            req.taskId,
            [
              '```anti-studio-context-request',
              JSON.stringify({
                reason: `Need hop_${turn}`,
                requests: [{ kind: 'file', path: `src/hop_${turn}.ts`, mode: 'full' }],
              }),
              '```',
            ].join('\n'),
          );
        }
        return makeResult(req.taskId, 'Final architecture report after 6 pull rounds.');
      },
    };

    const unlimitedOut = await h.orchestrator.executeTask({
      taskId: prepared.task.id,
      browserClient: mockClient,
      maxPullRounds: null,
    });
    expect(unlimitedOut.pullRounds).toBe(6);
    expect(unlimitedOut.result.responseText).toBe('Final architecture report after 6 pull rounds.');

    // Consecutive invalid pull blocks trigger circuit breaker instead of looping indefinitely
    const preparedInvalid = h.taskManager.prepareTask({
      taskDescription: 'Invalid pull circuit breaker',
      taskType: 'debugging',
      repositoryRoot: h.sampleRepo,
      includedFiles: ['src/hop_0.ts'],
      strictIncludedOnly: true,
    });
    h.taskManager.beginSubmission(preparedInvalid.task.id);

    let invalidCalls = 0;
    const invalidClient: PromptExecutorClient = {
      async executePrompt(req, onStarted, onPhase) {
        onStarted?.('Gemini 4 Neon');
        onPhase?.('GENERATING', 'Gemini 4 Neon');
        invalidCalls += 1;
        // Even if the model keeps emitting malformed JSON after FINAL_CONTEXT_ROUND, orchestrator stops cleanly
        return makeResult(req.taskId, '```anti-studio-context-request\n{bad json\n```');
      },
    };

    const invalidOut = await h.orchestrator.executeTask({
      taskId: preparedInvalid.task.id,
      browserClient: invalidClient,
      maxPullRounds: null,
    });
    expect(invalidCalls).toBe(3); // round 0 + 2 invalid corrections (2nd marks FINAL_CONTEXT_ROUND and breaks after next turn)
    expect(invalidOut.pullRounds).toBe(2);
  });

  it('retries transient AI Studio network errors automatically with forceReload and never retries RATE_LIMITED', async () => {
    const h = createTempHarness(path.resolve(process.cwd()));
    cleanups.push(() => {
      h.taskStore.close();
      fs.rmSync(h.tmpDir, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(h.sampleRepo, 'src', 'net.ts'), 'export const net = 1;\n');

    const prepared = h.taskManager.prepareTask({
      taskDescription: 'Analyze net.ts',
      taskType: 'code_review',
      repositoryRoot: h.sampleRepo,
      includedFiles: ['src/net.ts'],
      strictIncludedOnly: true,
    });
    h.taskManager.beginSubmission(prepared.task.id);

    const seenForceReload: Array<boolean | undefined> = [];
    let attempt = 0;
    const flakyClient: PromptExecutorClient = {
      async executePrompt(req, onStarted, onPhase) {
        attempt += 1;
        seenForceReload.push(req.forceReload);
        onStarted?.('Gemini 4 Neon');
        onPhase?.('THINKING', 'Gemini 4 Neon');
        if (attempt === 1) {
          throw new AntiStudioBridgeError(
            'EXTRACTION_FAILED',
            'AI Studio reported an error: Network error, try again.',
            { details: { retryable: true } },
          );
        }
        onPhase?.('GENERATING', 'Gemini 4 Neon');
        return makeResult(req.taskId, 'Recovered analysis result.');
      },
    };

    const recovered = await h.orchestrator.executeTask({
      taskId: prepared.task.id,
      browserClient: flakyClient,
      maxTransientRetries: 2,
      transientRetryBaseDelayMs: 5,
    });
    expect(attempt).toBe(2);
    expect(seenForceReload).toEqual([undefined, true]);
    expect(recovered.result.responseText).toBe('Recovered analysis result.');
    expect(recovered.result.appliedSettings.warnings.some((w) => w.includes('Recovered from transient AI Studio network error after 1 retry'))).toBe(true);

    // Non-retryable RATE_LIMITED error must fail immediately without retry
    const preparedRateLimited = h.taskManager.prepareTask({
      taskDescription: 'Rate limit check',
      taskType: 'general_question',
      repositoryRoot: h.sampleRepo,
      includedFiles: ['src/net.ts'],
      strictIncludedOnly: true,
    });
    h.taskManager.beginSubmission(preparedRateLimited.task.id);

    let rateLimitAttempts = 0;
    const rateLimitedClient: PromptExecutorClient = {
      async executePrompt() {
        rateLimitAttempts += 1;
        throw new AntiStudioBridgeError('RATE_LIMITED', 'HTTP 429 Too Many Requests');
      },
    };

    await expect(
      h.orchestrator.executeTask({
        taskId: preparedRateLimited.task.id,
        browserClient: rateLimitedClient,
        maxTransientRetries: 2,
        transientRetryBaseDelayMs: 5,
      }),
    ).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    expect(rateLimitAttempts).toBe(1);
  });
});
