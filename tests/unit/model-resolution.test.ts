import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  findBestModelMatch,
  isCapabilityAlias,
  matchesModelName,
  resolveModelSelection,
} from '@anti-studio-bridge/browser';
import type { DiscoveredModel } from '@anti-studio-bridge/shared';

const SAMPLE_MODELS: DiscoveredModel[] = [
  { name: 'Imagen 3', identifier: 'imagen-3.0-generate-002', selected: false },
  { name: 'Gemini 2.5 Flash', identifier: 'gemini-2.5-flash', selected: false },
  { name: 'Gemini 2.5 Flash-Lite', identifier: 'gemini-2.5-flash-lite', selected: false },
  { name: 'Gemini 2.5 Pro Preview', identifier: 'gemini-2.5-pro-preview', selected: false },
  { name: 'Gemini 2.5 Pro', identifier: 'gemini-2.5-pro', selected: true },
  { name: 'Gemini 2.0 Flash', identifier: 'gemini-2.0-flash', selected: false },
  { name: 'Gemini 2.5 Flash Image', identifier: 'gemini-2.5-flash-image', selected: false },
  { name: 'Gemma 3 27B', identifier: 'gemma-3-27b-it', selected: false },
];

describe('P0.2 dynamic model resolution & config defaults', () => {
  it('reconciles config/defaults.json idle timeout and capability-based default model', () => {
    const defaultsPath = path.join(path.resolve(process.cwd()), 'config', 'defaults.json');
    const parsed = JSON.parse(fs.readFileSync(defaultsPath, 'utf8')) as Record<string, unknown>;
    expect(parsed['browserIdleTimeoutMs']).toBe(120000);
    expect(parsed['selectedModel']).toBe('auto:best-pro');
    expect(isCapabilityAlias(String(parsed['selectedModel']))).toBe(true);
  });

  it('resolves exact name, exact identifier, and substring matches without warnings', () => {
    const exactName = resolveModelSelection(SAMPLE_MODELS, 'Gemini 2.5 Flash');
    expect(exactName?.strategy).toBe('exact');
    expect(exactName?.model.identifier).toBe('gemini-2.5-flash');
    expect(exactName?.warning).toBeUndefined();

    const exactId = resolveModelSelection(SAMPLE_MODELS, 'gemini-2.5-pro');
    expect(exactId?.strategy).toBe('exact');
    expect(exactId?.model.name).toBe('Gemini 2.5 Pro');
    expect(exactId?.warning).toBeUndefined();

    const sub = resolveModelSelection(SAMPLE_MODELS, 'Flash-Lite');
    expect(sub?.strategy).toBe('substring');
    expect(sub?.model.name).toBe('Gemini 2.5 Flash-Lite');
    expect(sub?.warning).toBeUndefined();
  });

  it('resolves capability aliases to the highest-ranked GA model in the target tier', () => {
    const bestPro = resolveModelSelection(SAMPLE_MODELS, 'auto:best-pro');
    expect(bestPro?.strategy).toBe('capability_alias');
    expect(bestPro?.model.name).toBe('Gemini 2.5 Pro');
    expect(bestPro?.warning).toBeUndefined();

    const bestFlash = resolveModelSelection(SAMPLE_MODELS, 'auto:best-flash');
    expect(bestFlash?.strategy).toBe('capability_alias');
    expect(bestFlash?.model.name).toBe('Gemini 2.5 Flash');
    expect(bestFlash?.warning).toBeUndefined();

    const bestLite = resolveModelSelection(SAMPLE_MODELS, 'auto:lite');
    expect(bestLite?.strategy).toBe('capability_alias');
    expect(bestLite?.model.name).toBe('Gemini 2.5 Flash-Lite');
    expect(bestLite?.warning).toBeUndefined();

    // Newer major preview still outranks older major GA
    const withNewerMajor: DiscoveredModel[] = [
      ...SAMPLE_MODELS,
      { name: 'Gemini 3.0 Pro Preview', identifier: 'gemini-3.0-pro-preview', selected: false },
    ];
    expect(findBestModelMatch(withNewerMajor, 'auto:best-pro')?.name).toBe('Gemini 3.0 Pro Preview');
  });

  it('falls back gracefully by family/tier when a saved or renamed model disappears', () => {
    const renamedDefault = resolveModelSelection(SAMPLE_MODELS, 'Gemini 4 Neon');
    expect(renamedDefault?.strategy).toBe('family_tier_fallback');
    expect(renamedDefault?.model.name).toBe('Gemini 2.5 Pro');
    expect(renamedDefault?.warning).toContain('Gemini 4 Neon');
    expect(renamedDefault?.warning).toContain('Gemini 2.5 Pro');

    const deprecatedFlash = resolveModelSelection(SAMPLE_MODELS, 'Gemini 1.5 Flash');
    expect(deprecatedFlash?.strategy).toBe('family_tier_fallback');
    expect(deprecatedFlash?.model.name).toBe('Gemini 2.5 Flash');
    expect(deprecatedFlash?.warning).toContain('Gemini 1.5 Flash');
  });

  it('falls back to highest-ranked general model when requested model matches no family or tier', () => {
    const unknown = resolveModelSelection(SAMPLE_MODELS, 'Deprecated Custom Alpha');
    expect(unknown?.strategy).toBe('highest_ranked_fallback');
    expect(unknown?.model.name).toBe('Gemini 2.5 Pro');
    expect(unknown?.warning).toContain('Deprecated Custom Alpha');
    expect(unknown?.warning).toContain('highest-ranked available model');
  });

  it('matches display names and API identifiers without false substring collisions', () => {
    expect(matchesModelName('Gemini 4 Neon', 'gemini-4-neon')).toBe(true);
    expect(matchesModelName('Gemini 4 Neon', 'models/gemini-4-neon')).toBe(true);
    expect(matchesModelName('Gemini 4 Hydrogen', 'gemini-4-hydrogen')).toBe(true);
    expect(matchesModelName('Gemini 2.5 Flash', 'Gemini 2.5 Flash-Lite')).toBe(false);
    expect(matchesModelName('Gemini 4 Live', 'Gemini 4 Live Translate')).toBe(false);
    expect(matchesModelName('Gemini 4 Neon', 'gemini-4-hydrogen')).toBe(false);
  });

  it('returns null when no models are discovered', () => {
    expect(resolveModelSelection([], 'auto:best-pro')).toBeNull();
    expect(findBestModelMatch([], 'Gemini 2.5 Pro')).toBeNull();
  });
});
