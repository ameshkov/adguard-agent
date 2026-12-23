import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext, type Page } from 'patchright';
import { PACKAGE_VERSION } from '../../../src/shared/types.js';
import { createBrowserManager } from '../../../src/worker/browser.js';
import {
  ExtensionAbortedError,
  ExtensionReadinessTimeoutError,
  ExtensionUnavailableError,
} from '../../../src/worker/adguard/bridge.js';

interface FakePage extends Page {
  urls: string[];
  closeCalls: number;
  evaluateEnvelopes: unknown[];
  evaluateOptions: unknown[];
  closed: boolean;
}

function makeFakePage(options: {
  responses?: unknown[];
  gotoError?: Error;
  onEvaluate?: (envelope: { handlerName: string; type: string; data?: unknown }) => void;
}): FakePage {
  const responses = [...(options.responses ?? [true])];
  const state = {
    urls: [] as string[],
    closeCalls: 0,
    evaluateEnvelopes: [] as unknown[],
    evaluateOptions: [] as unknown[],
    closed: false,
  };
  const page = {
    get urls() {
      return state.urls;
    },
    get closeCalls() {
      return state.closeCalls;
    },
    get evaluateEnvelopes() {
      return state.evaluateEnvelopes;
    },
    get evaluateOptions() {
      return state.evaluateOptions;
    },
    get closed() {
      return state.closed;
    },
    async goto(url: string) {
      if (options.gotoError) {
        throw options.gotoError;
      }
      state.urls.push(url);
    },
    async close() {
      state.closeCalls += 1;
      state.closed = true;
    },
    async evaluate(_fn: unknown, arg?: unknown, evaluateOptions?: unknown) {
      state.evaluateEnvelopes.push(arg);
      state.evaluateOptions.push(evaluateOptions);
      options.onEvaluate?.(arg as { handlerName: string; type: string; data?: unknown });
      const next = responses.length > 1 ? responses.shift() : responses[0];
      if (next instanceof Error) {
        throw next;
      }
      return next;
    },
  };
  return page as unknown as FakePage;
}

interface FakeContextOptions {
  existingWorkers?: string[];
  waitWorker?: string | Error;
  page?: FakePage;
  newPageError?: Error;
  browserVersion?: string;
  closeGate?: Promise<void>;
}

function makeFakeContext(options: FakeContextOptions = {}) {
  const page = options.page ?? makeFakePage({});
  const closeHandlers: Array<() => void> = [];
  const state = { closed: false, waitCalls: [] as Array<{ event: string; options: unknown }> };
  const waitForEvent = vi.fn(async (event: string, waitOptions?: unknown) => {
    state.waitCalls.push({ event, options: waitOptions });
    if (event === 'serviceworker') {
      if (options.waitWorker instanceof Error) {
        throw options.waitWorker;
      }
      if (typeof options.waitWorker === 'string') {
        return { url: () => options.waitWorker };
      }
      throw new Error('no service worker event');
    }
    throw new Error('unexpected event ' + event);
  });
  const newPage = vi.fn(async () => {
    if (options.newPageError) {
      throw options.newPageError;
    }
    return page;
  });
  const context = {
    serviceWorkers: () => (options.existingWorkers ?? []).map((url) => ({ url: () => url })),
    waitForEvent,
    newPage,
    browser: () => ({ version: () => options.browserVersion ?? '143.0.0.0' }),
    close: async () => {
      if (options.closeGate) {
        await options.closeGate;
      }
      state.closed = true;
      for (const handler of closeHandlers) {
        handler();
      }
    },
    on: (event: string, handler: () => void) => {
      if (event === 'close') {
        closeHandlers.push(handler);
      }
      return context;
    },
  };
  return {
    context: context as unknown as BrowserContext,
    page,
    state,
    waitForEvent,
    newPage,
  };
}

describe('BrowserManager', () => {
  const roots: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'adguard-browser-'));
    roots.push(root);
    return root;
  }

  it('ensureReady launches persistent context lazily with exact headless chromium options and extension args', async () => {
    const { context, page } = makeFakeContext({
      existingWorkers: ['chrome-extension://abcdefghijklmnopabcdefghijklmnop/pages/background.js'],
    });
    const launch = vi.fn(async () => context);
    const manager = createBrowserManager({
      profileDir: '/tmp/test-profile',
      launchPersistentContext: launch,
      getRecentLogs: () => [],
      sleep: async () => undefined,
      now: () => 0,
    });
    expect(launch).not.toHaveBeenCalled();
    const first = await manager.ensureReady();
    expect(first).toBe(context);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith('/tmp/test-profile', {
      headless: true,
      channel: 'chromium',
      args: [
        '--disable-extensions-except=/opt/adguard',
        '--load-extension=/opt/adguard',
        '--disable-dev-shm-usage',
      ],
      handleSIGTERM: false,
      handleSIGINT: false,
      handleSIGHUP: false,
    });
    expect(manager.getExtensionId()).toBe('abcdefghijklmnopabcdefghijklmnop');
    expect(page.urls).toEqual([
      'chrome-extension://abcdefghijklmnopabcdefghijklmnop/pages/popup.html',
    ]);
    expect(page.closed).toBe(true);
    const second = await manager.ensureReady();
    expect(second).toBe(context);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it('ensureReady passes ADGUARD_CHROME_EXECUTABLE_PATH to Playwright when the executable exists', async () => {
    const root = makeRoot();
    roots.push(root);
    const executable = path.join(root, 'chrome');
    writeFileSync(executable, '#!/bin/sh\nexit 0\n');
    const previous = process.env.ADGUARD_CHROME_EXECUTABLE_PATH;
    process.env.ADGUARD_CHROME_EXECUTABLE_PATH = executable;
    const fake = makeFakeContext({
      existingWorkers: ['chrome-extension://customchrome/pages/background.js'],
    });
    const launchSpy = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(fake.context);
    try {
      const manager = createBrowserManager({
        profileDir: '/tmp/test-profile',
        sleep: async () => undefined,
        now: () => 0,
      });
      await manager.ensureReady();
      expect(launchSpy).toHaveBeenCalledTimes(1);
      expect(launchSpy.mock.calls[0]![1]).toMatchObject({ executablePath: executable });
    } finally {
      if (previous === undefined) {
        delete process.env.ADGUARD_CHROME_EXECUTABLE_PATH;
      } else {
        process.env.ADGUARD_CHROME_EXECUTABLE_PATH = previous;
      }
      launchSpy.mockRestore();
    }
  });

  it('BrowserManager logs launch, readiness, and startup failure events without token or tool arguments', async () => {
    const successLines: string[] = [];
    const successContext = makeFakeContext({
      existingWorkers: ['chrome-extension://loggedext/pages/background.js'],
    });
    const successManager = createBrowserManager({
      profileDir: '/tmp/test-profile',
      launchPersistentContext: async () => successContext.context,
      getRecentLogs: () => [],
      log: (message) => successLines.push(message),
      sleep: async () => undefined,
      now: () => 0,
    });
    await successManager.ensureReady();
    expect(successLines.some((line) => /launch/i.test(line))).toBe(true);
    expect(successLines.some((line) => /ready/i.test(line))).toBe(true);

    const failureLines: string[] = [];
    const failedManager = createBrowserManager({
      profileDir: '/tmp/test-profile',
      launchPersistentContext: async () => {
        throw new Error('launch boom');
      },
      getRecentLogs: () => [],
      log: (message) => failureLines.push(message),
      sleep: async () => undefined,
      now: () => 0,
    });
    await expect(failedManager.ensureReady()).rejects.toThrow(/launch boom/);
    expect(failureLines.some((line) => /launch/i.test(line))).toBe(true);
    expect(failureLines.some((line) => /startup failed/i.test(line))).toBe(true);
    expect(failureLines.some((line) => line.includes('launch boom'))).toBe(true);
    expect(failureLines.join('\n')).not.toContain('secret-token');
    expect(failureLines.join('\n')).not.toContain('https://secret-tool-argument.example');
  });

  it('ensureReady finds extension id from existing or waiting service worker URL', async () => {
    const existingUrl = 'chrome-extension://existingid/pages/background.js';
    const existing = makeFakeContext({ existingWorkers: [existingUrl] });
    const existingManager = createBrowserManager({
      launchPersistentContext: async () => existing.context,
      sleep: async () => undefined,
      now: () => 0,
    });
    await existingManager.ensureReady();
    expect(existingManager.getExtensionId()).toBe('existingid');
    expect(existing.waitForEvent).not.toHaveBeenCalled();

    const waitingUrl = 'chrome-extension://waitingid/pages/background.js';
    const waiting = makeFakeContext({ existingWorkers: [], waitWorker: waitingUrl });
    const waitingManager = createBrowserManager({
      launchPersistentContext: async () => waiting.context,
      sleep: async () => undefined,
      now: () => 0,
    });
    await waitingManager.ensureReady();
    expect(waitingManager.getExtensionId()).toBe('waitingid');
    expect(waiting.waitForEvent).toHaveBeenCalledWith('serviceworker', expect.any(Object));

    const missing = makeFakeContext({ existingWorkers: [], waitWorker: new Error('timeout') });
    const missingManager = createBrowserManager({
      launchPersistentContext: async () => missing.context,
      getRecentLogs: () => ['browser-log-line'],
      sleep: async () => undefined,
      now: () => 0,
    });
    try {
      await missingManager.ensureReady();
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ExtensionUnavailableError);
      expect((error as Error).message).toContain('browser-log-line');
    }
    expect(missing.newPage).not.toHaveBeenCalled();
  });

  it('ensureReady opens popup, polls getIsAppInitialized every 500 ms until exact true, and closes popup', async () => {
    const { context, page } = makeFakeContext({
      existingWorkers: ['chrome-extension://pollingid/pages/background.js'],
      page: makeFakePage({ responses: [false, undefined, true] }),
    });
    let currentTime = 0;
    const sleeps: number[] = [];
    const manager = createBrowserManager({
      profileDir: '/tmp/profile',
      launchPersistentContext: async () => context,
      readinessTimeoutMs: 5_000,
      readinessPollIntervalMs: 500,
      getRecentLogs: () => ['recent-log-line'],
      sleep: async (ms: number) => {
        sleeps.push(ms);
        currentTime += ms;
      },
      now: () => currentTime,
    });
    await manager.ensureReady();
    expect(page.urls).toEqual(['chrome-extension://pollingid/pages/popup.html']);
    expect(page.evaluateEnvelopes).toHaveLength(3);
    for (const envelope of page.evaluateEnvelopes) {
      expect(envelope).toMatchObject({
        handlerName: 'app',
        type: 'getIsAppInitialized',
      });
    }
    expect(sleeps).toEqual([500, 500]);
    expect(page.closed).toBe(true);
    expect(page.closeCalls).toBe(1);

    const timeoutPage = makeFakePage({ responses: [false] });
    const timeoutContext = makeFakeContext({
      existingWorkers: ['chrome-extension://timeoutid/pages/background.js'],
      page: timeoutPage,
    });
    let timeoutClock = 0;
    const timeoutManager = createBrowserManager({
      profileDir: '/tmp/profile',
      launchPersistentContext: async () => timeoutContext.context,
      readinessTimeoutMs: 1_200,
      readinessPollIntervalMs: 500,
      getRecentLogs: () => ['recent-timeout-log'],
      sleep: async (ms: number) => {
        timeoutClock += ms;
      },
      now: () => timeoutClock,
    });
    try {
      await timeoutManager.ensureReady();
      throw new Error('expected timeout');
    } catch (error) {
      expect(error).toBeInstanceOf(ExtensionReadinessTimeoutError);
      expect((error as Error).message).toContain('1200 ms');
      expect((error as Error).message).toContain('recent-timeout-log');
    }
    expect(timeoutPage.closed).toBe(true);
  });

  it('close closes context and next ensureReady launches again', async () => {
    const first = makeFakeContext({
      existingWorkers: ['chrome-extension://firstid/pages/background.js'],
    });
    const second = makeFakeContext({
      existingWorkers: ['chrome-extension://secondid/pages/background.js'],
    });
    const contexts = [first.context, second.context];
    const launch = vi.fn(async () => contexts.shift()!);
    const manager = createBrowserManager({
      launchPersistentContext: launch,
      sleep: async () => undefined,
      now: () => 0,
    });
    await manager.ensureReady();
    expect(manager.getExtensionId()).toBe('firstid');
    await manager.close();
    expect(first.state.closed).toBe(true);
    expect(() => manager.getExtensionId()).toThrow();
    await manager.ensureReady();
    expect(launch).toHaveBeenCalledTimes(2);
    expect(manager.getExtensionId()).toBe('secondid');
  });

  it('BrowserManager.ensureReady accepts AbortSignal, aborts readiness probing, and rejects the aborted caller with ExtensionAbortedError', async () => {
    const pendingEvaluate = new Promise<unknown>(() => undefined);
    const page = makeFakePage({ responses: [pendingEvaluate] });
    const fakeContext = makeFakeContext({
      existingWorkers: ['chrome-extension://abortid/pages/background.js'],
      page,
    });
    const manager = createBrowserManager({
      launchPersistentContext: async () => fakeContext.context,
      readinessTimeoutMs: 5_000,
      readinessPollIntervalMs: 500,
      sleep: async () => undefined,
      now: () => 0,
    });
    const controller = new AbortController();
    const pending = manager.ensureReady({ signal: controller.signal });
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ExtensionAbortedError);
    expect(page.urls).toEqual(['chrome-extension://abortid/pages/popup.html']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fakeContext.state.closed).toBe(true);
    expect(page.closed).toBe(true);
  });

  it('BrowserManager.ensureReady concurrent callers: aborting one caller rejects only that caller while shared startup continues for another caller', async () => {
    const fakeContext = makeFakeContext({
      existingWorkers: ['chrome-extension://sharedid/pages/background.js'],
    });
    let releaseLaunch!: (value: BrowserContext) => void;
    const launchGate = new Promise<BrowserContext>((resolve) => {
      releaseLaunch = resolve;
    });
    const launch = vi.fn(async () => launchGate);
    const manager = createBrowserManager({
      launchPersistentContext: launch,
      sleep: async () => undefined,
      now: () => 0,
    });
    const firstController = new AbortController();
    const first = manager.ensureReady({ signal: firstController.signal });
    const second = manager.ensureReady();
    await Promise.resolve();
    expect(launch).toHaveBeenCalledTimes(1);
    firstController.abort();
    await expect(first).rejects.toBeInstanceOf(ExtensionAbortedError);
    releaseLaunch(fakeContext.context);
    await expect(second).resolves.toBe(fakeContext.context);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(fakeContext.state.closed).toBe(false);
    expect(manager.getExtensionId()).toBe('sharedid');
  });

  it('BrowserManager.ensureReady aborting the last waiter aborts shared readiness probing and closes the launched context', async () => {
    const pendingEvaluate = new Promise<unknown>(() => undefined);
    const page = makeFakePage({ responses: [pendingEvaluate] });
    const firstContext = makeFakeContext({
      existingWorkers: ['chrome-extension://lastid/pages/background.js'],
      page,
    });
    const secondContext = makeFakeContext({
      existingWorkers: ['chrome-extension://nextid/pages/background.js'],
    });
    const contexts = [firstContext.context, secondContext.context];
    const launch = vi.fn(async () => contexts.shift()!);
    const manager = createBrowserManager({
      launchPersistentContext: launch,
      readinessTimeoutMs: 5_000,
      readinessPollIntervalMs: 500,
      sleep: async () => undefined,
      now: () => 0,
    });
    const controller = new AbortController();
    const pending = manager.ensureReady({ signal: controller.signal });
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ExtensionAbortedError);
    for (let attempt = 0; attempt < 20 && !firstContext.state.closed; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(firstContext.state.closed).toBe(true);
    expect(page.closed).toBe(true);
    const next = await manager.ensureReady();
    expect(next).toBe(secondContext.context);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('ensureReady closes a context whose startup is aborted during readiness instead of caching it, and a later ensureReady launches again', async () => {
    const root = makeRoot();
    const controller = new AbortController();
    const first = makeFakeContext({
      existingWorkers: ['chrome-extension://abortedid/pages/background.js'],
      page: makeFakePage({
        responses: [true],
        onEvaluate: (envelope) => {
          if (envelope.type === 'getIsAppInitialized') {
            controller.abort();
          }
        },
      }),
    });
    const second = makeFakeContext({
      existingWorkers: ['chrome-extension://recoveredid/pages/background.js'],
    });
    const contexts = [first.context, second.context];
    const launch = vi.fn(async () => contexts.shift()!);
    const manager = createBrowserManager({
      profileDir: path.join(root, 'profile'),
      profileMetaPath: path.join(root, 'meta.json'),
      launchPersistentContext: launch,
      sleep: async () => undefined,
      now: () => 0,
    });
    await expect(manager.ensureReady({ signal: controller.signal })).rejects.toBeInstanceOf(
      ExtensionAbortedError,
    );
    expect(first.state.closed).toBe(true);
    expect(first.page.closed).toBe(true);
    expect(() => manager.getExtensionId()).toThrow();
    expect(launch).toHaveBeenCalledTimes(1);
    const recovered = await manager.ensureReady();
    expect(recovered).toBe(second.context);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(manager.getExtensionId()).toBe('recoveredid');
  });

  it('an immediate ensureReady after the last waiter abort waits for startup cleanup before launching again', async () => {
    let releaseClose: () => void = () => undefined;
    const closeGate = new Promise<void>((resolve) => {
      releaseClose = resolve;
    });
    const first = makeFakeContext({
      existingWorkers: ['chrome-extension://cleanupid/pages/background.js'],
      page: makeFakePage({ responses: [new Promise<unknown>(() => undefined)] }),
      closeGate,
    });
    const second = makeFakeContext({
      existingWorkers: ['chrome-extension://relaunchid/pages/background.js'],
    });
    const contexts = [first.context, second.context];
    const launch = vi.fn(async () => contexts.shift()!);
    const manager = createBrowserManager({
      launchPersistentContext: launch,
      sleep: async () => undefined,
      now: () => 0,
    });
    const controller = new AbortController();
    const pending = manager.ensureReady({ signal: controller.signal });
    for (let attempt = 0; attempt < 20 && first.page.evaluateEnvelopes.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(ExtensionAbortedError);
    const next = manager.ensureReady();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await Promise.resolve();
    }
    expect(launch).toHaveBeenCalledTimes(1);
    expect(next).toBeInstanceOf(Promise);
    releaseClose();
    const resolved = await next;
    expect(resolved).toBe(second.context);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(first.state.closed).toBe(true);
    expect(first.page.closed).toBe(true);
  });

  it('ensureReady rejects incompatible persistent profile before Chromium launch and writes no metadata', async () => {
    const scenarios: Array<{
      content: string;
      runtimeUid: number;
      runtimeGid: number;
    }> = [
      {
        content: JSON.stringify({
          profileVersion: 2,
          workerVersion: PACKAGE_VERSION,
          extensionVersion: '5.6.3',
          chromiumVersion: '143.0.0.0',
          uid: 501,
          gid: 20,
        }),
        runtimeUid: 501,
        runtimeGid: 20,
      },
      { content: '{corrupt', runtimeUid: 501, runtimeGid: 20 },
      {
        content: JSON.stringify({
          profileVersion: 1,
          workerVersion: PACKAGE_VERSION,
          extensionVersion: '5.6.3',
          chromiumVersion: '143.0.0.0',
          uid: 502,
          gid: 21,
        }),
        runtimeUid: 501,
        runtimeGid: 20,
      },
    ];
    for (const scenario of scenarios) {
      const root = makeRoot();
      const profileDir = path.join(root, 'profile');
      const metaPath = path.join(root, 'meta.json');
      writeFileSync(metaPath, scenario.content);
      const launch = vi.fn(async () => makeFakeContext().context);
      const manager = createBrowserManager({
        profileDir,
        profileMetaPath: metaPath,
        runtimeUid: scenario.runtimeUid,
        runtimeGid: scenario.runtimeGid,
        workerVersion: PACKAGE_VERSION,
        launchPersistentContext: launch,
        sleep: async () => undefined,
        now: () => 0,
      });
      try {
        await manager.ensureReady();
        throw new Error('expected profile_incompatible');
      } catch (error) {
        expect(error).toMatchObject({ prefix: '[profile_incompatible]' });
      }
      expect(launch).not.toHaveBeenCalled();
      expect(readFileSync(metaPath, 'utf8')).toBe(scenario.content);
    }
  });

  it('ensureReady writes meta.json only after Chromium and AdGuard readiness succeed', async () => {
    const failedLaunchRoot = makeRoot();
    const failedLaunchMeta = path.join(failedLaunchRoot, 'meta.json');
    const failedLaunchManager = createBrowserManager({
      profileDir: path.join(failedLaunchRoot, 'profile'),
      profileMetaPath: failedLaunchMeta,
      runtimeUid: 501,
      runtimeGid: 20,
      workerVersion: PACKAGE_VERSION,
      launchPersistentContext: async () => {
        throw new Error('launch failed');
      },
      sleep: async () => undefined,
      now: () => 0,
    });
    await expect(failedLaunchManager.ensureReady()).rejects.toThrow(/launch failed/);
    expect(existsSync(failedLaunchMeta)).toBe(false);

    const failedReadyRoot = makeRoot();
    const failedReadyMeta = path.join(failedReadyRoot, 'meta.json');
    const failedReadyContext = makeFakeContext({
      existingWorkers: [],
      waitWorker: new Error('no worker'),
    });
    const failedReadyManager = createBrowserManager({
      profileDir: path.join(failedReadyRoot, 'profile'),
      profileMetaPath: failedReadyMeta,
      runtimeUid: 501,
      runtimeGid: 20,
      workerVersion: PACKAGE_VERSION,
      launchPersistentContext: async () => failedReadyContext.context,
      sleep: async () => undefined,
      now: () => 0,
    });
    await expect(failedReadyManager.ensureReady()).rejects.toBeInstanceOf(
      ExtensionUnavailableError,
    );
    expect(existsSync(failedReadyMeta)).toBe(false);

    const successRoot = makeRoot();
    const successProfileDir = path.join(successRoot, 'profile');
    const successMeta = path.join(successRoot, 'meta.json');
    const successContext = makeFakeContext({
      existingWorkers: ['chrome-extension://manifestext/pages/background.js'],
      page: makeFakePage({ responses: [true, '5.6.3'] }),
      browserVersion: '143.0.0.0',
    });
    const successManager = createBrowserManager({
      profileDir: successProfileDir,
      profileMetaPath: successMeta,
      runtimeUid: 501,
      runtimeGid: 20,
      workerVersion: PACKAGE_VERSION,
      launchPersistentContext: async () => successContext.context,
      sleep: async () => undefined,
      now: () => 0,
    });
    await successManager.ensureReady();
    expect(JSON.parse(readFileSync(successMeta, 'utf8'))).toEqual({
      profileVersion: 1,
      workerVersion: PACKAGE_VERSION,
      extensionVersion: '5.6.3',
      chromiumVersion: '143.0.0.0',
      uid: 501,
      gid: 20,
    });
    expect(readdirSync(successRoot)).toEqual(['meta.json']);
    expect(successContext.page.closed).toBe(true);
    expect(successContext.page.evaluateOptions).toContainEqual({ isolatedContext: false });
  });

  it('ensureReady migrates an older persistent profile before launch and writes updated metadata after readiness', async () => {
    const root = makeRoot();
    const profileDir = path.join(root, 'profile');
    const metaPath = path.join(root, 'meta.json');
    mkdirSync(profileDir);
    writeFileSync(
      metaPath,
      JSON.stringify({
        profileVersion: 0,
        workerVersion: '0.0.1',
        extensionVersion: '5.5.0',
        chromiumVersion: '140.0.0.0',
        uid: 501,
        gid: 20,
      }),
    );
    const events: string[] = [];
    const migration = vi.fn(async (context: { profileDir: string }) => {
      events.push('migrate');
      writeFileSync(path.join(context.profileDir, 'migrated.txt'), 'done');
    });
    const context = makeFakeContext({
      existingWorkers: ['chrome-extension://migratedext/pages/background.js'],
      page: makeFakePage({ responses: [true, '5.6.3'] }),
      browserVersion: '143.0.0.0',
    });
    const launch = vi.fn(async () => {
      events.push('launch');
      expect(existsSync(path.join(profileDir, 'migrated.txt'))).toBe(true);
      expect(JSON.parse(readFileSync(metaPath, 'utf8')).profileVersion).toBe(0);
      return context.context;
    });
    const manager = createBrowserManager({
      profileDir,
      profileMetaPath: metaPath,
      runtimeUid: 501,
      runtimeGid: 20,
      workerVersion: PACKAGE_VERSION,
      profileMigrations: { 0: migration },
      launchPersistentContext: launch,
      sleep: async () => undefined,
      now: () => 0,
    });
    await manager.ensureReady();
    expect(migration).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['migrate', 'launch']);
    expect(JSON.parse(readFileSync(metaPath, 'utf8'))).toEqual({
      profileVersion: 1,
      workerVersion: PACKAGE_VERSION,
      extensionVersion: '5.6.3',
      chromiumVersion: '143.0.0.0',
      uid: 501,
      gid: 20,
    });
  });

  it('ensureReady preserves extension profile preferences and Chrome-compatible user-agent for persistent profiles', async () => {
    const root = makeRoot();
    const profileDir = path.join(root, 'profile');
    const metaPath = path.join(root, 'meta.json');
    const context = makeFakeContext({
      existingWorkers: ['chrome-extension://persistentext/pages/background.js'],
      page: makeFakePage({ responses: [true, '5.6.3'] }),
      browserVersion: '143.0.0.0',
    });
    const launchSpy = vi
      .spyOn(chromium, 'launchPersistentContext')
      .mockResolvedValue(context.context);
    const manager = createBrowserManager({
      profileDir,
      profileMetaPath: metaPath,
      runtimeUid: 501,
      runtimeGid: 20,
      workerVersion: PACKAGE_VERSION,
      sleep: async () => undefined,
      now: () => 0,
    });
    await manager.ensureReady();
    expect(launchSpy).toHaveBeenCalledTimes(1);
    const [userDataDir, launchOptions] = launchSpy.mock.calls[0] as [
      string,
      { headless: boolean; channel: string; args: string[] },
    ];
    expect(userDataDir).toBe(profileDir);
    expect(launchOptions.headless).toBe(true);
    expect(launchOptions.channel).toBe('chromium');
    expect(launchOptions.args).toEqual([
      '--disable-extensions-except=/opt/adguard',
      '--load-extension=/opt/adguard',
      '--disable-dev-shm-usage',
      '--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
    ]);
    const preferences = JSON.parse(
      readFileSync(path.join(profileDir, 'Default', 'Preferences'), 'utf8'),
    ) as {
      extensions?: { settings?: Record<string, { user_scripts_enabled?: boolean }> };
    };
    const settings = preferences.extensions?.settings ?? {};
    const extensionIds = Object.keys(settings);
    expect(extensionIds).toHaveLength(1);
    expect(settings[extensionIds[0]!]?.user_scripts_enabled).toBe(true);
    expect(JSON.parse(readFileSync(metaPath, 'utf8'))).toEqual({
      profileVersion: 1,
      workerVersion: PACKAGE_VERSION,
      extensionVersion: '5.6.3',
      chromiumVersion: '143.0.0.0',
      uid: 501,
      gid: 20,
    });
  });

  it('ensureReady maps profile metadata write failure to a startup error and closes the launched context', async () => {
    const root = makeRoot();
    const readonlyDir = path.join(root, 'readonly');
    mkdirSync(readonlyDir, { mode: 0o500 });
    const metaPath = path.join(readonlyDir, 'meta.json');
    const context = makeFakeContext({
      existingWorkers: ['chrome-extension://writefail/pages/background.js'],
      page: makeFakePage({ responses: [true, '5.6.3'] }),
    });
    const manager = createBrowserManager({
      profileDir: path.join(root, 'profile'),
      profileMetaPath: metaPath,
      runtimeUid: 501,
      runtimeGid: 20,
      workerVersion: PACKAGE_VERSION,
      launchPersistentContext: async () => context.context,
      sleep: async () => undefined,
      now: () => 0,
    });
    try {
      await manager.ensureReady();
      throw new Error('expected metadata write failure');
    } catch (error) {
      expect((error as Error).message).toMatch(/profile metadata/i);
    } finally {
      try {
        const { chmodSync } = await import('node:fs');
        chmodSync(readonlyDir, 0o700);
      } catch {
        // Ignore cleanup chmod failures.
      }
    }
    expect(context.state.closed).toBe(true);
    expect(context.page.closed).toBe(true);
    expect(existsSync(metaPath)).toBe(false);
  });

  it('ensureReady rejects and does not cache a context closed during post-readiness version read, then launches fresh', async () => {
    const root = makeRoot();
    let closeFirstContext: () => void = () => undefined;
    const first = makeFakeContext({
      existingWorkers: ['chrome-extension://closeduringstartup/pages/background.js'],
      page: makeFakePage({
        responses: [true, '5.6.3'],
        onEvaluate: (envelope) => {
          if ((envelope as unknown) === undefined) {
            closeFirstContext();
          }
        },
      }),
    });
    closeFirstContext = () => {
      void first.context.close();
    };
    const second = makeFakeContext({
      existingWorkers: ['chrome-extension://freshafterclose/pages/background.js'],
      page: makeFakePage({ responses: [true, '5.6.3'] }),
    });
    const contexts = [first.context, second.context];
    const launch = vi.fn(async () => contexts.shift()!);
    const metaPath = path.join(root, 'meta.json');
    const manager = createBrowserManager({
      profileDir: path.join(root, 'profile'),
      profileMetaPath: metaPath,
      runtimeUid: 501,
      runtimeGid: 20,
      workerVersion: PACKAGE_VERSION,
      launchPersistentContext: launch,
      sleep: async () => undefined,
      now: () => 0,
    });
    await expect(manager.ensureReady()).rejects.toThrow(/closed during startup/i);
    expect(first.state.closed).toBe(true);
    expect(existsSync(metaPath)).toBe(false);
    expect(() => manager.getExtensionId()).toThrow();
    expect(launch).toHaveBeenCalledTimes(1);
    const recovered = await manager.ensureReady();
    expect(recovered).toBe(second.context);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(manager.getExtensionId()).toBe('freshafterclose');
    expect(second.state.closed).toBe(false);
  });
});
