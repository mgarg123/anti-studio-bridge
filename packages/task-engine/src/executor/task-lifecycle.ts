import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ContextEngine,
  type DeliveredContextRecord,
  type PriorLedgerEntry,
} from '@anti-studio-bridge/context-engine';
import {
  type AttachmentInputItem,
  type ContextManifest,
  type GenerationResult,
  AntiStudioBridgeError,
  type TaskError,
  type TaskRecord,
  type TaskType,
  type ThinkingLevel,
} from '@anti-studio-bridge/shared';
import {
  DEFAULT_CONTEXT_UPLOAD_THRESHOLD_TOKENS,
  type TaskArtifactStore,
} from '../store/artifacts.js';
import type { SettingsStore } from '../store/settings-store.js';
import type { TaskStore } from '../store/sqlite.js';

const MAX_LEDGER_SNAPSHOT_BYTES = 128 * 1024;

const MEDIA_RESOLUTION_RANK: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
};

export function resolveAttachmentsMediaResolution(
  attachments: AttachmentInputItem[],
): { mediaResolution: string | null; conflictWarning: string | null } {
  const resolutions: string[] = [];
  for (const item of attachments) {
    if (typeof item === 'object' && item.media_resolution) {
      const trimmed = item.media_resolution.trim();
      if (trimmed.length > 0) {
        resolutions.push(trimmed);
      }
    }
  }
  if (resolutions.length === 0) {
    return { mediaResolution: null, conflictWarning: null };
  }
  const unique = Array.from(new Set(resolutions.map((r) => r.toLowerCase())));
  let selected = resolutions[0]!;
  let bestRank = MEDIA_RESOLUTION_RANK[selected.toLowerCase()] ?? 0;
  for (const res of resolutions.slice(1)) {
    const rank = MEDIA_RESOLUTION_RANK[res.toLowerCase()] ?? 0;
    if (rank >= bestRank) {
      bestRank = rank;
      selected = res;
    }
  }
  const conflictWarning =
    unique.length > 1
      ? `Multiple attachment media_resolution values requested (${resolutions.join(', ')}); using "${selected}" for the turn.`
      : null;
  return { mediaResolution: selected, conflictWarning };
}

export function formatReferenceUrlsSection(referenceUrls: string[]): string {
  return ['## Reference URLs', ...referenceUrls.map((url) => `- ${url}`)].join('\n');
}

export function buildFileUploadCoverPrompt(params: {
  taskType: TaskType;
  taskDescription: string;
  bundleFileName: string;
  estimatedTokens: number;
  fileCount: number;
  referenceUrls?: string[];
}): string {
  const lines: string[] = [
    `# Delegation Task (${params.taskType})`,
    '',
    params.taskDescription.trim() || 'Analyze the attached context bundle and complete the task.',
    '',
    '## Attached Context Bundle',
    `The full repository context bundle (~${params.estimatedTokens} est. tokens${params.fileCount > 0 ? `, ${params.fileCount} file(s)` : ''}) is attached as \`${params.bundleFileName}\` to avoid textarea paste truncation. Read \`${params.bundleFileName}\` in full before responding.`,
  ];
  if (params.referenceUrls && params.referenceUrls.length > 0) {
    lines.push('', formatReferenceUrlsSection(params.referenceUrls));
  }
  return lines.join('\n');
}

export interface PrepareTaskParams {
  taskDescription: string;
  taskType: TaskType;
  repositoryRoot?: string;
  includedFiles?: string[];
  excludedFiles?: string[];
  attachments?: AttachmentInputItem[];
  referenceUrls?: string[];
  contextBudget?: number;
  contextUploadThresholdTokens?: number;
  previousTaskId?: string;
  chatUrl?: string;
  contextMode?: 'auto' | 'tiered' | 'explore_first' | 'full' | 'delta' | 'none';
  sliceLargeFiles?: boolean;
  strictIncludedOnly?: boolean;
  fileFidelityOverrides?: Map<string, 'skeleton' | 'full'>;
  maxPullRounds?: number | null;
  selectedModel?: string | null;
  thinkingLevel?: ThinkingLevel | null;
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
    const referenceUrls = Array.from(
      new Set((params.referenceUrls ?? []).map((u) => u.trim()).filter((u) => u.length > 0)),
    );
    for (const url of referenceUrls) {
      if (!/^https?:\/\/\S+$/i.test(url)) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          `Invalid reference URL "${url}". Only http:// and https:// URLs are supported.`,
        );
      }
    }
    if (!hasText && attachmentsInput.length === 0 && referenceUrls.length === 0) {
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        'Either task_description, attachments, or reference_urls must be provided.',
      );
    }

    const settings = this.settingsStore.getSettings();
    const defaults = this.settingsStore.getDefaults();
    const effectiveSelectedModel =
      params.selectedModel !== undefined ? params.selectedModel : settings.selectedModel;
    const effectiveThinkingLevel =
      params.thinkingLevel !== undefined ? params.thinkingLevel : settings.thinkingLevel;
    const taskId = generateTaskId();
    const repositoryRoot = params.repositoryRoot ?? null;
    const stagedAttachments = this.artifactStore.stageAttachments(taskId, attachmentsInput, {
      repositoryRoot,
    });
    const { mediaResolution, conflictWarning } = resolveAttachmentsMediaResolution(attachmentsInput);
    const title =
      params.title ??
      (hasText
        ? deriveTitle(params.taskDescription)
        : stagedAttachments.length > 0
          ? `Multimodal task (${stagedAttachments.length} attachment${stagedAttachments.length === 1 ? '' : 's'})`
          : `URL reference task (${referenceUrls.length} URL${referenceUrls.length === 1 ? '' : 's'})`);
    const previousTask = params.previousTaskId
      ? this.taskStore.getTask(params.previousTaskId)
      : null;
    const chatUrlLinkedTask =
      !previousTask && params.chatUrl
        ? this.taskStore.findLatestTaskByChatUrl(params.chatUrl)
        : null;
    const effectiveChatUrl = params.chatUrl ?? previousTask?.chatUrl ?? null;

    const budgetTokens = params.contextBudget ?? defaults.defaultContextBudgetTokens;

    let promptText: string;
    let manifest: ContextManifest;
    let summaryMarkdown: string;
    let deliveredRecords: DeliveredContextRecord[] = [];
    let estimatedTokensSaved = 0;

    const threadKey = this.resolveRootThreadKey(
      taskId,
      params.previousTaskId ?? chatUrlLinkedTask?.id ?? null,
    );
    const requestedMode = params.contextMode ?? 'auto';
    const effectiveMode =
      requestedMode === 'none'
        ? 'none'
        : requestedMode === 'auto' && (params.previousTaskId || effectiveChatUrl)
          ? 'delta'
          : requestedMode === 'delta'
            ? 'delta'
            : requestedMode === 'explore_first'
              ? 'explore_first'
              : requestedMode === 'tiered'
                ? 'tiered'
                : 'full';

    if (effectiveMode !== 'none' && repositoryRoot && fs.existsSync(repositoryRoot)) {
      const previousLedger = this.loadThreadContextLedger(
        threadKey,
        params.previousTaskId ?? chatUrlLinkedTask?.id,
        effectiveChatUrl,
      );
      const calibration =
        typeof this.taskStore.getTokenCalibrationMultiplier === 'function'
          ? this.taskStore.getTokenCalibrationMultiplier({ repositoryRoot })
          : {
              multiplier: 1,
              rawRatio: null,
              sampleCount: 0,
              calibrated: false,
              scope: 'none' as const,
            };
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
        contextMode: effectiveMode,
        fileCache: this.taskStore,
        ...(calibration.calibrated
          ? { tokenCalibrationMultiplier: calibration.multiplier }
          : {}),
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
        `- Model: ${effectiveSelectedModel ?? '(currently active in AI Studio)'}`,
        `- Thinking: ${effectiveThinkingLevel ?? 'Default'}`,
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
        `- Model: ${effectiveSelectedModel ?? '(currently active in AI Studio)'}`,
        `- Thinking: ${effectiveThinkingLevel ?? 'Default'}`,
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

    if (referenceUrls.length > 0) {
      const urlSection = formatReferenceUrlsSection(referenceUrls);
      promptText = promptText.length > 0 ? `${promptText}\n\n${urlSection}` : urlSection;
      manifest.estimatedTokens = Math.max(
        manifest.estimatedTokens,
        Math.max(1, Math.ceil(promptText.length / 4)),
      );
    }

    if (conflictWarning) {
      manifest.warnings.push(conflictWarning);
    }

    const uploadThreshold =
      params.contextUploadThresholdTokens ??
      defaults.contextUploadThresholdTokens ??
      DEFAULT_CONTEXT_UPLOAD_THRESHOLD_TOKENS;
    const fullEstimatedTokens = Math.max(
      manifest.estimatedTokens,
      promptText.length > 0 ? Math.max(1, Math.ceil(promptText.length / 4)) : 0,
    );

    let contextBundlePath: string | null = null;
    const finalAttachments = [...stagedAttachments];
    if (uploadThreshold > 0 && fullEstimatedTokens > uploadThreshold && promptText.length > 0) {
      contextBundlePath = this.artifactStore.writeContextBundle(taskId, promptText);
      finalAttachments.push(contextBundlePath);
      manifest.estimatedTokens = fullEstimatedTokens;
      manifest.warnings.push(
        `Bundled context (~${fullEstimatedTokens} est. tokens) exceeded upload threshold (${uploadThreshold}); attached as ${path.basename(contextBundlePath)}.`,
      );
      promptText = buildFileUploadCoverPrompt({
        taskType: params.taskType,
        taskDescription: params.taskDescription,
        bundleFileName: path.basename(contextBundlePath),
        estimatedTokens: fullEstimatedTokens,
        fileCount: manifest.files.length,
        ...(referenceUrls.length > 0 ? { referenceUrls } : {}),
      });
    }

    const artifactPaths = this.artifactStore.writePreparedArtifacts(
      taskId,
      promptText,
      manifest,
      summaryMarkdown,
    );

    const attachmentFingerprints = finalAttachments.map((filePath) => {
      const stat = fs.statSync(filePath);
      return `${filePath}:${stat.size}`;
    });
    if (mediaResolution) {
      attachmentFingerprints.push(`media_resolution:${mediaResolution}`);
    }
    for (const url of referenceUrls) {
      attachmentFingerprints.push(`url:${url}`);
    }

    const submissionHash = computeSubmissionHash({
      taskType: params.taskType,
      promptText,
      attachments: attachmentFingerprints,
      selectedModel: effectiveSelectedModel,
      thinkingLevel: effectiveThinkingLevel,
      systemInstructions: this.settingsStore.resolveEffectiveSystemInstructions(settings),
    });

    const created = this.taskStore.createTask(
      {
        id: taskId,
        taskType: params.taskType,
        title,
        description: params.taskDescription,
        repositoryRoot,
        selectedModel: effectiveSelectedModel,
        thinkingLevel: effectiveThinkingLevel,
        presetName: settings.presetName,
        systemProfileId: settings.systemProfileId,
        promptPath: artifactPaths.promptPath,
        contextManifestPath: artifactPaths.contextManifestPath,
        contextSummaryPath: artifactPaths.contextSummaryPath,
        attachments: finalAttachments,
        referenceUrls,
        mediaResolution,
        contextBundlePath,
        previousTaskId: params.previousTaskId ?? null,
        chatUrl: effectiveChatUrl,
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
        effectiveChatUrl,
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

  public beginSubmission(
    taskId: string,
    forceResubmit = false,
    overrides?: { selectedModel?: string | null; thinkingLevel?: ThinkingLevel | null },
  ): TaskRecord {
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
      ...(overrides?.selectedModel !== undefined ? { selectedModel: overrides.selectedModel } : {}),
      ...(overrides?.thinkingLevel !== undefined ? { thinkingLevel: overrides.thinkingLevel } : {}),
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
    if (completed.chatUrl) {
      const threadKey = this.resolveRootThreadKey(completed.id, completed.previousTaskId);
      this.taskStore.bindThreadLedgerChatUrl(threadKey, completed.chatUrl);
    }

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
    chatUrl?: string | null,
  ): Map<string, PriorLedgerEntry> | undefined {
    if (!previousTaskId && !chatUrl) {
      return undefined;
    }

    const persisted = this.taskStore.getThreadLedger(threadKey, chatUrl);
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

    if (!previousTaskId) {
      return undefined;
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
