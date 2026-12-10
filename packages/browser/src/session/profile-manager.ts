import { execFile } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import {
  DEFAULT_CHROME_CANDIDATES_LINUX,
  DEFAULT_CHROME_CANDIDATES_MACOS,
  getWindowsChromeCandidates,
  AntiStudioBridgeError,
  createLogger,
  ensureDirExists,
} from '@anti-studio-bridge/shared';

const execFileAsync = promisify(execFile);
const logger = createLogger('browser:profile');

export interface BrowserSessionOptions {
  profileDir: string;
  chromeExecutablePath?: string | null;
  headless?: boolean;
  background?: boolean;
  idleTimeoutMs?: number;
  lockWaitTimeoutMs?: number;
  navigationTimeoutMs?: number;
  actionTimeoutMs?: number;
}

export interface BrowserLaunchOverrides {
  headlessOverride?: boolean;
  backgroundOverride?: boolean;
}

export function getPlatformChromeCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  if (platform === 'win32') {
    return getWindowsChromeCandidates(env);
  }
  if (platform === 'darwin') {
    return DEFAULT_CHROME_CANDIDATES_MACOS;
  }
  return DEFAULT_CHROME_CANDIDATES_LINUX;
}

export function resolveChromeExecutable(preferredPath?: string | null): string | null {
  const candidates = [
    process.env['ANTI_STUDIO_CHROME_PATH'],
    preferredPath,
    ...getPlatformChromeCandidates(),
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export class BrowserSessionManager {
  private cdpBrowser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private readonly threadPages = new Map<string, Page>();
  private resolvedChromePath: string | null = null;
  private activeHeadless: boolean | null = null;

  constructor(private readonly options: BrowserSessionOptions) {}

  public isLaunched(): boolean {
    return this.context !== null;
  }

  public isHeadless(): boolean {
    return this.activeHeadless ?? (this.options.headless ?? false);
  }

  public getIdleTimeoutMs(): number {
    return this.options.idleTimeoutMs ?? 120_000;
  }

  public getProfileDir(): string {
    return this.options.profileDir;
  }

  public getChromeExecutablePath(): string | null {
    return this.resolvedChromePath ?? resolveChromeExecutable(this.options.chromeExecutablePath);
  }

  public async getPage(overrides?: boolean | BrowserLaunchOverrides): Promise<Page> {
    const normalized = normalizeLaunchOverrides(overrides);
    const desiredHeadless = normalized.headlessOverride ?? (this.options.headless ?? false);
    if (this.context && this.activeHeadless !== null && this.activeHeadless !== desiredHeadless) {
      logger.info(
        { previousHeadless: this.activeHeadless, desiredHeadless },
        'Relaunching browser context to switch headless mode',
      );
      await this.close();
    }

    if (this.page && !this.page.isClosed()) {
      return this.page;
    }

    if (!this.context) {
      await this.launch(normalized);
    }

    const ctx = this.context;
    if (!ctx) {
      throw new AntiStudioBridgeError(
        'BROWSER_NOT_AVAILABLE',
        'Failed to initialize persistent Chrome context',
      );
    }

    const existingPages = ctx.pages().filter((p) => !p.isClosed());
    this.page = existingPages[0] ?? (await ctx.newPage());
    this.configurePageTimeouts(this.page);
    return this.page;
  }

  public async getPageForThread(threadKey: string): Promise<Page> {
    const existing = this.threadPages.get(threadKey);
    if (existing && !existing.isClosed()) {
      return existing;
    }

    const basePage = await this.getPage();
    if (this.threadPages.size === 0) {
      this.threadPages.set(threadKey, basePage);
      return basePage;
    }

    const ctx = this.context;
    if (!ctx) {
      return basePage;
    }
    const tab = await ctx.newPage();
    this.configurePageTimeouts(tab);
    this.threadPages.set(threadKey, tab);
    return tab;
  }

  public async launch(overrides?: boolean | BrowserLaunchOverrides): Promise<BrowserContext> {
    const normalized = normalizeLaunchOverrides(overrides);
    const headless = normalized.headlessOverride ?? (this.options.headless ?? false);
    const background =
      normalized.backgroundOverride ??
      this.options.background ??
      resolveDefaultBackgroundLaunch();

    if (this.context) {
      if (this.activeHeadless === headless) {
        return this.context;
      }
      await this.close();
    }

    ensureDirExists(this.options.profileDir);
    await waitForProfileLockRelease(
      this.options.profileDir,
      this.options.lockWaitTimeoutMs ?? 3_000,
    );
    const chromePath = resolveChromeExecutable(this.options.chromeExecutablePath);
    this.resolvedChromePath = chromePath;

    logger.info(
      {
        profileDir: this.options.profileDir,
        chromePath: chromePath ?? 'playwright-bundled-chromium',
        headless,
        background: !headless && background,
      },
      'Launching persistent Chrome context',
    );

    const launchArgs = [
      '--disable-blink-features=AutomationControlled',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1440,900',
    ];

    try {
      // On macOS, launch headed Chrome via `open -g -n` + CDP so macOS does not steal window focus
      const appBundle =
        !headless && background && process.platform === 'darwin' && chromePath
          ? resolveMacAppBundlePath(chromePath)
          : null;

      if (appBundle) {
        try {
          const { browser, context } = await launchMacBackgroundChromeAndConnect({
            appBundlePath: appBundle,
            profileDir: this.options.profileDir,
            args: launchArgs,
          });
          this.cdpBrowser = browser;
          this.context = context;
          this.activeHeadless = false;

          const clearRefs = () => {
            logger.info('Persistent background Chrome session closed');
            this.cdpBrowser = null;
            this.context = null;
            this.page = null;
            this.activeHeadless = null;
          };
          context.on('close', clearRefs);
          browser.on('disconnected', clearRefs);

          const pages = context.pages().filter((p) => !p.isClosed());
          this.page = pages[0] ?? (await context.newPage());
          this.configurePageTimeouts(this.page);
          return context;
        } catch (bgErr) {
          logger.warn(
            { err: bgErr },
            'Background macOS open -g launch failed; falling back to direct Playwright launch',
          );
        }
      }

      this.context = await chromium.launchPersistentContext(this.options.profileDir, {
        ...(chromePath ? { executablePath: chromePath } : {}),
        headless,
        chromiumSandbox: true,
        // Use real native window viewport in headed mode so full-height apps scroll properly
        viewport: headless ? { width: 1440, height: 900 } : null,
        args: launchArgs,
      });
      this.activeHeadless = headless;

      this.context.on('close', () => {
        logger.info('Persistent browser context closed');
        this.cdpBrowser = null;
        this.context = null;
        this.page = null;
        this.threadPages.clear();
        this.activeHeadless = null;
      });

      const pages = this.context.pages();
      this.page = pages[0] ?? (await this.context.newPage());
      this.configurePageTimeouts(this.page);

      if (!headless && background) {
        await minimizeWindowBestEffort(this.context, this.page);
      }

      return this.context;
    } catch (err) {
      this.cdpBrowser = null;
      this.activeHeadless = null;
      const msg = err instanceof Error ? err.message : String(err);
      const isProfileLocked =
        msg.includes('ProcessSingleton') ||
        msg.includes('SingletonLock') ||
        /Failed to create.*Singleton/i.test(msg) ||
        /profile.*already in use/i.test(msg) ||
        /user data dir.*in use/i.test(msg);

      throw new AntiStudioBridgeError(
        'BROWSER_NOT_AVAILABLE',
        isProfileLocked
          ? `Chrome profile directory is already in use: ${this.options.profileDir}`
          : `Failed to launch Chrome persistent context: ${msg}`,
        {
          cause: err,
          remediation: isProfileLocked
            ? 'Close any other running Anti-Studio Bridge Chrome window using this profile and retry.'
            : 'Verify Google Chrome is installed or set ANTI_STUDIO_CHROME_PATH to a valid Chrome binary.',
        },
      );
    }
  }

  public async close(): Promise<void> {
    if (this.cdpBrowser) {
      const browser = this.cdpBrowser;
      this.cdpBrowser = null;
      this.context = null;
      this.page = null;
      this.threadPages.clear();
      this.activeHeadless = null;
      try {
        const cdp = await browser.newBrowserCDPSession();
        await cdp.send('Browser.close').catch(() => undefined);
      } catch {
        // Browser may already be closing
      } finally {
        await browser.close().catch(() => undefined);
      }
      return;
    }

    if (this.context) {
      try {
        await this.context.close();
      } finally {
        this.context = null;
        this.page = null;
        this.threadPages.clear();
        this.activeHeadless = null;
      }
    }
  }

  private configurePageTimeouts(page: Page): void {
    page.setDefaultNavigationTimeout(this.options.navigationTimeoutMs ?? 45_000);
    page.setDefaultTimeout(this.options.actionTimeoutMs ?? 15_000);
  }
}

async function waitForProfileLockRelease(
  profileDir: string,
  waitTimeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + Math.max(0, waitTimeoutMs);
  while (true) {
    try {
      assertProfileNotLockedByLiveProcess(profileDir);
      return;
    } catch (err) {
      if (Date.now() >= deadline) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

function assertProfileNotLockedByLiveProcess(profileDir: string): void {
  const singletonLock = path.join(profileDir, 'SingletonLock');
  try {
    fs.lstatSync(singletonLock);
  } catch {
    return;
  }

  let target: string;
  try {
    target = fs.readlinkSync(singletonLock);
  } catch {
    return;
  }

  const lastDash = target.lastIndexOf('-');
  if (lastDash <= 0) {
    return;
  }
  const lockHost = target.slice(0, lastDash);
  const pid = Number(target.slice(lastDash + 1));
  if (lockHost !== os.hostname() || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) {
    return;
  }

  try {
    process.kill(pid, 0);
    throw new AntiStudioBridgeError(
      'BROWSER_NOT_AVAILABLE',
      `Chrome profile "${profileDir}" is currently locked by active process PID ${pid}.`,
      {
        details: { profileDir, lockHost, pid },
        remediation:
          'Close the other Chrome or Anti-Studio Bridge MCP/CLI process holding this profile, or use the already-running Antigravity MCP server.',
      },
    );
  } catch (err) {
    if (err instanceof AntiStudioBridgeError) {
      throw err;
    }
    // ESRCH means PID no longer exists (stale SingletonLock left by a prior crash)
  }
}

function normalizeLaunchOverrides(
  overrides?: boolean | BrowserLaunchOverrides,
): BrowserLaunchOverrides {
  if (typeof overrides === 'boolean') {
    return { headlessOverride: overrides };
  }
  return overrides ?? {};
}

function resolveDefaultBackgroundLaunch(): boolean {
  const raw = process.env['ANTI_STUDIO_BACKGROUND_LAUNCH'];
  if (raw === undefined) {
    return true;
  }
  return !['false', '0', 'no'].includes(raw.trim().toLowerCase());
}

export function resolveMacAppBundlePath(chromeExecutablePath: string): string | null {
  const normalized = path.resolve(chromeExecutablePath);
  const marker = '.app/Contents/MacOS/';
  const idx = normalized.indexOf(marker);
  if (idx === -1) {
    return null;
  }
  const bundlePath = normalized.slice(0, idx + 4);
  return fs.existsSync(bundlePath) ? bundlePath : null;
}

async function findFreeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        srv.close();
        reject(new Error('Failed to allocate ephemeral port'));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function launchMacBackgroundChromeAndConnect(options: {
  appBundlePath: string;
  profileDir: string;
  args: string[];
}): Promise<{ browser: Browser; context: BrowserContext }> {
  const port = await findFreeLocalPort();
  const chromeArgs = [
    `--user-data-dir=${options.profileDir}`,
    `--remote-debugging-port=${port}`,
    '--remote-debugging-address=127.0.0.1',
    ...options.args,
  ];

  // `-g` launches without bringing Chrome to the foreground; `-n` isolates from personal Chrome
  await execFileAsync('open', ['-g', '-n', '-a', options.appBundlePath, '--args', ...chromeArgs]);

  const endpoint = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 8_000;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const browser = await chromium.connectOverCDP(endpoint);
      const context = browser.contexts()[0] ?? (await browser.newContext({ viewport: null }));
      return { browser, context };
    } catch (err) {
      lastErr = err;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  throw lastErr ?? new Error('Timed out connecting to background Chrome CDP endpoint');
}

async function minimizeWindowBestEffort(context: BrowserContext, page: Page): Promise<void> {
  try {
    const cdp = await context.newCDPSession(page);
    const { windowId } = (await cdp.send('Browser.getWindowForTarget')) as { windowId: number };
    await cdp.send('Browser.setWindowBounds', {
      windowId,
      bounds: { windowState: 'minimized' },
    });
    await cdp.detach().catch(() => undefined);
  } catch {
    // Non-fatal if platform/headless does not support window minimization
  }
}
