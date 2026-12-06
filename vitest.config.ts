import { defineConfig } from 'vitest/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@aistudio-bridge/shared': path.resolve(rootDir, 'packages/shared/src/index.ts'),
      '@aistudio-bridge/context-engine': path.resolve(rootDir, 'packages/context-engine/src/index.ts'),
      '@aistudio-bridge/patch-engine': path.resolve(rootDir, 'packages/patch-engine/src/index.ts'),
      '@aistudio-bridge/task-engine': path.resolve(rootDir, 'packages/task-engine/src/index.ts'),
      '@aistudio-bridge/browser': path.resolve(rootDir, 'packages/browser/src/index.ts'),
      '@aistudio-bridge/mcp-server': path.resolve(rootDir, 'packages/mcp-server/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.ts', 'tests/integration/**/*.test.ts'],
    exclude: ['tests/integration/live-*.test.ts'],
  },
});
