import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ContextEngine, type ResolveContextBatchResult } from '@anti-studio-bridge/context-engine';
import type { AntiStudioPaths, GenerationResult } from '@anti-studio-bridge/shared';
import {
  type PromptExecutionRequest,
  type PromptExecutorClient,
  SettingsStore,
  TaskArtifactStore,
  TaskManager,
  TaskOrchestrator,
  TaskStore,
  buildPullProtocolPreamble,
  formatPullResponsePrompt,
  parseContextPullRequest,
} from '@anti-studio-bridge/task-engine';

function makeResult(taskId: string, responseText: string): GenerationResult {
  return {
    taskId,
    modelUsed: 'Gemini 4 Neon',
    thinkingLevel: 'High',
    responseText,
    thinkingText: null,
    durationMs: 120,
    tokenDelta: 250,
    chatUrl: 'https://aistudio.google.com/prompts/1clampTestThread',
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
  };
}

describe('P0.1 Context Pull Protocol & Lightweight Repo Map', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('discloses all hard schema and budget limits in buildPullProtocolPreamble', () => {
    const preamble = buildPullProtocolPreamble(2, {
      maxRoundTokens: 6_000,
      maxTotalPullTokens: 18_000,
    });
    expect(preamble).toContain('Max requests per round: 12');
    expect(preamble).toContain('max 250 lines per request');
    expect(preamble).toContain('"skeleton"` | `"full"`');
    expect(preamble).toContain('1-25 (default 12)');
    expect(preamble).toContain('~6000 est. tokens per round (~18000 est. tokens total across all rounds)');

    const unlimitedPreamble = buildPullProtocolPreamble(null, {
      maxRoundTokens: 20_000,
      maxTotalPullTokens: null,
    });
    expect(unlimitedPreamble).toContain('unlimited rounds available');
    expect(unlimitedPreamble).toContain('~20000 est. tokens per round (unlimited across rounds)');
  });

  it('gracefully clamps >12 context-pull requests instead of failing validation', () => {
    const requests = Array.from({ length: 15 }, (_, idx) => ({
      kind: 'file',
      path: `src/file-${idx + 1}.ts`,
      mode: 'full',
    }));
    const response = [
      '```anti-studio-context-request',
      JSON.stringify({ reason: 'Inspect 15 modules', requests }),
      '```',
    ].join('\n');

    const parsed = parseContextPullRequest(response);
    expect(parsed.detected).toBe(true);
    if (!parsed.detected || !parsed.valid) {
      throw new Error('Expected oversized pull request to clamp cleanly');
    }
    expect(parsed.request.requests).toHaveLength(12);
    expect(parsed.clamped).toBeDefined();
    expect(parsed.clamped?.originalCount).toBe(15);
    expect(parsed.clamped?.keptCount).toBe(12);
    expect(parsed.clamped?.droppedOverflowCount).toBe(3);
    expect(parsed.clamped?.droppedOverflowLabels).toEqual([
      'file `src/file-13.ts` (full)',
      'file `src/file-14.ts` (full)',
      'file `src/file-15.ts` (full)',
    ]);
  });

  it('reports clamping overflow and search/references truncation metadata in delivery prompt', () => {
    const batch: ResolveContextBatchResult = {
      items: [
        {
          request: { kind: 'search', query: 'export ', glob: 'src/**', maxResults: 12 },
          status: 'fulfilled',
          content: Array.from({ length: 12 }, (_, i) => `src/f${i}.ts:1: export const x${i} = ${i};`).join('\n'),
          note: '12 match(es) for "export "',
          estimatedTokens: 120,
        },
        {
          request: { kind: 'references', symbol: 'TargetFn' },
          status: 'fulfilled',
          content: 'src/a.ts:10: TargetFn()\nsrc/b.ts:20: TargetFn()',
          note: '2 reference(s)',
          estimatedTokens: 30,
          shownMatches: 2,
          totalMatches: 9,
          truncated: true,
        },
      ],
      totalEstimatedTokens: 150,
      fulfilledCount: 2,
      deduplicatedCount: 0,
      deniedCount: 0,
      deliveredRecords: [],
      warnings: [],
    };

    const prompt = formatPullResponsePrompt({
      round: 1,
      maxRounds: 2,
      reason: 'Inspect exports and references',
      batch,
      isFinalRound: false,
      clamped: {
        originalCount: 14,
        keptCount: 12,
        droppedOverflowCount: 2,
        droppedOverflowLabels: ['file `src/x.ts` (full)', 'file `src/y.ts` (skeleton)'],
        droppedInvalidCount: 0,
        droppedInvalidErrors: [],
      },
    });

    expect(prompt).toContain('Clamped Request Batch');
    expect(prompt).toContain('Dropped 2 overflow item(s): file `src/x.ts` (full); file `src/y.ts` (skeleton)');
    expect(prompt).toContain('showing 12 of 12+ matches (hit maxResults=12 cap');
    expect(prompt).toContain('showing 2 of 9 matches (truncated');
  });

  it('fulfills first 12 items and completes when TaskOrchestrator receives 14 pull requests', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-p01-orch-'));
    const dataDir = path.join(tmpDir, 'data');
    const sampleRepo = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(sampleRepo, 'src'), { recursive: true });

    const repoRoot = path.resolve(process.cwd());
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
    cleanups.push(() => {
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    for (let i = 1; i <= 14; i++) {
      fs.writeFileSync(path.join(sampleRepo, 'src', `m${i}.ts`), `export const m${i} = ${i};\n`);
    }

    const artifactStore = new TaskArtifactStore(paths);
    const settingsStore = new SettingsStore(paths, taskStore);
    const taskManager = new TaskManager(taskStore, artifactStore, settingsStore, paths.configDir);
    const orchestrator = new TaskOrchestrator(taskStore, artifactStore, settingsStore, taskManager, paths.configDir);

    const prepared = taskManager.prepareTask({
      taskDescription: 'Review m1..m14',
      taskType: 'code_review',
      repositoryRoot: sampleRepo,
      includedFiles: ['src/m1.ts'],
      strictIncludedOnly: true,
    });
    taskManager.beginSubmission(prepared.task.id);

    const calls: PromptExecutionRequest[] = [];
    const mockClient: PromptExecutorClient = {
      async executePrompt(req, onStarted, onPhase) {
        calls.push(req);
        onStarted?.('Gemini 4 Neon');
        onPhase?.('GENERATING', 'Gemini 4 Neon');
        if (calls.length === 1) {
          const oversized = Array.from({ length: 14 }, (_, idx) => ({
            kind: 'file',
            path: `src/m${idx + 1}.ts`,
            mode: 'full',
          }));
          return makeResult(
            req.taskId,
            '```anti-studio-context-request\n' +
              JSON.stringify({ reason: 'Need all 14 modules', requests: oversized }) +
              '\n```',
          );
        }
        return makeResult(req.taskId, 'All modules reviewed.');
      },
    };

    const out = await orchestrator.executeTask({
      taskId: prepared.task.id,
      browserClient: mockClient,
      maxPullRounds: 2,
    });

    expect(out.task.status).toBe('COMPLETED');
    expect(out.pullRounds).toBe(1);
    expect(out.roundsAudit[0]?.requestedCount).toBe(14);
    expect(out.roundsAudit[0]?.droppedOverflowCount).toBe(2);
    // m1 was already bundled (deduplicated), m2..m12 fulfilled = 11 fulfilled
    expect(out.roundsAudit[0]?.fulfilledCount).toBe(11);
    expect(calls[1]?.promptText).toContain('Clamped Request Batch');
    expect(calls[1]?.promptText).toContain('src/m13.ts');
    expect(calls[1]?.promptText).toContain('src/m14.ts');
  });

  it('always attaches lightweight Repo Map when includedFiles is pinned, and omits it when contextMode is none', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-p01-map-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    fs.mkdirSync(path.join(tmpDir, 'src', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'README.md'), '# Demo\nLine 2\nLine 3');
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.ts'), 'export const a = 1;\nexport const b = 2;');
    fs.writeFileSync(path.join(tmpDir, 'src', 'nested', 'util.ts'), 'export function u() { return 1; }');

    const engine = new ContextEngine();
    const pinnedBundle = engine.buildBundle({
      repositoryRoot: tmpDir,
      taskDescription: 'Analyze README only',
      taskType: 'architecture_review',
      includedFiles: ['README.md'],
      strictIncludedOnly: true,
      budgetTokens: 16_000,
      configDir: path.join(path.resolve(process.cwd()), 'config'),
    });

    expect(pinnedBundle.manifest.files).toHaveLength(1);
    expect(pinnedBundle.promptText).toContain('## Repository Map (3 files — path + line count)');
    expect(pinnedBundle.promptText).toContain('README.md (3L)');
    expect(pinnedBundle.promptText).toContain('src/app.ts (2L)');
    expect(pinnedBundle.promptText).toContain('src/nested/util.ts (1L)');

    const noneBundle = engine.buildBundle({
      repositoryRoot: tmpDir,
      taskDescription: 'No context mode',
      taskType: 'general_question',
      includedFiles: ['README.md'],
      strictIncludedOnly: true,
      budgetTokens: 16_000,
      configDir: path.join(path.resolve(process.cwd()), 'config'),
      contextMode: 'none',
    });
    expect(noneBundle.promptText).not.toContain('## Repository Map');
  });
});
