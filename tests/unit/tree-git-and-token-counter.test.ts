import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ResponseExtractor,
  parseTokenBadgeText,
  parseTokenCounterText,
} from '@anti-studio-bridge/browser';
import { ContextResolver } from '@anti-studio-bridge/context-engine';
import {
  TaskStore,
  buildAnalyticsReport,
  buildPullProtocolPreamble,
  formatPullResponsePrompt,
  parseContextPullRequest,
} from '@anti-studio-bridge/task-engine';
import type { Page } from 'playwright';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGit(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('P2.1: tree & git pull-protocol request kinds', () => {
  it('documents tree and git kinds in protocol preamble and parses valid payloads', () => {
    const preamble = buildPullProtocolPreamble(2);
    expect(preamble).toContain('`tree`');
    expect(preamble).toContain('`git`');
    expect(preamble).toContain('"kind": "tree"');
    expect(preamble).toContain('"kind": "git"');

    const response = [
      '```anti-studio-context-request',
      JSON.stringify({
        reason: 'Inspect directory layout and recent git changes',
        requests: [
          { kind: 'tree', glob: 'src/**', maxEntries: 50 },
          { kind: 'git', mode: 'status' },
          { kind: 'git', mode: 'diff', path: 'src/app.ts' },
          { kind: 'git', mode: 'log', limit: 5 },
        ],
      }),
      '```',
    ].join('\n');

    const parsed = parseContextPullRequest(response);
    expect(parsed.detected).toBe(true);
    expect(parsed.detected && parsed.valid).toBe(true);
    if (parsed.detected && parsed.valid) {
      expect(parsed.request.requests).toHaveLength(4);
      expect(parsed.request.requests[0]).toMatchObject({ kind: 'tree', glob: 'src/**', maxEntries: 50 });
      expect(parsed.request.requests[3]).toMatchObject({ kind: 'git', mode: 'log', limit: 5 });
    }
  });

  it('resolves tree requests with line counts, glob filtering, exclusion filtering, and truncation metadata', () => {
    const repoDir = makeTempDir('asb-tree-');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'a.ts'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'b.ts'), 'export const c = 3;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'docs', 'guide.md'), '# Guide\nLine 2\nLine 3\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, '.env'), 'API_KEY=super-secret\n', 'utf8');

    const resolver = new ContextResolver();
    const batch = resolver.resolveBatch({
      repositoryRoot: repoDir,
      requests: [
        { kind: 'tree', glob: 'src/**', maxEntries: 1 },
        { kind: 'tree' },
      ],
    });

    expect(batch.fulfilledCount).toBe(2);
    const first = batch.items[0]!;
    expect(first.status).toBe('fulfilled');
    expect(first.totalMatches).toBe(2);
    expect(first.shownMatches).toBe(1);
    expect(first.truncated).toBe(true);
    expect(first.content).toContain('src/a.ts (3L)');

    const second = batch.items[1]!;
    expect(second.status).toBe('fulfilled');
    expect(second.content).toContain('docs/guide.md');
    expect(second.content).not.toContain('.env');

    const formatted = formatPullResponsePrompt({
      round: 1,
      maxRounds: 2,
      reason: 'Discover files',
      batch,
      isFinalRound: false,
    });
    expect(formatted).toContain('showing 1 of 2 files (truncated');
  });

  it('resolves git status/diff/log safely with flag-injection, traversal, and secret-filter guards', () => {
    const repoDir = makeTempDir('asb-git-');
    runGit(repoDir, ['init']);
    runGit(repoDir, ['config', 'user.email', 'test@example.com']);
    runGit(repoDir, ['config', 'user.name', 'Test User']);

    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'index.ts'), 'export const v = 1;\n', 'utf8');
    runGit(repoDir, ['add', 'src/index.ts']);
    runGit(repoDir, ['commit', '-m', 'Initial commit']);

    // Modify tracked file with a bearer token that must be redacted in diff output
    fs.writeFileSync(
      path.join(repoDir, 'src', 'index.ts'),
      'export const v = 2;\nconst auth = "Bearer sk-secret-token-1234567890";\n',
      'utf8',
    );
    // Create normal untracked file and secret untracked file
    fs.writeFileSync(path.join(repoDir, 'src', 'new.ts'), 'export const n = true;\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, '.env'), 'SECRET_KEY=do-not-leak\n', 'utf8');

    const resolver = new ContextResolver();
    const batch = resolver.resolveBatch({
      repositoryRoot: repoDir,
      requests: [
        { kind: 'git', mode: 'status' },
        { kind: 'git', mode: 'diff', path: 'src/index.ts' },
        { kind: 'git', mode: 'log', limit: 3 },
        { kind: 'git', mode: 'diff', path: '--output=/tmp/pwned' },
        { kind: 'git', mode: 'log', path: ':(glob)*' },
        { kind: 'git', mode: 'diff', path: '../outside.txt' },
        { kind: 'git', mode: 'diff', path: '.env' },
        { kind: 'git', mode: 'diff', path: '.git/config' },
      ],
    });

    const [statusItem, diffItem, logItem, flagItem, pathspecItem, traversalItem, envItem, gitDirItem] =
      batch.items;

    expect(statusItem?.status).toBe('fulfilled');
    expect(statusItem?.content).toContain('src/index.ts');
    expect(statusItem?.content).toContain('src/new.ts');
    expect(statusItem?.content).not.toContain('.env');
    expect(statusItem?.content).toContain('excluded/sensitive path(s) omitted');

    expect(diffItem?.status).toBe('fulfilled');
    expect(diffItem?.content).toContain('export const v = 2;');
    expect(diffItem?.content).not.toContain('sk-secret-token-1234567890');

    expect(logItem?.status).toBe('fulfilled');
    expect(logItem?.content).toContain('Initial commit');

    expect(flagItem?.status).toBe('denied');
    expect(pathspecItem?.status).toBe('denied');
    expect(traversalItem?.status).toBe('denied');
    expect(envItem?.status).toBe('denied');
    expect(gitDirItem?.status).toBe('denied');
    expect(batch.deniedCount).toBe(5);
  });

  it('returns not_found cleanly when git request targets a non-git directory', () => {
    const nonGitDir = makeTempDir('asb-nongit-');
    fs.writeFileSync(path.join(nonGitDir, 'hello.ts'), 'export const x = 1;\n', 'utf8');

    const resolver = new ContextResolver();
    const batch = resolver.resolveBatch({
      repositoryRoot: nonGitDir,
      requests: [{ kind: 'git', mode: 'status' }],
    });

    expect(batch.items[0]?.status).toBe('not_found');
    expect(batch.items[0]?.note?.toLowerCase()).toContain('not a git repository');
  });
});

describe('P2.1: Live UI token-counter scraping & SQLite calibration telemetry', () => {
  it('parses standard, ratio, label-prefixed, and compact token badges while rejecting false positives', () => {
    expect(parseTokenBadgeText('12,345 tokens')).toBe(12345);
    expect(parseTokenBadgeText('0 tokens')).toBe(0);
    // Must capture numerator (used tokens), NOT denominator (context window limit)
    expect(parseTokenCounterText('12,345 / 1,048,576 tokens')).toEqual({
      actualTokens: 12345,
      maxTokens: 1048576,
      rawText: '12,345 / 1,048,576 tokens',
    });
    expect(parseTokenCounterText('Token count\n4,210 / 1,048,576')).toEqual({
      actualTokens: 4210,
      maxTokens: 1048576,
      rawText: 'Token count 4,210 / 1,048,576',
    });
    expect(parseTokenCounterText('12.5k / 1M')).toEqual({
      actualTokens: 12500,
      maxTokens: 1000000,
      rawText: '12.5k / 1M',
    });
    expect(parseTokenBadgeText('Token count: 8,192')).toBe(8192);

    // False-positive guards
    expect(parseTokenBadgeText('Maximum output tokens: 65536')).toBeNull();
    expect(parseTokenBadgeText('Thinking budget: 8192 tokens')).toBeNull();
    expect(parseTokenBadgeText('Pull Round 1/2')).toBeNull();
    expect(parseTokenBadgeText('2025/05/12')).toBeNull();
  });

  it('scrapes visible badge and polls briefly until post-turn token counter increments', async () => {
    const extractor = new ResponseExtractor();
    let readCalls = 0;

    const mockPage = {
      locator: (selector: string) => ({
        first: () => ({
          isVisible: async () => selector === 'ms-token-count',
          getAttribute: async () => null,
          innerText: async () => {
            readCalls += 1;
            return readCalls === 1 ? '1,000 / 1,048,576' : '2,450 / 1,048,576';
          },
        }),
      }),
      evaluate: async () => null,
    } as unknown as Page;

    const updated = await extractor.waitForUpdatedTokenCount(mockPage, 1000, 400, 30);
    expect(updated).toBe(2450);
    expect(readCalls).toBeGreaterThanOrEqual(2);

    // Absent counter returns null immediately without stalling
    const emptyPage = {
      locator: () => ({
        first: () => ({
          isVisible: async () => false,
          getAttribute: async () => null,
          innerText: async () => '',
        }),
      }),
      evaluate: async () => null,
    } as unknown as Page;

    const started = Date.now();
    const absent = await extractor.waitForUpdatedTokenCount(emptyPage, null, 800, 100);
    expect(absent).toBeNull();
    expect(Date.now() - started).toBeLessThan(200);
  });

  it('stores (estimated_tokens, actual_tokens) in SQLite turn telemetry and surfaces calibration in analytics', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE turn_token_telemetry (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL DEFAULT 0,
        estimated_tokens INTEGER NOT NULL DEFAULT 0,
        actual_tokens INTEGER,
        token_delta INTEGER,
        created_at TEXT NOT NULL
      );
    `);

    const fakeStoreInstance = { db };
    TaskStore.prototype.recordTurnTokenTelemetry.call(fakeStoreInstance as unknown as TaskStore, {
      taskId: 'task-1',
      turnIndex: 0,
      estimatedTokens: 2000,
      actualTokens: 2200,
      tokenDelta: 2200,
    });
    TaskStore.prototype.recordTurnTokenTelemetry.call(fakeStoreInstance as unknown as TaskStore, {
      taskId: 'task-1',
      turnIndex: 1,
      estimatedTokens: 1000,
      actualTokens: 1100,
      tokenDelta: 1100,
    });

    const recorded = TaskStore.prototype.listTurnTokenTelemetry.call(fakeStoreInstance as unknown as TaskStore);
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toMatchObject({
      taskId: 'task-1',
      turnIndex: 1,
      estimatedTokens: 1000,
      actualTokens: 1100,
      tokenDelta: 1100,
    });

    const stubTaskStore = {
      listTelemetry: () => [
        {
          taskId: 'task-1',
          taskType: 'code_generation',
          modelUsed: 'Gemini 2.5 Pro',
          thinkingLevel: 'High',
          status: 'COMPLETED',
          estimatedPromptTokens: 3000,
          actualTokens: 3300,
          tokenDelta: 3300,
          filesBundled: 4,
          filesSliced: 1,
          contextMode: 'tiered',
          pullRounds: 1,
          skeletonFiles: 1,
          fullFiles: 3,
          estimatedTokensSaved: 1500,
          compactResponseChars: 400,
          fullResponseChars: 2400,
          durationMs: 12000,
          errorCode: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      listTurnTokenTelemetry: () => recorded,
    } as unknown as TaskStore;

    const report = buildAnalyticsReport(stubTaskStore);
    expect(report.quotaOptimization.totalActualTokensReported).toBe(3300);
    expect(report.tokenCalibration).toEqual({
      turnSamples: 2,
      liveScrapedSamples: 2,
      totalEstimatedTokens: 3000,
      totalActualTokens: 3300,
      avgActualToEstimatedRatio: 1.1,
      calibrationMultiplier: 1,
      calibrated: false,
    });
    db.close();
  });
});
