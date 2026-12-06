import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AntiStudioBridgeError } from '@anti-studio-bridge/shared';
import {
  TaskExecutionQueue,
  planTaskDeterministically,
  routeTaskDeterministically,
} from '@anti-studio-bridge/task-engine';

describe('Phase 8 intelligent task delegation', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      fs.rmSync(dirs.pop()!, { recursive: true, force: true });
    }
  });

  it('routes tasks deterministically by type and complexity', () => {
    const arch = routeTaskDeterministically({
      taskType: 'architecture_review',
      taskDescription: 'Evaluate package boundaries',
    });
    expect(arch.recommendedModel).toBe('Gemini 4 Neon');
    expect(arch.recommendedPreset).toBe('Best Quality');
    expect(arch.recommendedProfileId).toBe('architecture-expert');
    expect(arch.recommendedThinkingLevel).toBe('High');

    const simple = routeTaskDeterministically({
      taskType: 'general_question',
      taskDescription: 'What does resolveSafeSubpath return?',
    });
    expect(simple.recommendedPreset).toBe('Fast');
    expect(simple.recommendedThinkingLevel).toBe('Low');

    const complexDebug = routeTaskDeterministically({
      taskType: 'debugging',
      taskDescription: 'Fix concurrency race condition in browser lock',
    });
    expect(complexDebug.recommendedPreset).toBe('Best Quality');
    expect(complexDebug.recommendedProfileId).toBe('debugging-expert');
    expect(complexDebug.recommendedThinkingLevel).toBe('High');
  });

  it('plans oversized multi-package tasks into sequential sub-tasks', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'anti-studio-plan-test-'));
    dirs.push(root);

    fs.mkdirSync(path.join(root, 'packages/alpha/src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'packages/beta/src'), { recursive: true });

    const bigBody = (name: string) =>
      Array.from({ length: 120 }, (_, i) => `export const ${name}_${i} = ${i};`).join('\n');

    fs.writeFileSync(path.join(root, 'packages/alpha/src/service.ts'), bigBody('alpha'), 'utf8');
    fs.writeFileSync(path.join(root, 'packages/beta/src/service.ts'), bigBody('beta'), 'utf8');

    const plan = planTaskDeterministically({
      repositoryRoot: root,
      taskDescription: 'Refactor alpha and beta service modules',
      taskType: 'refactoring',
      budgetTokens: 1600,
    });

    expect(plan.requiresSplitting).toBe(true);
    expect(plan.steps.length).toBeGreaterThanOrEqual(2);
    expect(plan.steps[0]?.includedFiles.length).toBeGreaterThan(0);
  });

  it('executes queued tasks sequentially by priority and supports cancelling queued items', async () => {
    const queue = new TaskExecutionQueue();
    const order: string[] = [];

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const first = queue.enqueue('task_1', async () => {
      await firstGate;
      order.push('task_1');
      return 'done_1';
    });
    const low = queue.enqueue(
      'task_low',
      async () => {
        order.push('task_low');
        return 'done_low';
      },
      'low',
    );
    const high = queue.enqueue(
      'task_high',
      async () => {
        order.push('task_high');
        return 'done_high';
      },
      'high',
    );
    const toCancel = queue.enqueue(
      'task_cancel',
      async () => {
        order.push('task_cancel');
        return 'never';
      },
      'normal',
    );

    expect(queue.getSnapshot().totalQueued).toBe(3);
    expect(queue.cancel('task_cancel')).toBe('cancelled_queued');
    await expect(toCancel.promise).rejects.toThrowError(AntiStudioBridgeError);

    releaseFirst();
    await expect(first.promise).resolves.toBe('done_1');
    await expect(high.promise).resolves.toBe('done_high');
    await expect(low.promise).resolves.toBe('done_low');

    expect(order).toEqual(['task_1', 'task_high', 'task_low']);
  });

  it('aborts active task and rejects queued tasks on cancelAll()', async () => {
    const queue = new TaskExecutionQueue();
    let activeAborted = false;
    let releaseActive!: () => void;

    const active = queue.enqueue('active_1', (signal) => {
      signal.addEventListener('abort', () => {
        activeAborted = true;
      });
      return new Promise<string>((resolve) => {
        releaseActive = () => resolve('stopped');
      });
    });

    const queued = queue.enqueue('queued_2', async () => 'should_not_run');
    const queuedExpectation = expect(queued.promise).rejects.toThrowError(AntiStudioBridgeError);

    // Yield one microtask so pump() invokes active_1's runner
    await Promise.resolve();

    const affected = queue.cancelAll('MCP shutting down');
    expect(affected).toEqual(['queued_2', 'active_1']);
    expect(activeAborted).toBe(true);
    await queuedExpectation;

    releaseActive();
    await expect(active.promise).resolves.toBe('stopped');
  });
});
