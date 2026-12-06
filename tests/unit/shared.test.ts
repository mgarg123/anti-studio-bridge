import { describe, expect, it } from 'vitest';
import path from 'node:path';
import {
  AntiStudioBridgeError,
  DEFAULT_CHROME_CANDIDATES_LINUX,
  DEFAULT_CHROME_CANDIDATES_MACOS,
  DefaultsConfigSchema,
  PrepareTaskInputSchema,
  SetSettingsInputSchema,
  getWindowsChromeCandidates,
  redactSensitiveText,
  resolveSafeSubpath,
} from '@anti-studio-bridge/shared';

describe('shared utilities', () => {
  it('blocks path traversal and absolute paths in resolveSafeSubpath', () => {
    const base = '/tmp/anti-studio-tasks';
    expect(resolveSafeSubpath(base, 'task_123')).toBe(path.resolve(base, 'task_123'));

    expect(() => resolveSafeSubpath(base, '../etc/passwd')).toThrowError(AntiStudioBridgeError);
    expect(() => resolveSafeSubpath(base, '/etc/passwd')).toThrowError(AntiStudioBridgeError);
  });

  it('redacts tokens, cookies, and API keys from log text', () => {
    const raw =
      'Authorization: Bearer secret_token_123 cookie=sessionid_abc AIzaSyD12345678901234567890';
    const clean = redactSensitiveText(raw);
    expect(clean).not.toContain('secret_token_123');
    expect(clean).not.toContain('sessionid_abc');
    expect(clean).not.toContain('AIzaSyD12345678901234567890');
    expect(clean).toContain('[REDACTED]');
  });

  it('validates task preparation and settings schemas', () => {
    const parsedTask = PrepareTaskInputSchema.parse({
      task_description: 'Review auth module',
      task_type: 'code_review',
    });
    expect(parsedTask.task_type).toBe('code_review');

    const parsedSettings = SetSettingsInputSchema.parse({
      selectedModel: 'Example Model Alpha',
      thinkingLevel: 'High',
    });
    expect(parsedSettings.thinkingLevel).toBe('High');

    expect(() =>
      SetSettingsInputSchema.parse({ thinkingLevel: 'UltraMax' }),
    ).toThrow();
  });

  it('generates cross-platform Chrome candidates and accepts null chromeExecutablePath in defaults', () => {
    const winCandidates = getWindowsChromeCandidates({
      PROGRAMFILES: 'C:\\Program Files',
      LOCALAPPDATA: 'C:\\Users\\Test\\AppData\\Local',
    });
    expect(winCandidates).toContain('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe');
    expect(winCandidates).toContain('C:\\Users\\Test\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe');
    expect(DEFAULT_CHROME_CANDIDATES_MACOS.length).toBeGreaterThan(0);
    expect(DEFAULT_CHROME_CANDIDATES_LINUX.length).toBeGreaterThan(0);

    const parsedDefaults = DefaultsConfigSchema.parse({
      aiStudioUrl: 'https://aistudio.google.com/prompts/new_chat',
      chromeExecutablePath: null,
      headless: false,
      navigationTimeoutMs: 45_000,
      actionTimeoutMs: 15_000,
      generationTimeoutMs: 300_000,
      defaultContextBudgetTokens: 64_000,
      selectedModel: null,
      selectedPreset: null,
      selectedSystemProfileId: null,
      thinkingLevel: 'Medium',
    });
    expect(parsedDefaults.chromeExecutablePath).toBeNull();
  });
});
