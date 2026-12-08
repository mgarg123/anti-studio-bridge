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
   - Call `anti_studio_prepare_task` with `repository_root`, `task_type`, `task_description`, and `auto_route: true`:
     - **Default tiered context + autonomous pull**: For new tasks, `context_mode: "tiered"` (or `"auto"`) bundles a compact Repo Map, precision-sliced primary targets, and 1-hop dependency skeletons while enabling up to `max_pull_rounds` (default `2`) so AI Studio can automatically pull missing symbols, line ranges, searches, or references without extra Antigravity turns.
     - **Targeted debugging & features**: Pass `focus_symbols` (known class/function/method names) and include exact error stack traces in `task_description` so the Context Engine prioritizes exact target symbols and line windows without reading files locally.
     - **Large unfamiliar codebases & broad revamps**: Pass `context_mode: "explore_first"` so Round 1 runs fast `Low`-thinking triage over the Repo Map + symbol index, then automatically escalates to your configured thinking level (`High`) once AI Studio's requested files/symbols are delivered.
     - **Multi-turn follow-ups**: Pass `previous_task_id` to inherit the saved `chatUrl` and use the SQLite `ThreadContextLedger` (`context_mode: "delta"` by default: skips unchanged files/intervals, upgrades skeletons on demand, and sends compact unified diff deltas for edited files instead of re-sending full contents). Pass `context_mode: "none"` for prompt-only follow-ups, or `strict_included_only: true` when pinning exact `included_files`.
   - Do **not** manually read dozens of repository files yourself before calling `anti_studio_prepare_task`—the Context Engine handles scanning, nested `.gitignore`/secret filtering, AST symbol slicing, skeletonization, dependency ranking, and bundling outside your context window.
   - Optionally call `anti_studio_inspect_context` to verify the selected file manifest before submission.
3. **Submit & retrieve compact output**:
   - Call `anti_studio_submit_task` with `task_id` (autonomous on-demand pull rounds run transparently via `FETCHING_CONTEXT` in the same AI Studio thread; override via `max_pull_rounds` if needed; use `wait_for_completion: false` + `anti_studio_await_task` long-poll for long High thinking tasks; `continue_session` defaults to `true` when `previous_task_id` or `chat_url` is present, or pass `continue_session: false` to force a fresh chat; `anti_studio_cancel_task` if aborting).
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
