import fs from 'node:fs';
import path from 'node:path';
import { ContextResolver } from '@anti-studio-bridge/context-engine';
import {
  type AdvancedRunSettings,
  type GenerationResult,
  type TaskRecord,
  type ThinkingLevel,
  type ToolToggles,
  AntiStudioBridgeError,
  toAntiStudioBridgeError,
} from '@anti-studio-bridge/shared';
import {
  buildPullProtocolPreamble,
  formatInvalidPullCorrectionPrompt,
  formatPullResponsePrompt,
  parseContextPullRequest,
} from '../protocol/context-request.js';
import {
  buildContinuationPrompt,
  detectOutputTruncation,
  stitchContinuationChunks,
} from '../protocol/continuation.js';
import {
  DEFAULT_CONTEXT_UPLOAD_THRESHOLD_TOKENS,
  type TaskArtifactStore,
} from '../store/artifacts.js';
import type { SettingsStore } from '../store/settings-store.js';
import type { TaskStore } from '../store/sqlite.js';
import { buildFileUploadCoverPrompt, type TaskManager } from './task-lifecycle.js';

export interface PromptExecutionRequest {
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

export interface PromptExecutorClient {
  executePrompt(
    request: PromptExecutionRequest,
    onGenerationStarted?: (selectedModel: string | null) => void,
    onPhaseChange?: (phase: 'THINKING' | 'GENERATING', selectedModel: string | null) => void,
  ): Promise<GenerationResult>;
}

export interface ContextRoundAuditEntry {
  round: number;
  reason: string;
  requestedCount: number;
  fulfilledCount: number;
  deduplicatedCount: number;
  deniedCount: number;
  droppedOverflowCount?: number;
  estimatedTokens: number;
  durationMs: number;
  error?: string;
  timestamp: string;
}

export interface TaskOrchestrationInput {
  taskId: string;
  browserClient: PromptExecutorClient;
  continueSession?: boolean;
  chatUrl?: string | null;
  timeoutMs?: number;
  maxPullRounds?: number | null;
  maxRoundTokens?: number;
  maxTotalPullTokens?: number | null;
  maxContinuationTurns?: number;
  maxTransientRetries?: number;
  transientRetryBaseDelayMs?: number;
  contextUploadThresholdTokens?: number;
  exploreFirst?: boolean;
  signal?: AbortSignal;
  onProgress?: (progress: number, total: number, message: string) => void;
}

export interface TaskOrchestrationResult {
  task: TaskRecord;
  result: GenerationResult;
  pullRounds: number;
  roundsAudit: ContextRoundAuditEntry[];
  roundsArtifactPath: string | null;
}

const DEFAULT_MAX_ROUND_TOKENS = 20_000;
const DEFAULT_MAX_CONTINUATION_TURNS = 2;
const DEFAULT_MAX_TRANSIENT_RETRIES = 2;
const DEFAULT_TRANSIENT_RETRY_BASE_DELAY_MS = 2_000;
const MAX_CONSECUTIVE_INVALID_PULLS = 2;
const MAX_LEDGER_SNAPSHOT_BYTES = 128 * 1024;

export class TaskOrchestrator {
  private readonly contextResolver = new ContextResolver();

  constructor(
    private readonly taskStore: TaskStore,
    private readonly artifactStore: TaskArtifactStore,
    private readonly settingsStore: SettingsStore,
    private readonly taskManager: TaskManager,
    private readonly configDir?: string,
  ) {}

  public async executeTask(input: TaskOrchestrationInput): Promise<TaskOrchestrationResult> {
    const task = this.taskStore.getTaskOrThrow(input.taskId);
    const settings = this.settingsStore.getSettings();
    const defaults = this.settingsStore.getDefaults();
    const systemInstructions = this.settingsStore.resolveEffectiveSystemInstructions(settings);
    const requestedModel = task.selectedModel ?? settings.selectedModel ?? defaults.selectedModel;
    const configuredThinkingLevel = task.thinkingLevel ?? settings.thinkingLevel;
    const timeoutMs = input.timeoutMs ?? defaults.generationTimeoutMs;
    const threadKey = this.taskManager.resolveRootThreadKey(task.id, task.previousTaskId);

    let activeChatUrl: string | null =
      input.chatUrl ??
      task.chatUrl ??
      (task.previousTaskId ? (this.taskStore.getTask(task.previousTaskId)?.chatUrl ?? null) : null);
    if (activeChatUrl) {
      this.taskStore.bindThreadLedgerChatUrl(threadKey, activeChatUrl);
    }
    const initialContinue =
      input.continueSession !== undefined
        ? input.continueSession
        : Boolean(activeChatUrl || task.previousTaskId);

    const canPull = Boolean(task.repositoryRoot && fs.existsSync(task.repositoryRoot));
    const configuredMaxPullRounds =
      input.maxPullRounds !== undefined
        ? input.maxPullRounds
        : (defaults.defaultMaxPullRounds ?? null);
    const maxPullRounds: number | null = canPull
      ? configuredMaxPullRounds === null
        ? null
        : Math.max(0, configuredMaxPullRounds)
      : 0;
    const pullEnabled = maxPullRounds === null || maxPullRounds > 0;
    const maxRoundTokens = input.maxRoundTokens ?? DEFAULT_MAX_ROUND_TOKENS;
    const maxTotalPullTokens =
      input.maxTotalPullTokens !== undefined
        ? input.maxTotalPullTokens
        : (defaults.maxTotalPullTokens ?? null);
    const maxTransientRetries = Math.max(
      0,
      input.maxTransientRetries ?? defaults.maxTransientRetries ?? DEFAULT_MAX_TRANSIENT_RETRIES,
    );
    const transientRetryBaseDelayMs = Math.max(
      0,
      input.transientRetryBaseDelayMs ?? DEFAULT_TRANSIENT_RETRY_BASE_DELAY_MS,
    );

    const telemetryRow = this.taskStore.listTelemetry().find((r) => r.taskId === task.id);
    const isExploreFirst = input.exploreFirst ?? telemetryRow?.contextMode === 'explore_first';

    let currentPrompt = this.artifactStore.readPrompt(task);
    if (
      pullEnabled &&
      currentPrompt.length > 0 &&
      !currentPrompt.includes('\n## On-Demand Context Pull Protocol\n')
    ) {
      currentPrompt = `${currentPrompt}\n\n${buildPullProtocolPreamble(maxPullRounds, {
        maxRoundTokens,
        maxTotalPullTokens,
      })}`;
    }

    const referenceUrls = task.referenceUrls ?? [];
    const effectiveTools: ToolToggles =
      referenceUrls.length > 0
        ? { ...settings.tools, urlContext: true }
        : settings.tools;
    const effectiveAdvanced: AdvancedRunSettings = task.mediaResolution
      ? { ...settings.advanced, mediaResolution: task.mediaResolution }
      : settings.advanced;

    const round0Attachments = [...task.attachments];
    const uploadThreshold =
      input.contextUploadThresholdTokens ??
      defaults.contextUploadThresholdTokens ??
      DEFAULT_CONTEXT_UPLOAD_THRESHOLD_TOKENS;
    const currentEstimatedTokens =
      currentPrompt.length > 0 ? Math.max(1, Math.ceil(currentPrompt.length / 4)) : 0;
    const alreadyHasBundle =
      Boolean(task.contextBundlePath) ||
      round0Attachments.some((p) => path.basename(p) === 'context-bundle.md');

    if (uploadThreshold > 0 && !alreadyHasBundle && currentEstimatedTokens > uploadThreshold) {
      const bundlePath = this.artifactStore.writeContextBundle(task.id, currentPrompt);
      round0Attachments.push(bundlePath);
      let coverPrompt = buildFileUploadCoverPrompt({
        taskType: task.taskType,
        taskDescription: task.description,
        bundleFileName: path.basename(bundlePath),
        estimatedTokens: currentEstimatedTokens,
        fileCount: telemetryRow?.filesBundled ?? 0,
        ...(referenceUrls.length > 0 ? { referenceUrls } : {}),
      });
      if (pullEnabled) {
        coverPrompt = `${coverPrompt}\n\n${buildPullProtocolPreamble(maxPullRounds, {
          maxRoundTokens,
          maxTotalPullTokens,
        })}`;
      }
      currentPrompt = coverPrompt;
    }

    const roundsAudit: ContextRoundAuditEntry[] = [];
    let totalPullTokens = 0;
    let totalDurationMs = 0;
    let cumulativeTokenDelta = 0;
    let consecutiveInvalidPulls = 0;
    let finalRoundDelivered = false;
    let finalResult: GenerationResult | null = null;

    try {
      for (let round = 0; maxPullRounds === null || round <= maxPullRounds; round++) {
        if (input.signal?.aborted) {
          throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before executing round.');
        }

        const roundStart = Date.now();
        // In explore_first mode, run Round 0 triage with Low thinking, then escalate to user's configured level
        const roundThinkingLevel: ThinkingLevel | null =
          isExploreFirst && round === 0 && pullEnabled
            ? 'Low'
            : configuredThinkingLevel;
        const isFollowUpRound = round > 0;
        const newChat = isFollowUpRound ? false : !initialContinue;
        const roundSuffix = maxPullRounds === null ? '' : `/${maxPullRounds}`;

        const result = await this.executePromptWithTransientRetry(
          {
            taskId: task.id,
            browserClient: input.browserClient,
            maxTransientRetries,
            transientRetryBaseDelayMs,
            onProgress: input.onProgress,
          },
          {
            taskId: task.id,
            promptText: currentPrompt,
            ...(round === 0 && round0Attachments.length > 0 ? { attachments: round0Attachments } : {}),
            ...(round === 0 && referenceUrls.length > 0 ? { referenceUrls } : {}),
            requestedModel,
            thinkingLevel: roundThinkingLevel,
            systemInstructions,
            tools: effectiveTools,
            advanced: effectiveAdvanced,
            timeoutMs,
            newChat,
            ...((isFollowUpRound || initialContinue) && activeChatUrl
              ? { targetChatUrl: activeChatUrl }
              : {}),
            threadKey,
            ...(input.signal ? { signal: input.signal } : {}),
          },
          (activeModel) => {
            if (roundThinkingLevel) {
              this.taskManager.markThinking(task.id, activeModel);
              input.onProgress?.(
                Math.min(85, 20 + round * 15),
                100,
                `Thinking in Google AI Studio (${activeModel ?? requestedModel ?? 'default'})${isFollowUpRound ? ` [round ${round}${roundSuffix}]` : ''}`,
              );
            } else {
              this.taskManager.markGenerating(task.id, activeModel);
              input.onProgress?.(
                Math.min(90, 40 + round * 15),
                100,
                `Generating in Google AI Studio (${activeModel ?? requestedModel ?? 'default'})${isFollowUpRound ? ` [round ${round}${roundSuffix}]` : ''}`,
              );
            }
          },
          (phase, activeModel) => {
            if (phase === 'THINKING') {
              this.taskManager.markThinking(task.id, activeModel);
              input.onProgress?.(
                Math.min(85, 30 + round * 15),
                100,
                `Thinking in Google AI Studio (${activeModel ?? requestedModel ?? 'default'})`,
              );
            } else {
              this.taskManager.markGenerating(task.id, activeModel);
              input.onProgress?.(
                Math.min(92, 55 + round * 15),
                100,
                `Generating response in Google AI Studio (${activeModel ?? requestedModel ?? 'default'})`,
              );
            }
          },
        );

        finalResult = result;
        totalDurationMs += result.durationMs;
        if (typeof result.tokenDelta === 'number' && result.tokenDelta > 0) {
          cumulativeTokenDelta += result.tokenDelta;
        }
        if (result.chatUrl) {
          activeChatUrl = result.chatUrl;
          this.taskStore.bindThreadLedgerChatUrl(threadKey, activeChatUrl);
        }

        if (
          finalRoundDelivered ||
          !pullEnabled ||
          (maxPullRounds !== null && round >= maxPullRounds) ||
          !task.repositoryRoot
        ) {
          break;
        }

        const parsed = parseContextPullRequest(result.responseText);
        if (!parsed.detected) {
          break;
        }

        const nextRound = round + 1;
        const isFinalByRoundCap = maxPullRounds !== null && nextRound >= maxPullRounds;
        const progressRoundLabel =
          maxPullRounds === null ? `${nextRound}` : `${nextRound}/${maxPullRounds}`;

        this.taskManager.markFetchingContext(
          task.id,
          `Resolving on-demand context pull round ${progressRoundLabel}`,
        );
        input.onProgress?.(
          Math.min(80, 45 + round * 15),
          100,
          `Resolving AI Studio context pull round ${progressRoundLabel}`,
        );

        if (!parsed.valid) {
          consecutiveInvalidPulls += 1;
          const forceFinalInvalid =
            isFinalByRoundCap || consecutiveInvalidPulls >= MAX_CONSECUTIVE_INVALID_PULLS;
          roundsAudit.push({
            round: nextRound,
            reason: 'invalid_request',
            requestedCount: 0,
            fulfilledCount: 0,
            deduplicatedCount: 0,
            deniedCount: 0,
            estimatedTokens: 0,
            durationMs: Date.now() - roundStart,
            error: parsed.error,
            timestamp: new Date().toISOString(),
          });
          currentPrompt = formatInvalidPullCorrectionPrompt(parsed.error, forceFinalInvalid);
          this.taskManager.markResubmitting(
            task.id,
            `Submitting pull correction round ${progressRoundLabel}`,
          );
          if (forceFinalInvalid) {
            finalRoundDelivered = true;
          }
          continue;
        }

        consecutiveInvalidPulls = 0;
        const effectiveRoundBudget =
          maxTotalPullTokens !== null
            ? Math.min(maxRoundTokens, Math.max(256, maxTotalPullTokens - totalPullTokens))
            : maxRoundTokens;
        const priorLedger = this.taskStore.getThreadLedger(threadKey, activeChatUrl);

        const batch = this.contextResolver.resolveBatch({
          repositoryRoot: task.repositoryRoot,
          requests: parsed.request.requests,
          ...(this.configDir ? { configDir: this.configDir } : {}),
          previousLedger: priorLedger,
          maxRoundTokens: effectiveRoundBudget,
        });

        totalPullTokens += batch.totalEstimatedTokens;
        if (batch.deliveredRecords.length > 0) {
          this.taskStore.upsertThreadLedgerEntries(
            threadKey,
            batch.deliveredRecords.map((rec) => ({
              relativePath: rec.relativePath,
              fidelity: rec.fidelity,
              intervals: rec.intervals,
              contentSha256: rec.contentSha256,
              lastTaskId: task.id,
              snapshotText:
                rec.snapshotText !== null &&
                Buffer.byteLength(rec.snapshotText, 'utf8') <= MAX_LEDGER_SNAPSHOT_BYTES
                  ? rec.snapshotText
                  : null,
            })),
            activeChatUrl,
          );
        }

        roundsAudit.push({
          round: nextRound,
          reason: parsed.request.reason,
          requestedCount: parsed.clamped?.originalCount ?? parsed.request.requests.length,
          fulfilledCount: batch.fulfilledCount,
          deduplicatedCount: batch.deduplicatedCount,
          deniedCount: batch.deniedCount,
          ...(parsed.clamped && parsed.clamped.droppedOverflowCount > 0
            ? { droppedOverflowCount: parsed.clamped.droppedOverflowCount }
            : {}),
          estimatedTokens: batch.totalEstimatedTokens,
          durationMs: Date.now() - roundStart,
          timestamp: new Date().toISOString(),
        });

        // Zero-progress & budget circuit breakers: force finalization if nothing new could be delivered or total token cap reached
        const hitTotalBudgetCap =
          maxTotalPullTokens !== null && totalPullTokens >= maxTotalPullTokens;
        const forceFinal = isFinalByRoundCap || batch.fulfilledCount === 0 || hitTotalBudgetCap;
        currentPrompt = formatPullResponsePrompt({
          round: nextRound,
          maxRounds: maxPullRounds,
          reason: parsed.request.reason,
          batch,
          isFinalRound: forceFinal,
          ...(parsed.clamped ? { clamped: parsed.clamped } : {}),
        });
        this.taskManager.markResubmitting(
          task.id,
          `Submitting delivered context round ${progressRoundLabel} (${batch.fulfilledCount} items, ~${batch.totalEstimatedTokens} est. tok)`,
        );
        if (forceFinal) {
          finalRoundDelivered = true;
        }
      }

      if (!finalResult) {
        throw new AntiStudioBridgeError('EXTRACTION_FAILED', `No generation result produced for task ${task.id}`);
      }

      const maxContinuationTurns = Math.max(
        0,
        Math.min(4, input.maxContinuationTurns ?? DEFAULT_MAX_CONTINUATION_TURNS),
      );
      let stitchedResponse = finalResult.responseText;
      let latestFinishReason = finalResult.finishReason;
      let latestActualTokens: number | null =
        typeof finalResult.actualTokens === 'number' ? finalResult.actualTokens : null;
      let continuationCount = 0;
      const mergedWarnings = [...finalResult.appliedSettings.warnings];

      while (continuationCount < maxContinuationTurns) {
        const truncation = detectOutputTruncation(stitchedResponse, latestFinishReason);
        if (!truncation.truncated) {
          break;
        }
        if (input.signal?.aborted) {
          throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before continuation turn.');
        }

        continuationCount += 1;
        const continuationPrompt = buildContinuationPrompt(stitchedResponse, truncation);
        input.onProgress?.(
          Math.min(95, 85 + continuationCount * 4),
          100,
          `Continuing truncated AI Studio response (${continuationCount}/${maxContinuationTurns})`,
        );

        const contResult = await this.executePromptWithTransientRetry(
          {
            taskId: task.id,
            browserClient: input.browserClient,
            maxTransientRetries,
            transientRetryBaseDelayMs,
            onProgress: input.onProgress,
          },
          {
            taskId: task.id,
            promptText: continuationPrompt,
            requestedModel,
            thinkingLevel: configuredThinkingLevel,
            systemInstructions,
            tools: effectiveTools,
            advanced: effectiveAdvanced,
            timeoutMs,
            newChat: false,
            ...(activeChatUrl ? { targetChatUrl: activeChatUrl } : {}),
            threadKey,
            ...(input.signal ? { signal: input.signal } : {}),
          },
          (activeModel) => {
            this.taskManager.markGenerating(task.id, activeModel);
          },
          (_phase, activeModel) => {
            this.taskManager.markGenerating(task.id, activeModel);
          },
        );

        totalDurationMs += contResult.durationMs;
        if (typeof contResult.actualTokens === 'number') {
          latestActualTokens = contResult.actualTokens;
        }
        if (typeof contResult.tokenDelta === 'number' && contResult.tokenDelta > 0) {
          cumulativeTokenDelta += contResult.tokenDelta;
        }
        this.taskStore.recordTurnTokenTelemetry({
          taskId: task.id,
          turnIndex: roundsAudit.length + continuationCount,
          estimatedTokens: Math.max(1, Math.ceil(continuationPrompt.length / 4)),
          actualTokens: contResult.actualTokens ?? null,
          tokenDelta: contResult.tokenDelta ?? null,
        });
        if (contResult.chatUrl) {
          activeChatUrl = contResult.chatUrl;
        }
        latestFinishReason = contResult.finishReason;
        mergedWarnings.push(...contResult.appliedSettings.warnings);

        const nextStitched = stitchContinuationChunks(
          stitchedResponse,
          contResult.responseText,
          truncation.openFenceLanguage,
        );
        if (nextStitched === stitchedResponse) {
          mergedWarnings.push(
            `Auto-continue turn ${continuationCount} produced no additional content after truncation (${truncation.reason}).`,
          );
          break;
        }
        stitchedResponse = nextStitched;
      }

      const mergedResult: GenerationResult = {
        ...finalResult,
        responseText: stitchedResponse,
        appliedSettings: {
          ...finalResult.appliedSettings,
          warnings: Array.from(new Set(mergedWarnings)),
        },
        durationMs: totalDurationMs,
        ...(latestActualTokens !== null ? { actualTokens: latestActualTokens } : {}),
        ...(cumulativeTokenDelta > 0 ? { tokenDelta: cumulativeTokenDelta } : {}),
        ...(activeChatUrl ? { chatUrl: activeChatUrl } : {}),
        ...(latestFinishReason ? { finishReason: latestFinishReason } : {}),
        ...(continuationCount > 0 ? { continuationCount } : {}),
      };

      let roundsArtifactPath: string | null = null;
      if (roundsAudit.length > 0) {
        roundsArtifactPath = path.join(path.dirname(task.promptPath), 'context-rounds.json');
        fs.writeFileSync(roundsArtifactPath, JSON.stringify({ taskId: task.id, rounds: roundsAudit }, null, 2), 'utf8');
      }

      const completed = this.taskManager.completeTask(task.id, mergedResult);
      const existingTelemetry = this.taskStore.listTelemetry().find((r) => r.taskId === completed.id);
      const estimatedPromptTokens = existingTelemetry?.estimatedPromptTokens ?? 0;
      if (estimatedPromptTokens > 0 || latestActualTokens !== null) {
        this.taskStore.recordTurnTokenTelemetry({
          taskId: completed.id,
          turnIndex: 0,
          estimatedTokens: estimatedPromptTokens,
          actualTokens: finalResult.actualTokens ?? null,
          tokenDelta: finalResult.tokenDelta ?? null,
        });
      }
      if (roundsAudit.length > 0 || latestActualTokens !== null) {
        this.taskStore.upsertTelemetry({
          taskId: completed.id,
          taskType: completed.taskType,
          modelUsed: completed.selectedModel,
          thinkingLevel: completed.thinkingLevel,
          status: completed.status,
          ...(roundsAudit.length > 0 ? { pullRounds: roundsAudit.length } : {}),
          ...(latestActualTokens !== null ? { actualTokens: latestActualTokens } : {}),
          ...(typeof mergedResult.tokenDelta === 'number' ? { tokenDelta: mergedResult.tokenDelta } : {}),
        });
      }

      return {
        task: completed,
        result: mergedResult,
        pullRounds: roundsAudit.length,
        roundsAudit,
        roundsArtifactPath,
      };
    } catch (err) {
      const bridgeErr = toAntiStudioBridgeError(err);
      if (bridgeErr.code === 'TASK_CANCELLED') {
        this.taskManager.cancelTask(task.id, bridgeErr.message);
      } else {
        this.taskManager.failTask(task.id, {
          code: bridgeErr.code,
          message: bridgeErr.message,
          ...(bridgeErr.details ? { details: bridgeErr.details } : {}),
        });
      }
      throw bridgeErr;
    }
  }

  private async executePromptWithTransientRetry(
    ctx: {
      taskId: string;
      browserClient: PromptExecutorClient;
      maxTransientRetries: number;
      transientRetryBaseDelayMs: number;
      onProgress?: (progress: number, total: number, message: string) => void;
    },
    request: PromptExecutionRequest,
    onGenerationStarted?: (selectedModel: string | null) => void,
    onPhaseChange?: (phase: 'THINKING' | 'GENERATING', selectedModel: string | null) => void,
  ): Promise<GenerationResult> {
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await ctx.browserClient.executePrompt(
          attempt > 0 ? { ...request, forceReload: true } : request,
          onGenerationStarted,
          onPhaseChange,
        );
        if (attempt > 0) {
          const note = `Recovered from transient AI Studio network error after ${attempt} ${attempt === 1 ? 'retry' : 'retries'}.`;
          return {
            ...result,
            appliedSettings: {
              ...result.appliedSettings,
              warnings: [...result.appliedSettings.warnings, note],
            },
          };
        }
        return result;
      } catch (err) {
        if (!isTransientNetworkError(err) || attempt >= ctx.maxTransientRetries) {
          throw err;
        }

        const nextRetry = attempt + 1;
        const delayMs = Math.min(15_000, ctx.transientRetryBaseDelayMs * Math.pow(2, attempt));
        const bridgeErr = toAntiStudioBridgeError(err);
        ctx.onProgress?.(
          25,
          100,
          `AI Studio network error; retrying automatically (${nextRetry}/${ctx.maxTransientRetries})`,
        );
        if (request.signal?.aborted) {
          throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before retry.');
        }
        if (delayMs > 0) {
          await waitWithAbort(delayMs, request.signal);
        }
        this.taskManager.markResubmitting(
          ctx.taskId,
          `Retrying after transient AI Studio error (${nextRetry}/${ctx.maxTransientRetries}): ${bridgeErr.message}`,
        );
      }
    }
  }
}

export function isTransientNetworkError(err: unknown): boolean {
  const bridgeErr = toAntiStudioBridgeError(err);
  if (
    bridgeErr.code !== 'EXTRACTION_FAILED' &&
    bridgeErr.code !== 'SUBMISSION_FAILED' &&
    bridgeErr.code !== 'INTERNAL_ERROR'
  ) {
    return false;
  }
  if (bridgeErr.details?.['retryable'] === true) {
    return true;
  }
  return /network error|err_network|net::err_|econnreset|socket hang up|fetch failed/i.test(
    bridgeErr.message,
  );
}

async function waitWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before retry.');
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled during retry backoff.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
