import type { BrowserContext, Locator, Page, Response as PlaywrightResponse } from 'playwright';
import {
  type ExtractionSource,
  type GenerationFinishReason,
  AntiStudioBridgeError,
  createLogger,
  normalizeAiStudioToolbarGlue,
} from '@anti-studio-bridge/shared';
import {
  AI_STUDIO_SELECTORS,
  findFirstVisibleLocator,
} from '../ai-studio/selectors.js';

const logger = createLogger('browser:extraction');

export interface ExtractedResponse {
  responseText: string;
  thinkingText: string | null;
  finishReason?: GenerationFinishReason;
  finishReasonBanner?: string;
  extractionSource?: ExtractionSource;
}

export const CLIPBOARD_SPY_GLOBAL_KEY = '__antiStudioClipboardSpy';

const DEFAULT_CLIPBOARD_CAPTURE_TIMEOUT_MS = 1_200;
const instrumentedContexts = new WeakSet<BrowserContext>();

/**
 * Idempotent browser init script that spies on both navigator.clipboard.writeText
 * and document.execCommand('copy') (Angular CDK fallback) using a monotonic sequence counter.
 */
export const CLIPBOARD_SPY_INIT_SCRIPT = `(() => {
  const key = ${JSON.stringify(CLIPBOARD_SPY_GLOBAL_KEY)};
  const win = window;
  if (win[key] && win[key].installed) {
    return;
  }
  const state = {
    installed: true,
    seq: 0,
    lastText: null,
    lastUpdatedAt: 0,
  };
  win[key] = state;

  const record = (text) => {
    if (typeof text === 'string') {
      state.seq += 1;
      state.lastText = text;
      state.lastUpdatedAt = Date.now();
    }
  };

  try {
    const clip = navigator.clipboard;
    if (clip && typeof clip.writeText === 'function') {
      const origWriteText = clip.writeText.bind(clip);
      const wrappedWriteText = (text) => {
        record(String(text));
        try {
          const res = origWriteText(text);
          if (res && typeof res.catch === 'function') {
            return res.catch(() => undefined);
          }
          return Promise.resolve();
        } catch {
          return Promise.resolve();
        }
      };
      try {
        clip.writeText = wrappedWriteText;
      } catch {
        Object.defineProperty(clip, 'writeText', {
          configurable: true,
          writable: true,
          value: wrappedWriteText,
        });
      }
    } else {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: (text) => {
            record(String(text));
            return Promise.resolve();
          },
          readText: () => Promise.resolve(state.lastText ?? ''),
        },
      });
    }
  } catch {
    // Ignore read-only clipboard environments; execCommand hook remains active
  }

  try {
    if (typeof document.execCommand === 'function') {
      const origExecCommand = document.execCommand.bind(document);
      document.execCommand = (commandId, showUI, value) => {
        if (typeof commandId === 'string' && commandId.toLowerCase() === 'copy') {
          try {
            const active = document.activeElement;
            if (
              active &&
              (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') &&
              typeof active.value === 'string' &&
              active.value.length > 0
            ) {
              record(active.value);
            } else {
              const sel = window.getSelection ? String(window.getSelection() ?? '') : '';
              if (sel.length > 0) {
                record(sel);
              }
            }
          } catch {
            // Best-effort capture
          }
        }
        return origExecCommand(commandId, showUI, value);
      };
    }
  } catch {
    // Best-effort execCommand wrap
  }
})();`;

export async function ensureClipboardSpyInstalled(page: Page): Promise<void> {
  try {
    const ctx = typeof page.context === 'function' ? page.context() : null;
    if (ctx && !instrumentedContexts.has(ctx) && typeof ctx.addInitScript === 'function') {
      instrumentedContexts.add(ctx);
      await ctx.addInitScript(CLIPBOARD_SPY_INIT_SCRIPT).catch(() => undefined);
    }
    if (typeof page.evaluate === 'function') {
      await page.evaluate(CLIPBOARD_SPY_INIT_SCRIPT).catch(() => undefined);
    }
  } catch {
    // Best-effort spy installation; DOM fallback remains available
  }
}

export interface RateLimitObserverState {
  error: AntiStudioBridgeError | null;
  httpStatus: number | null;
  retryAfterMs: number | null;
  endpointUrl: string | null;
}

export interface RateLimitObserverHandle {
  state: RateLimitObserverState;
  dispose: () => void;
}

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 60_000;
const RATE_LIMIT_TEXT_RE =
  /rate[\s-]?limit|too many requests|quota exceeded|reached your (?:free |daily |minute |hourly )?(?:rate |usage )?limit|resource has been exhausted|resource_exhausted|\b429\b|limit exceeded|try again in \d+\s*(?:s|sec|second|m|min|minute|h|hr|hour)/i;
const SAFETY_STOP_RE =
  /blocked due to safety|stopped.*safety|safety filter|violates? (?:our )?(?:safety|content|usage) polic|response was blocked|finish_reason[:=\s]+safety/i;
const RECITATION_STOP_RE =
  /blocked due to recitation|stopped.*recitation|recitation check|copyrighted material|finish_reason[:=\s]+recitation/i;
const MAX_TOKENS_STOP_RE =
  /maximum (?:output )?token limit|max[_ ]output[_ ]tokens|reached the maximum (?:output )?length|output was truncated|finish_reason[:=\s]+max_tokens/i;

export function isRateLimitText(text: string): boolean {
  return RATE_LIMIT_TEXT_RE.test(text);
}

export function detectFinishReasonText(text: string): GenerationFinishReason | null {
  if (RECITATION_STOP_RE.test(text)) {
    return 'RECITATION';
  }
  if (SAFETY_STOP_RE.test(text)) {
    return 'SAFETY';
  }
  if (MAX_TOKENS_STOP_RE.test(text)) {
    return 'MAX_TOKENS';
  }
  return null;
}

export function parseCooldownHintMs(
  text?: string | null,
  retryAfterHeader?: string | null,
  nowMs = Date.now(),
): { retryAfterMs: number; source: 'header' | 'banner' | 'default' } {
  if (retryAfterHeader && retryAfterHeader.trim().length > 0) {
    const raw = retryAfterHeader.trim();
    if (/^\d+$/.test(raw)) {
      const seconds = Number(raw);
      if (Number.isFinite(seconds) && seconds > 0) {
        return { retryAfterMs: seconds * 1_000, source: 'header' };
      }
    } else {
      const parsedDate = Date.parse(raw);
      if (Number.isFinite(parsedDate) && parsedDate > nowMs) {
        return { retryAfterMs: Math.max(1_000, parsedDate - nowMs), source: 'header' };
      }
    }
  }

  if (text) {
    const durationMatch = text.match(
      /(?:try again|retry|wait|available)[\s\w]{0,20}?\b(\d+)\s*(ms|milliseconds?|s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?)\b/i,
    );
    if (durationMatch?.[1] && durationMatch[2]) {
      const value = Number(durationMatch[1]);
      const unit = durationMatch[2].toLowerCase();
      if (Number.isFinite(value) && value > 0) {
        if (unit.startsWith('ms') || unit.startsWith('milli')) {
          return { retryAfterMs: value, source: 'banner' };
        }
        if (unit.startsWith('h')) {
          return { retryAfterMs: value * 3_600_000, source: 'banner' };
        }
        if (unit.startsWith('m')) {
          return { retryAfterMs: value * 60_000, source: 'banner' };
        }
        return { retryAfterMs: value * 1_000, source: 'banner' };
      }
    }
  }

  return { retryAfterMs: DEFAULT_RATE_LIMIT_COOLDOWN_MS, source: 'default' };
}

export function createRateLimitedError(params: {
  source: 'http_429' | 'dom_banner' | 'inline_error';
  bannerText?: string;
  retryAfterHeader?: string | null;
  httpStatus?: number;
  endpointUrl?: string | null;
}): AntiStudioBridgeError {
  const cooldown = parseCooldownHintMs(params.bannerText, params.retryAfterHeader);
  const cooldownSeconds = Math.max(1, Math.ceil(cooldown.retryAfterMs / 1_000));
  const baseMessage =
    params.source === 'http_429'
      ? `Google AI Studio returned HTTP 429 (rate limit / quota exceeded). Cooldown hint: ~${cooldownSeconds}s.`
      : `Google AI Studio rate limit or quota exceeded: ${params.bannerText ?? 'Rate limit reached'}`;

  return new AntiStudioBridgeError('RATE_LIMITED', baseMessage, {
    details: {
      source: params.source,
      retryAfterMs: cooldown.retryAfterMs,
      cooldownSeconds,
      cooldownSource: cooldown.source,
      ...(params.httpStatus !== undefined ? { httpStatus: params.httpStatus } : {}),
      ...(params.endpointUrl ? { endpointUrl: params.endpointUrl } : {}),
      ...(params.bannerText ? { bannerText: params.bannerText } : {}),
    },
    remediation: `Wait ~${cooldownSeconds}s before retrying, or switch to an alternate model (e.g. auto:best-flash) via anti_studio_config(action="set_settings", selected_model="auto:best-flash").`,
  });
}

export function classifyAiStudioBannerError(text: string): AntiStudioBridgeError | null {
  const cleaned = text
    .replace(/^(?:error|warning|info)\s*\n+/i, '')
    .replace(/\n+\s*close\s*$/i, '')
    .trim();
  if (!cleaned) {
    return null;
  }
  if (isRateLimitText(cleaned)) {
    return createRateLimitedError({ source: 'dom_banner', bannerText: cleaned });
  }
  if (detectFinishReasonText(cleaned) !== null) {
    return null;
  }
  if (/network error/i.test(cleaned)) {
    return new AntiStudioBridgeError('EXTRACTION_FAILED', `AI Studio reported an error: ${cleaned}`, {
      details: { bannerText: cleaned, retryable: true },
      remediation:
        'Transient AI Studio network error during generation. Retry the task, or reduce context_budget / thinking_level for very long turns.',
    });
  }
  if (/error|quota|rate limit|failed|blocked|something went wrong/i.test(cleaned)) {
    return new AntiStudioBridgeError('EXTRACTION_FAILED', `AI Studio reported an error: ${cleaned}`);
  }
  return null;
}

function sanitizeUrlForDiagnostics(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.split('?')[0] ?? rawUrl;
  }
}

export function attachRateLimitResponseObserver(page: Page): RateLimitObserverHandle {
  const state: RateLimitObserverState = {
    error: null,
    httpStatus: null,
    retryAfterMs: null,
    endpointUrl: null,
  };

  const onResponse = (response: PlaywrightResponse): void => {
    if (state.error !== null) {
      return;
    }
    if (response.status() !== 429) {
      return;
    }
    const headers = typeof response.headers === 'function' ? response.headers() : {};
    const retryAfterHeader = headers['retry-after'] ?? headers['Retry-After'] ?? null;
    const endpointUrl = sanitizeUrlForDiagnostics(response.url());
    const err = createRateLimitedError({
      source: 'http_429',
      httpStatus: 429,
      retryAfterHeader,
      endpointUrl,
    });
    state.error = err;
    state.httpStatus = 429;
    state.retryAfterMs = (err.details?.['retryAfterMs'] as number | undefined) ?? DEFAULT_RATE_LIMIT_COOLDOWN_MS;
    state.endpointUrl = endpointUrl;
    logger.warn({ endpointUrl, retryAfterMs: state.retryAfterMs }, 'Observed HTTP 429 from AI Studio');
  };

  if (typeof page.on === 'function') {
    page.on('response', onResponse);
  }

  return {
    state,
    dispose: () => {
      if (typeof page.off === 'function') {
        page.off('response', onResponse);
      }
    },
  };
}

export class ResponseExtractor {
  public async waitForCompletionAndExtract(
    page: Page,
    previousTurnCount: number,
    timeoutMs = 300_000,
    signal?: AbortSignal,
    onPhaseChange?: (phase: 'THINKING' | 'GENERATING') => void,
    externalRateLimitState?: RateLimitObserverState,
  ): Promise<ExtractedResponse> {
    const startTime = Date.now();
    const maxDeadline = startTime + Math.max(timeoutMs * 3, 1_800_000);
    let lastActivityAt = startTime;
    let lastProgressSignature = '';
    let lastSnapshot = '';
    let stableCount = 0;
    let lastPhase: 'THINKING' | 'GENERATING' | null = null;
    const localObserver = externalRateLimitState ? null : attachRateLimitResponseObserver(page);
    const rateLimitState = externalRateLimitState ?? localObserver!.state;

    await ensureClipboardSpyInstalled(page);

    try {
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

        if (rateLimitState.error) {
          throw rateLimitState.error;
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
        const rawTurnTextLen =
          isGenerating && !hasAnswerText
            ? await this.getLatestTurnRawTextLength(page, previousTurnCount)
            : 0;

        const progressSignature = `${extracted?.thinkingText?.length ?? 0}:${extracted?.responseText?.length ?? 0}:${rawTurnTextLen}`;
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

        if (!isGenerating && !hasAnswerText) {
          const earlyFinish = await this.detectTurnFinishReason(page, '');
          if (earlyFinish.finishReason === 'SAFETY' || earlyFinish.finishReason === 'RECITATION') {
            throw new AntiStudioBridgeError(
              'EXTRACTION_FAILED',
              `AI Studio blocked the response (${earlyFinish.finishReason}): ${earlyFinish.bannerText ?? 'Response blocked.'}`,
              {
                details: {
                  finishReason: earlyFinish.finishReason,
                  ...(earlyFinish.bannerText ? { bannerText: earlyFinish.bannerText } : {}),
                },
                remediation: 'Adjust prompt wording or safety settings and retry.',
              },
            );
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
            if (rateLimitState.error) {
              throw rateLimitState.error;
            }
            if (isInlineErrorTurn(extracted.responseText)) {
              if (isRateLimitText(extracted.responseText)) {
                throw createRateLimitedError({
                  source: 'inline_error',
                  bannerText: extracted.responseText,
                });
              }
              const isNetworkInline = /network error|connection\b/i.test(extracted.responseText);
              throw new AntiStudioBridgeError(
                'EXTRACTION_FAILED',
                `AI Studio returned an inline error instead of a model response: ${extracted.responseText}`,
                {
                  ...(isNetworkInline ? { details: { retryable: true } } : {}),
                  remediation: isNetworkInline
                    ? 'Transient AI Studio network error during generation; automatic or manual retry recommended.'
                    : 'Check your Google AI Studio account, project permissions, or selected model in the browser window.',
                },
              );
            }

            const finishInfo = await this.detectTurnFinishReason(page, extracted.responseText);
            if (
              (finishInfo.finishReason === 'SAFETY' || finishInfo.finishReason === 'RECITATION') &&
              isPureBlockMessage(extracted.responseText)
            ) {
              throw new AntiStudioBridgeError(
                'EXTRACTION_FAILED',
                `AI Studio stopped response generation (${finishInfo.finishReason}): ${extracted.responseText}`,
                {
                  details: {
                    finishReason: finishInfo.finishReason,
                    ...(finishInfo.bannerText ? { bannerText: finishInfo.bannerText } : {}),
                  },
                  remediation: 'Adjust prompt wording or safety settings and retry.',
                },
              );
            }

            const clipboardMarkdown = await this.tryExtractTurnViaClipboard(
              page,
              previousTurnCount,
              extracted.responseText,
            );
            const extractionSource: ExtractionSource =
              clipboardMarkdown !== null ? 'clipboard_markdown' : 'dom_fallback';
            const finalResponseText = clipboardMarkdown ?? extracted.responseText;

            logger.info(
              {
                responseLength: finalResponseText.length,
                hasThinking: Boolean(extracted.thinkingText),
                extractionSource,
                ...(finishInfo.finishReason ? { finishReason: finishInfo.finishReason } : {}),
              },
              'AI Studio generation completed and extracted',
            );
            return {
              ...extracted,
              responseText: finalResponseText,
              extractionSource,
              ...(finishInfo.finishReason ? { finishReason: finishInfo.finishReason } : {}),
              ...(finishInfo.bannerText ? { finishReasonBanner: finishInfo.bannerText } : {}),
            };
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
    } finally {
      localObserver?.dispose();
    }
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
      .replace(/\r?\n[ \t]*(thumb_up|thumb_down|content_copy|more_vert|Copy code|Copy as markdown|Copy markdown|Copy response)[ \t]*(?=\r?\n|$)/gi, '')
      .trim();

    return {
      responseText,
      thinkingText,
    };
  }

  /**
   * Attempts lossless markdown extraction by triggering the latest model turn's native
   * "Copy as Markdown" / Copy action while intercepting clipboard writes via the injected spy.
   * Returns null on any miss or timeout so callers fall back cleanly to DOM scraping.
   */
  public async tryExtractTurnViaClipboard(
    page: Page,
    previousTurnCount: number,
    domFallbackText = '',
    timeoutMs = DEFAULT_CLIPBOARD_CAPTURE_TIMEOUT_MS,
  ): Promise<string | null> {
    try {
      const turnLocator = await this.resolveLatestTurnLocator(page, previousTurnCount);
      if (!turnLocator) {
        return null;
      }

      await ensureClipboardSpyInstalled(page);
      const beforeState = await readClipboardSpyState(page);
      if (!beforeState) {
        return null;
      }

      // Hover the model turn so hover-revealed action toolbars become visible
      await turnLocator.hover({ timeout: 300 }).catch(() => undefined);

      const triggered = await this.clickTurnCopyAction(page, turnLocator);
      if (!triggered) {
        return null;
      }

      const deadline = Date.now() + Math.max(150, timeoutMs);
      while (Date.now() < deadline) {
        const current = await readClipboardSpyState(page);
        if (
          current &&
          current.seq > beforeState.seq &&
          typeof current.lastText === 'string' &&
          current.lastText.trim().length > 0
        ) {
          const captured = current.lastText.trim();
          if (!isCapturedMarkdownSane(captured, domFallbackText)) {
            logger.debug(
              { capturedLength: captured.length, domLength: domFallbackText.length },
              'Rejected suspiciously short clipboard capture; falling back to DOM extraction',
            );
            return null;
          }
          return captured;
        }
        await page.waitForTimeout(50);
      }

      return null;
    } catch (err) {
      logger.debug({ err }, 'Clipboard markdown extraction unavailable; falling back to DOM');
      return null;
    }
  }

  private async clickTurnCopyAction(page: Page, turnLocator: Locator): Promise<boolean> {
    // 1. Prefer an explicit turn-level "Copy as markdown" / "Copy response" button
    const directMarkdownSelectors = [
      'button[aria-label*="Copy as markdown" i]',
      'button[aria-label*="Copy markdown" i]',
      'button[aria-label*="Copy response" i]',
      'button[mattooltip*="Copy as markdown" i]',
      'button[mattooltip*="Copy markdown" i]',
      'button[data-test-id="copy-as-markdown"]',
      'button[data-testid="copy-markdown"]',
    ];
    if (await clickFirstTurnLevelButton(turnLocator, directMarkdownSelectors)) {
      return true;
    }

    // 2. Check turn overflow menu ("Open options" / more_vert -> "Copy as markdown")
    const overflowSelectors = [
      'button[aria-label*="Open options" i]',
      'button[aria-label*="More options" i]',
      'button[aria-label*="Turn options" i]',
      'button[aria-label*="More actions" i]',
      'button:has-text("more_vert")',
    ];
    const openedMenu = await clickFirstTurnLevelButton(turnLocator, overflowSelectors);
    if (openedMenu) {
      const menuItemSelectors = [
        '[role="menuitem"]:has-text("Copy as markdown")',
        '[role="menuitem"]:has-text("Copy markdown")',
        'button[role="menuitem"]:has-text("Copy as markdown")',
        'button[role="menuitem"]:has-text("Copy markdown")',
        '[role="menuitem"]:has-text("Copy text")',
        'button[role="menuitem"]:has-text("Copy")',
      ];
      const menuItem = await findFirstVisibleLocator(page, menuItemSelectors, 400);
      if (menuItem) {
        await menuItem.click({ timeout: 500 }).catch(() => undefined);
        return true;
      }
      await page.keyboard.press('Escape').catch(() => undefined);
    }

    // 3. Fallback to a generic turn-level Copy button (strictly excluding code-block Copy buttons)
    const genericTurnCopySelectors = [
      'button[aria-label="Copy" i]',
      'button[mattooltip="Copy" i]',
    ];
    return clickFirstTurnLevelButton(turnLocator, genericTurnCopySelectors);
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

  private async getLatestTurnRawTextLength(
    page: Page,
    previousTurnCount: number,
  ): Promise<number> {
    const turnLocator = await this.resolveLatestTurnLocator(page, previousTurnCount);
    if (!turnLocator) {
      return 0;
    }
    return turnLocator
      .evaluate((el) => (el.textContent ?? '').length)
      .catch(() => 0);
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
    const locator = page.locator(
      '[role="alert"], .error-banner, ms-error-banner, .mat-mdc-snack-bar-container, .mdc-snackbar__label',
    );
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 6); i++) {
      const node = locator.nth(i);
      const visible = await node.isVisible().catch(() => false);
      if (!visible) {
        continue;
      }
      const text = (await node.innerText().catch(() => '')).trim();
      const classified = classifyAiStudioBannerError(text);
      if (classified) {
        throw classified;
      }
    }
  }

  private async detectTurnFinishReason(
    page: Page,
    responseText: string,
  ): Promise<{ finishReason?: GenerationFinishReason; bannerText?: string }> {
    const locator = page.locator(
      'ms-finish-reason, .finish-reason, .warning-banner, [role="status"], [role="alert"], .mat-mdc-snack-bar-container',
    );
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 8); i++) {
      const node = locator.nth(i);
      const visible = await node.isVisible().catch(() => false);
      if (!visible) {
        continue;
      }
      const text = (await node.innerText().catch(() => '')).trim();
      const reason = detectFinishReasonText(text);
      if (reason) {
        return { finishReason: reason, bannerText: text };
      }
    }

    const tail = responseText.slice(-400);
    const inlineReason = detectFinishReasonText(tail);
    if (inlineReason) {
      return { finishReason: inlineReason, bannerText: tail.trim() };
    }
    return {};
  }

  /**
   * Scrapes the live conversation token counter (e.g. "110,308 tokens") from the AI Studio header.
   * Returns null if unavailable or unparseable; never throws.
   */
  public async extractTokenCount(page: Page): Promise<number | null> {
    try {
      for (const selector of AI_STUDIO_SELECTORS.tokenCountCandidates) {
        const candidate = page.locator(selector).first();
        const visible = await candidate.isVisible({ timeout: 250 }).catch(() => false);
        if (!visible) {
          continue;
        }
        const ariaLabel = ((await candidate.getAttribute('aria-label').catch(() => null)) ?? '').trim();
        if (ariaLabel && TOKEN_FALSE_POSITIVE_RE.test(ariaLabel)) {
          continue;
        }
        const text = (await candidate.innerText().catch(() => '')).trim();
        const parsed = parseTokenBadgeText(text) ?? (ariaLabel ? parseTokenBadgeText(ariaLabel) : null);
        if (parsed !== null) {
          return parsed;
        }
      }

      const fallbackText = await page
        .evaluate(() => {
          const isInsideCodeOrInput = (el: Element): boolean =>
            Boolean(el.closest('pre, code, input, textarea, select'));

          const topAndPanelCandidates = Array.from(
            document.querySelectorAll(
              'header *, ms-toolbar *, [role="banner"] *, aside *, ms-right-side-panel *, ms-run-settings *, [role="complementary"] *, span, div',
            ),
          );

          for (const el of topAndPanelCandidates) {
            if (isInsideCodeOrInput(el)) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
            if (!text || text.length > 80) continue;

            const inTopOrPanel =
              rect.top < 160 ||
              Boolean(
                el.closest(
                  'header, ms-toolbar, [role="banner"], aside, ms-right-side-panel, ms-run-settings, [role="complementary"]',
                ),
              );
            if (!inTopOrPanel) continue;

            if (el.children.length === 0) {
              if (
                /^\d[\d,]*(?:\.\d+)?[kKmM]?\s+tokens?$/i.test(text) ||
                /^\d[\d,]*(?:\.\d+)?[kKmM]?\s*\/\s*\d[\d,]*(?:\.\d+)?[kKmM]?(?:\s+tokens?)?$/i.test(text)
              ) {
                return text;
              }
              if (/^token\s*count$/i.test(text) && el.parentElement) {
                const parentText = (el.parentElement.textContent || '').replace(/\s+/g, ' ').trim();
                if (parentText.length <= 80) {
                  return parentText;
                }
              }
            } else if (/^token\s*count\b/i.test(text)) {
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

  /**
   * Scrapes the displayed token count after a turn finishes, briefly polling if the counter
   * was visible before submission and has not incremented yet.
   */
  public async waitForUpdatedTokenCount(
    page: Page,
    previousTokens: number | null,
    maxWaitMs = 800,
    pollIntervalMs = 200,
  ): Promise<number | null> {
    let latest = await this.extractTokenCount(page);
    if (latest !== null && (previousTokens === null || latest > previousTokens)) {
      return latest;
    }
    if (previousTokens === null && latest === null) {
      return null;
    }

    const deadline = Date.now() + Math.max(0, maxWaitMs);
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, Math.max(25, pollIntervalMs)));
      const next = await this.extractTokenCount(page);
      if (next !== null) {
        latest = next;
        if (previousTokens === null || next > previousTokens) {
          return next;
        }
      }
    }
    return latest;
  }
}

export interface ParsedTokenCounter {
  actualTokens: number;
  maxTokens: number | null;
  rawText: string;
}

const TOKEN_FALSE_POSITIVE_RE = /\b(?:max(?:imum)?\s+output|thinking\s+budget|output\s+token\s+limit)\b/i;

function parseCompactTokenNumber(raw: string): number | null {
  const cleaned = raw.trim().replace(/,/g, '');
  const match = cleaned.match(/^(\d+(?:\.\d+)?)([kKmM])?$/);
  if (!match?.[1]) {
    return null;
  }
  const base = Number(match[1]);
  if (!Number.isFinite(base) || base < 0) {
    return null;
  }
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === 'm' ? 1_000_000 : suffix === 'k' ? 1_000 : 1;
  return Math.round(base * multiplier);
}

export function parseTokenCounterText(text: string): ParsedTokenCounter | null {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized || TOKEN_FALSE_POSITIVE_RE.test(normalized)) {
    return null;
  }

  // Pattern 1: "12,345 / 1,048,576", "12,345 / 1,048,576 tokens", "12.5k / 1M"
  const ratioMatch = normalized.match(
    /(\d[\d,]*(?:\.\d+)?[kKmM]?)\s*\/\s*(\d[\d,]*(?:\.\d+)?[kKmM]?)(\s+tokens?\b)?/i,
  );
  if (ratioMatch?.[1] && ratioMatch[2]) {
    const actualTokens = parseCompactTokenNumber(ratioMatch[1]);
    const maxTokens = parseCompactTokenNumber(ratioMatch[2]);
    const hasExplicitTokenUnit = Boolean(ratioMatch[3]) || /\btoken\s*count\b/i.test(normalized);
    if (
      actualTokens !== null &&
      maxTokens !== null &&
      maxTokens > 0 &&
      (maxTokens >= 1_000 || hasExplicitTokenUnit)
    ) {
      return { actualTokens, maxTokens, rawText: normalized };
    }
  }

  // Pattern 2: "12,345 tokens", "12.4k tokens"
  const trailingMatch = normalized.match(/(\d[\d,]*(?:\.\d+)?[kKmM]?)\s+tokens?\b/i);
  if (trailingMatch?.[1]) {
    const actualTokens = parseCompactTokenNumber(trailingMatch[1]);
    if (actualTokens !== null) {
      return { actualTokens, maxTokens: null, rawText: normalized };
    }
  }

  // Pattern 3: "Token count: 12,345", "Token count 12,345", "Tokens: 12.5k"
  const leadingMatch = normalized.match(/\btokens?(?:\s+count)?\s*[:=]?\s*(\d[\d,]*(?:\.\d+)?[kKmM]?)\b/i);
  if (leadingMatch?.[1]) {
    const actualTokens = parseCompactTokenNumber(leadingMatch[1]);
    if (actualTokens !== null) {
      return { actualTokens, maxTokens: null, rawText: normalized };
    }
  }

  return null;
}

export function parseTokenBadgeText(text: string): number | null {
  return parseTokenCounterText(text)?.actualTokens ?? null;
}

function isInlineErrorTurn(responseText: string): boolean {
  const normalized = responseText.trim();
  return /^error\s*\n\s*(?:Permission denied|You do not have permission|Quota exceeded|Rate limit|Too many requests|Resource has been exhausted|Network error|Something went wrong|Failed to)/i.test(
    normalized,
  );
}

function isPureBlockMessage(responseText: string): boolean {
  const trimmed = responseText.trim();
  return (
    trimmed.length < 320 &&
    (SAFETY_STOP_RE.test(trimmed) || RECITATION_STOP_RE.test(trimmed))
  );
}

async function readClipboardSpyState(
  page: Page,
): Promise<{ seq: number; lastText: string | null } | null> {
  return page
    .evaluate((key) => {
      const spy = (window as unknown as Record<string, unknown>)[key] as
        | { seq?: number; lastText?: string | null }
        | undefined;
      if (!spy || typeof spy.seq !== 'number') {
        return null;
      }
      return {
        seq: spy.seq,
        lastText: typeof spy.lastText === 'string' ? spy.lastText : null,
      };
    }, CLIPBOARD_SPY_GLOBAL_KEY)
    .catch(() => null);
}

async function clickFirstTurnLevelButton(
  turnLocator: Locator,
  selectors: string[],
): Promise<boolean> {
  for (const selector of selectors) {
    const locator = turnLocator.locator(selector);
    const count = await locator.count().catch(() => 0);
    for (let i = 0; i < Math.min(count, 10); i++) {
      const btn = locator.nth(i);
      const visible = await btn.isVisible().catch(() => false);
      if (!visible) {
        continue;
      }
      const isCodeBlockBtn = await btn
        .evaluate((el) => {
          if (el.closest('pre, code, ms-code-block, .code-block, .code-block-container')) {
            return true;
          }
          const label = `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('mattooltip') ?? ''} ${el.textContent ?? ''}`;
          return /copy\s+code/i.test(label);
        })
        .catch(() => true);
      if (isCodeBlockBtn) {
        continue;
      }
      const clicked = await btn
        .click({ timeout: 500 })
        .then(() => true)
        .catch(() => false);
      if (clicked) {
        return true;
      }
    }
  }
  return false;
}

function isCapturedMarkdownSane(capturedText: string, domFallbackText: string): boolean {
  const domTrimmed = domFallbackText.trim();
  if (domTrimmed.length >= 120 && capturedText.length < Math.floor(domTrimmed.length * 0.25)) {
    return false;
  }
  return capturedText.length > 0;
}
