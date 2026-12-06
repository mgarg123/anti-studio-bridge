import type { Page } from 'playwright';
import {
  type AdvancedRunSettings,
  type AppliedBrowserSettings,
  type DiscoveredRunSettings,
  type DiscoveredToolCapability,
  AntiStudioBridgeError,
  type ToolKey,
  type ToolToggles,
  createLogger,
} from '@anti-studio-bridge/shared';
import { AI_STUDIO_SELECTORS, findFirstVisibleLocator } from '../ai-studio/selectors.js';
import {
  ensureRunSettingsOpen,
  escapeRegex,
  mapSafetyThresholdToSliderValue,
  readTextList,
} from './settings-helpers.js';

const logger = createLogger('browser:settings:tools-advanced');

const TOOL_KEYS: readonly ToolKey[] = [
  'structuredOutputs',
  'codeExecution',
  'functionCalling',
  'googleSearchGrounding',
  'urlContext',
];

export class ToolsAndAdvancedManager {
  public async ensureToolsExpanded(page: Page): Promise<void> {
    await ensureRunSettingsOpen(page);
    const anySwitch = await findFirstVisibleLocator(
      page,
      [
        ...AI_STUDIO_SELECTORS.toolSwitchCandidates.structuredOutputs,
        ...AI_STUDIO_SELECTORS.toolSwitchCandidates.codeExecution,
        ...AI_STUDIO_SELECTORS.toolSwitchCandidates.googleSearchGrounding,
      ],
      400,
    );
    if (anySwitch) {
      return;
    }

    const expandBtn = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.toolsExpandCandidates,
      600,
    );
    if (expandBtn) {
      await expandBtn.scrollIntoViewIfNeeded().catch(() => undefined);
      await expandBtn.click();
      await page.waitForTimeout(350);
    }
  }

  public async ensureAdvancedExpanded(page: Page): Promise<void> {
    await ensureRunSettingsOpen(page);
    const alreadyVisible = await findFirstVisibleLocator(
      page,
      [
        ...AI_STUDIO_SELECTORS.maxOutputTokensCandidates,
        ...AI_STUDIO_SELECTORS.mediaResolutionCandidates,
      ],
      400,
    );
    if (alreadyVisible) {
      return;
    }

    const expandBtn = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.advancedExpandCandidates,
      800,
    );
    if (expandBtn) {
      await expandBtn.scrollIntoViewIfNeeded().catch(() => undefined);
      await expandBtn.click();
      await page.waitForTimeout(400);
    }
  }

  public async discoverTools(page: Page): Promise<Record<ToolKey, DiscoveredToolCapability>> {
    await this.ensureToolsExpanded(page);
    const tools = {} as Record<ToolKey, DiscoveredToolCapability>;
    for (const key of TOOL_KEYS) {
      const toggle = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.toolSwitchCandidates[key],
        300,
      );
      if (!toggle) {
        tools[key] = { available: false, enabled: false };
      } else {
        const disabled = await toggle.isDisabled().catch(() => false);
        const checked = (await toggle.getAttribute('aria-checked').catch(() => 'false')) === 'true';
        tools[key] = { available: !disabled, enabled: checked };
      }
    }
    return tools;
  }

  public async discoverAdvanced(page: Page): Promise<DiscoveredRunSettings['advanced']> {
    await this.ensureAdvancedExpanded(page);

    const mediaSelect = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.mediaResolutionCandidates,
      400,
    );
    let mediaResolution: DiscoveredRunSettings['advanced']['mediaResolution'] = {
      available: false,
      current: null,
      options: [],
    };
    if (mediaSelect) {
      const currentMedia = (await mediaSelect.innerText().catch(() => '')).trim() || null;
      await mediaSelect.scrollIntoViewIfNeeded().catch(() => undefined);
      await mediaSelect.click().catch(() => undefined);
      await page.waitForTimeout(300);
      const optionTexts = await readTextList(
        page.locator('.cdk-overlay-container [role="option"], mat-option'),
      );
      await page.keyboard.press('Escape').catch(() => undefined);
      await page.waitForTimeout(200);
      mediaResolution = {
        available: true,
        current: currentMedia,
        options: optionTexts,
      };
    }

    const maxTokensInput = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.maxOutputTokensCandidates,
      400,
    );
    const maxTokensRaw = maxTokensInput
      ? await maxTokensInput.inputValue().catch(() => '')
      : '';
    const maxTokensParsed =
      maxTokensRaw && !Number.isNaN(Number(maxTokensRaw)) ? Number(maxTokensRaw) : null;

    const stopSeqInput = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.stopSequenceInputCandidates,
      300,
    );
    const safetyBtn = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.safetySettingsButtonCandidates,
      300,
    );
    const tempInput = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.temperatureCandidates,
      300,
    );
    const tempRaw = tempInput
      ? ((await tempInput.inputValue().catch(() => '')) ||
          (await tempInput.getAttribute('aria-valuenow').catch(() => '')) ||
          '')
      : '';
    const tempParsed = tempRaw && !Number.isNaN(Number(tempRaw)) ? Number(tempRaw) : null;

    return {
      mediaResolution,
      maxOutputTokens: {
        available: maxTokensInput !== null,
        current: maxTokensParsed,
      },
      stopSequences: {
        available: stopSeqInput !== null,
      },
      safetySettings: {
        available: safetyBtn !== null,
      },
      temperature: {
        available: tempInput !== null,
        current: tempParsed,
      },
    };
  }

  public async applyToolToggles(
    page: Page,
    tools: ToolToggles,
  ): Promise<Partial<Record<ToolKey, boolean>>> {
    const entries = (Object.entries(tools) as Array<[ToolKey, boolean | undefined]>).filter(
      ([, v]) => v !== undefined,
    );
    if (entries.length === 0) {
      return {};
    }

    await this.ensureToolsExpanded(page);
    const applied: Partial<Record<ToolKey, boolean>> = {};

    for (const [key, desired] of entries) {
      const targetState = Boolean(desired);
      const toggle = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.toolSwitchCandidates[key],
        800,
      );
      if (!toggle) {
        if (targetState) {
          throw new AntiStudioBridgeError(
            'SETTING_UNAVAILABLE',
            `Tool "${key}" is not available for the selected model.`,
            { details: { tool: key, desiredState: targetState } },
          );
        }
        applied[key] = false;
        continue;
      }

      const currentChecked =
        (await toggle.getAttribute('aria-checked').catch(() => 'false')) === 'true';
      if (currentChecked === targetState) {
        applied[key] = currentChecked;
        continue;
      }

      if (await toggle.isDisabled().catch(() => false)) {
        throw new AntiStudioBridgeError(
          'SETTING_UNAVAILABLE',
          `Tool "${key}" is disabled for the selected model and cannot be set to ${targetState}.`,
          { details: { tool: key, desiredState: targetState, currentChecked } },
        );
      }

      await toggle.scrollIntoViewIfNeeded().catch(() => undefined);
      await toggle.click();
      await page.waitForTimeout(250);

      const verifiedChecked =
        (await toggle.getAttribute('aria-checked').catch(() => 'false')) === 'true';
      if (verifiedChecked !== targetState) {
        throw new AntiStudioBridgeError(
          'SETTING_UNAVAILABLE',
          `Failed to verify tool "${key}" state: expected ${targetState}, observed ${verifiedChecked}.`,
        );
      }

      applied[key] = verifiedChecked;
      logger.info({ tool: key, enabled: verifiedChecked }, 'Applied tool toggle');
    }

    return applied;
  }

  public async applyAdvancedSettings(
    page: Page,
    advanced: AdvancedRunSettings,
  ): Promise<AppliedBrowserSettings['advancedApplied']> {
    const hasAny =
      advanced.mediaResolution !== undefined ||
      advanced.maxOutputTokens !== undefined ||
      (advanced.stopSequences !== undefined && advanced.stopSequences.length > 0) ||
      (advanced.safetySettings !== undefined && Object.keys(advanced.safetySettings).length > 0) ||
      advanced.temperature !== undefined;

    if (!hasAny) {
      return {};
    }

    await this.ensureAdvancedExpanded(page);
    const applied: AppliedBrowserSettings['advancedApplied'] = {};

    if (advanced.temperature !== undefined) {
      const tempControl = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.temperatureCandidates,
        400,
      );
      if (!tempControl) {
        throw new AntiStudioBridgeError(
          'SETTING_UNAVAILABLE',
          'Temperature control is not exposed by the selected model in Google AI Studio.',
          { details: { requestedTemperature: advanced.temperature } },
        );
      }
      await tempControl.fill(String(advanced.temperature));
      await tempControl.press('Tab').catch(() => undefined);
      applied.temperature = Number(await tempControl.inputValue().catch(() => advanced.temperature));
    }

    if (advanced.mediaResolution !== undefined) {
      const mediaSelect = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.mediaResolutionCandidates,
        800,
      );
      if (!mediaSelect) {
        throw new AntiStudioBridgeError(
          'SETTING_UNAVAILABLE',
          'Media resolution setting is not available for the selected model.',
        );
      }
      await mediaSelect.scrollIntoViewIfNeeded().catch(() => undefined);
      await mediaSelect.click();
      await page.waitForTimeout(300);

      const options = page.locator('.cdk-overlay-container [role="option"], mat-option');
      const available = await readTextList(options);
      const match = options
        .filter({ hasText: new RegExp(`^${escapeRegex(advanced.mediaResolution)}$`, 'i') })
        .first();
      if (!(await match.isVisible().catch(() => false))) {
        await page.keyboard.press('Escape').catch(() => undefined);
        throw new AntiStudioBridgeError(
          'SETTING_UNAVAILABLE',
          `Media resolution "${advanced.mediaResolution}" is not available. Options: ${available.join(', ') || 'none'}`,
          { details: { requested: advanced.mediaResolution, available } },
        );
      }
      await match.click();
      await page.waitForTimeout(250);
      applied.mediaResolution = (await mediaSelect.innerText().catch(() => '')).trim();
    }

    if (advanced.maxOutputTokens !== undefined) {
      const tokensInput = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.maxOutputTokensCandidates,
        800,
      );
      if (!tokensInput) {
        throw new AntiStudioBridgeError(
          'SETTING_UNAVAILABLE',
          'Maximum output tokens setting is not available for the selected model.',
        );
      }
      await tokensInput.scrollIntoViewIfNeeded().catch(() => undefined);
      await tokensInput.fill(String(advanced.maxOutputTokens));
      await tokensInput.press('Tab').catch(() => undefined);
      await page.waitForTimeout(200);
      applied.maxOutputTokens = Number(await tokensInput.inputValue().catch(() => '0'));
    }

    if (advanced.stopSequences && advanced.stopSequences.length > 0) {
      const stopInput = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.stopSequenceInputCandidates,
        800,
      );
      if (!stopInput) {
        throw new AntiStudioBridgeError(
          'SETTING_UNAVAILABLE',
          'Stop sequences input is not available for the selected model.',
        );
      }
      await stopInput.scrollIntoViewIfNeeded().catch(() => undefined);
      // Clear any existing stop sequence chips before adding new ones
      const removeChipBtns = page.locator(
        'mat-chip-row button[matChipRemove], [aria-label*="Remove" i][aria-label*="stop" i]',
      );
      const existingChips = await removeChipBtns.count().catch(() => 0);
      for (let i = existingChips - 1; i >= 0; i--) {
        await removeChipBtns.nth(i).click().catch(() => undefined);
      }
      for (const seq of advanced.stopSequences) {
        await stopInput.fill(seq);
        await stopInput.press('Enter');
        await page.waitForTimeout(150);
      }
      applied.stopSequences = [...advanced.stopSequences];
    }

    if (advanced.safetySettings && Object.keys(advanced.safetySettings).length > 0) {
      const safetyBtn = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.safetySettingsButtonCandidates,
        800,
      );
      if (!safetyBtn) {
        throw new AntiStudioBridgeError(
          'SETTING_UNAVAILABLE',
          'Safety settings control is not available for the selected model.',
        );
      }
      await safetyBtn.scrollIntoViewIfNeeded().catch(() => undefined);
      await safetyBtn.click();
      await page.waitForTimeout(400);

      try {
        for (const [category, threshold] of Object.entries(advanced.safetySettings)) {
          const slider = page
            .locator(`.cdk-overlay-container input[aria-label*="${category}" i]`)
            .first();
          if (!(await slider.isVisible().catch(() => false))) {
            throw new AntiStudioBridgeError(
              'SETTING_UNAVAILABLE',
              `Safety category "${category}" not found in Run safety settings dialog.`,
            );
          }
          const numericVal = mapSafetyThresholdToSliderValue(threshold);
          await slider.evaluate((el, val) => {
            const input = el as HTMLInputElement;
            input.value = val;
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
          }, numericVal);
          await page.waitForTimeout(150);
        }
        applied.safetySettingsApplied = true;
      } finally {
        const closeBtn = await findFirstVisibleLocator(
          page,
          AI_STUDIO_SELECTORS.safetySettingsCloseCandidates,
          500,
        );
        if (closeBtn) {
          await closeBtn.click().catch(() => undefined);
        } else {
          await page.keyboard.press('Escape').catch(() => undefined);
        }
        await page.waitForTimeout(250);
      }
    }

    return applied;
  }
}
