import { ADGUARD_RECONCILIATION_TOOLS } from '../../shared/types.js';
import {
  ExtensionAbortedError,
  ExtensionBridgeError,
  type ExtensionOperationPage,
} from './bridge.js';
import {
  EXTENSION_MESSAGE_TYPES,
  type ExtensionAllowlistResponse,
  type ExtensionCustomFilterMetadata,
  type ExtensionFilterEntry,
  type ExtensionOptionsData,
  type ExtensionUserRulesResponse,
} from './messages.js';
import { SETTING_DEFAULTS, SETTING_KEYS } from './settings.js';
import { parseAllowlistContent, splitNonEmptyLines } from './transforms.js';

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const DURABILITY_TIMEOUT_MS = 5_000;
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const DURABILITY_POLL_INTERVAL_MS = 100;
export const ADGUARD_STORAGE_KEY = 'adguard-settings';
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const FILTERS_STATE_KEY = 'filters-state';
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const GROUPS_STATE_KEY = 'groups-state';
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const CUSTOM_FILTERS_KEY = 'custom-filters';
export const ALLOWLIST_DOMAINS_KEY = 'allowlist-domains';
export const BLOCK_LIST_DOMAINS_KEY = 'block-list-domains';
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const FILTERS_METADATA_KEY = 'filters-metadata';
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const TRUSTED_DOCUMENTS_KEY = 'trusted-documents';
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const ANNOYANCES_CONSENT_KEY = 'annoyances-consent';

export interface FilterState {
  enabled: boolean;
  installed: boolean;
  loaded: boolean;
  disabledAsUnused: boolean;
}

export interface GroupState {
  enabled: boolean;
  touched: boolean;
}

interface FiltersMetadata {
  filters: Array<{
    filterId: number;
    groupId: number;
    name: string;
    languages: string[];
  }>;
  groups: Array<{ groupId: number; groupName?: string }>;
  tags: Array<{ tagId: number; keyword?: string }>;
}

interface TrustedDocument {
  domain: string;
  expires: number;
}

export class DurabilityTimeoutError extends ExtensionBridgeError {
  readonly reconciliationTool: string;

  constructor(message: string, reconciliationTool: string) {
    super(message);
    this.reconciliationTool = reconciliationTool;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function parseStoredJson<T>(value: unknown): T | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
}

export function readAdguardSettings(storage: Record<string, unknown>): Record<string, unknown> {
  const value = storage[ADGUARD_STORAGE_KEY];
  return isRecord(value) ? value : {};
}

export function parseFilterStates(storage: Record<string, unknown>): Record<string, FilterState> {
  const settings = readAdguardSettings(storage);
  const parsed = parseStoredJson<unknown>(settings[FILTERS_STATE_KEY]);
  if (!isRecord(parsed)) {
    return {};
  }
  const result: Record<string, FilterState> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!isRecord(value)) {
      continue;
    }
    result[key] = {
      enabled: value.enabled === true,
      installed: value.installed === true,
      loaded: value.loaded === true,
      disabledAsUnused: value.disabledAsUnused === true,
    };
  }
  return result;
}

export function parseGroupStates(storage: Record<string, unknown>): Record<string, GroupState> {
  const settings = readAdguardSettings(storage);
  const parsed = parseStoredJson<unknown>(settings[GROUPS_STATE_KEY]);
  if (!isRecord(parsed)) {
    return {};
  }
  const result: Record<string, GroupState> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!isRecord(value)) {
      continue;
    }
    result[key] = {
      enabled: value.enabled === true,
      touched: value.touched === true,
    };
  }
  return result;
}

export function parseCustomFilters(
  storage: Record<string, unknown>,
): ExtensionCustomFilterMetadata[] {
  const settings = readAdguardSettings(storage);
  const parsed = parseStoredJson<unknown>(settings[CUSTOM_FILTERS_KEY]);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const result: ExtensionCustomFilterMetadata[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry) || typeof entry.filterId !== 'number') {
      continue;
    }
    result.push({
      filterId: entry.filterId,
      displayNumber: typeof entry.displayNumber === 'number' ? entry.displayNumber : 0,
      groupId: typeof entry.groupId === 'number' ? entry.groupId : 0,
      name: typeof entry.name === 'string' ? entry.name : '',
      description: typeof entry.description === 'string' ? entry.description : '',
      homepage: typeof entry.homepage === 'string' ? entry.homepage : '',
      version: typeof entry.version === 'string' ? entry.version : '',
      checksum: typeof entry.checksum === 'string' ? entry.checksum : null,
      tags: Array.isArray(entry.tags)
        ? entry.tags.filter((tag): tag is number => typeof tag === 'number')
        : [],
      customUrl: typeof entry.customUrl === 'string' ? entry.customUrl : '',
      trusted: entry.trusted === true,
      expires: typeof entry.expires === 'number' ? entry.expires : 0,
      timeUpdated: typeof entry.timeUpdated === 'number' ? entry.timeUpdated : 0,
    });
  }
  return result;
}

export function parseDomainList(
  storage: Record<string, unknown>,
  key: typeof ALLOWLIST_DOMAINS_KEY | typeof BLOCK_LIST_DOMAINS_KEY,
): string[] {
  const settings = readAdguardSettings(storage);
  const parsed = parseStoredJson<unknown>(settings[key]);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((entry): entry is string => typeof entry === 'string');
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function parseFiltersMetadata(
  storage: Record<string, unknown>,
): FiltersMetadata | undefined {
  const settings = readAdguardSettings(storage);
  const parsed = parseStoredJson<unknown>(settings[FILTERS_METADATA_KEY]);
  if (
    !isRecord(parsed) ||
    !Array.isArray(parsed.filters) ||
    !Array.isArray(parsed.groups) ||
    !Array.isArray(parsed.tags)
  ) {
    return undefined;
  }
  const filters: FiltersMetadata['filters'] = [];
  for (const entry of parsed.filters) {
    if (!isRecord(entry) || typeof entry.filterId !== 'number') {
      continue;
    }
    filters.push({
      filterId: entry.filterId,
      groupId: typeof entry.groupId === 'number' ? entry.groupId : 0,
      name: typeof entry.name === 'string' ? entry.name : '',
      languages: Array.isArray(entry.languages)
        ? entry.languages.filter((language): language is string => typeof language === 'string')
        : [],
    });
  }
  const groups: FiltersMetadata['groups'] = [];
  if (Array.isArray(parsed.groups)) {
    for (const entry of parsed.groups) {
      if (!isRecord(entry) || typeof entry.groupId !== 'number') {
        continue;
      }
      groups.push({
        groupId: entry.groupId,
        ...(typeof entry.groupName === 'string' ? { groupName: entry.groupName } : {}),
      });
    }
  }
  const tags: FiltersMetadata['tags'] = [];
  if (Array.isArray(parsed.tags)) {
    for (const entry of parsed.tags) {
      if (!isRecord(entry) || typeof entry.tagId !== 'number') {
        continue;
      }
      tags.push({
        tagId: entry.tagId,
        ...(typeof entry.keyword === 'string' ? { keyword: entry.keyword } : {}),
      });
    }
  }
  return { filters, groups, tags };
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function parseTrustedDocuments(storage: Record<string, unknown>): TrustedDocument[] {
  const parsed = parseStoredJson<unknown>(storage[TRUSTED_DOCUMENTS_KEY]);
  if (!Array.isArray(parsed)) {
    return [];
  }
  const result: TrustedDocument[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry) || typeof entry.domain !== 'string' || typeof entry.expires !== 'number') {
      continue;
    }
    result.push({ domain: entry.domain, expires: entry.expires });
  }
  return result;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function parseAnnoyancesConsent(storage: Record<string, unknown>): number[] {
  const parsed = parseStoredJson<unknown>(storage[ANNOYANCES_CONSENT_KEY]);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter((entry): entry is number => typeof entry === 'number');
}

export interface WaitForDurableStateOptions {
  check: () => Promise<boolean> | boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
  failureMessage: string;
  reconciliationTool: string;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ExtensionAbortedError('AdGuard durability wait was aborted');
  }
}

async function sleepWithAbort(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  if (!signal) {
    await sleep(ms);
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      sleep(ms),
      new Promise<void>((_resolve, reject) => {
        onAbort = () => reject(new ExtensionAbortedError('AdGuard durability wait was aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
  throwIfAborted(signal);
}

async function runCheckWithDeadline(
  check: () => Promise<boolean> | boolean,
  remainingMs: number,
  signal?: AbortSignal,
): Promise<{ timedOut: true } | { timedOut: false; matched: boolean }> {
  throwIfAborted(signal);
  return await new Promise((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const onAbort = (): void => {
      finish(() => reject(new ExtensionAbortedError('AdGuard durability wait was aborted')));
    };
    const cleanup = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };
    const finish = (action: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      action();
    };
    timer = setTimeout(() => finish(() => resolve({ timedOut: true })), Math.max(0, remainingMs));
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let result: Promise<boolean> | boolean;
    try {
      result = check();
    } catch (error) {
      finish(() => reject(error));
      return;
    }
    Promise.resolve(result).then(
      (matched) => finish(() => resolve({ timedOut: false, matched })),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

export async function waitForDurableState(options: WaitForDurableStateOptions): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DURABILITY_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? DURABILITY_POLL_INTERVAL_MS;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const signal = options.signal;
  throwIfAborted(signal);
  const deadline = now() + timeoutMs;
  let firstAttempt = true;

  for (;;) {
    if (!firstAttempt && now() >= deadline) {
      break;
    }
    firstAttempt = false;
    throwIfAborted(signal);
    const remaining = Math.max(0, deadline - now());
    const checkOutcome = await runCheckWithDeadline(options.check, remaining, signal);
    if (checkOutcome.timedOut) {
      break;
    }
    if (checkOutcome.matched) {
      return;
    }
    throwIfAborted(signal);
    const remainingAfterCheck = deadline - now();
    if (remainingAfterCheck <= 0) {
      break;
    }
    await sleepWithAbort(sleep, Math.min(pollIntervalMs, remainingAfterCheck), signal);
  }

  throw new DurabilityTimeoutError(
    options.failureMessage +
      '. Reconcile state with ' +
      options.reconciliationTool +
      ' before retrying.',
    options.reconciliationTool,
  );
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function normalizeLocaleCode(code: string): string {
  return code.toLowerCase().replace('-', '_');
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function localeMatches(locales: string[], locale: string): boolean {
  if (!Array.isArray(locales)) {
    return false;
  }
  const normalizedLocales = locales
    .filter((entry): entry is string => typeof entry === 'string')
    .map(normalizeLocaleCode);
  const normalizedLocale = normalizeLocaleCode(locale);
  if (normalizedLocales.includes(normalizedLocale)) {
    return true;
  }
  const primary = normalizedLocale.split('_')[0];
  return primary !== undefined && primary.length > 0 && normalizedLocales.includes(primary);
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function resolveLanguageSuitableFilterIds(
  filters: ExtensionFilterEntry[],
  locale: { uiLanguage: string; languages: string[] },
): number[] {
  const targets = [locale.uiLanguage, ...(Array.isArray(locale.languages) ? locale.languages : [])];
  const result: number[] = [];
  const seen = new Set<number>();
  for (const target of targets) {
    if (typeof target !== 'string' || target.length === 0) {
      continue;
    }
    for (const filter of filters) {
      const languages = Array.isArray(filter.languages) ? filter.languages : [];
      if (
        languages.length > 0 &&
        localeMatches(languages, target) &&
        typeof filter.filterId === 'number' &&
        !seen.has(filter.filterId)
      ) {
        seen.add(filter.filterId);
        result.push(filter.filterId);
      }
    }
  }
  return result;
}

export interface VerifyResetDurabilityOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}

function isEmptyJsonArrayField(storage: Record<string, unknown>, key: string): boolean {
  if (storage[key] === undefined) {
    return true;
  }
  const parsed = parseStoredJson<unknown>(storage[key]);
  return Array.isArray(parsed) && parsed.length === 0;
}

function hasExactJsonKeySet(
  settings: Record<string, unknown>,
  key: string,
  expectedIds: number[],
): boolean {
  const parsed = parseStoredJson<unknown>(settings[key]);
  if (!isRecord(parsed)) {
    return false;
  }
  const persistedKeys = Object.keys(parsed);
  const expectedKeys = new Set(expectedIds.map((id) => String(id)));
  return (
    persistedKeys.length === expectedKeys.size &&
    persistedKeys.every((persistedKey) => expectedKeys.has(persistedKey))
  );
}

export async function verifyResetDurability(
  page: ExtensionOperationPage,
  options: VerifyResetDurabilityOptions = {},
): Promise<void> {
  const signal = options.signal;
  const reconciliationTool = ADGUARD_RECONCILIATION_TOOLS.adguard_reset_extension;
  await waitForDurableState({
    timeoutMs: options.timeoutMs,
    pollIntervalMs: options.pollIntervalMs,
    sleep: options.sleep,
    now: options.now,
    signal,
    failureMessage: 'AdGuard reset did not persist the default state',
    reconciliationTool,
    check: async () => {
      const storage = await page.readStorage([
        ADGUARD_STORAGE_KEY,
        TRUSTED_DOCUMENTS_KEY,
        ANNOYANCES_CONSENT_KEY,
      ]);
      const settings = readAdguardSettings(storage);
      for (const key of SETTING_KEYS) {
        if (settings[key] !== SETTING_DEFAULTS[key]) {
          return false;
        }
      }
      if (!isEmptyJsonArrayField(settings, ALLOWLIST_DOMAINS_KEY)) {
        return false;
      }
      if (!isEmptyJsonArrayField(settings, BLOCK_LIST_DOMAINS_KEY)) {
        return false;
      }
      if (!isEmptyJsonArrayField(settings, CUSTOM_FILTERS_KEY)) {
        return false;
      }
      const filterStates = parseFilterStates(storage);
      if (!parseFiltersMetadata(storage)) {
        return false;
      }
      if (!isEmptyJsonArrayField(storage, TRUSTED_DOCUMENTS_KEY)) {
        return false;
      }
      if (!isEmptyJsonArrayField(storage, ANNOYANCES_CONSENT_KEY)) {
        return false;
      }

      const rulesResponse = await page.send<ExtensionUserRulesResponse>(
        EXTENSION_MESSAGE_TYPES.getUserRules,
        undefined,
        { signal },
      );
      const rulesContent = typeof rulesResponse?.content === 'string' ? rulesResponse.content : '';
      if (splitNonEmptyLines(rulesContent).length > 0) {
        return false;
      }
      const allowlistResponse = await page.send<ExtensionAllowlistResponse>(
        EXTENSION_MESSAGE_TYPES.getAllowlistDomains,
        undefined,
        { signal },
      );
      if (parseAllowlistContent(allowlistResponse).domains.length > 0) {
        return false;
      }

      const liveOptions = await page.send<ExtensionOptionsData>(
        EXTENSION_MESSAGE_TYPES.getOptionsData,
        undefined,
        { signal },
      );
      const liveFilters = Array.isArray(liveOptions?.filtersMetadata?.filters)
        ? liveOptions.filtersMetadata.filters
        : [];
      const liveCategories = Array.isArray(liveOptions?.filtersMetadata?.categories)
        ? liveOptions.filtersMetadata.categories
        : [];
      const groupStates = parseGroupStates(storage);
      if (
        !hasExactJsonKeySet(
          settings,
          FILTERS_STATE_KEY,
          liveFilters.map((filter) => filter.filterId),
        )
      ) {
        return false;
      }
      if (
        !hasExactJsonKeySet(
          settings,
          GROUPS_STATE_KEY,
          liveCategories.map((category) => category.groupId),
        )
      ) {
        return false;
      }
      for (const filter of liveFilters) {
        const persisted = filterStates[String(filter.filterId)];
        if (!persisted) {
          return false;
        }
        if (
          persisted.enabled !== (filter.enabled === true) ||
          persisted.installed !== (filter.installed === true) ||
          persisted.loaded !== (filter.loaded === true) ||
          persisted.disabledAsUnused !== (filter.disabledAsUnused === true)
        ) {
          return false;
        }
      }
      for (const category of liveCategories) {
        const persisted = groupStates[String(category.groupId)];
        if (!persisted) {
          return false;
        }
        if (
          persisted.enabled !== (category.enabled === true) ||
          persisted.touched !== (category.touched === true)
        ) {
          return false;
        }
      }

      const locale = await page.getLocale();
      const languageSuitableIds = resolveLanguageSuitableFilterIds(liveFilters, locale);
      const requiredIds = Array.from(new Set([2, 10, ...languageSuitableIds]));
      for (const id of requiredIds) {
        const filter = liveFilters.find((entry) => entry.filterId === id);
        if (!filter || filter.enabled !== true) {
          return false;
        }
        if (filterStates[String(id)]?.enabled !== true) {
          return false;
        }
      }
      return true;
    },
  });
}

export type { ExtensionOperationPage };
