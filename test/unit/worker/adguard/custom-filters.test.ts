import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionRejectedError,
  ExtensionTimeoutError,
  ExtensionTransportError,
} from '../../../../src/worker/adguard/bridge.js';
import { EXTENSION_MESSAGE_TYPES } from '../../../../src/worker/adguard/messages.js';
import {
  parseCustomFilters,
  parseFilterStates,
} from '../../../../src/worker/adguard/durability.js';
import {
  createAdguardToolHandlers,
  type AdguardToolHandler,
} from '../../../../src/worker/adguard/tools.js';
import type { ToolResult } from '../../../../src/shared/types.js';
import {
  createFakeOperationBridge,
  makeCustomFilterMetadata,
  type FakeOperationBridge,
} from './fixtures.js';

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

function makeCustomStorage(
  options: {
    customFilters?: unknown[];
    filterStates?: Record<string, unknown>;
  } = {},
): Record<string, unknown> {
  return {
    'adguard-settings': {
      'custom-filters': JSON.stringify(options.customFilters ?? []),
      'filters-state': JSON.stringify(options.filterStates ?? {}),
    },
  };
}

describe('AdGuard custom filter handlers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('adguard_add_custom_filter rejects invalid URL, name, and oversized input before bridge work', async () => {
    const fake = createFakeOperationBridge({ storage: makeCustomStorage() });
    const getRecentLogs = vi.fn(() => ['should-not-use']);
    const handler = handlerFor(fake, 'adguard_add_custom_filter', getRecentLogs);
    for (const input of [
      { url: 'ftp://example.com/filter.txt' },
      { url: 'file:///tmp/filter.txt' },
      { url: '' },
      { url: 'https://example.com/' + 'a'.repeat(2048) },
      { url: 'https://example.com/filter.txt', name: 'n'.repeat(257) },
      { url: 'https://example.com/filter.txt', trusted: 'yes' },
      { url: 'https://example.com/filter.txt', extra: true },
    ]) {
      const result = await handler(input);
      expect(result.isError).toBe(true);
      expect(
        resultText(result).startsWith(
          '[invalid_input] adguard_add_custom_filter input is invalid:',
        ),
      ).toBe(true);
    }
    expect(fake.runOperation).not.toHaveBeenCalled();
    expect(getRecentLogs).not.toHaveBeenCalled();
  });

  it('adguard_add_custom_filter rejects duplicate URL with conflict containing existing filter id and no mutation', async () => {
    const existing = makeCustomFilterMetadata({
      filterId: 1005,
      customUrl: 'https://example.com/filter.txt',
      name: 'Existing',
      trusted: true,
    });
    const fake = createFakeOperationBridge({
      storage: makeCustomStorage({ customFilters: [existing] }),
    });
    const result = await handlerFor(
      fake,
      'adguard_add_custom_filter',
    )({
      url: 'https://example.com/filter.txt',
      name: 'Duplicate',
    });
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[conflict]')).toBe(true);
    expect(text).toContain('1005');
    expect(fake.sent).toEqual([]);
    expect(
      parseCustomFilters(fake.storage).find(
        (entry) => entry.customUrl === 'https://example.com/filter.txt',
      )?.filterId,
    ).toBe(1005);
  });

  it('adguard_add_custom_filter sends subscribeToCustomFilter with 60 s timeout and exact filter payload using empty name and trusted false defaults', async () => {
    const url = 'https://example.com/filter.txt';
    const metadata = makeCustomFilterMetadata({
      filterId: 1000,
      customUrl: url,
      name: 'Fixture Filter',
      trusted: false,
    });
    const fake = createFakeOperationBridge({
      storage: makeCustomStorage(),
      send: (type, _data, _options, storage) => {
        if (type === EXTENSION_MESSAGE_TYPES.subscribeToCustomFilter) {
          const settings = storage['adguard-settings'] as Record<string, unknown>;
          settings['custom-filters'] = JSON.stringify([metadata]);
          settings['filters-state'] = JSON.stringify({
            '1000': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
          });
          return metadata;
        }
        return {};
      },
    });
    const controller = new AbortController();
    const result = await handlerFor(fake, 'adguard_add_custom_filter')(
      { url },
      { signal: controller.signal },
    );
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      filterId: 1000,
      name: 'Fixture Filter',
      url,
      trusted: false,
      enabled: true,
      persisted: true,
      applied: 'confirmed',
    });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]).toMatchObject({
      type: 'subscribeToCustomFilter',
      data: { filter: { customUrl: url, name: '', trusted: false } },
      options: { timeoutMs: 60_000, signal: controller.signal },
    });
  });

  it('adguard_add_custom_filter waits for persisted custom filter metadata and enabled state and returns confirmed result', async () => {
    const url = 'https://example.com/filter.txt';
    const metadata = makeCustomFilterMetadata({
      filterId: 1000,
      customUrl: url,
      name: 'Fixture Filter',
      trusted: false,
    });
    const fake = createFakeOperationBridge({
      storage: makeCustomStorage(),
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.subscribeToCustomFilter) {
          return metadata;
        }
        return {};
      },
    });
    let reads = 0;
    fake.readStorage.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) {
        return makeCustomStorage();
      }
      return makeCustomStorage({
        customFilters: [metadata],
        filterStates: {
          '1000': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
        },
      });
    });
    const result = await handlerFor(fake, 'adguard_add_custom_filter')({ url });
    expect(resultJson(result)).toEqual({
      filterId: 1000,
      name: 'Fixture Filter',
      url,
      trusted: false,
      enabled: true,
      persisted: true,
      applied: 'confirmed',
    });
    expect(reads).toBeGreaterThanOrEqual(2);
  });

  it('adguard_add_custom_filter maps timeout, transport loss, and durability timeout to outcome_unknown naming adguard_get_filters', async () => {
    for (const error of [
      new ExtensionTimeoutError('timed out'),
      new ExtensionTransportError('transport lost'),
    ]) {
      const fake = createFakeOperationBridge({
        storage: makeCustomStorage(),
        send: (type) => {
          if (type === EXTENSION_MESSAGE_TYPES.subscribeToCustomFilter) {
            throw error;
          }
          return {};
        },
      });
      const result = await handlerFor(
        fake,
        'adguard_add_custom_filter',
      )({
        url: 'https://example.com/filter.txt',
      });
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
      expect(resultText(result)).toContain('adguard_get_filters');
    }

    vi.useFakeTimers();
    const metadata = makeCustomFilterMetadata({ filterId: 1000 });
    const durabilityFake = createFakeOperationBridge({
      storage: makeCustomStorage(),
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.subscribeToCustomFilter) {
          return metadata;
        }
        return {};
      },
    });
    const pending = handlerFor(
      durabilityFake,
      'adguard_add_custom_filter',
    )({
      url: metadata.customUrl,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const durabilityResult = await pending;
    expect(durabilityResult.isError).toBe(true);
    expect(resultText(durabilityResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(durabilityResult)).toContain('adguard_get_filters');
  });

  it('adguard_remove_custom_filter rejects built-in id with [invalid_input] and unknown id with [not_found] before mutation', async () => {
    const fake = createFakeOperationBridge({ storage: makeCustomStorage() });
    const getRecentLogs = vi.fn(() => ['should-not-use']);
    const handler = handlerFor(fake, 'adguard_remove_custom_filter', getRecentLogs);
    const builtin = await handler({ filterId: 2 });
    expect(builtin.isError).toBe(true);
    expect(resultText(builtin).startsWith('[invalid_input]')).toBe(true);
    expect(resultText(builtin)).toContain('only custom filters');
    expect(fake.runOperation).not.toHaveBeenCalled();
    expect(getRecentLogs).not.toHaveBeenCalled();

    const unknown = await handler({ filterId: 1000 });
    expect(unknown.isError).toBe(true);
    expect(resultText(unknown).startsWith('[not_found]')).toBe(true);
    expect(resultText(unknown)).toContain('1000');
    expect(fake.runOperation).toHaveBeenCalledTimes(1);
    expect(fake.sent).toEqual([]);
  });

  it('adguard_remove_custom_filter sends removeAntiBannerFilter, verifies metadata and filter state removal, and returns confirmed', async () => {
    const metadata = makeCustomFilterMetadata({ filterId: 1000 });
    const fake = createFakeOperationBridge({
      storage: makeCustomStorage({
        customFilters: [metadata],
        filterStates: {
          '1000': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
        },
      }),
      send: (type, data, _options, storage) => {
        if (type === EXTENSION_MESSAGE_TYPES.removeAntiBannerFilter) {
          expect(data).toEqual({ filterId: 1000 });
          const settings = storage['adguard-settings'] as Record<string, unknown>;
          settings['custom-filters'] = JSON.stringify([]);
          settings['filters-state'] = JSON.stringify({});
          return undefined;
        }
        return {};
      },
    });
    const result = await handlerFor(fake, 'adguard_remove_custom_filter')({ filterId: 1000 });
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      filterId: 1000,
      removed: true,
      persisted: true,
      applied: 'confirmed',
    });
    expect(fake.sent.map((entry) => entry.type)).toEqual(['removeAntiBannerFilter']);
    expect(parseCustomFilters(fake.storage)).toEqual([]);
    expect(parseFilterStates(fake.storage)).toEqual({});
  });

  it('adguard_remove_custom_filter maps timeout, transport loss, and durability timeout to outcome_unknown naming adguard_get_filters', async () => {
    const metadata = makeCustomFilterMetadata({ filterId: 1000 });
    for (const error of [
      new ExtensionTimeoutError('timed out'),
      new ExtensionTransportError('transport lost'),
    ]) {
      const fake = createFakeOperationBridge({
        storage: makeCustomStorage({
          customFilters: [metadata],
          filterStates: {
            '1000': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
          },
        }),
        send: (type) => {
          if (type === EXTENSION_MESSAGE_TYPES.removeAntiBannerFilter) {
            throw error;
          }
          return {};
        },
      });
      const result = await handlerFor(fake, 'adguard_remove_custom_filter')({ filterId: 1000 });
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
      expect(resultText(result)).toContain('adguard_get_filters');
    }

    vi.useFakeTimers();
    const durabilityFake = createFakeOperationBridge({
      storage: makeCustomStorage({
        customFilters: [metadata],
        filterStates: {
          '1000': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
        },
      }),
    });
    const pending = handlerFor(durabilityFake, 'adguard_remove_custom_filter')({ filterId: 1000 });
    await vi.advanceTimersByTimeAsync(5_000);
    const durabilityResult = await pending;
    expect(durabilityResult.isError).toBe(true);
    expect(resultText(durabilityResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(durabilityResult)).toContain('adguard_get_filters');
  });

  it('adguard_add_custom_filter classifies pre-send rejection and post-send verification rejection', async () => {
    const preFake = createFakeOperationBridge({
      storage: makeCustomStorage(),
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.subscribeToCustomFilter) {
          throw new ExtensionRejectedError('rejected subscribe');
        }
        return {};
      },
    });
    const preResult = await handlerFor(
      preFake,
      'adguard_add_custom_filter',
    )({
      url: 'https://example.com/filter.txt',
    });
    expect(preResult.isError).toBe(true);
    expect(resultText(preResult).startsWith('[extension_rejected]')).toBe(true);
    expect(resultText(preResult)).toContain('rejected subscribe');
    expect(resultText(preResult)).not.toContain('[outcome_unknown]');

    const metadata = makeCustomFilterMetadata({ filterId: 1000 });
    const postFake = createFakeOperationBridge({
      storage: makeCustomStorage(),
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.subscribeToCustomFilter) {
          return metadata;
        }
        return {};
      },
    });
    postFake.readStorage
      .mockResolvedValueOnce(makeCustomStorage())
      .mockRejectedValue(new ExtensionRejectedError('verification read rejected'));
    const postResult = await handlerFor(
      postFake,
      'adguard_add_custom_filter',
    )({
      url: metadata.customUrl,
    });
    expect(postResult.isError).toBe(true);
    expect(resultText(postResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(postResult)).toContain('adguard_get_filters');
    expect(resultText(postResult)).toContain('verification read rejected');
  });

  it('adguard_remove_custom_filter classifies pre-send rejection and post-send verification rejection', async () => {
    const metadata = makeCustomFilterMetadata({ filterId: 1000 });
    const initialState = {
      customFilters: [metadata],
      filterStates: {
        '1000': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
      },
    };
    const preFake = createFakeOperationBridge({
      storage: makeCustomStorage(initialState),
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.removeAntiBannerFilter) {
          throw new ExtensionRejectedError('rejected remove');
        }
        return {};
      },
    });
    const preResult = await handlerFor(
      preFake,
      'adguard_remove_custom_filter',
    )({
      filterId: 1000,
    });
    expect(preResult.isError).toBe(true);
    expect(resultText(preResult).startsWith('[extension_rejected]')).toBe(true);
    expect(resultText(preResult)).toContain('rejected remove');
    expect(resultText(preResult)).not.toContain('[outcome_unknown]');

    const postStorage = makeCustomStorage(initialState);
    const postFake = createFakeOperationBridge({
      storage: postStorage,
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.removeAntiBannerFilter) {
          return undefined;
        }
        return {};
      },
    });
    postFake.readStorage
      .mockResolvedValueOnce(postStorage)
      .mockRejectedValue(new ExtensionRejectedError('verification read rejected'));
    const postResult = await handlerFor(
      postFake,
      'adguard_remove_custom_filter',
    )({
      filterId: 1000,
    });
    expect(postResult.isError).toBe(true);
    expect(resultText(postResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(postResult)).toContain('adguard_get_filters');
    expect(resultText(postResult)).toContain('verification read rejected');
  });
});
