import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  BrokerBrowserClient,
  cleanupStaleUnixSocket,
  isUnixSocketEndpoint,
  isWindowsNamedPipe,
  resolveBrokerLockPath,
  resolveBrokerSocketPath,
} from '../../packages/browser/src/index.js';
import {
  VerifyPatchInputSchema,
  resolveAntiStudioPaths,
} from '../../packages/shared/src/index.js';
import {
  SettingsStore,
  TaskArtifactStore,
  TaskManager,
  TaskStore,
} from '../../packages/task-engine/src/index.js';
import {
  buildVerificationRepairDescription,
  executeVerifyPatch,
} from '../../packages/mcp-server/src/tools/patch-tools.js';

const tempDirs: string[] = [];
const openStores: TaskStore[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createIsolatedTaskRuntime() {
  const dataDir = makeTempDir('asb-p31-data-');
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

  return { paths, taskStore, artifactStore, settingsStore, taskManager };
}

function createVerificationFixtureRepo(): { repoDir: string; calcPath: string } {
  const repoDir = makeTempDir('asb-p31-repo-');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  const calcPath = path.join(repoDir, 'src', 'calc.ts');
  fs.writeFileSync(
    calcPath,
    'export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'fail.mjs'),
    "console.error('AssertionError in src/calc.ts:2: expected add(2, 2) to equal 4, received 5');\nprocess.exit(1);\n",
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'pass.mjs'),
    "console.log('1 passed, 0 failed');\n",
    'utf8',
  );
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify(
      {
        name: 'p31-verify-fixture',
        version: '1.0.0',
        scripts: {
          test: 'node fail.mjs',
          pass: 'node pass.mjs',
        },
      },
      null,
      2,
    ),
    'utf8',
  );
  return { repoDir, calcPath };
}

afterEach(() => {
  while (openStores.length > 0) {
    const store = openStores.pop();
    try {
      store?.close();
    } catch {
      // Ignore already-closed store
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('P3.1: Cross-Platform Broker Hygiene (Windows Named-Pipe Parity)', () => {
  it('resolves canonical Windows named-pipe paths with case- and slash-insensitive hashing', () => {
    const pipeA = resolveBrokerSocketPath('C:\\Users\\Dev\\Project\\data\\browser-profile', {
      platform: 'win32',
    });
    const pipeB = resolveBrokerSocketPath('c:/users/dev/project/data/browser-profile', {
      platform: 'win32',
    });

    expect(pipeA).toMatch(/^\\\\\.\\pipe\\anti-studio-bridge-broker-[a-f0-9]{16}$/);
    expect(pipeA).toBe(pipeB);
    expect(isWindowsNamedPipe(pipeA)).toBe(true);
    expect(isUnixSocketEndpoint(pipeA, 'win32')).toBe(false);
    expect(isUnixSocketEndpoint(pipeA, 'darwin')).toBe(false);

    const lockA = resolveBrokerLockPath('C:\\Users\\Dev\\Project\\data\\browser-profile', {
      platform: 'win32',
      tmpDir: 'C:\\Temp',
    });
    const lockB = resolveBrokerLockPath('c:/users/dev/project/data/browser-profile', {
      platform: 'win32',
      tmpDir: 'C:\\Temp',
    });
    expect(lockA).toBe(lockB);
    expect(lockA).toMatch(/^C:\\Temp\\anti-studio-bridge-broker-[a-f0-9]{16}\.lock$/);
  });

  it('resolves compact Unix socket paths safely below the macOS 104-byte sun_path limit', () => {
    const standard = resolveBrokerSocketPath('/Users/dev/project/data/browser-profile', {
      platform: 'darwin',
      tmpDir: '/tmp',
    });
    expect(standard).toMatch(/^\/tmp\/anti-studio-bridge-broker-[a-f0-9]{16}\.sock$/);
    expect(isWindowsNamedPipe(standard)).toBe(false);
    expect(isUnixSocketEndpoint(standard, 'darwin')).toBe(true);

    const veryLongTmp = `/var/folders/${'a'.repeat(85)}/T`;
    const compact = resolveBrokerSocketPath('/Users/dev/project/data/browser-profile', {
      platform: 'darwin',
      tmpDir: veryLongTmp,
    });
    expect(compact.length).toBeLessThanOrEqual(100);
    expect(compact).toMatch(/\.sock$/);
  });

  it('skips filesystem cleanup for Windows named pipes and cleans up stale Unix sockets safely', async () => {
    const winPipe = '\\\\.\\pipe\\anti-studio-bridge-broker-0123456789abcdef';
    expect(await cleanupStaleUnixSocket(winPipe, { platform: 'win32' })).toBe('skipped');
    expect(await cleanupStaleUnixSocket(winPipe, { platform: 'darwin' })).toBe('skipped');

    const dir = makeTempDir('asb-p31-sock-');
    const missingSock = path.join(dir, 'missing.sock');
    expect(await cleanupStaleUnixSocket(missingSock, { platform: 'darwin' })).toBe('absent');

    const staleSock = path.join(dir, 'stale.sock');
    fs.writeFileSync(staleSock, '', 'utf8');
    expect(
      await cleanupStaleUnixSocket(staleSock, {
        platform: 'darwin',
        probe: async () => false,
      }),
    ).toBe('removed');
    expect(fs.existsSync(staleSock)).toBe(false);

    const aliveSock = path.join(dir, 'alive.sock');
    fs.writeFileSync(aliveSock, '', 'utf8');
    expect(
      await cleanupStaleUnixSocket(aliveSock, {
        platform: 'darwin',
        probe: async () => true,
      }),
    ).toBe('alive');
    expect(fs.existsSync(aliveSock)).toBe(true);

    await expect(cleanupStaleUnixSocket(dir, { platform: 'darwin' })).rejects.toThrow(
      /Refusing to remove directory/,
    );
  });

  it('preserves an actively listening Unix socket during stale-socket cleanup', async () => {
    if (process.platform === 'win32') {
      return;
    }
    const liveSock = path.join(
      os.tmpdir(),
      `asb-live-${process.pid}-${Math.random().toString(16).slice(2, 8)}.sock`,
    );
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(liveSock, () => resolve());
    });
    try {
      expect(await cleanupStaleUnixSocket(liveSock)).toBe('alive');
      expect(fs.existsSync(liveSock)).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(liveSock, { force: true });
    }
  });

  it('handles BrokerBrowserClient health checks and close gracefully on a Windows named-pipe endpoint', async () => {
    const profileDir = makeTempDir('asb-p31-profile-');
    const pipePath = resolveBrokerSocketPath(profileDir, { platform: 'win32' });
    const client = new BrokerBrowserClient({ profileDir }, undefined, pipePath);

    expect(client.getSocketPath()).toBe(pipePath);
    const health = await client.getHealthStatus();
    expect(health.browserLaunched).toBe(false);
    expect(health.pageState).toBe('not_launched');
    await expect(client.close()).resolves.toBeUndefined();
  });
});

describe('P3.1: Single-Call verify_patch -> prepare_repair_on_failure', () => {
  it('validates optional task_id and prepare_repair_on_failure fields on VerifyPatchInputSchema', () => {
    const defaults = VerifyPatchInputSchema.parse({ repository_root: '/tmp/repo' });
    expect(defaults.prepare_repair_on_failure).toBe(false);
    expect(defaults.task_id).toBeUndefined();

    const enabled = VerifyPatchInputSchema.parse({
      repository_root: '/tmp/repo',
      task_id: 'task_source_1',
      prepare_repair_on_failure: true,
    });
    expect(enabled.prepare_repair_on_failure).toBe(true);
    expect(enabled.task_id).toBe('task_source_1');
  });

  it('bundles failing tailOutput into a ready-to-submit repair_task_id inheriting previous_task_id and chatUrl without modifying files', async () => {
    const runtime = createIsolatedTaskRuntime();
    const { repoDir, calcPath } = createVerificationFixtureRepo();
    const originalCalcContent = fs.readFileSync(calcPath, 'utf8');
    const threadUrl = 'https://aistudio.google.com/prompts/p31-thread-xyz';

    const sourcePrepared = runtime.taskManager.prepareTask({
      taskDescription: 'Implement add() in src/calc.ts',
      taskType: 'code_generation',
      repositoryRoot: repoDir,
      chatUrl: threadUrl,
    });

    const result = await executeVerifyPatch(runtime, {
      repository_root: repoDir,
      runner: 'npm_test',
      task_id: sourcePrepared.task.id,
      prepare_repair_on_failure: true,
    });

    expect(result.passed).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.tailOutput).toContain('AssertionError in src/calc.ts:2');
    expect(result.repair_task_id).toBeTruthy();
    expect(result.repair_task_id).not.toBe(sourcePrepared.task.id);
    expect(result.repair_warning).toBeUndefined();
    expect(result.repair_task?.status).toBe('READY');
    expect(result.repair_task?.previousTaskId).toBe(sourcePrepared.task.id);
    expect(result.repair_task?.chatUrl).toBe(threadUrl);
    expect(result.repair_task?.continue_session).toBe(true);

    const persistedRepair = runtime.taskStore.getTask(result.repair_task_id!);
    expect(persistedRepair).not.toBeNull();
    expect(persistedRepair?.status).toBe('READY');
    expect(persistedRepair?.previousTaskId).toBe(sourcePrepared.task.id);
    expect(persistedRepair?.chatUrl).toBe(threadUrl);
    expect(persistedRepair?.description).toContain('AssertionError in src/calc.ts:2');
    expect(persistedRepair?.description).toContain(sourcePrepared.task.id);
    expect(runtime.artifactStore.readPrompt(persistedRepair!)).toContain(
      'AssertionError in src/calc.ts:2',
    );

    // Must never modify repository files during verify/repair preparation
    expect(fs.readFileSync(calcPath, 'utf8')).toBe(originalCalcContent);
  });

  it('does not create a repair task when verification passes or prepare_repair_on_failure is false', async () => {
    const runtime = createIsolatedTaskRuntime();
    const { repoDir } = createVerificationFixtureRepo();

    const passedRes = await executeVerifyPatch(runtime, {
      repository_root: repoDir,
      runner: 'npm_script',
      npm_script: 'pass',
      prepare_repair_on_failure: true,
    });
    expect(passedRes.passed).toBe(true);
    expect(passedRes.repair_task_id).toBeUndefined();
    expect(passedRes.repair_task).toBeUndefined();

    const failedNoRepair = await executeVerifyPatch(runtime, {
      repository_root: repoDir,
      runner: 'npm_test',
      prepare_repair_on_failure: false,
    });
    expect(failedNoRepair.passed).toBe(false);
    expect(failedNoRepair.repair_task_id).toBeUndefined();
  });

  it('falls back to a standalone repair task with repair_warning if task_id is not found', async () => {
    const runtime = createIsolatedTaskRuntime();
    const { repoDir } = createVerificationFixtureRepo();

    const res = await executeVerifyPatch(runtime, {
      repository_root: repoDir,
      runner: 'npm_test',
      task_id: 'task_unknown_404',
      prepare_repair_on_failure: true,
    });

    expect(res.passed).toBe(false);
    expect(res.repair_task_id).toBeTruthy();
    expect(res.repair_task?.continue_session).toBe(false);
    expect(res.repair_task?.previousTaskId).toBeUndefined();
    expect(res.repair_warning).toContain('task_unknown_404');

    const desc = buildVerificationRepairDescription(res, null);
    expect(desc).toContain('AssertionError in src/calc.ts:2');
    expect(desc).toContain(`Exit code: ${res.exitCode}`);
  });
});
