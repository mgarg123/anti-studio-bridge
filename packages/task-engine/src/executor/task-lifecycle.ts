import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  ContextEngine,
  type DeliveredContextRecord,
  type PriorLedgerEntry,
} from '@anti-studio-bridge/context-engine';
import {
  type ContextManifest,
  type GenerationResult,
  AntiStudioBridgeError,
  type TaskError,
  type TaskRecord,
  type TaskType,
} from '@anti-studio-bridge/shared';
import type { TaskArtifactStore } from '../store/artifacts.js';
import type { SettingsStore } from '../store/settings-store.js';
import type { TaskStore } from '../store/sqlite.js';

const MAX_LEDGER_SNAPSHOT_BYTES = 128 * 1024;

export interface PrepareTaskParams {
  taskDescription: string;
  taskType: TaskType;
  repositoryRoot?: string;
  includedFiles?: string[];
  excludedFiles?: string[];
  attachments?: string[];
  contextBudget?: number;
  previousTaskId?: string;
  contextMode?: 'auto' | 'tiered' | 'explore_first' | 'full' | 'delta' | 'none';
  sliceLargeFiles?: boolean;
  strictIncludedOnly?: boolean;
  fileFidelityOverrides?: Map<string, 'skeleton' | 'full'>;
  maxPullRounds?: number;
  focusSymbols?: string[];
  title?: string;
}

export interface PreparedTaskOutput {
  task: TaskRecord;
  manifest: ContextManifest;
  summaryMarkdown: string;
}

export class TaskManager {
  private readonly contextEngine = new ContextEngine();

  constructor(
    private readonly taskStore: TaskStore,
    private readonly artifactStore: TaskArtifactStore,
    private readonly settingsStore: SettingsStore,
    private readonly configDir?: string,
  ) {}

  public prepareTask(params: PrepareTaskParams): PreparedTaskOutput {
    const hasText = params.taskDescription.trim().length > 0;
    const attachmentsInput = params.attachments ?? [];
    if (!hasText && attachmentsInput.length === 0) {
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        'Either task_description or at least one image attachment must be provided.',
      );
    }

    const settings = this.settingsStore.getSettings();
    const defaults = this.settingsStore.getDefaults();
    const taskId = generateTaskId();
    const stagedAttachments = this.artifactStore.stageAttachments(taskId, attachmentsInput);
    const title =
      params.title ??
      (hasText
        ? deriveTitle(params.taskDescription)
        : `Image task (${stagedAttachments.length} attachment${stagedAttachments.length === 1 ? '' : 's'})`);
    const previousTask = params.previousTaskId
      ? this.taskStore.getTask(params.previousTaskId)
      : null;

    const budgetTokens = params.contextBudget ?? defaults.defaultContextBudgetTokens;
    const repositoryRoot = params.repositoryRoot ?? null;

    let promptText: string;
    let manifest: ContextManifest;
    let summaryMarkdown: string;
    let deliveredRecords: DeliveredContextRecord[] = [];
    let estimatedTokensSaved = 0;

    const threadKey = this.resolveRootThreadKey(taskId, params.previousTaskId ?? null);
    const requestedMode = params.contextMode ?? 'auto';
    const effectiveMode =
      requestedMode === 'none'
        ? 'none'
        : requestedMode === 'auto' && params.previousTaskId
          ? 'delta'
          : requestedMode === 'delta'
            ? 'delta'
            : requestedMode === 'explore_first'
              ? 'explore_first'
              : requestedMode === 'tiered'
                ? 'tiered'
                : 'full';

    if (effectiveMode !== 'none' && repositoryRoot && fs.existsSync(repositoryRoot)) {
      const previousLedger = this.loadThreadContextLedger(threadKey, params.previousTaskId);
      const bundle = this.contextEngine.buildBundle({
        repositoryRoot,
        taskDescription: params.taskDescription,
        taskType: params.taskType,
        includedFiles: params.includedFiles,
        excludedFiles: params.excludedFiles,
        budgetTokens,
        configDir: this.configDir,
        sliceLargeFiles: params.sliceLargeFiles,
        strictIncludedOnly: params.strictIncludedOnly,
        deltaOnly: effectiveMode === 'delta',
        ...(previousLedger ? { previousLedger } : {}),
        ...(params.fileFidelityOverrides ? { fileFidelityOverrides: params.fileFidelityOverrides } : {}),
      });
      promptText = bundle.promptText;
      manifest = bundle.manifest;
      deliveredRecords = bundle.deliveredRecords;
      estimatedTokensSaved = bundle.estimatedTokensSaved;
      summaryMarkdown = [
        `# Task ${taskId}: ${title}`,
        `- Type: ${params.taskType}`,
        `- Model: ${settings.selectedModel ?? '(currently active in AI Studio)'}`,
        `- Thinking: ${settings.thinkingLevel ?? 'Default'}`,
        ...(stagedAttachments.length > 0 ? [`- Attachments: ${stagedAttachments.length} image(s)`] : []),
        '',
        bundle.summaryMarkdown,
      ].join('\n');
    } else {
      promptText = hasText ? buildDelegationPrompt(params.taskType, params.taskDescription) : '';
      const estimatedTokens = promptText.length > 0 ? Math.max(1, Math.ceil(promptText.length / 4)) : 0;
      manifest = {
        repositoryRoot: repositoryRoot ?? process.cwd(),
        taskType: params.taskType,
        budgetTokens,
        estimatedTokens,
        tokenCountNote: 'estimated',
        files: [],
        warnings: repositoryRoot
          ? [`Repository root "${repositoryRoot}" not found; prepared prompt without repository context.`]
          : ['No repository_root specified; prepared prompt without repository files.'],
        generatedAt: new Date().toISOString(),
      };
      summaryMarkdown = [
        `# Task ${taskId}: ${title}`,
        `- Type: ${params.taskType}`,
        `- Model: ${settings.selectedModel ?? '(currently active in AI Studio)'}`,
        `- Thinking: ${settings.thinkingLevel ?? 'Default'}`,
        ...(stagedAttachments.length > 0 ? [`- Attachments: ${stagedAttachments.length} image(s)`] : []),
        `- Estimated prompt tokens: ~${estimatedTokens} (estimated)`,
      ].join('\n');
    }

    if (previousTask && !previousTask.chatUrl && previousTask.resultPath && promptText.length > 0) {
      const priorSummary = this.loadPriorResponseSummary(previousTask);
      if (priorSummary) {
        promptText = `${priorSummary}\n\n${promptText}`;
      }
    }

    const artifactPaths = this.artifactStore.writePreparedArtifacts(
      taskId,
      promptText,
      manifest,
      summaryMarkdown,
    );

    const attachmentFingerprints = stagedAttachments.map((filePath) => {
      const stat = fs.statSync(filePath);
      return `${filePath}:${stat.size}`;
    });

    const submissionHash = computeSubmissionHash({
      taskType: params.taskType,
      promptText,
      attachments: attachmentFingerprints,
      selectedModel: settings.selectedModel,
      thinkingLevel: settings.thinkingLevel,
      systemInstructions: this.settingsStore.resolveEffectiveSystemInstructions(settings),
    });

    const created = this.taskStore.createTask(
      {
        id: taskId,
        taskType: params.taskType,
        title,
        description: params.taskDescription,
        repositoryRoot,
        selectedModel: settings.selectedModel,
        thinkingLevel: settings.thinkingLevel,
        presetName: settings.presetName,
        systemProfileId: settings.systemProfileId,
        promptPath: artifactPaths.promptPath,
        contextManifestPath: artifactPaths.contextManifestPath,
        contextSummaryPath: artifactPaths.contextSummaryPath,
        attachments: stagedAttachments,
        previousTaskId: params.previousTaskId ?? null,
        chatUrl: previousTask?.chatUrl ?? null,
        submissionHash,
      },
      'CREATED',
    );

    const ready = this.taskStore.transitionTask(created.id, 'READY', {
      message: 'Task prompt and manifest prepared',
    });
    this.artifactStore.syncTaskSnapshot(ready);

    if (deliveredRecords.length > 0) {
      this.taskStore.upsertThreadLedgerEntries(
        threadKey,
        deliveredRecords.map((rec) => ({
          relativePath: rec.relativePath,
          fidelity: rec.fidelity,
          intervals: rec.intervals,
          contentSha256: rec.contentSha256,
          lastTaskId: ready.id,
          snapshotText: capLedgerSnapshot(rec.snapshotText),
        })),
      );
    }

    this.taskStore.upsertTelemetry({
      taskId: ready.id,
      taskType: ready.taskType,
      modelUsed: ready.selectedModel,
      thinkingLevel: ready.thinkingLevel,
      status: ready.status,
      estimatedPromptTokens: manifest.estimatedTokens,
      filesBundled: manifest.files.length,
      filesSliced: manifest.files.filter((f) => f.sliced).length,
      contextMode: effectiveMode,
      skeletonFiles: deliveredRecords.filter((r) => r.fidelity === 'skeleton').length,
      fullFiles: deliveredRecords.filter((r) => r.fidelity === 'full').length,
      estimatedTokensSaved,
    });

    return {
      task: ready,
      manifest,
      summaryMarkdown,
    };
  }

  public beginSubmission(taskId: string, forceResubmit = false): TaskRecord {
    const task = this.taskStore.getTaskOrThrow(taskId);

    if (
      task.status === 'SUBMITTING' ||
      task.status === 'THINKING' ||
      task.status === 'GENERATING' ||
      task.status === 'FETCHING_CONTEXT'
    ) {
      throw new AntiStudioBridgeError(
        'DUPLICATE_SUBMISSION',
        `Task ${taskId} is already in progress (${task.status})`,
      );
    }

    if (task.status === 'COMPLETED' && !forceResubmit) {
      throw new AntiStudioBridgeError(
        'DUPLICATE_SUBMISSION',
        `Task ${taskId} is already COMPLETED. Pass force_resubmit=true or prepare a new task.`,
      );
    }

    if (!forceResubmit && task.submissionHash) {
      const prior = this.taskStore.findCompletedBySubmissionHash(task.submissionHash);
      if (prior && prior.id !== task.id) {
        throw new AntiStudioBridgeError(
          'DUPLICATE_SUBMISSION',
          `An identical task (${prior.id}) has already completed. Pass force_resubmit=true to run anyway.`,
          { details: { existingTaskId: prior.id } },
        );
      }
    }

    if (task.status === 'FAILED') {
      this.taskStore.transitionTask(task.id, 'READY', {
        message: 'Retrying previously failed task',
        error: null,
      });
    }

    const submitting = this.taskStore.transitionTask(task.id, 'SUBMITTING', {
      message: 'Submitting task to Google AI Studio',
    });
    this.artifactStore.syncTaskSnapshot(submitting);
    return submitting;
  }

  public markThinking(taskId: string, selectedModel: string | null): TaskRecord {
    const current = this.taskStore.getTaskOrThrow(taskId);
    if (current.status === 'THINKING') {
      return current;
    }
    const updated = this.taskStore.transitionTask(taskId, 'THINKING', {
      message: 'AI Studio model thinking phase started',
      selectedModel,
    });
    this.artifactStore.syncTaskSnapshot(updated);
    return updated;
  }

  public markGenerating(taskId: string, selectedModel: string | null): TaskRecord {
    const current = this.taskStore.getTaskOrThrow(taskId);
    if (current.status === 'GENERATING') {
      return current;
    }
    const updated = this.taskStore.transitionTask(taskId, 'GENERATING', {
      message: 'AI Studio response generation started',
      selectedModel,
    });
    this.artifactStore.syncTaskSnapshot(updated);
    return updated;
  }

  public markFetchingContext(taskId: string, message = 'Resolving on-demand context pull'): TaskRecord {
    const current = this.taskStore.getTaskOrThrow(taskId);
    if (current.status === 'FETCHING_CONTEXT') {
      return current;
    }
    const updated = this.taskStore.transitionTask(taskId, 'FETCHING_CONTEXT', {
      message,
    });
    this.artifactStore.syncTaskSnapshot(updated);
    return updated;
  }

  public markResubmitting(taskId: string, message = 'Submitting follow-up context round'): TaskRecord {
    const current = this.taskStore.getTaskOrThrow(taskId);
    if (current.status === 'SUBMITTING') {
      return current;
    }
    const updated = this.taskStore.transitionTask(taskId, 'SUBMITTING', {
      message,
    });
    this.artifactStore.syncTaskSnapshot(updated);
    return updated;
  }

  public completeTask(taskId: string, result: GenerationResult): TaskRecord {
    const current = this.taskStore.getTaskOrThrow(taskId);
    const { resultPath, patchPath } = this.artifactStore.writeGenerationResult(current, result);
    const completed = this.taskStore.transitionTask(taskId, 'COMPLETED', {
      message: `Completed in ${result.durationMs}ms`,
      selectedModel: result.modelUsed,
      thinkingLevel: result.thinkingLevel,
      resultPath,
      patchPath,
      chatUrl: result.chatUrl ?? current.chatUrl ?? null,
    });
    this.artifactStore.syncTaskSnapshot(completed);

    const compactSummary = this.artifactStore.readResult(completed, 'compact');
    this.taskStore.upsertTelemetry({
      taskId: completed.id,
      taskType: completed.taskType,
      modelUsed: completed.selectedModel,
      thinkingLevel: completed.thinkingLevel,
      status: completed.status,
      actualTokens: result.actualTokens ?? 0,
      tokenDelta: result.tokenDelta ?? 0,
      compactResponseChars: compactSummary.text.length,
      fullResponseChars: result.responseText.length,
      durationMs: result.durationMs,
      errorCode: null,
    });

    return completed;
  }

  public failTask(taskId: string, error: TaskError): TaskRecord {
    const current = this.taskStore.getTask(taskId);
    if (!current || current.status === 'COMPLETED' || current.status === 'CANCELLED') {
      return current ?? this.taskStore.getTaskOrThrow(taskId);
    }
    const failed = this.taskStore.transitionTask(taskId, 'FAILED', {
      message: error.message,
      error,
    });
    this.artifactStore.syncTaskSnapshot(failed);

    this.taskStore.upsertTelemetry({
      taskId: failed.id,
      taskType: failed.taskType,
      modelUsed: failed.selectedModel,
      thinkingLevel: failed.thinkingLevel,
      status: failed.status,
      errorCode: error.code,
    });

    return failed;
  }

  public cancelTask(taskId: string, reason = 'Cancelled by user'): TaskRecord {
    const cancelled = this.taskStore.transitionTask(taskId, 'CANCELLED', {
      message: reason,
    });
    this.artifactStore.syncTaskSnapshot(cancelled);
    return cancelled;
  }

  private loadPriorResponseSummary(previousTask: TaskRecord): string | null {
    try {
      const compact = this.artifactStore.readResult(previousTask, 'compact');
      const trimmed = compact.text.trim();
      if (!trimmed) {
        return null;
      }
      const snippet = trimmed.slice(0, 2000);
      return [
        `<prior_turn_summary task_id="${previousTask.id}">`,
        snippet,
        '</prior_turn_summary>',
      ].join('\n');
    } catch {
      return null;
    }
  }

  public resolveRootThreadKey(taskId: string, previousTaskId: string | null): string {
    const seen = new Set<string>([taskId]);
    let currentId = taskId;
    let prevId = previousTaskId;
    while (prevId && !seen.has(prevId)) {
      seen.add(prevId);
      const parent = this.taskStore.getTask(prevId);
      if (!parent) {
        return prevId;
      }
      currentId = parent.id;
      prevId = parent.previousTaskId;
    }
    return currentId;
  }

  private loadThreadContextLedger(
    threadKey: string,
    previousTaskId?: string,
  ): Map<string, PriorLedgerEntry> | undefined {
    if (!previousTaskId) {
      return undefined;
    }

    const persisted = this.taskStore.getThreadLedger(threadKey);
    if (persisted.size > 0) {
      const result = new Map<string, PriorLedgerEntry>();
      for (const [relPath, entry] of persisted) {
        result.set(relPath, {
          relativePath: entry.relativePath,
          fidelity: entry.fidelity,
          intervals: entry.intervals,
          contentSha256: entry.contentSha256,
          snapshotText: entry.snapshotText,
        });
      }
      return result;
    }

    // Backward-compatible fallback for legacy pre-Phase-2 tasks without SQLite ledger rows
    const chain: TaskRecord[] = [];
    const seen = new Set<string>();
    let cursorId: string | null = previousTaskId;
    while (cursorId && !seen.has(cursorId)) {
      seen.add(cursorId);
      const record = this.taskStore.getTask(cursorId);
      if (!record) {
        break;
      }
      chain.push(record);
      cursorId = record.previousTaskId;
    }

    if (chain.length === 0) {
      return undefined;
    }

    const legacyLedger = new Map<string, PriorLedgerEntry>();
    for (const prior of chain.reverse()) {
      if (!prior.contextManifestPath || !fs.existsSync(prior.contextManifestPath)) {
        continue;
      }
      try {
        const manifest = JSON.parse(
          fs.readFileSync(prior.contextManifestPath, 'utf8'),
        ) as ContextManifest;
        for (const entry of manifest.files) {
          if (entry.sha256) {
            legacyLedger.set(entry.relativePath, {
              relativePath: entry.relativePath,
              fidelity: entry.sliced ? 'sliced' : 'full',
              intervals: entry.lineCount > 0 ? [[1, entry.lineCount]] : [],
              contentSha256: entry.sha256,
              snapshotText: null,
            });
          }
        }
      } catch {
        // Ignore malformed manifest and continue accumulating earlier/later turns
      }
    }
    return legacyLedger.size > 0 ? legacyLedger : undefined;
  }
}

export function generateTaskId(): string {
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  const rand = crypto.randomBytes(3).toString('hex');
  return `task_${ts}_${rand}`;
}

function deriveTitle(description: string): string {
  const firstLine = description.trim().split('\n')[0] ?? 'Untitled Task';
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

function buildDelegationPrompt(taskType: TaskType, description: string): string {
  return [
    `Task Type: ${taskType}`,
    '',
    description.trim(),
  ].join('\n');
}

function capLedgerSnapshot(content: string | null): string | null {
  if (content === null) {
    return null;
  }
  return Buffer.byteLength(content, 'utf8') <= MAX_LEDGER_SNAPSHOT_BYTES ? content : null;
}

function computeSubmissionHash(payload: Record<string, unknown>): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload))
    .digest('hex');
}
