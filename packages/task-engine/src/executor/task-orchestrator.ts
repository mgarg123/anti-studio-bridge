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
import type { TaskArtifactStore } from '../store/artifacts.js';
import type { SettingsStore } from '../store/settings-store.js';
import type { TaskStore } from '../store/sqlite.js';
import type { TaskManager } from './task-lifecycle.js';

export interface PromptExecutionRequest {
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

const DEFAULT_MAX_PULL_ROUNDS = 2;
const DEFAULT_MAX_ROUND_TOKENS = 8_000;
const MAX_TOTAL_PULL_TOKENS = 24_000;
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
    const initialContinue =
      input.continueSession !== undefined
        ? input.continueSession
        : Boolean(activeChatUrl || task.previousTaskId);

    const canPull = Boolean(task.repositoryRoot && fs.existsSync(task.repositoryRoot));
    const maxPullRounds = canPull
      ? Math.max(0, Math.min(4, input.maxPullRounds ?? DEFAULT_MAX_PULL_ROUNDS))
      : 0;
    const maxRoundTokens = input.maxRoundTokens ?? DEFAULT_MAX_ROUND_TOKENS;

    const telemetryRow = this.taskStore.listTelemetry().find((r) => r.taskId === task.id);
    const isExploreFirst = input.exploreFirst ?? telemetryRow?.contextMode === 'explore_first';

    let currentPrompt = this.artifactStore.readPrompt(task);
    if (
      maxPullRounds > 0 &&
      currentPrompt.length > 0 &&
      !currentPrompt.includes('anti-studio-context-request')
    ) {
      currentPrompt = `${currentPrompt}\n\n${buildPullProtocolPreamble(maxPullRounds)}`;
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
            ...(round === 0 && task.attachments.length > 0 ? { attachments: task.attachments } : {}),
            requestedModel,
            thinkingLevel: roundThinkingLevel,
            systemInstructions,
            tools: settings.tools,
            advanced: settings.advanced,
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
        const priorLedger = this.taskStore.getThreadLedger(threadKey);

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
          );
        }

        roundsAudit.push({
          round: nextRound,
          reason: parsed.request.reason,
          requestedCount: parsed.request.requests.length,
          fulfilledCount: batch.fulfilledCount,
          deduplicatedCount: batch.deduplicatedCount,
          deniedCount: batch.deniedCount,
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

      const mergedResult: GenerationResult = {
        ...finalResult,
        durationMs: totalDurationMs,
        ...(cumulativeTokenDelta > 0 ? { tokenDelta: cumulativeTokenDelta } : {}),
        ...(activeChatUrl ? { chatUrl: activeChatUrl } : {}),
      };

      let roundsArtifactPath: string | null = null;
      if (roundsAudit.length > 0) {
        roundsArtifactPath = path.join(path.dirname(task.promptPath), 'context-rounds.json');
        fs.writeFileSync(roundsArtifactPath, JSON.stringify({ taskId: task.id, rounds: roundsAudit }, null, 2), 'utf8');
      }

      const completed = this.taskManager.completeTask(task.id, mergedResult);
      if (roundsAudit.length > 0) {
        this.taskStore.upsertTelemetry({
          taskId: completed.id,
          taskType: completed.taskType,
          modelUsed: completed.selectedModel,
          thinkingLevel: completed.thinkingLevel,
          status: completed.status,
          pullRounds: roundsAudit.length,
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
