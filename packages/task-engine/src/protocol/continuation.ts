import type { GenerationFinishReason } from '@anti-studio-bridge/shared';

export type TruncationReason =
  | 'finish_reason_max_tokens'
  | 'unclosed_diff_fence'
  | 'unclosed_json_fence'
  | 'unclosed_code_fence'
  | 'incomplete_json_patch'
  | 'none';

export interface TruncationDetectionResult {
  truncated: boolean;
  reason: TruncationReason;
  openFenceLanguage?: string;
  anchorText?: string;
}

const DEFAULT_ANCHOR_CHARS = 80;
const MIN_OVERLAP_CHARS = 6;
const MAX_OVERLAP_SCAN_CHARS = 240;

export function extractContinuationAnchor(text: string, maxChars = DEFAULT_ANCHOR_CHARS): string {
  const trimmed = text.replace(/\s+$/, '');
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return trimmed.slice(-maxChars);
}

function inspectOpenCodeFence(text: string): { isOpen: boolean; language: string; openContent: string } {
  const lines = text.split(/\r?\n/);
  let openChar: '`' | '~' | null = null;
  let openLen = 0;
  let language = '';
  const openLines: string[] = [];

  for (const line of lines) {
    if (openChar === null) {
      const openMatch = /^\s*(`{3,}|~{3,})([^\s`~]*)/.exec(line);
      if (openMatch?.[1]) {
        openChar = openMatch[1][0] as '`' | '~';
        openLen = openMatch[1].length;
        language = (openMatch[2] ?? '').toLowerCase();
        openLines.length = 0;
      }
    } else {
      const trimmed = line.trim();
      const isClosing =
        trimmed.length >= openLen &&
        trimmed.split('').every((ch) => ch === openChar);
      if (isClosing) {
        openChar = null;
        openLen = 0;
        language = '';
        openLines.length = 0;
      } else {
        openLines.push(line);
      }
    }
  }

  return {
    isOpen: openChar !== null,
    language,
    openContent: openLines.join('\n'),
  };
}

export function detectOutputTruncation(
  responseText: string,
  finishReason?: GenerationFinishReason,
): TruncationDetectionResult {
  if (finishReason === 'SAFETY' || finishReason === 'RECITATION') {
    return { truncated: false, reason: 'none' };
  }

  const trimmed = responseText.trim();
  if (!trimmed) {
    return { truncated: false, reason: 'none' };
  }

  const fenceState = inspectOpenCodeFence(responseText);
  const anchorText = extractContinuationAnchor(responseText);

  if (finishReason === 'MAX_TOKENS') {
    return {
      truncated: true,
      reason: 'finish_reason_max_tokens',
      ...(fenceState.isOpen && fenceState.language ? { openFenceLanguage: fenceState.language } : {}),
      anchorText,
    };
  }

  if (fenceState.isOpen) {
    if (fenceState.language === 'diff' || fenceState.language === 'patch') {
      return {
        truncated: true,
        reason: 'unclosed_diff_fence',
        openFenceLanguage: fenceState.language,
        anchorText,
      };
    }
    if (fenceState.language === 'json') {
      return {
        truncated: true,
        reason: 'unclosed_json_fence',
        openFenceLanguage: 'json',
        anchorText,
      };
    }
    const looksLikePatch =
      /(?:^|\n)---\s+a\//.test(fenceState.openContent) ||
      /"files"\s*:\s*\[/.test(fenceState.openContent);
    if (looksLikePatch || fenceState.openContent.trim().length >= 80) {
      return {
        truncated: true,
        reason: 'unclosed_code_fence',
        ...(fenceState.language ? { openFenceLanguage: fenceState.language } : {}),
        anchorText,
      };
    }
  }

  // Catch raw unfenced JSON edit payloads cut off mid-object
  if (/^\s*\{\s*"(?:summary|files)"/.test(trimmed) && !trimmed.endsWith('}')) {
    try {
      JSON.parse(trimmed);
    } catch {
      return {
        truncated: true,
        reason: 'incomplete_json_patch',
        anchorText,
      };
    }
  }

  return { truncated: false, reason: 'none' };
}

export function buildContinuationPrompt(
  accumulatedText: string,
  detection: TruncationDetectionResult,
): string {
  const anchor = detection.anchorText ?? extractContinuationAnchor(accumulatedText, DEFAULT_ANCHOR_CHARS);
  const fenceGuidance = detection.openFenceLanguage
    ? ` You were inside an open \`\`\`${detection.openFenceLanguage} block—continue the raw block content directly without re-opening the fence, and close it with \`\`\` when finished.`
    : '';

  return [
    `Your previous response was truncated (${detection.reason}).`,
    `Continue verbatim from: ${anchor}`,
    '',
    `Do not repeat earlier sections or add introductory commentary.${fenceGuidance}`,
  ].join('\n');
}

export function stitchContinuationChunks(
  existing: string,
  continuation: string,
  openFenceLanguage?: string,
): string {
  let next = continuation.replace(/^\r?\n+/, '');
  if (!next.trim()) {
    return existing;
  }

  // If we were inside an open fence and the model re-opened the fence in its continuation turn, strip the duplicate header.
  if (openFenceLanguage) {
    const escapedLang = openFenceLanguage.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const reopenRe = new RegExp(`^(?:[^\\n\`]{0,120}\\r?\\n)?\`\`\`(?:${escapedLang})?\\s*\\r?\\n`, 'i');
    if (reopenRe.test(next)) {
      next = next.replace(reopenRe, '');
    }
  }

  // Deduplicate overlapping suffix/prefix when the model echoes part of the anchor text.
  const scanLen = Math.min(existing.length, next.length, MAX_OVERLAP_SCAN_CHARS);
  let overlapLen = 0;
  for (let len = scanLen; len >= MIN_OVERLAP_CHARS; len--) {
    if (existing.endsWith(next.slice(0, len))) {
      overlapLen = len;
      break;
    }
  }

  if (overlapLen > 0) {
    return `${existing}${next.slice(overlapLen)}`;
  }

  const existingEndsWithNewline = existing.endsWith('\n') || existing.endsWith('\r');
  const needsLineBreak =
    !existingEndsWithNewline &&
    (/^(?:```|~~~|@@\s|---\s+a\/|\+\+\+\s+b\/)/.test(next) ||
      (openFenceLanguage === 'diff' && /^[+\- ]/.test(next)));

  return needsLineBreak ? `${existing}\n${next}` : `${existing}${next}`;
}
