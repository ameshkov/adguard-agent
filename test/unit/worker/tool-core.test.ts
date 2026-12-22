import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import {
  ExtensionAbortedError,
  ExtensionReadinessTimeoutError,
  ExtensionRejectedError,
  ExtensionTimeoutError,
  ExtensionUnavailableError,
  createExtensionBridge,
  type ExtensionBridge,
} from '../../../src/worker/adguard/bridge.js';
import {
  createWorkerHttpServer,
  createWorkerToolCore,
  startWorkerFromEnv,
  startWorkerRuntime,
} from '../../../src/worker/main.js';
import {
  ADGUARD_TOOL_NAMES,
  mapToolFailureToToolResult,
} from '../../../src/worker/adguard/tools.js';
import { EXTENSION_MESSAGE_TYPES } from '../../../src/worker/adguard/messages.js';
import type { BrowserManager } from '../../../src/worker/browser.js';
import { ProfileIncompatibleError } from '../../../src/worker/profile.js';
import type { PlaywrightBridge, PlaywrightBridgeOptions } from '../../../src/worker/playwright.js';
import type { ToolDefinition, ToolResult, WorkerToolCore } from '../../../src/shared/types.js';
import { createFakeOperationBridge, makeFilterEntry } from './adguard/fixtures.js';

function makeTool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
  };
}

function makeBrowserManager(options?: {
  ensureReady?: (options?: { signal?: AbortSignal }) => Promise<BrowserContext>;
  getExtensionId?: () => string;
}) {
  const ensureReady = vi.fn(
    options?.ensureReady ?? (async () => ({}) as unknown as BrowserContext),
  );
  const getExtensionId = vi.fn(options?.getExtensionId ?? (() => 'extid'));
  const close = vi.fn(async () => undefined);
  const manager: BrowserManager = { ensureReady, getExtensionId, close };
  return { manager, ensureReady, getExtensionId, close };
}

function makePlaywrightBridge(options?: {
  tools?: ToolDefinition[];
  callTool?: (
    name: string,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => Promise<ToolResult>;
}) {
  const listTools = vi.fn(
    async (): Promise<ToolDefinition[]> =>
      options?.tools ?? [makeTool('browser_navigate'), makeTool('browser_take_screenshot')],
  );
  const callTool = vi.fn(
    options?.callTool ??
      (async (name: string, args?: Record<string, unknown>): Promise<ToolResult> => ({
        content: [{ type: 'text', text: JSON.stringify({ name, args: args ?? null }) }],
      })),
  );
  const close = vi.fn(async () => undefined);
  const bridge: PlaywrightBridge = { listTools, callTool, close };
  return { bridge, listTools, callTool, close };
}

function makeFakeStatusPage() {
  const evaluate = vi.fn(async (_fn: unknown, arg?: unknown) => {
    const type = (arg as { type: string }).type;
    if (type === 'getIsAppInitialized') {
      return true;
    }
    if (type === 'getOptionsData') {
      return {
        appVersion: '5.6.3',
        settings: { values: { 'adguard-disabled': false } },
        filtersInfo: { rulesCount: 5 },
        filtersMetadata: {
          filters: [makeFilterEntry({ filterId: 1, enabled: true })],
          categories: [],
        },
      };
    }
    if (type === 'getUserRules') {
      return { content: 'rule-a' };
    }
    if (type === 'getAllowlistDomains') {
      return { content: '' };
    }
    return {};
  });
  const close = vi.fn(async () => undefined);
  const goto = vi.fn(async () => undefined);
  const page = { goto, close, evaluate };
  const newPage = vi.fn(async () => page);
  const context = { newPage } as unknown as BrowserContext;
  return { context, page, newPage, goto, close, evaluate };
}

function resultText(result: ToolResult): string {
  const first = result.content[0];
  if (!first || first.type !== 'text') {
    throw new Error('expected text result');
  }
  return first.text;
}

describe('worker tool core', () => {
  const originalHome = process.env.HOME;
  const originalCache = process.env.XDG_CACHE_HOME;

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalCache === undefined) {
      delete process.env.XDG_CACHE_HOME;
    } else {
      process.env.XDG_CACHE_HOME = originalCache;
    }
  });

  it('tools/list returns Playwright tools plus all fifteen AdGuard tools with exact names', async () => {
    const browser = makeBrowserManager();
    const fakeBridge = makePlaywrightBridge({
      tools: [
        makeTool('browser_navigate'),
        makeTool('browser_run_code_unsafe'),
        makeTool('webmcp_submit'),
        makeTool('browser_take_screenshot'),
      ],
    });
    const playwrightFactory = vi.fn(async (_options: PlaywrightBridgeOptions) => fakeBridge.bridge);
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: playwrightFactory,
    });
    const tools = await core.listTools();
    expect(tools.map((tool) => tool.name)).toEqual([
      'browser_navigate',
      'browser_take_screenshot',
      ...ADGUARD_TOOL_NAMES,
    ]);
    expect(tools.filter((tool) => tool.name.startsWith('adguard_'))).toHaveLength(15);
    expect(tools.some((tool) => tool.name === 'browser_run_code_unsafe')).toBe(false);
    expect(tools.some((tool) => tool.name.startsWith('webmcp_'))).toBe(false);
    expect(browser.ensureReady).not.toHaveBeenCalled();
    expect(fakeBridge.listTools).toHaveBeenCalledTimes(1);
    expect(playwrightFactory).toHaveBeenCalledTimes(1);
    const options = playwrightFactory.mock.calls[0]?.[0] as PlaywrightBridgeOptions;
    expect(options.getContext).toBeTypeOf('function');
  });

  it('tools/call rejects browser_run_code_unsafe and webmcp_* names before browser or Playwright work', async () => {
    const browser = makeBrowserManager();
    const fakeBridge = makePlaywrightBridge();
    const playwrightFactory = vi.fn(async (_options: PlaywrightBridgeOptions) => fakeBridge.bridge);
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: playwrightFactory,
    });
    for (const name of ['browser_run_code_unsafe', 'webmcp_submit', 'webmcp_other']) {
      const result = await core.callTool(name, {});
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[invalid_input]')).toBe(true);
    }
    expect(browser.ensureReady).not.toHaveBeenCalled();
    expect(playwrightFactory).not.toHaveBeenCalled();
    expect(fakeBridge.callTool).not.toHaveBeenCalled();
  });

  it('tools/call adguard_status invalid input returns [invalid_input] directly before ensureReady and bridge work', async () => {
    const browser = makeBrowserManager();
    const fakeBridge = makePlaywrightBridge();
    const playwrightFactory = vi.fn(async (_options: PlaywrightBridgeOptions) => fakeBridge.bridge);
    const getRecentLogs = vi.fn(() => ['should-not-be-used']);
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs,
      createPlaywrightBridge: playwrightFactory,
    });
    const result = await core.callTool('adguard_status', { unexpected: true });
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[invalid_input] adguard_status input is invalid:')).toBe(
      true,
    );
    expect(browser.ensureReady).not.toHaveBeenCalled();
    expect(playwrightFactory).not.toHaveBeenCalled();
    expect(getRecentLogs).not.toHaveBeenCalled();
  });

  it('tools/call adguard_status lazily starts browser manager then runs one bridge operation', async () => {
    const fakePage = makeFakeStatusPage();
    const browser = makeBrowserManager({
      ensureReady: async () => fakePage.context,
      getExtensionId: () => 'extid',
    });
    const fakeBridge = makePlaywrightBridge();
    const playwrightFactory = vi.fn(async (_options: PlaywrightBridgeOptions) => fakeBridge.bridge);
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: playwrightFactory,
    });
    const result = await core.callTool('adguard_status', {});
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(resultText(result))).toEqual({
      ready: true,
      version: '5.6.3',
      protectionEnabled: true,
      enabledFilters: 1,
      customFilters: 0,
      userRulesCount: 1,
      allowlistCount: 0,
      rulesCount: 5,
    });
    expect(browser.ensureReady).toHaveBeenCalledTimes(1);
    expect(fakePage.newPage).toHaveBeenCalledTimes(1);
    expect(fakePage.goto).toHaveBeenCalledWith('chrome-extension://extid/pages/popup.html');
    const types = fakePage.evaluate.mock.calls.map((call) => (call[1] as { type: string }).type);
    expect(types).toEqual([
      'getIsAppInitialized',
      'getOptionsData',
      'getUserRules',
      'getAllowlistDomains',
    ]);
    expect(fakePage.close).toHaveBeenCalledTimes(1);
    expect(playwrightFactory).not.toHaveBeenCalled();
  });

  it('tools/call browser tool lazily starts browser manager then forwards once to Playwright bridge', async () => {
    const browser = makeBrowserManager();
    const fakeBridge = makePlaywrightBridge();
    const playwrightFactory = vi.fn(async (_options: PlaywrightBridgeOptions) => fakeBridge.bridge);
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: playwrightFactory,
    });
    const result = await core.callTool('browser_navigate', { url: 'https://example.com' });
    expect(browser.ensureReady).toHaveBeenCalledTimes(1);
    expect(playwrightFactory).toHaveBeenCalledTimes(1);
    expect(fakeBridge.listTools).not.toHaveBeenCalled();
    expect(fakeBridge.callTool).toHaveBeenCalledTimes(1);
    expect(browser.ensureReady).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(fakeBridge.callTool).toHaveBeenCalledWith(
      'browser_navigate',
      { url: 'https://example.com' },
      { signal: expect.any(AbortSignal) },
    );
    expect(JSON.parse(resultText(result))).toEqual({
      name: 'browser_navigate',
      args: { url: 'https://example.com' },
    });
  });

  it('tools/call adguard_status maps ensureReady ExtensionUnavailableError, ExtensionReadinessTimeoutError, and browser launch Error to isError tool results with stable prefixes and recent logs', async () => {
    const logs = ['adguard-log-a'];
    const cases: Array<{ error: Error; prefix: string }> = [
      {
        error: new ExtensionUnavailableError('extension missing'),
        prefix: '[extension_rejected]',
      },
      {
        error: new ExtensionReadinessTimeoutError('not ready'),
        prefix: '[extension_timeout]',
      },
      {
        error: new Error('browser launch failed'),
        prefix: '[worker_unhealthy]',
      },
    ];
    for (const testCase of cases) {
      const browser = makeBrowserManager({
        ensureReady: async () => {
          throw testCase.error;
        },
      });
      const core = createWorkerToolCore({
        browserManager: browser.manager,
        getRecentLogs: () => logs,
        createPlaywrightBridge: vi.fn(
          async (_options: PlaywrightBridgeOptions) => makePlaywrightBridge().bridge,
        ),
      });
      const result = await core.callTool('adguard_status', {});
      expect(result.isError).toBe(true);
      const text = resultText(result);
      expect(text.startsWith(testCase.prefix)).toBe(true);
      expect(text).toContain('adguard-log-a');
      expect(text).toBe(resultText(mapToolFailureToToolResult(testCase.error, () => logs)));
    }
  });

  it('tools/call browser tool maps ensureReady ExtensionUnavailableError, ExtensionReadinessTimeoutError, and browser launch Error to isError tool results with stable prefixes and recent logs', async () => {
    const logs = ['browser-log-a'];
    const cases: Array<{ error: Error; prefix: string }> = [
      {
        error: new ExtensionUnavailableError('extension missing'),
        prefix: '[extension_rejected]',
      },
      {
        error: new ExtensionReadinessTimeoutError('not ready'),
        prefix: '[extension_timeout]',
      },
      {
        error: new Error('browser launch failed'),
        prefix: '[worker_unhealthy]',
      },
    ];
    for (const testCase of cases) {
      const fakeBridge = makePlaywrightBridge();
      const browser = makeBrowserManager({
        ensureReady: async () => {
          throw testCase.error;
        },
      });
      const core = createWorkerToolCore({
        browserManager: browser.manager,
        getRecentLogs: () => logs,
        createPlaywrightBridge: async () => fakeBridge.bridge,
      });
      const result = await core.callTool('browser_navigate', { url: 'https://example.com' });
      expect(result.isError).toBe(true);
      const text = resultText(result);
      expect(text.startsWith(testCase.prefix)).toBe(true);
      expect(text).toContain('browser-log-a');
      expect(text).toBe(resultText(mapToolFailureToToolResult(testCase.error, () => logs)));
      expect(fakeBridge.callTool).not.toHaveBeenCalled();
    }
  });

  it('browser and adguard_status ensureReady failures use one shared error-to-tool-result mapping', async () => {
    const logs = ['shared-log'];
    const error = new ExtensionUnavailableError('service worker missing');
    const browser = makeBrowserManager({
      ensureReady: async () => {
        throw error;
      },
    });
    const fakeBridge = makePlaywrightBridge();
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => logs,
      createPlaywrightBridge: async () => fakeBridge.bridge,
    });
    const adguardResult = await core.callTool('adguard_status', {});
    const browserResult = await core.callTool('browser_navigate', { url: 'https://example.com' });
    expect(adguardResult.content).toEqual(browserResult.content);
    expect(adguardResult.isError).toBe(true);
    expect(browserResult.isError).toBe(true);
  });

  it('tool calls are serialized by one queue', async () => {
    const browser = makeBrowserManager();
    let releaseFirst: () => void = () => undefined;
    let firstStarted: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const events: string[] = [];
    let callCount = 0;
    const fakeBridge = makePlaywrightBridge({
      callTool: async (name) => {
        callCount += 1;
        events.push('start-' + name);
        if (callCount === 1) {
          firstStarted();
          await gate;
        }
        events.push('end-' + name);
        return { content: [{ type: 'text', text: name }] };
      },
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => fakeBridge.bridge,
    });
    const first = core.callTool('browser_navigate', { url: 'https://one.example' });
    const second = core.callTool('browser_click', { ref: 'e1' });
    await started;
    expect(events).toEqual(['start-browser_navigate']);
    releaseFirst();
    const firstResult = await first;
    const secondResult = await second;
    expect(firstResult.isError).toBeUndefined();
    expect(secondResult.isError).toBeUndefined();
    expect(events).toEqual([
      'start-browser_navigate',
      'end-browser_navigate',
      'start-browser_click',
      'end-browser_click',
    ]);
  });

  it('startWorkerFromEnv uses an injected tool core, requires the token, prepares runtime directories, and binds without starting a browser', async () => {
    const fakeCore: WorkerToolCore = {
      listTools: vi.fn(async () => []),
      callTool: vi.fn(async () => ({ content: [] })),
    };
    await expect(startWorkerFromEnv({ env: {}, toolCore: fakeCore })).rejects.toThrow(
      /ADGUARD_WORKER_TOKEN/,
    );
    const server = await startWorkerFromEnv({
      env: { ADGUARD_WORKER_TOKEN: 'worker-token' },
      toolCore: fakeCore,
    });
    try {
      expect(server.listening).toBe(true);
      const address = server.address();
      expect(address).toMatchObject({ address: '0.0.0.0', port: 8765 });
      expect(process.env.HOME).toBe('/tmp/adguard-agent-home');
      expect(process.env.XDG_CACHE_HOME).toBe('/tmp/adguard-agent-cache');
      expect(fakeCore.listTools).not.toHaveBeenCalled();
      expect(fakeCore.callTool).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it('startWorkerRuntime records listening, launch, and startup failure lines in the default worker log buffer without tokens or tool arguments', async () => {
    const profileDir = mkdtempSync(path.join(tmpdir(), 'adguard-agent-worker-logs-'));
    const token = 'secret-worker-log-token';
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const launchSpy = vi
      .spyOn(chromium, 'launchPersistentContext')
      .mockRejectedValue(new Error('launch boom'));
    const runtime = await startWorkerRuntime({
      env: { ADGUARD_WORKER_TOKEN: token, ADGUARD_PROFILE_DIR: profileDir },
      listenPort: 0,
    });
    try {
      const argumentUrl = 'https://secret-tool-argument.example/page';
      const result = await runtime.toolCore.callTool('browser_navigate', { url: argumentUrl });
      expect(result.isError).toBe(true);
      const text = resultText(result);
      expect(text.startsWith('[worker_unhealthy]')).toBe(true);
      expect(text).toContain('Worker logs:');
      expect(text).toMatch(/AdGuard Agent worker listening on 0\.0\.0\.0:\d+/);
      expect(text).toMatch(/launching Chromium/i);
      expect(text).toMatch(/browser startup failed: launch boom/i);
      expect(text).not.toContain(token);
      expect(text).not.toContain(argumentUrl);
      const recorded = stderrSpy.mock.calls.map((call) => String(call[0])).join('');
      expect(recorded).toMatch(/AdGuard Agent worker listening on 0\.0\.0\.0:\d+/);
      expect(recorded).toMatch(/browser startup failed: launch boom/i);
    } finally {
      launchSpy.mockRestore();
      stderrSpy.mockRestore();
      runtime.server.closeAllConnections?.();
      await new Promise<void>((resolve) => runtime.server.close(() => resolve()));
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it('tools/call dispatches each AdGuard tool to its registered handler and passes AbortSignal', async () => {
    const validArgs: Record<string, Record<string, unknown>> = {
      adguard_status: {},
      adguard_get_settings: {},
      adguard_set_setting: { key: 'hide-rate-block', value: true },
      adguard_set_protection: { enabled: true },
      adguard_reset_extension: {},
      adguard_get_filters: {},
      adguard_set_filter_enabled: { filterId: 2, enabled: true },
      adguard_add_custom_filter: { url: 'https://example.com/filter.txt' },
      adguard_remove_custom_filter: { filterId: 1000 },
      adguard_get_user_rules: {},
      adguard_add_user_rules: { rules: ['||example.com^'] },
      adguard_remove_user_rules: { rules: ['||example.com^'] },
      adguard_set_user_rules: { rules: '||example.com^' },
      adguard_get_allowlist: {},
      adguard_set_allowlist: { domains: ['example.com'] },
    };
    for (const name of ADGUARD_TOOL_NAMES) {
      const observedSignals: Array<AbortSignal | undefined> = [];
      const runOperation = vi.fn(
        async (_operation: unknown, options?: { signal?: AbortSignal }) => {
          observedSignals.push(options?.signal);
          throw new Error('handler reached bridge');
        },
      );
      const fakeExtensionBridge = { runOperation } as unknown as ExtensionBridge;
      const browser = makeBrowserManager();
      const core = createWorkerToolCore({
        browserManager: browser.manager,
        getRecentLogs: () => [],
        createExtensionBridge: () => fakeExtensionBridge,
        createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
      });
      const controller = new AbortController();
      const result = await core.callTool(name, validArgs[name], {
        signal: controller.signal,
      });
      expect(runOperation).toHaveBeenCalledTimes(1);
      expect(observedSignals[0]).toBeInstanceOf(AbortSignal);
      expect(result.isError).toBe(true);
    }
  });

  it('tools/call cancels a queued call with [cancelled] and runs no browser or extension work', async () => {
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<ToolResult>((resolve) => {
      releaseFirst = () => resolve({ content: [{ type: 'text', text: 'first-done' }] });
    });
    const fakePlaywright = makePlaywrightBridge({
      callTool: async () => firstGate,
    });
    const runOperation = vi.fn(async () => ({ content: [{ type: 'text', text: 'unexpected' }] }));
    const fakeExtensionBridge = { runOperation } as unknown as ExtensionBridge;
    const browser = makeBrowserManager();
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => fakePlaywright.bridge,
      createExtensionBridge: () => fakeExtensionBridge,
    });
    const first = core.callTool('browser_navigate', { url: 'https://one.example' });
    for (
      let attempt = 0;
      attempt < 20 && fakePlaywright.callTool.mock.calls.length === 0;
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const controller = new AbortController();
    const second = core.callTool('adguard_get_settings', {}, { signal: controller.signal });
    controller.abort();
    const secondResult = await second;
    expect(secondResult.isError).toBe(true);
    expect(resultText(secondResult).startsWith('[cancelled]')).toBe(true);
    expect(runOperation).not.toHaveBeenCalled();
    expect(fakePlaywright.callTool).toHaveBeenCalledTimes(1);
    releaseFirst();
    await first;
  });

  it('tools/call maps active cancellation or 180000 ms deadline of a mutation to outcome_unknown naming reconciliation tool', async () => {
    const runOperation = vi.fn(
      async (_operation: unknown, options?: { signal?: AbortSignal }) =>
        new Promise<ToolResult>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => reject(new ExtensionAbortedError('aborted')),
            { once: true },
          );
        }),
    );
    const fakeExtensionBridge = { runOperation } as unknown as ExtensionBridge;
    const browser = makeBrowserManager();
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createExtensionBridge: () => fakeExtensionBridge,
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
    });
    const controller = new AbortController();
    const cancelled = core.callTool(
      'adguard_set_setting',
      { key: 'hide-rate-block', value: true },
      { signal: controller.signal },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort();
    const cancelledResult = await cancelled;
    expect(cancelledResult.isError).toBe(true);
    expect(resultText(cancelledResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(cancelledResult)).toContain('adguard_get_settings');
    await new Promise((resolve) => setTimeout(resolve, 0));

    let releaseDeadline: () => void = () => undefined;
    const deadlineGate = new Promise<ToolResult>((resolve) => {
      releaseDeadline = () => resolve({ content: [{ type: 'text', text: 'late' }] });
    });
    const deadlineBridge = {
      runOperation: vi.fn(async () => deadlineGate),
    } as unknown as ExtensionBridge;
    const deadlineCore = createWorkerToolCore({
      browserManager: makeBrowserManager().manager,
      getRecentLogs: () => [],
      createExtensionBridge: () => deadlineBridge,
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
      activeCallTimeoutMs: 20,
    });
    const deadlineResult = await deadlineCore.callTool('adguard_set_setting', {
      key: 'hide-rate-block',
      value: true,
    });
    expect(deadlineResult.isError).toBe(true);
    expect(resultText(deadlineResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(deadlineResult)).toContain('adguard_get_settings');
    releaseDeadline();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('tools/call preserves [invalid_input] before ensureReady for every AdGuard tool', async () => {
    for (const name of ADGUARD_TOOL_NAMES) {
      const browser = makeBrowserManager();
      const runOperation = vi.fn(async () => ({ content: [] }));
      const fakeExtensionBridge = { runOperation } as unknown as ExtensionBridge;
      const getRecentLogs = vi.fn(() => ['should-not-use']);
      const core = createWorkerToolCore({
        browserManager: browser.manager,
        getRecentLogs,
        createExtensionBridge: () => fakeExtensionBridge,
        createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
      });
      const result = await core.callTool(name, { unexpected: true });
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[invalid_input] ' + name + ' input is invalid:')).toBe(
        true,
      );
      expect(browser.ensureReady).not.toHaveBeenCalled();
      expect(runOperation).not.toHaveBeenCalled();
      expect(getRecentLogs).not.toHaveBeenCalled();
    }
  });

  it('tools/call abort during readiness of a mutation returns outcome_unknown naming reconciliation tool', async () => {
    const page = {
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
        const type = (arg as { type?: string } | undefined)?.type;
        if (type === EXTENSION_MESSAGE_TYPES.getIsAppInitialized) {
          return await new Promise<never>(() => undefined);
        }
        return true;
      }),
    };
    const context = { newPage: vi.fn(async () => page) } as unknown as BrowserContext;
    const browser = makeBrowserManager({
      ensureReady: async () => context,
      getExtensionId: () => 'extid',
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
    });
    const controller = new AbortController();
    const pending = core.callTool(
      'adguard_set_setting',
      { key: 'hide-rate-block', value: true },
      { signal: controller.signal },
    );
    for (let attempt = 0; attempt < 20 && page.evaluate.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(result)).toContain('adguard_get_settings');
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('tools/call abort during pre-send read of a mutation returns outcome_unknown naming reconciliation tool', async () => {
    const page = {
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
        const type = (arg as { type?: string } | undefined)?.type;
        if (type === EXTENSION_MESSAGE_TYPES.getUserRules) {
          return await new Promise<never>(() => undefined);
        }
        if (type === EXTENSION_MESSAGE_TYPES.getIsAppInitialized) {
          return true;
        }
        return {};
      }),
    };
    const context = { newPage: vi.fn(async () => page) } as unknown as BrowserContext;
    const browser = makeBrowserManager({
      ensureReady: async () => context,
      getExtensionId: () => 'extid',
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
    });
    const controller = new AbortController();
    const pending = core.callTool(
      'adguard_add_user_rules',
      { rules: ['||example.com^'] },
      { signal: controller.signal },
    );
    const sawRead = () =>
      page.evaluate.mock.calls.some(
        (call) =>
          (call[1] as { type?: string } | undefined)?.type === EXTENSION_MESSAGE_TYPES.getUserRules,
      );
    for (let attempt = 0; attempt < 20 && !sawRead(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(result)).toContain('adguard_get_user_rules');
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('tools/call abort after mutation send returns outcome_unknown naming reconciliation tool', async () => {
    const page = {
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
        const type = (arg as { type?: string } | undefined)?.type;
        if (type === EXTENSION_MESSAGE_TYPES.changeUserSetting) {
          return await new Promise<never>(() => undefined);
        }
        if (type === EXTENSION_MESSAGE_TYPES.getIsAppInitialized) {
          return true;
        }
        return {};
      }),
    };
    const context = { newPage: vi.fn(async () => page) } as unknown as BrowserContext;
    const browser = makeBrowserManager({
      ensureReady: async () => context,
      getExtensionId: () => 'extid',
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
    });
    const controller = new AbortController();
    const pending = core.callTool(
      'adguard_set_setting',
      { key: 'hide-rate-block', value: true },
      { signal: controller.signal },
    );
    const sawSend = () =>
      page.evaluate.mock.calls.some(
        (call) =>
          (call[1] as { type?: string } | undefined)?.type ===
          EXTENSION_MESSAGE_TYPES.changeUserSetting,
      );
    for (let attempt = 0; attempt < 20 && !sawSend(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(result)).toContain('adguard_get_settings');
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('tools/call abort of an active read returns [cancelled] and never extension_rejected', async () => {
    const page = {
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
        const type = (arg as { type?: string } | undefined)?.type;
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return await new Promise<never>(() => undefined);
        }
        if (type === EXTENSION_MESSAGE_TYPES.getIsAppInitialized) {
          return true;
        }
        return {};
      }),
    };
    const context = { newPage: vi.fn(async () => page) } as unknown as BrowserContext;
    const browser = makeBrowserManager({
      ensureReady: async () => context,
      getExtensionId: () => 'extid',
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
    });
    const controller = new AbortController();
    const pending = core.callTool('adguard_get_settings', {}, { signal: controller.signal });
    const sawRead = () =>
      page.evaluate.mock.calls.some(
        (call) =>
          (call[1] as { type?: string } | undefined)?.type ===
          EXTENSION_MESSAGE_TYPES.getOptionsData,
      );
    for (let attempt = 0; attempt < 20 && !sawRead(); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[cancelled]')).toBe(true);
    expect(text).not.toContain('[extension_rejected]');
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('tools/call browser tool forwards the call AbortSignal to ensureReady and PlaywrightBridge.callTool', async () => {
    const context = {} as BrowserContext;
    const browser = makeBrowserManager({
      ensureReady: async () => context,
    });
    const fakeBridge = makePlaywrightBridge();
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => fakeBridge.bridge,
    });
    const controller = new AbortController();
    const result = await core.callTool(
      'browser_navigate',
      { url: 'https://example.com' },
      { signal: controller.signal },
    );
    expect(result.isError).toBeUndefined();
    const ensureSignal = (browser.ensureReady.mock.calls[0]?.[0] as { signal?: AbortSignal })
      ?.signal;
    expect(ensureSignal).toBeInstanceOf(AbortSignal);
    expect(fakeBridge.callTool).toHaveBeenCalledWith(
      'browser_navigate',
      { url: 'https://example.com' },
      { signal: ensureSignal },
    );
  });

  it('tools/call active Playwright browser abort returns [cancelled], not extension_rejected or worker_unhealthy, and does not replay', async () => {
    let releaseBrowser: () => void = () => undefined;
    const browserGate = new Promise<ToolResult>((resolve) => {
      releaseBrowser = () => resolve({ content: [{ type: 'text', text: 'late-browser' }] });
    });
    const fakePlaywright = makePlaywrightBridge({
      callTool: async () => browserGate,
    });
    const runOperation = vi.fn(async () => ({ content: [{ type: 'text', text: 'unexpected' }] }));
    const fakeExtensionBridge = { runOperation } as unknown as ExtensionBridge;
    const browser = makeBrowserManager();
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => fakePlaywright.bridge,
      createExtensionBridge: () => fakeExtensionBridge,
    });
    const controller = new AbortController();
    const pending = core.callTool(
      'browser_navigate',
      { url: 'https://example.com' },
      { signal: controller.signal },
    );
    for (
      let attempt = 0;
      attempt < 20 && fakePlaywright.callTool.mock.calls.length === 0;
      attempt += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[cancelled]')).toBe(true);
    expect(text).not.toContain('[extension_rejected]');
    expect(text).not.toContain('[worker_unhealthy]');
    expect(fakePlaywright.callTool).toHaveBeenCalledTimes(1);
    expect(runOperation).not.toHaveBeenCalled();
    releaseBrowser();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('tools/call adguard mutation forwards its AbortSignal into ExtensionBridge.ensureContext and browserManager.ensureReady during Chromium startup', async () => {
    let observedSignal: AbortSignal | undefined;
    const browser = makeBrowserManager({
      ensureReady: async (options?: { signal?: AbortSignal }) => {
        observedSignal = options?.signal;
        return await new Promise<BrowserContext>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => reject(new ExtensionAbortedError('startup aborted')),
            { once: true },
          );
        });
      },
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
    });
    const controller = new AbortController();
    const pending = core.callTool(
      'adguard_set_setting',
      { key: 'hide-rate-block', value: true },
      { signal: controller.signal },
    );
    for (let attempt = 0; attempt < 20 && !observedSignal; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    expect(observedSignal?.aborted).toBe(false);
    expect(browser.ensureReady).toHaveBeenCalledWith({ signal: observedSignal });
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(observedSignal?.aborted).toBe(true);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(result)).toContain('adguard_get_settings');
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('tools/call maps handler outcome_unknown and extension_rejected results unchanged without replay', async () => {
    const timeoutFake = createFakeOperationBridge({
      storage: { 'adguard-settings': { 'hide-rate-block': false } },
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.changeUserSetting) {
          throw new ExtensionTimeoutError('timed out');
        }
        return {};
      },
    });
    const timeoutCore = createWorkerToolCore({
      browserManager: makeBrowserManager().manager,
      getRecentLogs: () => [],
      createExtensionBridge: () => timeoutFake.bridge,
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
    });
    const outcome = await timeoutCore.callTool('adguard_set_setting', {
      key: 'hide-rate-block',
      value: true,
    });
    expect(outcome.isError).toBe(true);
    expect(resultText(outcome).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(outcome)).toContain('adguard_get_settings');
    expect(timeoutFake.sent).toHaveLength(1);
    expect(timeoutFake.runOperation).toHaveBeenCalledTimes(1);

    const rejectedFake = createFakeOperationBridge({
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.changeApplicationFilteringPaused) {
          throw new ExtensionRejectedError('engine rejected protection change');
        }
        return {};
      },
    });
    const rejectedCore = createWorkerToolCore({
      browserManager: makeBrowserManager().manager,
      getRecentLogs: () => [],
      createExtensionBridge: () => rejectedFake.bridge,
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
    });
    const rejected = await rejectedCore.callTool('adguard_set_protection', { enabled: true });
    expect(rejected.isError).toBe(true);
    expect(resultText(rejected).startsWith('[extension_rejected]')).toBe(true);
    expect(resultText(rejected)).toContain('engine rejected protection change');
    expect(rejectedFake.sent).toHaveLength(1);
    expect(rejectedFake.runOperation).toHaveBeenCalledTimes(1);
  });

  it('browser_close sets closing state before enqueue, rejects later calls with session_closing, waits for earlier queued calls, and closes Chromium', async () => {
    const events: string[] = [];
    let releaseActive: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    let startedActive: () => void = () => undefined;
    const activeStarted = new Promise<void>((resolve) => {
      startedActive = resolve;
    });
    const browser = makeBrowserManager();
    const bridge = makePlaywrightBridge({
      callTool: async (name) => {
        events.push('bridge:' + name);
        if (name === 'browser_navigate') {
          startedActive();
          await gate;
        }
        return { content: [{ type: 'text', text: 'result:' + name }] };
      },
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => bridge.bridge,
    });
    const first = core.callTool('browser_navigate', { url: 'https://example.com' });
    await activeStarted;
    expect(core.getState()).toBe('running');
    const closeCall = core.callTool('browser_close', {});
    expect(core.getState()).toBe('closing');
    const later = await core.callTool('browser_click', { ref: 'e1' });
    expect(later.isError).toBe(true);
    expect(resultText(later).startsWith('[session_closing]')).toBe(true);
    expect(browser.ensureReady).toHaveBeenCalledTimes(1);
    expect(events).toEqual(['bridge:browser_navigate']);
    releaseActive();
    await first;
    await closeCall;
    expect(events).toEqual(['bridge:browser_navigate', 'bridge:browser_close']);
    expect(bridge.callTool).toHaveBeenLastCalledWith(
      'browser_close',
      {},
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('cancelling a queued browser_close before execution restores running state and health 200', async () => {
    const token = 'queued-close-token';
    let releaseActive: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    let activeStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      activeStarted = resolve;
    });
    const browser = makeBrowserManager();
    const bridge = makePlaywrightBridge({
      callTool: async (name) => {
        if (name === 'browser_navigate') {
          activeStarted();
          await gate;
        }
        return { content: [{ type: 'text', text: 'result:' + name }] };
      },
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => bridge.bridge,
    });
    const server = createWorkerHttpServer({
      token,
      toolCore: core,
      getState: () => core.getState(),
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const healthUrl = 'http://127.0.0.1:' + String(port) + '/health';
    const healthHeaders = { Authorization: 'Bearer ' + token };
    try {
      const active = core.callTool('browser_navigate', { url: 'https://example.com' });
      await started;
      const controller = new AbortController();
      const closeCall = core.callTool('browser_close', {}, { signal: controller.signal });
      expect(core.getState()).toBe('closing');
      const closingResponse = await fetch(healthUrl, { headers: healthHeaders });
      expect(closingResponse.status).toBe(503);
      await closingResponse.json();
      controller.abort();
      const closeResult = await closeCall;
      expect(closeResult.isError).toBe(true);
      expect(resultText(closeResult).startsWith('[cancelled]')).toBe(true);
      expect(core.getState()).toBe('running');
      const runningResponse = await fetch(healthUrl, { headers: healthHeaders });
      expect(runningResponse.status).toBe(200);
      expect(await runningResponse.json()).toMatchObject({ ok: true, state: 'running' });
      expect(bridge.callTool).toHaveBeenCalledTimes(1);
      expect(bridge.callTool).toHaveBeenCalledWith(
        'browser_navigate',
        { url: 'https://example.com' },
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(browser.close).not.toHaveBeenCalled();
      releaseActive();
      await active;
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('aborting an active browser_close returns [cancelled] and keeps cleanup pending until Chromium closes', async () => {
    let bridgeStarted: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      bridgeStarted = resolve;
    });
    let releaseCleanup: () => void = () => undefined;
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const browser = makeBrowserManager();
    let closeObserved = false;
    browser.close.mockImplementation(async () => {
      closeObserved = true;
    });
    const bridge = makePlaywrightBridge({
      callTool: async (name, _args, options) => {
        if (name === 'browser_close') {
          bridgeStarted();
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted) {
              resolve();
              return;
            }
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          await cleanupGate;
          throw new Error('late close failure');
        }
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => bridge.bridge,
    });
    const controller = new AbortController();
    const pending = core.callTool('browser_close', {}, { signal: controller.signal });
    await started;
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[cancelled]')).toBe(true);
    expect(text).toContain('browser_close');
    expect(core.getState()).toBe('closing');
    expect(closeObserved).toBe(false);
    releaseCleanup();
    for (let attempt = 0; attempt < 20 && !closeObserved; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(browser.close).toHaveBeenCalledTimes(1);
  });

  it('browser_close closes Chromium even when the Playwright close call fails', async () => {
    const browser = makeBrowserManager();
    const bridge = makePlaywrightBridge({
      callTool: async () => {
        throw new Error('playwright close failed');
      },
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => bridge.bridge,
    });
    const result = await core.callTool('browser_close', {});
    expect(result.isError).toBe(true);
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(core.getState()).toBe('closing');
  });

  it('WorkerToolCore shutdown waits for active and queued work up to the grace period, rejects unstarted calls with session_closing, closes browser and Playwright bridge, and is idempotent', async () => {
    const events: string[] = [];
    let releaseActive: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseActive = resolve;
    });
    let startedActive: () => void = () => undefined;
    const activeStarted = new Promise<void>((resolve) => {
      startedActive = resolve;
    });
    const browser = makeBrowserManager();
    const bridge = makePlaywrightBridge({
      callTool: async (name) => {
        events.push('start:' + name);
        if (name === 'browser_navigate') {
          startedActive();
          await gate;
        }
        events.push('end:' + name);
        return { content: [{ type: 'text', text: name }] };
      },
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => bridge.bridge,
    });
    const active = core.callTool('browser_navigate', { url: 'https://example.com' });
    const queued = core.callTool('browser_click', { ref: 'e1' });
    await activeStarted;
    const shutdown = core.shutdown?.({ graceMs: 1_000 });
    expect(shutdown).toBeDefined();
    expect(core.getState()).toBe('closing');
    const rejectedDuringShutdown = await core.callTool('browser_click', { ref: 'e2' });
    expect(resultText(rejectedDuringShutdown).startsWith('[session_closing]')).toBe(true);
    await Promise.resolve();
    expect(events).toEqual(['start:browser_navigate']);
    releaseActive();
    await active;
    await queued;
    await shutdown;
    expect(events).toEqual([
      'start:browser_navigate',
      'end:browser_navigate',
      'start:browser_click',
      'end:browser_click',
    ]);
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(bridge.close).toHaveBeenCalledTimes(1);
    const secondShutdown = core.shutdown?.({ graceMs: 1_000 });
    expect(secondShutdown).toBe(shutdown);
    await secondShutdown;
    expect(browser.close).toHaveBeenCalledTimes(1);
    expect(bridge.close).toHaveBeenCalledTimes(1);

    const timeoutBrowser = makeBrowserManager();
    const timeoutBridge = makePlaywrightBridge({
      callTool: async () => new Promise<ToolResult>(() => undefined),
    });
    const timeoutCore = createWorkerToolCore({
      browserManager: timeoutBrowser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => timeoutBridge.bridge,
    });
    const activeTimeout = timeoutCore.callTool('browser_navigate', { url: 'https://example.com' });
    const queuedTimeout = timeoutCore.callTool('browser_click', { ref: 'e1' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await timeoutCore.shutdown?.({ graceMs: 20 });
    const queuedResult = await queuedTimeout;
    expect(queuedResult.isError).toBe(true);
    expect(resultText(queuedResult).startsWith('[session_closing]')).toBe(true);
    await activeTimeout;
    expect(timeoutBrowser.close).toHaveBeenCalledTimes(1);
    expect(timeoutBridge.close).toHaveBeenCalledTimes(1);
  });

  it('tools/call after shutdown returns session_closing without reaching browser or extension work', async () => {
    const browser = makeBrowserManager();
    const bridge = makePlaywrightBridge();
    const runOperation = vi.fn(async () => ({}));
    const fakeExtensionBridge = { runOperation } as unknown as ExtensionBridge;
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createExtensionBridge: () => fakeExtensionBridge,
      createPlaywrightBridge: async () => bridge.bridge,
    });
    await core.shutdown?.({ graceMs: 100 });
    const result = await core.callTool('adguard_status', {});
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe(
      '[session_closing] Session is closing; the call was not started.',
    );
    expect(browser.ensureReady).not.toHaveBeenCalled();
    expect(runOperation).not.toHaveBeenCalled();
    expect(bridge.callTool).not.toHaveBeenCalled();
  });

  it('tools/call maps a profile_incompatible readiness failure to a [profile_incompatible] tool result', async () => {
    const browser = makeBrowserManager({
      ensureReady: async () => {
        throw new ProfileIncompatibleError(
          'Persistent profile version 2 is newer than supported version 1. Run adguard-agent delete-data or use a newer image.',
        );
      },
    });
    const bridge = makePlaywrightBridge();
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => bridge.bridge,
    });
    const result = await core.callTool('browser_navigate', { url: 'https://example.com' });
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[profile_incompatible]')).toBe(true);
    expect(resultText(result)).toContain('delete-data');
    expect(bridge.callTool).not.toHaveBeenCalled();
  });

  it('tools/call maps an extension page crash during a mutation to outcome_unknown naming the reconciliation tool', async () => {
    const page = {
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
        if (arg && typeof arg === 'object' && 'handlerName' in arg) {
          const envelope = arg as { type?: string };
          if (envelope.type === EXTENSION_MESSAGE_TYPES.getIsAppInitialized) {
            return true;
          }
          if (envelope.type === EXTENSION_MESSAGE_TYPES.changeUserSetting) {
            throw new Error('Target page, context or browser has crashed');
          }
        }
        return {};
      }),
    };
    const context = { newPage: vi.fn(async () => page) } as unknown as BrowserContext;
    const browser = makeBrowserManager({
      ensureReady: async () => context,
      getExtensionId: () => 'extid',
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
    });
    const result = await core.callTool('adguard_set_setting', {
      key: 'hide-rate-block',
      value: true,
    });
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[outcome_unknown]')).toBe(true);
    expect(text).toContain('adguard_get_settings');
    expect(page.close).toHaveBeenCalledTimes(1);
  });

  it('a hanging extension storage read times out, closes its page, and releases the serial queue for the next call', async () => {
    const events: string[] = [];
    const firstPage = {
      label: 'first',
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => {
        events.push('close:first');
      }),
      evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
        if (arg && typeof arg === 'object' && !Array.isArray(arg) && 'handlerName' in arg) {
          const envelope = arg as { type?: string };
          if (envelope.type === EXTENSION_MESSAGE_TYPES.getIsAppInitialized) {
            return true;
          }
          return {};
        }
        events.push('hang:first');
        return await new Promise(() => undefined);
      }),
    };
    const secondPage = {
      label: 'second',
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => {
        events.push('close:second');
      }),
      evaluate: vi.fn(async (_fn: unknown, arg?: unknown) => {
        if (arg && typeof arg === 'object' && 'handlerName' in arg) {
          const envelope = arg as { type?: string };
          if (envelope.type === EXTENSION_MESSAGE_TYPES.getIsAppInitialized) {
            return true;
          }
          if (envelope.type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
            return {
              appVersion: '5.6.3',
              settings: { values: { 'adguard-disabled': false } },
              filtersInfo: { rulesCount: 0 },
              filtersMetadata: { filters: [], categories: [] },
            };
          }
          if (envelope.type === EXTENSION_MESSAGE_TYPES.getUserRules) {
            return { content: '' };
          }
          if (envelope.type === EXTENSION_MESSAGE_TYPES.getAllowlistDomains) {
            return { content: '' };
          }
          return {};
        }
        return {};
      }),
    };
    const pages = [firstPage, secondPage];
    const context = {
      newPage: vi.fn(async () => {
        const nextPage = pages.shift();
        if (!nextPage) {
          throw new Error('unexpected extra page');
        }
        events.push('open:' + nextPage.label);
        return nextPage;
      }),
    } as unknown as BrowserContext;
    const browser = makeBrowserManager({
      ensureReady: async () => context,
      getExtensionId: () => 'extid',
    });
    const core = createWorkerToolCore({
      browserManager: browser.manager,
      getRecentLogs: () => [],
      createExtensionBridge: (options) =>
        createExtensionBridge({
          ...options,
          messageTimeoutMs: 25,
        }),
      createPlaywrightBridge: async () => makePlaywrightBridge().bridge,
    });
    const first = core.callTool('adguard_add_custom_filter', {
      url: 'https://example.com/filter.txt',
    });
    const second = core.callTool('adguard_status', {});
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.isError).toBe(true);
    expect(resultText(firstResult).startsWith('[extension_timeout]')).toBe(true);
    expect(secondResult.isError).toBeUndefined();
    expect(resultText(secondResult)).toContain('"ready":true');
    expect(events).toEqual([
      'open:first',
      'hang:first',
      'close:first',
      'open:second',
      'close:second',
    ]);
  }, 2_000);
});
