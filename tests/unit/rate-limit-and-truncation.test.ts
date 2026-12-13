import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attachRateLimitResponseObserver,
  classifyAiStudioBannerError,
  detectFinishReasonText,
  isRateLimitText,
  parseCooldownHintMs,
} from '@anti-studio-bridge/browser';
import {
  type AntiStudioPaths,
  type GenerationResult,
  AntiStudioBridgeError,
} from '@anti-studio-bridge/shared';
import {
  type PromptExecutionRequest,
  type PromptExecutorClient,
  SettingsStore,
  TaskArtifactStore,
  TaskManager,
  TaskOrchestrator,
  TaskStore,
  buildContinuationPrompt,
  detectOutputTruncation,
  stitchContinuationChunks,
} from '@anti-studio-bridge/task-engine';

function makeResult(
  taskId: string,
  responseText: string,
  overrides?: Partial<GenerationResult>,
): GenerationResult {
  return {
    taskId,
    modelUsed: 'Gemini 2.5 Pro',
    thinkingLevel: 'High',
    responseText,
    thinkingText: null,
    durationMs: 150,
    tokenDelta: 300,
    chatUrl: 'https://aistudio.google.com/prompts/1truncTestThread',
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
    ...overrides,
  };
}

describe('P0.3 Rate-limit detection & truncation auto-continue stitching', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('classifies AI Studio rate-limit banners with cooldown hints distinctly from generic errors', () => {
    expect(isRateLimitText("You've reached your rate limit. Please try again in 45 seconds.")).toBe(true);
    expect(isRateLimitText('HTTP 429 Too Many Requests')).toBe(true);
    expect(isRateLimitText('Something went wrong on the server')).toBe(false);

    const bannerErr = classifyAiStudioBannerError(
      "You've reached your daily usage limit. Please try again in 2 minutes.",
    );
    expect(bannerErr).toBeInstanceOf(AntiStudioBridgeError);
    expect(bannerErr?.code).toBe('RATE_LIMITED');
    expect(bannerErr?.details?.['retryAfterMs']).toBe(120_000);
    expect(bannerErr?.details?.['cooldownSeconds']).toBe(120);
    expect(bannerErr?.remediation).toContain('120s');

    const headerCooldown = parseCooldownHintMs(null, '35');
    expect(headerCooldown).toEqual({ retryAfterMs: 35_000, source: 'header' });

    const genericErr = classifyAiStudioBannerError('Something went wrong while loading prompt');
    expect(genericErr?.code).toBe('EXTRACTION_FAILED');

    const networkErr = classifyAiStudioBannerError('error\nNetwork error, try again.\nclose');
    expect(networkErr?.code).toBe('EXTRACTION_FAILED');
    expect(networkErr?.message).toBe('AI Studio reported an error: Network error, try again.');
    expect(networkErr?.details?.['retryable']).toBe(true);

    // Safety/recitation/max-token finish banners should not be misclassified as fatal generic errors
    expect(classifyAiStudioBannerError('Response was blocked due to safety filters')).toBeNull();
    expect(detectFinishReasonText('Response was blocked due to safety filters')).toBe('SAFETY');
    expect(detectFinishReasonText('Stopped due to recitation check')).toBe('RECITATION');
    expect(detectFinishReasonText('Reached the maximum output length')).toBe('MAX_TOKENS');
  });

  it('captures passive HTTP 429 responses via Playwright page listener and detaches cleanly', () => {
    const emitter = new EventEmitter();
    const mockPage = {
      on: (event: string, listener: (...args: unknown[]) => void) => emitter.on(event, listener),
      off: (event: string, listener: (...args: unknown[]) => void) => emitter.off(event, listener),
    } as unknown as Page;

    const observer = attachRateLimitResponseObserver(mockPage);

    // Non-429 responses are ignored
    emitter.emit('response', {
      status: () => 200,
      headers: () => ({}),
      url: () => 'https://aistudio.google.com/api/generate?key=secret',
    });
    expect(observer.state.error).toBeNull();

    // HTTP 429 is classified as RATE_LIMITED with Retry-After and sanitized URL
    emitter.emit('response', {
      status: () => 429,
      headers: () => ({ 'retry-after': '42' }),
      url: () => 'https://aistudio.google.com/api/generate?token=should_strip',
    });
    expect(observer.state.error?.code).toBe('RATE_LIMITED');
    expect(observer.state.httpStatus).toBe(429);
    expect(observer.state.retryAfterMs).toBe(42_000);
    expect(observer.state.endpointUrl).toBe('https://aistudio.google.com/api/generate');
    expect(observer.state.error?.details?.['endpointUrl']).not.toContain('should_strip');

    observer.dispose();
    expect(emitter.listenerCount('response')).toBe(0);
  });

  it('detects mid-diff and mid-JSON truncation and stitches overlapping or re-fenced chunks cleanly', () => {
    const truncatedDiff = [
      'Here is the fix:',
      '```diff',
      '--- a/src/math.ts',
      '+++ b/src/math.ts',
      '@@ -1,2 +1,2 @@',
      '-export const val = 1;',
    ].join('\n');

    const diffDetection = detectOutputTruncation(truncatedDiff);
    expect(diffDetection.truncated).toBe(true);
    expect(diffDetection.reason).toBe('unclosed_diff_fence');
    expect(diffDetection.openFenceLanguage).toBe('diff');

    const prompt = buildContinuationPrompt(truncatedDiff, diffDetection);
    expect(prompt).toContain('Continue verbatim from: ');
    expect(prompt).toContain('-export const val = 1;');

    // Model re-opens ```diff and echoes overlapping suffix line
    const diffContinuation = [
      '```diff',
      '-export const val = 1;',
      '+export const val = 2;',
      '```',
    ].join('\n');
    const stitchedDiff = stitchContinuationChunks(
      truncatedDiff,
      diffContinuation,
      diffDetection.openFenceLanguage,
    );
    expect(stitchedDiff).toBe(
      [
        'Here is the fix:',
        '```diff',
        '--- a/src/math.ts',
        '+++ b/src/math.ts',
        '@@ -1,2 +1,2 @@',
        '-export const val = 1;',
        '+export const val = 2;',
        '```',
      ].join('\n'),
    );
    expect(detectOutputTruncation(stitchedDiff).truncated).toBe(false);

    // Mid-token JSON truncation stitching
    const truncatedJson = '```json\n{"summary":"ok","files":[{"path":"a.ts","mode":"edit","edits":[{"tar';
    const jsonDetection = detectOutputTruncation(truncatedJson);
    expect(jsonDetection.truncated).toBe(true);
    expect(jsonDetection.reason).toBe('unclosed_json_fence');

    const stitchedJson = stitchContinuationChunks(
      truncatedJson,
      'get":"old","replacement":"new"}]}]}\n```',
      jsonDetection.openFenceLanguage,
    );
    expect(detectOutputTruncation(stitchedJson).truncated).toBe(false);
    const parsedJson = JSON.parse(stitchedJson.replace(/^```json\n|\n```$/g, ''));
    expect(parsedJson.files[0].edits[0]).toEqual({ target: 'old', replacement: 'new' });

    // Safety/recitation stops must NOT trigger continuation
    expect(detectOutputTruncation(truncatedDiff, 'SAFETY').truncated).toBe(false);
    expect(detectOutputTruncation(truncatedDiff, 'RECITATION').truncated).toBe(false);
    expect(detectOutputTruncation('Complete response without fences.', 'MAX_TOKENS').truncated).toBe(true);
  });

  it('automatically issues a verbatim continuation turn in TaskOrchestrator and stitches a complete diff', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-p03-orch-'));
    const dataDir = path.join(tmpDir, 'data');
    const sampleRepo = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(sampleRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(sampleRepo, 'src', 'app.ts'), 'export const version = 1;\n');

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

    const artifactStore = new TaskArtifactStore(paths);
    const settingsStore = new SettingsStore(paths, taskStore);
    const taskManager = new TaskManager(taskStore, artifactStore, settingsStore, paths.configDir);
    const orchestrator = new TaskOrchestrator(taskStore, artifactStore, settingsStore, taskManager, paths.configDir);

    const prepared = taskManager.prepareTask({
      taskDescription: 'Bump version to 2',
      taskType: 'code_generation',
      repositoryRoot: sampleRepo,
      includedFiles: ['src/app.ts'],
      strictIncludedOnly: true,
    });
    taskManager.beginSubmission(prepared.task.id);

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
              '```diff',
              '--- a/src/app.ts',
              '+++ b/src/app.ts',
              '@@ -1,1 +1,1 @@',
              '-export const version = 1;',
            ].join('\n'),
            { finishReason: 'MAX_TOKENS' },
          );
        }
        return makeResult(
          req.taskId,
          ['+export const version = 2;', '```'].join('\n'),
          { finishReason: 'STOP' },
        );
      },
    };

    const out = await orchestrator.executeTask({
      taskId: prepared.task.id,
      browserClient: mockClient,
      maxPullRounds: 2,
      maxContinuationTurns: 2,
    });

    expect(calls).toHaveLength(2);
    expect(calls[1]?.newChat).toBe(false);
    expect(calls[1]?.targetChatUrl).toBe('https://aistudio.google.com/prompts/1truncTestThread');
    expect(calls[1]?.promptText).toContain('Continue verbatim from:');
    expect(out.task.status).toBe('COMPLETED');
    expect(out.result.continuationCount).toBe(1);
    expect(out.result.responseText).toContain('-export const version = 1;\n+export const version = 2;\n```');
    expect(out.task.patchPath && fs.existsSync(out.task.patchPath)).toBe(true);
  });
});
