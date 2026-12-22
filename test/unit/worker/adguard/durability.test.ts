import { describe, expect, it, vi } from 'vitest';
import {
  ADGUARD_STORAGE_KEY,
  ALLOWLIST_DOMAINS_KEY,
  ANNOYANCES_CONSENT_KEY,
  BLOCK_LIST_DOMAINS_KEY,
  CUSTOM_FILTERS_KEY,
  DURABILITY_POLL_INTERVAL_MS,
  DURABILITY_TIMEOUT_MS,
  DurabilityTimeoutError,
  FILTERS_METADATA_KEY,
  FILTERS_STATE_KEY,
  GROUPS_STATE_KEY,
  TRUSTED_DOCUMENTS_KEY,
  parseAnnoyancesConsent,
  parseCustomFilters,
  parseDomainList,
  parseFilterStates,
  parseFiltersMetadata,
  parseGroupStates,
  parseStoredJson,
  parseTrustedDocuments,
  readAdguardSettings,
  waitForDurableState,
} from '../../../../src/worker/adguard/durability.js';
import { ExtensionAbortedError } from '../../../../src/worker/adguard/bridge.js';
import { makeCustomFilterMetadata } from './fixtures.js';

describe('AdGuard durability verifier', () => {
  it('waitForDurableState polls every 100 ms and resolves only when the check matches', async () => {
    expect(DURABILITY_TIMEOUT_MS).toBe(5_000);
    expect(DURABILITY_POLL_INTERVAL_MS).toBe(100);
    let clock = 0;
    const sleeps: number[] = [];
    let calls = 0;
    await waitForDurableState({
      check: async () => {
        calls += 1;
        return calls >= 3;
      },
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
      failureMessage: 'not persisted',
      reconciliationTool: 'adguard_get_settings',
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([100, 100]);
    expect(clock).toBe(200);
  });

  it('waitForDurableState times out at 5000 ms with DurabilityTimeoutError carrying reconciliation tool', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    let calls = 0;
    try {
      await waitForDurableState({
        check: () => {
          calls += 1;
          return false;
        },
        now: () => clock,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          clock += ms;
        },
        failureMessage: 'setting not persisted',
        reconciliationTool: 'adguard_get_settings',
      });
      throw new Error('expected timeout');
    } catch (error) {
      expect(error).toBeInstanceOf(DurabilityTimeoutError);
      expect((error as DurabilityTimeoutError).reconciliationTool).toBe('adguard_get_settings');
      expect((error as Error).message).toContain('setting not persisted');
    }
    expect(clock).toBe(5_000);
    expect(calls).toBe(50);
    expect(sleeps).toEqual(Array.from({ length: 50 }, () => 100));
  });

  it('waitForDurableState bounds a never-resolving check by the remaining deadline and clears its timer', async () => {
    vi.useFakeTimers();
    try {
      const check = vi.fn(() => new Promise<boolean>(() => undefined));
      const outcomePromise = waitForDurableState({
        check,
        failureMessage: 'not persisted',
        reconciliationTool: 'adguard_get_settings',
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await Promise.resolve();
      expect(check).toHaveBeenCalledTimes(1);
      let settled = false;
      void outcomePromise.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(4_999);
      await Promise.resolve();
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();
      expect(settled).toBe(true);
      const outcome = await outcomePromise;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(DurabilityTimeoutError);
        expect((outcome.error as DurabilityTimeoutError).reconciliationTool).toBe(
          'adguard_get_settings',
        );
      }
      expect(check).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waitForDurableState aborts a pending check promptly and clears its timer and listener', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const check = vi.fn(() => new Promise<boolean>(() => undefined));
      const outcomePromise = waitForDurableState({
        check,
        signal: controller.signal,
        failureMessage: 'not persisted',
        reconciliationTool: 'adguard_get_settings',
      }).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      await Promise.resolve();
      expect(check).toHaveBeenCalledTimes(1);
      let settled = false;
      void outcomePromise.then(() => {
        settled = true;
      });
      controller.abort();
      for (let attempt = 0; attempt < 10 && !settled; attempt += 1) {
        await Promise.resolve();
      }
      expect(settled).toBe(true);
      const outcome = await outcomePromise;
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error).toBeInstanceOf(ExtensionAbortedError);
      }
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waitForDurableState rejects immediately when the signal is aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const check = vi.fn(() => true);
    await expect(
      waitForDurableState({
        check,
        signal: controller.signal,
        failureMessage: 'not persisted',
        reconciliationTool: 'adguard_get_settings',
      }),
    ).rejects.toBeInstanceOf(ExtensionAbortedError);
    expect(check).not.toHaveBeenCalled();

    const midController = new AbortController();
    let calls = 0;
    const pending = waitForDurableState({
      check: () => {
        calls += 1;
        if (calls === 1) {
          midController.abort();
        }
        return false;
      },
      signal: midController.signal,
      failureMessage: 'not persisted',
      reconciliationTool: 'adguard_get_settings',
    });
    await expect(pending).rejects.toBeInstanceOf(ExtensionAbortedError);
    expect(calls).toBe(1);
  });

  it('parseStoredJson decodes JSON string fields and returns undefined for missing or invalid values', () => {
    expect(parseStoredJson<{ a: number }>('{"a":1}')).toEqual({ a: 1 });
    expect(parseStoredJson('{')).toBeUndefined();
    expect(parseStoredJson(undefined)).toBeUndefined();
    expect(parseStoredJson(null)).toBeUndefined();
    expect(parseStoredJson(42)).toBeUndefined();
    expect(parseStoredJson({ a: 1 })).toBeUndefined();
  });

  it('readAdguardSettings reads the nested adguard-settings object from persisted storage', () => {
    expect(ADGUARD_STORAGE_KEY).toBe('adguard-settings');
    expect(
      readAdguardSettings({
        [ADGUARD_STORAGE_KEY]: { 'hide-rate-block': true },
        other: 'value',
      }),
    ).toEqual({ 'hide-rate-block': true });
    expect(readAdguardSettings({})).toEqual({});
    expect(readAdguardSettings({ [ADGUARD_STORAGE_KEY]: 'invalid' })).toEqual({});
    expect(readAdguardSettings({ [ADGUARD_STORAGE_KEY]: [] })).toEqual({});
  });

  it('storage shape parsers handle filters-state, groups-state, custom-filters, allowlist-domains, block-list-domains, filters-metadata, trusted-documents, and annoyances-consent exact v5.6.3 field shapes', () => {
    const custom = makeCustomFilterMetadata();
    const storage: Record<string, unknown> = {
      [ADGUARD_STORAGE_KEY]: {
        [FILTERS_STATE_KEY]: JSON.stringify({
          '2': {
            enabled: true,
            installed: true,
            loaded: true,
            disabledAsUnused: false,
          },
          '1000': {
            enabled: false,
            installed: true,
            loaded: false,
            disabledAsUnused: true,
          },
        }),
        [GROUPS_STATE_KEY]: JSON.stringify({
          '1': { enabled: true, touched: false },
          '7': { enabled: false, touched: true },
        }),
        [CUSTOM_FILTERS_KEY]: JSON.stringify([custom]),
        [ALLOWLIST_DOMAINS_KEY]: JSON.stringify(['one.example', 'two.example']),
        [BLOCK_LIST_DOMAINS_KEY]: JSON.stringify(['blocked.example']),
        [FILTERS_METADATA_KEY]: JSON.stringify({
          filters: [
            {
              filterId: 2,
              groupId: 1,
              name: 'English',
              languages: ['en', 'en-GB'],
              enabled: true,
            },
            {
              filterId: 10,
              groupId: 1,
              name: 'Search',
              languages: [],
            },
          ],
          groups: [{ groupId: 1, groupName: 'General' }],
          tags: [{ tagId: 0, keyword: 'ads' }],
        }),
      },
      [TRUSTED_DOCUMENTS_KEY]: JSON.stringify([{ domain: 'example.com', expires: 1234 }]),
      [ANNOYANCES_CONSENT_KEY]: JSON.stringify([2, 10]),
    };

    expect(parseFilterStates(storage)).toEqual({
      '2': { enabled: true, installed: true, loaded: true, disabledAsUnused: false },
      '1000': { enabled: false, installed: true, loaded: false, disabledAsUnused: true },
    });
    expect(parseGroupStates(storage)).toEqual({
      '1': { enabled: true, touched: false },
      '7': { enabled: false, touched: true },
    });
    expect(parseCustomFilters(storage)).toEqual([custom]);
    expect(parseDomainList(storage, ALLOWLIST_DOMAINS_KEY)).toEqual(['one.example', 'two.example']);
    expect(parseDomainList(storage, BLOCK_LIST_DOMAINS_KEY)).toEqual(['blocked.example']);
    expect(parseFiltersMetadata(storage)).toEqual({
      filters: [
        { filterId: 2, groupId: 1, name: 'English', languages: ['en', 'en-GB'] },
        { filterId: 10, groupId: 1, name: 'Search', languages: [] },
      ],
      groups: [{ groupId: 1, groupName: 'General' }],
      tags: [{ tagId: 0, keyword: 'ads' }],
    });
    expect(parseTrustedDocuments(storage)).toEqual([{ domain: 'example.com', expires: 1234 }]);
    expect(parseAnnoyancesConsent(storage)).toEqual([2, 10]);

    const emptyStorage: Record<string, unknown> = {};
    expect(parseFilterStates(emptyStorage)).toEqual({});
    expect(parseGroupStates(emptyStorage)).toEqual({});
    expect(parseCustomFilters(emptyStorage)).toEqual([]);
    expect(parseDomainList(emptyStorage, ALLOWLIST_DOMAINS_KEY)).toEqual([]);
    expect(parseDomainList(emptyStorage, BLOCK_LIST_DOMAINS_KEY)).toEqual([]);
    expect(parseTrustedDocuments(emptyStorage)).toEqual([]);
    expect(parseAnnoyancesConsent(emptyStorage)).toEqual([]);
    expect(parseFiltersMetadata(emptyStorage)).toBeUndefined();
    expect(
      parseFiltersMetadata({
        [ADGUARD_STORAGE_KEY]: { [FILTERS_METADATA_KEY]: '{not-json' },
      }),
    ).toBeUndefined();
    expect(
      parseFiltersMetadata({
        [ADGUARD_STORAGE_KEY]: { [FILTERS_METADATA_KEY]: '{}' },
      }),
    ).toBeUndefined();
    expect(
      parseFiltersMetadata({ [ADGUARD_STORAGE_KEY]: { [FILTERS_METADATA_KEY]: '[]' } }),
    ).toBeUndefined();
  });

  it('parseFiltersMetadata rejects metadata unless filters, groups, and tags are all arrays while tolerating entry fields', () => {
    const parse = (value: unknown) =>
      parseFiltersMetadata({
        [ADGUARD_STORAGE_KEY]: { [FILTERS_METADATA_KEY]: JSON.stringify(value) },
      });

    expect(parse({ filters: [], groups: [] })).toBeUndefined();
    expect(parse({ filters: [], tags: [] })).toBeUndefined();
    expect(parse({ groups: [], tags: [] })).toBeUndefined();
    expect(parse({ filters: [], groups: [], tags: null })).toBeUndefined();
    expect(parse({ filters: [], groups: 'none', tags: [] })).toBeUndefined();
    expect(parse({ filters: {}, groups: [], tags: [] })).toBeUndefined();
    expect(
      parse({
        filters: [{ filterId: 2 }, { filterId: 'bad' }],
        groups: [{ groupId: 1 }, { groupId: 'bad' }],
        tags: [{ tagId: 0 }, { tagId: 'bad' }],
      }),
    ).toEqual({
      filters: [{ filterId: 2, groupId: 0, name: '', languages: [] }],
      groups: [{ groupId: 1 }],
      tags: [{ tagId: 0 }],
    });
  });
});
