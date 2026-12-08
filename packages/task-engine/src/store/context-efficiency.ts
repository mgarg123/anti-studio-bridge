import type { TaskStore } from './sqlite.js';

export type TelemetryRow = ReturnType<TaskStore['listTelemetry']>[number];

export interface PullRoundDistribution {
  completedTasks: number;
  zeroRoundCompleted: number;
  multiRoundCompleted: number;
  zeroRoundCompletionRate: number;
  multiRoundCompletionRate: number;
  averagePullRounds: number;
  byPullRounds: Record<string, number>;
}

export interface ContextEfficiencyMetrics {
  averageTurn1EstimatedTokens: number;
  averageActualTokens: number;
  pullRoundDistribution: PullRoundDistribution;
  totalFilesBundled: number;
  skeletonFiles: number;
  fullFiles: number;
  slicedFiles: number;
  skeletonRatio: number;
  totalEstimatedTokensSaved: number;
  estimatedFullFileBaselineTokens: number;
  estimatedSavingsRatio: number;
  byContextMode: Record<string, number>;
}

export function computeContextEfficiencyMetrics(rows: TelemetryRow[]): ContextEfficiencyMetrics {
  let turn1TokenSum = 0;
  let turn1TokenCount = 0;
  let actualTokenSum = 0;
  let actualTokenCount = 0;

  let completedTasks = 0;
  let zeroRoundCompleted = 0;
  let multiRoundCompleted = 0;
  let completedPullRoundSum = 0;
  const byPullRounds: Record<string, number> = {};

  let totalFilesBundled = 0;
  let skeletonFiles = 0;
  let fullFiles = 0;
  let slicedFiles = 0;
  let totalEstimatedTokensSaved = 0;
  let totalEstimatedPromptTokens = 0;
  const byContextMode: Record<string, number> = {};

  for (const row of rows) {
    if (row.estimatedPromptTokens > 0) {
      turn1TokenSum += row.estimatedPromptTokens;
      turn1TokenCount += 1;
      totalEstimatedPromptTokens += row.estimatedPromptTokens;
    }
    if (row.actualTokens > 0) {
      actualTokenSum += row.actualTokens;
      actualTokenCount += 1;
    }

    totalFilesBundled += row.filesBundled;
    skeletonFiles += row.skeletonFiles;
    fullFiles += row.fullFiles;
    slicedFiles += row.filesSliced;
    totalEstimatedTokensSaved += row.estimatedTokensSaved;

    const modeKey = row.contextMode ?? 'unspecified';
    byContextMode[modeKey] = (byContextMode[modeKey] ?? 0) + 1;

    if (row.status === 'COMPLETED') {
      completedTasks += 1;
      const rounds = Math.max(0, row.pullRounds);
      completedPullRoundSum += rounds;
      const roundKey = String(rounds);
      byPullRounds[roundKey] = (byPullRounds[roundKey] ?? 0) + 1;
      if (rounds === 0) {
        zeroRoundCompleted += 1;
      } else {
        multiRoundCompleted += 1;
      }
    }
  }

  const estimatedFullFileBaselineTokens = totalEstimatedPromptTokens + totalEstimatedTokensSaved;
  const fileDenominator = Math.max(totalFilesBundled, skeletonFiles + fullFiles);

  return {
    averageTurn1EstimatedTokens: turn1TokenCount > 0 ? Math.round(turn1TokenSum / turn1TokenCount) : 0,
    averageActualTokens: actualTokenCount > 0 ? Math.round(actualTokenSum / actualTokenCount) : 0,
    pullRoundDistribution: {
      completedTasks,
      zeroRoundCompleted,
      multiRoundCompleted,
      zeroRoundCompletionRate: completedTasks > 0 ? round4(zeroRoundCompleted / completedTasks) : 0,
      multiRoundCompletionRate: completedTasks > 0 ? round4(multiRoundCompleted / completedTasks) : 0,
      averagePullRounds: completedTasks > 0 ? round4(completedPullRoundSum / completedTasks) : 0,
      byPullRounds,
    },
    totalFilesBundled,
    skeletonFiles,
    fullFiles,
    slicedFiles,
    skeletonRatio: fileDenominator > 0 ? round4(skeletonFiles / fileDenominator) : 0,
    totalEstimatedTokensSaved,
    estimatedFullFileBaselineTokens,
    estimatedSavingsRatio:
      estimatedFullFileBaselineTokens > 0
        ? round4(totalEstimatedTokensSaved / estimatedFullFileBaselineTokens)
        : 0,
    byContextMode,
  };
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}
