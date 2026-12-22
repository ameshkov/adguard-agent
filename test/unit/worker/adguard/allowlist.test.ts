import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionRejectedError,
  ExtensionTimeoutError,
  ExtensionTransportError,
} from '../../../../src/worker/adguard/bridge.js';
import { EXTENSION_MESSAGE_TYPES } from '../../../../src/worker/adguard/messages.js';
import {
  createAdguardToolHandlers,
  type AdguardToolHandler,
} from '../../../../src/worker/adguard/tools.js';
import type { ToolResult } from '../../../../src/shared/types.js';
import { createFakeOperationBridge, type FakeOperationBridge } from './fixtures.js';

function resultText(result: ToolResult): string {
  const first = result.content[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error('expected text result');
  }
  return first.text;
}

function resultJson<T = Record<string, unknown>>(result: ToolResult): T {
  return JSON.parse(resultText(result)) as T;
}

function handlerFor(
  fake: FakeOperationBridge,
  name: string,
  getRecentLogs: () => string[] = () => [],
): AdguardToolHandler {
  const handler = createAdguardToolHandlers(fake.bridge, getRecentLogs)[name];
  if (!handler) {
    throw new Error('Missing handler ' + name);
  }
  return handler;
}

function makeAllowlistFake(options: {
  allowlistMode?: boolean;
  initialContent?: string;
  storage?: Record<string, unknown>;
}) {
  const allowlistMode = options.allowlistMode ?? true;
  return createFakeOperationBridge({
    storage: options.storage ?? {
      'adguard-settings': {
        'default-allowlist-mode': allowlistMode,
        ...(allowlistMode
          ? { 'allowlist-domains': JSON.stringify(['seeded.example']) }
          : { 'block-list-domains': JSON.stringify(['seeded.example']) }),
      },
    },
    send: (type, data, _sendOptions, storage, _sent) => {
      if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
        return {
          settings: {
            values: {
              'default-allowlist-mode': (storage['adguard-settings'] as Record<string, unknown>)[
                'default-allowlist-mode'
              ],
            },
          },
        };
      }
      if (type === EXTENSION_MESSAGE_TYPES.getAllowlistDomains) {
        return {
          content: options.initialContent ?? 'seeded.example',
          appVersion: '5.6.3',
        };
      }
      if (type === EXTENSION_MESSAGE_TYPES.saveAllowlistDomains) {
        const value = (data as { value: string }).value;
        const domains = value.split(/\r?\n/).filter((entry) => entry.trim().length > 0);
        const settings = storage['adguard-settings'] as Record<string, unknown>;
        const key =
          settings['default-allowlist-mode'] === false ? 'block-list-domains' : 'allowlist-domains';
        settings[key] = JSON.stringify(domains);
        return undefined;
      }
      return {};
    },
  });
}

describe('AdGuard allowlist handlers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('adguard_get_allowlist reads mode and normalized domains and content on one operation page', async () => {
    const fake = createFakeOperationBridge({
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return { settings: { values: { 'default-allowlist-mode': true } } };
        }
        if (type === EXTENSION_MESSAGE_TYPES.getAllowlistDomains) {
          return { content: ' example.com \r\n\nads.example\n', appVersion: '5.6.3' };
        }
        return {};
      },
    });
    const result = await handlerFor(fake, 'adguard_get_allowlist')({});
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      mode: 'allowlist',
      domains: ['example.com', 'ads.example'],
      content: 'example.com\nads.example',
    });
    expect(fake.runOperation).toHaveBeenCalledTimes(1);
    expect(fake.sent.map((entry) => entry.type)).toEqual(['getOptionsData', 'getAllowlistDomains']);
  });

  it('adguard_get_allowlist treats default-allowlist-mode true as allowlist and false as blocklist', async () => {
    for (const [value, expectedMode] of [
      [true, 'allowlist'],
      [false, 'blocklist'],
    ] as const) {
      const fake = createFakeOperationBridge({
        send: (type) => {
          if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
            return { settings: { values: { 'default-allowlist-mode': value } } };
          }
          if (type === EXTENSION_MESSAGE_TYPES.getAllowlistDomains) {
            return { content: 'one.example\ntwo.example' };
          }
          return {};
        },
      });
      const result = await handlerFor(fake, 'adguard_get_allowlist')({});
      expect(resultJson(result)).toEqual({
        mode: expectedMode,
        domains: ['one.example', 'two.example'],
        content: 'one.example\ntwo.example',
      });
    }
  });

  it('adguard_set_allowlist rejects empty entries and size limits before bridge work', async () => {
    const fake = makeAllowlistFake({});
    const getRecentLogs = vi.fn(() => ['should-not-use']);
    const handler = handlerFor(fake, 'adguard_set_allowlist', getRecentLogs);
    const denseDomain = 'a'.repeat(245) + '.example';
    for (const domains of [
      [''],
      ['   '],
      ['example.com\nads.example'],
      ['example.com\rads.example'],
      ['example.com\r\n'],
      ['x'.repeat(254)],
      Array.from({ length: 5001 }, (_, index) => 'd' + index + '.example'),
      Array.from({ length: 4000 }, () => denseDomain),
    ]) {
      const result = await handler({ domains });
      expect(result.isError).toBe(true);
      expect(
        resultText(result).startsWith('[invalid_input] adguard_set_allowlist input is invalid:'),
      ).toBe(true);
    }
    expect(fake.runOperation).not.toHaveBeenCalled();
    expect(getRecentLogs).not.toHaveBeenCalled();
  });

  it('adguard_set_allowlist sends saveAllowlistDomains, reads active list back, polls persisted JSON list, and returns confirmed normalized result', async () => {
    for (const allowlistMode of [true, false]) {
      const activeKey = allowlistMode ? 'allowlist-domains' : 'block-list-domains';
      const fake = createFakeOperationBridge({
        storage: {
          'adguard-settings': {
            'default-allowlist-mode': allowlistMode,
            [activeKey]: JSON.stringify([]),
          },
        },
        send: (type, data, _options, storage) => {
          if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
            return {
              settings: {
                values: {
                  'default-allowlist-mode': (
                    storage['adguard-settings'] as Record<string, unknown>
                  )['default-allowlist-mode'],
                },
              },
            };
          }
          if (type === EXTENSION_MESSAGE_TYPES.saveAllowlistDomains) {
            const value = (data as { value: string }).value;
            expect(value).toBe('example.com\nads.example');
            return undefined;
          }
          if (type === EXTENSION_MESSAGE_TYPES.getAllowlistDomains) {
            return { content: 'example.com\nads.example' };
          }
          return {};
        },
      });
      let reads = 0;
      fake.readStorage.mockImplementation(async () => {
        reads += 1;
        const settings = fake.storage['adguard-settings'] as Record<string, unknown>;
        if (reads === 1) {
          return {
            'adguard-settings': { ...settings, [activeKey]: JSON.stringify([]) },
          };
        }
        return {
          'adguard-settings': {
            ...settings,
            [activeKey]: JSON.stringify(['example.com', 'ads.example']),
          },
        };
      });
      const result = await handlerFor(
        fake,
        'adguard_set_allowlist',
      )({
        domains: [' example.com ', 'ads.example'],
      });
      expect(result.isError).toBeUndefined();
      expect(resultJson(result)).toEqual({
        mode: allowlistMode ? 'allowlist' : 'blocklist',
        domains: ['example.com', 'ads.example'],
        content: 'example.com\nads.example',
        persisted: true,
        applied: 'confirmed',
      });
      expect(fake.sent.map((entry) => entry.type)).toEqual([
        'getOptionsData',
        'saveAllowlistDomains',
        'getAllowlistDomains',
      ]);
      expect(fake.sent[1]!.data).toEqual({ value: 'example.com\nads.example' });
      expect(reads).toBeGreaterThanOrEqual(2);
    }
  });

  it('adguard_set_allowlist maps extension rejection to extension_rejected and timeout, transport, or durability failure to outcome_unknown naming adguard_get_allowlist', async () => {
    const makeRejecting = (error: Error) =>
      createFakeOperationBridge({
        storage: {
          'adguard-settings': {
            'default-allowlist-mode': true,
            'allowlist-domains': JSON.stringify([]),
          },
        },
        send: (type) => {
          if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
            return { settings: { values: { 'default-allowlist-mode': true } } };
          }
          if (type === EXTENSION_MESSAGE_TYPES.saveAllowlistDomains) {
            throw error;
          }
          return {};
        },
      });

    const rejected = await handlerFor(
      makeRejecting(new ExtensionRejectedError('Invalid allowlist entries: bad.example')),
      'adguard_set_allowlist',
    )({ domains: ['bad.example'] });
    expect(rejected.isError).toBe(true);
    expect(resultText(rejected).startsWith('[extension_rejected]')).toBe(true);
    expect(resultText(rejected)).toContain('Invalid allowlist entries: bad.example');
    expect(resultText(rejected)).not.toContain('[outcome_unknown]');

    for (const error of [
      new ExtensionTimeoutError('timed out'),
      new ExtensionTransportError('transport lost'),
    ]) {
      const result = await handlerFor(
        makeRejecting(error),
        'adguard_set_allowlist',
      )({
        domains: ['example.com'],
      });
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
      expect(resultText(result)).toContain('adguard_get_allowlist');
    }

    vi.useFakeTimers();
    const durabilityFake = createFakeOperationBridge({
      storage: {
        'adguard-settings': {
          'default-allowlist-mode': true,
          'allowlist-domains': JSON.stringify([]),
        },
      },
      readStorage: () => ({
        'adguard-settings': {
          'default-allowlist-mode': true,
          'allowlist-domains': JSON.stringify([]),
        },
      }),
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return { settings: { values: { 'default-allowlist-mode': true } } };
        }
        if (type === EXTENSION_MESSAGE_TYPES.getAllowlistDomains) {
          return { content: 'example.com' };
        }
        return {};
      },
    });
    const pending = handlerFor(
      durabilityFake,
      'adguard_set_allowlist',
    )({
      domains: ['example.com'],
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const durabilityResult = await pending;
    expect(durabilityResult.isError).toBe(true);
    expect(resultText(durabilityResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(durabilityResult)).toContain('adguard_get_allowlist');
  });

  it('adguard_set_allowlist maps post-send read-back extension rejection to outcome_unknown', async () => {
    const fake = createFakeOperationBridge({
      storage: {
        'adguard-settings': {
          'default-allowlist-mode': true,
          'allowlist-domains': JSON.stringify([]),
        },
      },
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return { settings: { values: { 'default-allowlist-mode': true } } };
        }
        if (type === EXTENSION_MESSAGE_TYPES.saveAllowlistDomains) {
          return undefined;
        }
        if (type === EXTENSION_MESSAGE_TYPES.getAllowlistDomains) {
          throw new ExtensionRejectedError('read-back rejected');
        }
        return {};
      },
    });
    const result = await handlerFor(
      fake,
      'adguard_set_allowlist',
    )({
      domains: ['example.com'],
    });
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(result)).toContain('adguard_get_allowlist');
    expect(resultText(result)).toContain('read-back rejected');
  });
});
