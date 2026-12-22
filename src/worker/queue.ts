export class QueuedCallCancelledError extends Error {
  constructor(message = 'Queued call was cancelled before dequeue') {
    super(message);
    this.name = 'QueuedCallCancelledError';
  }
}

export class QueuedCallClosedError extends Error {
  constructor(message = 'Queue is closed') {
    super(message);
    this.name = 'QueuedCallClosedError';
  }
}

export class ActiveCallAbortedError extends Error {
  constructor(message = 'Active call was aborted') {
    super(message);
    this.name = 'ActiveCallAbortedError';
  }
}

export class CallDeadlineExceededError extends Error {
  constructor(message = 'Active call exceeded its deadline') {
    super(message);
    this.name = 'CallDeadlineExceededError';
  }
}

export interface SerialQueueRunOptions {
  signal?: AbortSignal;
  deadlineMs?: number;
}

interface PendingEntry {
  isSettled: () => boolean;
  abortOnClose: () => void;
  completion: Promise<void>;
}

export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();
  private closed = false;
  private pending = new Set<PendingEntry>();

  async closeAndDrain(timeoutMs: number): Promise<void> {
    this.closed = true;
    const entries = [...this.pending];
    if (entries.length === 0) {
      return;
    }
    const allDone = Promise.all(entries.map((entry) => entry.completion)).then(
      () => 'done' as const,
    );
    let timeoutHandle: NodeJS.Timeout | undefined;
    let timedOut = false;
    const timeout = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(
        () => {
          timedOut = true;
          resolve('timeout');
        },
        Math.max(0, timeoutMs),
      );
    });
    const outcome = await Promise.race([allDone, timeout]);
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
    if (outcome === 'timeout' || timedOut) {
      for (const entry of entries) {
        if (!entry.isSettled()) {
          entry.abortOnClose();
        }
      }
    }
  }

  run<T>(
    task: (signal: AbortSignal) => Promise<T>,
    options: SerialQueueRunOptions = {},
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new QueuedCallClosedError());
    }
    const callerSignal = options.signal;
    let resolveOuter!: (value: T) => void;
    let rejectOuter!: (reason: unknown) => void;
    const result = new Promise<T>((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
    });

    if (callerSignal?.aborted) {
      rejectOuter(new QueuedCallCancelledError());
      return result;
    }

    let outerSettled = false;
    let taskStarted = false;
    let activeController: AbortController | undefined;
    let deadlineTimer: NodeJS.Timeout | undefined;
    let abortListener: (() => void) | undefined;
    let resolveCompletion!: () => void;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });

    const cleanup = (): void => {
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      if (callerSignal && abortListener) {
        callerSignal.removeEventListener('abort', abortListener);
        abortListener = undefined;
      }
    };
    const settleResolve = (value: T): void => {
      if (outerSettled) {
        return;
      }
      outerSettled = true;
      cleanup();
      resolveOuter(value);
    };
    const settleReject = (error: unknown): void => {
      if (outerSettled) {
        return;
      }
      outerSettled = true;
      cleanup();
      rejectOuter(error);
    };

    abortListener = () => {
      if (!taskStarted) {
        settleReject(new QueuedCallCancelledError());
        return;
      }
      if (activeController && !activeController.signal.aborted) {
        activeController.abort();
      }
      settleReject(new ActiveCallAbortedError());
    };
    if (callerSignal) {
      callerSignal.addEventListener('abort', abortListener, { once: true });
    }

    const entry: PendingEntry = {
      isSettled: () => outerSettled,
      abortOnClose: () => {
        if (!taskStarted) {
          settleReject(new QueuedCallClosedError());
          return;
        }
        if (activeController && !activeController.signal.aborted) {
          activeController.abort();
        }
        settleReject(new ActiveCallAbortedError());
        resolveCompletion();
      },
      completion,
    };
    this.pending.add(entry);

    const previous = this.tail;
    this.tail = previous.then(() => completion);
    previous.then(() => {
      if (outerSettled) {
        this.pending.delete(entry);
        resolveCompletion();
        return;
      }
      if (callerSignal?.aborted) {
        settleReject(new QueuedCallCancelledError());
        this.pending.delete(entry);
        resolveCompletion();
        return;
      }
      taskStarted = true;
      activeController = new AbortController();
      if (options.deadlineMs !== undefined) {
        deadlineTimer = setTimeout(() => {
          deadlineTimer = undefined;
          if (outerSettled) {
            return;
          }
          if (activeController && !activeController.signal.aborted) {
            activeController.abort();
          }
          settleReject(new CallDeadlineExceededError());
        }, options.deadlineMs);
      }
      let taskPromise: Promise<T>;
      try {
        taskPromise = Promise.resolve(task(activeController.signal));
      } catch (error) {
        taskPromise = Promise.reject(error);
      }
      taskPromise.then(
        (value) => {
          if (!outerSettled) {
            settleResolve(value);
          }
          this.pending.delete(entry);
          resolveCompletion();
        },
        (error: unknown) => {
          if (!outerSettled) {
            settleReject(error);
          }
          this.pending.delete(entry);
          resolveCompletion();
        },
      );
    });

    return result;
  }
}
