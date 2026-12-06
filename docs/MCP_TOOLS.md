# Anti-Studio Bridge MCP Reference

The Anti-Studio Bridge MCP server (`@anti-studio-bridge/mcp-server`) runs over `stdio` JSON-RPC (`stdin`/`stdout`), logging structured diagnostics exclusively to `stderr`.

## Tools

### Discovery & Health
- **`anti_studio_status`**: Check MCP server health, browser auth/headless state, queue snapshot, active settings, and optional `close_browser` / `verify_selectors` UI landmark check (`launch_browser?`, `close_browser?`, `verify_selectors?`).
- **`anti_studio_list_models`**: Discover available models from the visible Google AI Studio interface (`use_cache?`, `include_descriptions?`).
- **`anti_studio_discover_settings`**: Inspect visible Run Settings for the current or specified model (`model?`).

### Configuration
- **`anti_studio_get_settings`**: Retrieve active `RunSettings`, profile IDs, preset summaries, and last discovery timestamp.
- **`anti_studio_set_settings`**: Update model, thinking level, system profile, custom instructions, preset, tools, or advanced settings (`applyImmediately?`).
- **`anti_studio_manage_profiles`**: CRUD for persistent system instruction profiles (`action: "list" | "create" | "update" | "delete"`).
- **`anti_studio_manage_presets`**: CRUD + apply for configuration presets (`action: "list" | "save" | "apply" | "delete"`).

### Planning, Context & Execution
- **`anti_studio_route_task`**: Rule-based routing recommending preset, profile, thinking level, and context budget (`apply_settings?`).
- **`anti_studio_plan_task`**: Split oversized multi-module tasks into sequential budget-bounded sub-tasks.
- **`anti_studio_prepare_task`**: Scan `repository_root` deterministically (nested `.gitignore`, secret filtering/redaction, `oxc-parser` AST dependency graph + symbol slicing, `previous_task_id` dedup, `strict_included_only`, `auto_route`), save bundle locally, and return compact manifest + `task_id`.
- **`anti_studio_inspect_context`**: Inspect `context-manifest.json`, `context-summary.md`, and optional prompt preview prior to submission.
- **`anti_studio_submit_task`**: Queue and execute a prepared task (`wait_for_completion?`, `priority?`, `continue_session?`, `timeout_ms?`, `force_resubmit?`).
- **`anti_studio_await_task`**: Long-poll up to `timeout_ms` (default 45s) for a running task to finish, returning immediately on completion with the compact result.
- **`anti_studio_cancel_task`**: Cancel a queued or in-flight task (clicks Stop in AI Studio if active).
- **`anti_studio_get_task_status`**: Poll SQLite task lifecycle state.
- **`anti_studio_get_result`**: Retrieve completed output in `compact` (default, structured summary + patch file list/validation status) or `full` mode.
- **`anti_studio_list_tasks`**: List recent tasks (`status?`, `limit?`).

### Patch Workflow & Verification
- **`anti_studio_preview_patch`**: Extract and validate unified diff (symlink-safe realpath containment, hunk integrity, git uncommitted-file check; `include_diff?`).
- **`anti_studio_apply_patch`**: Apply validated diff only with explicit `approved: true`, saving a rollback backup snapshot.
- **`anti_studio_rollback_patch`**: Restore original files and remove created files from backup.
- **`anti_studio_verify_patch`**: Safely run project tests or analyzers (`auto`, `npm_test`, `npm_typecheck`, `npm_script`, `flutter_analyze`, `flutter_test`, `dart_analyze`, `dart_test`, `cargo_test`, `go_test`, `pytest`) via `execFile` and return a compact summary.

### Telemetry & Retention
- **`anti_studio_analytics`**: Query SQLite usage telemetry, model stats, error codes, and estimated Antigravity quota savings (`window_days?`).
- **`anti_studio_prune_tasks`**: Delete a single task (`delete_task_id`) or prune old tasks/artifacts (`older_than_days`, `keep_recent`, `dry_run`).

## Resources

- `anti-studio://analytics/summary` (`application/json`)
- `anti-studio://tasks/{taskId}/response` (`text/markdown`)
- `anti-studio://tasks/{taskId}/patch` (`text/x-diff`)
- `anti-studio://tasks/{taskId}/manifest` (`application/json`)

## Prompts

- `delegate-review` (`repository_root`, `focus`)
- `delegate-implementation` (`repository_root`, `feature`)
- `delegate-debugging` (`repository_root`, `symptom`)
