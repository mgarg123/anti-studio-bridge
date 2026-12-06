#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createLogger } from '@anti-studio-bridge/shared';
import { createAiStudioMcpServer, createAiStudioRuntime, shutdownRuntime } from './server.js';

export * from './server.js';
export * from './tools/register-tools.js';

const logger = createLogger('mcp-entrypoint');

function isExecutedDirectly(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(entry);
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const runtime = createAiStudioRuntime();
  const handle = serveStdio(() => createAiStudioMcpServer(runtime), {
    onerror(error) {
      logger.error({ err: error }, 'MCP stdio transport error');
    },
  });

  let shuttingDown = false;
  const cleanup = async (reason: string) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ reason }, 'Shutting down Anti-Studio Bridge MCP server');
    await handle.close().catch(() => undefined);
    await shutdownRuntime(runtime);
    process.exit(0);
  };

  process.once('SIGINT', () => void cleanup('SIGINT'));
  process.once('SIGTERM', () => void cleanup('SIGTERM'));
  process.stdin.once('close', () => void cleanup('stdin_close'));
  process.stdin.once('end', () => void cleanup('stdin_end'));
}
