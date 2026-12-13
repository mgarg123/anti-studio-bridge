---
name: anti-studio-bridge
description: >-
  Delegate substantial software engineering, architecture analysis, debugging,
  code review, and code generation tasks to Google AI Studio models via the
  Anti-Studio Bridge MCP server while minimizing Antigravity model quota consumption.
---

# Anti-Studio Bridge Delegation Skill

Use **Anti-Studio Bridge** (`anti_studio_*` MCP tools) whenever a task requires heavy multi-file reasoning, deep architecture review, debugging across modules, or substantial code generation. Keep Antigravity's own reasoning lightweight and deterministic.

## When to Delegate vs. Handle Directly

- **Delegate to Anti-Studio Bridge**:
  - Multi-file code reviews, architecture reviews, security/performance audits.
  - Complex debugging or root-cause analysis across multiple files.
  - Substantial code generation, refactoring, or test suite creation.
  - Tasks where scanning/reading many files locally would consume Antigravity quota.
- **Handle directly in Antigravity**:
  - Trivial 1-2 line edits, single-file lookups, running builds/tests, or simple Q&A.

## Standard Quota-Saving Workflow

1. **Check status & settings (lightweight)**:
   - Call `anti_studio_status` (leave `launch_browser` false unless verifying live browser auth) or read resource `anti-studio://config/active`.
   - Use `anti_studio_config` (`action: "list_models" | "discover_settings" | "get_settings" | "set_settings" | "manage_profiles" | "manage_presets"`) only when inspecting or changing active AI Studio settings/models.
2. **Delegate in one shot (default) or step-by-step**:
   - **Fast one-shot delegation**: Call `anti_studio_delegate` with `repository_root`, `task_type`, and `task_description` (runs deterministic `route + prepare + submit + await`, emits MCP progress updates, returns the compact result, and automatically attaches a non-destructive `patchPreview` when a diff is produced). You may pass optional `model` and `thinking_level` directly for per-task overrides (even with `previous_task_id` or `auto_route: true`), or use `anti_studio_config(action: "set_settings", ...)` to update persistent defaults. For >2m `High`-thinking tasks, `anti_studio_delegate` returns `completed: false, status: "GENERATING"`—hand off to `anti_studio_await_task` to finish waiting.
   - **Fine-grained workflow**: Call `anti_studio_prepare_task` (with `auto_route: true`), optionally inspect via `anti_studio_inspect_context`, then call `anti_studio_submit_task` (`wait_for_completion: false` + `anti_studio_await_task` for long `High` thinking tasks) and `anti_studio_get_result` (`mode: "compact"` default; `mode: "full"` or `anti-studio://tasks/{taskId}/response` only when needed).
   - **Context options** (supported by both `anti_studio_delegate` and `anti_studio_prepare_task`):
     - **Default tiered context + autonomous pull**: `context_mode: "tiered"` (or `"auto"`) bundles a Repo Map, precision-sliced targets, and 1-hop dependency skeletons with flexible `max_pull_rounds` autonomous pull rounds (defaults to unlimited via `defaults.json`, `0` disables).
     - **Targeted debugging & features**: Pass `focus_symbols` and include exact error stack traces in `task_description`.
     - **Large unfamiliar codebases & broad revamps**: Pass `context_mode: "explore_first"` for fast `Low`-thinking Round 1 triage followed by automatic escalation to your configured thinking level.
     - **Multi-turn follow-ups**: Pass `previous_task_id` (or `chat_url`) to inherit the saved `chatUrl` and use the SQLite `ThreadContextLedger` (`context_mode: "delta"` by default). Pass `context_mode: "none"` for prompt-only follow-ups, or `strict_included_only: true` when pinning `included_files`.
   - Do **not** manually read dozens of repository files yourself before delegating—the Context Engine handles scanning, `.gitignore`/secret filtering, AST slicing, skeletonization, and bundling outside your context window.
3. **Task management, routing & telemetry**:
   - Use `anti_studio_tasks` (`action: "status" | "list" | "cancel" | "prune" | "analytics" | "route" | "plan"`) for lifecycle control, oversized-task planning, retention pruning, or telemetry.
4. **Review, apply & verify patches safely**:
   - Never modify files automatically from raw model text.
   - Inspect the `patchPreview` returned by `anti_studio_delegate` or call `anti_studio_patch` with `action: "preview"` first to validate paths, symlinks, hunks, and git cleanliness.
   - Present the summary/diff to the user and wait for explicit approval.
   - Only after user authorization, call `anti_studio_patch` with `action: "apply", approved: true`, then call `anti_studio_patch` with `action: "verify"` (auto-detect or explicit `runner` such as `flutter_analyze` / `flutter_test`, or `npm_script`) to verify the repository cleanly. Use `anti_studio_patch` with `action: "rollback"` if needed.
   - If verification fails: fix only trivial 1–2 line lint/syntax issues directly; for non-trivial or multi-file analyze/compile/test failures, pass `prepare_repair_on_failure: true` and `task_id` to `anti_studio_patch(action="verify")` to get a ready-to-submit `repair_task_id` in the same AI Studio thread and submit with `anti_studio_submit_task`.

## Guardrails

- Never bypass Google AI Studio sign-in or CAPTCHA/security challenges—if `anti_studio_status` reports `login_required` or `challenge_required`, ask the user to sign in manually in the Anti-Studio Bridge Chrome window.
- Never repeat full repository context across follow-up calls when `data/tasks/<task-id>/` already holds the manifest and result.
- **Final token-savings summary (end of response only)**: Do **not** announce AI Studio token counts mid-conversation after intermediate tool calls. Instead, at the very end of your final reply to the user, append a single brief line reporting the `Tokens (AI Studio)` offloaded in this conversation (summing per-turn deltas if you ran multiple delegated tasks).
