#!/usr/bin/env node
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createLogger } from '@neon-bridge/shared';
import { createNeonMcpServer, createNeonRuntime, shutdownRuntime } from './server.js';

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
  const runtime = createNeonRuntime();
  const handle = serveStdio(() => createNeonMcpServer(runtime), {
    onerror(error) {
      logger.error({ err: error }, 'MCP stdio transport error');
    },
  });

  const cleanup = async () => {
    await handle.close().catch(() => undefined);
    await shutdownRuntime(runtime);
    process.exit(0);
  };

  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}
