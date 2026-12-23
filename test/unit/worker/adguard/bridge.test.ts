import { describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'patchright';
import {
  ExtensionAbortedError,
  ExtensionTimeoutError,
  createExtensionBridge,
} from '../../../../src/worker/adguard/bridge.js';
import { EXTENSION_MESSAGE_TYPES } from '../../../../src/worker/adguard/messages.js';

interface FakePage extends Page {
  gotoUrls: string[];
  closeCalls: number;
  closed: boolean;
  envelopes: Array<{ handlerName: string; type: string; data?: unknown }>;
  evaluateOptions: unknown[];
}

function makeFakePage(options: {
  gotoError?: Error;
  respond?: (type: string, data: unknown) => unknown;
  rawEvaluate?: (fn: unknown, arg: unknown) => unknown;
}): FakePage {
  const state = {
    gotoUrls: [] as string[],
    closeCalls: 0,
    closed: false,
    envelopes: [] as Array<{ handlerName: string; type: string; data?: unknown }>,
    evaluateOptions: [] as unknown[],
  };
  const page = {
    get gotoUrls() {
      return state.gotoUrls;
    },
    get closeCalls() {
      return state.closeCalls;
    },
    get closed() {
      return state.closed;
    },
    get envelopes() {
      return state.envelopes;
    },
    get evaluateOptions() {
      return state.evaluateOptions;
    },
    async goto(url: string) {
      if (options.gotoError) {
        throw options.gotoError;
      }
      state.gotoUrls.push(url);
    },
    async close() {
      state.closeCalls += 1;
      state.closed = true;
    },
    async evaluate(fn: unknown, arg?: unknown, evaluateOptions?: unknown) {
      state.evaluateOptions.push(evaluateOptions);
      if (
        arg !== null &&
        typeof arg === 'object' &&
        'handlerName' in (arg as Record<string, unknown>)
      ) {
        const envelope = arg as { handlerName: string; type: string; data?: unknown };
        state.envelopes.push(envelope);
        if (options.respond) {
          return options.respond(envelope.type, envelope.data);
        }
        if (envelope.type === EXTENSION_MESSAGE_TYPES.getIsAppInitialized) {
          return true;
        }
        return { echo: envelope.type, data: envelope.data };
      }
      if (options.rawEvaluate) {
        return options.rawEvaluate(fn, arg);
      }
      return {};
    },
  };
  return page as unknown as FakePage;
}

function makeFakeContext(pages: FakePage[]) {
  let nextIndex = 0;
  const newPage = vi.fn(async () => {
    const page = pages[Math.min(nextIndex, pages.length - 1)]!;
    nextIndex += 1;
    return page;
  });
  return {
    context: { newPage } as unknown as BrowserContext,
    newPage,
  };
}

describe('ExtensionBridge', () => {
  it('runOperation opens one popup page per operation via shared openExtensionPopup and closes it in finally on success and failure', async () => {
    const firstPage = makeFakePage({});
    const secondPage = makeFakePage({});
    const fakeContext = makeFakeContext([firstPage, secondPage]);
    const bridge = createExtensionBridge({
      ensureContext: async () => fakeContext.context,
      getExtensionId: () => 'abcdefghijklmnopabcdefghijklmnop',
    });

    const value = await bridge.runOperation(async (page) => {
      await page.send(EXTENSION_MESSAGE_TYPES.getOptionsData, { test: 1 });
      expect(firstPage.closed).toBe(false);
      return 'success-value';
    });
    expect(value).toBe('success-value');
    expect(fakeContext.newPage).toHaveBeenCalledTimes(1);
    expect(firstPage.gotoUrls).toEqual([
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop/pages/popup.html',
    ]);
    expect(firstPage.closed).toBe(true);
    expect(firstPage.closeCalls).toBe(1);
    expect(firstPage.evaluateOptions.length).toBeGreaterThan(0);
    for (const evaluateOptions of firstPage.evaluateOptions) {
      expect(evaluateOptions).toEqual({ isolatedContext: false });
    }

    await expect(
      bridge.runOperation(async (page) => {
        await page.send(EXTENSION_MESSAGE_TYPES.getUserRules);
        throw new Error('operation failed');
      }),
    ).rejects.toThrow('operation failed');
    expect(fakeContext.newPage).toHaveBeenCalledTimes(2);
    expect(secondPage.gotoUrls).toEqual([
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop/pages/popup.html',
    ]);
    expect(secondPage.closed).toBe(true);
    expect(secondPage.closeCalls).toBe(1);
  });

  it('runOperation sends readiness probe before messages and keeps one page open across all messages and read-back', async () => {
    const page = makeFakePage({});
    const fakeContext = makeFakeContext([page]);
    const bridge = createExtensionBridge({
      ensureContext: async () => fakeContext.context,
      getExtensionId: () => 'extid',
    });
    const result = await bridge.runOperation(async (operationPage) => {
      const options = await operationPage.send(EXTENSION_MESSAGE_TYPES.getOptionsData);
      const rules = await operationPage.send(EXTENSION_MESSAGE_TYPES.getUserRules);
      const allowlist = await operationPage.send(EXTENSION_MESSAGE_TYPES.getAllowlistDomains);
      expect(page.closed).toBe(false);
      return { options, rules, allowlist };
    });
    expect(result).toEqual({
      options: { echo: 'getOptionsData', data: undefined },
      rules: { echo: 'getUserRules', data: undefined },
      allowlist: { echo: 'getAllowlistDomains', data: undefined },
    });
    expect(page.envelopes.map((envelope) => envelope.type)).toEqual([
      'getIsAppInitialized',
      'getOptionsData',
      'getUserRules',
      'getAllowlistDomains',
    ]);
    expect(fakeContext.newPage).toHaveBeenCalledTimes(1);
    expect(page.closeCalls).toBe(1);
  });

  it('operation keeps current Playwright tab selection unchanged', async () => {
    const existingTab = {
      close: vi.fn(),
      evaluate: vi.fn(),
      bringToFront: vi.fn(),
    };
    const operationPage = makeFakePage({});
    const newPage = vi.fn(async () => operationPage);
    const context = {
      newPage,
      pages: () => [existingTab],
    } as unknown as BrowserContext;
    const bridge = createExtensionBridge({
      ensureContext: async () => context,
      getExtensionId: () => 'extid',
    });
    await bridge.runOperation(async (page) => {
      await page.send(EXTENSION_MESSAGE_TYPES.getAllowlistDomains);
    });
    expect(existingTab.close).not.toHaveBeenCalled();
    expect(existingTab.evaluate).not.toHaveBeenCalled();
    expect(existingTab.bringToFront).not.toHaveBeenCalled();
    expect(operationPage.closeCalls).toBe(1);
  });

  it('runOperation readStorage evaluates chrome.storage.local.get on the same operation page and closes it in finally', async () => {
    const rawCalls: Array<{ fn: unknown; arg: unknown }> = [];
    const page = makeFakePage({
      rawEvaluate: (fn, arg) => {
        rawCalls.push({ fn, arg });
        return {
          'adguard-settings': { 'hide-rate-block': true },
          'trusted-documents': '[]',
        };
      },
    });
    const fakeContext = makeFakeContext([page]);
    const bridge = createExtensionBridge({
      ensureContext: async () => fakeContext.context,
      getExtensionId: () => 'extid',
    });
    const storage = await bridge.runOperation(async (operationPage) => {
      expect(page.closed).toBe(false);
      return operationPage.readStorage();
    });
    expect(storage).toEqual({
      'adguard-settings': { 'hide-rate-block': true },
      'trusted-documents': '[]',
    });
    expect(rawCalls).toHaveLength(1);
    expect(typeof rawCalls[0]!.fn).toBe('function');
    expect(String(rawCalls[0]!.fn)).toContain('chrome.storage.local');
    expect(page.closed).toBe(true);
    expect(page.closeCalls).toBe(1);
    expect(page.evaluateOptions.length).toBeGreaterThan(0);
    for (const evaluateOptions of page.evaluateOptions) {
      expect(evaluateOptions).toEqual({ isolatedContext: false });
    }

    const failing = makeFakePage({
      rawEvaluate: () => ({ 'adguard-settings': {} }),
    });
    const failingContext = makeFakeContext([failing]);
    const failingBridge = createExtensionBridge({
      ensureContext: async () => failingContext.context,
      getExtensionId: () => 'extid',
    });
    await expect(
      failingBridge.runOperation(async (operationPage) => {
        await operationPage.readStorage(['adguard-settings']);
        throw new Error('after read');
      }),
    ).rejects.toThrow('after read');
    expect(failing.closed).toBe(true);
    expect(failing.closeCalls).toBe(1);
  });

  it('operation page send forwards timeout and AbortSignal options to extension messages', async () => {
    vi.useFakeTimers();
    try {
      const page = makeFakePage({
        respond: (type) => {
          if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
            return new Promise(() => undefined);
          }
          return true;
        },
      });
      const fakeContext = makeFakeContext([page]);
      const bridge = createExtensionBridge({
        ensureContext: async () => fakeContext.context,
        getExtensionId: () => 'extid',
        messageTimeoutMs: 10_000,
      });
      const timed = bridge
        .runOperation(async (operationPage) =>
          operationPage.send(EXTENSION_MESSAGE_TYPES.getOptionsData, undefined, {
            timeoutMs: 25,
          }),
        )
        .then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        );
      await vi.advanceTimersByTimeAsync(24);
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
        expect((outcome.error as Error).message).toContain('25 ms');
      }
      expect(page.closeCalls).toBe(1);

      const abortPage = makeFakePage({
        respond: (type) => {
          if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
            return new Promise(() => undefined);
          }
          return true;
        },
      });
      const abortContext = makeFakeContext([abortPage]);
      const abortBridge = createExtensionBridge({
        ensureContext: async () => abortContext.context,
        getExtensionId: () => 'extid',
      });
      const controller = new AbortController();
      const aborted = abortBridge.runOperation(
        async (operationPage) =>
          operationPage.send(EXTENSION_MESSAGE_TYPES.getOptionsData, undefined, {
            signal: controller.signal,
          }),
        { signal: controller.signal },
      );
      await vi.advanceTimersByTimeAsync(1);
      controller.abort();
      await expect(aborted).rejects.toBeInstanceOf(ExtensionAbortedError);
      expect(abortPage.closeCalls).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('runOperation passes the AbortSignal into ensureContext before opening a page and aborts readiness work when it fires', async () => {
    const page = makeFakePage({});
    const fakeContext = makeFakeContext([page]);
    const controller = new AbortController();
    let observedSignal: AbortSignal | undefined;
    const ensureContext = vi.fn(async (options?: { signal?: AbortSignal }) => {
      observedSignal = options?.signal;
      return fakeContext.context;
    });
    const bridge = createExtensionBridge({
      ensureContext,
      getExtensionId: () => 'extid',
    });
    controller.abort();
    await expect(
      bridge.runOperation(async () => 'unreachable', { signal: controller.signal }),
    ).rejects.toBeInstanceOf(ExtensionAbortedError);
    expect(ensureContext).toHaveBeenCalledWith({ signal: controller.signal });
    expect(observedSignal).toBe(controller.signal);
    expect(fakeContext.newPage).not.toHaveBeenCalled();
    expect(page.gotoUrls).toEqual([]);
  });

  it('runOperation aborts during the readiness probe through its signal, rejects ExtensionAbortedError, and closes the operation page in finally', async () => {
    const page = makeFakePage({
      respond: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.getIsAppInitialized) {
          return new Promise(() => undefined);
        }
        return true;
      },
    });
    const fakeContext = makeFakeContext([page]);
    const bridge = createExtensionBridge({
      ensureContext: async () => fakeContext.context,
      getExtensionId: () => 'extid',
    });
    const controller = new AbortController();
    const pending = bridge.runOperation(async () => 'unreachable', {
      signal: controller.signal,
    });
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ExtensionAbortedError);
    expect(page.closed).toBe(true);
    expect(page.closeCalls).toBe(1);
    expect(fakeContext.newPage).toHaveBeenCalledTimes(1);
  });

  it('operation page getLocale reads chrome.i18n.getUILanguage and navigator.languages on the operation page', async () => {
    const rawCalls: Array<{ fn: unknown; arg: unknown }> = [];
    const page = makeFakePage({
      rawEvaluate: (fn, arg) => {
        rawCalls.push({ fn, arg });
        return { uiLanguage: 'en-US', languages: ['en-US', 'en'] };
      },
    });
    const fakeContext = makeFakeContext([page]);
    const bridge = createExtensionBridge({
      ensureContext: async () => fakeContext.context,
      getExtensionId: () => 'extid',
    });
    const locale = await bridge.runOperation(async (operationPage) => operationPage.getLocale());
    expect(locale).toEqual({ uiLanguage: 'en-US', languages: ['en-US', 'en'] });
    expect(rawCalls).toHaveLength(1);
    expect(typeof rawCalls[0]!.fn).toBe('function');
    const fnText = String(rawCalls[0]!.fn);
    expect(fnText).toContain('getUILanguage');
    expect(fnText).toContain('languages');
    expect(page.closed).toBe(true);
    expect(page.closeCalls).toBe(1);
    expect(page.evaluateOptions.length).toBeGreaterThan(0);
    for (const evaluateOptions of page.evaluateOptions) {
      expect(evaluateOptions).toEqual({ isolatedContext: false });
    }
  });

  it('operation page storage and locale reads use the message timeout by default, time out, and close the page', async () => {
    for (const action of ['storage', 'locale'] as const) {
      const page = makeFakePage({
        rawEvaluate: () => new Promise(() => undefined),
      });
      const fakeContext = makeFakeContext([page]);
      const bridge = createExtensionBridge({
        ensureContext: async () => fakeContext.context,
        getExtensionId: () => 'extid',
        messageTimeoutMs: 25,
      });
      let caught: unknown;
      try {
        if (action === 'storage') {
          await bridge.runOperation(async (operationPage) =>
            operationPage.readStorage(['adguard-settings']),
          );
        } else {
          await bridge.runOperation(async (operationPage) => operationPage.getLocale());
        }
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ExtensionTimeoutError);
      expect((caught as Error).message).toContain('25 ms');
      expect(page.closed).toBe(true);
      expect(page.closeCalls).toBe(1);
    }
  });

  it('operation page storage and locale reads inherit the operation AbortSignal, abort, and close the page', async () => {
    for (const action of ['storage', 'locale'] as const) {
      let evaluateStarted = false;
      const page = makeFakePage({
        rawEvaluate: () => {
          evaluateStarted = true;
          return new Promise(() => undefined);
        },
      });
      const fakeContext = makeFakeContext([page]);
      const bridge = createExtensionBridge({
        ensureContext: async () => fakeContext.context,
        getExtensionId: () => 'extid',
      });
      const controller = new AbortController();
      const pending = bridge.runOperation(
        async (operationPage) => {
          if (action === 'storage') {
            return await operationPage.readStorage(['adguard-settings']);
          }
          return await operationPage.getLocale();
        },
        { signal: controller.signal },
      );
      for (let attempt = 0; attempt < 50 && !evaluateStarted; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(evaluateStarted).toBe(true);
      controller.abort();
      await expect(pending).rejects.toBeInstanceOf(ExtensionAbortedError);
      expect(page.closed).toBe(true);
      expect(page.closeCalls).toBe(1);
    }
  });
});
