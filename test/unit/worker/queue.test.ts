import { describe, expect, it, vi } from 'vitest';
import {
  ActiveCallAbortedError,
  CallDeadlineExceededError,
  QueuedCallCancelledError,
  QueuedCallClosedError,
  SerialQueue,
} from '../../../src/worker/queue.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe('SerialQueue', () => {
  it('SerialQueue runs tasks in FIFO order', async () => {
    const queue = new SerialQueue();
    const events: string[] = [];
    let releaseFirst: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const first = queue.run(async () => {
      events.push('start-1');
      await gate;
      events.push('end-1');
      return 'first';
    });
    const second = queue.run(async () => {
      events.push('start-2');
      events.push('end-2');
      return 'second';
    });
    await flush();
    expect(events).toEqual(['start-1']);
    releaseFirst();
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });

  it('SerialQueue continues after a task rejects', async () => {
    const queue = new SerialQueue();
    const events: string[] = [];
    const first = queue.run(async () => {
      events.push('first');
      throw new Error('boom');
    });
    const second = queue.run(async () => {
      events.push('second');
      return 'ok';
    });
    await expect(first).rejects.toThrow('boom');
    await expect(second).resolves.toBe('ok');
    await expect(queue.run(async () => 'third')).resolves.toBe('third');
    expect(events).toEqual(['first', 'second']);
  });

  it('SerialQueue rejects with QueuedCallCancelledError when aborted before dequeue and runs no task', async () => {
    const queue = new SerialQueue();
    const firstGate = deferred<void>();
    const events: string[] = [];
    const first = queue.run(async () => {
      events.push('first-start');
      await firstGate.promise;
      events.push('first-end');
      return 'first';
    });
    const controller = new AbortController();
    const secondTask = vi.fn(async () => 'second');
    const second = queue.run(secondTask, { signal: controller.signal });
    await flush();
    controller.abort();
    await expect(second).rejects.toBeInstanceOf(QueuedCallCancelledError);
    expect(secondTask).not.toHaveBeenCalled();
    firstGate.resolve();
    await expect(first).resolves.toBe('first');
    await flush();
    expect(secondTask).not.toHaveBeenCalled();
    expect(events).toEqual(['first-start', 'first-end']);
    await expect(queue.run(async () => 'third')).resolves.toBe('third');
  });

  it('SerialQueue aborts an active task through its signal and rejects with ActiveCallAbortedError', async () => {
    const queue = new SerialQueue();
    const gate = deferred<void>();
    let observedSignal: AbortSignal | undefined;
    let aborted = false;
    const controller = new AbortController();
    const task = queue.run(
      async (signal) => {
        observedSignal = signal;
        signal.addEventListener('abort', () => {
          aborted = true;
          gate.resolve();
        });
        await gate.promise;
        return 'late-result';
      },
      { signal: controller.signal },
    );
    await flush();
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    controller.abort();
    await expect(task).rejects.toBeInstanceOf(ActiveCallAbortedError);
    expect(aborted).toBe(true);
    expect(observedSignal?.aborted).toBe(true);
    await expect(queue.run(async () => 'next')).resolves.toBe('next');
  });

  it('SerialQueue keeps the next task blocked until an aborted task that ignores its signal settles', async () => {
    const queue = new SerialQueue();
    const firstGate = deferred<string>();
    const events: string[] = [];
    const controller = new AbortController();
    const first = queue.run(
      async () => {
        events.push('first-start');
        const value = await firstGate.promise;
        events.push('first-end');
        return value;
      },
      { signal: controller.signal },
    );
    const second = queue.run(async () => {
      events.push('second-start');
      events.push('second-end');
      return 'second';
    });
    await flush();
    controller.abort();
    await expect(first).rejects.toBeInstanceOf(ActiveCallAbortedError);
    await flush();
    expect(events).toEqual(['first-start']);
    firstGate.resolve('settled');
    await expect(second).resolves.toBe('second');
    expect(events).toEqual(['first-start', 'first-end', 'second-start', 'second-end']);
  });

  it('SerialQueue rejects new calls with QueuedCallClosedError after closeAndDrain starts', async () => {
    const queue = new SerialQueue();
    const gate = deferred<void>();
    const active = queue.run(async () => {
      await gate.promise;
      return 'active';
    });
    const drain = queue.closeAndDrain(1_000);
    const newTask = vi.fn(async () => 'new');
    await expect(queue.run(newTask)).rejects.toBeInstanceOf(QueuedCallClosedError);
    expect(newTask).not.toHaveBeenCalled();
    gate.resolve();
    await expect(active).resolves.toBe('active');
    await drain;
  });

  it('SerialQueue closeAndDrain waits for active and queued calls that finish within the grace period', async () => {
    const queue = new SerialQueue();
    const events: string[] = [];
    const gate = deferred<void>();
    const first = queue.run(async () => {
      events.push('start-1');
      await gate.promise;
      events.push('end-1');
      return 'first';
    });
    const second = queue.run(async () => {
      events.push('start-2');
      events.push('end-2');
      return 'second';
    });
    await flush();
    expect(events).toEqual(['start-1']);
    let drained = false;
    const drain = queue.closeAndDrain(1_000).then(() => {
      drained = true;
    });
    await flush();
    expect(drained).toBe(false);
    gate.resolve();
    await expect(first).resolves.toBe('first');
    await expect(second).resolves.toBe('second');
    await drain;
    expect(drained).toBe(true);
    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });

  it('SerialQueue closeAndDrain rejects unstarted queued calls and aborts the active call after the grace period', async () => {
    const queue = new SerialQueue();
    const gate = deferred<void>();
    let activeSignal: AbortSignal | undefined;
    let queuedRan = false;
    const active = queue.run(async (signal) => {
      activeSignal = signal;
      await gate.promise;
      return 'late';
    });
    const queued = queue.run(async () => {
      queuedRan = true;
      return 'queued';
    });
    await flush();
    const started = Date.now();
    await queue.closeAndDrain(20);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
    await expect(active).rejects.toBeInstanceOf(ActiveCallAbortedError);
    await expect(queued).rejects.toBeInstanceOf(QueuedCallClosedError);
    expect(activeSignal?.aborted).toBe(true);
    expect(queuedRan).toBe(false);
    await flush();
    expect(queuedRan).toBe(false);
    gate.resolve();
    await flush();
    expect(queuedRan).toBe(false);
  });

  it('SerialQueue enforces deadlineMs after dequeue and keeps the tail blocked until the timed-out task settles', async () => {
    const queue = new SerialQueue();
    const firstGate = deferred<string>();
    const events: string[] = [];
    let observedSignal: AbortSignal | undefined;
    const first = queue.run(
      async (signal) => {
        observedSignal = signal;
        events.push('first-start');
        const value = await firstGate.promise;
        events.push('first-end');
        return value;
      },
      { deadlineMs: 20 },
    );
    const second = queue.run(async () => {
      events.push('second-start');
      return 'second';
    });
    await expect(first).rejects.toBeInstanceOf(CallDeadlineExceededError);
    expect(observedSignal?.aborted).toBe(true);
    await flush();
    expect(events).toEqual(['first-start']);
    firstGate.resolve('settled');
    await expect(second).resolves.toBe('second');
    expect(events).toEqual(['first-start', 'first-end', 'second-start']);
  });
});
