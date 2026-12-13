import { z } from 'zod';
import { TASK_STATUSES, TASK_TYPES, THINKING_LEVELS } from '../constants/index.js';

export const TaskTypeSchema = z.enum(TASK_TYPES);
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export const ThinkingLevelSchema = z.enum(THINKING_LEVELS);

export const ToolTogglesSchema = z.object({
  structuredOutputs: z.boolean().optional(),
  codeExecution: z.boolean().optional(),
  functionCalling: z.boolean().optional(),
  googleSearchGrounding: z.boolean().optional(),
  urlContext: z.boolean().optional(),
});

export const AdvancedRunSettingsSchema = z.object({
  temperature: z.number().min(0).max(2).optional(),
  maxOutputTokens: z.number().int().positive().max(1_000_000).optional(),
  stopSequences: z.array(z.string().max(256)).max(10).optional(),
  mediaResolution: z.string().max(64).optional(),
  safetySettings: z.record(z.string(), z.string()).optional(),
});

export const RunSettingsSchema = z.object({
  selectedModel: z.string().min(1).max(200).nullable(),
  thinkingLevel: ThinkingLevelSchema.nullable(),
  systemProfileId: z.string().min(1).max(100).nullable(),
  customSystemInstructions: z.string().max(32_000).nullable(),
  presetName: z.string().min(1).max(100).nullable(),
  tools: ToolTogglesSchema.default({}),
  advanced: AdvancedRunSettingsSchema.default({}),
});

export const SetSettingsInputSchema = z.object({
  selectedModel: z.string().min(1).max(200).nullable().optional(),
  selected_model: z.string().min(1).max(200).nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  thinking_level: ThinkingLevelSchema.nullable().optional(),
  systemProfileId: z.string().min(1).max(100).nullable().optional(),
  system_profile_id: z.string().min(1).max(100).nullable().optional(),
  customSystemInstructions: z.string().max(32_000).nullable().optional(),
  custom_system_instructions: z.string().max(32_000).nullable().optional(),
  presetName: z.string().min(1).max(100).nullable().optional(),
  preset_name: z.string().min(1).max(100).nullable().optional(),
  tools: ToolTogglesSchema.optional(),
  advanced: AdvancedRunSettingsSchema.optional(),
  applyImmediately: z.boolean().optional(),
  apply_immediately: z.boolean().optional(),
});

export const ContextModeSchema = z.enum(['auto', 'tiered', 'explore_first', 'full', 'delta', 'none']);

export const ContextPullItemSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('lines'),
    path: z.string().min(1).max(500),
    startLine: z.number().int().positive(),
    endLine: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('symbol'),
    path: z.string().min(1).max(500),
    symbol: z.string().min(1).max(200),
  }),
  z.object({
    kind: z.literal('file'),
    path: z.string().min(1).max(500),
    mode: z.enum(['skeleton', 'full']).default('full'),
  }),
  z.object({
    kind: z.literal('search'),
    query: z.string().min(2).max(200),
    glob: z.string().max(200).optional(),
    maxResults: z.number().int().min(1).max(25).default(12),
  }),
  z.object({
    kind: z.literal('references'),
    symbol: z.string().min(1).max(200),
    path: z.string().max(500).optional(),
  }),
  z.object({
    kind: z.literal('tree'),
    glob: z.string().min(1).max(200).optional(),
    maxEntries: z.number().int().min(1).max(500).optional(),
  }),
  z.object({
    kind: z.literal('git'),
    mode: z.enum(['status', 'diff', 'log']),
    path: z.string().min(1).max(500).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
]);
export type ContextPullItem = z.infer<typeof ContextPullItemSchema>;

export const ContextPullRequestSchema = z.object({
  reason: z.string().min(1).max(1000),
  requests: z.array(ContextPullItemSchema).min(1).max(12),
});
export type ContextPullRequest = z.infer<typeof ContextPullRequestSchema>;

export const AttachmentInputItemSchema = z.union([
  z.string().min(1),
  z.object({
    path: z.string().min(1).max(1_000),
    media_resolution: z.string().min(1).max(64).optional(),
  }),
]);
export type AttachmentInputItem = z.infer<typeof AttachmentInputItemSchema>;

const PrepareTaskBaseShape = {
  task_description: z
    .string()
    .max(100_000)
    .default('')
    .describe('Task prompt or instructions. May be empty when attachments are provided.'),
  task_type: TaskTypeSchema.default('general_question'),
  repository_root: z.string().min(1).optional(),
  included_files: z.array(z.string().min(1)).optional(),
  excluded_files: z.array(z.string().min(1)).optional(),
  attachments: z
    .array(AttachmentInputItemSchema)
    .max(10)
    .optional()
    .describe(
      'Optional local multimodal attachments (path string or { path, media_resolution? }) to upload to AI Studio.',
    ),
  reference_urls: z
    .array(
      z
        .string()
        .url()
        .max(2_048)
        .refine((u) => /^https?:\/\//i.test(u), {
          message: 'Reference URL must use http:// or https:// protocol',
        }),
    )
    .max(20)
    .optional()
    .describe(
      'Optional HTTP(S) reference URLs to include in the prompt and auto-enable AI Studio URL Context.',
    ),
  model: z
    .string()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe(
      'Optional model name/identifier or capability alias override for this task (e.g. "gemini-4-neon", "gemini-4-hydrogen", "auto:best-pro").',
    ),
  selected_model: z
    .string()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe('Alias for model override for this task.'),
  selectedModel: z
    .string()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe('CamelCase alias for model override for this task.'),
  thinking_level: ThinkingLevelSchema.nullable()
    .optional()
    .describe('Optional thinking level override for this task ("Low" | "Medium" | "High" | "Extra High").'),
  thinkingLevel: ThinkingLevelSchema.nullable()
    .optional()
    .describe('CamelCase alias for thinking_level override for this task.'),
  context_budget: z.number().int().positive().max(1_000_000).optional(),
  context_upload_threshold_tokens: z
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .optional()
    .describe(
      'Estimated token threshold above which bundled context is uploaded as context-bundle.md instead of pasted into the textarea (default 35000; 0 disables).',
    ),
  previous_task_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional prior task ID to link the thread and skip re-sending unchanged files in follow-up tasks.'),
  chat_url: z
    .string()
    .url()
    .optional()
    .describe('Optional AI Studio chat URL to resume thread ledger deduplication even without previous_task_id.'),
  context_mode: ContextModeSchema.default('auto').describe(
    'Context bundling mode: "auto" (delta when previous_task_id is set, full/tiered otherwise), "tiered", "explore_first", "full", "delta" (only modified or explicitly included files, no repo padding), or "none" (prompt only, zero repo files).',
  ),
  slice_large_files: z
    .boolean()
    .default(true)
    .describe('Use AST symbol slicing on large TypeScript/JS files (>220 lines) to reduce token usage.'),
  strict_included_only: z
    .boolean()
    .default(false)
    .describe('When included_files is provided, strictly include only those files without padding extra repo files.'),
  auto_route: z
    .boolean()
    .default(false)
    .describe('Automatically apply deterministic preset/profile/budget routing for this task.'),
  max_pull_rounds: z
    .number()
    .int()
    .min(0)
    .nullable()
    .optional()
    .describe(
      'Maximum autonomous context pull rounds AI Studio may perform before finalizing (0 disables; null or omitted = unlimited / defaults.json defaultMaxPullRounds).',
    ),
  focus_symbols: z
    .array(z.string().min(1).max(200))
    .max(30)
    .optional()
    .describe('Optional symbol names or identifiers to prioritize during context ranking and slicing.'),
  title: z.string().min(1).max(200).optional(),
};

export const PrepareTaskInputSchema = z.object(PrepareTaskBaseShape).strict();

export const SubmitTaskInputSchema = z.object({
  task_id: z.string().min(1).max(128),
  wait_for_completion: z.boolean().default(true),
  timeout_ms: z.number().int().min(5000).max(900_000).optional(),
  force_resubmit: z.boolean().default(false),
  priority: z.enum(['high', 'normal', 'low']).default('normal'),
  continue_session: z
    .boolean()
    .optional()
    .describe(
      'Reuse the prior AI Studio chat thread instead of opening a new chat. Defaults to true when the task has a saved chatUrl or previous_task_id, otherwise false.',
    ),
  chat_url: z
    .string()
    .url()
    .optional()
    .describe('Optional AI Studio chat URL (https://aistudio.google.com/prompts/...) to resume directly.'),
  max_pull_rounds: z
    .number()
    .int()
    .min(0)
    .nullable()
    .optional()
    .describe('Override maximum autonomous context pull rounds for this submission (0 disables; null = unlimited).'),
  model: PrepareTaskBaseShape.model,
  selected_model: PrepareTaskBaseShape.selected_model,
  selectedModel: PrepareTaskBaseShape.selectedModel,
  thinking_level: PrepareTaskBaseShape.thinking_level,
  thinkingLevel: PrepareTaskBaseShape.thinkingLevel,
}).strict();

export const TaskIdInputSchema = z.object({
  task_id: z.string().min(1).max(128),
});

export const AwaitTaskInputSchema = z.object({
  task_id: z.string().min(1).max(128),
  timeout_ms: z
    .number()
    .int()
    .min(1_000)
    .max(120_000)
    .default(45_000)
    .describe('Maximum milliseconds to wait before returning current state (exits early on completion).'),
  poll_interval_ms: z.number().int().min(200).max(5_000).default(1_000),
});

export const GetResultInputSchema = z.object({
  task_id: z.string().min(1).max(128),
  mode: z.enum(['compact', 'full']).default('compact'),
});

export const ListTasksInputSchema = z.object({
  status: TaskStatusSchema.optional(),
  limit: z.number().int().min(1).max(100).default(20),
});

export const DefaultsConfigSchema = z.object({
  aiStudioUrl: z.string().url(),
  chromeExecutablePath: z.string().min(1).nullable().optional().default(null),
  headless: z.boolean(),
  browserIdleTimeoutMs: z.number().int().min(0).optional(),
  navigationTimeoutMs: z.number().int().positive(),
  actionTimeoutMs: z.number().int().positive(),
  generationTimeoutMs: z.number().int().positive(),
  defaultContextBudgetTokens: z.number().int().positive(),
  contextUploadThresholdTokens: z.number().int().min(0).optional().default(35_000),
  defaultMaxPullRounds: z.number().int().min(0).nullable().optional().default(null),
  maxTotalPullTokens: z.number().int().positive().nullable().optional().default(null),
  maxTransientRetries: z.number().int().min(0).max(5).optional().default(2),
  selectedModel: z.string().nullable(),
  selectedPreset: z.string().nullable(),
  selectedSystemProfileId: z.string().nullable(),
  thinkingLevel: ThinkingLevelSchema.nullable(),
  autoAcknowledgeMediaNotice: z.boolean().optional().default(true),
});

export const SystemInstructionProfileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string(),
  instructions: z.string(),
  builtIn: z.boolean(),
  customized: z.boolean().optional(),
});

export const ConfigurationPresetSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  preferredModel: z.string().min(1).max(200).nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable(),
  systemProfileId: z.string().min(1).max(100).nullable().optional(),
  tools: ToolTogglesSchema,
  advanced: AdvancedRunSettingsSchema.optional(),
  builtIn: z.boolean(),
});

export const ProfilesConfigSchema = z.object({
  systemInstructionProfiles: z.array(SystemInstructionProfileSchema),
  presets: z.array(ConfigurationPresetSchema),
});

export const ManageProfilesInputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('list'),
  }),
  z.object({
    action: z.literal('create'),
    id: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[a-z0-9-]+$/, 'Profile ID must be lowercase alphanumeric with hyphens'),
    name: z.string().min(1).max(120),
    description: z.string().max(500).default(''),
    instructions: z.string().min(1).max(32_000),
  }),
  z.object({
    action: z.literal('update'),
    id: z.string().min(1).max(100),
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(500).optional(),
    instructions: z.string().min(1).max(32_000).optional(),
  }),
  z.object({
    action: z.literal('delete'),
    id: z.string().min(1).max(100),
  }),
]);

export const ManagePresetsInputSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('list'),
  }),
  z.object({
    action: z.literal('save'),
    name: z.string().min(1).max(100),
    description: z.string().max(500).default(''),
    preferredModel: z.string().min(1).max(200).nullable().optional(),
    thinkingLevel: ThinkingLevelSchema.nullable().default(null),
    systemProfileId: z.string().min(1).max(100).nullable().optional(),
    tools: ToolTogglesSchema.default({}),
    advanced: AdvancedRunSettingsSchema.default({}),
  }),
  z.object({
    action: z.literal('apply'),
    name: z.string().min(1).max(100),
  }),
  z.object({
    action: z.literal('delete'),
    name: z.string().min(1).max(100),
  }),
]);

export const DiscoverSettingsInputSchema = z.object({
  model: z
    .string()
    .min(1)
    .max(200)
    .optional()
    .describe('Optional model to select before discovering its Run Settings capabilities.'),
});

export const PreviewPatchInputSchema = z.object({
  task_id: z.string().min(1).max(128),
  repository_root: z.string().min(1).optional(),
  patch_text: z.string().min(1).optional(),
  allow_dirty: z.boolean().default(false),
  include_diff: z
    .boolean()
    .default(false)
    .describe('If true, include full raw unified diff text in the tool response.'),
});

export const ApplyPatchInputSchema = z.object({
  task_id: z.string().min(1).max(128),
  approved: z
    .boolean()
    .describe('Explicit user authorization is required (must be true to modify files).'),
  repository_root: z.string().min(1).optional(),
  patch_text: z.string().min(1).optional(),
  allow_dirty: z.boolean().default(false),
});

export const RollbackPatchInputSchema = z.object({
  task_id: z.string().min(1).max(128),
  repository_root: z.string().min(1).optional(),
});

export const RouteTaskInputSchema = z.object({
  task_description: z.string().min(1).max(100_000),
  task_type: TaskTypeSchema.default('general_question'),
  apply_settings: z.boolean().default(false),
});

export const PlanTaskInputSchema = z.object({
  task_description: z.string().min(1).max(100_000),
  task_type: TaskTypeSchema.default('architecture_review'),
  repository_root: z.string().min(1),
  context_budget: z.number().int().positive().max(1_000_000).optional(),
  included_files: z.array(z.string().min(1)).optional(),
  excluded_files: z.array(z.string().min(1)).optional(),
});

export const VerifyPatchRunnerSchema = z.enum([
  'auto',
  'npm_test',
  'npm_typecheck',
  'npm_script',
  'flutter_analyze',
  'flutter_test',
  'dart_analyze',
  'dart_test',
  'cargo_test',
  'go_test',
  'pytest',
]);
export type VerifyPatchRunner = z.infer<typeof VerifyPatchRunnerSchema>;

export const VerifyPatchInputSchema = z.object({
  repository_root: z.string().min(1),
  runner: VerifyPatchRunnerSchema.optional().describe(
    'Allowlisted verification runner (defaults to auto-detection). Supports flutter_analyze, flutter_test, dart_analyze, dart_test, npm_test, npm_typecheck, npm_script, cargo_test, go_test, and pytest.',
  ),
  npm_script: z
    .string()
    .regex(/^[a-zA-Z0-9:_-]+$/)
    .optional(),
  timeout_ms: z.number().int().min(5000).max(600_000).optional(),
  test_paths: z
    .array(z.string().min(1).max(500))
    .max(50)
    .optional()
    .describe(
      'Optional relative test/file paths to scope verification (e.g., ["test/update_prompt_dialog_test.dart"] for flutter_test, dart_test, flutter_analyze, pytest, or npm_test).',
    ),
  task_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Optional source task ID whose AI Studio thread (previous_task_id / chatUrl) should be inherited when prepare_repair_on_failure is true.',
    ),
  prepare_repair_on_failure: z
    .boolean()
    .default(false)
    .describe(
      'If true and verification fails, deterministically prepare a ready-to-submit follow-up repair_task_id bundling the failing tailOutput in the same AI Studio thread without modifying any files.',
    ),
});
export type VerifyPatchInput = z.infer<typeof VerifyPatchInputSchema>;

export const AnalyticsInputSchema = z.object({
  window_days: z.number().int().min(1).max(3650).optional(),
});

export const PruneTasksInputSchema = z.object({
  delete_task_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('Delete a single specific task and all its artifacts.'),
  older_than_days: z
    .number()
    .int()
    .min(0)
    .max(3650)
    .default(14)
    .describe('When delete_task_id is omitted, prune tasks older than this many days.'),
  keep_recent: z.number().int().min(0).max(500).default(20),
  dry_run: z.boolean().default(true),
});

export const ConfigToolInputSchema = z.object({
  action: z
    .enum([
      'get_settings',
      'set_settings',
      'list_models',
      'discover_settings',
      'manage_profiles',
      'manage_presets',
    ])
    .describe('Configuration or discovery action to perform.'),
  selectedModel: z.string().min(1).max(200).nullable().optional(),
  selected_model: z.string().min(1).max(200).nullable().optional(),
  thinkingLevel: ThinkingLevelSchema.nullable().optional(),
  thinking_level: ThinkingLevelSchema.nullable().optional(),
  systemProfileId: z.string().min(1).max(100).nullable().optional(),
  system_profile_id: z.string().min(1).max(100).nullable().optional(),
  customSystemInstructions: z.string().max(32_000).nullable().optional(),
  custom_system_instructions: z.string().max(32_000).nullable().optional(),
  presetName: z.string().min(1).max(100).nullable().optional(),
  preset_name: z.string().min(1).max(100).nullable().optional(),
  tools: ToolTogglesSchema.optional(),
  advanced: AdvancedRunSettingsSchema.optional(),
  applyImmediately: z.boolean().optional(),
  apply_immediately: z.boolean().optional(),
  use_cache: z
    .boolean()
    .optional()
    .describe('For list_models: return locally cached discovered models without opening the browser.'),
  include_descriptions: z
    .boolean()
    .optional()
    .describe('For list_models: include full model marketing descriptions.'),
  model: z
    .string()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe(
      'For set_settings (alias for selectedModel) or discover_settings (optional model to select before inspecting Run Settings).',
    ),
  operation: z
    .enum(['list', 'create', 'update', 'save', 'apply', 'delete'])
    .optional()
    .describe(
      'Sub-operation for manage_profiles (list|create|update|delete) or manage_presets (list|save|apply|delete).',
    ),
  id: z.string().min(1).max(100).optional().describe('Profile ID for manage_profiles.'),
  name: z.string().min(1).max(120).optional().describe('Profile or preset name.'),
  description: z.string().max(500).optional().describe('Profile or preset description.'),
  instructions: z
    .string()
    .min(1)
    .max(32_000)
    .optional()
    .describe('System instructions text for manage_profiles.'),
  preferredModel: z
    .string()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe('Preferred model for manage_presets save.'),
  preferred_model: z
    .string()
    .min(1)
    .max(200)
    .nullable()
    .optional()
    .describe('Snake-case alias for preferredModel in manage_presets save.'),
});
export type ConfigToolInput = z.infer<typeof ConfigToolInputSchema>;

export const TasksToolInputSchema = z.object({
  action: z
    .enum(['status', 'list', 'cancel', 'prune', 'analytics', 'route', 'plan'])
    .describe('Task lifecycle, telemetry, deterministic routing, or planning action.'),
  task_id: z.string().min(1).max(128).optional().describe('Task ID (required for status and cancel).'),
  status: TaskStatusSchema.optional().describe('Optional status filter for list.'),
  limit: z.number().int().min(1).max(100).optional().describe('Maximum tasks to return for list (default 20).'),
  delete_task_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe('For prune: delete a single specific task and all its artifacts.'),
  older_than_days: z
    .number()
    .int()
    .min(0)
    .max(3650)
    .optional()
    .describe('For prune: prune tasks older than this many days (default 14).'),
  keep_recent: z.number().int().min(0).max(500).optional().describe('For prune: keep N recent tasks (default 20).'),
  dry_run: z.boolean().optional().describe('For prune: preview deletions without modifying disk/DB (default true).'),
  window_days: z.number().int().min(1).max(3650).optional().describe('For analytics: lookback window in days.'),
  task_description: z.string().min(1).max(100_000).optional().describe('Task description for route or plan.'),
  task_type: TaskTypeSchema.optional().describe('Task type for route or plan.'),
  apply_settings: z.boolean().optional().describe('For route: persist recommended settings (default false).'),
  repository_root: z.string().min(1).optional().describe('Repository root path (required for plan).'),
  context_budget: z.number().int().positive().max(1_000_000).optional().describe('Token budget for plan.'),
  included_files: z.array(z.string().min(1)).optional().describe('Included files for plan.'),
  excluded_files: z.array(z.string().min(1)).optional().describe('Excluded files for plan.'),
});
export type TasksToolInput = z.infer<typeof TasksToolInputSchema>;

export const PatchToolInputSchema = z.object({
  action: z
    .enum(['preview', 'apply', 'rollback', 'verify'])
    .describe('Patch workflow action: preview, apply (requires approved=true), rollback, or verify.'),
  task_id: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe(
      'Task ID (required for preview/apply/rollback; optional for verify to inherit previous_task_id/chatUrl when prepare_repair_on_failure=true).',
    ),
  repository_root: z
    .string()
    .min(1)
    .optional()
    .describe('Repository root path (required for verify; optional override for preview/apply/rollback).'),
  patch_text: z.string().min(1).optional().describe('Optional raw diff/JSON edits override for preview or apply.'),
  allow_dirty: z.boolean().default(false).describe('Allow preview/apply on files with uncommitted git changes.'),
  include_diff: z.boolean().default(false).describe('For preview: include full unified diff text in response.'),
  approved: z
    .boolean()
    .optional()
    .describe('For apply: explicit user authorization is REQUIRED (must be true to modify files).'),
  runner: VerifyPatchRunnerSchema.optional().describe('For verify: allowlisted verification runner (default auto).'),
  npm_script: z
    .string()
    .regex(/^[a-zA-Z0-9:_-]+$/)
    .optional()
    .describe('For verify: npm script name when runner="npm_script".'),
  timeout_ms: z.number().int().min(5000).max(600_000).optional().describe('For verify: timeout in ms.'),
  test_paths: z
    .array(z.string().min(1).max(500))
    .max(50)
    .optional()
    .describe('For verify: optional relative test/file paths to scope verification.'),
  prepare_repair_on_failure: z
    .boolean()
    .default(false)
    .describe(
      'For verify: if true and verification fails, deterministically prepare a ready-to-submit follow-up repair_task_id in the same AI Studio thread without modifying files.',
    ),
});
export type PatchToolInput = z.infer<typeof PatchToolInputSchema>;

export const DelegateTaskInputSchema = z.object({
  ...PrepareTaskBaseShape,
  auto_route: z
    .boolean()
    .default(true)
    .describe('Automatically apply deterministic preset/profile/budget routing before preparing context.'),
  wait_for_completion: z.boolean().default(true),
  timeout_ms: z.number().int().min(5000).max(900_000).optional(),
  priority: z.enum(['high', 'normal', 'low']).default('normal'),
  continue_session: z
    .boolean()
    .optional()
    .describe(
      'Reuse the prior AI Studio chat thread instead of opening a new chat. Defaults to true when previous_task_id or chat_url is set.',
    ),
  allow_dirty: z
    .boolean()
    .default(false)
    .describe('Passed to automatic non-destructive patch preview when a diff is detected.'),
  include_diff: z
    .boolean()
    .default(false)
    .describe('If true and a diff is detected, include raw unified diff text in the automatic patch preview.'),
}).strict();
export type DelegateTaskInput = z.infer<typeof DelegateTaskInputSchema>;
