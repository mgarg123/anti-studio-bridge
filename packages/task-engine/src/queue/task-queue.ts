import { AntiStudioBridgeError } from '@anti-studio-bridge/shared';

export type QueuePriority = 'high' | 'normal' | 'low';

interface QueueItem<T> {
  taskId: string;
  priorityWeight: number;
  enqueuedAt: number;
  controller: AbortController;
  runner: (signal: AbortSignal) => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export interface QueueSnapshot {
  activeTaskId: string | null;
  queuedTaskIds: string[];
  totalQueued: number;
}

const PRIORITY_WEIGHTS: Record<QueuePriority, number> = {
  high: 3,
  normal: 2,
  low: 1,
};

export class TaskExecutionQueue {
  private readonly pending: Array<QueueItem<unknown>> = [];
  private active: QueueItem<unknown> | null = null;

  public enqueue<T>(
    taskId: string,
    runner: (signal: AbortSignal) => Promise<T>,
    priority: QueuePriority = 'normal',
  ): { promise: Promise<T>; position: number; controller: AbortController } {
    if (this.active?.taskId === taskId || this.pending.some((item) => item.taskId === taskId)) {
      throw new AntiStudioBridgeError(
        'DUPLICATE_SUBMISSION',
        `Task ${taskId} is already queued or running.`,
      );
    }

    const controller = new AbortController();
    let resolveFn!: (val: T) => void;
    let rejectFn!: (err: unknown) => void;
    const promise = new Promise<T>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const item: QueueItem<unknown> = {
      taskId,
      priorityWeight: PRIORITY_WEIGHTS[priority],
      enqueuedAt: Date.now(),
      controller,
      runner: runner as (signal: AbortSignal) => Promise<unknown>,
      resolve: resolveFn as (value: unknown) => void,
      reject: rejectFn,
    };

    this.pending.push(item);
    this.pending.sort(
      (a, b) => b.priorityWeight - a.priorityWeight || a.enqueuedAt - b.enqueuedAt,
    );

    const position = this.pending.findIndex((p) => p.taskId === taskId) + 1;
    this.pump();

    return { promise, position, controller };
  }

  public cancel(taskId: string): 'cancelled_queued' | 'aborted_active' | 'not_found' {
    const queuedIdx = this.pending.findIndex((item) => item.taskId === taskId);
    if (queuedIdx !== -1) {
      const [removed] = this.pending.splice(queuedIdx, 1);
      removed?.controller.abort();
      removed?.reject(
        new AntiStudioBridgeError('TASK_CANCELLED', `Queued task ${taskId} was cancelled before execution.`),
      );
      return 'cancelled_queued';
    }

    if (this.active?.taskId === taskId) {
      this.active.controller.abort();
      return 'aborted_active';
    }

    return 'not_found';
  }

  public cancelAll(reason = 'Server shutting down'): string[] {
    const affected: string[] = [];

    while (this.pending.length > 0) {
      const removed = this.pending.shift();
      if (removed) {
        removed.controller.abort();
        removed.reject(new AntiStudioBridgeError('TASK_CANCELLED', `${reason}: ${removed.taskId}`));
        affected.push(removed.taskId);
      }
    }

    if (this.active) {
      this.active.controller.abort();
      affected.push(this.active.taskId);
    }

    return affected;
  }

  public getSnapshot(): QueueSnapshot {
    return {
      activeTaskId: this.active?.taskId ?? null,
      queuedTaskIds: this.pending.map((p) => p.taskId),
      totalQueued: this.pending.length,
    };
  }

  private pump(): void {
    if (this.active || this.pending.length === 0) {
      return;
    }

    const next = this.pending.shift()!;
    this.active = next;

    Promise.resolve()
      .then(() => next.runner(next.controller.signal))
      .then((res) => {
        next.resolve(res);
      })
      .catch((err) => {
        next.reject(err);
      })
      .finally(() => {
        if (this.active?.taskId === next.taskId) {
          this.active = null;
        }
        this.pump();
      });
  }
}
