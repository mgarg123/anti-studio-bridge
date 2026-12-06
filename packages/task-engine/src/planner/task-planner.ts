import path from 'node:path';
import {
  PathFilter,
  buildDependencyGraph,
  estimateTokens,
  loadExclusionsConfig,
  rankFiles,
  RepositoryScanner,
} from '@anti-studio-bridge/context-engine';
import type { TaskType } from '@anti-studio-bridge/shared';

export interface PlanTaskInput {
  repositoryRoot: string;
  taskDescription: string;
  taskType: TaskType;
  budgetTokens: number;
  configDir?: string;
  includedFiles?: string[];
  excludedFiles?: string[];
}

export interface PlannedSubtask {
  stepIndex: number;
  title: string;
  scopeGroup: string;
  taskType: TaskType;
  taskDescription: string;
  includedFiles: string[];
  estimatedTokens: number;
}

export interface TaskPlanResult {
  requiresSplitting: boolean;
  totalCandidateFiles: number;
  totalEstimatedTokens: number;
  budgetTokens: number;
  steps: PlannedSubtask[];
}

export function planTaskDeterministically(input: PlanTaskInput): TaskPlanResult {
  const exclusions = loadExclusionsConfig(input.configDir);
  const filter = new PathFilter(
    input.repositoryRoot,
    exclusions,
    input.excludedFiles ?? [],
  );
  const scanner = new RepositoryScanner(input.repositoryRoot, filter);
  const scanResult = scanner.scan({ includedFiles: input.includedFiles });
  const graph = buildDependencyGraph(scanResult.files);
  const ranked = rankFiles({
    files: scanResult.files,
    graph,
    taskDescription: input.taskDescription,
    taskType: input.taskType,
    includedFiles: input.includedFiles,
  });

  const relevant = ranked.filter((r) => r.score >= 12);
  const pool = relevant.length > 0 ? relevant : ranked.slice(0, Math.min(10, ranked.length));

  const perFileTokens = pool.map((item) => ({
    item,
    tokens: estimateTokens(item.file.content) + 40,
  }));

  const totalEstimatedTokens = perFileTokens.reduce((sum, entry) => sum + entry.tokens, 0);
  const effectiveBudget = Math.max(1000, input.budgetTokens - 800);

  if (totalEstimatedTokens <= effectiveBudget || pool.length <= 1) {
    return {
      requiresSplitting: false,
      totalCandidateFiles: pool.length,
      totalEstimatedTokens,
      budgetTokens: input.budgetTokens,
      steps: [
        {
          stepIndex: 1,
          title: 'Single-pass task execution',
          scopeGroup: 'all',
          taskType: input.taskType,
          taskDescription: input.taskDescription,
          includedFiles: pool.map((p) => p.file.relativePath),
          estimatedTokens: totalEstimatedTokens,
        },
      ],
    };
  }

  // Group files by top-level scope (e.g., packages/<pkg> or src/<dir>) and pack within budget
  const groups = new Map<string, Array<{ path: string; tokens: number }>>();
  for (const { item, tokens } of perFileTokens) {
    const scope = deriveScopeGroup(item.file.relativePath);
    const list = groups.get(scope) ?? [];
    list.push({ path: item.file.relativePath, tokens });
    groups.set(scope, list);
  }

  const steps: PlannedSubtask[] = [];
  let currentFiles: string[] = [];
  let currentScopes = new Set<string>();
  let currentTokens = 0;

  const flushStep = () => {
    if (currentFiles.length === 0) {
      return;
    }
    const stepIndex = steps.length + 1;
    const scopeLabel = Array.from(currentScopes).join(', ');
    steps.push({
      stepIndex,
      title: `Part ${stepIndex}: ${scopeLabel}`,
      scopeGroup: scopeLabel,
      taskType: input.taskType,
      taskDescription: `${input.taskDescription}\n\n[Sub-task ${stepIndex} focused on: ${scopeLabel}]`,
      includedFiles: [...currentFiles],
      estimatedTokens: currentTokens,
    });
    currentFiles = [];
    currentScopes = new Set();
    currentTokens = 0;
  };

  for (const [scope, items] of groups) {
    for (const f of items) {
      if (currentFiles.length > 0 && currentTokens + f.tokens > effectiveBudget) {
        flushStep();
      }
      currentFiles.push(f.path);
      currentScopes.add(scope);
      currentTokens += f.tokens;
    }
  }
  flushStep();

  return {
    requiresSplitting: steps.length > 1,
    totalCandidateFiles: pool.length,
    totalEstimatedTokens,
    budgetTokens: input.budgetTokens,
    steps,
  };
}

function deriveScopeGroup(relPath: string): string {
  const parts = relPath.split('/');
  if (parts.length >= 2 && (parts[0] === 'packages' || parts[0] === 'apps')) {
    return `${parts[0]}/${parts[1]}`;
  }
  if (parts.length >= 2) {
    return path.posix.join(parts[0]!, parts[1]!);
  }
  return parts[0] ?? 'root';
}
