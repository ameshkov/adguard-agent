import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionAbortedError,
  ExtensionRejectedError,
  ExtensionTimeoutError,
} from '../../../../src/worker/adguard/bridge.js';
import {
  EXTENSION_MESSAGE_TYPES,
  type ExtensionMessageType,
} from '../../../../src/worker/adguard/messages.js';
import { SETTING_DEFAULTS, SETTING_KEYS } from '../../../../src/worker/adguard/settings.js';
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
  const handlers = createAdguardToolHandlers(fake.bridge, getRecentLogs);
  const handler = handlers[name];
  if (!handler) {
    throw new Error('Missing handler ' + name);
  }
  return handler;
}

describe('AdGuard settings and protection handlers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('adguard_get_settings returns live whitelisted settings and filters by requested keys', async () => {
    const fake = createFakeOperationBridge({
      send: (type: ExtensionMessageType) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return {
            settings: {
              values: {
                'hide-rate-block': true,
                'appearance-theme': 'dark',
                'filters-state': 'internal',
                'adguard-disabled': true,
              },
            },
          };
        }
        return {};
      },
    });
    const handler = handlerFor(fake, 'adguard_get_settings');
    const all = await handler({});
    expect(all.isError).toBeUndefined();
    const allSettings = resultJson<{ settings: Record<string, unknown> }>(all).settings;
    expect(Object.keys(allSettings).sort()).toEqual([...SETTING_KEYS].sort());
    expect(allSettings['hide-rate-block']).toBe(true);
    expect(allSettings['appearance-theme']).toBe('dark');
    expect(allSettings['filters-state']).toBeUndefined();
    expect(allSettings['adguard-disabled']).toBeUndefined();
    expect(allSettings['stealth-block-webrtc']).toBe(SETTING_DEFAULTS['stealth-block-webrtc']);

    const filtered = await handler({ keys: ['hide-rate-block', 'appearance-theme'] });
    expect(resultJson(filtered)).toEqual({
      settings: { 'hide-rate-block': true, 'appearance-theme': 'dark' },
    });
    expect(fake.sent.map((entry) => entry.type)).toEqual(['getOptionsData', 'getOptionsData']);
  });

  it('adguard_get_settings rejects unknown and refused keys with [invalid_input] before bridge work', async () => {
    const fake = createFakeOperationBridge({});
    const getRecentLogs = vi.fn(() => ['should-not-use']);
    const handler = handlerFor(fake, 'adguard_get_settings', getRecentLogs);
    for (const input of [
      { keys: ['unknown-key'] },
      { keys: ['filters-state'] },
      { keys: ['adguard-disabled'] },
      { keys: ['allowlist-domains'] },
      { keys: ['preserve-log-enabled'] },
      { keys: ['hide-rate-block'], unexpected: true },
    ]) {
      const result = await handler(input);
      expect(result.isError).toBe(true);
      expect(
        resultText(result).startsWith('[invalid_input] adguard_get_settings input is invalid:'),
      ).toBe(true);
    }
    expect(fake.runOperation).not.toHaveBeenCalled();
    expect(getRecentLogs).not.toHaveBeenCalled();
  });

  it('adguard_set_setting validates key and value before bridge work', async () => {
    const fake = createFakeOperationBridge({});
    const getRecentLogs = vi.fn(() => ['should-not-use']);
    const handler = handlerFor(fake, 'adguard_set_setting', getRecentLogs);
    for (const input of [
      { key: 'unknown-key', value: true },
      { key: 'filters-state', value: true },
      { key: 'adguard-disabled', value: true },
      { key: 'allowlist-domains', value: 'x' },
      { key: 'preserve-log-enabled', value: true },
      { key: 'hide-rate-block', value: 'true' },
      { key: 'appearance-theme', value: 'blue' },
      { key: 'filters-update-period', value: 123 },
      { key: 'stealth-block-webrtc', value: 1 },
      { key: 'stealth-block-third-party-cookies-time', value: -1 },
      { key: 'stealth-block-third-party-cookies-time', value: Number.POSITIVE_INFINITY },
      { key: 'hide-rate-block', value: true, extra: 1 },
    ]) {
      const result = await handler(input);
      expect(result.isError).toBe(true);
      expect(
        resultText(result).startsWith('[invalid_input] adguard_set_setting input is invalid:'),
      ).toBe(true);
    }
    expect(fake.runOperation).not.toHaveBeenCalled();
    expect(getRecentLogs).not.toHaveBeenCalled();
  });

  it('adguard_set_setting sends changeUserSetting, polls persisted adguard-settings, and returns applied unverified', async () => {
    const fake = createFakeOperationBridge({
      storage: { 'adguard-settings': { 'hide-rate-block': false } },
      send: (type, data, _options, storage) => {
        if (type === EXTENSION_MESSAGE_TYPES.changeUserSetting) {
          const payload = data as { key: string; value: unknown };
          storage['adguard-settings'] = {
            ...(storage['adguard-settings'] as Record<string, unknown>),
            [payload.key]: payload.value,
          };
          return undefined;
        }
        return {};
      },
    });
    let reads = 0;
    fake.readStorage.mockImplementation(async (_keys?: string[] | null) => {
      reads += 1;
      const settings = fake.storage['adguard-settings'] as Record<string, unknown>;
      if (reads === 1) {
        return { 'adguard-settings': { ...settings, 'hide-rate-block': false } };
      }
      return fake.storage;
    });
    const controller = new AbortController();
    const handler = handlerFor(fake, 'adguard_set_setting');
    const result = await handler(
      { key: 'hide-rate-block', value: true },
      { signal: controller.signal },
    );
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      key: 'hide-rate-block',
      value: true,
      persisted: true,
      applied: 'unverified',
    });
    expect(fake.sent).toEqual([
      {
        type: 'changeUserSetting',
        data: { key: 'hide-rate-block', value: true },
        options: expect.objectContaining({ signal: controller.signal }),
      },
    ]);
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(fake.runOperation).toHaveBeenCalledWith(expect.any(Function), {
      signal: controller.signal,
    });
  });

  it('adguard_set_setting maps durability timeout to outcome_unknown naming adguard_get_settings', async () => {
    vi.useFakeTimers();
    const fake = createFakeOperationBridge({
      storage: { 'adguard-settings': { 'hide-rate-block': false } },
      readStorage: () => ({ 'adguard-settings': { 'hide-rate-block': false } }),
    });
    const handler = handlerFor(fake, 'adguard_set_setting');
    const pending = handler({ key: 'hide-rate-block', value: true });
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[outcome_unknown]')).toBe(true);
    expect(text).toContain('adguard_get_settings');
  });

  it('adguard_set_protection sends changeApplicationFilteringPaused with state !enabled, returns exact note and applied unverified', async () => {
    for (const enabled of [true, false]) {
      const fake = createFakeOperationBridge({
        storage: { 'adguard-settings': { 'adguard-disabled': !enabled } },
        send: (type, data, _options, storage) => {
          if (type === EXTENSION_MESSAGE_TYPES.changeApplicationFilteringPaused) {
            const payload = data as { state: boolean };
            storage['adguard-settings'] = {
              ...(storage['adguard-settings'] as Record<string, unknown>),
              'adguard-disabled': payload.state,
            };
          }
          return undefined;
        },
      });
      const handler = handlerFor(fake, 'adguard_set_protection');
      const result = await handler({ enabled });
      expect(result.isError).toBeUndefined();
      expect(resultJson(result)).toEqual({
        protectionEnabled: enabled,
        persisted: true,
        applied: 'unverified',
        note: 'AdGuard reloads the active tab.',
      });
      expect(fake.sent).toEqual([
        {
          type: 'changeApplicationFilteringPaused',
          data: { state: !enabled },
          options: expect.any(Object),
        },
      ]);
    }
  });

  it('adguard_set_protection maps message timeout and durability timeout to outcome_unknown naming adguard_get_settings', async () => {
    const timeoutFake = createFakeOperationBridge({
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.changeApplicationFilteringPaused) {
          throw new ExtensionTimeoutError('message timed out');
        }
        return {};
      },
    });
    const timeoutHandler = handlerFor(timeoutFake, 'adguard_set_protection');
    const timeoutResult = await timeoutHandler({ enabled: false });
    expect(timeoutResult.isError).toBe(true);
    expect(resultText(timeoutResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(timeoutResult)).toContain('adguard_get_settings');

    vi.useFakeTimers();
    const durabilityFake = createFakeOperationBridge({
      storage: { 'adguard-settings': { 'adguard-disabled': true } },
      readStorage: () => ({ 'adguard-settings': { 'adguard-disabled': true } }),
    });
    const durabilityHandler = handlerFor(durabilityFake, 'adguard_set_protection');
    const pending = durabilityHandler({ enabled: true });
    await vi.advanceTimersByTimeAsync(5_000);
    const durabilityResult = await pending;
    expect(durabilityResult.isError).toBe(true);
    expect(resultText(durabilityResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(durabilityResult)).toContain('adguard_get_settings');
  });

  it('setting and protection mutations distinguish pre-send extension rejection from post-send verification rejection', async () => {
    const patterns = [
      {
        handlerName: 'adguard_set_setting',
        input: { key: 'hide-rate-block', value: true },
        mutationType: EXTENSION_MESSAGE_TYPES.changeUserSetting,
      },
      {
        handlerName: 'adguard_set_protection',
        input: { enabled: false },
        mutationType: EXTENSION_MESSAGE_TYPES.changeApplicationFilteringPaused,
      },
    ] as const;
    for (const pattern of patterns) {
      const preSendFake = createFakeOperationBridge({
        send: (type) => {
          if (type === pattern.mutationType) {
            throw new ExtensionRejectedError('extension rejected mutation');
          }
          return {};
        },
      });
      const preSendResult = await handlerFor(preSendFake, pattern.handlerName)(pattern.input);
      expect(preSendResult.isError).toBe(true);
      expect(resultText(preSendResult).startsWith('[extension_rejected]')).toBe(true);
      expect(resultText(preSendResult)).toContain('extension rejected mutation');
      expect(resultText(preSendResult)).not.toContain('[outcome_unknown]');

      const postSendFake = createFakeOperationBridge({
        storage: { 'adguard-settings': { 'hide-rate-block': false, 'adguard-disabled': false } },
        send: (type) => {
          if (type === pattern.mutationType) {
            return undefined;
          }
          return {};
        },
      });
      postSendFake.readStorage.mockRejectedValue(
        new ExtensionRejectedError('persisted read rejected'),
      );
      const postSendResult = await handlerFor(postSendFake, pattern.handlerName)(pattern.input);
      expect(postSendResult.isError).toBe(true);
      expect(resultText(postSendResult).startsWith('[outcome_unknown]')).toBe(true);
      expect(resultText(postSendResult)).toContain('adguard_get_settings');
      expect(resultText(postSendResult)).toContain('persisted read rejected');
    }
  });

  it('adguard_set_setting abort during readiness or pre-send read rethrows ExtensionAbortedError instead of mapping to extension_rejected', async () => {
    const fake = createFakeOperationBridge({});
    fake.runOperation.mockImplementationOnce(async () => {
      throw new ExtensionAbortedError('aborted during readiness');
    });
    const handler = handlerFor(fake, 'adguard_set_setting');
    await expect(handler({ key: 'hide-rate-block', value: true })).rejects.toBeInstanceOf(
      ExtensionAbortedError,
    );
  });

  it('adguard_get_settings abort during an active read rethrows ExtensionAbortedError instead of mapping to extension_rejected', async () => {
    const fake = createFakeOperationBridge({
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          throw new ExtensionAbortedError('read aborted');
        }
        return {};
      },
    });
    const handler = handlerFor(fake, 'adguard_get_settings');
    await expect(handler({})).rejects.toBeInstanceOf(ExtensionAbortedError);
  });
});
