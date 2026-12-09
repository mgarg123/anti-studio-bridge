import fs from 'node:fs';
import path from 'node:path';
import {
  extractJsonPatchFromResponse,
  extractPatchFromResponse,
  extractUnifiedDiffFromResponse,
  parseUnifiedDiff,
  previewPatch,
} from '@anti-studio-bridge/patch-engine';
import {
  type ContextManifest,
  type GenerationResult,
  type AttachmentInputItem,
  AntiStudioBridgeError,
  type AntiStudioPaths,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_COUNT,
  SUPPORTED_IMAGE_EXTENSIONS,
  type TaskRecord,
  assertRealpathWithinBase,
  atomicWriteFileSync,
  ensureDirExists,
  resolveSafeSubpath,
} from '@anti-studio-bridge/shared';

export const DEFAULT_CONTEXT_UPLOAD_THRESHOLD_TOKENS = 35_000;

const MULTIMODAL_EXTRA_EXTENSIONS = [
  '.pdf',
  '.md',
  '.csv',
  '.mp3',
  '.wav',
  '.ogg',
  '.m4a',
  '.mp4',
  '.webm',
  '.mov',
] as const;

const BLOCKED_ATTACHMENT_BASENAME_RES: RegExp[] = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p12|pfx|crt|cer|jks|keystore)$/i,
  /^(?:id_rsa|id_ed25519|id_dsa|id_ecdsa)(?:\.pub)?$/i,
  /credentials.*\.json$/i,
  /secrets?.*\.json$/i,
];

export interface PreparedTaskArtifactPaths {
  taskDir: string;
  taskJsonPath: string;
  promptPath: string;
  contextManifestPath: string;
  contextSummaryPath: string;
}

export class TaskArtifactStore {
  constructor(private readonly paths: AntiStudioPaths) {
    ensureDirExists(this.paths.tasksDir);
    ensureDirExists(this.paths.resultsDir);
    ensureDirExists(this.paths.patchesDir);
  }

  public getTaskDir(taskId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) {
      throw new AntiStudioBridgeError('INVALID_INPUT', `Invalid task ID format: ${taskId}`);
    }
    return resolveSafeSubpath(this.paths.tasksDir, taskId);
  }

  public writePreparedArtifacts(
    taskId: string,
    promptText: string,
    manifest: ContextManifest,
    summaryMarkdown: string,
  ): PreparedTaskArtifactPaths {
    const taskDir = this.getTaskDir(taskId);
    ensureDirExists(taskDir);

    const taskJsonPath = path.join(taskDir, 'task.json');
    const promptPath = path.join(taskDir, 'prompt.md');
    const contextManifestPath = path.join(taskDir, 'context-manifest.json');
    const contextSummaryPath = path.join(taskDir, 'context-summary.md');

    atomicWriteFileSync(promptPath, promptText);
    atomicWriteFileSync(contextManifestPath, JSON.stringify(manifest, null, 2));
    atomicWriteFileSync(contextSummaryPath, summaryMarkdown);

    return {
      taskDir,
      taskJsonPath,
      promptPath,
      contextManifestPath,
      contextSummaryPath,
    };
  }

  public writeContextBundle(taskId: string, bundleContent: string): string {
    const taskDir = this.getTaskDir(taskId);
    ensureDirExists(taskDir);
    const bundlePath = path.join(taskDir, 'context-bundle.md');
    atomicWriteFileSync(bundlePath, bundleContent);
    return bundlePath;
  }

  /**
   * Validates multimodal attachments safely and copies them into `data/tasks/<taskId>/attachments/`.
   */
  public stageAttachments(
    taskId: string,
    sourcePaths: AttachmentInputItem[],
    options?: { repositoryRoot?: string | null },
  ): string[] {
    if (sourcePaths.length === 0) {
      return [];
    }
    if (sourcePaths.length > MAX_ATTACHMENT_COUNT) {
      throw new AntiStudioBridgeError(
        'INVALID_INPUT',
        `Too many attachments (${sourcePaths.length}). Maximum allowed is ${MAX_ATTACHMENT_COUNT}.`,
      );
    }

    const supportedExtensions = new Set<string>([
      ...SUPPORTED_IMAGE_EXTENSIONS,
      ...MULTIMODAL_EXTRA_EXTENSIONS,
    ]);
    const repoRoot = options?.repositoryRoot ? path.resolve(options.repositoryRoot) : null;

    const validated = sourcePaths.map((item) => {
      const rawPath = typeof item === 'string' ? item : item.path;
      const trimmed = rawPath.trim();
      if (!trimmed || trimmed.includes('\0')) {
        throw new AntiStudioBridgeError('INVALID_INPUT', `Invalid attachment path: ${rawPath}`);
      }

      let resolved: string;
      if (!path.isAbsolute(trimmed) && repoRoot) {
        resolved = resolveSafeSubpath(repoRoot, trimmed);
      } else {
        resolved = path.resolve(trimmed);
      }

      const baseName = path.basename(resolved);
      if (BLOCKED_ATTACHMENT_BASENAME_RES.some((re) => re.test(baseName))) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          `Attachment "${rawPath}" is blocked by secret/credential safety rules.`,
        );
      }

      if (!fs.existsSync(resolved)) {
        throw new AntiStudioBridgeError('INVALID_INPUT', `Attachment file not found: ${rawPath}`);
      }
      let realResolved = resolved;
      if (!path.isAbsolute(trimmed) && repoRoot) {
        const relPath = path.relative(repoRoot, resolved);
        realResolved = assertRealpathWithinBase(repoRoot, relPath);
      } else {
        realResolved = fs.realpathSync(resolved);
      }
      const stat = fs.statSync(realResolved);
      if (!stat.isFile()) {
        throw new AntiStudioBridgeError('INVALID_INPUT', `Attachment path is not a file: ${rawPath}`);
      }
      const ext = path.extname(realResolved).toLowerCase();
      if (!supportedExtensions.has(ext)) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          `Unsupported attachment format "${ext || '(none)'}" for "${rawPath}". Supported formats: ${Array.from(supportedExtensions).join(', ')}.`,
        );
      }
      if (stat.size > MAX_ATTACHMENT_BYTES) {
        throw new AntiStudioBridgeError(
          'INVALID_INPUT',
          `Attachment "${rawPath}" exceeds maximum size of ${Math.round(MAX_ATTACHMENT_BYTES / (1024 * 1024))} MB.`,
        );
      }
      return { resolved: realResolved, ext };
    });

    const attachmentsDir = path.join(this.getTaskDir(taskId), 'attachments');
    ensureDirExists(attachmentsDir);

    return validated.map(({ resolved, ext }, idx) => {
      const base = path.basename(resolved, ext).replace(/[^a-zA-Z0-9._-]+/g, '_') || 'image';
      const prefix = String(idx + 1).padStart(2, '0');
      const destPath = path.join(attachmentsDir, `${prefix}-${base}${ext}`);
      fs.copyFileSync(resolved, destPath);
      return destPath;
    });
  }

  public syncTaskSnapshot(task: TaskRecord): void {
    const taskDir = this.getTaskDir(task.id);
    ensureDirExists(taskDir);
    atomicWriteFileSync(path.join(taskDir, 'task.json'), JSON.stringify(task, null, 2));
  }

  public readPrompt(task: TaskRecord): string {
    if (!fs.existsSync(task.promptPath)) {
      throw new AntiStudioBridgeError('NOT_FOUND', `Prompt file missing for task ${task.id}`);
    }
    return fs.readFileSync(task.promptPath, 'utf8');
  }

  public readContextManifest(task: TaskRecord): string {
    if (!task.contextManifestPath) {
      return JSON.stringify({ taskId: task.id, files: [] }, null, 2);
    }
    const relPath = path.isAbsolute(task.contextManifestPath)
      ? path.relative(path.resolve(this.paths.tasksDir), path.resolve(task.contextManifestPath))
      : task.contextManifestPath;
    const safePath = assertRealpathWithinBase(this.paths.tasksDir, relPath);
    if (!fs.existsSync(safePath)) {
      return JSON.stringify({ taskId: task.id, files: [] }, null, 2);
    }
    return fs.readFileSync(safePath, 'utf8');
  }

  public writeGenerationResult(
    task: TaskRecord,
    result: GenerationResult,
  ): { resultPath: string; patchPath: string | null } {
    const taskDir = this.getTaskDir(task.id);
    ensureDirExists(taskDir);

    const responsePath = path.join(taskDir, 'anti-studio-response.md');
    const metadataPath = path.join(taskDir, 'metadata.json');

    const responseContent = result.thinkingText
      ? `${result.responseText}\n\n---\n\n## Model Thinking Trace\n\n${result.thinkingText}\n`
      : `${result.responseText}\n`;

    atomicWriteFileSync(responsePath, responseContent);
    atomicWriteFileSync(
      metadataPath,
      JSON.stringify(
        {
          taskId: result.taskId,
          modelUsed: result.modelUsed,
          thinkingLevel: result.thinkingLevel,
          durationMs: result.durationMs,
          appliedSettings: result.appliedSettings,
          extractedAt: result.extractedAt,
          actualTokens: result.actualTokens ?? null,
          tokenDelta: result.tokenDelta ?? null,
        },
        null,
        2,
      ),
    );

    const resultCopyPath = path.join(this.paths.resultsDir, `${task.id}.md`);
    atomicWriteFileSync(resultCopyPath, responseContent);

    let patchPath: string | null = null;
    try {
      const extracted = extractPatchFromResponse(
        result.responseText,
        task.repositoryRoot ?? undefined,
      );
      if (extracted) {
        patchPath = resolveSafeSubpath(this.paths.patchesDir, `${task.id}.patch`);
        atomicWriteFileSync(patchPath, extracted.patchText);
      }
    } catch {
      // Fallback to raw unified diff if JSON edit conversion fails; preview_patch will surface exact mismatch
      const fallbackDiff = extractUnifiedDiffFromResponse(result.responseText);
      if (fallbackDiff) {
        patchPath = resolveSafeSubpath(this.paths.patchesDir, `${task.id}.patch`);
        atomicWriteFileSync(patchPath, fallbackDiff);
      }
    }

    return { resultPath: responsePath, patchPath };
  }

  public readPatch(task: TaskRecord, repositoryRootOverride?: string): string {
    const candidatePath =
      task.patchPath ?? resolveSafeSubpath(this.paths.patchesDir, `${task.id}.patch`);
    if (fs.existsSync(candidatePath)) {
      return fs.readFileSync(candidatePath, 'utf8');
    }

    // Fallback: extract unified diff or convert JSON edit payload from stored response
    const taskDir = this.getTaskDir(task.id);
    const responsePath = task.resultPath ?? path.join(taskDir, 'anti-studio-response.md');
    if (fs.existsSync(responsePath)) {
      const responseText = fs.readFileSync(responsePath, 'utf8');
      const extracted = extractPatchFromResponse(
        responseText,
        repositoryRootOverride ?? task.repositoryRoot ?? undefined,
      );
      if (extracted) {
        atomicWriteFileSync(candidatePath, extracted.patchText);
        return extracted.patchText;
      }
    }

    throw new AntiStudioBridgeError(
      'NOT_FOUND',
      `No unified diff or JSON edit patch found for task ${task.id}.`,
    );
  }

  public readResult(
    task: TaskRecord,
    mode: 'compact' | 'full',
  ): {
    text: string;
    resultPath: string | null;
    metadata: Record<string, unknown> | null;
  } {
    const taskDir = this.getTaskDir(task.id);
    const responsePath = task.resultPath ?? path.join(taskDir, 'anti-studio-response.md');
    if (!fs.existsSync(responsePath)) {
      throw new AntiStudioBridgeError('NOT_FOUND', `Result not yet available for task ${task.id}`);
    }

    const fullText = fs.readFileSync(responsePath, 'utf8');
    const metadataPath = path.join(taskDir, 'metadata.json');
    const metadata = fs.existsSync(metadataPath)
      ? (JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as Record<string, unknown>)
      : null;

    if (mode === 'full') {
      return { text: fullText, resultPath: responsePath, metadata };
    }

    return {
      text: buildCompactResultSummary(task, fullText, responsePath, metadata),
      resultPath: responsePath,
      metadata,
    };
  }
}

export function buildCompactResultSummary(
  task: TaskRecord,
  fullResponse: string,
  responsePath: string,
  metadata?: Record<string, unknown> | null,
): string {
  // Strip thinking trace appendix from compact summary so Antigravity sees the final answer only
  const mainBody = fullResponse.split(/\n---\s*\n## Model Thinking Trace\b/)[0] ?? fullResponse;
  const trimmed = mainBody.trim();
  const lines = trimmed.split('\n');

  const headings = lines
    .filter((line) => /^#{1,3}\s+/.test(line.trim()))
    .slice(0, 8)
    .map((line) => `- ${line.trim()}`);

  const findings = lines
    .map((line) => line.trim())
    .filter((line) =>
      /^(?:[-*]|\d+\.)\s+.*(?:critical|high|major|medium|minor|warning|bug|error|security|vulnerability|fix|recommend|issue)/i.test(
        line,
      ),
    )
    .slice(0, 10)
    .map((line) => (line.length > 180 ? `${line.slice(0, 177)}...` : line));

  const referencedFiles = Array.from(
    new Set(
      (trimmed.match(/(?:packages|apps|src|tests|config|docs)\/[A-Za-z0-9_./-]+\.[a-z0-9]+/g) ?? []),
    ),
  ).slice(0, 12);

  const jsonPatch = extractJsonPatchFromResponse(trimmed);
  let patchSummaryLines: string[] = [];
  if (task.patchPath && fs.existsSync(task.patchPath)) {
    try {
      const patchText = fs.readFileSync(task.patchPath, 'utf8');
      if (task.repositoryRoot && fs.existsSync(task.repositoryRoot)) {
        const preview = previewPatch(patchText, task.repositoryRoot);
        patchSummaryLines = [
          `Patch Status: ${preview.canApplySafely ? 'READY (canApplySafely: true)' : `ISSUES (${preview.issues.map((i) => `${i.filePath}: ${i.code}`).join('; ')})`} (+${preview.totalInsertions}/-${preview.totalDeletions})`,
          'Patch Files:',
          ...preview.files.map(
            (f) => `- ${f.path} [${f.kind}] (+${f.insertions}/-${f.deletions}, ${f.hunkCount} hunk(s))`,
          ),
        ];
      } else {
        const parsed = parseUnifiedDiff(patchText);
        patchSummaryLines = [
          `Patch Files (${parsed.files.length}):`,
          ...parsed.files.map((f) => `- ${f.targetPath} [${f.kind}] (${f.hunks.length} hunk(s))`),
        ];
      }
    } catch {
      // Non-fatal if patch summary inspection fails
    }
  }

  // Strip fenced diff/json-patch blocks from preview if patchPath already holds them
  let proseForPreview = task.patchPath
    ? trimmed.replace(/```(?:diff|patch|udiff)[\s\S]*?```/gi, '[Unified diff saved to patch file]').trim()
    : trimmed;
  if (task.patchPath && jsonPatch) {
    proseForPreview = proseForPreview
      .replace(/```(?:json|jsonc)?\s*\r?\n[\s\S]*?"files"[\s\S]*?```/gi, '[JSON edits converted to patch file]')
      .trim();
    if (proseForPreview.startsWith('{') && proseForPreview.includes('"files"')) {
      proseForPreview = jsonPatch.summary ?? '[JSON edits converted to patch file]';
    }
  }

  const previewLimit = 900;
  const preview =
    proseForPreview.length <= previewLimit
      ? proseForPreview
      : `${proseForPreview.slice(0, previewLimit).trimEnd()}\n... [truncated; ${trimmed.length} chars total]`;

  const actualTokens =
    typeof metadata?.['actualTokens'] === 'number' && metadata['actualTokens'] > 0
      ? metadata['actualTokens']
      : null;
  const tokenDelta =
    typeof metadata?.['tokenDelta'] === 'number' && metadata['tokenDelta'] > 0
      ? metadata['tokenDelta']
      : null;

  const tokenLine =
    actualTokens !== null
      ? tokenDelta !== null && tokenDelta < actualTokens
        ? `Tokens (AI Studio): ${actualTokens.toLocaleString('en-US')} (+${tokenDelta.toLocaleString('en-US')} this turn)`
        : `Tokens (AI Studio): ${actualTokens.toLocaleString('en-US')}`
      : null;

  const parts = [
    `Task ${task.id} (${task.status})`,
    `Model: ${task.selectedModel ?? 'Unknown'}`,
    `Thinking: ${task.thinkingLevel ?? 'Default'}`,
    ...(tokenLine ? [tokenLine] : []),
    ...(task.patchPath ? [`Patch: ${task.patchPath}`] : []),
    `Full response: ${responsePath}`,
  ];

  if (jsonPatch?.summary) {
    parts.push('', `Summary: ${jsonPatch.summary}`);
  }
  if (patchSummaryLines.length > 0) {
    parts.push('', ...patchSummaryLines);
  }
  if (headings.length > 0) {
    parts.push('', 'Sections:', ...headings);
  }
  if (findings.length > 0) {
    parts.push('', 'Key Findings / Actions:', ...findings);
  }
  if (referencedFiles.length > 0) {
    parts.push('', `Referenced Files (${referencedFiles.length}): ${referencedFiles.join(', ')}`);
  }

  parts.push('', 'Preview:', preview);
  return parts.join('\n');
}
