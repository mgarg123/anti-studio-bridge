import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  AntiStudioBridgeError,
  atomicWriteFileSync,
  ensureDirExists,
} from '@anti-studio-bridge/shared';

export type McpClientId =
  | 'antigravity'
  | 'claude-desktop'
  | 'claude-code'
  | 'cursor'
  | 'vscode'
  | 'opencode'
  | 'codex';

export interface McpClientTarget {
  id: McpClientId;
  name: string;
  configPath: string;
  detected: boolean;
}

export interface McpServerRegistration {
  nodeExecutable: string;
  serverEntryPath: string;
  env?: Record<string, string>;
}

export interface ClientRegistrationResult {
  id: McpClientId;
  name: string;
  configPath: string;
  status: 'registered' | 'skipped';
  reason?: string;
}

function getAppDataDir(): string {
  return process.env['APPDATA'] || path.join(os.homedir(), 'AppData', 'Roaming');
}

function getClientConfigPath(id: McpClientId): string {
  const home = os.homedir();
  const platform = process.platform;

  switch (id) {
    case 'antigravity':
      return path.join(home, '.gemini', 'config', 'mcp_config.json');
    case 'claude-desktop':
      if (platform === 'darwin') {
        return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      }
      if (platform === 'win32') {
        return path.join(getAppDataDir(), 'Claude', 'claude_desktop_config.json');
      }
      return path.join(home, '.config', 'Claude', 'claude_desktop_config.json');
    case 'claude-code':
      return path.join(home, '.claude.json');
    case 'cursor':
      return path.join(home, '.cursor', 'mcp.json');
    case 'vscode':
      if (platform === 'darwin') {
        return path.join(home, 'Library', 'Application Support', 'Code', 'User', 'mcp.json');
      }
      if (platform === 'win32') {
        return path.join(getAppDataDir(), 'Code', 'User', 'mcp.json');
      }
      return path.join(home, '.config', 'Code', 'User', 'mcp.json');
    case 'opencode':
      return path.join(home, '.config', 'opencode', 'opencode.json');
    case 'codex':
      return path.join(home, '.codex', 'config.toml');
  }
}

const CLIENT_META: ReadonlyArray<{ id: McpClientId; name: string }> = [
  { id: 'antigravity', name: 'Antigravity' },
  { id: 'claude-desktop', name: 'Claude Desktop' },
  { id: 'claude-code', name: 'Claude Code' },
  { id: 'cursor', name: 'Cursor' },
  { id: 'vscode', name: 'VS Code' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'codex', name: 'Codex' },
];

export function detectMcpClients(): McpClientTarget[] {
  return CLIENT_META.map(({ id, name }) => {
    const configPath = getClientConfigPath(id);
    const detected =
      fs.existsSync(configPath) ||
      (id !== 'claude-code' && fs.existsSync(path.dirname(configPath)));
    return { id, name, configPath, detected };
  });
}

function backupIfExists(filePath: string): void {
  if (fs.existsSync(filePath)) {
    fs.copyFileSync(filePath, `${filePath}.bak`);
  }
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) {
    return {};
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AntiStudioBridgeError(
      'INVALID_INPUT',
      `Existing ${filePath} is not a JSON object; aborting to avoid data loss.`,
    );
  }
  return parsed as Record<string, unknown>;
}

function mergeJsonKey(
  filePath: string,
  topKey: string,
  entry: Record<string, unknown>,
): void {
  ensureDirExists(path.dirname(filePath));
  const root = readJsonObject(filePath);
  const existing = root[topKey];
  if (
    existing !== undefined &&
    (typeof existing !== 'object' || existing === null || Array.isArray(existing))
  ) {
    throw new AntiStudioBridgeError(
      'INVALID_INPUT',
      `Existing ${filePath} has a non-object "${topKey}" field; aborting.`,
    );
  }
  backupIfExists(filePath);
  const nextServers = {
    ...((existing as Record<string, unknown> | undefined) ?? {}),
    'anti-studio-bridge': entry,
  };
  const nextRoot = { ...root, [topKey]: nextServers };
  atomicWriteFileSync(filePath, `${JSON.stringify(nextRoot, null, 2)}\n`);
}

function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

function mergeCodexToml(filePath: string, reg: McpServerRegistration): void {
  ensureDirExists(path.dirname(filePath));
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : '';
  backupIfExists(filePath);

  const lines = [
    '[mcp_servers.anti-studio-bridge]',
    `command = ${formatTomlString(reg.nodeExecutable)}`,
    `args = [${formatTomlString(reg.serverEntryPath)}]`,
  ];
  if (reg.env && Object.keys(reg.env).length > 0) {
    lines.push('', '[mcp_servers.anti-studio-bridge.env]');
    for (const [k, v] of Object.entries(reg.env)) {
      lines.push(`${k} = ${formatTomlString(v)}`);
    }
  }
  const block = `${lines.join('\n')}\n`;

  const sectionRegex =
    /\[mcp_servers\.anti-studio-bridge(?:\.env)?\][\s\S]*?(?=\n\[|$)/g;
  const cleaned = existing.replace(sectionRegex, '').trimEnd();
  const nextContent = cleaned.length > 0 ? `${cleaned}\n\n${block}` : block;
  atomicWriteFileSync(filePath, nextContent);
}

export function registerMcpClient(
  target: McpClientTarget,
  reg: McpServerRegistration,
): ClientRegistrationResult {
  const envObj = reg.env && Object.keys(reg.env).length > 0 ? reg.env : undefined;

  if (target.id === 'vscode') {
    mergeJsonKey(target.configPath, 'servers', {
      type: 'stdio',
      command: reg.nodeExecutable,
      args: [reg.serverEntryPath],
      ...(envObj ? { env: envObj } : {}),
    });
  } else if (target.id === 'opencode') {
    mergeJsonKey(target.configPath, 'mcp', {
      type: 'local',
      command: [reg.nodeExecutable, reg.serverEntryPath],
      enabled: true,
      ...(envObj ? { environment: envObj } : {}),
    });
  } else if (target.id === 'codex') {
    mergeCodexToml(target.configPath, reg);
  } else {
    mergeJsonKey(target.configPath, 'mcpServers', {
      command: reg.nodeExecutable,
      args: [reg.serverEntryPath],
      ...(envObj ? { env: envObj } : {}),
    });
  }

  return {
    id: target.id,
    name: target.name,
    configPath: target.configPath,
    status: 'registered',
  };
}
