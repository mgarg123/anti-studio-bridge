import type { TaskType, ThinkingLevel } from '@anti-studio-bridge/shared';

export const DEFAULT_PRIORITY_MODEL = 'auto:best-pro';

export interface RouteTaskInput {
  taskType: TaskType;
  taskDescription: string;
  selectedFileCount?: number;
  estimatedTokens?: number;
  includedFiles?: string[];
  focusSymbols?: string[];
}

export interface TaskRoutingDecision {
  taskType: TaskType;
  recommendedModel: string;
  recommendedPreset: 'Best Quality' | 'Balanced' | 'Fast';
  recommendedProfileId: string;
  recommendedThinkingLevel: ThinkingLevel;
  recommendedContextBudget: number;
  rationale: string;
}

const COMPLEXITY_KEYWORDS =
  /\b(architect|migration|concurrency|race|deadlock|security|vulnerab|end-to-end|distributed|performance|bottleneck)\b/i;

const BROAD_SCOPE_KEYWORDS =
  /\b(repo-wide|codebase-wide|entire\s+repo|all\s+packages|across\s+all|multi-package)\b/i;

const INLINE_FILE_PATH_RE =
  /\b[\w./-]+\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|dart|py|go|rs|java|kt|swift|cs|cpp|c|h|hpp|vue|svelte|json|yaml|yml)\b/gi;

export function routeTaskDeterministically(input: RouteTaskInput): TaskRoutingDecision {
  const decision = computeRoutingDecision(input);
  return {
    recommendedModel: DEFAULT_PRIORITY_MODEL,
    ...decision,
  };
}

function computeRoutingDecision(input: RouteTaskInput): Omit<TaskRoutingDecision, 'recommendedModel'> {
  const includedCount = input.includedFiles?.length ?? 0;
  const focusSymbolCount = input.focusSymbols?.length ?? 0;
  const mentionedPaths = new Set(
    (input.taskDescription.match(INLINE_FILE_PATH_RE) ?? []).map((p) => p.toLowerCase()),
  );
  const isBroadPrompt =
    BROAD_SCOPE_KEYWORDS.test(input.taskDescription) ||
    includedCount > 4 ||
    (input.selectedFileCount ?? 0) >= 12 ||
    (input.estimatedTokens ?? 0) >= 30_000;
  const isFocusedScope =
    !isBroadPrompt &&
    (focusSymbolCount > 0 ||
      (includedCount > 0 && includedCount <= 4) ||
      (input.selectedFileCount !== undefined &&
        input.selectedFileCount > 0 &&
        input.selectedFileCount <= 4) ||
      (mentionedPaths.size > 0 && mentionedPaths.size <= 4));
  const isComplexPrompt =
    COMPLEXITY_KEYWORDS.test(input.taskDescription) || isBroadPrompt;

  switch (input.taskType) {
    case 'architecture_review':
      return {
        taskType: input.taskType,
        recommendedPreset: 'Best Quality',
        recommendedProfileId: 'architecture-expert',
        recommendedThinkingLevel: 'High',
        recommendedContextBudget: isFocusedScope ? 48_000 : 64_000,
        rationale: 'Architecture reviews benefit from High thinking, Architecture Expert instructions, and broad module context.',
      };

    case 'security_review':
      return {
        taskType: input.taskType,
        recommendedPreset: 'Best Quality',
        recommendedProfileId: 'code-reviewer',
        recommendedThinkingLevel: 'High',
        recommendedContextBudget: isFocusedScope ? 48_000 : 64_000,
        rationale: 'Security reviews prioritize thorough edge-case inspection with High thinking and Code Reviewer profile.',
      };

    case 'code_generation':
    case 'refactoring':
      return {
        taskType: input.taskType,
        recommendedPreset: isComplexPrompt ? 'Best Quality' : 'Balanced',
        recommendedProfileId: 'implementation-engineer',
        recommendedThinkingLevel: isComplexPrompt ? 'High' : 'Medium',
        recommendedContextBudget: isFocusedScope ? 24_000 : isComplexPrompt ? 48_000 : 32_000,
        rationale:
          'Code generation/refactoring uses Implementation Engineer profile for complete unified diffs.',
      };

    case 'debugging':
      return {
        taskType: input.taskType,
        recommendedPreset: isComplexPrompt ? 'Best Quality' : 'Balanced',
        recommendedProfileId: 'debugging-expert',
        recommendedThinkingLevel: isComplexPrompt ? 'High' : 'Medium',
        recommendedContextBudget: isFocusedScope ? 24_000 : isComplexPrompt ? 48_000 : 32_000,
        rationale: 'Debugging tasks pair Debugging Expert root-cause instructions with focused dependency context.',
      };

    case 'code_review':
    case 'performance_review':
      return {
        taskType: input.taskType,
        recommendedPreset: isComplexPrompt ? 'Best Quality' : 'Balanced',
        recommendedProfileId: 'code-reviewer',
        recommendedThinkingLevel: isComplexPrompt ? 'High' : 'Medium',
        recommendedContextBudget: isFocusedScope ? 32_000 : isComplexPrompt ? 64_000 : 48_000,
        rationale: 'Review tasks use Code Reviewer severity-ranked findings and balanced/high depth.',
      };

    case 'test_generation':
      return {
        taskType: input.taskType,
        recommendedPreset: 'Balanced',
        recommendedProfileId: 'implementation-engineer',
        recommendedThinkingLevel: 'Medium',
        recommendedContextBudget: isFocusedScope ? 24_000 : 32_000,
        rationale: 'Test generation pairs target modules and existing tests with Implementation Engineer output.',
      };

    case 'implementation_plan':
      return {
        taskType: input.taskType,
        recommendedPreset: 'Best Quality',
        recommendedProfileId: 'architecture-expert',
        recommendedThinkingLevel: 'High',
        recommendedContextBudget: isFocusedScope ? 32_000 : isComplexPrompt ? 64_000 : 48_000,
        rationale: 'Implementation planning maps cross-module dependencies before code generation.',
      };

    case 'general_question':
    default:
      return {
        taskType: input.taskType,
        recommendedPreset: isComplexPrompt ? 'Balanced' : 'Fast',
        recommendedProfileId: isComplexPrompt ? 'senior-software-engineer' : 'minimal-response',
        recommendedThinkingLevel: isComplexPrompt ? 'Medium' : 'Low',
        recommendedContextBudget: isComplexPrompt ? 24_000 : 16_000,
        rationale: 'General questions use Fast/Minimal defaults unless complexity signals warrant deeper analysis.',
      };
  }
}
