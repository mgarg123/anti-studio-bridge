import type { Page } from 'playwright';
import { AiStudioBridgeError, createLogger } from '@aistudio-bridge/shared';
import {
  AI_STUDIO_SELECTORS,
  buildSelectorDriftError,
  findFirstVisibleLocator,
} from '../ai-studio/selectors.js';

const logger = createLogger('browser:submission');

export interface SubmissionContext {
  previousTurnCount: number;
}

export class PromptSubmitter {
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
  ): Promise<SubmissionContext> {
    if (signal?.aborted) {
      throw new AiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before prompt submission.');
    }

    const previousTurnCount = await this.countModelTurns(page);

    const input = await findFirstVisibleLocator(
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
    const tagName = await input.evaluate((el) => el.tagName.toLowerCase());
    if (tagName === 'textarea' || tagName === 'input') {
      await input.fill(promptText);
      const actualValue = await input.inputValue().catch(() => '');
      if (actualValue.length !== promptText.length) {
        throw new AiStudioBridgeError(
          'SUBMISSION_FAILED',
          `Prompt input truncated by browser (expected ${promptText.length} chars, got ${actualValue.length} chars).`,
          {
            remediation: 'Reduce context_budget so the prompt fits within AI Studio input limits.',
          },
        );
      }
    } else {
      await input.fill(promptText).catch(async () => {
        await page.keyboard.insertText(promptText);
      });
    }

    await page.waitForTimeout(250);

    if (signal?.aborted) {
      throw new AiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled prior to clicking Run.');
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

    const disabled = await runButton.isDisabled().catch(() => false);
    if (disabled) {
      throw new AiStudioBridgeError(
        'SUBMISSION_FAILED',
        'Run button is disabled after entering the prompt.',
        {
          remediation: 'Verify the prompt input is non-empty and a valid model is selected.',
        },
      );
    }

    logger.info({ promptLength: promptText.length, previousTurnCount }, 'Clicking Run in AI Studio');
    await runButton.click();

    await this.verifyGenerationStarted(page, previousTurnCount, signal);
    return { previousTurnCount };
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
        throw new AiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled during submission.');
      }

      const errorLocator = page
        .locator('[role="alert"], .error-banner, ms-error-banner')
        .first();
      if (await errorLocator.isVisible().catch(() => false)) {
        const errText = (await errorLocator.innerText().catch(() => '')).trim();
        if (errText && /error|quota|rate limit|failed|blocked|something went wrong/i.test(errText)) {
          throw new AiStudioBridgeError('SUBMISSION_FAILED', `AI Studio reported an error: ${errText}`);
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

    throw new AiStudioBridgeError(
      'SUBMISSION_FAILED',
      'Prompt was submitted, but AI Studio did not appear to start generating within 10 seconds.',
      {
        remediation: 'Check the open AI Studio tab for validation warnings, quota messages, or login prompts.',
      },
    );
  }
}
