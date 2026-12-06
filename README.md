# AIStudio Bridge

**Local AI Engineering Delegation Platform** that bridges **Antigravity IDE** to **Google AI Studio** (`https://aistudio.google.com/`) through a local stdio MCP server and persistent Chrome Playwright automation—without depending on paid model APIs.

## Why AIStudio Bridge?

- **Minimize Antigravity quota usage**: Deterministic repository scanning, dependency ranking, token estimation, task persistence, and patch validation run locally outside Antigravity's reasoning loop.
- **Model-agnostic**: Dynamically discovers whatever models and thinking levels are visible in your Google AI Studio session (`Gemini 4 Neon`, `Gemini 4 Hydrogen`, `Gemini 4 Carbon`, `Gemini 4 Argon`, etc.).
- **Safe code transfer**: Extracts unified diffs from AI Studio responses, validates paths/hunks/git cleanliness, requires explicit user approval before applying, and supports rollback backups.
- **Globally reusable**: Installs once into `~/.gemini/config/` and delegates tasks for any local repository.

## Prerequisites

- Node.js `>= 22` (tested on `v24.12.0`)
- Google Chrome installed (macOS default: `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, configurable via `AISTUDIO_CHROME_PATH`)
- A Google account with access to https://aistudio.google.com/

## Quick Start

```bash
# 1. Install dependencies and build all workspaces
npm install
npm run build

# 2. Authenticate once in the dedicated persistent Chrome profile
npm run cli -- auth

# 3. Verify environment and live AI Studio discovery
npm run cli -- doctor
npm run cli -- list-models
npm run cli -- discover-settings

# 4. Run a live end-to-end prompt round trip
npm run cli -- e2e

# 5. Register globally in Antigravity (~/.gemini/config/mcp_config.json + skill)
npm run install:global
```

After `npm run install:global`, refresh MCP servers in Antigravity (**Additional Options (`...`) > MCP Servers > Refresh**) or start a new session.

To uninstall only AIStudio Bridge's global MCP entry and skill without touching other servers:

```bash
npm run uninstall:global
```

## Workspace Architecture

- `packages/shared`: Types, Zod v4 schemas, `AiStudioBridgeError`, path safety, stderr redacting Pino logger.
- `packages/context-engine`: `.gitignore`/secret-aware repo scanner, import/caller dependency graph, deterministic ranker, line-numbered context bundler.
- `packages/patch-engine`: Unified diff extractor/parser, path-traversal & git dirty-file validator, previewer, backup/rollback applier.
- `packages/task-engine`: SQLite (`better-sqlite3`) task lifecycle store, artifact writer, persistent profiles & presets store.
- `packages/browser`: Persistent Chrome session, AI Studio navigator, dynamic model & Run Settings automation, prompt submitter, response extractor.
- `packages/mcp-server`: Official `@modelcontextprotocol/server` v2 stdio MCP server (`aistudio_*` tools).
- `apps/cli`: CLI for `auth`, `status`, `list-models`, `discover-settings`, `verify-selectors`, `route`, `plan`, `prepare`, `preview-patch`, `apply-patch`, `rollback-patch`, `verify-patch`, `analytics`, `prune`, `install`, `uninstall`, `doctor`, and `e2e`.

## Testing

```bash
# Typecheck + automated unit, mock-browser, and MCP stdio tests
npm run typecheck
npm test
```

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/MCP_TOOLS.md](docs/MCP_TOOLS.md), [docs/BROWSER_AUTOMATION.md](docs/BROWSER_AUTOMATION.md), and [docs/SECURITY.md](docs/SECURITY.md) for detailed documentation.
