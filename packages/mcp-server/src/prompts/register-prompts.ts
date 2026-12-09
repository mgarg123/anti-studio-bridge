import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

export function registerAiStudioPrompts(server: McpServer): void {
  server.registerPrompt(
    'delegate-review',
    {
      title: 'Delegate Code or Architecture Review to Anti-Studio Bridge',
      description: 'Quota-saving workflow to delegate a thorough code/architecture review.',
      argsSchema: z.object({
        repository_root: z.string().describe('Absolute path to repository root'),
        focus: z.string().describe('What area, module, or question to review'),
      }),
    },
    ({ repository_root, focus }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: [
              `Use Anti-Studio Bridge to review "${focus}" in repository ${repository_root}:`,
              '1. Call anti_studio_delegate with task_type="code_review", repository_root, task_description, and optional focus_symbols (or context_mode="explore_first" for large unfamiliar repos/revamps).',
              '   (Or run anti_studio_prepare_task + anti_studio_inspect_context + anti_studio_submit_task if you want to inspect the manifest before submitting.)',
              '2. Inspect the compact result and summarize critical findings without reading all repository files yourself.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'delegate-implementation',
    {
      title: 'Delegate Feature Implementation to Anti-Studio Bridge',
      description: 'Quota-saving workflow to generate, preview, approve, and verify a patch.',
      argsSchema: z.object({
        repository_root: z.string().describe('Absolute path to repository root'),
        feature: z.string().describe('Feature or change specification'),
      }),
    },
    ({ repository_root, feature }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: [
              `Use Anti-Studio Bridge to implement "${feature}" in repository ${repository_root}:`,
              '1. Call anti_studio_delegate with task_type="code_generation", repository_root, task_description, and optional focus_symbols for target classes/functions (automatically previews any generated unified diff).',
              '2. If needed, call anti_studio_patch(action="preview", task_id=...) to inspect or re-validate the diff.',
              '3. Present the preview to the user and only call anti_studio_patch(action="apply", task_id=..., approved=true) after explicit approval, then run anti_studio_patch(action="verify", repository_root=..., task_id=..., prepare_repair_on_failure=true).',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'delegate-debugging',
    {
      title: 'Delegate Root-Cause Debugging to Anti-Studio Bridge',
      description: 'Quota-saving workflow to trace a bug and validate a minimal diff fix.',
      argsSchema: z.object({
        repository_root: z.string().describe('Absolute path to repository root'),
        symptom: z.string().describe('Error message, stack trace, or failing behavior'),
      }),
    },
    ({ repository_root, symptom }) => ({
      messages: [
        {
          role: 'user' as const,
          content: {
            type: 'text' as const,
            text: [
              `Use Anti-Studio Bridge to debug "${symptom}" in repository ${repository_root}:`,
              '1. Call anti_studio_delegate with task_type="debugging", repository_root, full error/stack trace in task_description, and optional focus_symbols (AI Studio can pull extra callers/symbols on demand and automatically previews any produced diff).',
              '2. Review the root-cause analysis and patchPreview, then request explicit user approval before calling anti_studio_patch(action="apply", task_id=..., approved=true).',
            ].join('\n'),
          },
        },
      ],
    }),
  );
}
