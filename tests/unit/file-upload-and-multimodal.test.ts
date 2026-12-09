import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AntiStudioPaths,
  DefaultsConfigSchema,
  type GenerationResult,
  PrepareTaskInputSchema,
} from '@anti-studio-bridge/shared';
import {
  DEFAULT_CONTEXT_UPLOAD_THRESHOLD_TOKENS,
  type PromptExecutionRequest,
  type PromptExecutorClient,
  SettingsStore,
  TaskArtifactStore,
  TaskManager,
  TaskOrchestrator,
  TaskStore,
} from '@anti-studio-bridge/task-engine';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createHarness() {
  const root = makeTempDir('asb-p22-');
  const dataDir = path.join(root, 'data');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(configDir, { recursive: true });
  const paths: AntiStudioPaths = {
    rootDir: root,
    configDir,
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
  const taskManager = new TaskManager(taskStore, artifactStore, settingsStore, configDir);
  const orchestrator = new TaskOrchestrator(taskStore, artifactStore, settingsStore, taskManager, configDir);
  return { root, paths, taskStore, artifactStore, settingsStore, taskManager, orchestrator };
}

function makeResult(taskId: string, responseText = 'Done.'): GenerationResult {
  return {
    taskId,
    modelUsed: 'Gemini 2.5 Pro',
    thinkingLevel: 'High',
    responseText,
    thinkingText: null,
    durationMs: 120,
    appliedSettings: {
      selectedModel: 'Gemini 2.5 Pro',
      thinkingLevel: 'High',
      availableThinkingLevels: ['Low', 'Medium', 'High'],
      systemInstructionsApplied: true,
      toolsApplied: { urlContext: true },
      advancedApplied: {},
      warnings: [],
    },
    extractedAt: new Date().toISOString(),
    actualTokens: 1200,
    tokenDelta: 1200,
    chatUrl: 'https://aistudio.google.com/prompts/test-chat',
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('P2.2: Schemas for multimodal attachments, reference_urls, and upload threshold', () => {
  it('accepts legacy string attachments, structured { path, media_resolution } attachments, and HTTP(S) reference_urls', () => {
    const parsed = PrepareTaskInputSchema.parse({
      task_description: 'Review UI screenshot and API docs',
      attachments: [
        'screenshots/home.png',
        { path: 'docs/spec.pdf', media_resolution: 'High' },
      ],
      reference_urls: ['https://example.com/api-spec', 'http://localhost:8080/docs'],
      context_upload_threshold_tokens: 40_000,
    });

    expect(parsed.attachments).toHaveLength(2);
    expect(parsed.reference_urls).toEqual([
      'https://example.com/api-spec',
      'http://localhost:8080/docs',
    ]);
    expect(parsed.context_upload_threshold_tokens).toBe(40_000);
  });

  it('rejects non-HTTP(S) reference_urls and defaults contextUploadThresholdTokens to 35000', () => {
    const bad = PrepareTaskInputSchema.safeParse({
      task_description: 'Check file url',
      reference_urls: ['file:///etc/passwd'],
    });
    expect(bad.success).toBe(false);

    const defaults = DefaultsConfigSchema.parse({
      aiStudioUrl: 'https://aistudio.google.com/prompts/new_chat',
      headless: false,
      navigationTimeoutMs: 45_000,
      actionTimeoutMs: 15_000,
      generationTimeoutMs: 600_000,
      defaultContextBudgetTokens: 64_000,
      selectedModel: 'auto:best-pro',
      selectedPreset: 'Best Quality',
      selectedSystemProfileId: 'senior-software-engineer',
      thinkingLevel: 'High',
    });
    expect(defaults.contextUploadThresholdTokens).toBe(DEFAULT_CONTEXT_UPLOAD_THRESHOLD_TOKENS);
    expect(defaults.contextUploadThresholdTokens).toBe(35_000);
  });
});

describe('P2.2: File-upload context bundling (>35k tokens)', () => {
  it('writes context-bundle.md and attaches it when bundled prompt exceeds 35k estimated tokens', () => {
    const { root, taskStore, artifactStore, taskManager } = createHarness();
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    // ~160,000 chars => ~40,000 est. tokens (> 35,000 default threshold)
    const hugeLine = 'export const payload = "' + 'x'.repeat(180) + '";\n';
    fs.writeFileSync(path.join(repoDir, 'src', 'huge.ts'), hugeLine.repeat(850), 'utf8');

    const prepared = taskManager.prepareTask({
      repositoryRoot: repoDir,
      taskType: 'code_review',
      taskDescription: 'Audit src/huge.ts for performance issues',
      contextMode: 'full',
      sliceLargeFiles: false,
      contextBudget: 80_000,
    });

    expect(prepared.manifest.estimatedTokens).toBeGreaterThan(35_000);
    expect(prepared.task.contextBundlePath).toBeTruthy();
    expect(path.basename(prepared.task.contextBundlePath!)).toBe('context-bundle.md');
    expect(fs.existsSync(prepared.task.contextBundlePath!)).toBe(true);
    expect(prepared.task.attachments).toContain(prepared.task.contextBundlePath!);

    const bundleContent = fs.readFileSync(prepared.task.contextBundlePath!, 'utf8');
    expect(bundleContent.length).toBeGreaterThan(140_000);
    expect(bundleContent).toContain('export const payload =');

    // Textarea prompt should stay compact and point to context-bundle.md
    const coverPrompt = artifactStore.readPrompt(prepared.task);
    expect(coverPrompt.length).toBeLessThan(2_000);
    expect(coverPrompt).toContain('context-bundle.md');
    expect(coverPrompt).toContain('Audit src/huge.ts for performance issues');

    taskStore.close();
  });

  it('keeps prompt inline when below upload threshold and supports orchestrator-level spill fallback', async () => {
    const { root, taskStore, artifactStore, taskManager, orchestrator } = createHarness();
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src', 'small.ts'),
      'export function add(a: number, b: number) { return a + b; }\n'.repeat(20),
      'utf8',
    );

    const prepared = taskManager.prepareTask({
      repositoryRoot: repoDir,
      taskType: 'code_review',
      taskDescription: 'Review add helper',
      contextMode: 'full',
    });
    expect(prepared.task.contextBundlePath).toBeNull();
    expect(prepared.task.attachments).toEqual([]);

    // Trigger orchestrator-level threshold spill with a low runtime threshold
    const captured: PromptExecutionRequest[] = [];
    const fakeClient: PromptExecutorClient = {
      executePrompt: async (req) => {
        captured.push(req);
        return makeResult(req.taskId, 'Looks good.');
      },
    };

    taskManager.beginSubmission(prepared.task.id);
    await orchestrator.executeTask({
      taskId: prepared.task.id,
      browserClient: fakeClient,
      maxPullRounds: 1,
      contextUploadThresholdTokens: 100,
    });

    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(req.attachments?.some((p) => path.basename(p) === 'context-bundle.md')).toBe(true);
    const bundlePath = req.attachments!.find((p) => path.basename(p) === 'context-bundle.md')!;
    expect(fs.existsSync(bundlePath)).toBe(true);
    expect(req.promptText).toContain('context-bundle.md');
    expect(req.promptText).toContain('## On-Demand Context Pull Protocol');
    expect(artifactStore.readPrompt(prepared.task).length).toBeGreaterThan(0);

    taskStore.close();
  });
});

describe('P2.2: Multimodal attachments & reference_urls wiring', () => {
  it('validates safe attachment paths, rejects traversal/secrets/unsupported formats, and propagates media_resolution & urlContext', async () => {
    const { root, taskStore, artifactStore, taskManager, orchestrator } = createHarness();
    const repoDir = path.join(root, 'repo');
    fs.mkdirSync(path.join(repoDir, 'assets'), { recursive: true });
    const pngPath = path.join(repoDir, 'assets', 'mockup.png');
    const pdfPath = path.join(repoDir, 'assets', 'design.pdf');
    const envPath = path.join(repoDir, '.env');
    const exePath = path.join(repoDir, 'assets', 'tool.exe');
    const outsidePath = path.join(root, 'outside.png');

    fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(pdfPath, Buffer.from('%PDF-1.4\n'));
    fs.writeFileSync(envPath, 'SECRET=123\n', 'utf8');
    fs.writeFileSync(exePath, 'MZ', 'utf8');
    fs.writeFileSync(outsidePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

    // Path traversal relative to repositoryRoot is rejected
    expect(() =>
      taskManager.prepareTask({
        repositoryRoot: repoDir,
        taskType: 'general_question',
        taskDescription: 'Check outside file',
        attachments: [{ path: '../outside.png' }],
      }),
    ).toThrow();

    // Secret file blocked
    expect(() =>
      taskManager.prepareTask({
        repositoryRoot: repoDir,
        taskType: 'general_question',
        taskDescription: 'Check env file',
        attachments: [{ path: '.env' }],
      }),
    ).toThrow(/secret|credential/i);

    // Unsupported format blocked
    expect(() =>
      taskManager.prepareTask({
        repositoryRoot: repoDir,
        taskType: 'general_question',
        taskDescription: 'Check exe',
        attachments: [{ path: 'assets/tool.exe' }],
      }),
    ).toThrow(/unsupported/i);

    // Valid multimodal attachments + reference_urls
    const prepared = taskManager.prepareTask({
      repositoryRoot: repoDir,
      taskType: 'architecture_review',
      taskDescription: 'Compare mockup with the online RFC',
      contextMode: 'none',
      attachments: [
        { path: 'assets/mockup.png', media_resolution: 'High' },
        { path: pdfPath, media_resolution: 'Low' },
      ],
      referenceUrls: ['https://example.com/rfc-123', 'https://docs.example.com/guide'],
    });

    expect(prepared.task.attachments).toHaveLength(2);
    expect(prepared.task.mediaResolution).toBe('High');
    expect(prepared.task.referenceUrls).toEqual([
      'https://example.com/rfc-123',
      'https://docs.example.com/guide',
    ]);
    expect(prepared.manifest.warnings.some((w) => w.includes('Multiple attachment media_resolution'))).toBe(
      true,
    );

    const storedPrompt = artifactStore.readPrompt(prepared.task);
    expect(storedPrompt).toContain('## Reference URLs');
    expect(storedPrompt).toContain('- https://example.com/rfc-123');
    expect(storedPrompt).toContain('- https://docs.example.com/guide');

    // Verify persisted in SQLite on reload
    const reloaded = taskStore.getTaskOrThrow(prepared.task.id);
    expect(reloaded.referenceUrls).toEqual([
      'https://example.com/rfc-123',
      'https://docs.example.com/guide',
    ]);
    expect(reloaded.mediaResolution).toBe('High');

    // Verify orchestrator auto-enables urlContext tool and forwards mediaResolution + attachments
    const captured: PromptExecutionRequest[] = [];
    const fakeClient: PromptExecutorClient = {
      executePrompt: async (req) => {
        captured.push(req);
        return makeResult(req.taskId, 'Architecture looks solid.');
      },
    };

    taskManager.beginSubmission(prepared.task.id);
    await orchestrator.executeTask({
      taskId: prepared.task.id,
      browserClient: fakeClient,
      maxPullRounds: 0,
    });

    expect(captured).toHaveLength(1);
    const req = captured[0]!;
    expect(req.tools?.urlContext).toBe(true);
    expect(req.advanced?.mediaResolution).toBe('High');
    expect(req.referenceUrls).toEqual([
      'https://example.com/rfc-123',
      'https://docs.example.com/guide',
    ]);
    expect(req.attachments).toHaveLength(2);

    taskStore.close();
  });
});
