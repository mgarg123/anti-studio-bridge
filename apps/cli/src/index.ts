#!/usr/bin/env node
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import {
  THINKING_LEVELS,
  type ThinkingLevel,
  resolveAntiStudioPaths,
  toAntiStudioBridgeError,
} from '@anti-studio-bridge/shared';
import { BrowserSessionManager, collectDomDiagnostics, createBrowserClient } from '@anti-studio-bridge/browser';
import { applyPatchSafely, previewPatch, rollbackPatch, runPostPatchVerification } from '@anti-studio-bridge/patch-engine';
import { runDoctor } from './doctor.js';
import {
  type ClientRegistrationResult,
  type McpClientId,
  detectMcpClients,
  registerMcpClient,
} from './clients.js';
import {
  installAntiStudioBridge,
  resolveStableNodeExecutable,
  uninstallAntiStudioBridge,
} from './install.js';
import {
  SettingsStore,
  TaskArtifactStore,
  TaskManager,
  TaskOrchestrator,
  TaskStore,
  buildAnalyticsReport,
  deleteTaskAndArtifacts,
  getArtifactDirectoryDiskSummary,
  planTaskDeterministically,
  pruneOldTasks,
  routeTaskDeterministically,
} from '@anti-studio-bridge/task-engine';

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0] ?? 'help';

  const paths = resolveAntiStudioPaths();
  const taskStore = new TaskStore(paths.databasePath);
  const artifactStore = new TaskArtifactStore(paths);
  const settingsStore = new SettingsStore(paths, taskStore);
  const taskManager = new TaskManager(taskStore, artifactStore, settingsStore, paths.configDir);
  const defaults = settingsStore.getDefaults();
  const effectiveHeadless = args.includes('--headless')
    ? true
    : args.includes('--headed')
      ? false
      : defaults.headless;

  const client = createBrowserClient(
    {
      profileDir: paths.browserProfileDir,
      chromeExecutablePath: defaults.chromeExecutablePath,
      headless: effectiveHeadless,
      idleTimeoutMs: defaults.browserIdleTimeoutMs ?? 120_000,
      navigationTimeoutMs: defaults.navigationTimeoutMs,
      actionTimeoutMs: defaults.actionTimeoutMs,
    },
    defaults.aiStudioUrl,
  );

  try {
    switch (command) {
      case 'status': {
        const launch = args.includes('--browser');
        if (launch) {
          await client.launchForAuth();
        }
        const health = await client.getHealthStatus();
        const settings = settingsStore.getSettings();
        console.log(JSON.stringify({ paths, health, settings }, null, 2));
        break;
      }

      case 'setup': {
        const preflight = runDoctor(paths, taskStore, settingsStore);
        const coreOk = preflight.checks
          .filter((c) =>
            ['node_version', 'mcp_server_built', 'chrome_executable', 'sqlite_persistence'].includes(c.name),
          )
          .every((c) => c.ok);
        if (!coreOk) {
          console.error('Preflight check failed. Fix the issues below and re-run `npm run setup`:');
          console.error(JSON.stringify(preflight, null, 2));
          process.exitCode = 1;
          break;
        }

        if (!args.includes('--skip-auth')) {
          console.log(`Checking Google AI Studio authentication (profile: ${paths.browserProfileDir})...`);
          const authStatus = await client.launchForAuth({ forceHeaded: true });
          if (authStatus.authState === 'authenticated') {
            console.log(
              `Authenticated to Google AI Studio (model: ${authStatus.selectedModel ?? 'ready'}).`,
            );
          } else {
            console.log(
              `\nCurrent auth state: ${authStatus.authState}. Please complete Google sign-in in the open Chrome window.`,
            );
            const rl = readline.createInterface({ input, output });
            await rl.question('Press ENTER once you see the AI Studio playground ready... ');
            rl.close();
          }
          await client.close();
        }

        const headlessFlag = args.includes('--headless')
          ? true
          : args.includes('--headed')
            ? false
            : undefined;
        const allClientsFlag = args.includes('--all');
        const clientsIdx = args.indexOf('--clients');
        const clientsFlag =
          clientsIdx >= 0 && clientsIdx + 1 < args.length ? args[clientsIdx + 1] : undefined;

        const allTargets = detectMcpClients();
        const detectedTargets = allTargets.filter((c) => c.detected);
        let selectedIds: McpClientId[];

        if (clientsFlag) {
          const requested = new Set(
            clientsFlag
              .split(',')
              .map((s) => s.trim().toLowerCase())
              .filter(Boolean),
          );
          selectedIds = allTargets
            .filter((c) => requested.has(c.id))
            .map((c) => c.id);
        } else if (allClientsFlag || !input.isTTY) {
          selectedIds = (detectedTargets.length > 0
            ? detectedTargets
            : allTargets.filter((c) => c.id === 'antigravity')
          ).map((c) => c.id);
        } else {
          const promptTargets =
            detectedTargets.length > 0
              ? detectedTargets
              : allTargets.filter((c) => c.id === 'antigravity');
          console.log('\nDetected MCP clients:');
          promptTargets.forEach((c, idx) => {
            console.log(`  [${idx + 1}] ${c.name} (${c.configPath})`);
          });
          console.log('  [A] All detected (default)');
          const rl = readline.createInterface({ input, output });
          const answer = (
            await rl.question(
              'Select clients to configure (comma-separated numbers, or press Enter for All): ',
            )
          ).trim();
          rl.close();

          if (!answer || answer.toLowerCase() === 'a' || answer.toLowerCase() === 'all') {
            selectedIds = promptTargets.map((c) => c.id);
          } else {
            const picks = answer
              .split(',')
              .map((s) => Number.parseInt(s.trim(), 10) - 1)
              .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < promptTargets.length);
            selectedIds = [...new Set(picks.map((idx) => promptTargets[idx]!.id))];
          }
        }

        const installResult = selectedIds.includes('antigravity')
          ? installAntiStudioBridge({
              paths,
              skipBuild: true,
              ...(headlessFlag !== undefined ? { headless: headlessFlag } : {}),
            })
          : null;

        const nodeExecutable = resolveStableNodeExecutable();
        const serverEntryPath = path.join(paths.rootDir, 'packages', 'mcp-server', 'dist', 'index.js');
        const registeredClients: ClientRegistrationResult[] = [];

        if (installResult) {
          registeredClients.push({
            id: 'antigravity',
            name: 'Antigravity',
            configPath: installResult.mcpConfigPath,
            status: 'registered',
          });
        }

        for (const target of allTargets) {
          if (target.id === 'antigravity' || !selectedIds.includes(target.id)) {
            continue;
          }
          registeredClients.push(
            registerMcpClient(target, {
              nodeExecutable,
              serverEntryPath,
            }),
          );
        }

        const finalReport = runDoctor(paths, taskStore, settingsStore);
        console.log(
          JSON.stringify(
            {
              setupComplete: finalReport.overallOk,
              installResult,
              registeredClients,
              doctor: finalReport,
              nextStep:
                'Restart or refresh MCP servers in your selected client(s) to start using anti-studio-bridge.',
            },
            null,
            2,
          ),
        );
        if (!finalReport.overallOk) {
          process.exitCode = 1;
        }
        break;
      }

      case 'auth': {
        console.log(`Opening persistent Chrome profile at: ${paths.browserProfileDir}`);
        console.log(`Navigating to: ${defaults.aiStudioUrl}`);
        const status = await client.launchForAuth({ forceHeaded: true });
        if (status.authState === 'authenticated') {
          console.log('Already authenticated to Google AI Studio.');
          console.log(`Selected model: ${status.selectedModel ?? '(unknown)'}`);
          break;
        }
        console.log(
          `\nCurrent auth state: ${status.authState}. Please complete Google sign-in in the open Chrome window.`,
        );
        const rl = readline.createInterface({ input, output });
        await rl.question('Press ENTER once you see the AI Studio playground ready... ');
        rl.close();
        const updated = await client.getHealthStatus();
        console.log(JSON.stringify(updated, null, 2));
        break;
      }

      case 'list-models': {
        const models = await client.listModels();
        settingsStore.saveDiscoveredModels(models);
        console.log(JSON.stringify({ count: models.length, models }, null, 2));
        break;
      }

      case 'discover-settings': {
        const modelArg = readFlag(args, '--model');
        const discovered = await client.discoverRunSettings(modelArg);
        settingsStore.saveDiscoveredSettings(discovered);
        console.log(JSON.stringify(discovered, null, 2));
        break;
      }

      case 'profiles': {
        const sub = args[1] ?? 'list';
        if (sub === 'list') {
          console.log(JSON.stringify(settingsStore.listSystemProfiles(), null, 2));
        } else if (sub === 'delete' && args[2]) {
          console.log(JSON.stringify(settingsStore.deleteSystemProfile(args[2]), null, 2));
        } else {
          throw new Error('Usage: profiles [list | delete <id>]');
        }
        break;
      }

      case 'presets': {
        const sub = args[1] ?? 'list';
        if (sub === 'list') {
          console.log(JSON.stringify(settingsStore.listPresets(), null, 2));
        } else if (sub === 'apply' && args[2]) {
          console.log(JSON.stringify(settingsStore.applyPreset(args[2]), null, 2));
        } else {
          throw new Error('Usage: presets [list | apply <name>]');
        }
        break;
      }

      case 'inspect-dom': {
        const session = new BrowserSessionManager({
          profileDir: paths.browserProfileDir,
          chromeExecutablePath: defaults.chromeExecutablePath,
          headless: effectiveHeadless,
        });
        try {
          const page = await session.getPage();
          await page.goto(defaults.aiStudioUrl, { waitUntil: 'domcontentloaded' });
          await page.waitForTimeout(3000);
          const diag = await collectDomDiagnostics(page);
          console.log(JSON.stringify(diag, null, 2));
        } finally {
          await session.close();
        }
        break;
      }

      case 'verify-selectors': {
        const health = await client.verifySelectors();
        console.log(JSON.stringify(health, null, 2));
        if (!health.overallOk) {
          process.exitCode = 1;
        }
        break;
      }

      case 'analytics': {
        const daysArg = readFlag(args, '--days');
        const report = buildAnalyticsReport(
          taskStore,
          daysArg ? Number(daysArg) : undefined,
        );
        const disk = getArtifactDirectoryDiskSummary(paths);
        console.log(JSON.stringify({ ...report, disk }, null, 2));
        break;
      }

      case 'prune': {
        const deleteId = readFlag(args, '--delete');
        if (deleteId) {
          console.log(JSON.stringify(deleteTaskAndArtifacts(taskStore, paths, deleteId), null, 2));
          break;
        }
        const days = Number(readFlag(args, '--older-than') ?? 14);
        const keep = Number(readFlag(args, '--keep-recent') ?? 20);
        const apply = args.includes('--apply');
        console.log(
          JSON.stringify(
            pruneOldTasks(taskStore, paths, {
              olderThanDays: days,
              keepRecent: keep,
              dryRun: !apply,
            }),
            null,
            2,
          ),
        );
        break;
      }

      case 'route': {
        const typeArg = (readFlag(args, '--type') ?? 'code_review') as Parameters<
          typeof routeTaskDeterministically
        >[0]['taskType'];
        const promptArg = readFlag(args, '--prompt') ?? 'Review system architecture';
        console.log(
          JSON.stringify(
            routeTaskDeterministically({ taskType: typeArg, taskDescription: promptArg }),
            null,
            2,
          ),
        );
        break;
      }

      case 'plan': {
        const repoArg = readFlag(args, '--repo') ?? process.cwd();
        const typeArg = (readFlag(args, '--type') ?? 'architecture_review') as Parameters<
          typeof planTaskDeterministically
        >[0]['taskType'];
        const budgetArg = Number(readFlag(args, '--budget') ?? defaults.defaultContextBudgetTokens);
        const promptArg = readFlag(args, '--prompt') ?? 'Analyze architecture across packages';
        console.log(
          JSON.stringify(
            planTaskDeterministically({
              repositoryRoot: repoArg,
              taskType: typeArg,
              taskDescription: promptArg,
              budgetTokens: budgetArg,
              configDir: paths.configDir,
            }),
            null,
            2,
          ),
        );
        break;
      }

      case 'verify-patch': {
        const repoArg = readFlag(args, '--repo') ?? process.cwd();
        const scriptArg = readFlag(args, '--script');
        const res = await runPostPatchVerification({
          repositoryRoot: repoArg,
          ...(scriptArg ? { npmScript: scriptArg } : {}),
        });
        console.log(JSON.stringify(res, null, 2));
        if (!res.passed) {
          process.exitCode = 1;
        }
        break;
      }

      case 'prepare': {
        const repoArg = readFlag(args, '--repo') ?? process.cwd();
        const typeArg = (readFlag(args, '--type') ?? 'code_review') as Parameters<
          typeof taskManager.prepareTask
        >[0]['taskType'];
        const budgetArg = readFlag(args, '--budget');
        const promptArg =
          readFlag(args, '--prompt') ??
          'Review task lifecycle and browser automation error handling.';
        const prepared = taskManager.prepareTask({
          taskDescription: promptArg,
          taskType: typeArg,
          repositoryRoot: repoArg,
          ...(budgetArg ? { contextBudget: Number(budgetArg) } : {}),
        });
        console.log(
          JSON.stringify(
            {
              taskId: prepared.task.id,
              status: prepared.task.status,
              promptPath: prepared.task.promptPath,
              manifest: prepared.manifest,
            },
            null,
            2,
          ),
        );
        break;
      }

      case 'preview-patch': {
        const taskId = args[1];
        if (!taskId) {
          throw new Error('Usage: preview-patch <task_id> [--repo <path>]');
        }
        const task = taskStore.getTaskOrThrow(taskId);
        const repo = readFlag(args, '--repo') ?? task.repositoryRoot;
        if (!repo) {
          throw new Error('Repository root required (--repo <path>)');
        }
        const patchText = artifactStore.readPatch(task);
        console.log(JSON.stringify(previewPatch(patchText, repo), null, 2));
        break;
      }

      case 'apply-patch': {
        const taskId = args[1];
        const approved = args.includes('--approve');
        if (!taskId) {
          throw new Error('Usage: apply-patch <task_id> --approve [--repo <path>]');
        }
        const task = taskStore.getTaskOrThrow(taskId);
        const repo = readFlag(args, '--repo') ?? task.repositoryRoot;
        if (!repo) {
          throw new Error('Repository root required (--repo <path>)');
        }
        const patchText = artifactStore.readPatch(task);
        console.log(
          JSON.stringify(
            applyPatchSafely({
              taskId: task.id,
              patchText,
              repositoryRoot: repo,
              patchesDir: paths.patchesDir,
              approved,
              allowDirtyFiles: args.includes('--allow-dirty'),
            }),
            null,
            2,
          ),
        );
        break;
      }

      case 'rollback-patch': {
        const taskId = args[1];
        if (!taskId) {
          throw new Error('Usage: rollback-patch <task_id> [--repo <path>]');
        }
        const task = taskStore.getTaskOrThrow(taskId);
        console.log(
          JSON.stringify(
            rollbackPatch(task.id, paths.patchesDir, readFlag(args, '--repo') ?? task.repositoryRoot ?? undefined),
            null,
            2,
          ),
        );
        break;
      }

      case 'install': {
        const headlessFlag = args.includes('--headless')
          ? true
          : args.includes('--headed')
            ? false
            : undefined;
        const res = installAntiStudioBridge({
          paths,
          skipBuild: args.includes('--skip-build'),
          ...(headlessFlag !== undefined ? { headless: headlessFlag } : {}),
        });
        console.log(JSON.stringify(res, null, 2));
        console.log('\nNext step: Refresh MCP servers in Antigravity (Additional Options (...) > MCP Servers > Refresh, or restart Antigravity).');
        break;
      }

      case 'uninstall': {
        const res = uninstallAntiStudioBridge();
        console.log(JSON.stringify(res, null, 2));
        console.log('\nRemoved Anti-Studio Bridge global MCP entry and skill. Refresh MCP servers in Antigravity to unload.');
        break;
      }

      case 'doctor': {
        const report = runDoctor(paths, taskStore, settingsStore);
        console.log(JSON.stringify(report, null, 2));
        if (!report.overallOk) {
          process.exitCode = 1;
        }
        break;
      }

      case 'e2e': {
        const modelArg = readFlag(args, '--model');
        const thinkingArg = readFlag(args, '--thinking') as ThinkingLevel | undefined;
        const presetArg = readFlag(args, '--preset');
        const profileArg = readFlag(args, '--profile');
        const maxTokensArg = readFlag(args, '--max-tokens');
        const mediaResArg = readFlag(args, '--media-resolution');
        const searchOn = args.includes('--search');
        const promptArg =
          readFlag(args, '--prompt') ??
          'Respond with exactly one line confirming you received this Anti-Studio Bridge test prompt, plus your current model name.';

        if (thinkingArg && !THINKING_LEVELS.includes(thinkingArg)) {
          throw new Error(`Invalid --thinking level. Expected one of: ${THINKING_LEVELS.join(', ')}`);
        }

        if (presetArg) {
          settingsStore.applyPreset(presetArg);
        }

        if (modelArg || thinkingArg || profileArg || maxTokensArg || mediaResArg || searchOn) {
          settingsStore.updateSettings({
            ...(modelArg ? { selectedModel: modelArg } : {}),
            ...(thinkingArg ? { thinkingLevel: thinkingArg } : {}),
            ...(profileArg ? { systemProfileId: profileArg } : {}),
            ...(searchOn ? { tools: { googleSearchGrounding: true } } : {}),
            ...(maxTokensArg || mediaResArg
              ? {
                  advanced: {
                    ...(maxTokensArg ? { maxOutputTokens: Number(maxTokensArg) } : {}),
                    ...(mediaResArg ? { mediaResolution: mediaResArg } : {}),
                  },
                }
              : {}),
          });
        }

        const prepared = taskManager.prepareTask({
          taskDescription: promptArg,
          taskType: 'general_question',
          title: 'Anti-Studio Bridge E2E Round Trip Test',
        });

        console.log(`Prepared task: ${prepared.task.id}`);
        const activeTask = taskManager.beginSubmission(prepared.task.id, true);
        const orchestrator = new TaskOrchestrator(
          taskStore,
          artifactStore,
          settingsStore,
          taskManager,
          paths.configDir,
        );
        const { task: completed, result } = await orchestrator.executeTask({
          taskId: activeTask.id,
          browserClient: client,
          continueSession: false,
          maxPullRounds: 0,
        });
        console.log('\n--- E2E RESULT ---');
        console.log(JSON.stringify({
          taskId: completed.id,
          status: completed.status,
          modelUsed: result.modelUsed,
          thinkingLevel: result.thinkingLevel,
          durationMs: result.durationMs,
          resultPath: completed.resultPath,
          appliedSettings: result.appliedSettings,
        }, null, 2));
        console.log('\n--- RESPONSE TEXT ---');
        console.log(result.responseText);
        break;
      }

      default: {
        console.log(`Anti-Studio Bridge CLI

Commands:
  setup [--headless|--headed] [--skip-auth]
                                One-step setup: verify prereqs, authenticate Chrome if needed, and register globally
  status [--browser]            Check local config, SQLite, and optionally browser auth state
  auth                          Launch persistent Chrome profile for manual Google AI Studio sign-in
  list-models                   Discover available models from the visible AI Studio interface
  discover-settings [--model M] Discover supported thinking levels, tools, and advanced settings
  profiles [list|delete <id>]   Manage persistent system instruction profiles
  presets [list|apply <name>]   Manage saved configuration presets
  inspect-dom                   Dump visible UI controls (buttons/comboboxes/textboxes) for diagnostics
  prepare [--repo R] [--type T] [--budget N] [--prompt P]
                                Prepare a deterministic context bundle and inspect selected files
  route [--type T] [--prompt P] Deterministically route task to optimal preset/profile/budget
  plan [--repo R] [--type T] [--budget N] [--prompt P]
                                Plan oversized tasks into budget-bounded sequential sub-tasks
  verify-patch [--repo R] [--script S]
                                Run repository tests safely and output compact verification summary
  verify-selectors              Non-destructively probe live AI Studio UI selector landmarks
  analytics [--days N]          Show usage telemetry, error rates, and estimated quota savings
  prune [--older-than D] [--keep-recent N] [--apply] | [--delete <task_id>]
                                Preview or delete old task artifacts and SQLite rows
  preview-patch <task_id>       Extract and validate a task's unified diff without modifying files
  apply-patch <task_id> --approve
                                Apply a validated patch with backup creation
  rollback-patch <task_id>      Rollback an applied patch using its saved backup
  install [--skip-build] [--headless|--headed]
                                Build and register Anti-Studio Bridge globally in ~/.gemini/config/
  uninstall                     Remove Anti-Studio Bridge from ~/.gemini/config/ without touching other servers
  doctor                        Run environment, Chrome, SQLite, and Antigravity integration checks
  e2e [--model M] [--thinking L] [--preset P] [--profile ID] [--max-tokens N] [--media-resolution R] [--search] [--headless|--headed] [--prompt P]
                                Run a full end-to-end prompt round trip against Google AI Studio
`);
      }
    }
  } catch (err) {
    const bridgeErr = toAntiStudioBridgeError(err);
    console.error(JSON.stringify(bridgeErr.toJSON(), null, 2));
    process.exitCode = 1;
  } finally {
    await (client.disconnect ? client.disconnect() : client.close());
    taskStore.close();
  }
}

function readFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) {
    return undefined;
  }
  return args[idx + 1];
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
