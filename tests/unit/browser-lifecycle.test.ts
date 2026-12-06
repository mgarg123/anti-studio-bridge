import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AiStudioClient,
  BrokerBrowserClient,
  resolveMacAppBundlePath,
  startBrokerDaemon,
} from '@anti-studio-bridge/browser';

describe('AiStudioClient browser lifecycle and idle release', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('closes an idle launched browser automatically after idleTimeoutMs', async () => {
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-idle-profile-'));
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
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-auth-profile-'));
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
    expect(getPageSpy).toHaveBeenCalledWith({
      headlessOverride: false,
      backgroundOverride: false,
    });
    expect(status.authState).toBe('login_required');

    await new Promise((resolve) => setTimeout(resolve, 110));
    expect(closeSpy).not.toHaveBeenCalled();
  });

  it('shares a single broker daemon across concurrent clients over Unix socket', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-broker-unit-'));
    dirs.push(tmpDir);
    const profileDir = path.join(tmpDir, 'profile');
    const socketPath = path.join(tmpDir, 'broker.sock');

    // Before daemon starts, getHealthStatus returns not_launched without spawning
    const coldClient = new BrokerBrowserClient({ profileDir, headless: true }, undefined, socketPath);
    const coldHealth = await coldClient.getHealthStatus();
    expect(coldHealth.browserLaunched).toBe(false);
    expect(coldHealth.pageState).toBe('not_launched');

    const daemon = await startBrokerDaemon({
      sessionOptions: { profileDir, headless: true, idleTimeoutMs: 0 },
      socketPath,
      idleExitMs: 0,
    });

    try {
      const clientA = new BrokerBrowserClient({ profileDir, headless: true }, undefined, socketPath);
      const clientB = new BrokerBrowserClient({ profileDir, headless: true }, undefined, socketPath);

      const [healthA, healthB] = await Promise.all([
        clientA.getHealthStatus(),
        clientB.getHealthStatus(),
      ]);
      expect(healthA.browserLaunched).toBe(false);
      expect(healthB.browserLaunched).toBe(false);
      expect(healthA.profileDir).toBe(profileDir);
    } finally {
      await daemon.close();
    }
  });

  it('resolves macOS .app bundle paths for non-focus open -g Chrome launches', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-app-bundle-'));
    dirs.push(tmpDir);

    const fakeApp = path.join(tmpDir, 'Google Chrome.app');
    const fakeBinDir = path.join(fakeApp, 'Contents', 'MacOS');
    const fakeBin = path.join(fakeBinDir, 'Google Chrome');
    fs.mkdirSync(fakeBinDir, { recursive: true });
    fs.writeFileSync(fakeBin, '', 'utf8');

    expect(resolveMacAppBundlePath(fakeBin)).toBe(fakeApp);
    expect(resolveMacAppBundlePath('/usr/bin/chromium')).toBeNull();
  });
});
