#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createLogger, toAntiStudioBridgeError } from '@anti-studio-bridge/shared';
import { AiStudioClient, type ExecutePromptRequest } from '../ai-studio/client.js';
import type { BrowserSessionOptions } from '../session/profile-manager.js';
import {
  type BrokerMessage,
  type BrokerRequest,
  cleanupStaleUnixSocket,
  isUnixSocketEndpoint,
  probeSocketAlive,
} from './protocol.js';

const logger = createLogger('browser:broker-daemon');

export interface BrokerDaemonConfig {
  sessionOptions: BrowserSessionOptions;
  aiStudioUrl?: string;
  socketPath: string;
  idleExitMs?: number;
}

export interface RunningBrokerDaemon {
  socketPath: string;
  close: () => Promise<void>;
}

export async function startBrokerDaemon(config: BrokerDaemonConfig): Promise<RunningBrokerDaemon> {
  const client = new AiStudioClient(config.sessionOptions, config.aiStudioUrl);
  const idleExitMs = config.idleExitMs ?? 15_000;
  const activeConnections = new Set<net.Socket>();
  let idleExitTimer: NodeJS.Timeout | null = null;
  let closed = false;

  if (isUnixSocketEndpoint(config.socketPath)) {
    const cleanupStatus = await cleanupStaleUnixSocket(config.socketPath);
    if (cleanupStatus === 'alive') {
      throw new Error(`Broker socket is already active at ${config.socketPath}`);
    }
    if (cleanupStatus === 'removed') {
      logger.info({ socketPath: config.socketPath }, 'Removed stale Unix broker socket');
    }
  } else if (await probeSocketAlive(config.socketPath)) {
    throw new Error(`Broker socket is already active at ${config.socketPath}`);
  }

  const clearExitTimer = () => {
    if (idleExitTimer !== null) {
      clearTimeout(idleExitTimer);
      idleExitTimer = null;
    }
  };

  const scheduleExitIfQuiet = () => {
    clearExitTimer();
    if (closed || idleExitMs <= 0 || activeConnections.size > 0 || client.isBusy()) {
      return;
    }
    idleExitTimer = setTimeout(() => {
      idleExitTimer = null;
      if (closed || activeConnections.size > 0 || client.isBusy() || client.isLaunched()) {
        // Re-check later while browser remains open (e.g. awaiting idleTimeoutMs or manual auth)
        if (!closed && activeConnections.size === 0 && client.isLaunched()) {
          scheduleExitIfQuiet();
        }
        return;
      }
      logger.info('Exiting idle browser broker daemon');
      void shutdown();
    }, idleExitMs);
    idleExitTimer.unref?.();
  };

  const sendMessage = (socket: net.Socket, msg: BrokerMessage): void => {
    if (!socket.destroyed && socket.writable) {
      socket.write(`${JSON.stringify(msg)}\n`);
    }
  };

  const server = net.createServer((socket) => {
    activeConnections.add(socket);
    clearExitTimer();

    const inFlightAborts = new Map<string, AbortController>();
    let buffer = '';

    const cleanupConnection = () => {
      activeConnections.delete(socket);
      for (const controller of inFlightAborts.values()) {
        controller.abort();
      }
      inFlightAborts.clear();
      scheduleExitIfQuiet();
    };

    socket.on('close', cleanupConnection);
    socket.on('error', () => {
      cleanupConnection();
    });

    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        let req: BrokerRequest;
        try {
          req = JSON.parse(trimmed) as BrokerRequest;
        } catch {
          continue;
        }
        void handleRequest(req);
      }
    });

    async function handleRequest(req: BrokerRequest): Promise<void> {
      const controller = new AbortController();
      inFlightAborts.set(req.id, controller);
      clearExitTimer();

      try {
        const params = req.params ?? {};
        let result: unknown;

        switch (req.method) {
          case 'ping':
            result = { ok: true, pid: process.pid, busy: client.isBusy() };
            break;
          case 'launchForAuth':
            result = await client.launchForAuth(
              params as { forceHeaded?: boolean },
            );
            break;
          case 'getHealthStatus':
            result = await client.getHealthStatus();
            break;
          case 'listModels':
            result = await client.listModels();
            break;
          case 'verifySelectors':
            result = await client.verifySelectors();
            break;
          case 'discoverRunSettings':
            result = await client.discoverRunSettings(
              typeof params['model'] === 'string' ? params['model'] : undefined,
            );
            break;
          case 'applySettingsLive':
            result = await client.applySettingsLive(
              params as Parameters<AiStudioClient['applySettingsLive']>[0],
            );
            break;
          case 'executePrompt': {
            const requestPayload = params as unknown as Omit<ExecutePromptRequest, 'signal'>;
            result = await client.executePrompt(
              {
                ...requestPayload,
                signal: controller.signal,
              },
              (selectedModel) => {
                sendMessage(socket, {
                  id: req.id,
                  type: 'started',
                  selectedModel,
                });
              },
              (phase, selectedModel) => {
                sendMessage(socket, {
                  id: req.id,
                  type: 'phase',
                  phase,
                  selectedModel,
                });
              },
            );
            break;
          }
          case 'close':
            await client.close();
            result = { closed: true };
            break;
          default:
            throw new Error(`Unknown broker method: ${String(req.method)}`);
        }

        sendMessage(socket, {
          id: req.id,
          type: 'result',
          result,
        });
      } catch (err) {
        const bridgeErr = toAntiStudioBridgeError(err);
        sendMessage(socket, {
          id: req.id,
          type: 'error',
          error: {
            code: bridgeErr.code,
            message: bridgeErr.message,
            ...(bridgeErr.details !== undefined ? { details: bridgeErr.details } : {}),
            ...(bridgeErr.remediation ? { remediation: bridgeErr.remediation } : {}),
          },
        });
      } finally {
        inFlightAborts.delete(req.id);
        scheduleExitIfQuiet();
      }
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.socketPath, () => {
      server.off('error', reject);
      if (isUnixSocketEndpoint(config.socketPath)) {
        try {
          fs.chmodSync(config.socketPath, 0o600);
        } catch {
          // Best-effort permission tightening
        }
      }
      resolve();
    });
  });

  const cleanupSocketOnExit = () => {
    if (isUnixSocketEndpoint(config.socketPath)) {
      try {
        fs.rmSync(config.socketPath, { force: true });
      } catch {
        // Best-effort cleanup on process exit
      }
    }
  };
  process.once('exit', cleanupSocketOnExit);

  logger.info({ socketPath: config.socketPath, pid: process.pid }, 'Browser broker daemon listening');
  scheduleExitIfQuiet();

  async function shutdown(): Promise<void> {
    if (closed) {
      return;
    }
    closed = true;
    process.off('exit', cleanupSocketOnExit);
    clearExitTimer();
    for (const sock of activeConnections) {
      sock.destroy();
    }
    activeConnections.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await client.close().catch(() => undefined);
    if (isUnixSocketEndpoint(config.socketPath)) {
      fs.rmSync(config.socketPath, { force: true });
    }
  }

  return {
    socketPath: config.socketPath,
    close: shutdown,
  };
}

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    const currentReal = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryReal = fs.realpathSync(entry);
    if (process.platform === 'win32') {
      return currentReal.toLowerCase() === entryReal.toLowerCase();
    }
    return currentReal === entryReal;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const rawB64 = process.env['ANTI_STUDIO_BROKER_CONFIG_B64'];
  if (!rawB64) {
    process.exit(1);
  }
  const config = JSON.parse(Buffer.from(rawB64, 'base64').toString('utf8')) as BrokerDaemonConfig;
  startBrokerDaemon(config)
    .then((daemon) => {
      const handleSignal = async () => {
        await daemon.close();
        process.exit(0);
      };
      process.once('SIGINT', () => void handleSignal());
      process.once('SIGTERM', () => void handleSignal());
      if (process.platform === 'win32') {
        process.once('SIGBREAK', () => void handleSignal());
      }
    })
    .catch((err) => {
      logger.error({ err }, 'Failed to start browser broker daemon');
      process.exit(1);
    });
}
