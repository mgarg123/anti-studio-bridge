# Anti-Studio Bridge

![Node.js >=22](https://img.shields.io/badge/Node.js-%3E%3D22-339933) ![TypeScript](https://img.shields.io/badge/TypeScript-ESM-3178C6) ![MCP](https://img.shields.io/badge/MCP-stdio%20v2-6E56CF) ![Playwright](https://img.shields.io/badge/Playwright-Chrome-2EAD33) ![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)

**Local AI Engineering Delegation Platform** that bridges **Antigravity IDE** to **Google AI Studio** (`https://aistudio.google.com/`) through a local `stdio` MCP server and persistent Chrome Playwright automation—without depending on paid model APIs.

## Table of Contents

- [Overview & Why Anti-Studio Bridge?](#overview--why-anti-studio-bridge)
- [How It Works & Architecture](#how-it-works--architecture)
- [Prerequisites](#prerequisites)
- [Installation & Quick Start](#installation--quick-start)
- [Configuration & Environment Variables](#configuration--environment-variables)
- [Delegation Workflow](#delegation-workflow)
- [MCP Tools, Resources & Prompts Reference](#mcp-tools-resources--prompts-reference)
- [CLI Reference](#cli-reference)
- [Security & Safety Model](#security--safety-model)
- [Development & Testing](#development--testing)
- [Troubleshooting](#troubleshooting)
- [Documentation](#documentation)

## Overview & Why Anti-Studio Bridge?

Anti-Studio Bridge lets you offload heavy multi-file reasoning, architecture analysis, debugging, code review, and code generation from Antigravity IDE to models running in your authenticated Google AI Studio browser session.

- **Minimize Antigravity quota usage**: Deterministic repository scanning, `oxc-parser` AST dependency ranking and symbol slicing, token estimation, task persistence, and patch validation all run locally outside Antigravity's reasoning loop.
- **Zero paid LLM API dependency**: Never calls Gemini, OpenAI, or other external inference APIs. All inference runs in your real Google Chrome session at `https://aistudio.google.com/`.
- **Dynamic model & Run Settings discovery**: Discovers whatever models, thinking levels, tools, and advanced settings are currently exposed in your Google AI Studio UI (`list-models` / `discover-settings`) instead of hardcoding model IDs.
- **Safe Patch Engine**: Extracts unified diffs (with automatic hunk-count repair) or structured JSON search/replace edits (`{ files: [{ path, mode, edits, content }] }`) converted locally into unified diffs, validates path containment, symlink safety, hunk integrity, and `git status` cleanliness, requires explicit user approval (`approved: true`) before modifying files, and creates backup snapshots for rollback.
- **Globally reusable across repositories**: Installs once into `~/.gemini/config/` (MCP server config + delegation skill) and handles tasks for any local repository.

## How It Works & Architecture

```text
Antigravity IDE
   │  (stdio JSON-RPC; diagnostics strictly on stderr)
   ▼
@anti-studio-bridge/mcp-server (anti_studio_* tools, resources, prompts)
   ├── Context Engine (@anti-studio-bridge/context-engine)
   │     └── .gitignore + secret filter, AST graph & slicing, token budget bundler
   ├── Task Engine (@anti-studio-bridge/task-engine)
   │     └── SQLite (node:sqlite WAL), task lifecycle, routing/planning, artifacts
   ├── Patch Engine (@anti-studio-bridge/patch-engine)
   │     └── Unified diff validation, preview, backup/rollback, safe test runner
   └── Browser Automation (@anti-studio-bridge/browser)
         └── Shared Unix-socket browser broker daemon ──► Playwright launchPersistentContext
               └── Real Google Chrome (dedicated data/browser-profile/) ──► Google AI Studio UI
```

### Workspace Packages & Apps

| Package / App | Responsibility |
| --- | --- |
| `apps/cli` | CLI (`npm run cli -- <command>`) for auth, discovery, diagnostics, routing, planning, patching, analytics, pruning, E2E testing, and global install/uninstall. |
| `packages/shared` (`@anti-studio-bridge/shared`) | Domain types, Zod v4 schemas, `AntiStudioBridgeError`, `resolveSafeSubpath` path safety, config path resolution, and stderr-only redacting Pino logger. |
| `packages/context-engine` | Nested `.gitignore` & secret-aware repo scanner, `oxc-parser` AST import/caller graph, symbol slicing (>220 lines), deterministic ranker, token estimation, and line-numbered context bundler. |
| `packages/patch-engine` | Unified diff extractor/parser, symlink-safe path-traversal & git dirty-file validator, previewer, backup/rollback applier, and safe `execFile` post-patch test verifier. |
| `packages/task-engine` | SQLite (`node:sqlite` WAL mode) task lifecycle store, artifact writer, settings/profiles/presets store, deterministic router & planner, analytics, and task pruning. |
| `packages/browser` (`@anti-studio-bridge/browser`) | Persistent Chrome session manager, AI Studio navigator, auth/challenge state detector, dynamic model & Run Settings automation, prompt submitter, streaming response extractor, and DOM diagnostics. |
| `packages/mcp-server` (`@anti-studio-bridge/mcp-server`) | Official `@modelcontextprotocol/server` v2 stdio MCP server (`anti-studio-bridge-mcp`) exposing `anti_studio_*` tools, `anti-studio://*` resources, and delegation prompts. |

### Local Data Layout (`data/`)

- `data/anti-studio-bridge.db`: SQLite database storing tasks, lifecycle transitions (`CREATED` -> `PREPARING_CONTEXT` -> `READY` -> `SUBMITTING` -> `THINKING` -> `GENERATING` -> `COMPLETED` \| `FAILED` \| `CANCELLED`), settings, discovered models, and telemetry.
- `data/tasks/<task-id>/`: Task artifacts (`task.json`, `context-manifest.json`, `context-summary.md`, `anti-studio-response.md`, `metadata.json`).
- `data/patches/`: Extracted unified diffs and pre-apply backup snapshots used for rollback.
- `data/browser-profile/`: Isolated persistent Chrome user-data directory (gitignored).

## Prerequisites

- **Node.js `>= 22.13.0`** (tested on `v24.12.0`, uses built-in `node:sqlite`—no C++ build tools or native compilation required).
- **Google Chrome** (or Chromium / Edge on Windows) installed locally—auto-detected across macOS, Windows, and Linux, or configurable via `ANTI_STUDIO_CHROME_PATH` or `config/defaults.json`.
- **A Google account** with access to [Google AI Studio](https://aistudio.google.com/).

## Installation & Quick Start

```bash
# 1. Clone and install (automatically builds all workspaces)
git clone https://github.com/mgarg123/anti-studio-bridge.git
cd anti-studio-bridge
npm install

# 2. One-step setup: checks prereqs, opens Chrome for Google sign-in if needed, and registers globally
npm run setup

# Or register with headless Chrome enabled by default:
npm run setup -- --headless
```

If you prefer running individual steps manually:

```bash
npm run cli -- auth             # Authenticate once in the persistent Chrome profile
npm run cli -- doctor           # Verify Node, SQLite, Chrome, and Antigravity integration
npm run cli -- list-models      # Discover live AI Studio models
npm run cli -- e2e              # Run a live end-to-end prompt round trip
npm run install:global          # Register globally in ~/.gemini/config/
```

After `npm run install:global`, refresh MCP servers in Antigravity (**Additional Options (`...`) > MCP Servers > Refresh**) or start a new session.

To uninstall only Anti-Studio Bridge's global MCP entry and skill without touching other servers:

```bash
npm run uninstall:global
```

## Configuration & Environment Variables

### Environment Variables (`.env.example`)

Copy `.env.example` to `.env` if you want to override runtime paths, browser executable location, or logging behavior:

| Variable | Default (`.env.example`) | Description |
| --- | --- | --- |
| `ANTI_STUDIO_CHROME_PATH` | `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"` | Path to the local Google Chrome executable (macOS default shown). |
| `ANTI_STUDIO_DATA_DIR` | `"./data"` | Override the local data directory for SQLite, tasks, patches, and `browser-profile/` (defaults to `<repo>/data`). |
| `ANTI_STUDIO_HEADLESS` | `"false"` | Run Chrome headless; `"false"` is recommended for initial `auth` (`true` / `1` supported once signed in). |
| `ANTI_STUDIO_BACKGROUND_LAUNCH` | `"true"` | On macOS, launch headed Chrome in the background (`open -g -n`) without stealing window focus (ignored for `auth`). |
| `ANTI_STUDIO_BROWSER_IDLE_TIMEOUT_MS` | `"120000"` | Automatically close idle Chrome context after N ms to release the `data/browser-profile/` lock (`0` disables). |
| `ANTI_STUDIO_DISABLE_BROKER` | `"0"` | Set to `"1"` to bypass the shared Unix-socket browser broker daemon and run Chrome in-process. |
| `ANTI_STUDIO_LOG_LEVEL` | `"info"` | Pino logging level: `trace \| debug \| info \| warn \| error`. |
| `ANTI_STUDIO_LOG_PRETTY` | `"0"` | Set to `"1"` for human-readable logs on `stderr` (MCP never logs to `stdout`). |

### Configuration Files (`config/`)

- **`config/defaults.json`**: Default AI Studio URL (`https://aistudio.google.com/prompts/new_chat`), Chrome executable path, headless flag, `browserIdleTimeoutMs` (`600000`), timeouts (`navigationTimeoutMs`: `45000`, `actionTimeoutMs`: `15000`, `generationTimeoutMs`: `600000`), `defaultContextBudgetTokens` (`64000`), and initial model/preset/profile/thinking defaults (`selectedModel`: `"Gemini 4 Neon"`, `selectedPreset`: `"Best Quality"`, `selectedSystemProfileId`: `"senior-software-engineer"`, `thinkingLevel`: `"High"`).
- **`config/profiles.json`**:
  - **Built-in System Instruction Profiles**: `senior-software-engineer`, `code-reviewer`, `implementation-engineer`, `architecture-expert`, `debugging-expert`, and `minimal-response` (plus user-created profiles via `anti_studio_manage_profiles`).
  - **Built-in Configuration Presets**: `Best Quality` (`High` thinking), `Balanced` (`Medium` thinking), `Fast` (`Low` thinking), and `Custom` (plus user-saved presets via `anti_studio_manage_presets`).
- **`config/exclusions.json`**: Default excluded directories (`node_modules`, `.git`, `dist`, `build`, `out`, `coverage`, `.next`, `.nuxt`, `.turbo`, `.cache`, `data/browser-profile`), excluded file globs (`.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.crt`, `*.cer`, `id_rsa`, `id_ed25519`, `*credentials*.json`, `*secrets*.json`, lockfiles), and excluded binary/asset extensions (`.png`, `.jpg`, `.pdf`, `.sqlite`, `.db`, etc.).

## Delegation Workflow

Anti-Studio Bridge ships with an Antigravity delegation skill at [`.agents/skills/anti-studio-bridge/SKILL.md`](.agents/skills/anti-studio-bridge/SKILL.md) (copied to `~/.gemini/config/skills/anti-studio-bridge/SKILL.md` during `npm run install:global`). The standard quota-saving lifecycle is:

1. **Check status & configure settings**:
   - Call `anti_studio_status` (leave `launch_browser` false unless verifying live browser auth).
   - Optionally call `anti_studio_list_models`, `anti_studio_discover_settings`, or `anti_studio_set_settings` to choose a model, thinking level, profile, or preset.
2. **Plan or prepare context deterministically**:
   - For oversized multi-package repositories, call `anti_studio_plan_task` to split work into budget-bounded sequential sub-tasks.
   - Call `anti_studio_prepare_task` with `repository_root`, `task_type`, `task_description`, optional `auto_route: true` (automatic preset/profile/budget selection), optional `strict_included_only: true` (skip padding extra repo files beyond `included_files`), and optional `previous_task_id` (skips unchanged files in follow-ups).
   - Optionally inspect the selected manifest and summary before submission with `anti_studio_inspect_context`.
3. **Submit & await**:
   - Call `anti_studio_submit_task` with `task_id`. Use `wait_for_completion: false` + `anti_studio_await_task` (exits immediately when done) for long `High` thinking tasks, `continue_session` (defaults to `true` when `previous_task_id` or `chat_url` is set) to resume the exact AI Studio thread, or `anti_studio_cancel_task` to abort.
4. **Retrieve compact results**:
   - Call `anti_studio_get_result` with `mode: "compact"` (default, returns summary + changed files + patch validation status) to avoid bloating Antigravity context, or `mode: "full"` / resource `anti-studio://tasks/{taskId}/response` when full output is needed.
5. **Preview patch & obtain explicit user approval**:
   - Call `anti_studio_preview_patch` to extract and validate the unified diff (path/symlink containment, hunk integrity, and `git status` cleanliness) without touching files.
   - Present the diff summary to the user and wait for explicit authorization.
6. **Apply, verify, or rollback**:
   - Only after explicit approval, call `anti_studio_apply_patch` with `approved: true` (automatically saves a rollback backup in `data/patches/`).
   - Call `anti_studio_verify_patch` to run repository tests cleanly and return a compact summary. If needed, restore original files with `anti_studio_rollback_patch`.

## MCP Tools, Resources & Prompts Reference

See [docs/MCP_TOOLS.md](docs/MCP_TOOLS.md) for the full reference.

### Tools (`anti_studio_*`)

| Category | Tool | Purpose |
| --- | --- | --- |
| Discovery & Health | `anti_studio_status` | Server health, browser auth/headless state, queue snapshot, active settings, optional `close_browser` / `verify_selectors`. |
| Discovery & Health | `anti_studio_list_models` | Discover models from the visible AI Studio UI (`use_cache?`, `include_descriptions?`). |
| Discovery & Health | `anti_studio_discover_settings` | Inspect visible Run Settings (thinking levels, tools, advanced controls) for a model. |
| Configuration | `anti_studio_get_settings` | Retrieve active `RunSettings`, profile IDs, preset summaries, and last discovery timestamp. |
| Configuration | `anti_studio_set_settings` | Update model, thinking level, profile, custom instructions, preset, tools, or advanced settings. |
| Configuration | `anti_studio_manage_profiles` | `list`, `create`, `update`, or `delete` persistent system instruction profiles. |
| Configuration | `anti_studio_manage_presets` | `list`, `save`, `apply`, or `delete` configuration presets. |
| Planning & Context | `anti_studio_route_task` | Deterministic routing recommending preset, profile, thinking level, and context budget. |
| Planning & Context | `anti_studio_plan_task` | Split oversized multi-module tasks into budget-bounded sequential sub-tasks. |
| Planning & Context | `anti_studio_prepare_task` | Scan repo deterministically, bundle context under budget, and return compact manifest + `task_id`. |
| Planning & Context | `anti_studio_inspect_context` | Inspect `context-manifest.json`, `context-summary.md`, and optional prompt preview. |
| Execution | `anti_studio_submit_task` | Queue and run a prepared task (`wait_for_completion?`, `priority?`, `continue_session?`, `chat_url?`, `timeout_ms?`, `force_resubmit?`). |
| Execution | `anti_studio_await_task` | Long-poll up to `timeout_ms` (default 45s), returning immediately on completion with the compact result. |
| Execution | `anti_studio_cancel_task` | Cancel a queued or active task (clicks Stop in AI Studio if generating). |
| Execution | `anti_studio_get_task_status` | Poll SQLite task lifecycle state. |
| Execution | `anti_studio_get_result` | Retrieve completed output in `compact` (default: summary, changed files, patch status) or `full` mode. |
| Execution | `anti_studio_list_tasks` | List recent tasks (`status?`, `limit?`). |
| Patch & Verify | `anti_studio_preview_patch` | Extract and validate unified diff (realpath, hunks, git dirty check; `include_diff?`). |
| Patch & Verify | `anti_studio_apply_patch` | Apply validated diff with `approved: true`, saving a rollback backup snapshot. |
| Patch & Verify | `anti_studio_rollback_patch` | Restore original files and delete newly created files from backup. |
| Patch & Verify | `anti_studio_verify_patch` | Safely run project tests (`npm test`, `cargo test`, `go test`, `pytest`, or `npm_script`) via `execFile`. |
| Telemetry & Retention | `anti_studio_analytics` | Query SQLite telemetry, model stats, error codes, and estimated quota savings (`window_days?`). |
| Telemetry & Retention | `anti_studio_prune_tasks` | Delete a specific task (`delete_task_id`) or prune old tasks/artifacts (`older_than_days`, `keep_recent`, `dry_run`). |

### Resources (`anti-studio://*`)

| URI | MIME Type | Description |
| --- | --- | --- |
| `anti-studio://analytics/summary` | `application/json` | Usage analytics and estimated Antigravity quota savings summary. |
| `anti-studio://tasks/{taskId}/response` | `text/markdown` | Full extracted AI Studio markdown response for a task. |
| `anti-studio://tasks/{taskId}/patch` | `text/x-diff` | Extracted unified diff artifact for a task. |
| `anti-studio://tasks/{taskId}/manifest` | `application/json` | Deterministic context manifest (`context-manifest.json`) for a task. |

### MCP Prompts

| Prompt | Arguments | Purpose |
| --- | --- | --- |
| `delegate-review` | `repository_root`, `focus` | Structured delegation workflow for multi-file code/architecture review. |
| `delegate-implementation` | `repository_root`, `feature` | Structured delegation workflow for feature implementation with patch preview/approval. |
| `delegate-debugging` | `repository_root`, `symptom` | Structured delegation workflow for root-cause debugging and fix verification. |

## CLI Reference

Run commands via `npm run cli -- <command>` (or `node apps/cli/dist/index.js <command>` after `npm run build`). Run with no arguments or `help` to print the usage summary.

| Command | Description |
| --- | --- |
| `status [--browser]` | Check local config, SQLite, and optionally launch/inspect browser auth state. |
| `auth` | Launch persistent Chrome profile (`data/browser-profile/`) for manual Google AI Studio sign-in. |
| `list-models` | Discover available models from the visible AI Studio interface and cache them. |
| `discover-settings [--model M]` | Discover supported thinking levels, tools, and advanced settings for a model. |
| `profiles [list \| delete <id>]` | List or delete persistent system instruction profiles. |
| `presets [list \| apply <name>]` | List or apply saved configuration presets. |
| `inspect-dom` | Dump visible AI Studio UI controls (buttons, comboboxes, textboxes) for diagnostics. |
| `verify-selectors` | Non-destructively probe live AI Studio UI selector landmarks (exits non-zero on failure). |
| `prepare [--repo R] [--type T] [--budget N] [--prompt P]` | Prepare a deterministic context bundle and inspect selected files. |
| `route [--type T] [--prompt P]` | Deterministically route a task to an optimal preset, profile, and budget. |
| `plan [--repo R] [--type T] [--budget N] [--prompt P]` | Plan oversized tasks into budget-bounded sequential sub-tasks. |
| `preview-patch <task_id> [--repo <path>]` | Extract and validate a task's unified diff without modifying files. |
| `apply-patch <task_id> --approve [--repo <path>] [--allow-dirty]` | Apply a validated patch with backup creation (requires `--approve`). |
| `rollback-patch <task_id> [--repo <path>]` | Rollback an applied patch using its saved backup. |
| `verify-patch [--repo R] [--script S]` | Run repository tests safely and output a compact verification summary. |
| `analytics [--days N]` | Show usage telemetry, error rates, artifact disk summary, and estimated quota savings. |
| `prune [--older-than D] [--keep-recent N] [--apply] \| [--delete <task_id>]` | Preview (`dry-run` default) or delete old task artifacts and SQLite rows (defaults: 14 days, keep 20). |
| `install [--skip-build] [--headless\|--headed]` | Build and register Anti-Studio Bridge globally in `~/.gemini/config/`. |
| `uninstall` | Remove Anti-Studio Bridge from `~/.gemini/config/` without touching other servers. |
| `doctor` | Run environment, Chrome, SQLite, and Antigravity integration checks (also `npm run doctor`). |
| `e2e [--model M] [--thinking L] [--preset P] [--profile ID] [--max-tokens N] [--media-resolution R] [--search] [--headless\|--headed] [--prompt P]` | Run a full end-to-end prompt round trip against Google AI Studio. |

## Security & Safety Model

See [docs/SECURITY.md](docs/SECURITY.md) for full details.

- **Isolated browser session & zero credential storage**: Uses a dedicated Chrome user-data directory (`data/browser-profile/`), never reads your personal Chrome profile, and never stores Google passwords, OAuth tokens, or API keys.
- **Manual login & CAPTCHA policy**: Never attempts to bypass Google sign-in, 2FA, or CAPTCHA/security challenges. Automation halts and instructs the user to authenticate manually in the visible Chrome window.
- **Stdio-only MCP transport**: Binds strictly to `stdin`/`stdout` with no listening HTTP or TCP ports.
- **Secret & `.gitignore` filtering**: Respects nested `.gitignore` and `config/exclusions.json` (`.env*`, `*.pem`, `*.key`, SSH keys, credential/secret JSON files), scans file contents for private-key PEM headers, and rejects symlinks escaping `repository_root`.
- **Path traversal & patch safety**: `resolveSafeSubpath` and `validateParsedPatch` block path traversal and forbid patching `.git/`, `.env*`, or key/certificate files. Dirty working-tree overwrites are blocked by default, explicit `approved: true` is required to apply patches, and backups enable atomic rollback.
- **Stderr-only redacted logs**: Pino writes structured logs strictly to `stderr` (fd 2) and redacts sensitive keys (`password`, `token`, `cookie`, `cookies`, `authorization`, `apiKey`, `secret`) and bearer/API-key patterns.

## Development & Testing

```bash
# Typecheck all TypeScript project references
npm run typecheck

# Build all packages and apps
npm run build

# Run automated unit, mock-browser, and MCP stdio integration tests (Vitest)
npm test

# Watch mode during development
npm run test:watch

# Clean build artifacts across workspaces
npm run clean

# Start the stdio MCP server directly
npm run mcp
```

Automated tests (`npm test`) run offline using unit tests, mock-browser DOM fixtures, and MCP stdio handshake/integration tests. To run the manual live integration test against Google AI Studio (requires prior `npm run cli -- auth` login):

```bash
npx tsx tests/integration/live-aistudio.manual.ts
```

## Troubleshooting

- **`AUTH_REQUIRED` (`login_required`)**: Your dedicated Chrome profile is not signed in to Google AI Studio. Run `npm run cli -- auth` and complete sign-in manually in the open Chrome window.
- **`CHALLENGE_REQUIRED` (`challenge_required`)**: Google presented a 2FA prompt or CAPTCHA/anti-bot check. Complete verification manually in the visible Anti-Studio Bridge Chrome window; automation intentionally pauses rather than bypassing security gates.
- **`BROWSER_NOT_AVAILABLE` or Chrome profile lock**: Another Anti-Studio Bridge CLI or MCP server process (or leftover Chrome instance) may be using `data/browser-profile/`. The MCP server automatically closes Chrome on `stdin` disconnect and after `browserIdleTimeoutMs` (default 10 minutes) of inactivity; if another window is actively running a task, wait for it to finish or call `anti_studio_status` with `close_browser: true` from that session, then check `npm run doctor` or `npm run cli -- status --browser`.
- **Chrome executable not found**: Set `ANTI_STUDIO_CHROME_PATH` in `.env` (or `chromeExecutablePath` in `config/defaults.json`) to your Google Chrome binary (macOS default: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`).
- **`SELECTOR_DRIFT` / `SETTING_UNAVAILABLE`**: Google AI Studio's UI may have changed, or the active model does not expose a requested Run Setting (for example, `temperature`). Run `npm run cli -- verify-selectors`, `npm run cli -- inspect-dom`, or `npm run cli -- discover-settings` to inspect live UI landmarks and supported controls.

## Documentation

- [Architecture](docs/ARCHITECTURE.md) — Monorepo topology, runtime data flow, storage layout, and security boundaries.
- [MCP Tools Reference](docs/MCP_TOOLS.md) — Full specification of all `anti_studio_*` tools, `anti-studio://*` resources, and MCP prompts.
- [Browser Automation Guide](docs/BROWSER_AUTOMATION.md) — Persistent Chrome profile, auth states, selector strategy, and live test instructions.
- [Security Architecture](docs/SECURITY.md) — Threat model, secret filtering, path traversal protection, patch safety, and log redaction.
- [Technical Decisions](docs/TECHNICAL_DECISIONS.md) — Design rationale for MCP SDK v2, `node:sqlite`, stderr logging, real Chrome, async polling, and resilient selectors.

## License

This project is licensed under the [MIT License](LICENSE).
