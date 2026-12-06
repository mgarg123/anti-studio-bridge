import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiStudioClient } from '@aistudio-bridge/browser';

describe('AiStudioClient browser lifecycle and idle release', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('closes an idle launched browser automatically after idleTimeoutMs', async () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aistudio-idle-profile-'));
    dirs.push(profileDir);

    const client = new AiStudioClient({
      profileDir,
      headless: true,
      idleTimeoutMs: 60,
    });

    const internalSession = (client as unknown as {
      session: {
        isLaunched: () => boolean;
        getPage: () => Promise<unknown>;
        close: () => Promise<void>;
      };
      navigator: {
        inspectState: () => Promise<{
          url: string;
          authState: string;
          pageState: string;
        }>;
      };
    }).session;

    let launched = true;
    const closeSpy = vi.fn(async () => {
      launched = false;
    });
    vi.spyOn(internalSession, 'isLaunched').mockImplementation(() => launched);
    vi.spyOn(internalSession, 'getPage').mockResolvedValue({} as never);
    vi.spyOn(internalSession, 'close').mockImplementation(closeSpy);

    const internalNavigator = (client as unknown as {
      navigator: {
        inspectState: () => Promise<{
          url: string;
          authState: 'authenticated';
          pageState: 'ready';
        }>;
      };
    }).navigator;
    vi.spyOn(internalNavigator, 'inspectState').mockResolvedValue({
      url: 'https://aistudio.google.com/prompts/new_chat',
      authState: 'authenticated',
      pageState: 'ready',
    });

    const internalModelManager = (client as unknown as {
      modelManager: { getSelectedModel: () => Promise<string | null> };
    }).modelManager;
    vi.spyOn(internalModelManager, 'getSelectedModel').mockResolvedValue('Gemini 4 Hydrogen');

    const internalSettingsManager = (client as unknown as {
      settingsManager: { discoverThinkingLevels: () => Promise<string[]> };
    }).settingsManager;
    vi.spyOn(internalSettingsManager, 'discoverThinkingLevels').mockResolvedValue(['Medium', 'High']);

    const health = await client.getHealthStatus();
    expect(health.authState).toBe('authenticated');
    expect(closeSpy).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 140));
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(launched).toBe(false);
  });

  it('does not auto-close browser during launchForAuth when login is still required', async () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aistudio-auth-profile-'));
    dirs.push(profileDir);

    const client = new AiStudioClient({
      profileDir,
      headless: true,
      idleTimeoutMs: 50,
    });

    const internal = client as unknown as {
      session: {
        isLaunched: () => boolean;
        getPage: (headlessOverride?: boolean) => Promise<unknown>;
        close: () => Promise<void>;
      };
      navigator: {
        ensurePlayground: () => Promise<void>;
        inspectState: () => Promise<{
          url: string;
          authState: 'login_required';
          pageState: 'login_required';
        }>;
      };
    };

    const closeSpy = vi.fn(async () => undefined);
    const getPageSpy = vi.spyOn(internal.session, 'getPage').mockResolvedValue({} as never);
    vi.spyOn(internal.session, 'isLaunched').mockReturnValue(true);
    vi.spyOn(internal.session, 'close').mockImplementation(closeSpy);
    vi.spyOn(internal.navigator, 'ensurePlayground').mockRejectedValue(new Error('login required'));
    vi.spyOn(internal.navigator, 'inspectState').mockResolvedValue({
      url: 'https://accounts.google.com/',
      authState: 'login_required',
      pageState: 'login_required',
    });

    const status = await client.launchForAuth({ forceHeaded: true });
    expect(getPageSpy).toHaveBeenCalledWith(false);
    expect(status.authState).toBe('login_required');

    await new Promise((resolve) => setTimeout(resolve, 110));
    expect(closeSpy).not.toHaveBeenCalled();
  });
});
