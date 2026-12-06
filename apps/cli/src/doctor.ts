import fs from 'node:fs';
import path from 'node:path';
import type { AiStudioPaths } from '@aistudio-bridge/shared';
import { resolveChromeExecutable } from '@aistudio-bridge/browser';
import type { SettingsStore, TaskStore } from '@aistudio-bridge/task-engine';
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
  paths: AiStudioPaths,
  taskStore: TaskStore,
  settingsStore: SettingsStore,
  geminiConfigDirOverride?: string,
): DoctorReport {
  const checks: DoctorCheck[] = [];

  const majorNode = Number(process.versions.node.split('.')[0] ?? 0);
  checks.push({
    name: 'node_version',
    ok: majorNode >= 22,
    detail: `Node.js ${process.version} (requires >=22)`,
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
    detail: chromePath ?? 'Google Chrome executable not found; set AISTUDIO_CHROME_PATH',
  });

  checks.push({
    name: 'browser_profile_dir',
    ok: fs.existsSync(paths.browserProfileDir),
    detail: fs.existsSync(paths.browserProfileDir)
      ? `${paths.browserProfileDir} (initialized)`
      : `${paths.browserProfileDir} (not yet initialized; run 'aistudio-bridge auth')`,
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
      mcpRegistered = Boolean(cfg.mcpServers && 'aistudio-bridge' in cfg.mcpServers);
    } catch {
      mcpRegistered = false;
    }
  }
  checks.push({
    name: 'global_mcp_registered',
    ok: mcpRegistered,
    detail: mcpRegistered ? mcpConfigPath : `Not registered in ${mcpConfigPath}; run 'install'`,
  });

  const globalSkillPath = path.join(geminiDir, 'skills', 'aistudio-bridge', 'SKILL.md');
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
