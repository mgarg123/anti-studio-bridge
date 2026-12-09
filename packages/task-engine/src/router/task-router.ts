import type { TaskType, ThinkingLevel } from '@anti-studio-bridge/shared';

export const DEFAULT_PRIORITY_MODEL = 'auto:best-pro';

export interface RouteTaskInput {
  taskType: TaskType;
  taskDescription: string;
  selectedFileCount?: number;
  estimatedTokens?: number;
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
  /\b(architect|migration|concurrency|race|deadlock|security|vulnerab|refactor|end-to-end|distributed|performance|bottleneck)\b/i;

export function routeTaskDeterministically(input: RouteTaskInput): TaskRoutingDecision {
  const decision = computeRoutingDecision(input);
  return {
    recommendedModel: DEFAULT_PRIORITY_MODEL,
    ...decision,
  };
}

function computeRoutingDecision(input: RouteTaskInput): Omit<TaskRoutingDecision, 'recommendedModel'> {
  const isComplexPrompt =
    COMPLEXITY_KEYWORDS.test(input.taskDescription) ||
    (input.selectedFileCount ?? 0) >= 12 ||
    (input.estimatedTokens ?? 0) >= 30_000;

  switch (input.taskType) {
    case 'architecture_review':
      return {
        taskType: input.taskType,
        recommendedPreset: 'Best Quality',
        recommendedProfileId: 'architecture-expert',
        recommendedThinkingLevel: 'High',
        recommendedContextBudget: 80_000,
        rationale: 'Architecture reviews benefit from High thinking, Architecture Expert instructions, and broad module context.',
      };

    case 'security_review':
      return {
        taskType: input.taskType,
        recommendedPreset: 'Best Quality',
        recommendedProfileId: 'code-reviewer',
        recommendedThinkingLevel: 'High',
        recommendedContextBudget: 64_000,
        rationale: 'Security reviews prioritize thorough edge-case inspection with High thinking and Code Reviewer profile.',
      };

    case 'code_generation':
    case 'refactoring':
      return {
        taskType: input.taskType,
        recommendedPreset: isComplexPrompt ? 'Best Quality' : 'Balanced',
        recommendedProfileId: 'implementation-engineer',
        recommendedThinkingLevel: isComplexPrompt ? 'High' : 'Medium',
        recommendedContextBudget: 64_000,
        rationale:
          'Code generation/refactoring uses Implementation Engineer profile for complete unified diffs.',
      };

    case 'debugging':
      return {
        taskType: input.taskType,
        recommendedPreset: isComplexPrompt ? 'Best Quality' : 'Balanced',
        recommendedProfileId: 'debugging-expert',
        recommendedThinkingLevel: isComplexPrompt ? 'High' : 'Medium',
        recommendedContextBudget: 48_000,
        rationale: 'Debugging tasks pair Debugging Expert root-cause instructions with focused dependency context.',
      };

    case 'code_review':
    case 'performance_review':
      return {
        taskType: input.taskType,
        recommendedPreset: isComplexPrompt ? 'Best Quality' : 'Balanced',
        recommendedProfileId: 'code-reviewer',
        recommendedThinkingLevel: isComplexPrompt ? 'High' : 'Medium',
        recommendedContextBudget: 64_000,
        rationale: 'Review tasks use Code Reviewer severity-ranked findings and balanced/high depth.',
      };

    case 'test_generation':
      return {
        taskType: input.taskType,
        recommendedPreset: 'Balanced',
        recommendedProfileId: 'implementation-engineer',
        recommendedThinkingLevel: 'Medium',
        recommendedContextBudget: 48_000,
        rationale: 'Test generation pairs target modules and existing tests with Implementation Engineer output.',
      };

    case 'implementation_plan':
      return {
        taskType: input.taskType,
        recommendedPreset: 'Best Quality',
        recommendedProfileId: 'architecture-expert',
        recommendedThinkingLevel: 'High',
        recommendedContextBudget: 64_000,
        rationale: 'Implementation planning maps cross-module dependencies before code generation.',
      };

    case 'general_question':
    default:
      return {
        taskType: input.taskType,
        recommendedPreset: isComplexPrompt ? 'Balanced' : 'Fast',
        recommendedProfileId: isComplexPrompt ? 'senior-software-engineer' : 'minimal-response',
        recommendedThinkingLevel: isComplexPrompt ? 'Medium' : 'Low',
        recommendedContextBudget: 24_000,
        rationale: 'General questions use Fast/Minimal defaults unless complexity signals warrant deeper analysis.',
      };
  }
}
