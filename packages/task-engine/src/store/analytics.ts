import type { TaskStore } from './sqlite.js';
import { clampTokenCalibrationMultiplier, DEFAULT_MIN_CALIBRATION_SAMPLES } from '@anti-studio-bridge/context-engine';
import {
  computeContextEfficiencyMetrics,
  type ContextEfficiencyMetrics,
} from './context-efficiency.js';

export interface ModelUsageStat {
  model: string;
  count: number;
  avgDurationMs: number;
}

export interface TokenCalibrationSummary {
  turnSamples: number;
  liveScrapedSamples: number;
  totalEstimatedTokens: number;
  totalActualTokens: number;
  avgActualToEstimatedRatio: number | null;
  calibrationMultiplier: number;
  calibrated: boolean;
}

export interface AnalyticsReport {
  windowDays: number | null;
  totalTasks: number;
  byStatus: Record<string, number>;
  byTaskType: Record<string, number>;
  byModel: ModelUsageStat[];
  errorsByCode: Record<string, number>;
  contextEfficiency: ContextEfficiencyMetrics;
  tokenCalibration: TokenCalibrationSummary;
  quotaOptimization: {
    tokenCountNote: 'estimated';
    totalEstimatedPromptTokensOffloaded: number;
    totalActualTokensReported: number;
    totalTokenDeltaOffloaded: number;
    totalFilesBundledLocally: number;
    totalFilesAstSliced: number;
    totalFullResponseTokensEstimated: number;
    totalCompactReturnedTokensEstimated: number;
    estimatedResponseTokensSavedByCompactMode: number;
  };
  generatedAt: string;
}

export function buildAnalyticsReport(
  taskStore: TaskStore,
  windowDays?: number,
): AnalyticsReport {
  const sinceIso =
    windowDays !== undefined
      ? new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000).toISOString()
      : undefined;

  const rows = taskStore.listTelemetry(sinceIso);
  const byStatus: Record<string, number> = {};
  const byTaskType: Record<string, number> = {};
  const errorsByCode: Record<string, number> = {};
  const modelAgg = new Map<string, { count: number; totalDuration: number; durationSamples: number }>();

  let totalEstimatedPromptTokensOffloaded = 0;
  let totalActualTokensReported = 0;
  let totalTokenDeltaOffloaded = 0;
  let totalFilesBundledLocally = 0;
  let totalFilesAstSliced = 0;
  let totalFullChars = 0;
  let totalCompactChars = 0;

  for (const row of rows) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
    byTaskType[row.taskType] = (byTaskType[row.taskType] ?? 0) + 1;

    if (row.errorCode) {
      errorsByCode[row.errorCode] = (errorsByCode[row.errorCode] ?? 0) + 1;
    }

    if (row.modelUsed) {
      const curr = modelAgg.get(row.modelUsed) ?? {
        count: 0,
        totalDuration: 0,
        durationSamples: 0,
      };
      curr.count += 1;
      if (row.durationMs > 0) {
        curr.totalDuration += row.durationMs;
        curr.durationSamples += 1;
      }
      modelAgg.set(row.modelUsed, curr);
    }

    if (row.status === 'COMPLETED') {
      totalEstimatedPromptTokensOffloaded += row.estimatedPromptTokens;
      totalActualTokensReported += row.actualTokens;
      totalTokenDeltaOffloaded += row.tokenDelta > 0 ? row.tokenDelta : row.actualTokens;
    }
    totalFilesBundledLocally += row.filesBundled;
    totalFilesAstSliced += row.filesSliced;
    totalFullChars += row.fullResponseChars;
    totalCompactChars += row.compactResponseChars;
  }

  const byModel: ModelUsageStat[] = Array.from(modelAgg.entries())
    .map(([model, stat]) => ({
      model,
      count: stat.count,
      avgDurationMs:
        stat.durationSamples > 0 ? Math.round(stat.totalDuration / stat.durationSamples) : 0,
    }))
    .sort((a, b) => b.count - a.count);

  const totalFullResponseTokensEstimated = Math.ceil(totalFullChars / 4);
  const totalCompactReturnedTokensEstimated = Math.ceil(totalCompactChars / 4);

  const turnRows =
    typeof taskStore.listTurnTokenTelemetry === 'function'
      ? taskStore.listTurnTokenTelemetry(sinceIso)
      : [];

  let calTurnSamples = 0;
  let calLiveScrapedSamples = 0;
  let calTotalEstimatedTokens = 0;
  let calTotalActualTokens = 0;
  let pairedEstimated = 0;
  let pairedActual = 0;

  if (turnRows.length > 0) {
    calTurnSamples = turnRows.length;
    for (const sample of turnRows) {
      calTotalEstimatedTokens += sample.estimatedTokens;
      if (sample.actualTokens !== null && sample.actualTokens > 0) {
        calLiveScrapedSamples += 1;
        calTotalActualTokens += sample.actualTokens;
        if (sample.estimatedTokens > 0) {
          pairedEstimated += sample.estimatedTokens;
          pairedActual += sample.actualTokens;
        }
      }
    }
  } else {
    for (const row of rows) {
      if (row.status !== 'COMPLETED') continue;
      if (row.estimatedPromptTokens <= 0 && row.actualTokens <= 0) continue;
      calTurnSamples += 1;
      calTotalEstimatedTokens += row.estimatedPromptTokens;
      if (row.actualTokens > 0) {
        calLiveScrapedSamples += 1;
        calTotalActualTokens += row.actualTokens;
        if (row.estimatedPromptTokens > 0) {
          pairedEstimated += row.estimatedPromptTokens;
          pairedActual += row.actualTokens;
        }
      }
    }
  }

  const avgRatio =
    pairedEstimated > 0 ? Math.round((pairedActual / pairedEstimated) * 1000) / 1000 : null;
  const calibrated =
    calLiveScrapedSamples >= DEFAULT_MIN_CALIBRATION_SAMPLES && avgRatio !== null;

  const tokenCalibration: TokenCalibrationSummary = {
    turnSamples: calTurnSamples,
    liveScrapedSamples: calLiveScrapedSamples,
    totalEstimatedTokens: calTotalEstimatedTokens,
    totalActualTokens: calTotalActualTokens,
    avgActualToEstimatedRatio: avgRatio,
    calibrationMultiplier:
      calibrated && avgRatio !== null ? clampTokenCalibrationMultiplier(avgRatio) : 1,
    calibrated,
  };

  return {
    windowDays: windowDays ?? null,
    totalTasks: rows.length,
    byStatus,
    byTaskType,
    byModel,
    errorsByCode,
    tokenCalibration,
    quotaOptimization: {
      tokenCountNote: 'estimated',
      totalEstimatedPromptTokensOffloaded,
      totalActualTokensReported,
      totalTokenDeltaOffloaded,
      totalFilesBundledLocally,
      totalFilesAstSliced,
      totalFullResponseTokensEstimated,
      totalCompactReturnedTokensEstimated,
      estimatedResponseTokensSavedByCompactMode: Math.max(
        0,
        totalFullResponseTokensEstimated - totalCompactReturnedTokensEstimated,
      ),
    },
    contextEfficiency: computeContextEfficiencyMetrics(rows),
    generatedAt: new Date().toISOString(),
  };
}
