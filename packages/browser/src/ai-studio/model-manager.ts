import type { Page } from 'playwright';
import {
  type DiscoveredModel,
  AntiStudioBridgeError,
  createLogger,
} from '@anti-studio-bridge/shared';
import {
  AI_STUDIO_SELECTORS,
  buildSelectorDriftError,
  findFirstVisibleLocator,
} from './selectors.js';

const logger = createLogger('browser:models');

const MATERIAL_ICON_TOKENS = new Set([
  'spark',
  'sparkles',
  'info',
  'attach_money',
  'rocket_launch',
  'star',
  'content_copy',
  'auto_awesome',
]);

const BADGE_TOKENS = new Set(['new', 'paid', 'free', 'preview', 'experimental', 'deprecated']);

export class AiStudioModelManager {
  public async getSelectedModel(page: Page): Promise<string | null> {
    const trigger = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.modelSelectorCandidates,
      1000,
    );
    if (!trigger) {
      return null;
    }

    const rawText = (await trigger.innerText().catch(() => '')) ||
      (await trigger.getAttribute('aria-label').catch(() => '')) ||
      '';

    if (!rawText.trim()) {
      return null;
    }

    return normalizeModelLabel(rawText);
  }

  public async discoverModels(page: Page): Promise<DiscoveredModel[]> {
    const currentlySelected = await this.getSelectedModel(page);
    const trigger = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.modelSelectorCandidates,
      1500,
    );

    if (!trigger) {
      throw await buildSelectorDriftError(
        page,
        'model selector button',
        AI_STUDIO_SELECTORS.modelSelectorCandidates,
      );
    }

    const closeBtnVisible = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.modelSelectorCloseCandidates,
      200,
    );
    if (!closeBtnVisible) {
      await trigger.click();
      await page.waitForTimeout(500);
    }

    const discovered = await this.readVisibleModelOptions(page, currentlySelected);

    await this.closeModelPicker(page, trigger, currentlySelected);

    if (discovered.length === 0) {
      throw await buildSelectorDriftError(
        page,
        'visible model options after opening model selector',
        AI_STUDIO_SELECTORS.modelOptionCandidates,
      );
    }

    logger.info({ count: discovered.length }, 'Discovered models in AI Studio UI');
    return discovered;
  }

  public async selectModel(page: Page, requestedModel: string): Promise<string> {
    const current = await this.getSelectedModel(page);
    if (current && matchesModelName(current, requestedModel)) {
      logger.info({ model: current }, 'Requested model is already selected');
      return current;
    }

    const trigger = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.modelSelectorCandidates,
      1500,
    );
    if (!trigger) {
      throw await buildSelectorDriftError(
        page,
        'model selector button',
        AI_STUDIO_SELECTORS.modelSelectorCandidates,
      );
    }

    const closeBtnVisible = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.modelSelectorCloseCandidates,
      200,
    );
    if (!closeBtnVisible) {
      await trigger.click();
      await page.waitForTimeout(500);
    }

    const options = await this.readVisibleModelOptions(page, current);
    const match = findBestModelMatch(options, requestedModel);

    if (!match) {
      await this.closeModelPicker(page, trigger, current);
      throw new AntiStudioBridgeError(
        'MODEL_NOT_FOUND',
        `Model "${requestedModel}" was not found in the visible AI Studio interface.`,
        {
          details: {
            requestedModel,
            availableModels: options.map((m) =>
              m.identifier ? `${m.name} (${m.identifier})` : m.name,
            ),
          },
          remediation: 'Run anti_studio_list_models to inspect currently available models and choose an exact name.',
        },
      );
    }

    const clicked = await this.clickModelOption(page, match);
    if (!clicked) {
      await this.closeModelPicker(page, trigger, current);
      throw new AntiStudioBridgeError(
        'SELECTOR_DRIFT',
        `Found model "${match.name}" in list, but could not click its option element.`,
      );
    }

    await page.waitForTimeout(600);
    // Ensure panel is closed if selecting didn't auto-close it
    const stillOpen = (await this.readVisibleModelOptions(page, null)).length > 0;
    if (stillOpen) {
      await this.closeModelPicker(page, trigger, null);
    }

    const verified = (await this.getSelectedModel(page)) ?? match.name;
    logger.info({ requestedModel, selected: verified }, 'Selected AI Studio model');
    return verified;
  }

  private async closeModelPicker(
    page: Page,
    trigger: Awaited<ReturnType<typeof findFirstVisibleLocator>>,
    currentlySelected: string | null,
  ): Promise<void> {
    const closePanelBtn = await findFirstVisibleLocator(
      page,
      AI_STUDIO_SELECTORS.modelSelectorCloseCandidates,
      300,
    );
    if (closePanelBtn) {
      await closePanelBtn.click().catch(() => undefined);
      await page.waitForTimeout(200);
      return;
    }

    await page.keyboard.press('Escape').catch(() => undefined);
    await page.waitForTimeout(200);
    if ((await this.readVisibleModelOptions(page, currentlySelected)).length > 0 && trigger) {
      await trigger.click().catch(() => undefined);
      await page.waitForTimeout(200);
    }
  }

  private async readVisibleModelOptions(
    page: Page,
    currentlySelected: string | null,
  ): Promise<DiscoveredModel[]> {
    const seen = new Map<string, DiscoveredModel>();

    for (const selector of AI_STUDIO_SELECTORS.modelOptionCandidates) {
      const locator = page.locator(selector);
      const count = await locator.count().catch(() => 0);
      if (count === 0) {
        continue;
      }

      for (let i = 0; i < Math.min(count, 80); i++) {
        const item = locator.nth(i);
        const visible = await item.isVisible().catch(() => false);
        if (!visible) {
          continue;
        }
        const rawText = (await item.innerText().catch(() => '')).trim();
        if (!rawText) {
          continue;
        }

        const parsed = parseModelOptionText(rawText);
        if (!parsed) {
          continue;
        }

        const ariaSelected = await item.getAttribute('aria-selected').catch(() => null);
        if (!seen.has(parsed.name)) {
          seen.set(parsed.name, {
            ...parsed,
            selected:
              ariaSelected === 'true' ||
              (currentlySelected !== null && matchesModelName(parsed.name, currentlySelected)),
          });
        }
      }

      if (seen.size > 0) {
        break;
      }
    }

    return Array.from(seen.values());
  }

  private async clickModelOption(page: Page, match: DiscoveredModel): Promise<boolean> {
    const targetIdentifier = match.identifier;
    for (const selector of AI_STUDIO_SELECTORS.modelOptionCandidates) {
      const locator = page.locator(selector);
      const count = await locator.count().catch(() => 0);
      for (let i = 0; i < Math.min(count, 80); i++) {
        const item = locator.nth(i);
        const visible = await item.isVisible().catch(() => false);
        if (!visible) {
          continue;
        }
        const rawText = (await item.innerText().catch(() => '')).trim();
        const parsed = parseModelOptionText(rawText);
        if (!parsed) {
          continue;
        }
        const exactNameMatch = parsed.name.toLowerCase() === match.name.toLowerCase();
        const exactIdMatch =
          Boolean(targetIdentifier) &&
          parsed.identifier?.toLowerCase() === targetIdentifier?.toLowerCase();
        if (exactNameMatch || exactIdMatch) {
          await item.click();
          return true;
        }
      }
    }
    return false;
  }
}

export function parseModelOptionText(
  rawText: string,
): Pick<DiscoveredModel, 'name' | 'identifier' | 'description'> | null {
  const isMaterialIcon = (line: string): boolean => {
    const lower = line.toLowerCase();
    return MATERIAL_ICON_TOKENS.has(lower) || /^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(line);
  };

  const lines = rawText
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !isMaterialIcon(l));

  if (lines.length === 0) {
    return null;
  }

  const name = lines[0] ?? '';
  if (name.length < 3 || /^(close|cancel|search|filter|all|featured)$/i.test(name)) {
    return null;
  }

  const remaining = lines
    .slice(1)
    .filter((l) => !BADGE_TOKENS.has(l.toLowerCase()));

  const identifier = remaining.find((l) => /^[a-z0-9]+(?:-[a-z0-9.]+)+$/i.test(l));
  const descriptionLines = remaining.filter(
    (l) =>
      l !== identifier &&
      !/^Input:|^Release date:|^Learn more$/i.test(l),
  );
  const description = descriptionLines.length > 0 ? descriptionLines.join(' ').slice(0, 220) : undefined;

  return {
    name,
    ...(identifier ? { identifier } : {}),
    ...(description ? { description } : {}),
  };
}

function normalizeModelLabel(raw: string): string {
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !MATERIAL_ICON_TOKENS.has(l.toLowerCase()));

  const first = (lines[0] ?? raw)
    .replace(/^Model:\s*/i, '')
    .replace(/\s*arrow_drop_down\s*$/i, '')
    .replace(/\s*expand_more\s*$/i, '')
    .trim();

  return first;
}

export function matchesModelName(candidate: string, target: string): boolean {
  const a = candidate.trim().toLowerCase();
  const b = target.trim().toLowerCase();
  return a === b || a.includes(b) || b.includes(a);
}

export function findBestModelMatch(
  models: DiscoveredModel[],
  requested: string,
): DiscoveredModel | null {
  const req = requested.trim().toLowerCase();
  return (
    models.find((m) => m.name.toLowerCase() === req || m.identifier?.toLowerCase() === req) ??
    models.find(
      (m) => m.name.toLowerCase().includes(req) || m.identifier?.toLowerCase().includes(req),
    ) ??
    null
  );
}
