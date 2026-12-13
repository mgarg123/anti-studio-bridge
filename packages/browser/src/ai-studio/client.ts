import crypto from 'node:crypto';
import type { Page } from 'playwright';
import {
  AI_STUDIO_PLAYGROUND_URL,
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
import {
  ResponseExtractor,
  attachRateLimitResponseObserver,
  ensureClipboardSpyInstalled,
} from '../extraction/response-extractor.js';
import { AiStudioNavigator, isResumableAiStudioChatUrl } from '../navigation/navigator.js';
import { BrowserSessionManager, type BrowserSessionOptions } from '../session/profile-manager.js';
import { AiStudioSettingsManager } from '../settings/settings-manager.js';
import { PromptSubmitter } from '../submission/prompt-submitter.js';
import { AiStudioModelManager } from './model-manager.js';
import { AI_STUDIO_SELECTORS, findFirstVisibleLocator } from './selectors.js';

export interface AppliedSettingsFingerprint {
  urlKey: string;
  selectedModel: string | null;
  thinkingLevel: ThinkingLevel | null;
  systemInstructionsHash: string | null;
  toolsSignature: string;
  advancedSignature: string;
}

interface TabSettingsCacheEntry {
  requestedModel: string | null;
  fingerprint: AppliedSettingsFingerprint;
  appliedSettings: AppliedBrowserSettings;
}

const MAX_CONTEXT_TABS_FOR_STANDBY = 4;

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
  referenceUrls?: string[];
  requestedModel: string | null;
  thinkingLevel: ThinkingLevel | null;
  systemInstructions: string | null;
  tools?: ToolToggles;
  advanced?: AdvancedRunSettings;
  timeoutMs?: number;
  newChat?: boolean;
  forceReload?: boolean;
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
  private readonly playgroundUrl: string;
  private tabSettingsCache = new WeakMap<Page, TabSettingsCacheEntry>();
  private readonly claimedThreadPages = new Map<string, Page>();
  private standbyPage: Page | null = null;
  private warmingStandby: Promise<void> | null = null;
  private lastKnownHealth: Pick<
    BrowserHealthStatus,
    'currentUrl' | 'authState' | 'pageState' | 'selectedModel' | 'availableThinkingLevels'
  > | null = null;

  constructor(
    sessionOptions: BrowserSessionOptions,
    aiStudioUrl?: string,
  ) {
    this.playgroundUrl = aiStudioUrl ?? AI_STUDIO_PLAYGROUND_URL;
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
      this.resetTabCaches();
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
        const selection = await this.modelManager.selectModelWithDetails(page, requestedModel);
        selectedModel = selection.selectedModel;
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
      let modelWarning: string | undefined;
      const urlKey = normalizeTabUrlKey(page.url());
      if (request.requestedModel) {
        const selection = await this.modelManager.selectModelWithDetails(page, request.requestedModel);
        selectedModel = selection.selectedModel;
        modelWarning = selection.warning;
      }
      const applied = await this.settingsManager.applySettings(page, {
        selectedModel,
        thinkingLevel: request.thinkingLevel,
        systemInstructions: request.systemInstructions,
        tools: request.tools,
        advanced: request.advanced,
      });
      if (modelWarning) {
        applied.warnings = [modelWarning, ...applied.warnings];
      }
      this.tabSettingsCache.set(page, {
        requestedModel: request.requestedModel,
        fingerprint: computeSettingsFingerprint({
          urlKey,
          selectedModel,
          thinkingLevel: request.thinkingLevel,
          systemInstructions: request.systemInstructions,
          tools: request.tools,
          advanced: request.advanced,
        }),
        appliedSettings: cloneAppliedSettings(applied),
      });
      return applied;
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
          request.forceReload ?? false,
        );
        const result = await this.executeOnPage(
          page,
          request,
          startedAt,
          onGenerationStarted,
          onPhaseChange,
        );
        if (
          process.env.ANTI_STUDIO_WARM_STANDBY === '1' &&
          page.url().startsWith('https://aistudio.google.com') &&
          !this.suppressIdleClose
        ) {
          void this.warmStandbyTab(page).catch(() => undefined);
        }
        return result;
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

    const urlKey = normalizeTabUrlKey(page.url());
    const cached = request.newChat === true ? undefined : this.tabSettingsCache.get(page);
    let selectedModel: string | null = await this.modelManager.getSelectedModel(page);
    let modelWarning: string | undefined;

    if (request.requestedModel) {
      const canReuseCachedModel =
        Boolean(cached) &&
        cached!.fingerprint.urlKey === urlKey &&
        cached!.requestedModel === request.requestedModel &&
        selectedModel !== null &&
        selectedModel.trim().toLowerCase() === (cached!.fingerprint.selectedModel ?? '').toLowerCase();
      if (!canReuseCachedModel) {
        const selection = await this.modelManager.selectModelWithDetails(page, request.requestedModel);
        selectedModel = selection.selectedModel;
        modelWarning = selection.warning;
      }
    }

    const referenceUrls = (request.referenceUrls ?? [])
      .map((u) => u.trim())
      .filter((u) => u.length > 0);
    const effectiveTools: ToolToggles | undefined =
      referenceUrls.length > 0
        ? { ...(request.tools ?? {}), urlContext: true }
        : request.tools;
    let effectivePromptText = request.promptText;
    if (referenceUrls.length > 0) {
      const missingUrls = referenceUrls.filter((u) => !effectivePromptText.includes(u));
      if (missingUrls.length > 0) {
        const urlSection = ['## Reference URLs', ...missingUrls.map((u) => `- ${u}`)].join('\n');
        effectivePromptText =
          effectivePromptText.trim().length > 0 ? `${effectivePromptText}\n\n${urlSection}` : urlSection;
      }
    }

    const desiredFingerprint = computeSettingsFingerprint({
      urlKey,
      selectedModel,
      thinkingLevel: request.thinkingLevel,
      systemInstructions: request.systemInstructions,
      tools: effectiveTools,
      advanced: request.advanced,
    });

    let appliedSettings: AppliedBrowserSettings;
    if (cached && areSettingsFingerprintsEqual(cached.fingerprint, desiredFingerprint)) {
      logger.debug(
        { taskId: request.taskId, urlKey, selectedModel },
        'Tab settings unchanged; skipping Run Settings & System Instructions drawers',
      );
      appliedSettings = cloneAppliedSettings(cached.appliedSettings);
      appliedSettings.warnings = [];
    } else {
      appliedSettings = await this.settingsManager.applySettings(page, {
        thinkingLevel: request.thinkingLevel,
        systemInstructions: request.systemInstructions,
        selectedModel,
        tools: effectiveTools,
        advanced: request.advanced,
      });
      this.tabSettingsCache.set(page, {
        requestedModel: request.requestedModel,
        fingerprint: desiredFingerprint,
        appliedSettings: cloneAppliedSettings(appliedSettings),
      });
    }
    if (modelWarning) {
      appliedSettings.warnings = [modelWarning, ...appliedSettings.warnings];
    }

    await ensureClipboardSpyInstalled(page);
    const tokensBefore = await this.extractor.extractTokenCount(page);
    const rateLimitObserver = attachRateLimitResponseObserver(page);
    let extracted: Awaited<ReturnType<ResponseExtractor['waitForCompletionAndExtract']>>;
    try {
      const submission = await this.submitter.submitPrompt(
        page,
        effectivePromptText,
        request.signal,
        request.attachments ?? [],
      );
      onGenerationStarted?.(selectedModel);

      extracted = await this.extractor.waitForCompletionAndExtract(
        page,
        submission.previousTurnCount,
        request.timeoutMs ?? 300_000,
        request.signal,
        (phase) => onPhaseChange?.(phase, selectedModel),
        rateLimitObserver.state,
      );
    } catch (err) {
      if (rateLimitObserver.state.error) {
        throw rateLimitObserver.state.error;
      }
      throw err;
    } finally {
      rateLimitObserver.dispose();
    }

    if (extracted.extractionSource) {
      appliedSettings.extractionSource = extracted.extractionSource;
    }

    if (extracted.finishReason === 'SAFETY' || extracted.finishReason === 'RECITATION') {
      const reasonWarning = `AI Studio stopped generation early (${extracted.finishReason})${
        extracted.finishReasonBanner ? `: ${extracted.finishReasonBanner}` : ''
      }.`;
      appliedSettings.warnings = [...appliedSettings.warnings, reasonWarning];
    }

    const tokensAfter = await this.extractor.waitForUpdatedTokenCount(page, tokensBefore);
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

    // Keep the settings cache bound to the post-save thread URL so follow-up pull rounds hit cache
    const savedCache = this.tabSettingsCache.get(page);
    if (savedCache) {
      const finalUrlKey = normalizeTabUrlKey(finalUrl);
      if (finalUrlKey !== savedCache.fingerprint.urlKey) {
        savedCache.fingerprint = { ...savedCache.fingerprint, urlKey: finalUrlKey };
      }
    }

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
      ...(extracted.finishReason ? { finishReason: extracted.finishReason } : {}),
      ...(extracted.extractionSource ? { extractionSource: extracted.extractionSource } : {}),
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

  public invalidateTabSettingsCache(page?: Page): void {
    if (page) {
      this.tabSettingsCache.delete(page);
    } else {
      this.tabSettingsCache = new WeakMap<Page, TabSettingsCacheEntry>();
    }
  }

  /**
   * Pre-warms a single idle `/prompts/new_chat` standby tab in the active browser context
   * so the next fresh task avoids cold navigation latency.
   */
  public async warmStandbyTab(referencePage?: Page): Promise<boolean> {
    if (this.standbyPage && !this.standbyPage.isClosed()) {
      return true;
    }
    if (this.warmingStandby) {
      await this.warmingStandby;
      return Boolean(this.standbyPage && !this.standbyPage.isClosed());
    }

    const run = (async () => {
      try {
        const ctx =
          referencePage && typeof referencePage.context === 'function'
            ? referencePage.context()
            : null;
        if (!ctx || typeof ctx.newPage !== 'function') {
          return;
        }
        const existingPages = typeof ctx.pages === 'function' ? ctx.pages() : [];
        if (existingPages.length >= MAX_CONTEXT_TABS_FOR_STANDBY) {
          return;
        }
        const standby = await ctx.newPage();
        standby.once('close', () => {
          if (this.standbyPage === standby) {
            this.standbyPage = null;
          }
        });
        await standby.goto(this.playgroundUrl, { waitUntil: 'domcontentloaded' });
        await ensureClipboardSpyInstalled(standby);
        if (!standby.isClosed()) {
          this.standbyPage = standby;
          logger.debug({ url: standby.url() }, 'Pre-warmed standby AI Studio new_chat tab');
        }
      } catch (err) {
        logger.debug({ err }, 'Best-effort warm standby tab creation skipped');
      } finally {
        this.warmingStandby = null;
      }
    })();

    this.warmingStandby = run;
    await run;
    return Boolean(this.standbyPage && !this.standbyPage.isClosed());
  }

  private takeWarmStandbyPage(): Page | null {
    const candidate = this.standbyPage;
    this.standbyPage = null;
    if (!candidate || candidate.isClosed()) {
      return null;
    }
    return candidate;
  }

  private resetTabCaches(): void {
    this.tabSettingsCache = new WeakMap<Page, TabSettingsCacheEntry>();
    this.claimedThreadPages.clear();
    this.standbyPage = null;
    this.warmingStandby = null;
  }

  /**
   * Attempts pre-submission recovery once if the persistent browser context crashed or closed.
   */
  private async ensurePlaygroundWithRecovery(
    forceNewChat: boolean,
    targetChatUrl?: string | null,
    threadKey?: string | null,
    forceReload = false,
  ): Promise<Page> {
    this.suppressIdleClose = false;
    try {
      let page: Page | null = null;
      if (forceNewChat && !targetChatUrl && !forceReload) {
        page = this.takeWarmStandbyPage();
        if (page && threadKey) {
          const claimed = page;
          this.claimedThreadPages.set(threadKey, claimed);
          claimed.once('close', () => {
            if (this.claimedThreadPages.get(threadKey) === claimed) {
              this.claimedThreadPages.delete(threadKey);
            }
          });
        }
      } else if (threadKey) {
        const claimed = this.claimedThreadPages.get(threadKey);
        if (claimed && !claimed.isClosed()) {
          page = claimed;
        }
      }

      if (!page) {
        page = threadKey
          ? await this.session.getPageForThread(threadKey)
          : await this.session.getPage();
      }
      if (forceNewChat || forceReload) {
        this.tabSettingsCache.delete(page);
      }
      await this.navigator.ensurePlayground(page, forceNewChat, targetChatUrl, forceReload);
      return page;
    } catch (err) {
      if (isRecoverableBrowserCrash(err)) {
        logger.warn({ err }, 'Browser context closed unexpectedly; attempting single recovery launch');
        this.resetTabCaches();
        await this.session.close().catch(() => undefined);
        const page = threadKey
          ? await this.session.getPageForThread(threadKey)
          : await this.session.getPage();
        await this.navigator.ensurePlayground(page, forceNewChat, targetChatUrl, forceReload);
        return page;
      }
      throw err;
    }
  }

  public async close(): Promise<void> {
    this.clearIdleTimer();
    this.suppressIdleClose = false;
    this.resetTabCaches();
    await this.session.close();
  }

  public async disconnect(): Promise<void> {
    await this.close();
  }
}

export function normalizeTabUrlKey(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return rawUrl.split('?')[0] ?? rawUrl;
  }
}

function canonicalizeForSignature(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((v) => canonicalizeForSignature(v));
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    const out: Record<string, unknown> = {};
    for (const [k, v] of entries) {
      out[k] = canonicalizeForSignature(v);
    }
    return out;
  }
  return value;
}

export function computeSettingsFingerprint(params: {
  urlKey: string;
  selectedModel: string | null;
  thinkingLevel: ThinkingLevel | null;
  systemInstructions: string | null;
  tools?: ToolToggles;
  advanced?: AdvancedRunSettings;
}): AppliedSettingsFingerprint {
  const normalizedSys = params.systemInstructions?.trim() ?? '';
  const systemInstructionsHash =
    normalizedSys.length > 0
      ? crypto.createHash('sha256').update(normalizedSys).digest('hex')
      : null;
  return {
    urlKey: normalizeTabUrlKey(params.urlKey),
    selectedModel: params.selectedModel ? params.selectedModel.trim().toLowerCase() : null,
    thinkingLevel: params.thinkingLevel ?? null,
    systemInstructionsHash,
    toolsSignature: JSON.stringify(canonicalizeForSignature(params.tools ?? {})),
    advancedSignature: JSON.stringify(canonicalizeForSignature(params.advanced ?? {})),
  };
}

export function areSettingsFingerprintsEqual(
  a: AppliedSettingsFingerprint,
  b: AppliedSettingsFingerprint,
): boolean {
  return (
    a.urlKey === b.urlKey &&
    a.selectedModel === b.selectedModel &&
    a.thinkingLevel === b.thinkingLevel &&
    a.systemInstructionsHash === b.systemInstructionsHash &&
    a.toolsSignature === b.toolsSignature &&
    a.advancedSignature === b.advancedSignature
  );
}

function cloneAppliedSettings(settings: AppliedBrowserSettings): AppliedBrowserSettings {
  return {
    ...settings,
    availableThinkingLevels: [...settings.availableThinkingLevels],
    toolsApplied: { ...settings.toolsApplied },
    advancedApplied: {
      ...settings.advancedApplied,
      ...(settings.advancedApplied.stopSequences
        ? { stopSequences: [...settings.advancedApplied.stopSequences] }
        : {}),
    },
    warnings: [...settings.warnings],
  };
}

function isRecoverableBrowserCrash(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Target page, context or browser has been closed|Browser has been closed|Target closed/i.test(
    msg,
  );
}
