import { describe, expect, it } from 'vitest';
import path from 'node:path';
import {
  AntiStudioBridgeError,
  PrepareTaskInputSchema,
  SetSettingsInputSchema,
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
});
