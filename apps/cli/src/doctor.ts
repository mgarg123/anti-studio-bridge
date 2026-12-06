import fs from 'node:fs';
import path from 'node:path';
import type { AntiStudioPaths } from '@anti-studio-bridge/shared';
import { resolveChromeExecutable } from '@anti-studio-bridge/browser';
import type { SettingsStore, TaskStore } from '@anti-studio-bridge/task-engine';
import { resolveGeminiConfigDir } from './install.js';

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorReport {
  overallOk: boolean;
  checks: DoctorCheck[];
}

export function runDoctor(
  paths: AntiStudioPaths,
  taskStore: TaskStore,
  settingsStore: SettingsStore,
  geminiConfigDirOverride?: string,
): DoctorReport {
  const checks: DoctorCheck[] = [];

  const [majorNode = 0, minorNode = 0] = process.versions.node.split('.').map(Number);
  const nodeVersionOk = majorNode > 22 || (majorNode === 22 && minorNode >= 13);
  checks.push({
    name: 'node_version',
    ok: nodeVersionOk,
    detail: `Node.js ${process.version} (requires >=22.13.0 for built-in node:sqlite)`,
  });

  const mcpDist = path.join(paths.rootDir, 'packages', 'mcp-server', 'dist', 'index.js');
  checks.push({
    name: 'mcp_server_built',
    ok: fs.existsSync(mcpDist),
    detail: fs.existsSync(mcpDist) ? mcpDist : `Missing ${mcpDist}; run npm run build`,
  });

  const defaults = settingsStore.getDefaults();
  const chromePath = resolveChromeExecutable(defaults.chromeExecutablePath);
  checks.push({
    name: 'chrome_executable',
    ok: chromePath !== null,
    detail: chromePath ?? 'Google Chrome executable not found; set ANTI_STUDIO_CHROME_PATH',
  });

  checks.push({
    name: 'browser_profile_dir',
    ok: fs.existsSync(paths.browserProfileDir),
    detail: fs.existsSync(paths.browserProfileDir)
      ? `${paths.browserProfileDir} (initialized)`
      : `${paths.browserProfileDir} (not yet initialized; run 'anti-studio-bridge auth')`,
  });

  let dbOk = false;
  let taskCount = 0;
  try {
    taskCount = taskStore.listTasks({ limit: 100 }).length;
    dbOk = true;
  } catch {
    dbOk = false;
  }
  checks.push({
    name: 'sqlite_persistence',
    ok: dbOk,
    detail: `${paths.databasePath} (${taskCount} recorded task(s))`,
  });

  const geminiDir = resolveGeminiConfigDir(geminiConfigDirOverride);
  const mcpConfigPath = path.join(geminiDir, 'mcp_config.json');
  let mcpRegistered = false;
  if (fs.existsSync(mcpConfigPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8')) as {
        mcpServers?: Record<string, unknown>;
      };
      mcpRegistered = Boolean(cfg.mcpServers && 'anti-studio-bridge' in cfg.mcpServers);
    } catch {
      mcpRegistered = false;
    }
  }
  checks.push({
    name: 'global_mcp_registered',
    ok: mcpRegistered,
    detail: mcpRegistered ? mcpConfigPath : `Not registered in ${mcpConfigPath}; run 'install'`,
  });

  const globalSkillPath = path.join(geminiDir, 'skills', 'anti-studio-bridge', 'SKILL.md');
  checks.push({
    name: 'global_skill_installed',
    ok: fs.existsSync(globalSkillPath),
    detail: fs.existsSync(globalSkillPath)
      ? globalSkillPath
      : `Not installed at ${globalSkillPath}; run 'install'`,
  });

  const requiredChecks = checks.filter(
    (c) => c.name === 'node_version' || c.name === 'mcp_server_built' || c.name === 'chrome_executable' || c.name === 'sqlite_persistence',
  );
  return {
    overallOk: requiredChecks.every((c) => c.ok),
    checks,
  };
}
