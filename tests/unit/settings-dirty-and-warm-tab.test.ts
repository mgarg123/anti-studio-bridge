import { EventEmitter } from 'node:events';
import type { Page } from 'playwright';
import { describe, expect, it, vi } from 'vitest';
import {
  AiStudioClient,
  AiStudioNavigator,
  areSettingsFingerprintsEqual,
  computeSettingsFingerprint,
} from '@anti-studio-bridge/browser';
import type { AppliedBrowserSettings } from '@anti-studio-bridge/shared';

function createFakePage(initialUrl: string): Page & { setUrl: (u: string) => void } {
  const emitter = new EventEmitter();
  let currentUrl = initialUrl;
  let closed = false;

  const page = {
    url: () => currentUrl,
    setUrl: (u: string) => {
      currentUrl = u;
    },
    isClosed: () => closed,
    close: async () => {
      closed = true;
      emitter.emit('close');
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.once(event, listener);
      return page;
    },
    on: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.on(event, listener);
      return page;
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      emitter.off(event, listener);
      return page;
    },
    goto: vi.fn(async (url: string) => {
      currentUrl = url;
    }),
    waitForTimeout: vi.fn(async () => undefined),
    evaluate: vi.fn(async () => null),
    context: () => null,
  };
  return page as unknown as Page & { setUrl: (u: string) => void };
}

function makeAppliedSettings(overrides?: Partial<AppliedBrowserSettings>): AppliedBrowserSettings {
  return {
    selectedModel: 'Gemini 2.5 Pro',
    thinkingLevel: 'High',
    availableThinkingLevels: ['Low', 'Medium', 'High'],
    systemInstructionsApplied: true,
    toolsApplied: { googleSearchGrounding: true },
    advancedApplied: { maxOutputTokens: 16384 },
    warnings: [],
    ...overrides,
  };
}

describe('P1.2 Settings dirty-tracking & warm standby tab', () => {
  it('computes canonical fingerprints invariant to key ordering and sensitive to every setting field', () => {
    const base = computeSettingsFingerprint({
      urlKey: 'https://aistudio.google.com/prompts/1abc?foo=1',
      selectedModel: 'Gemini 2.5 Pro',
      thinkingLevel: 'High',
      systemInstructions: '  Be concise and accurate.  ',
      tools: { googleSearchGrounding: true, codeExecution: false },
      advanced: { maxOutputTokens: 8192, mediaResolution: 'Low' },
    });

    const reordered = computeSettingsFingerprint({
      urlKey: 'https://aistudio.google.com/prompts/1abc#section',
      selectedModel: 'gemini 2.5 pro',
      thinkingLevel: 'High',
      systemInstructions: 'Be concise and accurate.',
      tools: { codeExecution: false, googleSearchGrounding: true, urlContext: undefined },
      advanced: { mediaResolution: 'Low', maxOutputTokens: 8192 },
    });
    expect(areSettingsFingerprintsEqual(base, reordered)).toBe(true);

    // Changing any field makes fingerprint dirty
    expect(
      areSettingsFingerprintsEqual(
        base,
        computeSettingsFingerprint({
          urlKey: 'https://aistudio.google.com/prompts/1abc',
          selectedModel: 'Gemini 2.5 Pro',
          thinkingLevel: 'Medium',
          systemInstructions: 'Be concise and accurate.',
          tools: { googleSearchGrounding: true, codeExecution: false },
          advanced: { maxOutputTokens: 8192, mediaResolution: 'Low' },
        }),
      ),
    ).toBe(false);

    expect(
      areSettingsFingerprintsEqual(
        base,
        computeSettingsFingerprint({
          urlKey: 'https://aistudio.google.com/prompts/1abc',
          selectedModel: 'Gemini 2.5 Pro',
          thinkingLevel: 'High',
          systemInstructions: 'Different system prompt',
          tools: { googleSearchGrounding: true, codeExecution: false },
          advanced: { maxOutputTokens: 8192, mediaResolution: 'Low' },
        }),
      ),
    ).toBe(false);

    expect(
      areSettingsFingerprintsEqual(
        base,
        computeSettingsFingerprint({
          urlKey: 'https://aistudio.google.com/prompts/1abc',
          selectedModel: 'Gemini 2.5 Pro',
          thinkingLevel: 'High',
          systemInstructions: 'Be concise and accurate.',
          tools: { googleSearchGrounding: false, codeExecution: false },
          advanced: { maxOutputTokens: 8192, mediaResolution: 'Low' },
        }),
      ),
    ).toBe(false);
  });

  it('skips Run Settings & System Instructions drawers on unchanged follow-up turns and re-applies on any change', async () => {
    const client = new AiStudioClient({ profileDir: '/tmp/unused-dirty-test' });
    const page = createFakePage('https://aistudio.google.com/prompts/new_chat');

    const internal = client as unknown as {
      modelManager: {
        getSelectedModel: () => Promise<string | null>;
        selectModelWithDetails: (p: Page, m: string) => Promise<{ selectedModel: string; strategy: string }>;
      };
      settingsManager: {
        applySettings: (p: Page, req: unknown) => Promise<AppliedBrowserSettings>;
      };
      submitter: {
        submitPrompt: () => Promise<{ previousTurnCount: number }>;
      };
      extractor: {
        extractTokenCount: () => Promise<number | null>;
        waitForCompletionAndExtract: () => Promise<{
          responseText: string;
          thinkingText: null;
          extractionSource: 'clipboard_markdown';
        }>;
      };
      tryAutoSavePromptUrl: (p: Page) => Promise<string>;
    };

    let activeModel = 'Gemini 2.5 Pro';
    vi.spyOn(internal.modelManager, 'getSelectedModel').mockImplementation(async () => activeModel);
    const selectModelSpy = vi
      .spyOn(internal.modelManager, 'selectModelWithDetails')
      .mockImplementation(async (_p, requested) => {
        activeModel = requested === 'auto:best-flash' ? 'Gemini 2.5 Flash' : 'Gemini 2.5 Pro';
        return { selectedModel: activeModel, strategy: 'capability_alias' };
      });
    const applySettingsSpy = vi
      .spyOn(internal.settingsManager, 'applySettings')
      .mockImplementation(async () => makeAppliedSettings({ selectedModel: activeModel }));
    vi.spyOn(internal.submitter, 'submitPrompt').mockResolvedValue({ previousTurnCount: 0 });
    vi.spyOn(internal.extractor, 'extractTokenCount').mockResolvedValue(1200);
    vi.spyOn(internal.extractor, 'waitForCompletionAndExtract').mockResolvedValue({
      responseText: 'Done',
      thinkingText: null,
      extractionSource: 'clipboard_markdown',
    });
    vi.spyOn(internal, 'tryAutoSavePromptUrl').mockImplementation(async (p) => {
      (p as unknown as { setUrl: (u: string) => void }).setUrl('https://aistudio.google.com/prompts/1savedThread');
      return 'https://aistudio.google.com/prompts/1savedThread';
    });

    const baseReq = {
      taskId: 'task_1',
      promptText: 'Round 0',
      requestedModel: 'auto:best-pro',
      thinkingLevel: 'High' as const,
      systemInstructions: 'Senior Engineer',
      tools: { googleSearchGrounding: true },
      advanced: { maxOutputTokens: 16384 },
    };

    // Turn 0 (new chat -> saves URL to /prompts/1savedThread): must apply settings & select model
    await client.executeOnPage(page, { ...baseReq, newChat: true });
    expect(selectModelSpy).toHaveBeenCalledTimes(1);
    expect(applySettingsSpy).toHaveBeenCalledTimes(1);
    expect(page.url()).toBe('https://aistudio.google.com/prompts/1savedThread');

    // Turn 1 (follow-up / FETCHING_CONTEXT pull round on same saved thread, identical settings): skipped!
    const turn1 = await client.executeOnPage(page, { ...baseReq, promptText: 'Pull Round 1', newChat: false });
    expect(selectModelSpy).toHaveBeenCalledTimes(1);
    expect(applySettingsSpy).toHaveBeenCalledTimes(1);
    expect(turn1.appliedSettings.systemInstructionsApplied).toBe(true);
    expect(turn1.appliedSettings.toolsApplied).toEqual({ googleSearchGrounding: true });

    // Turn 2 (thinkingLevel changed -> dirty): must re-apply settings!
    await client.executeOnPage(page, { ...baseReq, thinkingLevel: 'Low', newChat: false });
    expect(applySettingsSpy).toHaveBeenCalledTimes(2);

    // Turn 3 (systemInstructions changed -> dirty): must re-apply settings!
    await client.executeOnPage(page, {
      ...baseReq,
      thinkingLevel: 'Low',
      systemInstructions: 'Architecture Expert',
      newChat: false,
    });
    expect(applySettingsSpy).toHaveBeenCalledTimes(3);

    // Turn 4 (requestedModel changed -> dirty): must re-select model and re-apply settings!
    await client.executeOnPage(page, {
      ...baseReq,
      requestedModel: 'auto:best-flash',
      thinkingLevel: 'Low',
      systemInstructions: 'Architecture Expert',
      newChat: false,
    });
    expect(selectModelSpy).toHaveBeenCalledTimes(2);
    expect(applySettingsSpy).toHaveBeenCalledTimes(4);

    // Turn 5 (newChat: true -> always re-applies even with identical settings)
    await client.executeOnPage(page, {
      ...baseReq,
      requestedModel: 'auto:best-flash',
      thinkingLevel: 'Low',
      systemInstructions: 'Architecture Expert',
      newChat: true,
    });
    expect(applySettingsSpy).toHaveBeenCalledTimes(5);
  });

  it('reuses a clean pre-warmed new_chat tab without calling page.goto', async () => {
    const navigator = new AiStudioNavigator();
    const cleanPage = createFakePage('https://aistudio.google.com/prompts/new_chat');

    vi.spyOn(navigator, 'isCleanNewChatPage').mockResolvedValue(true);
    vi.spyOn(navigator, 'inspectState').mockResolvedValue({
      url: 'https://aistudio.google.com/prompts/new_chat',
      authState: 'authenticated',
      pageState: 'playground_ready',
    });

    const status = await navigator.ensurePlayground(cleanPage, true);
    expect(status.pageState).toBe('playground_ready');
    expect(cleanPage.goto).not.toHaveBeenCalled();

    // When the page already has conversation turns (not clean), forceNewChat must navigate
    vi.spyOn(navigator, 'isCleanNewChatPage').mockResolvedValue(false);
    await navigator.ensurePlayground(cleanPage, true);
    expect(cleanPage.goto).toHaveBeenCalledTimes(1);
  });
});
