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
   - Call `anti_studio_status` (leave `launch_browser` false unless verifying live browser auth).
   - Call `anti_studio_list_models` only when discovering/changing available AI Studio models, and `anti_studio_set_settings` to pick the user's preferred model/thinking level/profile.
2. **Prepare deterministic context locally**:
   - Use `anti_studio_plan_task` if a task spans an oversized multi-package repository, or `anti_studio_prepare_task` directly with `repository_root`, `task_type`, `task_description`, `auto_route: true` (for automatic preset/profile/budget selection), `strict_included_only: true` (when passing exact `included_files` without padding extra repo files), and `previous_task_id` for follow-ups (this inherits the saved AI Studio `chatUrl`, defaults `context_mode` to `"delta"` so unchanged files are skipped with zero repo padding, or pass `context_mode: "none"` / omit `repository_root` for prompt-only follow-ups).
   - Do **not** manually read dozens of repository files yourself before calling `anti_studio_prepare_task`—the Context Engine handles scanning, nested `.gitignore`/secret filtering, AST symbol slicing, dependency ranking, and line-numbered bundling outside your context window.
   - Optionally call `anti_studio_inspect_context` to verify the selected file manifest before submission.
3. **Submit & retrieve compact output**:
   - Call `anti_studio_submit_task` with `task_id` (use `wait_for_completion: false` + `anti_studio_await_task` long-poll for long High thinking tasks; `continue_session` defaults to `true` when `previous_task_id` or `chat_url` is present, or pass `continue_session: false` to force a fresh chat; `anti_studio_cancel_task` if aborting).
   - Call `anti_studio_get_result` with `mode: "compact"` by default (includes summary, changed file list, and patch validation status). Only request `mode: "full"` or read `anti-studio://tasks/{taskId}/response` if essential details are missing.
4. **Review, apply & verify patches safely**:
   - Never modify files automatically from raw model text.
   - Call `anti_studio_preview_patch` first to validate paths, symlinks, hunks, and git cleanliness.
   - Present the summary/diff to the user and wait for explicit approval.
   - Only after user authorization, call `anti_studio_apply_patch` with `approved: true`, then call `anti_studio_verify_patch` (auto-detect or explicit `runner` such as `flutter_analyze` / `flutter_test`, or `npm_script`) to verify the repository cleanly. Use `anti_studio_rollback_patch` if needed.
   - If `anti_studio_verify_patch` fails: fix only trivial 1–2 line lint/syntax issues directly; for non-trivial or multi-file analyze/compile/test failures, pass `tailOutput` back to the same Anti-Studio Bridge thread (`anti_studio_prepare_task` with `previous_task_id` + `anti_studio_submit_task` with `continue_session: true`) instead of debugging locally.

## Guardrails

- Never bypass Google AI Studio sign-in or CAPTCHA/security challenges—if `anti_studio_status` reports `login_required` or `challenge_required`, ask the user to sign in manually in the Anti-Studio Bridge Chrome window.
- Never repeat full repository context across follow-up calls when `data/tasks/<task-id>/` already holds the manifest and result.
- **Final token-savings summary (end of response only)**: Do **not** announce AI Studio token counts mid-conversation after intermediate tool calls. Instead, at the very end of your final reply to the user, append a single brief line reporting the `Tokens (AI Studio)` offloaded in this conversation (summing per-turn deltas if you ran multiple delegated tasks).
