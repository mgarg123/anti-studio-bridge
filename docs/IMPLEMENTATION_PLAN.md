# Anti-Studio Bridge Implementation Plan

Development proceeds strictly in phased milestones, verifying each phase end-to-end before advancing.

## Phase 1 — Foundation and Browser Round Trip (Current)

**Goal**: Deliver a working end-to-end MCP + Playwright round trip against the real Google AI Studio web UI.

Deliverables:
1. **Monorepo & Tooling**: Root `package.json` with npm workspaces, strict ESM TypeScript configuration, Vitest, Pino, Zod v4, `@modelcontextprotocol/server` v2, Playwright, `better-sqlite3`.
2. **`@anti-studio-bridge/shared`**:
   - Core domain types (`TaskType`, `TaskStatus`, `TaskRecord`, `ThinkingLevel`, `ModelInfo`, `RunSettings`, `SystemInstructionProfile`, `BrowserAuthState`).
   - Zod schemas for validation at all package and MCP boundaries.
   - Structured error hierarchy (`AntiStudioBridgeError` with typed error codes and actionable remediation hints).
   - Pino logger configured to write only to `stderr` (preserving MCP `stdout` JSON-RPC stream) with redaction.
   - Default configuration files (`config/defaults.json`, `config/profiles.json`, `config/models.json`, `config/exclusions.json`).
3. **`@anti-studio-bridge/task-engine`**:
   - SQLite database schema & `TaskStore` (`better-sqlite3` with WAL mode).
   - Task lifecycle state machine enforcing valid transitions and duplicate-submission protection.
   - Local artifact writer (`data/tasks/<task-id>/...`).
   - Settings/profile persistence (`RuntimeSettingsStore`).
4. **`@anti-studio-bridge/browser`**:
   - Persistent Chrome profile manager (`chromium.launchPersistentContext`) with macOS Chrome auto-detection and `ANTI_STUDIO_CHROME_PATH` override.
   - AI Studio navigator & authentication state detector (`authenticated`, `login_required`, `challenge_required`, `unknown`).
   - Dynamic model discovery & selection using accessible roles/labels/text (zero hardcoded model IDs).
   - Thinking level discovery/selection & basic system instruction injection.
   - Prompt submission, generation-start & completion detection, and response extraction.
   - Mock DOM / fixture tests covering state detection, extraction, and selector failure diagnostics.
5. **`@anti-studio-bridge/mcp-server` & `@anti-studio-bridge/cli`**:
   - Stdio MCP server exposing `anti_studio_status`, `anti_studio_list_models`, `anti_studio_get_settings`, `anti_studio_set_settings`, `anti_studio_prepare_task`, `anti_studio_submit_task`, `anti_studio_get_task_status`, `anti_studio_get_result`, `anti_studio_list_tasks`.
   - CLI utility (`anti-studio-bridge auth`, `anti-studio-bridge status`, `anti-studio-bridge list-models`, `anti-studio-bridge e2e`) for manual login and live round-trip verification.
6. **Phase 1 Verification**:
   - TypeScript typecheck (`npm run typecheck`) and build (`npm run build`).
   - Unit + mock-browser tests (`npm test`).
   - MCP server startup handshake test.
   - Live Chrome launch, manual user authentication if needed, and real AI Studio prompt round trip.

## Phase 2 — Configuration Management

- Full Run Settings support (tools: structured outputs, code execution, function calling, Google Search grounding, URL context; advanced: temperature, output length, stop sequences, media resolution, safety settings).
- Persistent CRUD for system instruction profiles (6 built-in templates + custom).
- Saved presets (`Best Quality`, `Balanced`, `Fast`, `Custom`) with dynamic capability verification (no silent fallback if a model lacks a setting).

## Phase 3 — Context Engine (`@anti-studio-bridge/context-engine`)

- Repository scanner respecting `.gitignore` and `config/exclusions.json` (plus secret/env exclusion).
- Import/dependency graph discovery (TypeScript/JS AST or Tree-sitter / regex fallback).
- Deterministic file ranking (task keywords, import proximity, directory relevance, test pairing).
- Token estimation (explicitly labeled as estimates) and budget enforcement.
- Integration into `anti_studio_prepare_task` so Antigravity receives only a compact manifest & summary.

## Phase 4 — Code Generation and Patch Engine (`@anti-studio-bridge/patch-engine`)

- Task-type-specific prompt templates encouraging complete unified diffs.
- Diff extractor & structural validator (path traversal, hunk context verification, git dirty-file protection).
- `anti_studio_preview_patch` and `anti_studio_apply_patch` (explicit approval required, automatic backup/rollback).

## Phase 5 — Global Antigravity Integration & Docs

- `anti-studio-bridge install` / `uninstall` safely merging into `~/.gemini/config/mcp_config.json` and `~/.gemini/config/skills/anti-studio-bridge/SKILL.md`.
- Complete documentation (`MCP_TOOLS.md`, `BROWSER_AUTOMATION.md`, `SECURITY.md`) and `.agents/skills/anti-studio-bridge/SKILL.md`.
