# Neon Bridge MCP Reference

The Neon Bridge MCP server (`@neon-bridge/mcp-server`) runs over `stdio` JSON-RPC (`stdin`/`stdout`), logging structured diagnostics exclusively to `stderr`.

## Tools

### Discovery & Health
- **`neon_status`**: Check MCP server health, browser auth state, queue snapshot, active settings, and optional `verify_selectors` UI landmark check (`launch_browser?`, `verify_selectors?`).
- **`neon_list_models`**: Discover available models from the visible Google AI Studio interface (`use_cache?`, `include_descriptions?`).
- **`neon_discover_settings`**: Inspect visible Run Settings for the current or specified model (`model?`).

### Configuration
- **`neon_get_settings`**: Retrieve active `RunSettings`, profile IDs, preset summaries, and last discovery timestamp.
- **`neon_set_settings`**: Update model, thinking level, system profile, custom instructions, preset, tools, or advanced settings (`applyImmediately?`).
- **`neon_manage_profiles`**: CRUD for persistent system instruction profiles (`action: "list" | "create" | "update" | "delete"`).
- **`neon_manage_presets`**: CRUD + apply for configuration presets (`action: "list" | "save" | "apply" | "delete"`).

### Planning, Context & Execution
- **`neon_route_task`**: Rule-based routing recommending preset, profile, thinking level, and context budget (`apply_settings?`).
- **`neon_plan_task`**: Split oversized multi-module tasks into sequential budget-bounded sub-tasks.
- **`neon_prepare_task`**: Scan `repository_root` deterministically (nested `.gitignore`, secret filtering/redaction, `oxc-parser` AST dependency graph + symbol slicing, `previous_task_id` dedup, `auto_route`), save bundle locally, and return compact manifest + `task_id`.
- **`neon_inspect_context`**: Inspect `context-manifest.json`, `context-summary.md`, and optional prompt preview prior to submission.
- **`neon_submit_task`**: Queue and execute a prepared task (`wait_for_completion?`, `priority?`, `continue_session?`, `timeout_ms?`, `force_resubmit?`).
- **`neon_cancel_task`**: Cancel a queued or in-flight task (clicks Stop in AI Studio if active).
- **`neon_get_task_status`**: Poll SQLite task lifecycle state.
- **`neon_get_result`**: Retrieve completed output in `compact` (default, structured summary) or `full` mode.
- **`neon_list_tasks`**: List recent tasks (`status?`, `limit?`).

### Patch Workflow & Verification
- **`neon_preview_patch`**: Extract and validate unified diff (symlink-safe realpath containment, hunk integrity, git uncommitted-file check; `include_diff?`).
- **`neon_apply_patch`**: Apply validated diff only with explicit `approved: true`, saving a rollback backup snapshot.
- **`neon_rollback_patch`**: Restore original files and remove created files from backup.
- **`neon_verify_patch`**: Safely run project tests (`npm test` / `cargo test` / `go test` / `pytest` or allowlisted `npm_script`) via `execFile` and return a compact summary.

### Telemetry & Retention
- **`neon_analytics`**: Query SQLite usage telemetry, model stats, error codes, and estimated Antigravity quota savings (`window_days?`).
- **`neon_prune_tasks`**: Delete a single task (`delete_task_id`) or prune old tasks/artifacts (`older_than_days`, `keep_recent`, `dry_run`).

## Resources

- `neon://analytics/summary` (`application/json`)
- `neon://tasks/{taskId}/response` (`text/markdown`)
- `neon://tasks/{taskId}/patch` (`text/x-diff`)
- `neon://tasks/{taskId}/manifest` (`application/json`)

## Prompts

- `delegate-review` (`repository_root`, `focus`)
- `delegate-implementation` (`repository_root`, `feature`)
- `delegate-debugging` (`repository_root`, `symptom`)
