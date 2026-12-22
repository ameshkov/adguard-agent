import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionRejectedError,
  ExtensionTimeoutError,
  ExtensionTransportError,
} from '../../../../src/worker/adguard/bridge.js';
import {
  EXTENSION_MESSAGE_TYPES,
  type ExtensionFilterEntry,
  type ExtensionGroupEntry,
} from '../../../../src/worker/adguard/messages.js';
import { parseFilterStates, parseGroupStates } from '../../../../src/worker/adguard/durability.js';
import {
  createAdguardToolHandlers,
  type AdguardToolHandler,
} from '../../../../src/worker/adguard/tools.js';
import type { ToolResult } from '../../../../src/shared/types.js';
import {
  createFakeOperationBridge,
  makeFilterEntry,
  makeGroupEntry,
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

function makeOptionsData(filters: ExtensionFilterEntry[], categories: ExtensionGroupEntry[]) {
  return {
    appVersion: '5.6.3',
    settings: { values: { 'adguard-disabled': false } },
    filtersInfo: { rulesCount: 100 },
    filtersMetadata: { filters, categories },
  };
}

function jsonSettings(settings: Record<string, unknown>): Record<string, unknown> {
  return { 'adguard-settings': settings };
}

describe('AdGuard filter handlers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('adguard_get_filters defaults includeDisabled to true and maps filters and groups with exact result fields', async () => {
    const builtin = makeFilterEntry({
      filterId: 1,
      name: 'English',
      groupId: 1,
      enabled: true,
      installed: true,
      languages: ['en'],
    });
    const disabled = makeFilterEntry({
      filterId: 2,
      name: 'Russian',
      groupId: 1,
      enabled: false,
      installed: false,
      languages: ['ru'],
    });
    const custom = makeFilterEntry({
      filterId: 1000,
      name: 'Custom',
      groupId: 7,
      enabled: false,
      installed: true,
      customUrl: 'https://example.com/filter.txt',
      trusted: true,
    });
    const orphan = makeFilterEntry({ filterId: 3, name: 'Orphan', groupId: 99, enabled: true });
    const categories = [
      makeGroupEntry({ groupId: 1, groupName: 'General', enabled: true, touched: false }),
      makeGroupEntry({ groupId: 7, groupName: 'Custom group', enabled: false, touched: true }),
    ];
    const fake = createFakeOperationBridge({
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return makeOptionsData([builtin, disabled, custom, orphan], categories);
        }
        return {};
      },
    });
    const result = await handlerFor(fake, 'adguard_get_filters')({});
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      filters: [
        {
          id: 1,
          name: 'English',
          group: { id: 1, name: 'General', enabled: true, touched: false },
          enabled: true,
          installed: true,
          custom: false,
          trusted: false,
        },
        {
          id: 2,
          name: 'Russian',
          group: { id: 1, name: 'General', enabled: true, touched: false },
          enabled: false,
          installed: false,
          custom: false,
          trusted: false,
        },
        {
          id: 1000,
          name: 'Custom',
          group: { id: 7, name: 'Custom group', enabled: false, touched: true },
          enabled: false,
          installed: true,
          custom: true,
          url: 'https://example.com/filter.txt',
          trusted: true,
        },
        {
          id: 3,
          name: 'Orphan',
          group: { id: 99, name: '', enabled: false, touched: false },
          enabled: true,
          installed: true,
          custom: false,
          trusted: false,
        },
      ],
    });
  });

  it('adguard_get_filters with includeDisabled false omits disabled filters and rejects invalid input before bridge work', async () => {
    const enabled = makeFilterEntry({ filterId: 1, name: 'Enabled', enabled: true });
    const disabled = makeFilterEntry({ filterId: 2, name: 'Disabled', enabled: false });
    const fake = createFakeOperationBridge({
      send: (type) =>
        type === EXTENSION_MESSAGE_TYPES.getOptionsData
          ? makeOptionsData([enabled, disabled], [makeGroupEntry()])
          : {},
    });
    const result = await handlerFor(fake, 'adguard_get_filters')({ includeDisabled: false });
    expect(resultJson(result)).toEqual({
      filters: [
        {
          id: 1,
          name: 'Enabled',
          group: { id: 1, name: 'Group 1', enabled: true, touched: false },
          enabled: true,
          installed: true,
          custom: false,
          trusted: false,
        },
      ],
    });

    const invalidFake = createFakeOperationBridge({});
    const getRecentLogs = vi.fn(() => ['should-not-use']);
    const handler = handlerFor(invalidFake, 'adguard_get_filters', getRecentLogs);
    for (const input of [{ includeDisabled: 'false' }, { includeDisabled: true, extra: 1 }]) {
      const rejected = await handler(input);
      expect(rejected.isError).toBe(true);
      expect(
        resultText(rejected).startsWith('[invalid_input] adguard_get_filters input is invalid:'),
      ).toBe(true);
    }
    expect(invalidFake.runOperation).not.toHaveBeenCalled();
    expect(getRecentLogs).not.toHaveBeenCalled();
  });

  it('adguard_set_filter_enabled returns [not_found] for unknown filter id before mutation', async () => {
    const fake = createFakeOperationBridge({
      send: (type) =>
        type === EXTENSION_MESSAGE_TYPES.getOptionsData
          ? makeOptionsData([makeFilterEntry({ filterId: 1 })], [makeGroupEntry()])
          : {},
    });
    const result = await handlerFor(
      fake,
      'adguard_set_filter_enabled',
    )({
      filterId: 999,
      enabled: true,
    });
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[not_found]')).toBe(true);
    expect(resultText(result)).toContain('999');
    expect(fake.sent.map((entry) => entry.type)).toEqual(['getOptionsData']);
  });

  it('adguard_set_filter_enabled disables a filter and returns confirmed when the group engine update is awaited, unverified when the group is disabled', async () => {
    for (const groupEnabled of [true, false]) {
      const filter = makeFilterEntry({ filterId: 1, name: 'English', groupId: 1, enabled: true });
      const group = makeGroupEntry({
        groupId: 1,
        groupName: 'General',
        enabled: groupEnabled,
        touched: true,
      });
      const fake = createFakeOperationBridge({
        storage: jsonSettings({
          'filters-state': JSON.stringify({
            '1': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
          }),
          'groups-state': JSON.stringify({
            '1': { enabled: groupEnabled, touched: true },
          }),
        }),
        send: (type, _data, _options, storage) => {
          if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
            return makeOptionsData([filter], [group]);
          }
          if (type === EXTENSION_MESSAGE_TYPES.disableFilter) {
            const settings = storage['adguard-settings'] as Record<string, unknown>;
            settings['filters-state'] = JSON.stringify({
              '1': { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
            });
            return undefined;
          }
          return {};
        },
      });
      const result = await handlerFor(
        fake,
        'adguard_set_filter_enabled',
      )({
        filterId: 1,
        enabled: false,
      });
      expect(result.isError).toBeUndefined();
      expect(resultJson(result)).toEqual({
        filterId: 1,
        enabled: false,
        persisted: true,
        applied: groupEnabled ? 'confirmed' : 'unverified',
        group: {
          id: 1,
          name: 'General',
          enabled: groupEnabled,
          touched: true,
        },
      });
      expect(fake.sent.map((entry) => entry.type)).toEqual(['getOptionsData', 'disableFilter']);
      expect(fake.sent[1]!.data).toEqual({ filterId: 1 });
    }
  });

  it('adguard_set_filter_enabled enables a filter in an untouched group using normal first-enable behavior', async () => {
    const filter = makeFilterEntry({ filterId: 1, name: 'English', groupId: 1, enabled: false });
    const group = makeGroupEntry({
      groupId: 1,
      groupName: 'General',
      enabled: true,
      touched: false,
    });
    const fake = createFakeOperationBridge({
      storage: jsonSettings({
        'filters-state': JSON.stringify({
          '1': { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
        }),
        'groups-state': JSON.stringify({ '1': { enabled: true, touched: false } }),
      }),
      send: (type, _data, _options, storage) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return makeOptionsData([filter], [group]);
        }
        if (type === EXTENSION_MESSAGE_TYPES.addAndEnableFilter) {
          const settings = storage['adguard-settings'] as Record<string, unknown>;
          settings['filters-state'] = JSON.stringify({
            '1': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
          });
          settings['groups-state'] = JSON.stringify({ '1': { enabled: true, touched: true } });
          return undefined;
        }
        return {};
      },
    });
    const result = await handlerFor(
      fake,
      'adguard_set_filter_enabled',
    )({
      filterId: 1,
      enabled: true,
    });
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      filterId: 1,
      enabled: true,
      persisted: true,
      applied: 'confirmed',
      group: { id: 1, name: 'General', enabled: true, touched: true },
    });
    expect(fake.sent.map((entry) => entry.type)).toEqual(['getOptionsData', 'addAndEnableFilter']);
    expect(fake.sent[1]!.data).toEqual({ filterId: 1 });
    expect(parseGroupStates(fake.storage)['1']).toEqual({ enabled: true, touched: true });
    expect(parseFilterStates(fake.storage)['1']?.enabled).toBe(true);
  });

  it('adguard_set_filter_enabled enables a filter in a touched disabled group with enableFiltersGroup then addAndEnableFilter and verifies both persisted states', async () => {
    const filter = makeFilterEntry({
      filterId: 1,
      name: 'Test Filter',
      groupId: 1,
      enabled: false,
    });
    const group = makeGroupEntry({
      groupId: 1,
      groupName: 'Test Group',
      enabled: false,
      touched: true,
    });
    const fake = createFakeOperationBridge({
      storage: jsonSettings({
        'filters-state': JSON.stringify({
          '1': { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
        }),
        'groups-state': JSON.stringify({ '1': { enabled: false, touched: true } }),
      }),
      send: (type, data, _options, storage) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return makeOptionsData([filter], [group]);
        }
        const settings = storage['adguard-settings'] as Record<string, unknown>;
        if (type === EXTENSION_MESSAGE_TYPES.enableFiltersGroup) {
          expect(data).toEqual({ groupId: 1 });
          settings['groups-state'] = JSON.stringify({ '1': { enabled: true, touched: true } });
          return undefined;
        }
        if (type === EXTENSION_MESSAGE_TYPES.addAndEnableFilter) {
          expect(data).toEqual({ filterId: 1 });
          settings['filters-state'] = JSON.stringify({
            '1': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
          });
          return undefined;
        }
        return {};
      },
    });
    const result = await handlerFor(
      fake,
      'adguard_set_filter_enabled',
    )({
      filterId: 1,
      enabled: true,
    });
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      filterId: 1,
      enabled: true,
      persisted: true,
      applied: 'confirmed',
      group: { id: 1, name: 'Test Group', enabled: true, touched: true },
    });
    expect(fake.sent.map((entry) => entry.type)).toEqual([
      'getOptionsData',
      'enableFiltersGroup',
      'addAndEnableFilter',
    ]);
  });

  it('adguard_set_filter_enabled rolls back group and originally disabled filter after definitive addAndEnableFilter rejection and returns extension_rejected with rollback note', async () => {
    const filter = makeFilterEntry({
      filterId: 1,
      name: 'Test Filter',
      groupId: 1,
      enabled: false,
    });
    const group = makeGroupEntry({
      groupId: 1,
      groupName: 'Test Group',
      enabled: false,
      touched: true,
    });
    const fake = createFakeOperationBridge({
      storage: jsonSettings({
        'filters-state': JSON.stringify({
          '1': { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
        }),
        'groups-state': JSON.stringify({ '1': { enabled: false, touched: true } }),
      }),
      send: (type, _data, _options, storage) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return makeOptionsData([filter], [group]);
        }
        const settings = storage['adguard-settings'] as Record<string, unknown>;
        if (type === EXTENSION_MESSAGE_TYPES.enableFiltersGroup) {
          settings['groups-state'] = JSON.stringify({ '1': { enabled: true, touched: true } });
          return undefined;
        }
        if (type === EXTENSION_MESSAGE_TYPES.addAndEnableFilter) {
          throw new ExtensionRejectedError('engine update failed');
        }
        if (type === EXTENSION_MESSAGE_TYPES.disableFiltersGroup) {
          settings['groups-state'] = JSON.stringify({ '1': { enabled: false, touched: true } });
          return undefined;
        }
        if (type === EXTENSION_MESSAGE_TYPES.disableFilter) {
          settings['filters-state'] = JSON.stringify({
            '1': { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
          });
          return undefined;
        }
        return {};
      },
    });
    const result = await handlerFor(
      fake,
      'adguard_set_filter_enabled',
    )({
      filterId: 1,
      enabled: true,
    });
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[extension_rejected]')).toBe(true);
    expect(text).toContain('engine update failed');
    expect(text.toLowerCase()).toContain('rollback');
    expect(fake.sent.map((entry) => entry.type)).toEqual([
      'getOptionsData',
      'enableFiltersGroup',
      'addAndEnableFilter',
      'disableFiltersGroup',
      'disableFilter',
    ]);
    expect(parseGroupStates(fake.storage)['1']).toEqual({ enabled: false, touched: true });
    expect(parseFilterStates(fake.storage)['1']?.enabled).toBe(false);
  });

  it('adguard_set_filter_enabled returns outcome_unknown with persisted group and filter states when rollback verification fails', async () => {
    vi.useFakeTimers();
    const filter = makeFilterEntry({
      filterId: 1,
      name: 'Test Filter',
      groupId: 1,
      enabled: false,
    });
    const group = makeGroupEntry({
      groupId: 1,
      groupName: 'Test Group',
      enabled: false,
      touched: true,
    });
    const fake = createFakeOperationBridge({
      storage: jsonSettings({
        'filters-state': JSON.stringify({
          '1': { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
        }),
        'groups-state': JSON.stringify({ '1': { enabled: false, touched: true } }),
      }),
      send: (type, _data, _options, storage) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return makeOptionsData([filter], [group]);
        }
        const settings = storage['adguard-settings'] as Record<string, unknown>;
        if (type === EXTENSION_MESSAGE_TYPES.enableFiltersGroup) {
          settings['groups-state'] = JSON.stringify({ '1': { enabled: true, touched: true } });
          return undefined;
        }
        if (type === EXTENSION_MESSAGE_TYPES.addAndEnableFilter) {
          throw new ExtensionRejectedError('engine update failed');
        }
        if (type === EXTENSION_MESSAGE_TYPES.disableFiltersGroup) {
          settings['groups-state'] = JSON.stringify({ '1': { enabled: false, touched: true } });
          return undefined;
        }
        if (type === EXTENSION_MESSAGE_TYPES.disableFilter) {
          settings['filters-state'] = JSON.stringify({
            '1': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
          });
          return undefined;
        }
        return {};
      },
    });
    const pending = handlerFor(
      fake,
      'adguard_set_filter_enabled',
    )({
      filterId: 1,
      enabled: true,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[outcome_unknown]')).toBe(true);
    expect(text).toContain('adguard_get_filters');
    expect(text).toContain(JSON.stringify(parseGroupStates(fake.storage)['1']));
    expect(text).toContain(JSON.stringify(parseFilterStates(fake.storage)['1']));
  });

  it('adguard_set_filter_enabled performs best-effort rollback and returns outcome_unknown when addAndEnableFilter times out or transport drops', async () => {
    for (const error of [
      new ExtensionTimeoutError('timed out'),
      new ExtensionTransportError('transport lost'),
    ]) {
      const filter = makeFilterEntry({
        filterId: 1,
        name: 'Test Filter',
        groupId: 1,
        enabled: false,
      });
      const group = makeGroupEntry({
        groupId: 1,
        groupName: 'Test Group',
        enabled: false,
        touched: true,
      });
      const fake = createFakeOperationBridge({
        storage: jsonSettings({
          'filters-state': JSON.stringify({
            '1': { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
          }),
          'groups-state': JSON.stringify({ '1': { enabled: false, touched: true } }),
        }),
        send: (type, _data, _options, storage) => {
          if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
            return makeOptionsData([filter], [group]);
          }
          const settings = storage['adguard-settings'] as Record<string, unknown>;
          if (type === EXTENSION_MESSAGE_TYPES.enableFiltersGroup) {
            settings['groups-state'] = JSON.stringify({ '1': { enabled: true, touched: true } });
            return undefined;
          }
          if (type === EXTENSION_MESSAGE_TYPES.addAndEnableFilter) {
            throw error;
          }
          if (type === EXTENSION_MESSAGE_TYPES.disableFiltersGroup) {
            settings['groups-state'] = JSON.stringify({ '1': { enabled: false, touched: true } });
            return undefined;
          }
          if (type === EXTENSION_MESSAGE_TYPES.disableFilter) {
            settings['filters-state'] = JSON.stringify({
              '1': { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
            });
            return undefined;
          }
          return {};
        },
      });
      const result = await handlerFor(
        fake,
        'adguard_set_filter_enabled',
      )({
        filterId: 1,
        enabled: true,
      });
      expect(result.isError).toBe(true);
      const text = resultText(result);
      expect(text.startsWith('[outcome_unknown]')).toBe(true);
      expect(text).toContain('adguard_get_filters');
      expect(fake.sent.map((entry) => entry.type)).toEqual([
        'getOptionsData',
        'enableFiltersGroup',
        'addAndEnableFilter',
        'disableFiltersGroup',
        'disableFilter',
      ]);
      expect(parseGroupStates(fake.storage)['1']).toEqual({ enabled: false, touched: true });
      expect(parseFilterStates(fake.storage)['1']?.enabled).toBe(false);
    }
  });

  it('adguard_set_filter_enabled classifies pre-send rejection and post-send verification rejection for disable and normal enable paths', async () => {
    const scenarios = [
      {
        enabled: false,
        filter: makeFilterEntry({ filterId: 1, name: 'English', groupId: 1, enabled: true }),
        group: makeGroupEntry({
          groupId: 1,
          groupName: 'General',
          enabled: true,
          touched: false,
        }),
        initialFilterState: {
          enabled: true,
          installed: true,
          loaded: true,
          disabledAsUnused: false,
        },
        mutationType: EXTENSION_MESSAGE_TYPES.disableFilter,
      },
      {
        enabled: true,
        filter: makeFilterEntry({ filterId: 1, name: 'English', groupId: 1, enabled: false }),
        group: makeGroupEntry({
          groupId: 1,
          groupName: 'General',
          enabled: true,
          touched: false,
        }),
        initialFilterState: {
          enabled: false,
          installed: true,
          loaded: true,
          disabledAsUnused: false,
        },
        mutationType: EXTENSION_MESSAGE_TYPES.addAndEnableFilter,
      },
    ] as const;
    for (const scenario of scenarios) {
      const optionsData = makeOptionsData([scenario.filter], [scenario.group]);
      const makeFake = (rejectAt: 'send' | 'read-back') =>
        createFakeOperationBridge({
          storage: jsonSettings({
            'filters-state': JSON.stringify({ '1': scenario.initialFilterState }),
            'groups-state': JSON.stringify({ '1': { enabled: true, touched: false } }),
          }),
          send: (type) => {
            if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
              return optionsData;
            }
            if (type === scenario.mutationType) {
              if (rejectAt === 'send') {
                throw new ExtensionRejectedError('extension rejected filter mutation');
              }
              return undefined;
            }
            return {};
          },
        });
      const preSendFake = makeFake('send');
      const preSendResult = await handlerFor(
        preSendFake,
        'adguard_set_filter_enabled',
      )({
        filterId: 1,
        enabled: scenario.enabled,
      });
      expect(preSendResult.isError).toBe(true);
      expect(resultText(preSendResult).startsWith('[extension_rejected]')).toBe(true);
      expect(resultText(preSendResult)).toContain('extension rejected filter mutation');
      expect(resultText(preSendResult)).not.toContain('[outcome_unknown]');

      const postSendFake = makeFake('read-back');
      postSendFake.readStorage.mockRejectedValue(
        new ExtensionRejectedError('verification read rejected'),
      );
      const postSendResult = await handlerFor(
        postSendFake,
        'adguard_set_filter_enabled',
      )({
        filterId: 1,
        enabled: scenario.enabled,
      });
      expect(postSendResult.isError).toBe(true);
      expect(resultText(postSendResult).startsWith('[outcome_unknown]')).toBe(true);
      expect(resultText(postSendResult)).toContain('adguard_get_filters');
      expect(resultText(postSendResult)).toContain('verification read rejected');
    }
  });

  it('adguard_set_filter_enabled maps enableFiltersGroup pre-send rejection to extension_rejected', async () => {
    const filter = makeFilterEntry({
      filterId: 1,
      name: 'Test Filter',
      groupId: 1,
      enabled: false,
    });
    const group = makeGroupEntry({
      groupId: 1,
      groupName: 'Test Group',
      enabled: false,
      touched: true,
    });
    const fake = createFakeOperationBridge({
      storage: jsonSettings({
        'filters-state': JSON.stringify({
          '1': { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
        }),
        'groups-state': JSON.stringify({ '1': { enabled: false, touched: true } }),
      }),
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return makeOptionsData([filter], [group]);
        }
        if (type === EXTENSION_MESSAGE_TYPES.enableFiltersGroup) {
          throw new ExtensionRejectedError('rejected group enable');
        }
        return {};
      },
    });
    const result = await handlerFor(
      fake,
      'adguard_set_filter_enabled',
    )({
      filterId: 1,
      enabled: true,
    });
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[extension_rejected]')).toBe(true);
    expect(resultText(result)).toContain('rejected group enable');
    expect(resultText(result)).not.toContain('[outcome_unknown]');
  });

  it('adguard_set_filter_enabled maps post-send verification rejection after touched-group enable to outcome_unknown with states', async () => {
    const filter = makeFilterEntry({
      filterId: 1,
      name: 'Test Filter',
      groupId: 1,
      enabled: false,
    });
    const group = makeGroupEntry({
      groupId: 1,
      groupName: 'Test Group',
      enabled: false,
      touched: true,
    });
    const fake = createFakeOperationBridge({
      storage: jsonSettings({
        'filters-state': JSON.stringify({
          '1': { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
        }),
        'groups-state': JSON.stringify({ '1': { enabled: false, touched: true } }),
      }),
      send: (type, _data, _options, storage) => {
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return makeOptionsData([filter], [group]);
        }
        const settings = storage['adguard-settings'] as Record<string, unknown>;
        if (type === EXTENSION_MESSAGE_TYPES.enableFiltersGroup) {
          settings['groups-state'] = JSON.stringify({ '1': { enabled: true, touched: true } });
          return undefined;
        }
        if (type === EXTENSION_MESSAGE_TYPES.addAndEnableFilter) {
          settings['filters-state'] = JSON.stringify({
            '1': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
          });
          return undefined;
        }
        return {};
      },
    });
    fake.readStorage.mockRejectedValueOnce(
      new ExtensionRejectedError('verification read rejected'),
    );
    const result = await handlerFor(
      fake,
      'adguard_set_filter_enabled',
    )({
      filterId: 1,
      enabled: true,
    });
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[outcome_unknown]')).toBe(true);
    expect(text).toContain('adguard_get_filters');
    expect(text).toContain('verification read rejected');
  });
});
