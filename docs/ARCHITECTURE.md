# Anti-Studio Bridge Architecture

Anti-Studio Bridge is a local AI engineering delegation platform implemented as a TypeScript npm-workspaces monorepo. Its core purpose is to minimize Antigravity model quota consumption by delegating substantial coding, architecture analysis, debugging, and code-generation workloads to user-selected models in Google AI Studio (`https://aistudio.google.com/`) via deterministic local tooling and Playwright browser automation.

## Core Design Principles

1. **Zero Paid LLM API Dependency**: Anti-Studio Bridge never calls Gemini, OpenAI, or other external inference APIs. All model reasoning happens inside the user's authenticated Google AI Studio browser session through visible UI interactions.
2. **Quota Optimization First**: Repository scanning, dependency discovery, token estimation, task state persistence, and patch validation all run locally and deterministically outside Antigravity's reasoning loop.
3. **Model-Agnostic Discovery**: Models and thinking levels are discovered dynamically from the live AI Studio interface rather than hardcoded.
4. **Separation of Concerns**: Each capability lives in a focused workspace package with explicit Zod-validated boundaries.
5. **Safe Local Execution**: Explicit user approval is required before modifying source files, secrets are filtered and redacted, and browser credentials remain isolated inside a dedicated persistent Chrome profile.

## Monorepo Package Topology

```text
anti-studio-bridge/
├── apps/
│   └── cli/                  # CLI for login setup, diagnostics, E2E test, and global Antigravity install
├── packages/
│   ├── shared/               # Domain types, Zod schemas, errors, redacting Pino logger, config paths
│   ├── browser/              # Playwright persistent Chrome session & AI Studio UI automation
│   ├── task-engine/          # SQLite task repository, lifecycle state machine, file artifact store
│   ├── context-engine/       # (Phase 3) Deterministic repo scanner, dependency graph, context bundler
│   ├── patch-engine/         # (Phase 4) Unified diff parser, path-traversal validator, safe patch applier
│   └── mcp-server/           # Official MCP TypeScript SDK stdio server exposing anti_studio_* tools
├── config/                   # User-editable defaults, profiles, exclusions, and system instructions
├── data/                     # Local runtime state (SQLite DB, browser profile, tasks, results, patches)
└── tests/                    # Unit tests, mock-fixture browser tests, and manual live integration tests
```

## Runtime Data Flow (Phase 1 Round Trip)

```text
Antigravity IDE
   │ (stdio JSON-RPC)
   ▼
@anti-studio-bridge/mcp-server
   ├── anti_studio_status ──────────► BrowserSession + TaskStore
   ├── anti_studio_list_models ─────► AiStudioController.discoverModels()
   ├── anti_studio_set_settings ────► SettingsStore / BrowserSession
   ├── anti_studio_prepare_task ────► TaskEngine.createTask() + SQLite + data/tasks/<id>/
   ├── anti_studio_submit_task ─────► BrowserExecutor -> Playwright (Chrome Profile) -> AI Studio UI
   ├── anti_studio_get_task_status ─► TaskStore (SQLite)
   └── anti_studio_get_result ──────► TaskArtifactStore (compact summary or full markdown)
```

## Browser Automation Architecture (`@anti-studio-bridge/browser`)

Playwright drives a real local Google Chrome executable using `chromium.launchPersistentContext(profileDir)` so authentication state persists across runs without touching the user's personal Chrome profile.

The browser package is split into focused modules:
- `session/`: Persistent Chrome launch, macOS Chrome executable resolution, singleton lock/ownership, clean shutdown, and state inspection.
- `navigation/`: Navigation to `https://aistudio.google.com/prompts/new_chat`, auth-wall / CAPTCHA / login detection without bypassing security gates.
- `ai-studio/`: Model selector discovery, model selection, DOM diagnostics on selector drift.
- `settings/`: Run Settings drawer/panel automation (thinking level, system instructions, temperature/tools/advanced settings).
- `submission/`: Prompt input injection and Run submission with start-of-generation verification.
- `extraction/`: Streaming completion detection (Run/Stop button state + DOM stability), response text extraction, and separation from thinking traces where applicable.

## Persistence & Storage Layout

- **SQLite (`data/anti-studio-bridge.db`)**: Stores task records, lifecycle transitions (`CREATED` -> `PREPARING_CONTEXT` -> `READY` -> `SUBMITTING` -> `GENERATING` -> `COMPLETED` | `FAILED` | `CANCELLED`), model/profile metadata, error diagnostics, and idempotency guards.
- **Task Artifacts (`data/tasks/<task-id>/`)**:
  - `task.json`: Canonical task metadata snapshot.
  - `context-manifest.json`: File list and budget metadata.
  - `context-summary.md`: Compact summary and prompt payload.
  - `anti-studio-response.md`: Full extracted model response.
  - `metadata.json`: Applied browser settings, timings, and diagnostics.
- **Browser Profile (`data/browser-profile/`)**: Isolated Chrome user-data directory (gitignored).

## Security Boundaries

- **Stdio-only MCP Transport**: No open network ports for MCP control.
- **Secret Redaction**: Pino logger redacts sensitive keys (`cookie`, `token`, `authorization`, `password`, `apiKey`, `secret`) and patterns before writing to stderr or log files.
- **No Auth/CAPTCHA Bypass**: When Google login, 2FA, or anti-bot verification appears, Anti-Studio Bridge halts automation and instructs the user to complete authentication manually in the visible browser window.
- **Workspace & Path Safety**: All task/result paths are resolved and verified against allowed directories to prevent path traversal.
