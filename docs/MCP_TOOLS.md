# AIStudio Bridge MCP Reference

The AIStudio Bridge MCP server (`@aistudio-bridge/mcp-server`) runs over `stdio` JSON-RPC (`stdin`/`stdout`), logging structured diagnostics exclusively to `stderr`.

## Tools

### Discovery & Health
- **`aistudio_status`**: Check MCP server health, browser auth/headless state, queue snapshot, active settings, and optional `close_browser` / `verify_selectors` UI landmark check (`launch_browser?`, `close_browser?`, `verify_selectors?`).
- **`aistudio_list_models`**: Discover available models from the visible Google AI Studio interface (`use_cache?`, `include_descriptions?`).
- **`aistudio_discover_settings`**: Inspect visible Run Settings for the current or specified model (`model?`).

### Configuration
- **`aistudio_get_settings`**: Retrieve active `RunSettings`, profile IDs, preset summaries, and last discovery timestamp.
- **`aistudio_set_settings`**: Update model, thinking level, system profile, custom instructions, preset, tools, or advanced settings (`applyImmediately?`).
- **`aistudio_manage_profiles`**: CRUD for persistent system instruction profiles (`action: "list" | "create" | "update" | "delete"`).
- **`aistudio_manage_presets`**: CRUD + apply for configuration presets (`action: "list" | "save" | "apply" | "delete"`).

### Planning, Context & Execution
- **`aistudio_route_task`**: Rule-based routing recommending preset, profile, thinking level, and context budget (`apply_settings?`).
- **`aistudio_plan_task`**: Split oversized multi-module tasks into sequential budget-bounded sub-tasks.
- **`aistudio_prepare_task`**: Scan `repository_root` deterministically (nested `.gitignore`, secret filtering/redaction, `oxc-parser` AST dependency graph + symbol slicing, `previous_task_id` dedup, `strict_included_only`, `auto_route`), save bundle locally, and return compact manifest + `task_id`.
- **`aistudio_inspect_context`**: Inspect `context-manifest.json`, `context-summary.md`, and optional prompt preview prior to submission.
- **`aistudio_submit_task`**: Queue and execute a prepared task (`wait_for_completion?`, `priority?`, `continue_session?`, `timeout_ms?`, `force_resubmit?`).
- **`aistudio_await_task`**: Long-poll up to `timeout_ms` (default 45s) for a running task to finish, returning immediately on completion with the compact result.
- **`aistudio_cancel_task`**: Cancel a queued or in-flight task (clicks Stop in AI Studio if active).
- **`aistudio_get_task_status`**: Poll SQLite task lifecycle state.
- **`aistudio_get_result`**: Retrieve completed output in `compact` (default, structured summary + patch file list/validation status) or `full` mode.
- **`aistudio_list_tasks`**: List recent tasks (`status?`, `limit?`).

### Patch Workflow & Verification
- **`aistudio_preview_patch`**: Extract and validate unified diff (symlink-safe realpath containment, hunk integrity, git uncommitted-file check; `include_diff?`).
- **`aistudio_apply_patch`**: Apply validated diff only with explicit `approved: true`, saving a rollback backup snapshot.
- **`aistudio_rollback_patch`**: Restore original files and remove created files from backup.
- **`aistudio_verify_patch`**: Safely run project tests (`npm test` / `cargo test` / `go test` / `pytest` or allowlisted `npm_script`) via `execFile` and return a compact summary.

### Telemetry & Retention
- **`aistudio_analytics`**: Query SQLite usage telemetry, model stats, error codes, and estimated Antigravity quota savings (`window_days?`).
- **`aistudio_prune_tasks`**: Delete a single task (`delete_task_id`) or prune old tasks/artifacts (`older_than_days`, `keep_recent`, `dry_run`).

## Resources

- `aistudio://analytics/summary` (`application/json`)
- `aistudio://tasks/{taskId}/response` (`text/markdown`)
- `aistudio://tasks/{taskId}/patch` (`text/x-diff`)
- `aistudio://tasks/{taskId}/manifest` (`application/json`)

## Prompts

- `delegate-review` (`repository_root`, `focus`)
- `delegate-implementation` (`repository_root`, `feature`)
- `delegate-debugging` (`repository_root`, `symptom`)
