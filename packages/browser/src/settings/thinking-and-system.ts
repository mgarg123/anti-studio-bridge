import type { Page } from 'playwright';
import { AntiStudioBridgeError, type ThinkingLevel, createLogger } from '@anti-studio-bridge/shared';
import { AI_STUDIO_SELECTORS, findFirstVisibleLocator } from '../ai-studio/selectors.js';
import { ensureRunSettingsOpen, escapeRegex, readTextList } from './settings-helpers.js';

const logger = createLogger('browser:settings:thinking');

export class ThinkingAndSystemManager {
  public async discoverThinkingLevels(page: Page): Promise<string[]> {
    await ensureRunSettingsOpen(page);
    const control = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.thinkingControlCandidates,
      800,
    );
    if (!control) {
      return [];
    }

    const role = await control.getAttribute('role').catch(() => null);
    if (role === 'radiogroup') {
      return readTextList(control.locator('[role="radio"], button'));
    }

    await control.click().catch(() => undefined);
    await page.waitForTimeout(300);

    const options = page.locator(
      '.cdk-overlay-container [role="option"], [role="listbox"] [role="option"], mat-option',
    );
    const levels = await readTextList(options);

    await page.keyboard.press('Escape').catch(() => undefined);
    await page.waitForTimeout(200);
    return levels;
  }

  public async getCurrentThinkingLevel(page: Page): Promise<string | null> {
    await ensureRunSettingsOpen(page);
    const control = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.thinkingControlCandidates,
      600,
    );
    if (!control) {
      return null;
    }

    const role = await control.getAttribute('role').catch(() => null);
    if (role === 'radiogroup') {
      const checked = control.locator('[aria-checked="true"]').first();
      const text = (await checked.innerText().catch(() => '')).trim();
      return text || null;
    }

    const text = (await control.innerText().catch(() => '')).trim();
    return text || null;
  }

  public async applyThinkingLevel(
    page: Page,
    requestedLevel: ThinkingLevel,
  ): Promise<{ applied: ThinkingLevel; available: string[] }> {
    await ensureRunSettingsOpen(page);
    const control = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.thinkingControlCandidates,
      1000,
    );

    if (!control) {
      throw new AntiStudioBridgeError(
        'SETTING_UNAVAILABLE',
        `Thinking level control is not visible for the selected model in AI Studio (requested "${requestedLevel}").`,
        {
          details: { requestedLevel },
          remediation:
            'Either the selected model does not expose thinking-level controls, or set thinkingLevel to null.',
        },
      );
    }

    const role = await control.getAttribute('role').catch(() => null);
    if (role === 'radiogroup') {
      const buttons = control.locator('[role="radio"], button');
      const available = await readTextList(buttons);
      const target = buttons
        .filter({ hasText: new RegExp(`^${escapeRegex(requestedLevel)}$`, 'i') })
        .first();
      if (!(await target.isVisible().catch(() => false))) {
        throw new AntiStudioBridgeError(
          'SETTING_UNAVAILABLE',
          `Thinking level "${requestedLevel}" is not available for the selected model. Available: ${available.join(', ') || 'none'}`,
          { details: { requestedLevel, available } },
        );
      }
      await target.click();
      return { applied: requestedLevel, available };
    }

    await control.click();
    await page.waitForTimeout(300);
    const options = page.locator(
      '.cdk-overlay-container [role="option"], [role="listbox"] [role="option"], mat-option',
    );
    const available = await readTextList(options);
    const match = options
      .filter({ hasText: new RegExp(`^${escapeRegex(requestedLevel)}$`, 'i') })
      .first();

    if (!(await match.isVisible().catch(() => false))) {
      await page.keyboard.press('Escape').catch(() => undefined);
      throw new AntiStudioBridgeError(
        'SETTING_UNAVAILABLE',
        `Thinking level "${requestedLevel}" is not supported by the current model. Available options: ${available.join(', ') || 'none'}`,
        { details: { requestedLevel, available } },
      );
    }

    await match.click();
    await page.waitForTimeout(300);

    const verified = await this.getCurrentThinkingLevel(page);
    if (verified && !new RegExp(`^${escapeRegex(requestedLevel)}$`, 'i').test(verified)) {
      throw new AntiStudioBridgeError(
        'SETTING_UNAVAILABLE',
        `Requested thinking level "${requestedLevel}", but UI reports "${verified}".`,
      );
    }

    logger.info({ requestedLevel }, 'Applied thinking level');
    return { applied: requestedLevel, available };
  }

  public async applySystemInstructions(page: Page, instructions: string): Promise<boolean> {
    let input = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.systemInstructionsInputCandidates,
      800,
    );

    let openedOverlay = false;
    if (!input) {
      const trigger = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.systemInstructionsButtonCandidates,
        800,
      );
      if (trigger) {
        await trigger.click();
        await page.waitForTimeout(400);
        openedOverlay = true;
        input = await findFirstVisibleLocator(
          page,
          AI_STUDIO_SELECTORS.systemInstructionsInputCandidates,
          1000,
        );
      }
    }

    if (!input) {
      logger.warn('System instructions input not found in current AI Studio layout');
      return false;
    }

    await input.click();
    await input.fill(instructions);
    await page.waitForTimeout(250);

    if (openedOverlay) {
      const closePanel = page
        .locator(
          '.cdk-overlay-container button[aria-label="Close panel"], button[aria-label="Close panel"]',
        )
        .first();
      if (await closePanel.isVisible().catch(() => false)) {
        await closePanel.click();
        await page.waitForTimeout(300);
      } else {
        await page.keyboard.press('Escape').catch(() => undefined);
        await page.waitForTimeout(200);
      }
    }

    logger.info({ length: instructions.length }, 'Applied system instructions');
    return true;
  }
}
