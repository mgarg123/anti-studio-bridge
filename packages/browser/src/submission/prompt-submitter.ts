import fs from 'node:fs';
import type { Page } from 'playwright';
import { AntiStudioBridgeError, createLogger } from '@anti-studio-bridge/shared';
import {
  AI_STUDIO_SELECTORS,
  buildSelectorDriftError,
  findFirstVisibleLocator,
} from '../ai-studio/selectors.js';

const logger = createLogger('browser:submission');

export interface SubmissionContext {
  previousTurnCount: number;
}

export interface PromptSubmitterOptions {
  autoAcknowledgeMediaNotice?: boolean;
}

export class PromptSubmitter {
  private readonly autoAcknowledgeMediaNotice: boolean;

  constructor(options: PromptSubmitterOptions = {}) {
    this.autoAcknowledgeMediaNotice = options.autoAcknowledgeMediaNotice ?? true;
  }
  public async countModelTurns(page: Page): Promise<number> {
    for (const selector of AI_STUDIO_SELECTORS.modelTurnCandidates) {
      const count = await page.locator(selector).count().catch(() => 0);
      if (count > 0) {
        return count;
      }
    }
    return 0;
  }

  public async submitPrompt(
    page: Page,
    promptText: string,
    signal?: AbortSignal,
    attachments: string[] = [],
  ): Promise<SubmissionContext> {
    if (signal?.aborted) {
      throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before prompt submission.');
    }

    if (promptText.trim().length === 0 && attachments.length === 0) {
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        'Cannot submit an empty prompt without attachments.',
      );
    }

    // Clear any orphaned generation still running on the active tab before submitting
    const lingeringStop = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.stopButtonCandidates,
      250,
    );
    if (lingeringStop) {
      logger.warn('Active generation detected before new submission; clicking Stop to clear tab state');
      await lingeringStop.click().catch(() => undefined);
      await page.waitForTimeout(400);
    }

    const previousTurnCount = await this.countModelTurns(page);

    if (attachments.length > 0) {
      await this.attachFiles(page, attachments, signal);
    }

    let tagName = '';
    let input: Awaited<ReturnType<typeof findFirstVisibleLocator>> = null;

    if (promptText.length > 0) {
      input = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.promptInputCandidates,
        2000,
      );
      if (!input) {
        throw await buildSelectorDriftError(
          page,
          'prompt input box',
          AI_STUDIO_SELECTORS.promptInputCandidates,
        );
      }

      await input.click();
      tagName = await input.evaluate((el) => el.tagName.toLowerCase());
      if (tagName === 'textarea' || tagName === 'input') {
        if (promptText.length > 8_000) {
          logger.debug({ promptLength: promptText.length }, 'Injecting large prompt directly into input element');
          await injectTextValue(input, promptText);
        } else {
          await input.fill(promptText, { timeout: 30_000 });
        }
        const actualValue = await input.inputValue().catch(() => '');
        if (actualValue.length !== promptText.length) {
          throw new AntiStudioBridgeError(
            'SUBMISSION_FAILED',
            `Prompt input truncated by browser (expected ${promptText.length} chars, got ${actualValue.length} chars).`,
            {
              remediation: 'Reduce context_budget so the prompt fits within AI Studio input limits.',
            },
          );
        }
      } else {
        await input.fill(promptText, { timeout: 30_000 }).catch(async () => {
          await page.keyboard.insertText(promptText);
        });
      }

      await page.waitForTimeout(250);
    }

    if (attachments.length > 0) {
      await this.handleMediaAcknowledgementDialog(page, signal);
      await this.waitForAttachmentsReady(page, signal);
    }

    if (signal?.aborted) {
      throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled prior to clicking Run.');
    }

    const runButton = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.runButtonCandidates,
      1500,
    );
    if (!runButton) {
      throw await buildSelectorDriftError(
        page,
        'Run button',
        AI_STUDIO_SELECTORS.runButtonCandidates,
      );
    }

    let disabled = await runButton.isDisabled().catch(() => false);
    if (disabled && input && (tagName === 'textarea' || tagName === 'input') && promptText.length > 8_000) {
      // Nudge Angular/framework reactive form change detection via a synthetic keyboard edit at the end
      await input.press('End').catch(() => undefined);
      await page.keyboard.type(' ').catch(() => undefined);
      await page.keyboard.press('Backspace').catch(() => undefined);
      await page.waitForTimeout(200);
      disabled = await runButton.isDisabled().catch(() => false);
    }
    if (disabled && attachments.length > 0) {
      const deadline = Date.now() + 15_000;
      while (disabled && Date.now() < deadline) {
        if (signal?.aborted) {
          throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled while waiting for attachments.');
        }
        await page.waitForTimeout(250);
        disabled = await runButton.isDisabled().catch(() => false);
      }
    }
    if (disabled) {
      throw new AntiStudioBridgeError(
        'SUBMISSION_FAILED',
        'Run button is disabled after entering the prompt.',
        {
          remediation: 'Verify the prompt input or attachments are valid and a model is selected.',
        },
      );
    }

    logger.info(
      { promptLength: promptText.length, attachmentCount: attachments.length, previousTurnCount },
      'Clicking Run in AI Studio',
    );
    await runButton.click();

    await this.verifyGenerationStarted(page, previousTurnCount, signal);
    return { previousTurnCount };
  }

  private async attachFiles(
    page: Page,
    attachments: string[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before attaching files.');
    }

    for (const filePath of attachments) {
      if (!fs.existsSync(filePath)) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          `Attachment file does not exist on disk: ${filePath}`,
        );
      }
    }

    // Prefer a mounted <input type="file"> when available (avoids opening menus or stealing focus)
    for (const selector of AI_STUDIO_SELECTORS.attachmentInputCandidates) {
      const locator = page.locator(selector).first();
      const count = await locator.count().catch(() => 0);
      if (count > 0) {
        logger.debug({ selector, attachmentCount: attachments.length }, 'Attaching files via file input');
        await locator.setInputFiles(attachments);
        return;
      }
    }

    const attachBtn = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.attachmentButtonCandidates,
      1500,
    );
    if (!attachBtn) {
      throw await buildSelectorDriftError(
        page,
        'attachment upload button',
        AI_STUDIO_SELECTORS.attachmentButtonCandidates,
      );
    }

    const directChooserPromise = page.waitForEvent('filechooser', { timeout: 2000 }).catch(() => null);
    await attachBtn.click();
    const directChooser = await directChooserPromise;
    if (directChooser) {
      await directChooser.setFiles(attachments);
      return;
    }

    const menuUploadItem = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.attachmentMenuUploadCandidates,
      1500,
    );
    if (!menuUploadItem) {
      throw await buildSelectorDriftError(
        page,
        'attachment upload menu item',
        AI_STUDIO_SELECTORS.attachmentMenuUploadCandidates,
      );
    }

    const [menuChooser] = await Promise.all([
      page.waitForEvent('filechooser', { timeout: 5000 }),
      menuUploadItem.click(),
    ]);
    await menuChooser.setFiles(attachments);
  }

  private async handleMediaAcknowledgementDialog(
    page: Page,
    signal?: AbortSignal,
  ): Promise<void> {
    if (signal?.aborted) {
      throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled during media acknowledgement.');
    }

    const acknowledgeBtn = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.mediaAcknowledgeButtonCandidates,
      1200,
    );
    if (!acknowledgeBtn) {
      return;
    }

    if (!this.autoAcknowledgeMediaNotice) {
      throw new AntiStudioBridgeError(
        'SUBMISSION_FAILED',
        'AI Studio requires acknowledging the first-time media upload notice.',
        {
          remediation:
            'Click "Acknowledge" in the AI Studio browser window and retry, or enable autoAcknowledgeMediaNotice in config/defaults.json.',
        },
      );
    }

    logger.info('Auto-acknowledging AI Studio first-time media upload notice');
    await acknowledgeBtn.click();
    await acknowledgeBtn.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => undefined);
  }

  private async waitForAttachmentsReady(page: Page, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled during attachment upload.');
      }
      const uploading = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.attachmentUploadingCandidates,
        150,
      );
      if (!uploading) {
        return;
      }
      await page.waitForTimeout(250);
    }
  }

  private async verifyGenerationStarted(
    page: Page,
    previousTurnCount: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        const stopBtn = await findFirstVisibleLocator(
          page,
          AI_STUDIO_SELECTORS.stopButtonCandidates,
          250,
        );
        if (stopBtn) {
          await stopBtn.click().catch(() => undefined);
        }
        throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled during submission.');
      }

      const errorLocator = page
        .locator('[role="alert"], .error-banner, ms-error-banner, .mat-mdc-snack-bar-container')
        .first();
      if (await errorLocator.isVisible().catch(() => false)) {
        const errText = (await errorLocator.innerText().catch(() => '')).trim();
        if (errText && /error|quota|rate limit|failed|blocked|something went wrong/i.test(errText)) {
          const isNetwork = /network error/i.test(errText);
          throw new AntiStudioBridgeError('SUBMISSION_FAILED', `AI Studio reported an error: ${errText}`, {
            ...(isNetwork ? { details: { retryable: true } } : {}),
          });
        }
      }

      const stopButton = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.stopButtonCandidates,
        250,
      );
      if (stopButton) {
        logger.debug('Generation started (Stop button visible)');
        return;
      }

      const currentTurnCount = await this.countModelTurns(page);
      if (currentTurnCount > previousTurnCount) {
        logger.debug({ currentTurnCount }, 'Generation started (new turn rendered)');
        return;
      }

      await page.waitForTimeout(250);
    }

    throw new AntiStudioBridgeError(
      'SUBMISSION_FAILED',
      'Prompt was submitted, but AI Studio did not appear to start generating within 10 seconds.',
      {
        remediation: 'Check the open AI Studio tab for validation warnings, quota messages, or login prompts.',
      },
    );
  }
}

async function injectTextValue(
  input: ReturnType<Page['locator']>,
  value: string,
): Promise<void> {
  await input.evaluate((el, text) => {
    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(proto, 'value');
    if (descriptor?.set) {
      descriptor.set.call(el, text);
    } else {
      (el as HTMLTextAreaElement | HTMLInputElement).value = text;
    }
    el.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertFromPaste',
        data: null,
      }),
    );
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}
