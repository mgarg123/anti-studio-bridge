import type { Locator, Page } from 'playwright';
import { AntiStudioBridgeError } from '@anti-studio-bridge/shared';
import { AI_STUDIO_SELECTORS, findFirstVisibleLocator } from '../ai-studio/selectors.js';

export async function ensureRunSettingsOpen(page: Page): Promise<boolean> {
  const container = await findFirstVisibleLocator(
    page,
    AI_STUDIO_SELECTORS.runSettingsContainerCandidates,
    500,
  );
  if (container) {
    return true;
  }

  const toggle = await findFirstVisibleLocator(
    page,
    AI_STUDIO_SELECTORS.runSettingsToggleCandidates,
    800,
  );
  if (!toggle) {
    return false;
  }

  await toggle.click();
  await page.waitForTimeout(400);
  return true;
}

export async function readTextList(locator: Locator): Promise<string[]> {
  const count = await locator.count().catch(() => 0);
  const items: string[] = [];
  for (let i = 0; i < count; i++) {
    const item = locator.nth(i);
    const visible = await item.isVisible().catch(() => false);
    if (!visible) {
      continue;
    }
    const text = (await item.innerText().catch(() => '')).trim();
    if (text) {
      items.push(text);
    }
  }
  return items;
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function mapSafetyThresholdToSliderValue(threshold: string): string {
  const normalized = threshold.trim().toLowerCase();
  if (/^-?\d+$/.test(normalized)) {
    return normalized;
  }
  switch (normalized) {
    case 'off':
    case 'block none':
    case 'none':
      return '-5';
    case 'block few':
    case 'low':
      return '1';
    case 'block some':
    case 'medium':
      return '2';
    case 'block most':
    case 'high':
      return '3';
    default:
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        `Unsupported safety threshold "${threshold}". Expected Off, Block few, Block some, Block most, or a numeric slider value.`,
      );
  }
}
