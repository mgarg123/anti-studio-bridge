# Anti-Studio Bridge MCP Reference

The Anti-Studio Bridge MCP server (`@anti-studio-bridge/mcp-server`) runs over `stdio` JSON-RPC (`stdin`/`stdout`), logging structured diagnostics exclusively to `stderr`.

## Tools (10 Consolidated High-Signal Tools)

### Health & Configuration
- **`anti_studio_status`**: Check MCP server health, browser auth/headless state, queue snapshot, active settings, and optional `close_browser` / `verify_selectors` checks.
- **`anti_studio_config`**: Action-dispatched configuration and discovery (`action: "get_settings" | "set_settings" | "list_models" | "discover_settings" | "manage_profiles" | "manage_presets"`).

### Delegation, Context & Execution
- **`anti_studio_delegate`**: One-shot compound delegation (`route + prepare + submit + await`) with MCP `notifications/progress` updates when `progressToken` is provided, compact result extraction, and automatic non-destructive `patchPreview` when a diff is detected.
- **`anti_studio_prepare_task`**: Scan `repository_root` deterministically (nested `.gitignore`, secret filtering/redaction, `oxc-parser` AST dependency graph + symbol slicing, `previous_task_id`/`chat_url` ledger dedup, `attachments`, `reference_urls`, `auto_route`), save bundle locally, and return compact manifest + `task_id`.
- **`anti_studio_inspect_context`**: Inspect `context-manifest.json`, `context-summary.md`, and optional prompt preview prior to submission.
- **`anti_studio_submit_task`**: Queue and execute a prepared task (`wait_for_completion?`, `priority?`, `continue_session?`, `timeout_ms?`, `force_resubmit?`).
- **`anti_studio_await_task`**: Long-poll up to `timeout_ms` (default 45s) for a running task to finish, returning immediately on completion with the compact result.
- **`anti_studio_get_result`**: Retrieve completed output in `compact` (default, structured summary + patch file list/validation status) or `full` mode.

### Task Management, Patching & Telemetry
- **`anti_studio_tasks`**: Action-dispatched task lifecycle, telemetry, deterministic routing, and planning (`action: "status" | "list" | "cancel" | "prune" | "analytics" | "route" | "plan"`).
- **`anti_studio_patch`**: Action-dispatched safe patch lifecycle (`action: "preview" | "apply" | "rollback" | "verify"`). `apply` strictly requires `approved: true` and saves a rollback backup; `verify` supports allowlisted runners and optional `prepare_repair_on_failure: true` with `task_id`.

## Resources

- `anti-studio://analytics/summary` (`application/json`)
- `anti-studio://config/active` (`application/json`)
- `anti-studio://tasks/{taskId}/response` (`text/markdown`)
- `anti-studio://tasks/{taskId}/patch` (`text/x-diff`)
- `anti-studio://tasks/{taskId}/manifest` (`application/json`)

## Prompts

- `delegate-review` (`repository_root`, `focus`)
- `delegate-implementation` (`repository_root`, `feature`)
- `delegate-debugging` (`repository_root`, `symptom`)
