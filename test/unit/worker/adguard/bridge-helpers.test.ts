import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'patchright';
import {
  ExtensionAbortedError,
  ExtensionPageLoadError,
  ExtensionReadinessTimeoutError,
  ExtensionRejectedError,
  ExtensionTimeoutError,
  ExtensionTransportError,
  openExtensionPopup,
  sendExtensionMessage,
  waitForAppInitialized,
} from '../../../../src/worker/adguard/bridge.js';
import { EXTENSION_MESSAGE_TYPES } from '../../../../src/worker/adguard/messages.js';

interface FakePage extends Page {
  evaluations: Array<{ fn: unknown; arg: unknown; options: unknown }>;
  closed: boolean;
}

function makeFakePage(options: {
  gotoError?: Error;
  evaluate?: (fn: unknown, arg: unknown) => Promise<unknown>;
}): FakePage {
  const state = {
    evaluations: [] as Array<{ fn: unknown; arg: unknown; options: unknown }>,
    closed: false,
  };
  const page = {
    get evaluations() {
      return state.evaluations;
    },
    get closed() {
      return state.closed;
    },
    async goto(_url: string) {
      if (options.gotoError) {
        throw options.gotoError;
      }
    },
    async close() {
      state.closed = true;
    },
    async evaluate(fn: unknown, arg?: unknown, evaluateOptions?: unknown) {
      state.evaluations.push({ fn, arg, options: evaluateOptions });
      if (options.evaluate) {
        return options.evaluate(fn, arg);
      }
      return true;
    },
  };
  return page as unknown as FakePage;
}

describe('extension bridge helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('openExtensionPopup opens chrome-extension://<id>/pages/popup.html', async () => {
    const page = makeFakePage({});
    const goto = vi.spyOn(page, 'goto');
    const newPage = vi.fn(async () => page);
    const context = { newPage } as unknown as BrowserContext;
    const opened = await openExtensionPopup(context, 'abcdefghijklmnopabcdefghijklmnop');
    expect(opened).toBe(page);
    expect(newPage).toHaveBeenCalledTimes(1);
    expect(goto).toHaveBeenCalledWith(
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop/pages/popup.html',
    );

    const failingPage = makeFakePage({ gotoError: new Error('net::ERR_FILE_NOT_FOUND') });
    const failingContext = {
      newPage: vi.fn(async () => failingPage),
    } as unknown as BrowserContext;
    try {
      await openExtensionPopup(failingContext, 'extid');
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ExtensionPageLoadError);
    }
    expect(failingPage.closed).toBe(true);
  });

  it('sendExtensionMessage evaluates chrome.runtime.sendMessage with handlerName app envelope, does not inject inline script, and times out after 15 s', async () => {
    const page = makeFakePage({
      evaluate: async () => ({ ok: true }),
    });
    const result = await sendExtensionMessage(page, EXTENSION_MESSAGE_TYPES.getOptionsData, {
      key: 'value',
    });
    expect(result).toEqual({ ok: true });
    expect(page.evaluations).toHaveLength(1);
    expect(typeof page.evaluations[0]!.fn).toBe('function');
    expect(page.evaluations[0]!.arg).toEqual({
      handlerName: 'app',
      type: 'getOptionsData',
      data: { key: 'value' },
    });
    expect(page.evaluations[0]!.options).toEqual({ isolatedContext: false });
    expect(page.evaluations[0]!.fn).not.toBe(
      "chrome.runtime.sendMessage({ handlerName: 'app', type: 'getOptionsData' })",
    );

    vi.useFakeTimers();
    const hangingPage = makeFakePage({
      evaluate: () => new Promise(() => undefined),
    });
    const timed = sendExtensionMessage(
      hangingPage,
      EXTENSION_MESSAGE_TYPES.getIsAppInitialized,
    ).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(14_999);
    let settled = false;
    void timed.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await timed;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(ExtensionTimeoutError);
      expect((outcome.error as Error).message).toContain('15000 ms');
    }
  });

  it('waitForAppInitialized polls getIsAppInitialized every 500 ms, retries retryable errors, accepts only exact true, and times out at 60 s with recent logs', async () => {
    const responses: Array<() => Promise<unknown>> = [
      async () => {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      },
      async () => undefined,
      async () => 'true',
      async () => true,
    ];
    const page = makeFakePage({
      evaluate: async () => {
        const next = responses.shift()!;
        return next();
      },
    });
    let clock = 0;
    const sleeps: number[] = [];
    await waitForAppInitialized(page, {
      timeoutMs: 5_000,
      pollIntervalMs: 500,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
      now: () => clock,
    });
    expect(page.evaluations).toHaveLength(4);
    for (const evaluation of page.evaluations) {
      expect(evaluation.arg).toMatchObject({
        handlerName: 'app',
        type: 'getIsAppInitialized',
      });
    }
    expect(sleeps).toEqual([500, 500, 500]);

    const timeoutPage = makeFakePage({
      evaluate: async () => false,
    });
    let timeoutClock = 0;
    const timeoutSleeps: number[] = [];
    try {
      await waitForAppInitialized(timeoutPage, {
        getRecentLogs: () => ['recent-log-1', 'recent-log-2'],
        sleep: async (ms: number) => {
          timeoutSleeps.push(ms);
          timeoutClock += ms;
        },
        now: () => timeoutClock,
      });
      throw new Error('expected timeout');
    } catch (error) {
      expect(error).toBeInstanceOf(ExtensionReadinessTimeoutError);
      expect((error as Error).message).toContain('60000 ms');
      expect((error as Error).message).toContain('recent-log-1');
      expect((error as Error).message).toContain('recent-log-2');
    }
    expect(timeoutClock).toBe(60_000);
    expect(timeoutSleeps.every((ms) => ms === 500)).toBe(true);
    expect(timeoutPage.evaluations.length).toBe(120);
  });

  it('sendExtensionMessage classifies extension handler rejection separately from transport loss and abort', async () => {
    const rejectedPage = makeFakePage({
      evaluate: async () => {
        throw new Error('Invalid allowlist entries: bad.example');
      },
    });
    await expect(
      sendExtensionMessage(rejectedPage, EXTENSION_MESSAGE_TYPES.saveAllowlistDomains, {
        value: 'bad.example',
      }),
    ).rejects.toMatchObject({
      constructor: ExtensionRejectedError,
      message: expect.stringContaining('Invalid allowlist entries: bad.example'),
    });

    for (const message of [
      'Target page, context or browser has been closed',
      'Execution context was destroyed, most likely because of a navigation',
      'Could not establish connection. Receiving end does not exist.',
      'Target page, context or browser has been closed: page crashed',
      'Session already detached',
      'write EPIPE: pipe has been closed',
      'Browser has disconnected',
    ]) {
      const transportPage = makeFakePage({
        evaluate: async () => {
          throw new Error(message);
        },
      });
      try {
        await sendExtensionMessage(transportPage, EXTENSION_MESSAGE_TYPES.getOptionsData);
        throw new Error('expected failure');
      } catch (error) {
        expect(error).toBeInstanceOf(ExtensionTransportError);
        expect((error as Error).message).toContain(message);
      }
    }

    const abortPage = makeFakePage({
      evaluate: () => new Promise(() => undefined),
    });
    const controller = new AbortController();
    const aborted = sendExtensionMessage(
      abortPage,
      EXTENSION_MESSAGE_TYPES.getOptionsData,
      undefined,
      { signal: controller.signal },
    );
    controller.abort();
    await expect(aborted).rejects.toBeInstanceOf(ExtensionAbortedError);

    vi.useFakeTimers();
    const hangingPage = makeFakePage({
      evaluate: () => new Promise(() => undefined),
    });
    const timed = sendExtensionMessage(hangingPage, EXTENSION_MESSAGE_TYPES.getOptionsData).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await vi.advanceTimersByTimeAsync(14_999);
    let settled = false;
    void timed.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const outcome = await timed;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(ExtensionTimeoutError);
    }
  });

  it('waitForAppInitialized caps each readiness probe to the remaining readiness budget instead of the 15 s message default', async () => {
    vi.useFakeTimers();
    const page = makeFakePage({
      evaluate: () => new Promise(() => undefined),
    });
    const outcomePromise = waitForAppInitialized(page, {
      timeoutMs: 100,
      pollIntervalMs: 100,
    }).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(page.evaluations).toHaveLength(1);
    let settled = false;
    void outcomePromise.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(99);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    expect(settled).toBe(true);
    const outcome = await outcomePromise;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(ExtensionReadinessTimeoutError);
      expect((outcome.error as Error).message).toContain('100 ms');
    }
    expect(page.evaluations).toHaveLength(1);
  });

  it('waitForAppInitialized aborts during the readiness probe when its AbortSignal fires', async () => {
    const pendingPage = makeFakePage({
      evaluate: () => new Promise(() => undefined),
    });
    const controller = new AbortController();
    const probe = waitForAppInitialized(pendingPage, { signal: controller.signal });
    await Promise.resolve();
    await Promise.resolve();
    expect(pendingPage.evaluations).toHaveLength(1);
    controller.abort();
    await expect(probe).rejects.toBeInstanceOf(ExtensionAbortedError);
    await expect(probe).rejects.not.toBeInstanceOf(ExtensionReadinessTimeoutError);

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    const unusedPage = makeFakePage({});
    await expect(
      waitForAppInitialized(unusedPage, { signal: alreadyAborted.signal }),
    ).rejects.toBeInstanceOf(ExtensionAbortedError);
    expect(unusedPage.evaluations).toHaveLength(0);
  });
});
