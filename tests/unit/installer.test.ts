import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveAiStudioPaths } from '@aistudio-bridge/shared';
import { SettingsStore, TaskStore } from '@aistudio-bridge/task-engine';
import { installAiStudioBridge, uninstallAiStudioBridge } from '../../apps/cli/src/install.js';
import { runDoctor } from '../../apps/cli/src/doctor.js';

describe('global Antigravity installer and doctor', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('safely merges aistudio-bridge into mcp_config.json without overwriting unrelated servers and uninstalls cleanly', () => {
    const tmpGeminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aistudio-gemini-cfg-'));
    const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aistudio-doctor-data-'));
    dirs.push(tmpGeminiDir, tmpDataDir);

    const existingConfigPath = path.join(tmpGeminiDir, 'mcp_config.json');
    fs.writeFileSync(
      existingConfigPath,
      JSON.stringify(
        {
          mcpServers: {
            rea: {
              command: 'npx',
              args: ['-y', 'rea-agents@6.5.0', 'mcp'],
            },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const otherSkillDir = path.join(tmpGeminiDir, 'skills', 'other-skill');
    fs.mkdirSync(otherSkillDir, { recursive: true });
    fs.writeFileSync(path.join(otherSkillDir, 'SKILL.md'), '# Other Skill\n', 'utf8');

    const paths = resolveAiStudioPaths(process.cwd());
    const installed = installAiStudioBridge({
      paths,
      geminiConfigDir: tmpGeminiDir,
      skipBuild: true,
    });

    expect(installed.preservedServers).toEqual(['rea']);
    expect(fs.existsSync(installed.skillDestPath)).toBe(true);

    const merged = JSON.parse(fs.readFileSync(existingConfigPath, 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
    };
    expect(merged.mcpServers['rea']?.command).toBe('npx');
    expect(merged.mcpServers['aistudio-bridge']?.args[0]).toBe(installed.serverEntryPath);
    expect(merged.mcpServers['aistudio-bridge']?.env?.['AISTUDIO_BRIDGE_HOME']).toBe(paths.rootDir);

    const taskStore = new TaskStore(path.join(tmpDataDir, 'aistudio-bridge.db'));
    const settingsStore = new SettingsStore(paths, taskStore);
    try {
      const report = runDoctor(paths, taskStore, settingsStore, tmpGeminiDir);
      expect(report.overallOk).toBe(true);
      expect(report.checks.find((c) => c.name === 'global_mcp_registered')?.ok).toBe(true);
      expect(report.checks.find((c) => c.name === 'global_skill_installed')?.ok).toBe(true);
    } finally {
      taskStore.close();
    }

    const uninstalled = uninstallAiStudioBridge({ geminiConfigDir: tmpGeminiDir });
    expect(uninstalled.removedServerEntry).toBe(true);
    expect(uninstalled.removedSkillDir).toBe(true);
    expect(uninstalled.remainingServers).toEqual(['rea']);
    expect(fs.existsSync(path.join(otherSkillDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(installed.skillDestPath)).toBe(false);
  });

  it('writes AISTUDIO_HEADLESS when headless option is explicitly configured', () => {
    const tmpGeminiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aistudio-gemini-headless-'));
    dirs.push(tmpGeminiDir);

    const paths = resolveAiStudioPaths(process.cwd());
    installAiStudioBridge({
      paths,
      geminiConfigDir: tmpGeminiDir,
      skipBuild: true,
      headless: true,
    });

    const cfgPath = path.join(tmpGeminiDir, 'mcp_config.json');
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as {
      mcpServers: Record<string, { env?: Record<string, string> }>;
    };
    expect(parsed.mcpServers['aistudio-bridge']?.env?.['AISTUDIO_HEADLESS']).toBe('true');
  });
});
