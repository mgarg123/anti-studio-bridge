import crypto from 'node:crypto';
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

export function hashProfileDir(profileDir: string): string {
  return crypto
    .createHash('sha256')
    .update(path.resolve(profileDir))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Returns a short user-scoped IPC endpoint path (well below macOS 104-byte sun_path limit).
 */
export function resolveBrokerSocketPath(profileDir: string): string {
  const hash = hashProfileDir(profileDir);
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\anti-studio-bridge-broker-${hash}`;
  }
  return path.join(os.tmpdir(), `anti-studio-bridge-broker-${hash}.sock`);
}

export function resolveBrokerLockPath(profileDir: string): string {
  const hash = hashProfileDir(profileDir);
  return path.join(os.tmpdir(), `anti-studio-bridge-broker-${hash}.lock`);
}
