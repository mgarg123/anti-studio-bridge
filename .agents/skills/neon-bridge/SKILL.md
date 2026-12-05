---
name: neon-bridge
description: >-
  Delegate substantial software engineering, architecture analysis, debugging,
  code review, and code generation tasks to Google AI Studio models via the
  Neon Bridge MCP server while minimizing Antigravity model quota consumption.
---

# Neon Bridge Delegation Skill

Use **Neon Bridge** (`neon_*` MCP tools) whenever a task requires heavy multi-file reasoning, deep architecture review, debugging across modules, or substantial code generation. Keep Antigravity's own reasoning lightweight and deterministic.

## When to Delegate vs. Handle Directly

- **Delegate to Neon Bridge**:
  - Multi-file code reviews, architecture reviews, security/performance audits.
  - Complex debugging or root-cause analysis across multiple files.
  - Substantial code generation, refactoring, or test suite creation.
  - Tasks where scanning/reading many files locally would consume Antigravity quota.
- **Handle directly in Antigravity**:
  - Trivial 1-2 line edits, single-file lookups, running builds/tests, or simple Q&A.

## Standard Quota-Saving Workflow

1. **Check status & settings (lightweight)**:
   - Call `neon_status` (leave `launch_browser` false unless verifying live browser auth).
   - Call `neon_list_models` only when discovering/changing available AI Studio models, and `neon_set_settings` to pick the user's preferred model/thinking level/profile.
2. **Prepare deterministic context locally**:
   - Use `neon_plan_task` if a task spans an oversized multi-package repository, or `neon_prepare_task` directly with `repository_root`, `task_type`, `task_description`, `auto_route: true` (for automatic preset/profile/budget selection), and optional `previous_task_id` (for follow-up dedup).
   - Do **not** manually read dozens of repository files yourself before calling `neon_prepare_task`—the Context Engine handles scanning, nested `.gitignore`/secret filtering, AST symbol slicing, dependency ranking, and line-numbered bundling outside your context window.
   - Optionally call `neon_inspect_context` to verify the selected file manifest before submission.
3. **Submit & retrieve compact output**:
   - Call `neon_submit_task` with `task_id` (use `wait_for_completion: false` + `neon_get_task_status` polling for long High/Extra High thinking tasks; `continue_session: true` for same-thread follow-ups; `neon_cancel_task` if aborting).
   - Call `neon_get_result` with `mode: "compact"` by default. Only request `mode: "full"` or read `neon://tasks/{taskId}/response` if essential details are missing.
4. **Review, apply & verify patches safely**:
   - Never modify files automatically from raw model text.
   - Call `neon_preview_patch` first to validate paths, symlinks, hunks, and git cleanliness.
   - Present the summary/diff to the user and wait for explicit approval.
   - Only after user authorization, call `neon_apply_patch` with `approved: true`, then call `neon_verify_patch` to run project tests cleanly. Use `neon_rollback_patch` if needed.

## Guardrails

- Never bypass Google AI Studio sign-in or CAPTCHA/security challenges—if `neon_status` reports `login_required` or `challenge_required`, ask the user to sign in manually in the Neon Bridge Chrome window.
- Never repeat full repository context across follow-up calls when `data/tasks/<task-id>/` already holds the manifest and result.
