import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import {
  AntiStudioBridgeError,
  type TaskError,
  type TaskRecord,
  type TaskStatus,
  type TaskType,
  type ThinkingLevel,
  VALID_TASK_TRANSITIONS,
  ensureDirExists,
} from '@anti-studio-bridge/shared';

interface TaskRow {
  id: string;
  task_type: string;
  title: string;
  description: string;
  repository_root: string | null;
  status: string;
  selected_model: string | null;
  thinking_level: string | null;
  preset_name: string | null;
  system_profile_id: string | null;
  prompt_path: string;
  context_manifest_path: string | null;
  context_summary_path: string | null;
  attachments_json: string | null;
  result_path: string | null;
  patch_path: string | null;
  previous_task_id: string | null;
  chat_url: string | null;
  submission_hash: string | null;
  error_json: string | null;
  created_at: string;
  updated_at: string;
  submitted_at: string | null;
  completed_at: string | null;
}

export type ContextLedgerFidelity = 'index' | 'skeleton' | 'sliced' | 'full';

export interface ThreadContextLedgerEntry {
  threadKey: string;
  relativePath: string;
  fidelity: ContextLedgerFidelity;
  intervals: Array<[number, number]>;
  contentSha256: string;
  lastTaskId: string;
  snapshotText: string | null;
  updatedAt: string;
}

export interface UpsertThreadLedgerEntryInput {
  relativePath: string;
  fidelity: ContextLedgerFidelity;
  intervals: Array<[number, number]>;
  contentSha256: string;
  lastTaskId: string;
  snapshotText?: string | null;
}

interface LedgerRow {
  thread_key: string;
  relative_path: string;
  fidelity: string;
  intervals_json: string;
  content_sha256: string;
  last_task_id: string;
  snapshot_text: string | null;
  updated_at: string;
}

const FIDELITY_RANK: Record<ContextLedgerFidelity, number> = {
  index: 0,
  skeleton: 1,
  sliced: 2,
  full: 3,
};

export interface CreateTaskInput {
  id: string;
  taskType: TaskType;
  title: string;
  description: string;
  repositoryRoot: string | null;
  selectedModel: string | null;
  thinkingLevel: ThinkingLevel | null;
  presetName: string | null;
  systemProfileId: string | null;
  promptPath: string;
  contextManifestPath: string | null;
  contextSummaryPath: string | null;
  attachments?: string[];
  previousTaskId?: string | null;
  chatUrl?: string | null;
  submissionHash: string | null;
}

export class TaskStore {
  private readonly db: DatabaseSync;

  constructor(databasePath: string) {
    ensureDirExists(path.dirname(databasePath));
    this.db = new DatabaseSync(databasePath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.migrate();
    this.reconcileInterruptedTasks();
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error if transaction is already closed
      }
      throw err;
    }
  }

  /**
   * Marks any orphaned SUBMITTING/THINKING/GENERATING tasks from a prior crashed process as FAILED.
   */
  public reconcileInterruptedTasks(): number {
    const now = new Date().toISOString();
    const orphaned = this.db
      .prepare("SELECT id, status FROM tasks WHERE status IN ('SUBMITTING', 'THINKING', 'GENERATING', 'FETCHING_CONTEXT')")
      .all() as Array<{ id: string; status: TaskStatus }>;

    if (orphaned.length === 0) {
      return 0;
    }

    const updateStmt = this.db.prepare(`
      UPDATE tasks SET
        status = 'FAILED',
        error_json = @errorJson,
        completed_at = @now,
        updated_at = @now
      WHERE id = @id
    `);
    const eventStmt = this.db.prepare(`
      INSERT INTO task_events (task_id, from_status, to_status, message, created_at)
      VALUES (?, ?, 'FAILED', ?, ?)
    `);

    this.transaction(() => {
      for (const row of orphaned) {
        const errorJson = JSON.stringify({
          code: 'SERVER_RESTARTED',
          message: `Task interrupted while in ${row.status} due to server restart.`,
        });
        updateStmt.run({ id: row.id, errorJson, now });
        eventStmt.run(
          row.id,
          row.status,
          'Reconciled interrupted task after server restart',
          now,
        );
      }
    });
    return orphaned.length;
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        task_type TEXT NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        repository_root TEXT,
        status TEXT NOT NULL,
        selected_model TEXT,
        thinking_level TEXT,
        preset_name TEXT,
        system_profile_id TEXT,
        prompt_path TEXT NOT NULL,
        context_manifest_path TEXT,
        context_summary_path TEXT,
        attachments_json TEXT,
        result_path TEXT,
        patch_path TEXT,
        previous_task_id TEXT,
        chat_url TEXT,
        submission_hash TEXT,
        error_json TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        submitted_at TEXT,
        completed_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_status_created
        ON tasks (status, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_tasks_submission_hash
        ON tasks (submission_hash);

      CREATE TABLE IF NOT EXISTS task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        from_status TEXT,
        to_status TEXT NOT NULL,
        message TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS runtime_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_telemetry (
        task_id TEXT PRIMARY KEY,
        task_type TEXT NOT NULL,
        model_used TEXT,
        thinking_level TEXT,
        status TEXT NOT NULL,
        estimated_prompt_tokens INTEGER NOT NULL DEFAULT 0,
        actual_tokens INTEGER NOT NULL DEFAULT 0,
        token_delta INTEGER NOT NULL DEFAULT 0,
        files_bundled INTEGER NOT NULL DEFAULT 0,
        files_sliced INTEGER NOT NULL DEFAULT 0,
        context_mode TEXT,
        pull_rounds INTEGER NOT NULL DEFAULT 0,
        skeleton_files INTEGER NOT NULL DEFAULT 0,
        full_files INTEGER NOT NULL DEFAULT 0,
        estimated_tokens_saved INTEGER NOT NULL DEFAULT 0,
        compact_response_chars INTEGER NOT NULL DEFAULT 0,
        full_response_chars INTEGER NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_telemetry_created
        ON task_telemetry (created_at DESC);

      CREATE TABLE IF NOT EXISTS thread_context_ledger (
        thread_key TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        fidelity TEXT NOT NULL,
        intervals_json TEXT NOT NULL,
        content_sha256 TEXT NOT NULL,
        last_task_id TEXT NOT NULL,
        snapshot_text TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (thread_key, relative_path)
      );

      CREATE INDEX IF NOT EXISTS idx_ledger_last_task
        ON thread_context_ledger (last_task_id);
    `);

    this.ensureTaskColumns();
    this.ensureTelemetryColumns();
    this.backfillMissingTelemetry();
  }

  private ensureTaskColumns(): void {
    const columns = this.db
      .prepare('PRAGMA table_info(tasks)')
      .all() as Array<{ name: string }>;
    const existing = new Set(columns.map((c) => c.name));
    if (!existing.has('attachments_json')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN attachments_json TEXT');
    }
    if (!existing.has('previous_task_id')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN previous_task_id TEXT');
    }
    if (!existing.has('chat_url')) {
      this.db.exec('ALTER TABLE tasks ADD COLUMN chat_url TEXT');
    }
  }

  private ensureTelemetryColumns(): void {
    const columns = this.db
      .prepare('PRAGMA table_info(task_telemetry)')
      .all() as Array<{ name: string }>;
    const existing = new Set(columns.map((c) => c.name));
    if (!existing.has('actual_tokens')) {
      this.db.exec('ALTER TABLE task_telemetry ADD COLUMN actual_tokens INTEGER NOT NULL DEFAULT 0');
    }
    if (!existing.has('token_delta')) {
      this.db.exec('ALTER TABLE task_telemetry ADD COLUMN token_delta INTEGER NOT NULL DEFAULT 0');
    }
    if (!existing.has('context_mode')) {
      this.db.exec('ALTER TABLE task_telemetry ADD COLUMN context_mode TEXT');
    }
    if (!existing.has('pull_rounds')) {
      this.db.exec('ALTER TABLE task_telemetry ADD COLUMN pull_rounds INTEGER NOT NULL DEFAULT 0');
    }
    if (!existing.has('skeleton_files')) {
      this.db.exec('ALTER TABLE task_telemetry ADD COLUMN skeleton_files INTEGER NOT NULL DEFAULT 0');
    }
    if (!existing.has('full_files')) {
      this.db.exec('ALTER TABLE task_telemetry ADD COLUMN full_files INTEGER NOT NULL DEFAULT 0');
    }
    if (!existing.has('estimated_tokens_saved')) {
      this.db.exec('ALTER TABLE task_telemetry ADD COLUMN estimated_tokens_saved INTEGER NOT NULL DEFAULT 0');
    }
  }

  private backfillMissingTelemetry(): void {
    const missing = this.db
      .prepare(
        `SELECT id, task_type, selected_model, thinking_level, status, error_json, created_at, updated_at
         FROM tasks
         WHERE id NOT IN (SELECT task_id FROM task_telemetry)`,
      )
      .all() as Array<Record<string, unknown>>;

    if (missing.length === 0) {
      return;
    }

    const insertStmt = this.db.prepare(
      `INSERT OR IGNORE INTO task_telemetry (
         task_id, task_type, model_used, thinking_level, status,
         estimated_prompt_tokens, files_bundled, files_sliced,
         compact_response_chars, full_response_chars, duration_ms,
         error_code, created_at, updated_at
       ) VALUES (
         @taskId, @taskType, @modelUsed, @thinkingLevel, @status,
         0, 0, 0, 0, 0, 0,
         @errorCode, @createdAt, @updatedAt
       )`,
    );

    this.transaction(() => {
      for (const row of missing) {
        let errorCode: string | null = null;
        if (typeof row['error_json'] === 'string' && row['error_json']) {
          try {
            const parsed = JSON.parse(row['error_json']) as { code?: unknown };
            if (typeof parsed.code === 'string') {
              errorCode = parsed.code;
            }
          } catch {
            // Ignore malformed historical error JSON
          }
        }
        insertStmt.run({
          taskId: String(row['id']),
          taskType: String(row['task_type']),
          modelUsed: (row['selected_model'] as string | null) ?? null,
          thinkingLevel: (row['thinking_level'] as string | null) ?? null,
          status: String(row['status']),
          errorCode,
          createdAt: String(row['created_at']),
          updatedAt: String(row['updated_at']),
        });
      }
    });
  }

  public createTask(input: CreateTaskInput, initialStatus: TaskStatus = 'CREATED'): TaskRecord {
    const now = new Date().toISOString();
    const insertTask = this.db.prepare(`
      INSERT INTO tasks (
        id, task_type, title, description, repository_root, status,
        selected_model, thinking_level, preset_name, system_profile_id,
        prompt_path, context_manifest_path, context_summary_path,
        attachments_json, previous_task_id, chat_url, submission_hash, created_at, updated_at
      ) VALUES (
        @id, @taskType, @title, @description, @repositoryRoot, @status,
        @selectedModel, @thinkingLevel, @presetName, @systemProfileId,
        @promptPath, @contextManifestPath, @contextSummaryPath,
        @attachmentsJson, @previousTaskId, @chatUrl, @submissionHash, @now, @now
      )
    `);
    const insertEvent = this.db.prepare(`
      INSERT INTO task_events (task_id, from_status, to_status, message, created_at)
      VALUES (?, NULL, ?, ?, ?)
    `);

    this.transaction(() => {
      insertTask.run({
        id: input.id,
        taskType: input.taskType,
        title: input.title,
        description: input.description,
        repositoryRoot: input.repositoryRoot ?? null,
        selectedModel: input.selectedModel ?? null,
        thinkingLevel: input.thinkingLevel ?? null,
        presetName: input.presetName ?? null,
        systemProfileId: input.systemProfileId ?? null,
        promptPath: input.promptPath,
        contextManifestPath: input.contextManifestPath ?? null,
        contextSummaryPath: input.contextSummaryPath ?? null,
        attachmentsJson: JSON.stringify(input.attachments ?? []),
        previousTaskId: input.previousTaskId ?? null,
        chatUrl: input.chatUrl ?? null,
        submissionHash: input.submissionHash ?? null,
        status: initialStatus,
        now,
      });
      insertEvent.run(input.id, initialStatus, 'Task created', now);
    });

    return this.getTaskOrThrow(input.id);
  }

  public getTask(taskId: string): TaskRecord | null {
    const row = this.db
      .prepare('SELECT * FROM tasks WHERE id = ?')
      .get(taskId) as TaskRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  public getTaskOrThrow(taskId: string): TaskRecord {
    const task = this.getTask(taskId);
    if (!task) {
      throw new AntiStudioBridgeError('NOT_FOUND', `Task not found: ${taskId}`);
    }
    return task;
  }

  public listTasks(options?: { status?: TaskStatus; limit?: number }): TaskRecord[] {
    const limit = options?.limit ?? 20;
    const rows = options?.status
      ? (this.db
          .prepare('SELECT * FROM tasks WHERE status = ? ORDER BY created_at DESC LIMIT ?')
          .all(options.status, limit) as unknown as TaskRow[])
      : (this.db
          .prepare('SELECT * FROM tasks ORDER BY created_at DESC LIMIT ?')
          .all(limit) as unknown as TaskRow[]);
    return rows.map((row) => this.mapRow(row));
  }

  public findCompletedBySubmissionHash(submissionHash: string): TaskRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE submission_hash = ? AND status = 'COMPLETED'
         ORDER BY completed_at DESC LIMIT 1`,
      )
      .get(submissionHash) as TaskRow | undefined;
    return row ? this.mapRow(row) : null;
  }

  public transitionTask(
    taskId: string,
    toStatus: TaskStatus,
    options?: {
      message?: string;
      selectedModel?: string | null;
      thinkingLevel?: ThinkingLevel | null;
      resultPath?: string | null;
      patchPath?: string | null;
      chatUrl?: string | null;
      error?: TaskError | null;
    },
  ): TaskRecord {
    const now = new Date().toISOString();

    this.transaction(() => {
      const current = this.getTaskOrThrow(taskId);
      const allowed = VALID_TASK_TRANSITIONS[current.status];
      if (!allowed.includes(toStatus)) {
        throw new AntiStudioBridgeError(
          'INVALID_STATE_TRANSITION',
          `Cannot transition task ${taskId} from ${current.status} to ${toStatus}`,
          { details: { taskId, from: current.status, to: toStatus } },
        );
      }

      const submittedAt =
        toStatus === 'SUBMITTING' ? (current.submittedAt ?? now) : current.submittedAt;
      const completedAt =
        toStatus === 'COMPLETED' || toStatus === 'FAILED' || toStatus === 'CANCELLED'
          ? now
          : current.completedAt;

      this.db
        .prepare(
          `UPDATE tasks SET
            status = @status,
            selected_model = @selectedModel,
            thinking_level = @thinkingLevel,
            result_path = @resultPath,
            patch_path = @patchPath,
            chat_url = @chatUrl,
            error_json = @errorJson,
            submitted_at = @submittedAt,
            completed_at = @completedAt,
            updated_at = @updatedAt
          WHERE id = @id`,
        )
        .run({
          id: taskId,
          status: toStatus,
          selectedModel:
            options?.selectedModel !== undefined
              ? options.selectedModel
              : current.selectedModel,
          thinkingLevel:
            options?.thinkingLevel !== undefined
              ? options.thinkingLevel
              : current.thinkingLevel,
          resultPath:
            options?.resultPath !== undefined ? options.resultPath : current.resultPath,
          patchPath:
            options?.patchPath !== undefined ? options.patchPath : current.patchPath,
          chatUrl: options?.chatUrl !== undefined ? options.chatUrl : current.chatUrl,
          errorJson:
            options?.error !== undefined
              ? options.error
                ? JSON.stringify(options.error)
                : null
              : current.error
                ? JSON.stringify(current.error)
                : null,
          submittedAt,
          completedAt,
          updatedAt: now,
        });

      this.db
        .prepare(
          `INSERT INTO task_events (task_id, from_status, to_status, message, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(taskId, current.status, toStatus, options?.message ?? null, now);
    });
    return this.getTaskOrThrow(taskId);
  }

  public getSetting<T>(key: string): T | null {
    const row = this.db
      .prepare('SELECT value_json FROM runtime_settings WHERE key = ?')
      .get(key) as { value_json: string } | undefined;
    if (!row) {
      return null;
    }
    return JSON.parse(row.value_json) as T;
  }

  public setSetting(key: string, value: unknown): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO runtime_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), now);
  }

  public getThreadLedger(threadKey: string): Map<string, ThreadContextLedgerEntry> {
    const rows = this.db
      .prepare('SELECT * FROM thread_context_ledger WHERE thread_key = ?')
      .all(threadKey) as unknown as LedgerRow[];
    const map = new Map<string, ThreadContextLedgerEntry>();
    for (const row of rows) {
      map.set(row.relative_path, {
        threadKey: row.thread_key,
        relativePath: row.relative_path,
        fidelity: parseLedgerFidelity(row.fidelity),
        intervals: parseIntervalsJson(row.intervals_json),
        contentSha256: row.content_sha256,
        lastTaskId: row.last_task_id,
        snapshotText: row.snapshot_text,
        updatedAt: row.updated_at,
      });
    }
    return map;
  }

  public upsertThreadLedgerEntries(
    threadKey: string,
    entries: UpsertThreadLedgerEntryInput[],
  ): void {
    if (entries.length === 0) {
      return;
    }
    const now = new Date().toISOString();
    const selectExisting = this.db.prepare(
      'SELECT * FROM thread_context_ledger WHERE thread_key = ? AND relative_path = ?',
    );
    const upsertStmt = this.db.prepare(`
      INSERT INTO thread_context_ledger (
        thread_key, relative_path, fidelity, intervals_json,
        content_sha256, last_task_id, snapshot_text, updated_at
      ) VALUES (
        @threadKey, @relativePath, @fidelity, @intervalsJson,
        @contentSha256, @lastTaskId, @snapshotText, @now
      )
      ON CONFLICT(thread_key, relative_path) DO UPDATE SET
        fidelity = excluded.fidelity,
        intervals_json = excluded.intervals_json,
        content_sha256 = excluded.content_sha256,
        last_task_id = excluded.last_task_id,
        snapshot_text = excluded.snapshot_text,
        updated_at = excluded.updated_at
    `);

    this.transaction(() => {
      for (const entry of entries) {
        const existing = selectExisting.get(threadKey, entry.relativePath) as LedgerRow | undefined;
        let nextFidelity: ContextLedgerFidelity = entry.fidelity;
        let nextIntervals = normalizeIntervalTuples(entry.intervals);
        let nextSnapshot: string | null = entry.snapshotText ?? null;

        if (existing && existing.content_sha256 === entry.contentSha256) {
          const prevFidelity = parseLedgerFidelity(existing.fidelity);
          if (FIDELITY_RANK[prevFidelity] > FIDELITY_RANK[nextFidelity]) {
            nextFidelity = prevFidelity;
          }
          const prevIntervals = parseIntervalsJson(existing.intervals_json);
          nextIntervals = normalizeIntervalTuples([...prevIntervals, ...nextIntervals]);
          if (nextSnapshot === null && existing.snapshot_text !== null) {
            nextSnapshot = existing.snapshot_text;
          }
        }

        upsertStmt.run({
          threadKey,
          relativePath: entry.relativePath,
          fidelity: nextFidelity,
          intervalsJson: JSON.stringify(nextIntervals),
          contentSha256: entry.contentSha256,
          lastTaskId: entry.lastTaskId,
          snapshotText: nextSnapshot,
          now,
        });
      }
    });
  }

  public pruneOrphanedLedgerRows(): number {
    const info = this.db
      .prepare(
        `DELETE FROM thread_context_ledger
         WHERE thread_key NOT IN (SELECT id FROM tasks)
           AND last_task_id NOT IN (SELECT id FROM tasks)`,
      )
      .run();
    return Number(info.changes);
  }

  public upsertTelemetry(entry: {
    taskId: string;
    taskType: TaskType;
    modelUsed?: string | null;
    thinkingLevel?: ThinkingLevel | null;
    status: TaskStatus;
    estimatedPromptTokens?: number;
    actualTokens?: number;
    tokenDelta?: number;
    filesBundled?: number;
    filesSliced?: number;
    contextMode?: string | null;
    pullRounds?: number;
    skeletonFiles?: number;
    fullFiles?: number;
    estimatedTokensSaved?: number;
    compactResponseChars?: number;
    fullResponseChars?: number;
    durationMs?: number;
    errorCode?: string | null;
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO task_telemetry (
          task_id, task_type, model_used, thinking_level, status,
          estimated_prompt_tokens, actual_tokens, token_delta,
          files_bundled, files_sliced,
          context_mode, pull_rounds, skeleton_files, full_files, estimated_tokens_saved,
          compact_response_chars, full_response_chars, duration_ms, error_code,
          created_at, updated_at
        ) VALUES (
          @taskId, @taskType, @modelUsed, @thinkingLevel, @status,
          @estimatedPromptTokens, @actualTokens, @tokenDelta,
          @filesBundled, @filesSliced,
          @contextMode, @pullRounds, @skeletonFiles, @fullFiles, @estimatedTokensSaved,
          @compactResponseChars, @fullResponseChars, @durationMs, @errorCode,
          @now, @now
        )
        ON CONFLICT(task_id) DO UPDATE SET
          model_used = COALESCE(excluded.model_used, task_telemetry.model_used),
          thinking_level = COALESCE(excluded.thinking_level, task_telemetry.thinking_level),
          status = excluded.status,
          estimated_prompt_tokens = CASE WHEN excluded.estimated_prompt_tokens > 0 THEN excluded.estimated_prompt_tokens ELSE task_telemetry.estimated_prompt_tokens END,
          actual_tokens = CASE WHEN excluded.actual_tokens > 0 THEN excluded.actual_tokens ELSE task_telemetry.actual_tokens END,
          token_delta = CASE WHEN excluded.token_delta > 0 THEN excluded.token_delta ELSE task_telemetry.token_delta END,
          files_bundled = CASE WHEN excluded.files_bundled > 0 THEN excluded.files_bundled ELSE task_telemetry.files_bundled END,
          files_sliced = CASE WHEN excluded.files_sliced > 0 THEN excluded.files_sliced ELSE task_telemetry.files_sliced END,
          context_mode = COALESCE(excluded.context_mode, task_telemetry.context_mode),
          pull_rounds = CASE WHEN excluded.pull_rounds > 0 THEN excluded.pull_rounds ELSE task_telemetry.pull_rounds END,
          skeleton_files = CASE WHEN excluded.skeleton_files > 0 THEN excluded.skeleton_files ELSE task_telemetry.skeleton_files END,
          full_files = CASE WHEN excluded.full_files > 0 THEN excluded.full_files ELSE task_telemetry.full_files END,
          estimated_tokens_saved = CASE WHEN excluded.estimated_tokens_saved > 0 THEN excluded.estimated_tokens_saved ELSE task_telemetry.estimated_tokens_saved END,
          compact_response_chars = CASE WHEN excluded.compact_response_chars > 0 THEN excluded.compact_response_chars ELSE task_telemetry.compact_response_chars END,
          full_response_chars = CASE WHEN excluded.full_response_chars > 0 THEN excluded.full_response_chars ELSE task_telemetry.full_response_chars END,
          duration_ms = CASE WHEN excluded.duration_ms > 0 THEN excluded.duration_ms ELSE task_telemetry.duration_ms END,
          error_code = excluded.error_code,
          updated_at = excluded.updated_at`,
      )
      .run({
        taskId: entry.taskId,
        taskType: entry.taskType,
        modelUsed: entry.modelUsed ?? null,
        thinkingLevel: entry.thinkingLevel ?? null,
        status: entry.status,
        estimatedPromptTokens: entry.estimatedPromptTokens ?? 0,
        actualTokens: entry.actualTokens ?? 0,
        tokenDelta: entry.tokenDelta ?? 0,
        filesBundled: entry.filesBundled ?? 0,
        filesSliced: entry.filesSliced ?? 0,
        contextMode: entry.contextMode ?? null,
        pullRounds: entry.pullRounds ?? 0,
        skeletonFiles: entry.skeletonFiles ?? 0,
        fullFiles: entry.fullFiles ?? 0,
        estimatedTokensSaved: entry.estimatedTokensSaved ?? 0,
        compactResponseChars: entry.compactResponseChars ?? 0,
        fullResponseChars: entry.fullResponseChars ?? 0,
        durationMs: entry.durationMs ?? 0,
        errorCode: entry.errorCode ?? null,
        now,
      });
  }

  public listTelemetry(sinceIso?: string): Array<{
    taskId: string;
    taskType: string;
    modelUsed: string | null;
    thinkingLevel: string | null;
    status: string;
    estimatedPromptTokens: number;
    actualTokens: number;
    tokenDelta: number;
    filesBundled: number;
    filesSliced: number;
    contextMode: string | null;
    pullRounds: number;
    skeletonFiles: number;
    fullFiles: number;
    estimatedTokensSaved: number;
    compactResponseChars: number;
    fullResponseChars: number;
    durationMs: number;
    errorCode: string | null;
    createdAt: string;
  }> {
    const rows = sinceIso
      ? (this.db
          .prepare(
            'SELECT * FROM task_telemetry WHERE created_at >= ? ORDER BY created_at DESC',
          )
          .all(sinceIso) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM task_telemetry ORDER BY created_at DESC')
          .all() as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      taskId: String(r['task_id']),
      taskType: String(r['task_type']),
      modelUsed: (r['model_used'] as string | null) ?? null,
      thinkingLevel: (r['thinking_level'] as string | null) ?? null,
      status: String(r['status']),
      estimatedPromptTokens: Number(r['estimated_prompt_tokens'] ?? 0),
      actualTokens: Number(r['actual_tokens'] ?? 0),
      tokenDelta: Number(r['token_delta'] ?? 0),
      filesBundled: Number(r['files_bundled'] ?? 0),
      filesSliced: Number(r['files_sliced'] ?? 0),
      contextMode: (r['context_mode'] as string | null) ?? null,
      pullRounds: Number(r['pull_rounds'] ?? 0),
      skeletonFiles: Number(r['skeleton_files'] ?? 0),
      fullFiles: Number(r['full_files'] ?? 0),
      estimatedTokensSaved: Number(r['estimated_tokens_saved'] ?? 0),
      compactResponseChars: Number(r['compact_response_chars'] ?? 0),
      fullResponseChars: Number(r['full_response_chars'] ?? 0),
      durationMs: Number(r['duration_ms'] ?? 0),
      errorCode: (r['error_code'] as string | null) ?? null,
      createdAt: String(r['created_at']),
    }));
  }

  public deleteTaskRow(taskId: string): boolean {
    const info = this.db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
    const deleted = Number(info.changes) > 0;
    if (deleted) {
      this.pruneOrphanedLedgerRows();
    }
    return deleted;
  }

  public listTasksOlderThan(cutoffIso: string, keepRecent: number): TaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tasks
         WHERE created_at < ?
           AND id NOT IN (SELECT id FROM tasks ORDER BY created_at DESC LIMIT ?)
         ORDER BY created_at ASC`,
      )
      .all(cutoffIso, keepRecent) as unknown as TaskRow[];
    return rows.map((row) => this.mapRow(row));
  }

  public close(): void {
    this.db.close();
  }

  private mapRow(row: TaskRow): TaskRecord {
    return {
      id: row.id,
      taskType: row.task_type as TaskType,
      title: row.title,
      description: row.description,
      repositoryRoot: row.repository_root,
      status: row.status as TaskStatus,
      selectedModel: row.selected_model,
      thinkingLevel: row.thinking_level as ThinkingLevel | null,
      presetName: row.preset_name,
      systemProfileId: row.system_profile_id,
      promptPath: row.prompt_path,
      contextManifestPath: row.context_manifest_path,
      contextSummaryPath: row.context_summary_path,
      attachments: parseAttachmentsJson(row.attachments_json),
      resultPath: row.result_path,
      patchPath: row.patch_path,
      previousTaskId: row.previous_task_id ?? null,
      chatUrl: row.chat_url ?? null,
      submissionHash: row.submission_hash,
      error: row.error_json ? (JSON.parse(row.error_json) as TaskError) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      submittedAt: row.submitted_at,
      completedAt: row.completed_at,
    };
  }
}

function parseAttachmentsJson(raw: string | null): string[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseLedgerFidelity(raw: string): ContextLedgerFidelity {
  if (raw === 'index' || raw === 'skeleton' || raw === 'sliced' || raw === 'full') {
    return raw;
  }
  return 'full';
}

function parseIntervalsJson(raw: string | null): Array<[number, number]> {
  if (!raw) {
    return [];
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    const tuples: Array<[number, number]> = [];
    for (const item of parsed) {
      if (
        Array.isArray(item) &&
        item.length === 2 &&
        typeof item[0] === 'number' &&
        typeof item[1] === 'number' &&
        item[0] > 0 &&
        item[1] >= item[0]
      ) {
        tuples.push([Math.floor(item[0]), Math.floor(item[1])]);
      }
    }
    return normalizeIntervalTuples(tuples);
  } catch {
    return [];
  }
}

function normalizeIntervalTuples(intervals: Array<[number, number]>): Array<[number, number]> {
  if (intervals.length === 0) {
    return [];
  }
  const sorted = [...intervals]
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && s > 0 && e >= s)
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1];
    if (!last || start > last[1] + 1) {
      merged.push([start, end]);
    } else {
      last[1] = Math.max(last[1], end);
    }
  }
  return merged;
}
