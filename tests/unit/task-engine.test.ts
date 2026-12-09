import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { AntiStudioBridgeError, type AntiStudioPaths } from '@anti-studio-bridge/shared';
import {
  SettingsStore,
  TaskArtifactStore,
  TaskManager,
  TaskStore,
  buildAnalyticsReport,
  computeContextEfficiencyMetrics,
  deleteTaskAndArtifacts,
  pruneOldTasks,
} from '@anti-studio-bridge/task-engine';

function createTempPaths(repoRoot: string): { tmpDir: string; paths: AntiStudioPaths } {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-bridge-test-'));
  const configDir = path.join(repoRoot, 'config');
  const dataDir = path.join(tmpDir, 'data');
  return {
    tmpDir,
    paths: {
      rootDir: repoRoot,
      configDir,
      dataDir,
      tasksDir: path.join(dataDir, 'tasks'),
      resultsDir: path.join(dataDir, 'results'),
      patchesDir: path.join(dataDir, 'patches'),
      browserProfileDir: path.join(dataDir, 'browser-profile'),
      databasePath: path.join(dataDir, 'anti-studio-bridge.db'),
    },
  };
}

describe('task-engine', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('persists tasks, enforces lifecycle transitions, and prevents duplicate submission', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const taskStore = new TaskStore(paths.databasePath);
    const artifactStore = new TaskArtifactStore(paths);
    const settingsStore = new SettingsStore(paths, taskStore);
    const manager = new TaskManager(taskStore, artifactStore, settingsStore);

    cleanups.push(() => {
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const prepared = manager.prepareTask({
      taskDescription: 'Analyze database pooling',
      taskType: 'architecture_review',
    });

    expect(prepared.task.status).toBe('READY');
    expect(fs.existsSync(prepared.task.promptPath)).toBe(true);

    const submitting = manager.beginSubmission(prepared.task.id);
    expect(submitting.status).toBe('SUBMITTING');

    expect(() => manager.beginSubmission(prepared.task.id)).toThrowError(AntiStudioBridgeError);

    manager.markGenerating(prepared.task.id, 'Model A');
    const completed = manager.completeTask(prepared.task.id, {
      taskId: prepared.task.id,
      modelUsed: 'Model A',
      thinkingLevel: 'Medium',
      responseText:
        '# Review\n\nLooks solid.\n\n```diff\n--- a/foo.ts\n+++ b/foo.ts\n@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;\n```\n',
      thinkingText: 'Checking pool limits',
      durationMs: 1200,
      appliedSettings: {
        selectedModel: 'Model A',
        thinkingLevel: 'Medium',
        availableThinkingLevels: ['Low', 'Medium', 'High'],
        systemInstructionsApplied: true,
        toolsApplied: {},
        advancedApplied: {},
        warnings: [],
      },
      extractedAt: new Date().toISOString(),
    });

    expect(completed.status).toBe('COMPLETED');
    expect(completed.resultPath).toBeTruthy();
    expect(completed.patchPath).toBeTruthy();
    expect(fs.existsSync(completed.patchPath!)).toBe(true);

    const compact = artifactStore.readResult(completed, 'compact');
    expect(compact.text).toContain(completed.id);
    expect(compact.text).toContain('# Review');
    expect(compact.text).toContain('Patch:');
    expect(compact.text).toContain('[Unified diff saved to patch file]');

    const full = artifactStore.readResult(completed, 'full');
    expect(full.text).toContain('Checking pool limits');

    // Duplicate task with identical content should be rejected unless forced
    const duplicate = manager.prepareTask({
      taskDescription: 'Analyze database pooling',
      taskType: 'architecture_review',
    });
    expect(() => manager.beginSubmission(duplicate.task.id, false)).toThrowError(AntiStudioBridgeError);
  });

  it('updates runtime settings and resolves built-in system instruction profiles', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const taskStore = new TaskStore(paths.databasePath);
    const settingsStore = new SettingsStore(paths, taskStore);

    cleanups.push(() => {
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const initial = settingsStore.getSettings();
    expect(initial.selectedModel).toBe('auto:best-pro');
    expect(initial.systemProfileId).toBe('senior-software-engineer');

    const updated = settingsStore.updateSettings({
      selectedModel: 'Dynamic Test Model',
      presetName: 'Best Quality',
      systemProfileId: 'code-reviewer',
    });

    expect(updated.selectedModel).toBe('Dynamic Test Model');
    expect(updated.thinkingLevel).toBe('High');
    expect(settingsStore.resolveEffectiveSystemInstructions(updated)).toContain(
      'Principal Code Reviewer',
    );

    // Custom system instruction profile CRUD + built-in protection
    const customProfile = settingsStore.createSystemProfile({
      id: 'ts-architect',
      name: 'TS Architect',
      description: 'TypeScript specialist',
      instructions: 'Focus on strict TypeScript types.',
    });
    expect(customProfile.builtIn).toBe(false);
    settingsStore.updateSystemProfile('ts-architect', {
      instructions: 'Focus on strict TypeScript types and zero any.',
    });
    expect(settingsStore.getSystemProfile('ts-architect')?.instructions).toContain('zero any');
    expect(settingsStore.getSystemProfile('implementation-engineer')?.instructions).toContain('```json edit block');
    expect(() => settingsStore.deleteSystemProfile('code-reviewer')).toThrowError(AntiStudioBridgeError);
    expect(settingsStore.deleteSystemProfile('ts-architect')).toEqual({ deletedId: 'ts-architect' });

    // Custom preset CRUD + apply + built-in protection
    const savedPreset = settingsStore.savePreset({
      name: 'Deep Research',
      description: 'Search + URL context',
      thinkingLevel: 'Extra High',
      tools: { googleSearchGrounding: true, urlContext: true },
      advanced: { maxOutputTokens: 16384 },
    });
    expect(savedPreset.builtIn).toBe(false);
    const applied = settingsStore.applyPreset('Deep Research');
    expect(applied.thinkingLevel).toBe('Extra High');
    expect(applied.tools.googleSearchGrounding).toBe(true);
    expect(applied.advanced.maxOutputTokens).toBe(16384);
    expect(() => settingsStore.deletePreset('Balanced')).toThrowError(AntiStudioBridgeError);
    settingsStore.deletePreset('Deep Research');
    expect(settingsStore.getSettings().presetName).toBe('Custom');
  });

  it('reconciles orphaned SUBMITTING/GENERATING tasks to FAILED on store restart', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const store1 = new TaskStore(paths.databasePath);
    const artifacts = new TaskArtifactStore(paths);
    const settings = new SettingsStore(paths, store1);
    const manager = new TaskManager(store1, artifacts, settings);

    const prepared = manager.prepareTask({
      taskDescription: 'Simulate crash while generating',
      taskType: 'debugging',
    });
    manager.beginSubmission(prepared.task.id);
    manager.markGenerating(prepared.task.id, 'Model A');
    store1.close();

    // Opening a new TaskStore simulates server restart
    const store2 = new TaskStore(paths.databasePath);
    try {
      const reconciled = store2.getTaskOrThrow(prepared.task.id);
      expect(reconciled.status).toBe('FAILED');
      expect(reconciled.error?.code).toBe('SERVER_RESTARTED');
    } finally {
      store2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('records telemetry, builds analytics report, and prunes/deletes tasks cleanly', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const taskStore = new TaskStore(paths.databasePath);
    const artifactStore = new TaskArtifactStore(paths);
    const settingsStore = new SettingsStore(paths, taskStore);
    const manager = new TaskManager(taskStore, artifactStore, settingsStore);

    cleanups.push(() => {
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const p1 = manager.prepareTask({
      taskDescription: 'Analyze module A',
      taskType: 'code_review',
    });
    manager.beginSubmission(p1.task.id);
    manager.completeTask(p1.task.id, {
      taskId: p1.task.id,
      modelUsed: 'Model X',
      thinkingLevel: 'High',
      responseText: 'Long review body '.repeat(120),
      thinkingText: null,
      durationMs: 2500,
      actualTokens: 110308,
      tokenDelta: 14692,
      appliedSettings: {
        selectedModel: 'Model X',
        thinkingLevel: 'High',
        availableThinkingLevels: ['Low', 'High'],
        systemInstructionsApplied: true,
        toolsApplied: {},
        advancedApplied: {},
        warnings: [],
      },
      extractedAt: new Date().toISOString(),
    });

    const compact = artifactStore.readResult(taskStore.getTaskOrThrow(p1.task.id), 'compact');
    expect(compact.text).toContain('Tokens (AI Studio): 110,308 (+14,692 this turn)');

    const report = buildAnalyticsReport(taskStore);
    expect(report.totalTasks).toBe(1);
    expect(report.byStatus['COMPLETED']).toBe(1);
    expect(report.byModel[0]?.model).toBe('Model X');
    expect(report.quotaOptimization.totalEstimatedPromptTokensOffloaded).toBeGreaterThan(0);
    expect(report.quotaOptimization.totalActualTokensReported).toBe(110308);
    expect(report.quotaOptimization.totalTokenDeltaOffloaded).toBe(14692);

    const dryPrune = pruneOldTasks(taskStore, paths, {
      olderThanDays: 0,
      keepRecent: 0,
      dryRun: true,
    });
    expect(dryPrune.candidateTaskIds).toContain(p1.task.id);
    expect(dryPrune.deletedCount).toBe(0);

    const del = deleteTaskAndArtifacts(taskStore, paths, p1.task.id);
    expect(del.deleted).toBe(true);
    expect(taskStore.getTask(p1.task.id)).toBeNull();
  });

  it('backfills legacy tasks into task_telemetry and confines readContextManifest within tasksDir', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const store1 = new TaskStore(paths.databasePath);
    const artifacts = new TaskArtifactStore(paths);
    const settings = new SettingsStore(paths, store1);
    const manager = new TaskManager(store1, artifacts, settings);

    const prepared = manager.prepareTask({
      taskDescription: 'Legacy task backfill test',
      taskType: 'code_review',
    });

    // Simulate legacy pre-Phase-9 DB state where task_telemetry had no row for this task
    store1.close();
    const rawDb = new DatabaseSync(paths.databasePath);
    rawDb.prepare('DELETE FROM task_telemetry WHERE task_id = ?').run(prepared.task.id);
    rawDb.close();

    // Reopening TaskStore migrates and backfills missing telemetry rows automatically
    const store2 = new TaskStore(paths.databasePath);
    try {
      const report = buildAnalyticsReport(store2);
      expect(report.totalTasks).toBe(1);
      expect(report.byStatus['READY']).toBe(1);
      expect(report.byTaskType['code_review']).toBe(1);

      const loaded = store2.getTaskOrThrow(prepared.task.id);
      const manifestJson = JSON.parse(artifacts.readContextManifest(loaded)) as { files: unknown[] };
      expect(Array.isArray(manifestJson.files)).toBe(true);

      const escapedTask = {
        ...loaded,
        contextManifestPath: path.resolve(paths.tasksDir, '../../package.json'),
      };
      expect(() => artifacts.readContextManifest(escapedTask)).toThrowError(AntiStudioBridgeError);
    } finally {
      store2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('parses ANTI_STUDIO_HEADLESS and ANTI_STUDIO_BROWSER_IDLE_TIMEOUT_MS environment overrides', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const taskStore = new TaskStore(paths.databasePath);
    const prevHeadless = process.env['ANTI_STUDIO_HEADLESS'];
    const prevIdle = process.env['ANTI_STUDIO_BROWSER_IDLE_TIMEOUT_MS'];

    try {
      process.env['ANTI_STUDIO_HEADLESS'] = '1';
      process.env['ANTI_STUDIO_BROWSER_IDLE_TIMEOUT_MS'] = '45000';
      const settings = new SettingsStore(paths, taskStore);
      const defaults = settings.getDefaults();
      expect(defaults.headless).toBe(true);
      expect(defaults.browserIdleTimeoutMs).toBe(45_000);

      process.env['ANTI_STUDIO_HEADLESS'] = 'false';
      expect(settings.getDefaults().headless).toBe(false);

      // Verify JSON edit conversion + smart compact summary
      const prepared = new TaskManager(taskStore, new TaskArtifactStore(paths), settings).prepareTask({
        taskDescription: 'Update README.md',
        taskType: 'code_generation',
        repositoryRoot: repoRoot,
        includedFiles: ['README.md'],
        strictIncludedOnly: true,
      });
      const firstLine = fs.readFileSync(path.join(repoRoot, 'README.md'), 'utf8').split('\n')[0]!;
      const manager = new TaskManager(taskStore, new TaskArtifactStore(paths), settings);
      manager.beginSubmission(prepared.task.id, true);
      const thinkingTask = manager.markThinking(prepared.task.id, 'Gemini 4 Neon');
      expect(thinkingTask.status).toBe('THINKING');
      const generatingTask = manager.markGenerating(prepared.task.id, 'Gemini 4 Neon');
      expect(generatingTask.status).toBe('GENERATING');
      const completed = manager.completeTask(prepared.task.id, {
        taskId: prepared.task.id,
        modelUsed: 'Gemini 4 Neon',
        thinkingLevel: 'High',
        responseText: [
          '```json',
          JSON.stringify({
            summary: 'Add subtitle to README',
            files: [
              {
                path: 'README.md',
                mode: 'edit',
                edits: [{ target: firstLine, replacement: `${firstLine}\n` }],
              },
            ],
          }),
          '```',
        ].join('\n'),
        thinkingText: null,
        durationMs: 1200,
        appliedSettings: {
          selectedModel: 'Gemini 4 Neon',
          thinkingLevel: 'High',
          availableThinkingLevels: ['Medium', 'High'],
          systemInstructionsApplied: true,
          toolsApplied: {},
          advancedApplied: {},
          warnings: [],
        },
        extractedAt: new Date().toISOString(),
      });
      expect(completed.patchPath).toBeTruthy();
      const compact = new TaskArtifactStore(paths).readResult(completed, 'compact');
      expect(compact.text).toContain('Summary: Add subtitle to README');
      expect(compact.text).toContain('Patch Files:');
      expect(compact.text).toContain('README.md [modify]');
    } finally {
      if (prevHeadless === undefined) {
        delete process.env['ANTI_STUDIO_HEADLESS'];
      } else {
        process.env['ANTI_STUDIO_HEADLESS'] = prevHeadless;
      }
      if (prevIdle === undefined) {
        delete process.env['ANTI_STUDIO_BROWSER_IDLE_TIMEOUT_MS'];
      } else {
        process.env['ANTI_STUDIO_BROWSER_IDLE_TIMEOUT_MS'] = prevIdle;
      }
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('stages image attachments into data/tasks/<id>/attachments and supports image-only tasks', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const taskStore = new TaskStore(paths.databasePath);
    const artifactStore = new TaskArtifactStore(paths);
    const settingsStore = new SettingsStore(paths, taskStore);
    const manager = new TaskManager(taskStore, artifactStore, settingsStore);

    cleanups.push(() => {
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const imgPath = path.join(tmpDir, 'screenshot.png');
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // Image + text
    const both = manager.prepareTask({
      taskDescription: 'Explain this UI screenshot',
      taskType: 'general_question',
      attachments: [imgPath],
    });
    expect(both.task.attachments).toHaveLength(1);
    expect(both.task.attachments[0]).toContain(path.join(paths.tasksDir, both.task.id, 'attachments'));
    expect(fs.existsSync(both.task.attachments[0]!)).toBe(true);

    // Image only (empty taskDescription)
    const imageOnly = manager.prepareTask({
      taskDescription: '',
      taskType: 'general_question',
      attachments: [imgPath],
    });
    expect(imageOnly.task.attachments).toHaveLength(1);
    expect(artifactStore.readPrompt(imageOnly.task)).toBe('');
    expect(imageOnly.task.title).toContain('1 attachment');

    // Delete cleans up staged attachment directory
    const del = deleteTaskAndArtifacts(taskStore, paths, both.task.id);
    expect(del.deleted).toBe(true);
    expect(fs.existsSync(both.task.attachments[0]!)).toBe(false);

    // Validation errors
    expect(() =>
      manager.prepareTask({ taskDescription: '   ', taskType: 'general_question' }),
    ).toThrowError(AntiStudioBridgeError);

    const badExt = path.join(tmpDir, 'notes.txt');
    fs.writeFileSync(badExt, 'hello');
    expect(() =>
      manager.prepareTask({
        taskDescription: 'Check file',
        taskType: 'general_question',
        attachments: [badExt],
      }),
    ).toThrowError(AntiStudioBridgeError);

    expect(() =>
      manager.prepareTask({
        taskDescription: 'Missing file',
        taskType: 'general_question',
        attachments: [path.join(tmpDir, 'missing.png')],
      }),
    ).toThrowError(AntiStudioBridgeError);
  });

  it('persists chatUrl on completion and inherits it in follow-up tasks via previousTaskId', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const taskStore = new TaskStore(paths.databasePath);
    const artifactStore = new TaskArtifactStore(paths);
    const settingsStore = new SettingsStore(paths, taskStore);
    const manager = new TaskManager(taskStore, artifactStore, settingsStore);

    cleanups.push(() => {
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const first = manager.prepareTask({
      taskDescription: 'Perform RCA on crash',
      taskType: 'debugging',
    });
    expect(first.task.previousTaskId).toBeNull();
    expect(first.task.chatUrl).toBeNull();

    manager.beginSubmission(first.task.id);
    const chatUrl = 'https://aistudio.google.com/prompts/1abcDEF234';
    const completed = manager.completeTask(first.task.id, {
      taskId: first.task.id,
      modelUsed: 'Model X',
      thinkingLevel: 'High',
      responseText: 'RCA findings...',
      thinkingText: null,
      durationMs: 1200,
      chatUrl,
      appliedSettings: {
        selectedModel: 'Model X',
        thinkingLevel: 'High',
        availableThinkingLevels: ['Low', 'High'],
        systemInstructionsApplied: true,
        toolsApplied: {},
        advancedApplied: {},
        warnings: [],
      },
      extractedAt: new Date().toISOString(),
    });
    expect(completed.chatUrl).toBe(chatUrl);

    const followUp = manager.prepareTask({
      taskDescription: 'Now generate the fix',
      taskType: 'feature_implementation',
      previousTaskId: first.task.id,
    });
    expect(followUp.task.previousTaskId).toBe(first.task.id);
    expect(followUp.task.chatUrl).toBe(chatUrl);
  });

  it('skips unchanged files without repo padding across multi-turn chains (delta and none modes)', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const sampleRepo = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(sampleRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(sampleRepo, 'src', 'a.ts'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(sampleRepo, 'src', 'b.ts'), 'export const b = 2;\n');

    const taskStore = new TaskStore(paths.databasePath);
    const artifactStore = new TaskArtifactStore(paths);
    const settingsStore = new SettingsStore(paths, taskStore);
    const manager = new TaskManager(taskStore, artifactStore, settingsStore);

    cleanups.push(() => {
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // Turn 1: only a.ts explicitly included with strictIncludedOnly
    const t1 = manager.prepareTask({
      taskDescription: 'Inspect a.ts',
      taskType: 'debugging',
      repositoryRoot: sampleRepo,
      includedFiles: ['src/a.ts'],
      strictIncludedOnly: true,
    });
    expect(t1.manifest.files.map((f) => f.relativePath)).toEqual(['src/a.ts']);

    // Turn 2: auto (delta) with same repoRoot and no changes -> 0 files (must NOT pad b.ts)
    const t2 = manager.prepareTask({
      taskDescription: 'Give me the fix for a.ts',
      taskType: 'feature_implementation',
      repositoryRoot: sampleRepo,
      previousTaskId: t1.task.id,
    });
    expect(t2.manifest.files).toHaveLength(0);

    // Turn 3: chained off t2 -> cumulative hashes still remember a.ts from t1 -> 0 files
    const t3 = manager.prepareTask({
      taskDescription: 'Now add a test for that fix',
      taskType: 'testing',
      repositoryRoot: sampleRepo,
      previousTaskId: t2.task.id,
    });
    expect(t3.manifest.files).toHaveLength(0);

    // Explicit contextMode: 'none' skips repo bundling even without previousTaskId
    const promptOnly = manager.prepareTask({
      taskDescription: 'Just answer a question',
      taskType: 'general_question',
      repositoryRoot: sampleRepo,
      contextMode: 'none',
    });
    expect(promptOnly.manifest.files).toHaveLength(0);
  });

  it('upgrades skeleton on Turn 1 to full content on Turn 2 via ThreadContextLedger', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const sampleRepo = path.join(tmpDir, 'repo-skeleton');
    fs.mkdirSync(path.join(sampleRepo, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(sampleRepo, 'src', 'service.ts'),
      [
        'export class BillingService {',
        '  public calculateInvoice(amount: number): number {',
        '    const secretFormula = amount * 1.18 + 42;',
        '    return Math.round(secretFormula);',
        '  }',
        '}',
      ].join('\n'),
    );

    const taskStore = new TaskStore(paths.databasePath);
    const artifactStore = new TaskArtifactStore(paths);
    const settingsStore = new SettingsStore(paths, taskStore);
    const manager = new TaskManager(taskStore, artifactStore, settingsStore);

    cleanups.push(() => {
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // Turn 1: deliver src/service.ts as skeleton only
    const t1 = manager.prepareTask({
      taskDescription: 'Review BillingService architecture',
      taskType: 'architecture_review',
      repositoryRoot: sampleRepo,
      includedFiles: ['src/service.ts'],
      strictIncludedOnly: true,
      fileFidelityOverrides: new Map([['src/service.ts', 'skeleton']]),
    });
    const p1 = artifactStore.readPrompt(t1.task);
    expect(p1).toContain('[SKELETON]');
    expect(p1).not.toContain('secretFormula');
    const ledgerAfterT1 = taskStore.getThreadLedger(t1.task.id);
    expect(ledgerAfterT1.get('src/service.ts')?.fidelity).toBe('skeleton');
    expect(ledgerAfterT1.get('src/service.ts')?.intervals).toEqual([]);

    // Turn 2: explicitly include src/service.ts to upgrade skeleton -> full despite unchanged hash
    const t2 = manager.prepareTask({
      taskDescription: 'Now inspect calculateInvoice implementation in BillingService',
      taskType: 'debugging',
      repositoryRoot: sampleRepo,
      previousTaskId: t1.task.id,
      includedFiles: ['src/service.ts'],
      strictIncludedOnly: true,
    });
    expect(t2.manifest.files.map((f) => f.relativePath)).toEqual(['src/service.ts']);
    const p2 = artifactStore.readPrompt(t2.task);
    expect(p2).toContain('secretFormula');
    const ledgerAfterT2 = taskStore.getThreadLedger(t1.task.id);
    expect(ledgerAfterT2.get('src/service.ts')?.fidelity).toBe('full');
    expect(ledgerAfterT2.get('src/service.ts')?.snapshotText).toContain('secretFormula');
  });

  it('emits a compact unified diff delta on Turn 2 for a 3-line edit to a 400-line file and falls back on heavy rewrites', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const sampleRepo = path.join(tmpDir, 'repo-diff-delta');
    fs.mkdirSync(path.join(sampleRepo, 'src'), { recursive: true });
    const bigFilePath = path.join(sampleRepo, 'src', 'large.ts');
    const initialLines = Array.from(
      { length: 400 },
      (_, idx) => `export const value_${idx + 1} = ${idx + 1};`,
    );
    fs.writeFileSync(bigFilePath, `${initialLines.join('\n')}\n`);

    const taskStore = new TaskStore(paths.databasePath);
    const artifactStore = new TaskArtifactStore(paths);
    const settingsStore = new SettingsStore(paths, taskStore);
    const manager = new TaskManager(taskStore, artifactStore, settingsStore);

    cleanups.push(() => {
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // Turn 1: full 400-line file
    const t1 = manager.prepareTask({
      taskDescription: 'Analyze large.ts constants',
      taskType: 'code_review',
      repositoryRoot: sampleRepo,
      includedFiles: ['src/large.ts'],
      strictIncludedOnly: true,
      sliceLargeFiles: false,
    });
    expect(t1.manifest.files).toHaveLength(1);
    const ledger1 = taskStore.getThreadLedger(t1.task.id);
    expect(ledger1.get('src/large.ts')?.fidelity).toBe('full');
    expect(ledger1.get('src/large.ts')?.snapshotText).toBeTruthy();

    // Edit 3 lines around line 200
    const editedLines = [...initialLines];
    editedLines[198] = 'export const value_199 = 9999;';
    editedLines[199] = 'export const value_200 = 8888;';
    editedLines[200] = 'export const value_201 = 7777;';
    fs.writeFileSync(bigFilePath, `${editedLines.join('\n')}\n`);

    // Turn 2: delta mode emits unified diff instead of re-sending 400 lines
    const t2 = manager.prepareTask({
      taskDescription: 'Re-check updated values',
      taskType: 'code_review',
      repositoryRoot: sampleRepo,
      previousTaskId: t1.task.id,
    });
    expect(t2.manifest.files).toHaveLength(1);
    expect(t2.manifest.files[0]?.reason).toContain('unified diff delta +3/-3');
    const p2 = artifactStore.readPrompt(t2.task);
    expect(p2).toContain('```diff');
    expect(p2).toContain('--- a/src/large.ts');
    expect(p2).toContain('+export const value_200 = 8888;');
    expect(p2).not.toContain('export const value_1 = 1;');
    expect(t2.manifest.estimatedTokens).toBeLessThan(Math.floor(t1.manifest.estimatedTokens * 0.25));

    const t2Telemetry = taskStore.listTelemetry().find((r) => r.taskId === t2.task.id);
    expect(t2Telemetry?.estimatedTokensSaved).toBeGreaterThan(0);

    // Turn 3: heavy rewrite (>50% lines changed) falls back to full content instead of oversized diff
    const rewrittenLines = Array.from(
      { length: 400 },
      (_, idx) => `export const rewritten_metric_${idx + 1} = ${(idx + 1) * 10};`,
    );
    fs.writeFileSync(bigFilePath, `${rewrittenLines.join('\n')}\n`);
    const t3 = manager.prepareTask({
      taskDescription: 'Review rewritten file',
      taskType: 'code_review',
      repositoryRoot: sampleRepo,
      previousTaskId: t2.task.id,
      sliceLargeFiles: false,
    });
    const p3 = artifactStore.readPrompt(t3.task);
    expect(p3).not.toContain('unified diff delta');
    expect(p3).toContain('rewritten_metric_1');
  });

  it('skips already-sent intervals on unchanged sliced files and prunes orphaned ledger rows', () => {
    const repoRoot = path.resolve(process.cwd());
    const { tmpDir, paths } = createTempPaths(repoRoot);
    const sampleRepo = path.join(tmpDir, 'repo-intervals');
    fs.mkdirSync(path.join(sampleRepo, 'src'), { recursive: true });

    const filler = (prefix: string, count: number): string[] =>
      Array.from({ length: count }, (_, i) => `  const ${prefix}_${i} = ${i};`);

    const multiContent = [
      'export function alphaLedgerSync(input: string): string {',
      ...filler('ledgerStep', 120),
      '  return `${input}:${ledgerStep_0}`;',
      '}',
      '',
      'export function betaCacheEvict(input: string): string {',
      ...filler('cacheStep', 120),
      '  return `${input}:${cacheStep_0}`;',
      '}',
      '',
      'export function gammaAuditSweep(input: string): string {',
      ...filler('auditStep', 120),
      '  return `${input}:${auditStep_0}`;',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(sampleRepo, 'src', 'multi.ts'), `${multiContent}\n`);

    const taskStore = new TaskStore(paths.databasePath);
    const artifactStore = new TaskArtifactStore(paths);
    const settingsStore = new SettingsStore(paths, taskStore);
    const manager = new TaskManager(taskStore, artifactStore, settingsStore);

    cleanups.push(() => {
      taskStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    // Turn 1: non-explicit sliced bundle focusing strictly on alphaLedgerSync
    const t1 = manager.prepareTask({
      taskDescription: 'Inspect alphaLedgerSync bug',
      taskType: 'debugging',
      repositoryRoot: sampleRepo,
      sliceLargeFiles: true,
    });
    expect(t1.manifest.files[0]?.sliced).toBe(true);
    const ledger1 = taskStore.getThreadLedger(t1.task.id);
    const entry1 = ledger1.get('src/multi.ts');
    expect(entry1?.fidelity).toBe('sliced');
    expect(entry1?.intervals.length).toBeGreaterThan(0);

    // Turn 2a: requesting the same alphaLedgerSync slice skips all unchanged intervals (0 files re-sent)
    const t2Same = manager.prepareTask({
      taskDescription: 'Re-verify alphaLedgerSync',
      taskType: 'debugging',
      repositoryRoot: sampleRepo,
      previousTaskId: t1.task.id,
      includedFiles: ['src/multi.ts'],
      contextMode: 'delta',
      sliceLargeFiles: true,
    });
    expect(t2Same.manifest.files).toHaveLength(0);

    // Turn 2b: requesting unseen betaCacheEvict delivers only betaCacheEvict and skips alphaLedgerSync
    const t2New = manager.prepareTask({
      taskDescription: 'Now inspect betaCacheEvict',
      taskType: 'debugging',
      repositoryRoot: sampleRepo,
      previousTaskId: t1.task.id,
      includedFiles: ['src/multi.ts'],
      contextMode: 'delta',
      sliceLargeFiles: true,
    });
    expect(t2New.manifest.files).toHaveLength(1);
    const p2New = artifactStore.readPrompt(t2New.task);
    expect(p2New).toContain('betaCacheEvict');
    expect(p2New).not.toContain('ledgerStep_50');
    expect(p2New).toContain('already sent in prior turn');

    // Deleting all tasks in the thread prunes orphaned ledger rows cleanly
    deleteTaskAndArtifacts(taskStore, paths, t2Same.task.id);
    deleteTaskAndArtifacts(taskStore, paths, t2New.task.id);
    deleteTaskAndArtifacts(taskStore, paths, t1.task.id);
    expect(taskStore.getThreadLedger(t1.task.id).size).toBe(0);
    expect(taskStore.pruneOrphanedLedgerRows()).toBe(0);
  });
});
