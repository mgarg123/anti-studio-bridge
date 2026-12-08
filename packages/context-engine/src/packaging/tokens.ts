export type TokenContentKind = 'code' | 'prose' | 'mixed';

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
