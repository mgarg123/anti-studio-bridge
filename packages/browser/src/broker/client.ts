import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type AdvancedRunSettings,
  type AppliedBrowserSettings,
  type BrowserHealthStatus,
  type DiscoveredModel,
  type DiscoveredRunSettings,
  type GenerationResult,
  AntiStudioBridgeError,
  type ThinkingLevel,
  type ToolToggles,
  createLogger,
} from '@anti-studio-bridge/shared';
import {
  type AiStudioBrowserClient,
  AiStudioClient,
  type ExecutePromptRequest,
  type SelectorHealthReport,
} from '../ai-studio/client.js';
import {
  type BrowserSessionOptions,
  resolveChromeExecutable,
} from '../session/profile-manager.js';
import {
  type BrokerMessage,
  type BrokerMethod,
  cleanupStaleUnixSocket,
  isUnixSocketEndpoint,
  isWindowsNamedPipe,
  resolveBrokerLockPath,
  resolveBrokerSocketPath,
} from './protocol.js';

const logger = createLogger('browser:broker-client');

export class BrokerBrowserClient implements AiStudioBrowserClient {
  private readonly socketPath: string;
  private readonly lockPath: string;
  private readonly daemonEntryPath: string;
  private busy = false;

  constructor(
    private readonly sessionOptions: BrowserSessionOptions,
    private readonly aiStudioUrl?: string,
    socketPathOverride?: string,
  ) {
    this.socketPath = socketPathOverride ?? resolveBrokerSocketPath(sessionOptions.profileDir);
    this.lockPath = resolveBrokerLockPath(sessionOptions.profileDir);
    this.daemonEntryPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      'daemon.js',
    );
  }

  public isBusy(): boolean {
    return this.busy;
  }

  public isHeadless(): boolean {
    return this.sessionOptions.headless ?? false;
  }

  public getIdleTimeoutMs(): number {
    return this.sessionOptions.idleTimeoutMs ?? 120_000;
  }

  public getSocketPath(): string {
    return this.socketPath;
  }

  public getLockPath(): string {
    return this.lockPath;
  }

  public async launchForAuth(options?: { forceHeaded?: boolean }): Promise<BrowserHealthStatus> {
    return this.callBroker<BrowserHealthStatus>('launchForAuth', options ?? {});
  }

  private notLaunchedHealthStatus(): BrowserHealthStatus {
    return {
      browserLaunched: false,
      chromeExecutablePath: resolveChromeExecutable(this.sessionOptions.chromeExecutablePath),
      profileDir: this.sessionOptions.profileDir,
      currentUrl: null,
      authState: 'unknown',
      pageState: 'not_launched',
      selectedModel: null,
      availableThinkingLevels: [],
    };
  }

  public async getHealthStatus(): Promise<BrowserHealthStatus> {
    if (isUnixSocketEndpoint(this.socketPath) && !fs.existsSync(this.socketPath)) {
      return this.notLaunchedHealthStatus();
    }

    try {
      return await this.callBroker<BrowserHealthStatus>('getHealthStatus', {}, { spawnIfMissing: false });
    } catch {
      if (isUnixSocketEndpoint(this.socketPath)) {
        await cleanupStaleUnixSocket(this.socketPath).catch(() => undefined);
      }
      return this.notLaunchedHealthStatus();
    }
  }

  public async listModels(): Promise<DiscoveredModel[]> {
    return this.callBroker<DiscoveredModel[]>('listModels');
  }

  public async verifySelectors(): Promise<SelectorHealthReport> {
    return this.callBroker<SelectorHealthReport>('verifySelectors');
  }

  public async discoverRunSettings(requestedModel?: string): Promise<DiscoveredRunSettings> {
    return this.callBroker<DiscoveredRunSettings>('discoverRunSettings', {
      ...(requestedModel ? { model: requestedModel } : {}),
    });
  }

  public async applySettingsLive(request: {
    requestedModel: string | null;
    thinkingLevel: ThinkingLevel | null;
    systemInstructions: string | null;
    tools?: ToolToggles;
    advanced?: AdvancedRunSettings;
  }): Promise<AppliedBrowserSettings> {
    return this.callBroker<AppliedBrowserSettings>('applySettingsLive', request);
  }

  public async executePrompt(
    request: ExecutePromptRequest,
    onGenerationStarted?: (selectedModel: string | null) => void,
    onPhaseChange?: (phase: 'THINKING' | 'GENERATING', selectedModel: string | null) => void,
  ): Promise<GenerationResult> {
    const { signal, ...serializable } = request;
    this.busy = true;
    try {
      return await this.callBroker<GenerationResult>(
        'executePrompt',
        serializable,
        {
          signal,
          onStarted: onGenerationStarted,
          onPhase: onPhaseChange,
        },
      );
    } finally {
      this.busy = false;
    }
  }

  public async close(): Promise<void> {
    if (isUnixSocketEndpoint(this.socketPath) && !fs.existsSync(this.socketPath)) {
      return;
    }
    try {
      await this.callBroker('close', {}, { spawnIfMissing: false });
    } catch {
      if (isUnixSocketEndpoint(this.socketPath)) {
        await cleanupStaleUnixSocket(this.socketPath).catch(() => undefined);
      }
    }
  }

  public async disconnect(): Promise<void> {
    // Broker uses per-call connections; disconnecting leaves shared Chrome intact for sibling windows.
  }

  private async ensureDaemonRunning(): Promise<net.Socket> {
    try {
      return await connectSocket(this.socketPath);
    } catch {
      // Acquire brief spawn lock to avoid two processes racing to launch the daemon
      await acquireSpawnLock(this.lockPath);
      try {
        try {
          return await connectSocket(this.socketPath);
        } catch {
          if (isUnixSocketEndpoint(this.socketPath)) {
            const cleanupStatus = await cleanupStaleUnixSocket(this.socketPath);
            if (cleanupStatus === 'alive') {
              return await connectSocket(this.socketPath);
            }
          }

          const configB64 = Buffer.from(
            JSON.stringify({
              sessionOptions: this.sessionOptions,
              aiStudioUrl: this.aiStudioUrl,
              socketPath: this.socketPath,
            }),
            'utf8',
          ).toString('base64');

          logger.info(
            {
              socketPath: this.socketPath,
              transport: isWindowsNamedPipe(this.socketPath) ? 'named-pipe' : 'unix-socket',
            },
            'Spawning shared browser broker daemon',
          );
          const child = spawn(process.execPath, [this.daemonEntryPath], {
            detached: true,
            windowsHide: true,
            stdio: 'ignore',
            env: {
              ...process.env,
              ANTI_STUDIO_BROKER_CONFIG_B64: configB64,
            },
          });
          child.unref();

          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 100));
            try {
              return await connectSocket(this.socketPath);
            } catch {
              // Keep polling until daemon socket/pipe starts listening
            }
          }

          throw new AntiStudioBridgeError(
            'BROWSER_NOT_AVAILABLE',
            'Timed out waiting for shared browser broker daemon to start.',
          );
        }
      } finally {
        try {
          fs.rmSync(this.lockPath, { force: true });
        } catch {
          // Ignore Windows EBUSY or transient cleanup failure
        }
      }
    }
  }

  private async callBroker<T>(
    method: BrokerMethod,
    params: Record<string, unknown> = {},
    options?: {
      spawnIfMissing?: boolean;
      signal?: AbortSignal;
      onStarted?: (selectedModel: string | null) => void;
      onPhase?: (phase: 'THINKING' | 'GENERATING', selectedModel: string | null) => void;
    },
  ): Promise<T> {
    if (options?.signal?.aborted) {
      throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before contacting browser broker.');
    }

    const socket =
      options?.spawnIfMissing === false
        ? await connectSocket(this.socketPath)
        : await this.ensureDaemonRunning();

    const id = crypto.randomUUID();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let buffer = '';

      const cleanup = () => {
        options?.signal?.removeEventListener('abort', onAbort);
        socket.destroy();
      };

      const onAbort = () => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled by caller.'));
      };

      options?.signal?.addEventListener('abort', onAbort, { once: true });

      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) {
            continue;
          }
          let msg: BrokerMessage;
          try {
            msg = JSON.parse(trimmed) as BrokerMessage;
          } catch {
            continue;
          }
          if (msg.id !== id) {
            continue;
          }
          if (msg.type === 'started') {
            options?.onStarted?.(msg.selectedModel);
            continue;
          }
          if (msg.type === 'phase') {
            options?.onPhase?.(msg.phase, msg.selectedModel);
            continue;
          }
          if (msg.type === 'result') {
            settled = true;
            cleanup();
            resolve(msg.result as T);
            return;
          }
          if (msg.type === 'error') {
            settled = true;
            cleanup();
            reject(
              new AntiStudioBridgeError(msg.error.code, msg.error.message, {
                details: msg.error.details,
                remediation: msg.error.remediation,
              }),
            );
            return;
          }
        }
      });

      socket.once('error', (err) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(
          new AntiStudioBridgeError(
            'BROWSER_NOT_AVAILABLE',
            `Browser broker connection failed: ${err.message}`,
            { cause: err },
          ),
        );
      });

      socket.once('close', () => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(
            new AntiStudioBridgeError(
              'BROWSER_NOT_AVAILABLE',
              'Browser broker connection closed unexpectedly.',
            ),
          );
        }
      });

      socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }
}

export function createBrowserClient(
  sessionOptions: BrowserSessionOptions,
  aiStudioUrl?: string,
): AiStudioBrowserClient {
  if (process.env['ANTI_STUDIO_DISABLE_BROKER'] === '1') {
    return new AiStudioClient(sessionOptions, aiStudioUrl);
  }
  const daemonEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'daemon.js');
  if (!fs.existsSync(daemonEntry)) {
    return new AiStudioClient(sessionOptions, aiStudioUrl);
  }
  return new BrokerBrowserClient(sessionOptions, aiStudioUrl);
}

function connectSocket(socketPath: string, timeoutMs = 2_000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(socketPath);
    let settled = false;

    const cleanupListeners = () => {
      clearTimeout(timer);
      sock.off('error', onError);
      sock.off('connect', onConnect);
    };

    const onError = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      sock.destroy();
      reject(err);
    };

    const onConnect = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupListeners();
      resolve(sock);
    };

    const timer = setTimeout(() => {
      onError(new Error(`Timed out connecting to broker endpoint ${socketPath}`));
    }, timeoutMs);
    timer.unref?.();

    sock.once('error', onError);
    sock.once('connect', onConnect);
  });
}

async function acquireSpawnLock(lockPath: string): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, String(process.pid), 'utf8');
      fs.closeSync(fd);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') {
        throw err;
      }
      // Clean stale lock if owner PID is dead or lock file is abandoned
      try {
        const pid = Number(fs.readFileSync(lockPath, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 0);
          } catch (killErr) {
            if ((killErr as NodeJS.ErrnoException).code === 'ESRCH') {
              try {
                fs.rmSync(lockPath, { force: true });
              } catch {
                // Ignore transient unlink contention
              }
              continue;
            }
          }
        } else {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > 15_000) {
            try {
              fs.rmSync(lockPath, { force: true });
            } catch {
              // Ignore transient unlink contention
            }
            continue;
          }
        }
      } catch {
        // Ignore transient read error
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
