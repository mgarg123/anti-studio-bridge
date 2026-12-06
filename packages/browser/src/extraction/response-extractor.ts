import type { Locator, Page } from 'playwright';
import { AntiStudioBridgeError, createLogger, normalizeAiStudioToolbarGlue } from '@anti-studio-bridge/shared';
import {
  AI_STUDIO_SELECTORS,
  findFirstVisibleLocator,
} from '../ai-studio/selectors.js';

const logger = createLogger('browser:extraction');

export interface ExtractedResponse {
  responseText: string;
  thinkingText: string | null;
}

export class ResponseExtractor {
  public async waitForCompletionAndExtract(
    page: Page,
    previousTurnCount: number,
    timeoutMs = 300_000,
    signal?: AbortSignal,
    onPhaseChange?: (phase: 'THINKING' | 'GENERATING') => void,
  ): Promise<ExtractedResponse> {
    const startTime = Date.now();
    const maxDeadline = startTime + Math.max(timeoutMs * 3, 1_800_000);
    let lastActivityAt = startTime;
    let lastProgressSignature = '';
    let lastSnapshot = '';
    let stableCount = 0;
    let lastPhase: 'THINKING' | 'GENERATING' | null = null;

    while (Date.now() < maxDeadline && Date.now() - lastActivityAt < timeoutMs) {
      if (signal?.aborted) {
        const stopBtn = await findFirstVisibleLocator(
          page,
          AI_STUDIO_SELECTORS.stopButtonCandidates,
          300,
        );
        if (stopBtn) {
          await stopBtn.click().catch(() => undefined);
        }
        throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task generation was cancelled by user.');
      }

      await this.checkForErrorBanner(page);

      const stopButton = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.stopButtonCandidates,
        250,
      );
      const isGenerating = stopButton !== null;

      const extracted = await this.tryExtractLatestTurn(page, previousTurnCount);
      const hasAnswerText = Boolean(extracted && extracted.responseText.trim().length > 0);
      const hasThinking = Boolean(extracted?.thinkingText && extracted.thinkingText.trim().length > 0);

      const progressSignature = `${extracted?.thinkingText?.length ?? 0}:${extracted?.responseText?.length ?? 0}`;
      if (progressSignature !== lastProgressSignature) {
        lastProgressSignature = progressSignature;
        lastActivityAt = Date.now();
      }

      if (hasAnswerText) {
        if (lastPhase !== 'GENERATING') {
          lastPhase = 'GENERATING';
          onPhaseChange?.('GENERATING');
        }
      } else if ((isGenerating || hasThinking) && lastPhase === null) {
        if (hasThinking || (await this.hasVisibleThoughtBlock(page, previousTurnCount))) {
          lastPhase = 'THINKING';
          onPhaseChange?.('THINKING');
        }
      }

      if (!isGenerating && hasAnswerText && extracted) {
        if (extracted.responseText === lastSnapshot) {
          stableCount += 1;
        } else {
          lastSnapshot = extracted.responseText;
          stableCount = 0;
        }

        if (stableCount >= 2) {
          if (isInlineErrorTurn(extracted.responseText)) {
            throw new AntiStudioBridgeError(
              'EXTRACTION_FAILED',
              `AI Studio returned an inline error instead of a model response: ${extracted.responseText}`,
              {
                remediation:
                  'Check your Google AI Studio account, project permissions, or selected model in the browser window.',
              },
            );
          }
          logger.info(
            {
              responseLength: extracted.responseText.length,
              hasThinking: Boolean(extracted.thinkingText),
            },
            'AI Studio generation completed and extracted',
          );
          return extracted;
        }
      } else {
        // Reset stability if generation resumed or answer body is still empty (e.g. only Thought block rendered so far)
        lastSnapshot = '';
        stableCount = 0;
      }

      await page.waitForTimeout(700);
    }

    const elapsedMs = Date.now() - startTime;
    const stalledMs = Date.now() - lastActivityAt;
    throw new AntiStudioBridgeError(
      'GENERATION_TIMEOUT',
      stalledMs >= timeoutMs
        ? `Timed out after ${stalledMs}ms with no generation progress (total elapsed: ${elapsedMs}ms).`
        : `Timed out after reaching maximum generation cap of ${elapsedMs}ms.`,
    );
  }

  public async tryExtractLatestTurn(
    page: Page,
    previousTurnCount: number,
  ): Promise<ExtractedResponse | null> {
    const turnLocator = await this.resolveLatestTurnLocator(page, previousTurnCount);
    if (!turnLocator) {
      return null;
    }

    const thinkingText = await this.extractThoughtText(turnLocator);
    const thoughtSelectors = AI_STUDIO_SELECTORS.thoughtBlockCandidates;
    const rawAnswerText = await turnLocator
      .evaluate((el, selectors) => {
        const clone = el.cloneNode(true) as HTMLElement;
        for (const sel of selectors) {
          try {
            clone.querySelectorAll(sel).forEach((node) => node.remove());
          } catch {
            // Ignore invalid selector in clone cleanup
          }
        }
        return (clone.innerText || clone.textContent || '').trim();
      }, [...thoughtSelectors])
      .catch(async () => (await turnLocator.innerText().catch(() => '')).trim());

    if (!rawAnswerText) {
      return {
        responseText: '',
        thinkingText,
      };
    }

    let responseText = rawAnswerText;
    if (thinkingText && responseText.startsWith(thinkingText)) {
      responseText = responseText.slice(thinkingText.length).trim();
    }

    // Strip common UI chrome labels and glued code-block toolbars
    responseText = normalizeAiStudioToolbarGlue(
      responseText
        .replace(/^Model(?:\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?\s*\n+/i, '')
        .replace(/^(?:auto_awesome\s*\n\s*)?Thoughts?(?:\s*\n\s*Expand to view model thoughts)?\s*(?:\n|$)/i, ''),
    )
      .replace(/\n(thumb_up|thumb_down|content_copy|more_vert|Copy code)(\s*\n|$)/g, '\n')
      .trim();

    return {
      responseText,
      thinkingText,
    };
  }

  private async resolveLatestTurnLocator(
    page: Page,
    previousTurnCount: number,
  ): Promise<Locator | null> {
    for (const selector of AI_STUDIO_SELECTORS.modelTurnCandidates) {
      const locator = page.locator(selector);
      const count = await locator.count().catch(() => 0);
      if (count > previousTurnCount) {
        return locator.nth(count - 1);
      }
    }
    return null;
  }

  private async hasVisibleThoughtBlock(
    page: Page,
    previousTurnCount: number,
  ): Promise<boolean> {
    const turnLocator = await this.resolveLatestTurnLocator(page, previousTurnCount);
    if (!turnLocator) {
      return false;
    }
    for (const selector of AI_STUDIO_SELECTORS.thoughtBlockCandidates) {
      const visible = await turnLocator.locator(selector).first().isVisible().catch(() => false);
      if (visible) {
        return true;
      }
    }
    return false;
  }

  private async extractThoughtText(turnLocator: Locator): Promise<string | null> {
    for (const selector of AI_STUDIO_SELECTORS.thoughtBlockCandidates) {
      const thought = turnLocator.locator(selector).first();
      const visible = await thought.isVisible().catch(() => false);
      if (visible) {
        const text = (await thought.innerText().catch(() => '')).trim();
        if (text.length > 0) {
          return text;
        }
      }
    }
    return null;
  }

  private async checkForErrorBanner(page: Page): Promise<void> {
    const errorLocator = page
      .locator('[role="alert"], .error-banner, ms-error-banner')
      .first();
    const visible = await errorLocator.isVisible().catch(() => false);
    if (!visible) {
      return;
    }
    const text = (await errorLocator.innerText().catch(() => '')).trim();
    if (text && /error|quota|rate limit|failed|blocked|something went wrong/i.test(text)) {
      throw new AntiStudioBridgeError('EXTRACTION_FAILED', `AI Studio reported an error: ${text}`);
    }
  }

  /**
   * Scrapes the live conversation token counter (e.g. "110,308 tokens") from the AI Studio header.
   * Returns null if unavailable or unparseable; never throws.
   */
  public async extractTokenCount(page: Page): Promise<number | null> {
    try {
      const locator = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.tokenCountCandidates,
        400,
      );
      if (locator) {
        const text = (await locator.innerText().catch(() => '')).trim();
        const parsed = parseTokenBadgeText(text);
        if (parsed !== null) {
          return parsed;
        }
      }

      const fallbackText = await page
        .evaluate(() => {
          const candidates = Array.from(
            document.querySelectorAll('header *, ms-toolbar *, [role="banner"] *, span, div'),
          );
          for (const el of candidates) {
            if (el.children.length > 0) continue;
            const text = (el.textContent || '').trim();
            if (!/^\s*[\d,]+\s+tokens\s*$/i.test(text)) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0 && rect.top >= 0 && rect.top < 160) {
              return text;
            }
          }
          return null;
        })
        .catch(() => null);

      return fallbackText ? parseTokenBadgeText(fallbackText) : null;
    } catch {
      return null;
    }
  }
}

export function parseTokenBadgeText(text: string): number | null {
  const match = text.match(/([\d,]+)\s+tokens?\b/i);
  if (!match?.[1]) {
    return null;
  }
  const value = Number(match[1].replace(/,/g, ''));
  return Number.isFinite(value) && value >= 0 ? value : null;
}

function isInlineErrorTurn(responseText: string): boolean {
  const normalized = responseText.trim();
  return /^error\s*\n\s*(?:Permission denied|You do not have permission|Quota exceeded|Rate limit|Something went wrong|Failed to)/i.test(
    normalized,
  );
}
