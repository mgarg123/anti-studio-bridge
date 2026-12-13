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

export type ModelMatchStrategy =
  | 'exact'
  | 'substring'
  | 'capability_alias'
  | 'family_tier_fallback'
  | 'highest_ranked_fallback';

export interface ModelResolutionResult {
  model: DiscoveredModel;
  strategy: ModelMatchStrategy;
  warning?: string;
}

export interface ModelSelectionOutcome {
  selectedModel: string;
  strategy: ModelMatchStrategy;
  warning?: string;
}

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

    if (!(await this.isModelPickerOpen(page))) {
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
    const outcome = await this.selectModelWithDetails(page, requestedModel);
    return outcome.selectedModel;
  }

  public async selectModelWithDetails(page: Page, requestedModel: string): Promise<ModelSelectionOutcome> {
    const current = await this.getSelectedModel(page);
    if (!isCapabilityAlias(requestedModel) && current && matchesModelName(current, requestedModel)) {
      logger.info({ model: current }, 'Requested model is already selected');
      return { selectedModel: current, strategy: 'exact' };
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

    if (!(await this.isModelPickerOpen(page))) {
      await trigger.click();
      await page.waitForTimeout(500);
    }

    const options = await this.readVisibleModelOptions(page, current);
    const resolution = resolveModelSelection(options, requestedModel);

    if (!resolution) {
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
          remediation: 'Run anti_studio_config(action="list_models") to inspect currently available models and choose an exact name.',
        },
      );
    }

    const { model: match, strategy, warning } = resolution;
    if (warning) {
      logger.warn(
        { requestedModel, resolvedModel: match.name, strategy },
        warning,
      );
    }

    if (
      current &&
      (matchesModelName(current, match.name) ||
        (match.identifier ? matchesModelName(current, match.identifier) : false))
    ) {
      await this.closeModelPicker(page, trigger, current);
      logger.info({ requestedModel, selected: current, strategy }, 'Resolved model is already selected');
      return {
        selectedModel: current,
        strategy,
        ...(warning ? { warning } : {}),
      };
    }

    const clicked = await this.clickModelOption(page, match);
    if (!clicked) {
      await this.closeModelPicker(page, trigger, current);
      throw new AntiStudioBridgeError(
        'SELECTOR_DRIFT',
        `Found model "${match.name}" in list, but could not click its option element.`,
      );
    }

    await page.waitForTimeout(400);
    if (await this.isModelPickerOpen(page)) {
      await this.closeModelPicker(page, trigger, null);
    }

    const isExpectedSelected = (candidate: string | null): boolean =>
      Boolean(
        candidate &&
          (matchesModelName(candidate, match.name) ||
            (match.identifier ? matchesModelName(candidate, match.identifier) : false)),
      );

    let verified = await this.getSelectedModel(page);
    for (let attempt = 0; attempt < 3 && !isExpectedSelected(verified); attempt++) {
      await page.waitForTimeout(350);
      verified = await this.getSelectedModel(page);
    }
    if (verified && !isExpectedSelected(verified)) {
      throw new AntiStudioBridgeError(
        'SELECTOR_DRIFT',
        `Clicked model "${match.name}", but AI Studio still shows "${verified}" as selected.`,
        {
          details: { requestedModel, expectedModel: match.name, actualModel: verified },
          remediation: 'Retry or run anti_studio_config(action="list_models") to verify the model name.',
        },
      );
    }
    const finalModel = verified ?? match.name;
    logger.info({ requestedModel, selected: finalModel, strategy }, 'Selected AI Studio model');
    return {
      selectedModel: finalModel,
      strategy,
      ...(warning ? { warning } : {}),
    };
  }

  private async isModelPickerOpen(page: Page): Promise<boolean> {
    const openContainer = await findFirstVisibleLocator(
      page,
      [
        ...AI_STUDIO_SELECTORS.modelPickerOpenCandidates,
        ...AI_STUDIO_SELECTORS.modelSelectorCloseCandidates,
      ],
      200,
    );
    return openContainer !== null;
  }

  private async closeModelPicker(
    page: Page,
    trigger: Awaited<ReturnType<typeof findFirstVisibleLocator>>,
    _currentlySelected: string | null,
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
    if ((await this.isModelPickerOpen(page)) && trigger) {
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
      for (let i = 0; i < Math.min(count, 100); i++) {
        const item = locator.nth(i);
        const visible = await item.isVisible().catch(() => false);
        if (!visible) {
          continue;
        }
        const disabled =
          (await item.isDisabled().catch(() => false)) ||
          (await item.getAttribute('aria-disabled').catch(() => null)) === 'true';
        if (disabled) {
          continue;
        }

        const rawText = (await item.innerText().catch(() => '')).trim();
        const parsed = parseModelOptionText(rawText);
        const elementId = (await item.getAttribute('id').catch(() => null)) ?? '';
        const idAttrMatches =
          Boolean(targetIdentifier) &&
          normalizeModelComparisonKey(elementId).endsWith(
            normalizeModelComparisonKey(targetIdentifier!),
          );
        const exactNameMatch = parsed ? matchesModelName(parsed.name, match.name) : false;
        const exactIdMatch =
          Boolean(targetIdentifier) &&
          ((parsed?.identifier ? matchesModelName(parsed.identifier, targetIdentifier!) : false) ||
            idAttrMatches);

        if (!exactNameMatch && !exactIdMatch) {
          continue;
        }

        await item.scrollIntoViewIfNeeded({ timeout: 2_000 }).catch(() => undefined);
        const directClicked = await item
          .click({ timeout: 4_000 })
          .then(() => true)
          .catch(() => false);
        if (directClicked) {
          return true;
        }

        // Retry with force / DOM click in case an inner badge/ripple or sticky header intercepted pointer hit-testing
        const forceClicked = await item
          .click({ force: true, timeout: 2_000 })
          .then(() => true)
          .catch(() => false);
        if (forceClicked) {
          return true;
        }

        const domClicked = await item
          .evaluate((el) => {
            if (el instanceof HTMLElement) {
              el.click();
              return true;
            }
            return false;
          })
          .catch(() => false);
        if (domClicked) {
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

export function normalizeModelComparisonKey(value: string): string {
  return value
    .trim()
    .replace(/^models\//i, '')
    .replace(/[-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function matchesModelName(candidate: string, target: string): boolean {
  const a = normalizeModelComparisonKey(candidate);
  const b = normalizeModelComparisonKey(target);
  return a.length > 0 && a === b;
}

type ModelTier = 'pro' | 'flash' | 'lite';
type ModelFamily = 'gemini' | 'gemma';

const SPECIALIZED_NON_TEXT_RE =
  /\b(imagen|veo|tts|audio|speech|music|lyria|embedding|embed|robotics|computer[- ]use|image generation)\b|-tts\b|-image\b|native-audio/i;
const DEPRECATED_RE = /\b(deprecated|legacy)\b/i;
const PREVIEW_RE = /\b(preview|experimental|exp)\b/i;

function parseCapabilityAlias(requested: string): ModelTier | null {
  const normalized = requested.trim().toLowerCase();
  switch (normalized) {
    case 'auto':
    case 'auto:best':
    case 'auto:best-pro':
    case 'auto:pro':
      return 'pro';
    case 'auto:best-flash':
    case 'auto:flash':
    case 'auto:fast':
      return 'flash';
    case 'auto:best-lite':
    case 'auto:lite':
    case 'auto:flash-lite':
      return 'lite';
    default:
      return null;
  }
}

export function isCapabilityAlias(requested: string): boolean {
  return parseCapabilityAlias(requested) !== null;
}

function inferModelFamily(text: string): ModelFamily | null {
  if (/\bgemini\b/i.test(text)) {
    return 'gemini';
  }
  if (/\bgemma\b/i.test(text)) {
    return 'gemma';
  }
  return null;
}

function inferModelTier(text: string): ModelTier | null {
  if (/\b(flash[- ]?lite|lite|mini|nano)\b/i.test(text)) {
    return 'lite';
  }
  if (/\b(flash|hydrogen)\b/i.test(text)) {
    return 'flash';
  }
  if (/\b(pro|ultra|neon|carbon)\b/i.test(text)) {
    return 'pro';
  }
  return null;
}

function extractModelVersion(text: string): number {
  const familyMatch = /(?:gemini|gemma|learnlm)[\s-]+(\d+(?:\.\d+)?)\b/i.exec(text);
  if (familyMatch?.[1]) {
    const parsed = Number(familyMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < 20) {
      return parsed;
    }
  }
  const decimalMatch = /\b(\d+\.\d+)\b/.exec(text);
  if (decimalMatch?.[1]) {
    const parsed = Number(decimalMatch[1]);
    if (Number.isFinite(parsed) && parsed > 0 && parsed < 20) {
      return parsed;
    }
  }
  return 0;
}

function scoreModelForTier(model: DiscoveredModel, tier: ModelTier, index: number): number {
  const text = `${model.name} ${model.identifier ?? ''} ${model.description ?? ''}`;
  const nameAndId = `${model.name} ${model.identifier ?? ''}`;
  let score = 0;

  if (SPECIALIZED_NON_TEXT_RE.test(nameAndId)) {
    score -= 500;
  }

  const family = inferModelFamily(nameAndId);
  if (family === 'gemini') {
    score += 100;
  } else if (family === 'gemma') {
    score += 20;
  }

  score += extractModelVersion(nameAndId) * 10;

  const modelTier = inferModelTier(nameAndId);
  if (tier === 'pro') {
    if (modelTier === 'pro') {
      score += /\bultra\b/i.test(nameAndId) ? 65 : 60;
    } else if (modelTier === 'flash') {
      score += 20;
    } else if (modelTier === 'lite') {
      score -= 15;
    }
  } else if (tier === 'flash') {
    if (modelTier === 'flash') {
      score += 60;
    } else if (modelTier === 'pro') {
      score += 25;
    } else if (modelTier === 'lite') {
      score += 15;
    }
  } else {
    if (modelTier === 'lite') {
      score += 60;
    } else if (modelTier === 'flash') {
      score += 30;
    } else if (modelTier === 'pro') {
      score += 10;
    }
  }

  if (DEPRECATED_RE.test(text)) {
    score -= 80;
  }
  if (PREVIEW_RE.test(nameAndId)) {
    score -= 2;
  }

  // Preserve UI order on ties
  score -= index * 0.001;
  return score;
}

function pickHighestScoredModel(models: DiscoveredModel[], tier: ModelTier): DiscoveredModel {
  let best = models[0]!;
  let bestScore = scoreModelForTier(best, tier, 0);
  for (let i = 1; i < models.length; i++) {
    const candidate = models[i]!;
    const score = scoreModelForTier(candidate, tier, i);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return best;
}

export function resolveModelSelection(
  models: DiscoveredModel[],
  requested: string,
): ModelResolutionResult | null {
  if (models.length === 0) {
    return null;
  }

  const req = requested.trim().toLowerCase();
  const aliasTier = parseCapabilityAlias(req);
  if (aliasTier) {
    return {
      model: pickHighestScoredModel(models, aliasTier),
      strategy: 'capability_alias',
    };
  }

  const exact = models.find(
    (m) => m.name.toLowerCase() === req || m.identifier?.toLowerCase() === req,
  );
  if (exact) {
    return { model: exact, strategy: 'exact' };
  }

  const substring = models.find(
    (m) => m.name.toLowerCase().includes(req) || m.identifier?.toLowerCase().includes(req),
  );
  if (substring) {
    return { model: substring, strategy: 'substring' };
  }

  const requestedFamily = inferModelFamily(req);
  const requestedTier = inferModelTier(req);
  const nonSpecialized = models.filter((m) => !SPECIALIZED_NON_TEXT_RE.test(`${m.name} ${m.identifier ?? ''}`));
  const pool = nonSpecialized.length > 0 ? nonSpecialized : models;

  if (requestedFamily || requestedTier) {
    const familyAndTier =
      requestedFamily && requestedTier
        ? pool.filter(
            (m) =>
              inferModelFamily(`${m.name} ${m.identifier ?? ''}`) === requestedFamily &&
              inferModelTier(`${m.name} ${m.identifier ?? ''}`) === requestedTier,
          )
        : [];
    const sameFamily = requestedFamily
      ? pool.filter((m) => inferModelFamily(`${m.name} ${m.identifier ?? ''}`) === requestedFamily)
      : [];
    const sameTier = requestedTier
      ? pool.filter((m) => inferModelTier(`${m.name} ${m.identifier ?? ''}`) === requestedTier)
      : [];

    const matchedBucket =
      familyAndTier.length > 0
        ? familyAndTier
        : sameFamily.length > 0
          ? sameFamily
          : sameTier;

    if (matchedBucket.length > 0) {
      const fallback = pickHighestScoredModel(matchedBucket, requestedTier ?? 'pro');
      return {
        model: fallback,
        strategy: 'family_tier_fallback',
        warning: `Requested model "${requested}" was not found in AI Studio; fell back to family/tier match "${fallback.name}"${fallback.identifier ? ` (${fallback.identifier})` : ''}.`,
      };
    }
  }

  const highestRanked = pickHighestScoredModel(pool, requestedTier ?? 'pro');
  return {
    model: highestRanked,
    strategy: 'highest_ranked_fallback',
    warning: `Requested model "${requested}" was not found in AI Studio; fell back to highest-ranked available model "${highestRanked.name}"${highestRanked.identifier ? ` (${highestRanked.identifier})` : ''}.`,
  };
}

export function findBestModelMatch(
  models: DiscoveredModel[],
  requested: string,
): DiscoveredModel | null {
  return resolveModelSelection(models, requested)?.model ?? null;
}
