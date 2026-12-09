export type TokenContentKind = 'code' | 'prose' | 'mixed';

export const MIN_TOKEN_CALIBRATION_MULTIPLIER = 0.75;
export const MAX_TOKEN_CALIBRATION_MULTIPLIER = 1.35;
export const DEFAULT_MIN_CALIBRATION_SAMPLES = 3;

export interface TokenCalibrationSample {
  estimatedTokens: number;
  actualTokens: number;
}

export interface TokenCalibrationFactorResult {
  multiplier: number;
  rawRatio: number | null;
  sampleCount: number;
  calibrated: boolean;
}

/**
 * Deterministic, code-calibrated token estimator.
 * Source code averages ~3.3 chars/token in SentencePiece/BPE tokenizers due to
 * punctuation, indentation, and camelCase/snake_case splits, whereas prose averages ~4.0.
 */
export function estimateTokens(text: string, kind: TokenContentKind = 'mixed'): number {
  if (text.length === 0) {
    return 0;
  }
  const divisor = kind === 'code' ? 3.3 : kind === 'prose' ? 4.0 : 3.6;
  return Math.max(1, Math.ceil(text.length / divisor));
}

export function clampTokenCalibrationMultiplier(
  multiplier: number,
  minMultiplier = MIN_TOKEN_CALIBRATION_MULTIPLIER,
  maxMultiplier = MAX_TOKEN_CALIBRATION_MULTIPLIER,
): number {
  if (!Number.isFinite(multiplier) || multiplier <= 0) {
    return 1;
  }
  const clamped = Math.min(maxMultiplier, Math.max(minMultiplier, multiplier));
  return Math.round(clamped * 1000) / 1000;
}

export function computeTokenCalibrationMultiplier(
  samples: readonly TokenCalibrationSample[],
  options?: {
    minSamples?: number;
    minMultiplier?: number;
    maxMultiplier?: number;
  },
): TokenCalibrationFactorResult {
  const minSamples = Math.max(1, options?.minSamples ?? DEFAULT_MIN_CALIBRATION_SAMPLES);
  const minMultiplier = options?.minMultiplier ?? MIN_TOKEN_CALIBRATION_MULTIPLIER;
  const maxMultiplier = options?.maxMultiplier ?? MAX_TOKEN_CALIBRATION_MULTIPLIER;

  let validCount = 0;
  let totalEstimated = 0;
  let totalActual = 0;

  for (const sample of samples) {
    if (
      typeof sample.estimatedTokens === 'number' &&
      Number.isFinite(sample.estimatedTokens) &&
      sample.estimatedTokens > 0 &&
      typeof sample.actualTokens === 'number' &&
      Number.isFinite(sample.actualTokens) &&
      sample.actualTokens > 0
    ) {
      validCount += 1;
      totalEstimated += sample.estimatedTokens;
      totalActual += sample.actualTokens;
    }
  }

  const rawRatio =
    validCount > 0 && totalEstimated > 0
      ? Math.round((totalActual / totalEstimated) * 1000) / 1000
      : null;

  if (validCount < minSamples || rawRatio === null) {
    return {
      multiplier: 1,
      rawRatio,
      sampleCount: validCount,
      calibrated: false,
    };
  }

  return {
    multiplier: clampTokenCalibrationMultiplier(rawRatio, minMultiplier, maxMultiplier),
    rawRatio,
    sampleCount: validCount,
    calibrated: true,
  };
}

export function calibrateTokenEstimate(estimatedTokens: number, multiplier = 1): number {
  if (estimatedTokens <= 0) {
    return 0;
  }
  const effective = clampTokenCalibrationMultiplier(multiplier);
  return Math.max(1, Math.ceil(estimatedTokens * effective));
}

export function calibrateTokenBudget(budgetTokens: number, multiplier = 1): number {
  if (budgetTokens <= 0) {
    return 0;
  }
  const effective = clampTokenCalibrationMultiplier(multiplier);
  return Math.max(256, Math.round(budgetTokens / effective));
}
