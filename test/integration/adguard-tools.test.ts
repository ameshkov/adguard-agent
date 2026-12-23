import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { ToolResult } from '../../src/shared/types.js';
import { parseFiltersMetadata } from '../../src/worker/adguard/durability.js';
import { SETTING_DEFAULTS, SETTING_KEYS } from '../../src/worker/adguard/settings.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/page-server.js';
import { listManagedContainers, removeContainer } from './helpers/docker.js';
import { closePortForwarders, startMcpHost, type HostHandle } from './helpers/mcp-host.js';
import {
  startRealExtensionWorker,
  type RealExtensionWorkerHandle,
} from './helpers/worker-harness.js';

const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hosts: HostHandle[] = [];
const sessionNames = new Set<string>();
const workspaces: string[] = [];
const fixtures: FixtureServer[] = [];
let navigationCounter = 0;

function firstText(result: ToolResult): string {
  const block = result.content[0];
  if (!block || block.type !== 'text' || typeof block.text !== 'string') {
    throw new Error('expected a text tool result');
  }
  return block.text;
}

function parseJsonResult<T>(result: ToolResult): T {
  const text = firstText(result);
  expect(result.isError, text).not.toBe(true);
  return JSON.parse(text) as T;
}

function expectToolError(result: ToolResult, prefix: string): string {
  expect(result.isError).toBe(true);
  const text = firstText(result);
  expect(text.startsWith(prefix)).toBe(true);
  return text;
}

function newWorkspace(): string {
  const workspace = realpathSync(mkdtempSync(path.join(repoRoot, '.integration-workspace-')));
  workspaces.push(workspace);
  return workspace;
}

function newSessionName(): string {
  const sessionName = 'it-' + randomUUID().slice(0, 8);
  sessionNames.add(sessionName);
  return sessionName;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readAdguardSettings(storage: Record<string, unknown>): Record<string, unknown> {
  const value = storage['adguard-settings'];
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function parseJsonField<T>(settings: Record<string, unknown>, key: string, fallback: T): T {
  const raw = settings[key];
  if (typeof raw !== 'string') {
    return fallback;
  }
  return JSON.parse(raw) as T;
}

interface Session {
  fixture: FixtureServer;
  workspace: string;
  sessionName: string;
  worker: RealExtensionWorkerHandle;
  host: HostHandle;
}

async function startSession(
  options: { addHosts?: string[]; filterDelayMs?: number } = {},
): Promise<Session> {
  const fixture = await startFixtureServer({ filterDelayMs: options.filterDelayMs });
  fixtures.push(fixture);
  const workspace = newWorkspace();
  const sessionName = newSessionName();
  const addHosts = Array.from(
    new Set(['host.docker.internal:host-gateway', ...(options.addHosts ?? [])]),
  );
  const worker = await startRealExtensionWorker({
    workspace,
    sessionName,
    addHosts,
  });
  const host = await startMcpHost({
    workspace,
    sessionName,
    addHosts,
  });
  hosts.push(host);
  return { fixture, workspace, sessionName, worker, host };
}

async function navigate(host: HostHandle, url: string): Promise<void> {
  navigationCounter += 1;
  const separator = url.includes('?') ? '&' : '?';
  const result = await host.callTool('browser_navigate', {
    url: url + separator + 'nav=' + String(navigationCounter),
  });
  expect(result.isError).not.toBe(true);
}

async function evaluateFlag(host: HostHandle, flag: string): Promise<boolean> {
  const result = await host.callTool('browser_evaluate', {
    function: '() => document.documentElement.dataset[' + JSON.stringify(flag) + '] === "true"',
    format: 'json',
  });
  expect(result.isError).not.toBe(true);
  const text = firstText(result).trim();
  const match = /\b(true|false)\b/.exec(text);
  if (!match) {
    throw new Error('Unexpected browser_evaluate result: ' + text);
  }
  return match[1] === 'true';
}

async function waitForFlag(
  host: HostHandle,
  flag: string,
  expected: boolean,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  let lastValue: boolean | undefined;
  for (;;) {
    try {
      lastValue = await evaluateFlag(host, flag);
      if (lastValue === expected) {
        return;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() >= deadline) {
      throw new Error(
        'Timed out waiting for data flag ' +
          flag +
          ' to be ' +
          String(expected) +
          '; last value=' +
          String(lastValue) +
          ' last error=' +
          lastError,
      );
    }
    await delay(200);
  }
}

async function navigateUntilFlag(
  host: HostHandle,
  url: string,
  flag: string,
  expected: boolean,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastValue: boolean | undefined;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    await navigate(host, url);
    lastValue = await evaluateFlag(host, flag);
    if (lastValue === expected) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        'Timed out waiting for data flag ' +
          flag +
          ' to be ' +
          String(expected) +
          ' after ' +
          String(attempts) +
          ' navigation attempt(s); last value=' +
          String(lastValue),
      );
    }
    await delay(250);
  }
}

function normalizeLocaleCode(code: string): string {
  return code.toLowerCase().replace('-', '_');
}

function localeMatchesFilter(locales: string[], target: string): boolean {
  const normalizedTarget = normalizeLocaleCode(target);
  const primary = normalizedTarget.split('_')[0];
  return locales.some((locale) => {
    const normalizedLocale = normalizeLocaleCode(locale);
    return normalizedLocale === normalizedTarget || normalizedLocale === primary;
  });
}

function languageSuitableFilterIds(
  filters: Array<{ filterId: number; languages: string[] }>,
  locale: { uiLanguage: string; languages: string[] },
): number[] {
  const targets = [locale.uiLanguage, ...locale.languages];
  const result: number[] = [];
  const seen = new Set<number>();
  for (const target of targets) {
    if (typeof target !== 'string' || target.length === 0) {
      continue;
    }
    for (const filter of filters) {
      if (
        Array.isArray(filter.languages) &&
        filter.languages.length > 0 &&
        localeMatchesFilter(filter.languages, target) &&
        !seen.has(filter.filterId)
      ) {
        seen.add(filter.filterId);
        result.push(filter.filterId);
      }
    }
  }
  return result;
}

describe('AdGuard tools with a real extension', () => {
  afterEach(async () => {
    for (const host of hosts.splice(0).reverse()) {
      await host.close().catch(() => undefined);
    }
    for (const sessionName of sessionNames) {
      try {
        const containers = await listManagedContainers(sessionName);
        for (const container of containers) {
          await removeContainer(container.id).catch(() => undefined);
        }
      } catch {
        // Ignore cleanup errors for sessions that never started.
      }
    }
    sessionNames.clear();
    for (const fixture of fixtures.splice(0)) {
      await fixture.close().catch(() => undefined);
    }
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await closePortForwarders();
  });

  it('lists all fifteen adguard tools with exact names', async () => {
    const { host } = await startSession();
    const tools = await host.listTools();
    const adguardNames = tools
      .map((tool) => tool.name)
      .filter((name) => name.startsWith('adguard_'))
      .sort();
    expect(adguardNames).toEqual(
      [
        'adguard_status',
        'adguard_get_settings',
        'adguard_set_setting',
        'adguard_set_protection',
        'adguard_reset_extension',
        'adguard_get_filters',
        'adguard_set_filter_enabled',
        'adguard_add_custom_filter',
        'adguard_remove_custom_filter',
        'adguard_get_user_rules',
        'adguard_add_user_rules',
        'adguard_remove_user_rules',
        'adguard_set_user_rules',
        'adguard_get_allowlist',
        'adguard_set_allowlist',
      ].sort(),
    );
  });

  it('rejects invalid input and refused settings keys before changing extension state', async () => {
    const { host, worker } = await startSession();
    const before = await worker.readExtensionStorage();
    const refusedSetting = await host.callTool('adguard_set_setting', {
      key: 'filters-state',
      value: '{}',
    });
    expectToolError(refusedSetting, '[invalid_input]');
    const badUrl = await host.callTool('adguard_add_custom_filter', {
      url: 'ftp://example.com/filter.txt',
    });
    expectToolError(badUrl, '[invalid_input]');
    const newlineRule = await host.callTool('adguard_add_user_rules', {
      rules: ['||example.com^', '||example.org^\n||example.net^'],
    });
    expectToolError(newlineRule, '[invalid_input]');
    const emptyAllowlistEntry = await host.callTool('adguard_set_allowlist', {
      domains: ['   '],
    });
    expectToolError(emptyAllowlistEntry, '[invalid_input]');
    const after = await worker.readExtensionStorage();
    expect(after).toEqual(before);
  });

  it('settings change is stored, readable, and reports applied unverified', async () => {
    const { host, worker } = await startSession();
    const changed = parseJsonResult<{
      key: string;
      value: boolean;
      persisted: boolean;
      applied: string;
    }>(
      await host.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    expect(changed).toEqual({
      key: 'disable-show-page-statistic',
      value: true,
      persisted: true,
      applied: 'unverified',
    });
    const storage = await worker.readExtensionStorage(['adguard-settings']);
    expect(readAdguardSettings(storage)['disable-show-page-statistic']).toBe(true);
    const read = parseJsonResult<{ settings: Record<string, unknown> }>(
      await host.callTool('adguard_get_settings', {
        keys: ['disable-show-page-statistic'],
      }),
    );
    expect(read.settings).toEqual({ 'disable-show-page-statistic': true });
  });

  it('user rule blocks a fixture request and removal unblocks it', async () => {
    const { fixture, host, worker } = await startSession();
    const blockRule = '||host.docker.internal^$script';
    const otherRule = '||example.org^';
    const added = parseJsonResult<{
      added: string[];
      skipped: string[];
      rules: string;
      persisted: boolean;
      applied: string;
    }>(
      await host.callTool('adguard_add_user_rules', {
        rules: [blockRule, otherRule],
      }),
    );
    expect(added.added).toEqual([blockRule, otherRule]);
    expect(added.skipped).toEqual([]);
    expect(added.rules).toBe(blockRule + '\n' + otherRule);
    expect(added.persisted).toBe(true);
    expect(added.applied).toBe('confirmed');
    const duplicate = parseJsonResult<{
      added: string[];
      skipped: string[];
      rules: string;
    }>(
      await host.callTool('adguard_add_user_rules', {
        rules: [blockRule, otherRule],
      }),
    );
    expect(duplicate.added).toEqual([]);
    expect(duplicate.skipped).toEqual([blockRule, otherRule]);
    expect(duplicate.rules).toBe(blockRule + '\n' + otherRule);
    expect(await worker.readPersistedUserRules()).toBe(blockRule + '\n' + otherRule);
    const read = parseJsonResult<{ rules: string; lines: string[] }>(
      await host.callTool('adguard_get_user_rules', {}),
    );
    expect(read.rules).toBe(blockRule + '\n' + otherRule);
    expect(read.lines).toEqual([blockRule, otherRule]);

    await navigate(host, fixture.adFixtureUrl);
    expect(await evaluateFlag(host, 'fixtureAdLoaded')).toBe(false);
    expect(fixture.requestCount('/ad-script.js')).toBe(0);

    const removed = parseJsonResult<{
      removed: string[];
      notFound: string[];
      rules: string;
    }>(
      await host.callTool('adguard_remove_user_rules', {
        rules: [blockRule, '||missing.example^'],
      }),
    );
    expect(removed.removed).toEqual([blockRule]);
    expect(removed.notFound).toEqual(['||missing.example^']);
    expect(removed.rules).toBe(otherRule);
    expect(await worker.readPersistedUserRules()).toBe(otherRule);

    await navigate(host, fixture.adFixtureUrl);
    expect(await evaluateFlag(host, 'fixtureAdLoaded')).toBe(true);
    expect(fixture.requestCount('/ad-script.js')).toBe(1);
  });

  it('user rule set and get normalize line endings, count lines, and preserve order', async () => {
    const { host, worker } = await startSession();
    const normalized = '||a.example^\n||b.example^\n||c.example^';
    const result = parseJsonResult<{
      rules: string;
      count: number;
      persisted: boolean;
      applied: string;
    }>(
      await host.callTool('adguard_set_user_rules', {
        rules: '||a.example^\r\n||b.example^\r||c.example^',
      }),
    );
    expect(result).toEqual({
      rules: normalized,
      count: 3,
      persisted: true,
      applied: 'confirmed',
    });
    expect(await worker.readPersistedUserRules()).toBe(normalized);
    const read = parseJsonResult<{ rules: string; lines: string[] }>(
      await host.callTool('adguard_get_user_rules', {}),
    );
    expect(read.rules).toBe(normalized);
    expect(read.lines).toEqual(['||a.example^', '||b.example^', '||c.example^']);
  });

  it('protection pause and resume changes blocking and reloads the active tab', async () => {
    const { fixture, host, worker } = await startSession();
    const blockRule = '||host.docker.internal^$script';
    parseJsonResult(await host.callTool('adguard_add_user_rules', { rules: [blockRule] }));
    await navigate(host, fixture.adFixtureUrl);
    expect(await evaluateFlag(host, 'fixtureAdLoaded')).toBe(false);
    expect(fixture.requestCount('/ad-script.js')).toBe(0);
    const selected = await host.callTool('browser_tabs', { action: 'select', index: 0 });
    expect(selected.isError).not.toBe(true);

    const paused = parseJsonResult<Record<string, unknown>>(
      await host.callTool('adguard_set_protection', { enabled: false }),
    );
    expect(paused).toEqual({
      protectionEnabled: false,
      persisted: true,
      applied: 'unverified',
      note: 'AdGuard reloads the active tab.',
    });
    const pausedStorage = await worker.readExtensionStorage(['adguard-settings']);
    expect(readAdguardSettings(pausedStorage)['adguard-disabled']).toBe(true);
    await waitForFlag(host, 'fixtureAdLoaded', true);
    expect(fixture.requestCount('/ad-script.js')).toBe(1);

    const resumed = parseJsonResult<Record<string, unknown>>(
      await host.callTool('adguard_set_protection', { enabled: true }),
    );
    expect(resumed).toEqual({
      protectionEnabled: true,
      persisted: true,
      applied: 'unverified',
      note: 'AdGuard reloads the active tab.',
    });
    const resumedStorage = await worker.readExtensionStorage(['adguard-settings']);
    expect(readAdguardSettings(resumedStorage)['adguard-disabled']).toBe(false);
    await waitForFlag(host, 'fixtureAdLoaded', false);
    expect(fixture.requestCount('/ad-script.js')).toBe(1);
  });

  it('built-in filter disable and enable in an untouched group blocks and unblocks a real fixture request', async () => {
    const { fixture, host, worker } = await startSession({
      addHosts: ['doubleclick.net:host-gateway'],
    });
    const filtersResult = parseJsonResult<{
      filters: Array<{
        id: number;
        name: string;
        group: { id: number; name: string; enabled: boolean; touched: boolean };
        enabled: boolean;
        installed: boolean;
        custom: boolean;
      }>;
    }>(await host.callTool('adguard_get_filters', {}));
    const english = filtersResult.filters.find((entry) => entry.id === 2);
    expect(english).toBeDefined();
    expect(english?.group.enabled).toBe(true);
    expect(english?.enabled).toBe(true);

    await navigate(host, fixture.builtinAdFixtureUrl);
    expect(await evaluateFlag(host, 'builtinAdLoaded')).toBe(false);
    expect(fixture.requestCount('/tag/js/gpt.js')).toBe(0);

    const disabled = parseJsonResult<{
      filterId: number;
      enabled: boolean;
      persisted: boolean;
    }>(await host.callTool('adguard_set_filter_enabled', { filterId: 2, enabled: false }));
    expect(disabled.filterId).toBe(2);
    expect(disabled.enabled).toBe(false);
    expect(disabled.persisted).toBe(true);
    const disabledStorage = await worker.readExtensionStorage(['adguard-settings']);
    const disabledStates = parseJsonField<Record<string, { enabled: boolean }>>(
      readAdguardSettings(disabledStorage),
      'filters-state',
      {},
    );
    expect(disabledStates['2']?.enabled).toBe(false);

    await navigate(host, fixture.builtinAdFixtureUrl);
    expect(await evaluateFlag(host, 'builtinAdLoaded')).toBe(true);
    expect(fixture.requestCount('/tag/js/gpt.js')).toBe(1);

    const enabled = parseJsonResult<{
      filterId: number;
      enabled: boolean;
      persisted: boolean;
    }>(await host.callTool('adguard_set_filter_enabled', { filterId: 2, enabled: true }));
    expect(enabled.filterId).toBe(2);
    expect(enabled.enabled).toBe(true);
    expect(enabled.persisted).toBe(true);
    const enabledStorage = await worker.readExtensionStorage(['adguard-settings']);
    const enabledStates = parseJsonField<Record<string, { enabled: boolean }>>(
      readAdguardSettings(enabledStorage),
      'filters-state',
      {},
    );
    expect(enabledStates['2']?.enabled).toBe(true);

    await navigate(host, fixture.builtinAdFixtureUrl);
    expect(await evaluateFlag(host, 'builtinAdLoaded')).toBe(false);
    expect(fixture.requestCount('/tag/js/gpt.js')).toBe(1);
  });

  it('built-in filter enable in touched disabled group enables group and filter and blocks real fixture request', async () => {
    const { fixture, host, worker } = await startSession({
      addHosts: ['doubleclick.net:host-gateway'],
    });
    const filtersResult = parseJsonResult<{
      filters: Array<{
        id: number;
        group: { id: number; enabled: boolean; touched: boolean };
        enabled: boolean;
      }>;
    }>(await host.callTool('adguard_get_filters', {}));
    const english = filtersResult.filters.find((entry) => entry.id === 2);
    expect(english).toBeDefined();
    const groupId = english!.group.id;

    parseJsonResult(
      await host.callTool('adguard_set_filter_enabled', { filterId: 2, enabled: false }),
    );
    await worker.sendExtensionControl('disableFiltersGroup', { groupId });

    const deadline = Date.now() + 10_000;
    let disabledStorage: Record<string, unknown> = {};
    for (;;) {
      disabledStorage = await worker.readExtensionStorage(['adguard-settings']);
      const settings = readAdguardSettings(disabledStorage);
      const groups = parseJsonField<Record<string, { enabled: boolean; touched: boolean }>>(
        settings,
        'groups-state',
        {},
      );
      const filters = parseJsonField<Record<string, { enabled: boolean }>>(
        settings,
        'filters-state',
        {},
      );
      if (
        groups[String(groupId)]?.enabled === false &&
        groups[String(groupId)]?.touched === true &&
        filters['2']?.enabled === false
      ) {
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error('Group was not disabled in extension storage: ' + JSON.stringify(settings));
      }
      await delay(100);
    }
    const disabledSettings = readAdguardSettings(disabledStorage);
    expect(
      parseJsonField<Record<string, { enabled: boolean; touched: boolean }>>(
        disabledSettings,
        'groups-state',
        {},
      )[String(groupId)],
    ).toEqual({ enabled: false, touched: true });
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(disabledSettings, 'filters-state', {})[
        '2'
      ]?.enabled,
    ).toBe(false);

    await navigate(host, fixture.builtinAdFixtureUrl);
    expect(await evaluateFlag(host, 'builtinAdLoaded')).toBe(true);
    expect(fixture.requestCount('/tag/js/gpt.js')).toBe(1);

    const enabled = parseJsonResult<{
      filterId: number;
      enabled: boolean;
      persisted: boolean;
      applied: string;
      group: { id: number; enabled: boolean; touched: boolean } | null;
    }>(await host.callTool('adguard_set_filter_enabled', { filterId: 2, enabled: true }));
    expect(enabled.applied).toBe('confirmed');
    expect(enabled.group?.id).toBe(groupId);
    expect(enabled.group?.enabled).toBe(true);
    expect(enabled.group?.touched).toBe(true);
    const enabledStorage = await worker.readExtensionStorage(['adguard-settings']);
    const enabledSettings = readAdguardSettings(enabledStorage);
    expect(
      parseJsonField<Record<string, { enabled: boolean; touched: boolean }>>(
        enabledSettings,
        'groups-state',
        {},
      )[String(groupId)],
    ).toEqual({ enabled: true, touched: true });
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(enabledSettings, 'filters-state', {})[
        '2'
      ]?.enabled,
    ).toBe(true);

    await navigate(host, fixture.builtinAdFixtureUrl);
    expect(await evaluateFlag(host, 'builtinAdLoaded')).toBe(false);
    expect(fixture.requestCount('/tag/js/gpt.js')).toBe(1);
  });

  it('custom filter add blocks a request, duplicate URL conflicts with existing id, and remove unblocks', async () => {
    const { fixture, host, worker } = await startSession({ filterDelayMs: 250 });
    const url = fixture.filterUrl('/filters/slow-script.txt');
    const added = parseJsonResult<{
      filterId: number;
      name: string;
      url: string;
      trusted: boolean;
      enabled: boolean;
      persisted: boolean;
      applied: string;
    }>(
      await host.callTool('adguard_add_custom_filter', {
        url,
        name: 'Fixture Filter',
        trusted: true,
      }),
    );
    expect(added.filterId).toBeGreaterThanOrEqual(1000);
    expect(added.name).toBe('Fixture Filter');
    expect(added.url).toBe(url);
    expect(added.trusted).toBe(true);
    expect(added.enabled).toBe(true);
    expect(added.persisted).toBe(true);
    expect(added.applied).toBe('confirmed');

    const addStorage = await worker.readExtensionStorage(['adguard-settings']);
    const addSettings = readAdguardSettings(addStorage);
    const customFilters = parseJsonField<
      Array<{ filterId: number; customUrl: string; trusted: boolean; name: string }>
    >(addSettings, 'custom-filters', []);
    expect(customFilters).toHaveLength(1);
    expect(customFilters[0]).toMatchObject({
      filterId: added.filterId,
      customUrl: url,
      trusted: true,
      name: 'Fixture Filter',
    });
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(addSettings, 'filters-state', {})[
        String(added.filterId)
      ]?.enabled,
    ).toBe(true);

    await navigate(host, fixture.adFixtureUrl);
    expect(await evaluateFlag(host, 'fixtureAdLoaded')).toBe(false);
    expect(fixture.requestCount('/ad-script.js')).toBe(0);

    const duplicateText = expectToolError(
      await host.callTool('adguard_add_custom_filter', { url, name: 'Duplicate' }),
      '[conflict]',
    );
    expect(duplicateText).toContain(String(added.filterId));
    const duplicateStorage = await worker.readExtensionStorage(['adguard-settings']);
    expect(
      parseJsonField<unknown[]>(readAdguardSettings(duplicateStorage), 'custom-filters', []),
    ).toHaveLength(1);

    const removed = parseJsonResult<{
      filterId: number;
      removed: boolean;
      persisted: boolean;
      applied: string;
    }>(await host.callTool('adguard_remove_custom_filter', { filterId: added.filterId }));
    expect(removed).toEqual({
      filterId: added.filterId,
      removed: true,
      persisted: true,
      applied: 'confirmed',
    });
    const removeStorage = await worker.readExtensionStorage(['adguard-settings']);
    const removeSettings = readAdguardSettings(removeStorage);
    expect(
      parseJsonField<Array<{ filterId: number }>>(removeSettings, 'custom-filters', []).some(
        (entry) => entry.filterId === added.filterId,
      ),
    ).toBe(false);
    const remainingStates = parseJsonField<Record<string, unknown>>(
      removeSettings,
      'filters-state',
      {},
    );
    expect(Object.prototype.hasOwnProperty.call(remainingStates, String(added.filterId))).toBe(
      false,
    );

    await navigate(host, fixture.adFixtureUrl);
    expect(await evaluateFlag(host, 'fixtureAdLoaded')).toBe(true);
    expect(fixture.requestCount('/ad-script.js')).toBe(1);

    expectToolError(
      await host.callTool('adguard_remove_custom_filter', { filterId: 2 }),
      '[invalid_input]',
    );
    expectToolError(
      await host.callTool('adguard_remove_custom_filter', { filterId: 999999 }),
      '[not_found]',
    );
  });

  it('allowlist replacement normalizes entries, allows the fixture host, and restores filtering', async () => {
    const { fixture, host, worker } = await startSession();
    parseJsonResult(
      await host.callTool('adguard_add_user_rules', {
        rules: ['||host.docker.internal^$script'],
      }),
    );
    await navigateUntilFlag(host, fixture.adFixtureUrl, 'fixtureAdLoaded', false);
    expect(fixture.requestCount('/ad-script.js')).toBe(0);

    const setAllowlist = parseJsonResult<{
      mode: string;
      domains: string[];
      content: string;
      persisted: boolean;
      applied: string;
    }>(
      await host.callTool('adguard_set_allowlist', {
        domains: ['  host.docker.internal  '],
      }),
    );
    expect(setAllowlist).toEqual({
      mode: 'allowlist',
      domains: ['host.docker.internal'],
      content: 'host.docker.internal',
      persisted: true,
      applied: 'confirmed',
    });
    const readAllowlist = parseJsonResult<{
      mode: string;
      domains: string[];
      content: string;
    }>(await host.callTool('adguard_get_allowlist', {}));
    expect(readAllowlist).toEqual({
      mode: 'allowlist',
      domains: ['host.docker.internal'],
      content: 'host.docker.internal',
    });
    const allowStorage = await worker.readExtensionStorage(['adguard-settings']);
    const activeDomains = parseJsonField<string[]>(
      readAdguardSettings(allowStorage),
      'allowlist-domains',
      [],
    );
    expect(activeDomains).toEqual(readAllowlist.domains);

    await navigateUntilFlag(host, fixture.adFixtureUrl, 'fixtureAdLoaded', true);
    expect(fixture.requestCount('/ad-script.js')).toBe(1);

    const replaced = parseJsonResult<{
      mode: string;
      domains: string[];
      content: string;
    }>(
      await host.callTool('adguard_set_allowlist', {
        domains: ['example.com'],
      }),
    );
    expect(replaced.domains).toEqual(['example.com']);
    const replacedStorage = await worker.readExtensionStorage(['adguard-settings']);
    const replacedDomains = parseJsonField<string[]>(
      readAdguardSettings(replacedStorage),
      'allowlist-domains',
      [],
    );
    expect(replacedDomains).toEqual(['example.com']);

    await navigateUntilFlag(host, fixture.adFixtureUrl, 'fixtureAdLoaded', false);
    expect(fixture.requestCount('/ad-script.js')).toBe(1);
  });

  it('reset extension restores full documented state, default filters, and verified storage defaults', async () => {
    const { fixture, host, worker } = await startSession({ filterDelayMs: 100 });
    parseJsonResult(
      await host.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    parseJsonResult(
      await host.callTool('adguard_add_user_rules', {
        rules: ['||example.org^'],
      }),
    );
    parseJsonResult(
      await host.callTool('adguard_set_allowlist', {
        domains: ['example.com'],
      }),
    );
    const customUrl = fixture.filterUrl('/filters/block-script.txt');
    const custom = parseJsonResult<{ filterId: number }>(
      await host.callTool('adguard_add_custom_filter', {
        url: customUrl,
        name: 'Seeded Filter',
        trusted: false,
      }),
    );
    parseJsonResult(
      await host.callTool('adguard_set_filter_enabled', {
        filterId: 2,
        enabled: false,
      }),
    );
    const trustedDocuments = JSON.stringify([
      { domain: 'example.com', expires: Date.now() + 600_000 },
    ]);
    await worker.writeExtensionStorage({
      'trusted-documents': trustedDocuments,
      'annoyances-consent': JSON.stringify([2]),
    });

    const seededStorage = await worker.readExtensionStorage([
      'adguard-settings',
      'trusted-documents',
      'annoyances-consent',
    ]);
    const seededSettings = readAdguardSettings(seededStorage);
    expect(seededSettings['disable-show-page-statistic']).toBe(true);
    expect(await worker.readPersistedUserRules()).toBe('||example.org^');
    expect(parseJsonField<string[]>(seededSettings, 'allowlist-domains', [])).toEqual([
      'example.com',
    ]);
    expect(
      parseJsonField<Array<{ filterId: number }>>(seededSettings, 'custom-filters', []).some(
        (entry) => entry.filterId === custom.filterId,
      ),
    ).toBe(true);
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(seededSettings, 'filters-state', {})['2']
        ?.enabled,
    ).toBe(false);
    expect(seededStorage['trusted-documents']).toBe(trustedDocuments);
    expect(seededStorage['annoyances-consent']).toBe(JSON.stringify([2]));

    const reset = parseJsonResult<Record<string, unknown>>(
      await host.callTool('adguard_reset_extension', {}),
    );
    expect(reset).toEqual({ reset: true, persisted: true, applied: 'confirmed' });

    const storage = await worker.readExtensionStorage([
      'adguard-settings',
      'trusted-documents',
      'annoyances-consent',
    ]);
    const settings = readAdguardSettings(storage);
    for (const key of SETTING_KEYS) {
      expect(settings[key]).toBe(SETTING_DEFAULTS[key]);
    }
    expect(parseJsonField<string[]>(settings, 'allowlist-domains', ['missing'])).toEqual([]);
    expect(parseJsonField<string[]>(settings, 'block-list-domains', ['missing'])).toEqual([]);
    expect(settings['default-allowlist-mode']).toBe(true);
    expect(
      parseJsonField<Array<{ filterId: number }>>(settings, 'custom-filters', []).filter(
        (entry) => entry.filterId >= 1000,
      ),
    ).toEqual([]);
    const filterStates = parseJsonField<Record<string, { enabled: boolean }>>(
      settings,
      'filters-state',
      {},
    );
    expect(
      Object.keys(filterStates).filter(
        (key) => Number.isFinite(Number(key)) && Number(key) >= 1000,
      ),
    ).toEqual([]);
    expect(JSON.parse(String(storage['trusted-documents']))).toEqual([]);
    expect(JSON.parse(String(storage['annoyances-consent']))).toEqual([]);
    expect(await worker.readPersistedUserRules()).toBe('');
    const allowlist = parseJsonResult<{ domains: string[]; content: string }>(
      await host.callTool('adguard_get_allowlist', {}),
    );
    expect(allowlist.domains).toEqual([]);
    expect(allowlist.content).toBe('');

    const filtersResult = parseJsonResult<{
      filters: Array<{
        id: number;
        enabled: boolean;
        installed: boolean;
        group: { id: number; enabled: boolean; touched: boolean };
      }>;
    }>(await host.callTool('adguard_get_filters', {}));
    const groupStates = parseJsonField<Record<string, { enabled: boolean; touched: boolean }>>(
      settings,
      'groups-state',
      {},
    );
    for (const filter of filtersResult.filters) {
      const persistedFilter = filterStates[String(filter.id)];
      expect(persistedFilter).toBeDefined();
      expect(persistedFilter!.enabled).toBe(filter.enabled);
      expect((persistedFilter as { installed?: boolean }).installed).toBe(filter.installed);
      const persistedGroup = groupStates[String(filter.group.id)];
      expect(persistedGroup).toBeDefined();
      expect(persistedGroup!.enabled).toBe(filter.group.enabled);
      expect(persistedGroup!.touched).toBe(filter.group.touched);
    }

    const metadata = parseFiltersMetadata(storage);
    expect(metadata).toBeDefined();
    const locale = await worker.getLocale();
    const suitableIds = languageSuitableFilterIds(metadata!.filters, locale);
    const requiredIds = Array.from(new Set([2, 10, ...suitableIds]));
    for (const filterId of requiredIds) {
      const filter = filtersResult.filters.find((entry) => entry.id === filterId);
      expect(filter, 'expected default filter ' + String(filterId) + ' to exist').toBeDefined();
      expect(filter!.enabled).toBe(true);
      expect(filterStates[String(filterId)]?.enabled).toBe(true);
    }
  });

  it('every accepted mutation returns only after matching persisted storage matches', async () => {
    const { fixture, host, worker } = await startSession();
    parseJsonResult(
      await host.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    const settingStorage = await worker.readExtensionStorage(['adguard-settings']);
    expect(readAdguardSettings(settingStorage)['disable-show-page-statistic']).toBe(true);

    parseJsonResult(await host.callTool('adguard_set_protection', { enabled: false }));
    const protectionStorage = await worker.readExtensionStorage(['adguard-settings']);
    expect(readAdguardSettings(protectionStorage)['adguard-disabled']).toBe(true);
    parseJsonResult(await host.callTool('adguard_set_protection', { enabled: true }));
    const protectionResumed = await worker.readExtensionStorage(['adguard-settings']);
    expect(readAdguardSettings(protectionResumed)['adguard-disabled']).toBe(false);

    const filtersResult = parseJsonResult<{
      filters: Array<{ id: number; group: { id: number } }>;
    }>(await host.callTool('adguard_get_filters', {}));
    const english = filtersResult.filters.find((entry) => entry.id === 2);
    expect(english).toBeDefined();
    parseJsonResult(
      await host.callTool('adguard_set_filter_enabled', { filterId: 2, enabled: false }),
    );
    const filterDisabledStorage = await worker.readExtensionStorage(['adguard-settings']);
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(
        readAdguardSettings(filterDisabledStorage),
        'filters-state',
        {},
      )['2']?.enabled,
    ).toBe(false);
    parseJsonResult(
      await host.callTool('adguard_set_filter_enabled', { filterId: 2, enabled: true }),
    );
    const filterEnabledStorage = await worker.readExtensionStorage(['adguard-settings']);
    const filterEnabledSettings = readAdguardSettings(filterEnabledStorage);
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(
        filterEnabledSettings,
        'filters-state',
        {},
      )['2']?.enabled,
    ).toBe(true);
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(
        filterEnabledSettings,
        'groups-state',
        {},
      )[String(english!.group.id)]?.enabled,
    ).toBe(true);

    const customUrl = fixture.filterUrl('/filters/block-script.txt');
    const custom = parseJsonResult<{ filterId: number }>(
      await host.callTool('adguard_add_custom_filter', {
        url: customUrl,
        name: 'Durable Filter',
      }),
    );
    const customAddedStorage = await worker.readExtensionStorage(['adguard-settings']);
    const customAddedSettings = readAdguardSettings(customAddedStorage);
    expect(
      parseJsonField<Array<{ filterId: number; customUrl: string }>>(
        customAddedSettings,
        'custom-filters',
        [],
      ).some((entry) => entry.filterId === custom.filterId && entry.customUrl === customUrl),
    ).toBe(true);
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(
        customAddedSettings,
        'filters-state',
        {},
      )[String(custom.filterId)]?.enabled,
    ).toBe(true);
    parseJsonResult(
      await host.callTool('adguard_remove_custom_filter', { filterId: custom.filterId }),
    );
    const customRemovedStorage = await worker.readExtensionStorage(['adguard-settings']);
    const customRemovedSettings = readAdguardSettings(customRemovedStorage);
    expect(
      parseJsonField<Array<{ filterId: number }>>(customRemovedSettings, 'custom-filters', []).some(
        (entry) => entry.filterId === custom.filterId,
      ),
    ).toBe(false);
    expect(
      Object.prototype.hasOwnProperty.call(
        parseJsonField<Record<string, unknown>>(customRemovedSettings, 'filters-state', {}),
        String(custom.filterId),
      ),
    ).toBe(false);

    const rule = '||example.org^';
    parseJsonResult(await host.callTool('adguard_add_user_rules', { rules: [rule] }));
    expect(await worker.readPersistedUserRules()).toBe(rule);
    parseJsonResult(await host.callTool('adguard_remove_user_rules', { rules: [rule] }));
    expect(await worker.readPersistedUserRules()).toBe('');

    parseJsonResult(
      await host.callTool('adguard_set_allowlist', { domains: ['host.docker.internal'] }),
    );
    const allowStorage = await worker.readExtensionStorage(['adguard-settings']);
    expect(
      parseJsonField<string[]>(readAdguardSettings(allowStorage), 'allowlist-domains', []),
    ).toEqual(['host.docker.internal']);

    parseJsonResult(await host.callTool('adguard_reset_extension', {}));
    const resetStorage = await worker.readExtensionStorage([
      'adguard-settings',
      'trusted-documents',
      'annoyances-consent',
    ]);
    const resetSettings = readAdguardSettings(resetStorage);
    for (const key of SETTING_KEYS) {
      expect(resetSettings[key]).toBe(SETTING_DEFAULTS[key]);
    }
    expect(parseJsonField<string[]>(resetSettings, 'allowlist-domains', ['missing'])).toEqual([]);
    expect(parseJsonField<string[]>(resetSettings, 'block-list-domains', ['missing'])).toEqual([]);
    expect(resetSettings['default-allowlist-mode']).toBe(true);
    expect(JSON.parse(String(resetStorage['trusted-documents']))).toEqual([]);
    expect(JSON.parse(String(resetStorage['annoyances-consent']))).toEqual([]);
  });
});
