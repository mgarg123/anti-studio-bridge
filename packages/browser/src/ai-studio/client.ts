import type { Page } from 'playwright';
import {
  type AdvancedRunSettings,
  type AppliedBrowserSettings,
  type BrowserHealthStatus,
  type DiscoveredModel,
  type DiscoveredRunSettings,
  type GenerationResult,
  AntiStudioBridgeError,
  type ThinkingLevel,
  type ToolToggles,
  createLogger,
} from '@anti-studio-bridge/shared';
import { ResponseExtractor } from '../extraction/response-extractor.js';
import { AiStudioNavigator, isResumableAiStudioChatUrl } from '../navigation/navigator.js';
import { BrowserSessionManager, type BrowserSessionOptions } from '../session/profile-manager.js';
import { AiStudioSettingsManager } from '../settings/settings-manager.js';
import { PromptSubmitter } from '../submission/prompt-submitter.js';
import { AiStudioModelManager } from './model-manager.js';
import { AI_STUDIO_SELECTORS, findFirstVisibleLocator } from './selectors.js';

export interface SelectorHealthReport {
  overallOk: boolean;
  url: string;
  authState: BrowserHealthStatus['authState'];
  landmarks: Record<string, boolean>;
  checkedAt: string;
}

const logger = createLogger('browser:client');

export interface ExecutePromptRequest {
  taskId: string;
  promptText: string;
  attachments?: string[];
  requestedModel: string | null;
  thinkingLevel: ThinkingLevel | null;
  systemInstructions: string | null;
  tools?: ToolToggles;
  advanced?: AdvancedRunSettings;
  timeoutMs?: number;
  newChat?: boolean;
  targetChatUrl?: string | null;
  threadKey?: string | null;
  signal?: AbortSignal;
}

export interface AiStudioBrowserClient {
  isBusy(): boolean;
  isHeadless(): boolean;
  getIdleTimeoutMs(): number;
  launchForAuth(options?: { forceHeaded?: boolean }): Promise<BrowserHealthStatus>;
  getHealthStatus(): Promise<BrowserHealthStatus>;
  listModels(): Promise<DiscoveredModel[]>;
  verifySelectors(): Promise<SelectorHealthReport>;
  discoverRunSettings(requestedModel?: string): Promise<DiscoveredRunSettings>;
  applySettingsLive(request: {
    requestedModel: string | null;
    thinkingLevel: ThinkingLevel | null;
    systemInstructions: string | null;
    tools?: ToolToggles;
    advanced?: AdvancedRunSettings;
  }): Promise<AppliedBrowserSettings>;
  executePrompt(
    request: ExecutePromptRequest,
    onGenerationStarted?: (selectedModel: string | null) => void,
    onPhaseChange?: (phase: 'THINKING' | 'GENERATING', selectedModel: string | null) => void,
  ): Promise<GenerationResult>;
  close(): Promise<void>;
  disconnect?(): Promise<void>;
}

export class AiStudioClient implements AiStudioBrowserClient {
  private readonly session: BrowserSessionManager;
  private readonly navigator: AiStudioNavigator;
  private readonly modelManager: AiStudioModelManager;
  private readonly settingsManager: AiStudioSettingsManager;
  private readonly submitter: PromptSubmitter;
  private readonly extractor: ResponseExtractor;
  private browserLock: Promise<void> = Promise.resolve();
  private activeOperation: string | null = null;
  private waiterCount = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private suppressIdleClose = false;
  private lastKnownHealth: Pick<
    BrowserHealthStatus,
    'currentUrl' | 'authState' | 'pageState' | 'selectedModel' | 'availableThinkingLevels'
  > | null = null;

  constructor(
    sessionOptions: BrowserSessionOptions,
    aiStudioUrl?: string,
  ) {
    this.session = new BrowserSessionManager(sessionOptions);
    this.navigator = new AiStudioNavigator(aiStudioUrl);
    this.modelManager = new AiStudioModelManager();
    this.settingsManager = new AiStudioSettingsManager();
    this.submitter = new PromptSubmitter();
    this.extractor = new ResponseExtractor();
  }

  public isBusy(): boolean {
    return this.activeOperation !== null;
  }

  public isLaunched(): boolean {
    return this.session.isLaunched();
  }

  public isHeadless(): boolean {
    return this.session.isHeadless();
  }

  public getIdleTimeoutMs(): number {
    return this.session.getIdleTimeoutMs();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer();
    const idleTimeoutMs = this.session.getIdleTimeoutMs();
    if (
      idleTimeoutMs <= 0 ||
      this.suppressIdleClose ||
      this.activeOperation !== null ||
      this.waiterCount > 0 ||
      !this.session.isLaunched()
    ) {
      return;
    }

    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (
        this.activeOperation !== null ||
        this.waiterCount > 0 ||
        this.suppressIdleClose ||
        !this.session.isLaunched()
      ) {
        return;
      }
      logger.info(
        { idleTimeoutMs },
        'Closing idle Chrome browser context to release profile lock',
      );
      void this.session.close().catch((err) => {
        logger.warn({ err }, 'Error closing idle browser context');
      });
    }, idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  /**
   * Serializes all browser tab operations so concurrent MCP calls cannot collide on the active page.
   * Supports aborting cleanly while queued so cancelled tasks fail fast without blocking behind prior work.
   */
  private async withBrowserLock<T>(
    operationName: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before acquiring browser lock.');
    }

    this.waiterCount += 1;
    this.clearIdleTimer();

    let release!: () => void;
    const prev = this.browserLock;
    this.browserLock = new Promise<void>((resolve) => {
      release = resolve;
    });

    let acquired = false;
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => {
            reject(
              new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled while waiting for browser lock.'),
            );
          };
          signal.addEventListener('abort', onAbort, { once: true });
          prev.then(
            () => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            },
            () => {
              signal.removeEventListener('abort', onAbort);
              resolve();
            },
          );
        });
      } else {
        await prev;
      }

      if (signal?.aborted) {
        throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before starting operation.');
      }

      acquired = true;
      this.activeOperation = operationName;
      this.clearIdleTimer();
      logger.debug({ operationName }, 'Acquired browser execution lock');
      return await fn();
    } finally {
      this.waiterCount = Math.max(0, this.waiterCount - 1);
      if (acquired) {
        this.activeOperation = null;
        release();
        logger.debug({ operationName }, 'Released browser execution lock');
      } else {
        // Unblock subsequent waiters once the prior lock holder settles
        prev.then(release, release);
      }
      if (this.waiterCount === 0 && this.activeOperation === null) {
        this.scheduleIdleClose();
      }
    }
  }

  public async launchForAuth(options?: { forceHeaded?: boolean }): Promise<BrowserHealthStatus> {
    return this.withBrowserLock('launchForAuth', async () => {
      const page = await this.session.getPage(
        options?.forceHeaded
          ? { headlessOverride: false, backgroundOverride: false }
          : undefined,
      );
      try {
        await this.navigator.ensurePlayground(page, false);
      } catch {
        // Expected if user is not yet signed in; browser remains open for manual login
      }
      const health = await this.inspectHealthUnsafe();
      this.suppressIdleClose = health.authState !== 'authenticated';
      return health;
    });
  }

  public async getHealthStatus(): Promise<BrowserHealthStatus> {
    if (!this.session.isLaunched()) {
      return {
        browserLaunched: false,
        chromeExecutablePath: this.session.getChromeExecutablePath(),
        profileDir: this.session.getProfileDir(),
        currentUrl: null,
        authState: 'unknown',
        pageState: 'not_launched',
        selectedModel: null,
        availableThinkingLevels: [],
      };
    }

    if (this.activeOperation !== null) {
      const isGenerating = this.activeOperation.startsWith('executePrompt:');
      return {
        browserLaunched: true,
        chromeExecutablePath: this.session.getChromeExecutablePath(),
        profileDir: this.session.getProfileDir(),
        currentUrl: this.lastKnownHealth?.currentUrl ?? null,
        authState: this.lastKnownHealth?.authState ?? 'unknown',
        pageState: isGenerating
          ? 'generating'
          : (this.lastKnownHealth?.pageState ?? 'navigating'),
        selectedModel: this.lastKnownHealth?.selectedModel ?? null,
        availableThinkingLevels: this.lastKnownHealth?.availableThinkingLevels ?? [],
        diagnosticMessage: `Browser is currently busy executing "${this.activeOperation}".`,
      };
    }

    return this.withBrowserLock('getHealthStatus', () => this.inspectHealthUnsafe());
  }

  private async inspectHealthUnsafe(): Promise<BrowserHealthStatus> {
    const profileDir = this.session.getProfileDir();
    const chromeExecutablePath = this.session.getChromeExecutablePath();

    if (!this.session.isLaunched()) {
      return {
        browserLaunched: false,
        chromeExecutablePath,
        profileDir,
        currentUrl: null,
        authState: 'unknown',
        pageState: 'not_launched',
        selectedModel: null,
        availableThinkingLevels: [],
      };
    }

    const page = await this.session.getPage();
    const nav = await this.navigator.inspectState(page);
    const selectedModel =
      nav.authState === 'authenticated'
        ? await this.modelManager.getSelectedModel(page).catch(() => null)
        : null;
    const availableThinkingLevels =
      nav.authState === 'authenticated'
        ? await this.settingsManager.discoverThinkingLevels(page).catch(() => [])
        : [];

    const health: BrowserHealthStatus = {
      browserLaunched: true,
      chromeExecutablePath,
      profileDir,
      currentUrl: nav.url,
      authState: nav.authState,
      pageState: nav.pageState,
      selectedModel,
      availableThinkingLevels,
      ...(nav.diagnosticMessage ? { diagnosticMessage: nav.diagnosticMessage } : {}),
    };
    this.lastKnownHealth = {
      currentUrl: health.currentUrl,
      authState: health.authState,
      pageState: health.pageState,
      selectedModel: health.selectedModel,
      availableThinkingLevels: health.availableThinkingLevels,
    };
    return health;
  }

  public async listModels(): Promise<DiscoveredModel[]> {
    return this.withBrowserLock('listModels', async () => {
      const page = await this.ensurePlaygroundWithRecovery(false);
      return this.modelManager.discoverModels(page);
    });
  }

  /**
   * Non-destructive UI probe checking whether key AI Studio landmarks are visible.
   */
  public async verifySelectors(): Promise<SelectorHealthReport> {
    return this.withBrowserLock('verifySelectors', async () => {
      const page = await this.ensurePlaygroundWithRecovery(false);
      const nav = await this.navigator.inspectState(page);
      const landmarks: Record<string, boolean> = {
        promptInput: (await findFirstVisibleLocator(page, AI_STUDIO_SELECTORS.promptInputCandidates, 600)) !== null,
        runButton: (await findFirstVisibleLocator(page, AI_STUDIO_SELECTORS.runButtonCandidates, 600)) !== null,
        modelSelector: (await findFirstVisibleLocator(page, AI_STUDIO_SELECTORS.modelSelectorCandidates, 600)) !== null,
        thinkingControl: (await findFirstVisibleLocator(page, AI_STUDIO_SELECTORS.thinkingControlCandidates, 600)) !== null,
        systemInstructionsButton: (await findFirstVisibleLocator(page, AI_STUDIO_SELECTORS.systemInstructionsButtonCandidates, 600)) !== null,
        toolsExpand: (await findFirstVisibleLocator(page, AI_STUDIO_SELECTORS.toolsExpandCandidates, 600)) !== null,
        advancedExpand: (await findFirstVisibleLocator(page, AI_STUDIO_SELECTORS.advancedExpandCandidates, 600)) !== null,
      };
      const criticalOk = landmarks['promptInput']! && landmarks['runButton']! && landmarks['modelSelector']!;
      return {
        overallOk: nav.authState === 'authenticated' && criticalOk,
        url: nav.url,
        authState: nav.authState,
        landmarks,
        checkedAt: new Date().toISOString(),
      };
    });
  }

  public async discoverRunSettings(requestedModel?: string): Promise<DiscoveredRunSettings> {
    return this.withBrowserLock('discoverRunSettings', async () => {
      const page = await this.ensurePlaygroundWithRecovery(false);
      let selectedModel = await this.modelManager.getSelectedModel(page);
      if (requestedModel) {
        selectedModel = await this.modelManager.selectModel(page, requestedModel);
      }
      return this.settingsManager.discoverRunSettings(page, selectedModel);
    });
  }

  public async applySettingsLive(request: {
    requestedModel: string | null;
    thinkingLevel: ThinkingLevel | null;
    systemInstructions: string | null;
    tools?: ToolToggles;
    advanced?: AdvancedRunSettings;
  }): Promise<AppliedBrowserSettings> {
    return this.withBrowserLock('applySettingsLive', async () => {
      const page = await this.ensurePlaygroundWithRecovery(false);
      let selectedModel = await this.modelManager.getSelectedModel(page);
      if (request.requestedModel) {
        selectedModel = await this.modelManager.selectModel(page, request.requestedModel);
      }
      return this.settingsManager.applySettings(page, {
        selectedModel,
        thinkingLevel: request.thinkingLevel,
        systemInstructions: request.systemInstructions,
        tools: request.tools,
        advanced: request.advanced,
      });
    });
  }

  public async executePrompt(
    request: ExecutePromptRequest,
    onGenerationStarted?: (selectedModel: string | null) => void,
    onPhaseChange?: (phase: 'THINKING' | 'GENERATING', selectedModel: string | null) => void,
  ): Promise<GenerationResult> {
    if (request.signal?.aborted) {
      throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before starting.');
    }

    return this.withBrowserLock(
      `executePrompt:${request.taskId}`,
      async () => {
        const startedAt = Date.now();
        const page = await this.ensurePlaygroundWithRecovery(
          request.newChat ?? true,
          request.targetChatUrl,
          request.threadKey,
        );
        return this.executeOnPage(page, request, startedAt, onGenerationStarted, onPhaseChange);
      },
      request.signal,
    );
  }

  /**
   * Executes prompt lifecycle directly on a provided Playwright Page (enables deterministic fixture testing).
   */
  public async executeOnPage(
    page: Page,
    request: ExecutePromptRequest,
    startedAt = Date.now(),
    onGenerationStarted?: (selectedModel: string | null) => void,
    onPhaseChange?: (phase: 'THINKING' | 'GENERATING', selectedModel: string | null) => void,
  ): Promise<GenerationResult> {
    if (request.signal?.aborted) {
      throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before execution.');
    }

    let selectedModel: string | null = await this.modelManager.getSelectedModel(page);

    if (request.requestedModel) {
      selectedModel = await this.modelManager.selectModel(page, request.requestedModel);
    }

    const appliedSettings = await this.settingsManager.applySettings(page, {
      thinkingLevel: request.thinkingLevel,
      systemInstructions: request.systemInstructions,
      selectedModel,
      tools: request.tools,
      advanced: request.advanced,
    });

    const tokensBefore = await this.extractor.extractTokenCount(page);
    const submission = await this.submitter.submitPrompt(
      page,
      request.promptText,
      request.signal,
      request.attachments ?? [],
    );
    onGenerationStarted?.(selectedModel);

    const extracted = await this.extractor.waitForCompletionAndExtract(
      page,
      submission.previousTurnCount,
      request.timeoutMs ?? 300_000,
      request.signal,
      (phase) => onPhaseChange?.(phase, selectedModel),
    );

    const tokensAfter = await this.extractor.extractTokenCount(page);
    const tokenDelta =
      tokensAfter !== null
        ? tokensBefore !== null && tokensAfter >= tokensBefore
          ? tokensAfter - tokensBefore
          : tokensAfter
        : null;

    let finalUrl = page.url();
    if (!isResumableAiStudioChatUrl(finalUrl)) {
      finalUrl = await this.tryAutoSavePromptUrl(page, `anti-studio-${request.taskId}`);
    }
    const chatUrl = isResumableAiStudioChatUrl(finalUrl) ? finalUrl : null;

    const durationMs = Date.now() - startedAt;
    logger.info(
      { taskId: request.taskId, selectedModel, durationMs, actualTokens: tokensAfter, tokenDelta, chatUrl },
      'Completed AI Studio execution round trip',
    );

    return {
      taskId: request.taskId,
      modelUsed: selectedModel,
      thinkingLevel: appliedSettings.thinkingLevel,
      responseText: extracted.responseText,
      thinkingText: extracted.thinkingText,
      durationMs,
      appliedSettings,
      extractedAt: new Date().toISOString(),
      actualTokens: tokensAfter,
      tokenDelta,
      chatUrl,
    };
  }

  private async tryAutoSavePromptUrl(page: Page, fallbackTitle?: string): Promise<string> {
    try {
      const driveNudge = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.driveNudgeCandidates,
        400,
      );
      if (driveNudge) {
        return page.url();
      }

      const moreBtn = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.viewMoreActionsCandidates,
        800,
      );
      if (!moreBtn) {
        return page.url();
      }
      await moreBtn.click();

      const saveItem = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.savePromptMenuItemCandidates,
        1000,
      );
      if (!saveItem) {
        await page.keyboard.press('Escape').catch(() => undefined);
        return page.url();
      }

      const disabled = await saveItem.isDisabled().catch(() => false);
      if (disabled) {
        await page.keyboard.press('Escape').catch(() => undefined);
        return page.url();
      }

      await saveItem.click();

      // Clicking "Save prompt" typically opens a Save confirmation modal in AI Studio
      const confirmBtn = await findFirstVisibleLocator(
        page,
        AI_STUDIO_SELECTORS.savePromptDialogConfirmCandidates,
        1500,
      );
      if (confirmBtn) {
        if (fallbackTitle) {
          const titleInput = await findFirstVisibleLocator(
            page,
            AI_STUDIO_SELECTORS.savePromptDialogInputCandidates,
            500,
          );
          if (titleInput) {
            const currentVal = await titleInput.inputValue().catch(() => '');
            if (!currentVal.trim()) {
              await titleInput.fill(fallbackTitle).catch(() => undefined);
            }
          }
        }
        const confirmDisabled = await confirmBtn.isDisabled().catch(() => false);
        if (!confirmDisabled) {
          await confirmBtn.click();
        } else {
          await page.keyboard.press('Escape').catch(() => undefined);
          return page.url();
        }
      }

      await page
        .waitForURL(/\/prompts\/(?!new_chat)/, { timeout: 5000 })
        .catch(() => undefined);
      return page.url();
    } catch (err) {
      logger.debug({ err }, 'Auto-save prompt URL attempt did not redirect; continuing');
      await page.keyboard.press('Escape').catch(() => undefined);
      return page.url();
    }
  }

  /**
   * Attempts pre-submission recovery once if the persistent browser context crashed or closed.
   */
  private async ensurePlaygroundWithRecovery(
    forceNewChat: boolean,
    targetChatUrl?: string | null,
    threadKey?: string | null,
  ): Promise<Page> {
    this.suppressIdleClose = false;
    try {
      const page = threadKey
        ? await this.session.getPageForThread(threadKey)
        : await this.session.getPage();
      await this.navigator.ensurePlayground(page, forceNewChat, targetChatUrl);
      return page;
    } catch (err) {
      if (isRecoverableBrowserCrash(err)) {
        logger.warn({ err }, 'Browser context closed unexpectedly; attempting single recovery launch');
        await this.session.close().catch(() => undefined);
        const page = threadKey
          ? await this.session.getPageForThread(threadKey)
          : await this.session.getPage();
        await this.navigator.ensurePlayground(page, forceNewChat, targetChatUrl);
        return page;
      }
      throw err;
    }
  }

  public async close(): Promise<void> {
    this.clearIdleTimer();
    this.suppressIdleClose = false;
    await this.session.close();
  }

  public async disconnect(): Promise<void> {
    await this.close();
  }
}

function isRecoverableBrowserCrash(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Target page, context or browser has been closed|Browser has been closed|Target closed/i.test(
    msg,
  );
}
