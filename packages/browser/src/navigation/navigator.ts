import type { Page } from 'playwright';
import {
  AI_STUDIO_PLAYGROUND_URL,
  type BrowserAuthState,
  type BrowserPageState,
  AntiStudioBridgeError,
  createLogger,
} from '@anti-studio-bridge/shared';
import {
  AI_STUDIO_SELECTORS,
  collectDomDiagnostics,
  findFirstVisibleLocator,
} from '../ai-studio/selectors.js';

const logger = createLogger('browser:navigation');

export interface NavigationStatus {
  url: string;
  authState: BrowserAuthState;
  pageState: BrowserPageState;
  diagnosticMessage?: string;
}

export function isResumableAiStudioChatUrl(url: string | null | undefined): url is string {
  if (!url) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return (
      parsed.origin === 'https://aistudio.google.com' &&
      parsed.pathname.startsWith('/prompts/') &&
      !parsed.pathname.startsWith('/prompts/new_chat')
    );
  } catch {
    return false;
  }
}

export function isNewChatAiStudioUrl(url: string | null | undefined): boolean {
  if (!url) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return (
      parsed.origin === 'https://aistudio.google.com' &&
      parsed.pathname.startsWith('/prompts/new_chat')
    );
  } catch {
    return false;
  }
}

export class AiStudioNavigator {
  constructor(private readonly playgroundUrl: string = AI_STUDIO_PLAYGROUND_URL) {}

  public async ensurePlayground(
    page: Page,
    forceNewChat = false,
    targetChatUrl?: string | null,
  ): Promise<NavigationStatus> {
    const currentUrl = page.url();
    const onAiStudio = currentUrl.startsWith('https://aistudio.google.com');

    if (forceNewChat) {
      const cleanNewChat = await this.isCleanNewChatPage(page);
      if (cleanNewChat) {
        logger.debug({ url: currentUrl }, 'Reusing clean pre-warmed AI Studio new_chat tab');
      } else {
        logger.info({ url: this.playgroundUrl }, 'Navigating to new Google AI Studio chat');
        await page.goto(this.playgroundUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1500);
      }
    } else if (isResumableAiStudioChatUrl(targetChatUrl)) {
      const targetPath = new URL(targetChatUrl).pathname;
      const alreadyOnTarget = onAiStudio && currentUrl.includes(targetPath);
      if (!alreadyOnTarget) {
        logger.info({ url: targetChatUrl }, 'Resuming existing Google AI Studio chat thread');
        await page.goto(targetChatUrl, { waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1500);
      }
    } else if (!onAiStudio) {
      logger.info({ url: this.playgroundUrl }, 'Navigating to Google AI Studio');
      await page.goto(this.playgroundUrl, { waitUntil: 'domcontentloaded' });
      // Wait briefly for SPA hydration or auth redirect
      await page.waitForTimeout(1500);
    }

    const status = await this.inspectState(page);
    if (status.authState === 'login_required') {
      throw new AntiStudioBridgeError(
        'AUTH_REQUIRED',
        'Google AI Studio requires manual sign-in.',
        {
          details: { url: status.url },
          remediation:
            'Sign in manually in the open Anti-Studio Bridge Chrome window, then retry your command.',
        },
      );
    }

    if (status.authState === 'challenge_required') {
      throw new AntiStudioBridgeError(
        'CHALLENGE_REQUIRED',
        'Google security verification / CAPTCHA detected. Manual user completion is required.',
        {
          details: { url: status.url },
          remediation:
            'Complete the verification manually in the open Chrome window. Anti-Studio Bridge will never bypass security checks.',
        },
      );
    }

    if (status.pageState !== 'playground_ready') {
      // Give SPA a bit more time to render the prompt editor
      await this.waitForPlaygroundReady(page, 12_000);
      return this.inspectState(page);
    }

    return status;
  }

  /**
   * Returns true when the page is already on `/prompts/new_chat` with an interactive
   * prompt editor and zero existing model turns, allowing `forceNewChat` to skip a cold reload.
   */
  public async isCleanNewChatPage(page: Page): Promise<boolean> {
    if (!isNewChatAiStudioUrl(page.url())) {
      return false;
    }
    const promptInput = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.promptInputCandidates,
      400,
    );
    if (!promptInput) {
      return false;
    }
    for (const selector of AI_STUDIO_SELECTORS.modelTurnCandidates) {
      const count = await page.locator(selector).count().catch(() => 0);
      if (count > 0) {
        return false;
      }
    }
    return true;
  }

  public async inspectState(page: Page): Promise<NavigationStatus> {
    const url = page.url();

    if (url.includes('accounts.google.com')) {
      return {
        url,
        authState: 'login_required',
        pageState: 'login_required',
        diagnosticMessage: 'Redirected to Google Sign-In',
      };
    }

    const promptInput = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.promptInputCandidates,
      600,
    );
    if (promptInput) {
      const stopBtn = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.stopButtonCandidates,
        300,
      );
      return {
        url,
        authState: 'authenticated',
        pageState: stopBtn ? 'generating' : 'playground_ready',
      };
    }

    const challenge = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.challengeIndicatorCandidates,
      500,
    );
    if (challenge) {
      return {
        url,
        authState: 'challenge_required',
        pageState: 'challenge_required',
        diagnosticMessage: 'CAPTCHA or security challenge detected on page',
      };
    }

    const loginBtn = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.loginIndicatorCandidates,
      500,
    );
    if (loginBtn) {
      return {
        url,
        authState: 'login_required',
        pageState: 'login_required',
        diagnosticMessage: 'Sign in button visible on AI Studio landing page',
      };
    }

    if (!url || url === 'about:blank') {
      return {
        url: url || 'about:blank',
        authState: 'unknown',
        pageState: 'not_launched',
      };
    }

    const diagnostics = await collectDomDiagnostics(page);
    return {
      url,
      authState: 'unknown',
      pageState: 'error',
      diagnosticMessage: `AI Studio playground prompt input not detected (title="${diagnostics.title}")`,
    };
  }

  private async waitForPlaygroundReady(page: Page, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = await this.inspectState(page);
      if (state.authState === 'authenticated' || state.authState === 'login_required' || state.authState === 'challenge_required') {
        return;
      }
      await page.waitForTimeout(500);
    }
  }
}
