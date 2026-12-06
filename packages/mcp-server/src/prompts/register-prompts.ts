import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

export function registerAiStudioPrompts(server: McpServer): void {
  server.registerPrompt(
    'delegate-review',
    {
      title: 'Delegate Code or Architecture Review to AIStudio Bridge',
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
              `Use AIStudio Bridge to review "${focus}" in repository ${repository_root}:`,
              '1. Call aistudio_prepare_task with task_type="code_review", auto_route=true, repository_root, and task_description.',
              '2. Call aistudio_submit_task with the returned task_id.',
              '3. Inspect the compact result and summarize critical findings without reading all repository files yourself.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'delegate-implementation',
    {
      title: 'Delegate Feature Implementation to AIStudio Bridge',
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
              `Use AIStudio Bridge to implement "${feature}" in repository ${repository_root}:`,
              '1. Call aistudio_prepare_task with task_type="code_generation", auto_route=true, repository_root, and task_description.',
              '2. Call aistudio_submit_task with task_id.',
              '3. Call aistudio_preview_patch to validate the generated unified diff.',
              '4. Present the preview to the user and only call aistudio_apply_patch(approved=true) after explicit approval, then run aistudio_verify_patch.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'delegate-debugging',
    {
      title: 'Delegate Root-Cause Debugging to AIStudio Bridge',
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
              `Use AIStudio Bridge to debug "${symptom}" in repository ${repository_root}:`,
              '1. Call aistudio_prepare_task with task_type="debugging", auto_route=true, repository_root, and symptom details.',
              '2. Call aistudio_submit_task and review the root-cause analysis.',
              '3. If a diff was produced, validate with aistudio_preview_patch before requesting approval to apply.',
            ].join('\n'),
          },
        },
      ],
    }),
  );
}
