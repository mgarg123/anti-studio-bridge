import fs from 'node:fs';
import path from 'node:path';
import { extractUnifiedDiffFromResponse } from '@aistudio-bridge/patch-engine';
import {
  type ContextManifest,
  type GenerationResult,
  AiStudioBridgeError,
  type AiStudioPaths,
  type TaskRecord,
  assertRealpathWithinBase,
  atomicWriteFileSync,
  ensureDirExists,
  resolveSafeSubpath,
} from '@aistudio-bridge/shared';

export interface PreparedTaskArtifactPaths {
  taskDir: string;
  taskJsonPath: string;
  promptPath: string;
  contextManifestPath: string;
  contextSummaryPath: string;
}

export class TaskArtifactStore {
  constructor(private readonly paths: AiStudioPaths) {
    ensureDirExists(this.paths.tasksDir);
    ensureDirExists(this.paths.resultsDir);
    ensureDirExists(this.paths.patchesDir);
  }

  public getTaskDir(taskId: string): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(taskId)) {
      throw new AiStudioBridgeError('INVALID_INPUT', `Invalid task ID format: ${taskId}`);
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

  public syncTaskSnapshot(task: TaskRecord): void {
    const taskDir = this.getTaskDir(task.id);
    ensureDirExists(taskDir);
    atomicWriteFileSync(path.join(taskDir, 'task.json'), JSON.stringify(task, null, 2));
  }

  public readPrompt(task: TaskRecord): string {
    if (!fs.existsSync(task.promptPath)) {
      throw new AiStudioBridgeError('NOT_FOUND', `Prompt file missing for task ${task.id}`);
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

    const responsePath = path.join(taskDir, 'aistudio-response.md');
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
        },
        null,
        2,
      ),
    );

    const resultCopyPath = path.join(this.paths.resultsDir, `${task.id}.md`);
    atomicWriteFileSync(resultCopyPath, responseContent);

    let patchPath: string | null = null;
    const extractedDiff = extractUnifiedDiffFromResponse(result.responseText);
    if (extractedDiff) {
      patchPath = resolveSafeSubpath(this.paths.patchesDir, `${task.id}.patch`);
      atomicWriteFileSync(patchPath, extractedDiff);
    }

    return { resultPath: responsePath, patchPath };
  }

  public readPatch(task: TaskRecord): string {
    const candidatePath =
      task.patchPath ?? resolveSafeSubpath(this.paths.patchesDir, `${task.id}.patch`);
    if (fs.existsSync(candidatePath)) {
      return fs.readFileSync(candidatePath, 'utf8');
    }

    // Fallback: extract from stored response if available
    const taskDir = this.getTaskDir(task.id);
    const responsePath = task.resultPath ?? path.join(taskDir, 'aistudio-response.md');
    if (fs.existsSync(responsePath)) {
      const responseText = fs.readFileSync(responsePath, 'utf8');
      const extracted = extractUnifiedDiffFromResponse(responseText);
      if (extracted) {
        fs.writeFileSync(candidatePath, extracted, 'utf8');
        return extracted;
      }
    }

    throw new AiStudioBridgeError(
      'NOT_FOUND',
      `No unified diff patch found for task ${task.id}.`,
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
    const responsePath = task.resultPath ?? path.join(taskDir, 'aistudio-response.md');
    if (!fs.existsSync(responsePath)) {
      throw new AiStudioBridgeError('NOT_FOUND', `Result not yet available for task ${task.id}`);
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
      text: buildCompactResultSummary(task, fullText, responsePath),
      resultPath: responsePath,
      metadata,
    };
  }
}

export function buildCompactResultSummary(
  task: TaskRecord,
  fullResponse: string,
  responsePath: string,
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

  // Strip fenced diff blocks from preview if patchPath already holds them
  const proseForPreview = task.patchPath
    ? trimmed.replace(/```(?:diff|patch|udiff)[\s\S]*?```/gi, '[Unified diff saved to patch file]').trim()
    : trimmed;

  const previewLimit = 900;
  const preview =
    proseForPreview.length <= previewLimit
      ? proseForPreview
      : `${proseForPreview.slice(0, previewLimit).trimEnd()}\n... [truncated; ${trimmed.length} chars total]`;

  const parts = [
    `Task ${task.id} (${task.status})`,
    `Model: ${task.selectedModel ?? 'Unknown'}`,
    `Thinking: ${task.thinkingLevel ?? 'Default'}`,
    ...(task.patchPath ? [`Patch: ${task.patchPath}`] : []),
    `Full response: ${responsePath}`,
  ];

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
