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
  maxPullRounds?: number;
  maxRoundTokens?: number;
  maxContinuationTurns?: number;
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

const DEFAULT_MAX_PULL_ROUNDS = 5;
const DEFAULT_MAX_ROUND_TOKENS = 20_000;
const DEFAULT_MAX_CONTINUATION_TURNS = 2;
const MAX_TOTAL_PULL_TOKENS = 80_000;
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
    const maxPullRounds = canPull
      ? Math.max(0, Math.min(10, input.maxPullRounds ?? DEFAULT_MAX_PULL_ROUNDS))
      : 0;
    const maxRoundTokens = input.maxRoundTokens ?? DEFAULT_MAX_ROUND_TOKENS;

    const telemetryRow = this.taskStore.listTelemetry().find((r) => r.taskId === task.id);
    const isExploreFirst = input.exploreFirst ?? telemetryRow?.contextMode === 'explore_first';

    let currentPrompt = this.artifactStore.readPrompt(task);
    if (
      maxPullRounds > 0 &&
      currentPrompt.length > 0 &&
      !currentPrompt.includes('\n## On-Demand Context Pull Protocol\n')
    ) {
      currentPrompt = `${currentPrompt}\n\n${buildPullProtocolPreamble(maxPullRounds, {
        maxRoundTokens,
        maxTotalPullTokens: MAX_TOTAL_PULL_TOKENS,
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
      if (maxPullRounds > 0) {
        coverPrompt = `${coverPrompt}\n\n${buildPullProtocolPreamble(maxPullRounds, {
          maxRoundTokens,
          maxTotalPullTokens: MAX_TOTAL_PULL_TOKENS,
        })}`;
      }
      currentPrompt = coverPrompt;
    }

    const roundsAudit: ContextRoundAuditEntry[] = [];
    let totalPullTokens = 0;
    let totalDurationMs = 0;
    let cumulativeTokenDelta = 0;
    let finalResult: GenerationResult | null = null;

    try {
      for (let round = 0; round <= maxPullRounds; round++) {
        if (input.signal?.aborted) {
          throw new AntiStudioBridgeError('TASK_CANCELLED', 'Task was cancelled before executing round.');
        }

        const roundStart = Date.now();
        // In explore_first mode, run Round 0 triage with Low thinking, then escalate to user's configured level
        const roundThinkingLevel: ThinkingLevel | null =
          isExploreFirst && round === 0 && maxPullRounds > 0
            ? 'Low'
            : configuredThinkingLevel;
        const isFollowUpRound = round > 0;
        const newChat = isFollowUpRound ? false : !initialContinue;

        const result = await input.browserClient.executePrompt(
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
                `Thinking in Google AI Studio (${activeModel ?? requestedModel ?? 'default'})${isFollowUpRound ? ` [round ${round}/${maxPullRounds}]` : ''}`,
              );
            } else {
              this.taskManager.markGenerating(task.id, activeModel);
              input.onProgress?.(
                Math.min(90, 40 + round * 15),
                100,
                `Generating in Google AI Studio (${activeModel ?? requestedModel ?? 'default'})${isFollowUpRound ? ` [round ${round}/${maxPullRounds}]` : ''}`,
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

        if (maxPullRounds === 0 || round >= maxPullRounds || !task.repositoryRoot) {
          break;
        }

        const parsed = parseContextPullRequest(result.responseText);
        if (!parsed.detected) {
          break;
        }

        const nextRound = round + 1;
        const isFinalRound = nextRound >= maxPullRounds;

        this.taskManager.markFetchingContext(
          task.id,
          `Resolving on-demand context pull round ${nextRound}/${maxPullRounds}`,
        );
        input.onProgress?.(
          Math.min(80, 45 + round * 15),
          100,
          `Resolving AI Studio context pull round ${nextRound}/${maxPullRounds}`,
        );

        if (!parsed.valid) {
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
          currentPrompt = formatInvalidPullCorrectionPrompt(parsed.error, isFinalRound);
          this.taskManager.markResubmitting(
            task.id,
            `Submitting pull correction round ${nextRound}/${maxPullRounds}`,
          );
          continue;
        }

        const remainingTotalBudget = Math.max(256, MAX_TOTAL_PULL_TOKENS - totalPullTokens);
        const effectiveRoundBudget = Math.min(maxRoundTokens, remainingTotalBudget);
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

        // Zero-progress circuit breaker: force finalization if nothing new could be delivered
        const forceFinal = isFinalRound || batch.fulfilledCount === 0;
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
          `Submitting delivered context round ${nextRound}/${maxPullRounds} (${batch.fulfilledCount} items, ~${batch.totalEstimatedTokens} est. tok)`,
        );
        if (forceFinal && nextRound < maxPullRounds) {
          // Next iteration is forced to be the last round
          round = maxPullRounds - 1;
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

        const contResult = await input.browserClient.executePrompt(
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
}
