# Technical Decisions

## TD-001: Official MCP Server SDK v2 (`@modelcontextprotocol/server` + `zod` v4)
- **Decision**: Use `@modelcontextprotocol/server` (`^2.4.0`) with `@modelcontextprotocol/server/stdio` (`StdioServerTransport` / `serveStdio`) and `zod` (`^4.x`).
- **Rationale**: `@modelcontextprotocol/server` v2 is the current official modular TypeScript MCP server package, lighter than the monolithic v1 `@modelcontextprotocol/sdk`, natively ESM, and supports Zod v4 schemas directly for tool registration.
- **Consequence**: All packages use `"type": "module"` and NodeNext/Node16 ESM imports.

## TD-002: Zero-Native-Build SQLite via `node:sqlite`
- **Decision**: Use Node.js built-in `node:sqlite` (`DatabaseSync`) for SQLite task persistence.
- **Rationale**: Using `node:sqlite` (unflagged in Node.js `>=22.13.0` and `24.x`) eliminates native C++ addon compilation (`node-gyp` / Visual Studio Build Tools on Windows), making `npm install` work cleanly across Windows, macOS, and Linux with zero native build dependencies.
- **Consequence**: Requires Node.js `>=22.13.0`. MCP stdio remains unaffected because JSON-RPC uses `stdout` while any runtime warnings go to `stderr`.

## TD-003: Logging Strictly to `stderr` via Pino
- **Decision**: Configure Pino in `@anti-studio-bridge/shared` to write structured JSON (or pretty logs when `ANTI_STUDIO_LOG_PRETTY=1`) exclusively to `process.stderr` (fd 2), with built-in key/path redaction.
- **Rationale**: MCP stdio servers communicate over `stdin`/`stdout`. Any stray `console.log` or logger output on `stdout` corrupts the JSON-RPC framing.

## TD-004: Playwright `launchPersistentContext` with Real Chrome
- **Decision**: Use Playwright's `chromium.launchPersistentContext` pointed at `data/browser-profile` and auto-detect the system Google Chrome / Chromium binary across macOS, Windows, and Linux (configurable via `ANTI_STUDIO_CHROME_PATH` or `config/defaults.json`), falling back to Playwright's Chromium channel only if explicitly configured.
- **Rationale**: Google authentication frequently rejects bundled Chromium or ephemeral contexts and requires a real Chrome installation with persistent profile state. Using a dedicated profile inside `data/browser-profile` isolates Anti-Studio Bridge from the user's personal browser profile and cookies.

## TD-005: Async Task Submission + Polling (`anti_studio_submit_task` / `anti_studio_get_task_status` / `anti_studio_get_result`)
- **Decision**: `anti_studio_submit_task` supports both synchronous completion (default with configurable wait or background execution mode) and non-blocking status polling via `anti_studio_get_task_status` + `anti_studio_get_result`.
- **Rationale**: Long-running AI Studio generations (e.g., High / Extra High thinking) can take 30–180+ seconds. Decoupling submission from polling prevents MCP tool-call timeouts and saves Antigravity context. In Phase 1, `anti_studio_submit_task` can either await completion up to a bounded wait or run in background inside the MCP server process while updating SQLite state transitions in real time.

## TD-006: Resilient Accessible-Role & Multi-Strategy DOM Selectors
- **Decision**: Encapsulate all Google AI Studio DOM interactions in `@anti-studio-bridge/browser` behind structured adapter modules with diagnostic snapshots on failure.
- **Rationale**: AI Studio is an Angular/Material web app whose CSS class names change across deployments, whereas ARIA roles (`combobox`, `textbox`, `button`, `option`, `menuitem`), `aria-label` attributes, and visible text labels remain much more stable. On failure, the adapter captures visible landmark diagnostics (without leaking cookies/tokens) so failures are debuggable rather than silent.
