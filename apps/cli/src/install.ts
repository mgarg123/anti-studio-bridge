import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  NeonBridgeError,
  type NeonPaths,
  atomicWriteFileSync,
  ensureDirExists,
} from '@neon-bridge/shared';

export interface GlobalInstallOptions {
  paths: NeonPaths;
  geminiConfigDir?: string;
  nodeExecutable?: string;
  skipBuild?: boolean;
}

export interface GlobalInstallResult {
  mcpConfigPath: string;
  skillDestPath: string;
  serverEntryPath: string;
  preservedServers: string[];
}

export interface GlobalUninstallResult {
  mcpConfigPath: string;
  removedServerEntry: boolean;
  removedSkillDir: boolean;
  remainingServers: string[];
}

export function resolveGeminiConfigDir(overrideDir?: string): string {
  if (overrideDir) {
    return path.resolve(overrideDir);
  }
  return path.join(os.homedir(), '.gemini', 'config');
}

export function resolveStableNodeExecutable(override?: string): string {
  if (override) {
    return override;
  }
  const stableCandidates = ['/opt/homebrew/bin/node', '/usr/local/bin/node'];
  for (const candidate of stableCandidates) {
    try {
      if (fs.existsSync(candidate) && fs.realpathSync(candidate) === fs.realpathSync(process.execPath)) {
        return candidate;
      }
    } catch {
      // Ignore broken symlinks
    }
  }
  return process.execPath;
}

function readMcpConfigObject(mcpConfigPath: string): Record<string, unknown> {
  if (!fs.existsSync(mcpConfigPath)) {
    return {};
  }
  const rawText = fs.readFileSync(mcpConfigPath, 'utf8').trim();
  if (rawText.length === 0) {
    return {};
  }
  const parsed = JSON.parse(rawText) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new NeonBridgeError(
      'INVALID_INPUT',
      `Existing ${mcpConfigPath} is not a JSON object; aborting to avoid data loss.`,
    );
  }
  const record = parsed as Record<string, unknown>;
  const serversRaw = record['mcpServers'];
  if (
    serversRaw !== undefined &&
    (typeof serversRaw !== 'object' || serversRaw === null || Array.isArray(serversRaw))
  ) {
    throw new NeonBridgeError(
      'INVALID_INPUT',
      `Existing ${mcpConfigPath} has a non-object "mcpServers" field; aborting.`,
    );
  }
  return record;
}

export function installNeonBridge(options: GlobalInstallOptions): GlobalInstallResult {
  const { paths } = options;
  const geminiConfigDir = resolveGeminiConfigDir(options.geminiConfigDir);
  const mcpConfigPath = path.join(geminiConfigDir, 'mcp_config.json');
  const skillSrcPath = path.join(paths.rootDir, '.agents', 'skills', 'neon-bridge', 'SKILL.md');
  const skillDestDir = path.join(geminiConfigDir, 'skills', 'neon-bridge');
  const skillDestPath = path.join(skillDestDir, 'SKILL.md');
  const serverEntryPath = path.join(paths.rootDir, 'packages', 'mcp-server', 'dist', 'index.js');

  if (!options.skipBuild) {
    execFileSync('npm', ['run', 'build'], {
      cwd: paths.rootDir,
      stdio: 'inherit',
    });
  }

  if (!fs.existsSync(serverEntryPath)) {
    throw new NeonBridgeError(
      'NOT_FOUND',
      `Built MCP server entrypoint not found at ${serverEntryPath}. Run 'npm run build' first.`,
    );
  }

  if (!fs.existsSync(skillSrcPath)) {
    throw new NeonBridgeError(
      'NOT_FOUND',
      `Neon Bridge SKILL.md not found at ${skillSrcPath}.`,
    );
  }

  ensureDirExists(geminiConfigDir);

  const parsedConfig = readMcpConfigObject(mcpConfigPath);
  if (fs.existsSync(mcpConfigPath)) {
    fs.copyFileSync(mcpConfigPath, `${mcpConfigPath}.neon-bridge.backup`);
  }

  const existingServers = (parsedConfig['mcpServers'] as Record<string, unknown> | undefined) ?? {};
  const preservedServers = Object.keys(existingServers).filter((k) => k !== 'neon-bridge');

  const mergedConfig: Record<string, unknown> = {
    ...parsedConfig,
    mcpServers: {
      ...existingServers,
      'neon-bridge': {
        command: resolveStableNodeExecutable(options.nodeExecutable),
        args: [serverEntryPath],
        env: {
          NEON_BRIDGE_HOME: paths.rootDir,
          NEON_DATA_DIR: paths.dataDir,
        },
      },
    },
  };

  atomicWriteFileSync(mcpConfigPath, `${JSON.stringify(mergedConfig, null, 2)}\n`);

  ensureDirExists(skillDestDir);
  atomicWriteFileSync(skillDestPath, fs.readFileSync(skillSrcPath, 'utf8'));

  // Validate written artifacts
  const verifyJson = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')) as {
    mcpServers?: Record<string, unknown>;
  };
  if (!verifyJson.mcpServers || !verifyJson.mcpServers['neon-bridge']) {
    throw new NeonBridgeError(
      'INTERNAL_ERROR',
      `Failed to verify neon-bridge entry in ${mcpConfigPath}`,
    );
  }
  if (!fs.existsSync(skillDestPath) || fs.readFileSync(skillDestPath, 'utf8').trim().length === 0) {
    throw new NeonBridgeError(
      'INTERNAL_ERROR',
      `Failed to verify installed SKILL.md at ${skillDestPath}`,
    );
  }

  return {
    mcpConfigPath,
    skillDestPath,
    serverEntryPath,
    preservedServers,
  };
}

export function uninstallNeonBridge(options?: {
  geminiConfigDir?: string;
}): GlobalUninstallResult {
  const geminiConfigDir = resolveGeminiConfigDir(options?.geminiConfigDir);
  const mcpConfigPath = path.join(geminiConfigDir, 'mcp_config.json');
  const skillDestDir = path.join(geminiConfigDir, 'skills', 'neon-bridge');

  let removedServerEntry = false;
  let remainingServers: string[] = [];

  if (fs.existsSync(mcpConfigPath)) {
    const parsed = readMcpConfigObject(mcpConfigPath);
    const servers = parsed['mcpServers'];
    if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
      const record = { ...(servers as Record<string, unknown>) };
      if ('neon-bridge' in record) {
        delete record['neon-bridge'];
        removedServerEntry = true;
        fs.copyFileSync(mcpConfigPath, `${mcpConfigPath}.neon-bridge.backup`);
        const nextConfig = {
          ...parsed,
          mcpServers: record,
        };
        atomicWriteFileSync(mcpConfigPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
      }
      remainingServers = Object.keys(record);
    }
  }

  let removedSkillDir = false;
  if (fs.existsSync(skillDestDir)) {
    fs.rmSync(skillDestDir, { recursive: true, force: true });
    removedSkillDir = true;
  }

  return {
    mcpConfigPath,
    removedServerEntry,
    removedSkillDir,
    remainingServers,
  };
}
