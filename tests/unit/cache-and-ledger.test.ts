import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ContextEngine,
  FILE_METADATA_EXTRACTOR_VERSION,
} from '@anti-studio-bridge/context-engine';
import type { AntiStudioPaths, GenerationResult } from '@anti-studio-bridge/shared';
import {
  type PromptExecutionRequest,
  type PromptExecutorClient,
  SettingsStore,
  TaskArtifactStore,
  TaskManager,
  TaskOrchestrator,
  TaskStore,
} from '@anti-studio-bridge/task-engine';

function createHarness(repoRoot: string) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-p13-test-'));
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

function makeResult(taskId: string, responseText: string, chatUrl: string): GenerationResult {
  return {
    taskId,
    modelUsed: 'Gemini 2.5 Pro',
    thinkingLevel: 'High',
    responseText,
    thinkingText: null,
    durationMs: 120,
    tokenDelta: 200,
    chatUrl,
    appliedSettings: {
      selectedModel: 'Gemini 2.5 Pro',
      thinkingLevel: 'High',
      availableThinkingLevels: ['Low', 'Medium', 'High'],
      systemInstructionsApplied: true,
      toolsApplied: {},
      advancedApplied: {},
      warnings: [],
    },
    extractedAt: new Date().toISOString(),
  };
}

describe('P1.3 Persistent SQLite AST/Scan Cache & ThreadContextLedger Hardening', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('persists file AST/outline/skeleton/secret metadata in SQLite and reuses via fast stat() across restarts', () => {
    const h = createHarness(path.resolve(process.cwd()));
    cleanups.push(() => {
      fs.rmSync(h.tmpDir, { recursive: true, force: true });
    });

    const aPath = path.join(h.sampleRepo, 'src', 'a.ts');
    const bPath = path.join(h.sampleRepo, 'src', 'b.ts');
    const secretPath = path.join(h.sampleRepo, 'src', 'inline-pem.txt');
    fs.writeFileSync(aPath, 'import { helper } from "./b.js";\nexport function runA() { return helper(); }\n');
    fs.writeFileSync(bPath, 'export function helper() { return 42; }\n');
    const pemHeader = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
    const pemFooter = ['-----END', 'PRIVATE KEY-----'].join(' ');
    fs.writeFileSync(secretPath, `${pemHeader}\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n${pemFooter}\n`);

    const engine = new ContextEngine();
    // Run 1: cold cache -> parses all files and records secret-file verdict
    const run1 = engine.buildBundle({
      repositoryRoot: h.sampleRepo,
      taskDescription: 'Inspect runA and helper',
      taskType: 'code_review',
      budgetTokens: 16_000,
      configDir: h.paths.configDir,
      fileCache: h.taskStore,
    });
    expect(run1.cacheStats?.hits).toBe(0);
    expect(run1.cacheStats?.misses).toBe(3); // a.ts, b.ts, and secret file

    const cachedA = h.taskStore.getCachedFileMetadataByStat({
      repoRoot: h.sampleRepo,
      relativePath: 'src/a.ts',
      mtimeMs: fs.statSync(aPath).mtimeMs,
      byteSize: fs.statSync(aPath).size,
      extractorVersion: FILE_METADATA_EXTRACTOR_VERSION,
    });
    expect(cachedA).not.toBeNull();
    expect(cachedA?.imports).toContain('./b.js');
    expect(cachedA?.exportedSymbols).toContain('runA');
    expect(cachedA?.skeletonText).toContain('[SKELETON] src/a.ts');
    expect(cachedA?.estimatedTokens).toBeGreaterThan(0);
    expect(cachedA?.hasSecretContent).toBe(false);

    const cachedSecret = h.taskStore.getCachedFileMetadataByStat({
      repoRoot: h.sampleRepo,
      relativePath: 'src/inline-pem.txt',
      mtimeMs: fs.statSync(secretPath).mtimeMs,
      byteSize: fs.statSync(secretPath).size,
      extractorVersion: FILE_METADATA_EXTRACTOR_VERSION,
    });
    expect(cachedSecret?.hasSecretContent).toBe(true);

    // Close and reopen TaskStore to prove SQLite persistence across restarts
    h.taskStore.close();
    const reopenedStore = new TaskStore(h.paths.databasePath);
    cleanups.push(() => reopenedStore.close());

    // Run 2: warm persistent cache -> all non-secret files hit cache (0 misses!)
    const run2 = engine.buildBundle({
      repositoryRoot: h.sampleRepo,
      taskDescription: 'Inspect runA and helper again',
      taskType: 'code_review',
      budgetTokens: 16_000,
      configDir: h.paths.configDir,
      fileCache: reopenedStore,
    });
    expect(run2.cacheStats?.hits).toBe(2);
    expect(run2.cacheStats?.misses).toBe(0);

    // Modify b.ts -> only b.ts misses cache, a.ts still hits!
    const updatedB = 'export function helper() { return 999; }\nexport const extra = true;\n';
    fs.writeFileSync(bPath, updatedB);
    const futureTime = new Date(Date.now() + 5_000);
    fs.utimesSync(bPath, futureTime, futureTime);

    const run3 = engine.buildBundle({
      repositoryRoot: h.sampleRepo,
      taskDescription: 'Inspect updated helper',
      taskType: 'code_review',
      budgetTokens: 16_000,
      configDir: h.paths.configDir,
      fileCache: reopenedStore,
    });
    expect(run3.cacheStats?.hits).toBe(1);
    expect(run3.cacheStats?.misses).toBe(1);

    const refreshedB = reopenedStore.getCachedFileMetadataByStat({
      repoRoot: h.sampleRepo,
      relativePath: 'src/b.ts',
      mtimeMs: fs.statSync(bPath).mtimeMs,
      byteSize: fs.statSync(bPath).size,
      extractorVersion: FILE_METADATA_EXTRACTOR_VERSION,
    });
    expect(refreshedB?.exportedSymbols).toContain('extra');
  });

  it('records FETCHING_CONTEXT pull-round items in ThreadContextLedger and deduplicates follow-ups via explicit chatUrl', async () => {
    const h = createHarness(path.resolve(process.cwd()));
    cleanups.push(() => {
      h.taskStore.close();
      fs.rmSync(h.tmpDir, { recursive: true, force: true });
    });

    const makeBillingSource = (tax: number): string =>
      [
        `export const TAX = ${tax};`,
        'export function calc(n: number) { return n * TAX; }',
        ...Array.from({ length: 22 }, (_, i) => `export const TIER_RATE_${i + 1} = ${(i + 1) * 10};`),
      ].join('\n') + '\n';

    fs.writeFileSync(path.join(h.sampleRepo, 'src', 'entry.ts'), 'export const entry = 1;\n');
    fs.writeFileSync(path.join(h.sampleRepo, 'src', 'billing.ts'), makeBillingSource(0.2));
    const longLines = Array.from({ length: 80 }, (_, idx) => `export const row_${idx + 1} = ${idx + 1};`);
    fs.writeFileSync(path.join(h.sampleRepo, 'src', 'ledger-slice.ts'), `${longLines.join('\n')}\n`);

    const chatUrl = 'https://aistudio.google.com/prompts/1ledgerChatKey999';

    // Task 1 starts with only src/entry.ts; during FETCHING_CONTEXT it pulls billing.ts (full) and ledger-slice.ts (L10-L30)
    const t1 = h.taskManager.prepareTask({
      taskDescription: 'Audit billing calculations',
      taskType: 'code_review',
      repositoryRoot: h.sampleRepo,
      includedFiles: ['src/entry.ts'],
      strictIncludedOnly: true,
    });
    h.taskManager.beginSubmission(t1.task.id);

    const calls: PromptExecutionRequest[] = [];
    const mockClient: PromptExecutorClient = {
      async executePrompt(req, onStarted, onPhase) {
        calls.push(req);
        onStarted?.('Gemini 2.5 Pro');
        onPhase?.('GENERATING', 'Gemini 2.5 Pro');
        if (calls.length === 1) {
          return makeResult(
            req.taskId,
            [
              '```anti-studio-context-request',
              JSON.stringify({
                reason: 'Pull billing.ts and slice of ledger-slice.ts',
                requests: [
                  { kind: 'file', path: 'src/billing.ts', mode: 'full' },
                  { kind: 'lines', path: 'src/ledger-slice.ts', startLine: 10, endLine: 30 },
                ],
              }),
              '```',
            ].join('\n'),
            chatUrl,
          );
        }
        return makeResult(req.taskId, 'Billing audit complete.', chatUrl);
      },
    };

    const out = await h.orchestrator.executeTask({
      taskId: t1.task.id,
      browserClient: mockClient,
      maxPullRounds: 2,
    });
    expect(out.pullRounds).toBe(1);
    expect(out.task.chatUrl).toBe(chatUrl);

    // Verify ledger indexed by chatUrl contains both initial and pulled files with exact fidelity & intervals
    const ledgerByUrl = h.taskStore.getThreadLedgerByChatUrl(`${chatUrl}?utm=ignored`);
    expect(ledgerByUrl.get('src/entry.ts')?.fidelity).toBe('full');
    expect(ledgerByUrl.get('src/billing.ts')?.fidelity).toBe('full');
    expect(ledgerByUrl.get('src/billing.ts')?.contentSha256).toHaveLength(64);
    expect(ledgerByUrl.get('src/ledger-slice.ts')?.fidelity).toBe('sliced');
    expect(ledgerByUrl.get('src/ledger-slice.ts')?.intervals).toEqual([[10, 30]]);

    // Follow-up Task 2 resumes ONLY via explicit chatUrl (NO previousTaskId!) -> skips unchanged entry.ts & pulled billing.ts
    const t2ByChatUrl = h.taskManager.prepareTask({
      taskDescription: 'Generate fix based on billing.ts',
      taskType: 'code_generation',
      repositoryRoot: h.sampleRepo,
      chatUrl,
      includedFiles: ['src/entry.ts', 'src/billing.ts'],
      strictIncludedOnly: true,
    });
    expect(t2ByChatUrl.manifest.files).toHaveLength(0);
    expect(t2ByChatUrl.task.chatUrl).toBe(chatUrl);

    // Edit billing.ts by 1 line -> follow-up by chatUrl emits a compact diff delta using snapshot recorded during pull!
    fs.writeFileSync(path.join(h.sampleRepo, 'src', 'billing.ts'), makeBillingSource(0.25));
    const t3Delta = h.taskManager.prepareTask({
      taskDescription: 'Verify updated TAX in billing.ts',
      taskType: 'code_review',
      repositoryRoot: h.sampleRepo,
      chatUrl,
    });
    expect(t3Delta.manifest.files.map((f) => f.relativePath)).toEqual(['src/billing.ts']);
    const p3 = h.artifactStore.readPrompt(t3Delta.task);
    expect(p3).toContain('```diff');
    expect(p3).toContain('+export const TAX = 0.25;');
  });
});
