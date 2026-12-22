import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext, Page } from 'playwright';
import {
  ExtensionTimeoutError,
  ExtensionUnavailableError,
  createExtensionBridge,
  type ExtensionBridge,
} from '../../../../src/worker/adguard/bridge.js';
import {
  ADGUARD_STATUS_INPUT_SCHEMA,
  ADGUARD_STATUS_TOOL,
  ADGUARD_STATUS_TOOL_NAME,
  buildAdguardStatusResult,
  createAdguardStatusHandler,
  mapToolFailureToToolResult,
} from '../../../../src/worker/adguard/tools.js';
import type {
  ExtensionAllowlistResponse,
  ExtensionOptionsData,
  ExtensionUserRulesResponse,
} from '../../../../src/worker/adguard/messages.js';
import { makeFilterEntry } from './fixtures.js';

interface FakePage extends Page {
  gotoUrls: string[];
  closeCalls: number;
  closed: boolean;
  envelopes: Array<{ handlerName: string; type: string; data?: unknown }>;
}

function makeFakePage(options: {
  gotoError?: Error;
  evaluate?: (type: string, data: unknown) => Promise<unknown> | unknown;
}): FakePage {
  const state = {
    gotoUrls: [] as string[],
    closeCalls: 0,
    closed: false,
    envelopes: [] as Array<{ handlerName: string; type: string; data?: unknown }>,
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
    async evaluate(_fn: unknown, arg?: unknown) {
      const envelope = arg as { handlerName: string; type: string; data?: unknown };
      state.envelopes.push(envelope);
      if (options.evaluate) {
        return options.evaluate(envelope.type, envelope.data);
      }
      if (envelope.type === 'getIsAppInitialized') {
        return true;
      }
      return {};
    },
  };
  return page as unknown as FakePage;
}

function makeContext(page: FakePage): BrowserContext {
  return { newPage: vi.fn(async () => page) } as unknown as BrowserContext;
}

function toolText(result: { content: Array<{ type: string; text?: string }> }): string {
  const first = result.content[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error('expected text tool result');
  }
  return first.text;
}

describe('adguard_status', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('adguard_status schema accepts empty object and rejects unexpected input with [invalid_input] before bridge work', async () => {
    expect(ADGUARD_STATUS_TOOL_NAME).toBe('adguard_status');
    expect(ADGUARD_STATUS_TOOL.name).toBe('adguard_status');
    expect(ADGUARD_STATUS_TOOL.inputSchema).toMatchObject({ type: 'object' });
    expect(ADGUARD_STATUS_INPUT_SCHEMA.safeParse({}).success).toBe(true);
    expect(ADGUARD_STATUS_INPUT_SCHEMA.safeParse({ unexpected: true }).success).toBe(false);

    const runOperation = vi.fn(async () => ({ content: [{ type: 'text', text: '{}' }] }));
    const bridge = { runOperation } as unknown as ExtensionBridge;
    const getRecentLogs = vi.fn(() => ['validation-log']);
    const handler = createAdguardStatusHandler(bridge, getRecentLogs);
    const rejected = await handler({ unexpected: true });
    expect(rejected.isError).toBe(true);
    expect(toolText(rejected).startsWith('[invalid_input] adguard_status input is invalid:')).toBe(
      true,
    );
    expect(runOperation).not.toHaveBeenCalled();
    expect(getRecentLogs).not.toHaveBeenCalled();

    const accepted = await handler({});
    expect(accepted).toEqual({ content: [{ type: 'text', text: '{}' }] });
    expect(runOperation).toHaveBeenCalledTimes(1);
  });

  it('buildAdguardStatusResult maps live extension data with exact formulas', () => {
    const optionsData: ExtensionOptionsData = {
      appVersion: '5.6.3',
      settings: { values: { 'adguard-disabled': false } },
      filtersInfo: { rulesCount: 12345 },
      filtersMetadata: {
        filters: [
          makeFilterEntry({ filterId: 1, enabled: true }),
          makeFilterEntry({ filterId: 999, enabled: true }),
          makeFilterEntry({ filterId: 2, enabled: false }),
          makeFilterEntry({ filterId: 1000, enabled: false }),
          makeFilterEntry({ filterId: 1001, enabled: true }),
          makeFilterEntry({ filterId: 0, enabled: true }),
          makeFilterEntry({ filterId: '3' as never, enabled: true }),
        ],
        categories: [],
      },
    };
    const userRulesResponse: ExtensionUserRulesResponse = {
      content: 'rule1\n\nrule2\r\n rule3 \r\n',
    };
    const allowlistResponse: ExtensionAllowlistResponse = {
      content: 'example.com\n\nads.example\n',
    };
    expect(buildAdguardStatusResult({ optionsData, userRulesResponse, allowlistResponse })).toEqual(
      {
        ready: true,
        version: '5.6.3',
        protectionEnabled: true,
        enabledFilters: 2,
        customFilters: 2,
        userRulesCount: 3,
        allowlistCount: 2,
        rulesCount: 12345,
      },
    );
    expect(
      buildAdguardStatusResult({
        optionsData: {
          ...optionsData,
          settings: { values: { 'adguard-disabled': true } },
        },
        userRulesResponse,
        allowlistResponse,
      }).protectionEnabled,
    ).toBe(false);
  });

  it('buildAdguardStatusResult defaults missing fields deterministically', () => {
    expect(
      buildAdguardStatusResult({
        optionsData: {},
        userRulesResponse: {},
        allowlistResponse: {},
      }),
    ).toEqual({
      ready: true,
      version: '',
      protectionEnabled: true,
      enabledFilters: 0,
      customFilters: 0,
      userRulesCount: 0,
      allowlistCount: 0,
      rulesCount: 0,
    });
    expect(
      buildAdguardStatusResult({
        optionsData: {
          appVersion: '5.6.3',
          settings: { values: {} },
          filtersInfo: {},
          filtersMetadata: {},
        },
        userRulesResponse: {},
        allowlistResponse: {},
      }),
    ).toEqual({
      ready: true,
      version: '5.6.3',
      protectionEnabled: true,
      enabledFilters: 0,
      customFilters: 0,
      userRulesCount: 0,
      allowlistCount: 0,
      rulesCount: 0,
    });
  });

  it('buildAdguardStatusResult counts LF, CRLF, and blank lines consistently', () => {
    const result = buildAdguardStatusResult({
      optionsData: {},
      userRulesResponse: { content: 'a\n  \r\nb\r\nc' },
      allowlistResponse: { content: 'x\r\n\r\ny\n\n z ' },
    });
    expect(result.userRulesCount).toBe(3);
    expect(result.allowlistCount).toBe(3);
    expect(
      buildAdguardStatusResult({
        optionsData: {},
        userRulesResponse: { content: 'one\r\ntwo\nthree' },
        allowlistResponse: { content: '   \n\r\n\t' },
      }),
    ).toMatchObject({ userRulesCount: 3, allowlistCount: 0 });
  });

  it('buildAdguardStatusResult counts a non-empty allowlist response', () => {
    const result = buildAdguardStatusResult({
      optionsData: {},
      userRulesResponse: {},
      allowlistResponse: { content: 'example.com\n\nads.example\n' },
    });
    expect(result.allowlistCount).toBe(2);
  });

  it('adguard_status handler runs readiness probe then getOptionsData, getUserRules, and getAllowlistDomains on one operation page', async () => {
    const page = makeFakePage({
      evaluate: (type) => {
        if (type === 'getIsAppInitialized') {
          return true;
        }
        if (type === 'getOptionsData') {
          return {
            appVersion: '5.6.3',
            settings: { values: { 'adguard-disabled': false } },
            filtersInfo: { rulesCount: 17 },
            filtersMetadata: {
              filters: [{ filterId: 1, enabled: true }],
              categories: [],
            },
          };
        }
        if (type === 'getUserRules') {
          return { content: 'rule-a\nrule-b' };
        }
        if (type === 'getAllowlistDomains') {
          return { content: 'example.com' };
        }
        return {};
      },
    });
    const context = makeContext(page);
    const bridge = createExtensionBridge({
      ensureContext: async () => context,
      getExtensionId: () => 'extid',
      getRecentLogs: () => [],
    });
    const handler = createAdguardStatusHandler(bridge, () => []);
    const result = await handler({});
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(toolText(result))).toEqual({
      ready: true,
      version: '5.6.3',
      protectionEnabled: true,
      enabledFilters: 1,
      customFilters: 0,
      userRulesCount: 2,
      allowlistCount: 1,
      rulesCount: 17,
    });
    expect(page.gotoUrls).toEqual(['chrome-extension://extid/pages/popup.html']);
    expect(page.closeCalls).toBe(1);
    expect(page.envelopes.map((envelope) => envelope.type)).toEqual([
      'getIsAppInitialized',
      'getOptionsData',
      'getUserRules',
      'getAllowlistDomains',
    ]);
    expect((context.newPage as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it('adguard_status maps extension message timeout to [extension_timeout] tool error', async () => {
    const page = makeFakePage({
      evaluate: (type) => {
        if (type === 'getIsAppInitialized') {
          return true;
        }
        if (type === 'getOptionsData') {
          return new Promise(() => undefined);
        }
        return {};
      },
    });
    const context = makeContext(page);
    const logs = ['timeout-log-1', 'timeout-log-2'];
    const bridge = createExtensionBridge({
      ensureContext: async () => context,
      getExtensionId: () => 'extid',
      messageTimeoutMs: 5,
      getRecentLogs: () => logs,
    });
    const handler = createAdguardStatusHandler(bridge, () => logs);
    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(toolText(result)).toBe(
      '[extension_timeout] AdGuard extension message timed out. Worker logs: timeout-log-1\ntimeout-log-2.',
    );
    expect(page.closeCalls).toBe(1);
  });

  it('adguard_status maps readiness timeout to [extension_timeout] with recent worker logs', async () => {
    const page = makeFakePage({
      evaluate: () => false,
    });
    const context = makeContext(page);
    const logs = ['readiness-log'];
    const bridge = createExtensionBridge({
      ensureContext: async () => context,
      getExtensionId: () => 'extid',
      readinessTimeoutMs: 15,
      readinessPollIntervalMs: 5,
      getRecentLogs: () => logs,
    });
    const handler = createAdguardStatusHandler(bridge, () => logs);
    const result = await handler({});
    expect(result.isError).toBe(true);
    const text = toolText(result);
    expect(text).toBe(
      '[extension_timeout] AdGuard app did not initialize within 60000 ms. Worker logs: readiness-log.',
    );
    expect(page.closeCalls).toBe(1);
  });

  it('adguard_status maps missing extension or service worker to [extension_rejected] with recent worker logs', async () => {
    const logs = ['missing-extension-log'];
    const bridge = createExtensionBridge({
      ensureContext: async () => {
        throw new ExtensionUnavailableError(
          'AdGuard extension service worker was not found',
          logs[0],
        );
      },
      getExtensionId: () => 'extid',
      getRecentLogs: () => logs,
    });
    const handler = createAdguardStatusHandler(bridge, () => logs);
    const result = await handler({});
    expect(result.isError).toBe(true);
    expect(toolText(result)).toBe(
      '[extension_rejected] AdGuard extension is unavailable: AdGuard extension service worker was not found. Worker logs: missing-extension-log.',
    );
  });

  it('adguard_status maps popup page load failure to [extension_rejected] with recent worker logs', async () => {
    const page = makeFakePage({ gotoError: new Error('net::ERR_FILE_NOT_FOUND') });
    const context = makeContext(page);
    const logs = ['page-log'];
    const bridge = createExtensionBridge({
      ensureContext: async () => context,
      getExtensionId: () => 'extid',
      getRecentLogs: () => logs,
    });
    const handler = createAdguardStatusHandler(bridge, () => logs);
    const result = await handler({});
    expect(result.isError).toBe(true);
    const text = toolText(result);
    expect(text).toBe(
      '[extension_rejected] AdGuard extension page failed to load: navigation to chrome-extension://extid/pages/popup.html failed: net::ERR_FILE_NOT_FOUND. Worker logs: page-log.',
    );
    expect(page.closed).toBe(true);
    expect(page.closeCalls).toBe(1);
  });

  it('mapToolFailureToToolResult maps unknown browser failure to [worker_unhealthy] with recent worker logs', () => {
    const result = mapToolFailureToToolResult(new Error('browser launch exploded'), () => [
      'log-a',
      'log-b',
    ]);
    expect(result.isError).toBe(true);
    expect(toolText(result)).toBe(
      '[worker_unhealthy] AdGuard browser failed to start or execute: browser launch exploded. Worker logs: log-a\nlog-b.',
    );
    const noLogs = mapToolFailureToToolResult(new Error('browser launch exploded'), () => []);
    expect(toolText(noLogs)).toBe(
      '[worker_unhealthy] AdGuard browser failed to start or execute: browser launch exploded. Worker logs: (no worker logs).',
    );
    const timeout = mapToolFailureToToolResult(new ExtensionTimeoutError('hidden'), () => []);
    expect(toolText(timeout)).toBe(
      '[extension_timeout] AdGuard extension message timed out. Worker logs: (no worker logs).',
    );
  });
});
