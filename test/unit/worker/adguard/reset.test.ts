import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionAbortedError,
  ExtensionRejectedError,
  ExtensionTimeoutError,
  ExtensionTransportError,
} from '../../../../src/worker/adguard/bridge.js';
import { EXTENSION_MESSAGE_TYPES } from '../../../../src/worker/adguard/messages.js';
import {
  normalizeLocaleCode,
  localeMatches,
  parseFilterStates,
  parseFiltersMetadata,
  parseGroupStates,
  resolveLanguageSuitableFilterIds,
} from '../../../../src/worker/adguard/durability.js';
import { SETTING_DEFAULTS, SETTING_KEYS } from '../../../../src/worker/adguard/settings.js';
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
  type FakeOperationBridgeOptions,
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

const DEFAULT_FILTERS = [
  makeFilterEntry({
    filterId: 2,
    name: 'English',
    groupId: 1,
    enabled: true,
    installed: true,
    loaded: true,
    languages: ['en'],
  }),
  makeFilterEntry({
    filterId: 10,
    name: 'Search and self-promotion',
    groupId: 1,
    enabled: true,
    installed: true,
    loaded: true,
    languages: [],
  }),
  makeFilterEntry({
    filterId: 6,
    name: 'Russian',
    groupId: 1,
    enabled: true,
    installed: true,
    loaded: true,
    languages: ['ru'],
  }),
  makeFilterEntry({
    filterId: 7,
    name: 'German',
    groupId: 1,
    enabled: false,
    installed: true,
    loaded: false,
    languages: ['de'],
  }),
];

const DEFAULT_CATEGORIES = [
  makeGroupEntry({
    groupId: 1,
    groupName: 'General',
    enabled: true,
    touched: false,
    filters: DEFAULT_FILTERS,
  }),
];

function makeFilterStateMap(
  filters: ReturnType<typeof makeFilterEntry>[],
): Record<string, unknown> {
  return Object.fromEntries(
    filters.map((filter) => [
      String(filter.filterId),
      {
        enabled: filter.enabled === true,
        installed: filter.installed === true,
        loaded: filter.loaded === true,
        disabledAsUnused: filter.disabledAsUnused === true,
      },
    ]),
  );
}

function makeDefaultSettingsStorage(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    ...Object.fromEntries(SETTING_KEYS.map((key) => [key, SETTING_DEFAULTS[key]])),
    'allowlist-domains': '[]',
    'block-list-domains': '[]',
    'custom-filters': '[]',
    'filters-state': JSON.stringify(makeFilterStateMap(DEFAULT_FILTERS)),
    'groups-state': JSON.stringify({ '1': { enabled: true, touched: false } }),
    'filters-metadata': JSON.stringify({
      filters: DEFAULT_FILTERS.map((filter) => ({
        filterId: filter.filterId,
        groupId: filter.groupId,
        name: filter.name,
        languages: filter.languages,
      })),
      groups: [{ groupId: 1, groupName: 'General' }],
      tags: [],
    }),
    ...overrides,
  };
}

function makeDefaultStorage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    'adguard-settings': makeDefaultSettingsStorage(),
    'trusted-documents': '[]',
    'annoyances-consent': '[]',
    ...overrides,
  };
}

function createResetFake(
  options: {
    storage?: Record<string, unknown>;
    send?: FakeOperationBridgeOptions['send'];
    locale?: { uiLanguage: string; languages: string[] };
  } = {},
): FakeOperationBridge {
  return createFakeOperationBridge({
    storage: options.storage ?? makeDefaultStorage(),
    locale: options.locale ?? { uiLanguage: 'en-US', languages: ['en-US', 'en'] },
    send:
      options.send ??
      ((type) => {
        if (type === EXTENSION_MESSAGE_TYPES.resetSettings) {
          return true;
        }
        if (type === EXTENSION_MESSAGE_TYPES.getUserRules) {
          return { content: '' };
        }
        if (type === EXTENSION_MESSAGE_TYPES.getAllowlistDomains) {
          return { content: '' };
        }
        if (type === EXTENSION_MESSAGE_TYPES.getOptionsData) {
          return {
            appVersion: '5.6.3',
            settings: { values: { 'adguard-disabled': false } },
            filtersInfo: { rulesCount: 100 },
            filtersMetadata: { filters: DEFAULT_FILTERS, categories: DEFAULT_CATEGORIES },
          };
        }
        return {};
      }),
  });
}

describe('AdGuard reset extension handler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('adguard_reset_extension returns extension_rejected when resetSettings returns false and skips verification', async () => {
    const fake = createResetFake({
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.resetSettings) {
          return false;
        }
        return {};
      },
    });
    const result = await handlerFor(fake, 'adguard_reset_extension')({});
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[extension_rejected]')).toBe(true);
    expect(resultText(result)).toContain('false');
    expect(fake.sent.map((entry) => entry.type)).toEqual(['resetSettings']);
  });

  it('adguard_reset_extension classifies pre-send rejection and post-send verification rejection', async () => {
    const preFake = createResetFake({
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.resetSettings) {
          throw new ExtensionRejectedError('rejected reset');
        }
        return {};
      },
    });
    const preResult = await handlerFor(preFake, 'adguard_reset_extension')({});
    expect(preResult.isError).toBe(true);
    expect(resultText(preResult).startsWith('[extension_rejected]')).toBe(true);
    expect(resultText(preResult)).toContain('rejected reset');
    expect(resultText(preResult)).not.toContain('[outcome_unknown]');

    const postFake = createResetFake();
    postFake.readStorage.mockRejectedValue(
      new ExtensionRejectedError('verification read rejected'),
    );
    const postResult = await handlerFor(postFake, 'adguard_reset_extension')({});
    expect(postResult.isError).toBe(true);
    expect(resultText(postResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(postResult)).toContain('adguard_status');
    expect(resultText(postResult)).toContain('verification read rejected');
  });

  it('adguard_reset_extension maps timeout or transport loss after reset send to outcome_unknown naming reconciliation reads', async () => {
    for (const error of [
      new ExtensionTimeoutError('timed out'),
      new ExtensionTransportError('transport lost'),
    ]) {
      const fake = createResetFake({
        send: (type) => {
          if (type === EXTENSION_MESSAGE_TYPES.resetSettings) {
            throw error;
          }
          return {};
        },
      });
      const result = await handlerFor(fake, 'adguard_reset_extension')({});
      expect(result.isError).toBe(true);
      const text = resultText(result);
      expect(text.startsWith('[outcome_unknown]')).toBe(true);
      for (const toolName of [
        'adguard_status',
        'adguard_get_settings',
        'adguard_get_filters',
        'adguard_get_user_rules',
        'adguard_get_allowlist',
      ]) {
        expect(text).toContain(toolName);
      }
    }
  });

  it('adguard_reset_extension verifies full reset scope before returning confirmed', async () => {
    const fake = createResetFake();
    const result = await handlerFor(fake, 'adguard_reset_extension')({});
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      reset: true,
      persisted: true,
      applied: 'confirmed',
    });
    for (const key of SETTING_KEYS) {
      expect((fake.storage['adguard-settings'] as Record<string, unknown>)[key]).toBe(
        SETTING_DEFAULTS[key],
      );
    }
    const metadata = parseFiltersMetadata(fake.storage);
    expect(metadata).toBeDefined();
    expect(metadata!.filters.map((filter) => filter.filterId)).toEqual(
      expect.arrayContaining([2, 10, 6]),
    );
    const states = parseFilterStates(fake.storage);
    for (const id of [2, 10, 6]) {
      expect(states[String(id)]?.enabled).toBe(true);
    }
    expect(parseGroupStates(fake.storage)['1']).toEqual({ enabled: true, touched: false });
  });

  it('adguard_reset_extension accepts missing empty-default collection and state fields as defaults', async () => {
    const settings = makeDefaultSettingsStorage();
    delete settings['allowlist-domains'];
    delete settings['block-list-domains'];
    delete settings['custom-filters'];
    const fake = createResetFake({
      storage: makeDefaultStorage({ 'adguard-settings': settings }),
    });
    const result = await handlerFor(fake, 'adguard_reset_extension')({});
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      reset: true,
      persisted: true,
      applied: 'confirmed',
    });
  });

  it('adguard_reset_extension never confirms malformed or non-empty collection fields', async () => {
    const invalidSettings: Array<{ label: string; overrides: Record<string, unknown> }> = [
      { label: 'malformed allowlist JSON', overrides: { 'allowlist-domains': 'not-json' } },
      { label: 'non-array allowlist JSON', overrides: { 'allowlist-domains': '{}' } },
      {
        label: 'non-empty allowlist',
        overrides: { 'allowlist-domains': JSON.stringify(['example.com']) },
      },
      { label: 'malformed blocklist JSON', overrides: { 'block-list-domains': '[' } },
      { label: 'non-array blocklist JSON', overrides: { 'block-list-domains': '"none"' } },
      {
        label: 'non-empty blocklist',
        overrides: { 'block-list-domains': JSON.stringify(['example.com']) },
      },
      { label: 'malformed custom filters JSON', overrides: { 'custom-filters': 'not-json' } },
      { label: 'non-array custom filters JSON', overrides: { 'custom-filters': '{}' } },
      {
        label: 'built-in-looking custom filter entry',
        overrides: { 'custom-filters': JSON.stringify([{ filterId: 2 }]) },
      },
    ];
    for (const scenario of invalidSettings) {
      const fake = createResetFake({
        storage: makeDefaultStorage({
          'adguard-settings': makeDefaultSettingsStorage(scenario.overrides),
        }),
      });
      vi.useFakeTimers();
      const pending = handlerFor(fake, 'adguard_reset_extension')({});
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;
      vi.useRealTimers();
      expect(result.isError, scenario.label).toBe(true);
      const text = resultText(result);
      expect(text.startsWith('[outcome_unknown]'), scenario.label).toBe(true);
      expect(text, scenario.label).toContain('adguard_status');
    }
  });

  it('adguard_reset_extension rejects an extra persisted filter state entry 999', async () => {
    const filterStates = makeFilterStateMap(DEFAULT_FILTERS);
    filterStates['999'] = {
      enabled: false,
      installed: true,
      loaded: true,
      disabledAsUnused: false,
    };
    const fake = createResetFake({
      storage: makeDefaultStorage({
        'adguard-settings': makeDefaultSettingsStorage({
          'filters-state': JSON.stringify(filterStates),
        }),
      }),
    });
    vi.useFakeTimers();
    const pending = handlerFor(fake, 'adguard_reset_extension')({});
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    vi.useRealTimers();
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[outcome_unknown]')).toBe(true);
    expect(text).toContain('adguard_status');
  });

  it('adguard_reset_extension rejects an extra persisted group state entry 999', async () => {
    const fake = createResetFake({
      storage: makeDefaultStorage({
        'adguard-settings': makeDefaultSettingsStorage({
          'groups-state': JSON.stringify({
            '1': { enabled: true, touched: false },
            '999': { enabled: true, touched: false },
          }),
        }),
      }),
    });
    vi.useFakeTimers();
    const pending = handlerFor(fake, 'adguard_reset_extension')({});
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    vi.useRealTimers();
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[outcome_unknown]')).toBe(true);
    expect(text).toContain('adguard_status');
  });

  it('adguard_reset_extension rejects filters metadata without filters, groups, and tags arrays', async () => {
    const fake = createResetFake({
      storage: makeDefaultStorage({
        'adguard-settings': makeDefaultSettingsStorage({
          'filters-metadata': JSON.stringify({
            filters: DEFAULT_FILTERS.map((filter) => ({
              filterId: filter.filterId,
              groupId: filter.groupId,
              name: filter.name,
              languages: filter.languages,
            })),
            groups: [{ groupId: 1, groupName: 'General' }],
          }),
        }),
      }),
    });
    vi.useFakeTimers();
    const pending = handlerFor(fake, 'adguard_reset_extension')({});
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    vi.useRealTimers();
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[outcome_unknown]')).toBe(true);
    expect(text).toContain('adguard_status');
  });

  it('locale matching normalizes lower-case and hyphen-to-underscore codes and falls back to the primary language', () => {
    expect(normalizeLocaleCode('EN-us')).toBe('en_us');
    expect(normalizeLocaleCode('sr-Latn-RS')).toBe('sr_latn-rs');
    expect(localeMatches(['en_us'], 'en-US')).toBe(true);
    expect(localeMatches(['EN'], 'en-US')).toBe(true);
    expect(localeMatches(['sr'], 'sr-Latn-RS')).toBe(true);
    expect(localeMatches(['en'], 'fr-FR')).toBe(false);

    const filters = [
      makeFilterEntry({ filterId: 5, languages: ['en'] }),
      makeFilterEntry({ filterId: 6, languages: ['de'] }),
      makeFilterEntry({ filterId: 7, languages: ['ru', 'fr'] }),
      makeFilterEntry({ filterId: 8, languages: ['en'] }),
      makeFilterEntry({ filterId: 9, languages: ['ru'] }),
      { ...makeFilterEntry({ filterId: 10 }), languages: undefined as never },
    ];
    expect(
      resolveLanguageSuitableFilterIds(filters, {
        uiLanguage: 'ru',
        languages: ['de-DE', 'en-US'],
      }),
    ).toEqual([7, 9, 6, 5, 8]);
    expect(
      resolveLanguageSuitableFilterIds(filters, {
        uiLanguage: 'sr-Latn-RS',
        languages: [],
      }),
    ).toEqual([]);
  });

  it('adguard_reset_extension returns outcome_unknown when verification remains incomplete after 5 s or locale lookup aborts', async () => {
    vi.useFakeTimers();
    const incompleteFake = createResetFake({
      storage: makeDefaultStorage({
        'adguard-settings': makeDefaultSettingsStorage({ 'hide-rate-block': true }),
      }),
    });
    const pending = handlerFor(incompleteFake, 'adguard_reset_extension')({});
    await vi.advanceTimersByTimeAsync(5_000);
    const incompleteResult = await pending;
    expect(incompleteResult.isError).toBe(true);
    const incompleteText = resultText(incompleteResult);
    expect(incompleteText.startsWith('[outcome_unknown]')).toBe(true);
    for (const toolName of [
      'adguard_status',
      'adguard_get_settings',
      'adguard_get_filters',
      'adguard_get_user_rules',
      'adguard_get_allowlist',
    ]) {
      expect(incompleteText).toContain(toolName);
    }
    vi.useRealTimers();

    const abortFake = createResetFake();
    abortFake.getLocale.mockImplementation(async () => {
      throw new ExtensionAbortedError('locale lookup aborted');
    });
    const abortResult = await handlerFor(abortFake, 'adguard_reset_extension')({});
    expect(abortResult.isError).toBe(true);
    const abortText = resultText(abortResult);
    expect(abortText.startsWith('[outcome_unknown]')).toBe(true);
    expect(abortText).toContain('adguard_status');
    expect(abortText).not.toContain('[extension_rejected]');
  });
});
