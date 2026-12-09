import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ErrorCode } from '@anti-studio-bridge/shared';

export type BrokerMethod =
  | 'ping'
  | 'launchForAuth'
  | 'getHealthStatus'
  | 'listModels'
  | 'verifySelectors'
  | 'discoverRunSettings'
  | 'applySettingsLive'
  | 'executePrompt'
  | 'close';

export interface BrokerRequest {
  id: string;
  method: BrokerMethod;
  params?: Record<string, unknown>;
}

export type BrokerMessage =
  | {
      id: string;
      type: 'started';
      selectedModel: string | null;
    }
  | {
      id: string;
      type: 'phase';
      phase: 'THINKING' | 'GENERATING';
      selectedModel: string | null;
    }
  | {
      id: string;
      type: 'result';
      result: unknown;
    }
  | {
      id: string;
      type: 'error';
      error: {
        code: ErrorCode;
        message: string;
        details?: Record<string, unknown>;
        remediation?: string;
      };
    };

export interface BrokerPathOptions {
  platform?: NodeJS.Platform;
  tmpDir?: string;
}

export type StaleSocketCleanupResult = 'skipped' | 'absent' | 'alive' | 'removed';

const MAX_UNIX_SOCKET_PATH_LENGTH = 100;

export function isWindowsNamedPipe(socketPath: string): boolean {
  return /^\\\\[.?]\\pipe\\/i.test(socketPath);
}

export function isUnixSocketEndpoint(
  socketPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return platform !== 'win32' && !isWindowsNamedPipe(socketPath);
}

export function hashProfileDir(
  profileDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized =
    platform === 'win32'
      ? path.win32.resolve(profileDir).toLowerCase()
      : platform === process.platform
        ? path.resolve(profileDir)
        : path.posix.resolve(profileDir);
  return crypto
    .createHash('sha256')
    .update(normalized)
    .digest('hex')
    .slice(0, 16);
}

/**
 * Returns a short user-scoped IPC endpoint path:
 * - Windows: named pipe (`\\.\pipe\anti-studio-bridge-broker-<hash>`)
 * - macOS/Linux: Unix domain socket path kept below the 104-byte macOS sun_path limit.
 */
export function resolveBrokerSocketPath(
  profileDir: string,
  options?: BrokerPathOptions,
): string {
  const platform = options?.platform ?? process.platform;
  const hash = hashProfileDir(profileDir, platform);
  if (platform === 'win32') {
    return `\\\\.\\pipe\\anti-studio-bridge-broker-${hash}`;
  }
  const baseDir = options?.tmpDir ?? os.tmpdir();
  const joinFn = platform === process.platform ? path.join : path.posix.join;
  const candidate = joinFn(baseDir, `anti-studio-bridge-broker-${hash}.sock`);
  if (candidate.length <= MAX_UNIX_SOCKET_PATH_LENGTH) {
    return candidate;
  }
  const compact = joinFn(baseDir, `asb-${hash}.sock`);
  if (compact.length <= MAX_UNIX_SOCKET_PATH_LENGTH) {
    return compact;
  }
  return path.posix.join('/tmp', `asb-${hash}.sock`);
}

export function resolveBrokerLockPath(
  profileDir: string,
  options?: BrokerPathOptions,
): string {
  const platform = options?.platform ?? process.platform;
  const hash = hashProfileDir(profileDir, platform);
  const baseDir = options?.tmpDir ?? os.tmpdir();
  const joinFn =
    platform === 'win32'
      ? path.win32.join
      : platform === process.platform
        ? path.join
        : path.posix.join;
  return joinFn(baseDir, `anti-studio-bridge-broker-${hash}.lock`);
}

export function probeSocketAlive(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = net.createConnection(socketPath);
    let settled = false;
    const finish = (alive: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

export async function cleanupStaleUnixSocket(
  socketPath: string,
  options?: {
    platform?: NodeJS.Platform;
    probe?: (targetPath: string) => Promise<boolean>;
  },
): Promise<StaleSocketCleanupResult> {
  if (!isUnixSocketEndpoint(socketPath, options?.platform)) {
    return 'skipped';
  }
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(socketPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 'absent';
    }
    throw err;
  }
  if (stat.isDirectory()) {
    throw new Error(`Refusing to remove directory at broker socket path: ${socketPath}`);
  }
  const probe = options?.probe ?? probeSocketAlive;
  if (await probe(socketPath)) {
    return 'alive';
  }
  try {
    fs.rmSync(socketPath, { force: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
  }
  return 'removed';
}
