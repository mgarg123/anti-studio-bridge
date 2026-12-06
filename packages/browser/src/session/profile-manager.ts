import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import {
  DEFAULT_CHROME_CANDIDATES_MACOS,
  AiStudioBridgeError,
  createLogger,
  ensureDirExists,
} from '@aistudio-bridge/shared';

const logger = createLogger('browser:profile');

export interface BrowserSessionOptions {
  profileDir: string;
  chromeExecutablePath?: string;
  headless?: boolean;
  idleTimeoutMs?: number;
  lockWaitTimeoutMs?: number;
  navigationTimeoutMs?: number;
  actionTimeoutMs?: number;
}

export function resolveChromeExecutable(preferredPath?: string): string | null {
  const candidates = [
    preferredPath,
    process.env['AISTUDIO_CHROME_PATH'],
    ...DEFAULT_CHROME_CANDIDATES_MACOS,
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export class BrowserSessionManager {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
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

  public async getPage(headlessOverride?: boolean): Promise<Page> {
    const desiredHeadless = headlessOverride ?? (this.options.headless ?? false);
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
      await this.launch(headlessOverride);
    }

    const ctx = this.context;
    if (!ctx) {
      throw new AiStudioBridgeError(
        'BROWSER_NOT_AVAILABLE',
        'Failed to initialize persistent Chrome context',
      );
    }

    const existingPages = ctx.pages().filter((p) => !p.isClosed());
    this.page = existingPages[0] ?? (await ctx.newPage());
    this.configurePageTimeouts(this.page);
    return this.page;
  }

  public async launch(headlessOverride?: boolean): Promise<BrowserContext> {
    const headless = headlessOverride ?? (this.options.headless ?? false);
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
      },
      'Launching persistent Chrome context',
    );

    try {
      this.context = await chromium.launchPersistentContext(this.options.profileDir, {
        ...(chromePath ? { executablePath: chromePath } : {}),
        headless,
        chromiumSandbox: true,
        viewport: { width: 1440, height: 900 },
        args: [
          '--disable-blink-features=AutomationControlled',
          '--no-first-run',
          '--no-default-browser-check',
          '--window-size=1440,900',
        ],
      });
      this.activeHeadless = headless;

      this.context.on('close', () => {
        logger.info('Persistent browser context closed');
        this.context = null;
        this.page = null;
        this.activeHeadless = null;
      });

      const pages = this.context.pages();
      this.page = pages[0] ?? (await this.context.newPage());
      this.configurePageTimeouts(this.page);
      return this.context;
    } catch (err) {
      this.activeHeadless = null;
      const msg = err instanceof Error ? err.message : String(err);
      const isProfileLocked =
        msg.includes('ProcessSingleton') ||
        msg.includes('SingletonLock') ||
        msg.includes('lock') ||
        msg.includes('already in use');

      throw new AiStudioBridgeError(
        'BROWSER_NOT_AVAILABLE',
        isProfileLocked
          ? `Chrome profile directory is already in use: ${this.options.profileDir}`
          : `Failed to launch Chrome persistent context: ${msg}`,
        {
          cause: err,
          remediation: isProfileLocked
            ? 'Close any other running AIStudio Bridge Chrome window using this profile and retry.'
            : 'Verify Google Chrome is installed or set AISTUDIO_CHROME_PATH to a valid Chrome binary.',
        },
      );
    }
  }

  public async close(): Promise<void> {
    if (this.context) {
      try {
        await this.context.close();
      } finally {
        this.context = null;
        this.page = null;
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
    throw new AiStudioBridgeError(
      'BROWSER_NOT_AVAILABLE',
      `Chrome profile "${profileDir}" is currently locked by active process PID ${pid}.`,
      {
        details: { profileDir, lockHost, pid },
        remediation:
          'Close the other Chrome or AIStudio Bridge MCP/CLI process holding this profile, or use the already-running Antigravity MCP server.',
      },
    );
  } catch (err) {
    if (err instanceof AiStudioBridgeError) {
      throw err;
    }
    // ESRCH means PID no longer exists (stale SingletonLock left by a prior crash)
  }
}
