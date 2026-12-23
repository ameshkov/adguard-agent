import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION, type ToolResult } from '../../src/shared/types.js';
import type { BrowserManager } from '../../src/worker/browser.js';
import type { ExtensionBridge } from '../../src/worker/adguard/bridge.js';
import { createWorkerToolCore } from '../../src/worker/main.js';
import { containerNameFor, volumeNameFor } from '../../src/host/session.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/page-server.js';
import {
  containerAutoRemove,
  inspectContainerByNameOrId,
  killContainer,
  listManagedContainers,
  readContainerLogs,
  removeContainer,
  removeVolume,
  runVolumeNode,
  volumeExists,
  waitForContainerRemoved,
} from './helpers/docker.js';
import {
  closePortForwarders,
  runCliCommand,
  startMcpHost,
  waitForWorkerClosing,
  type HostHandle,
} from './helpers/mcp-host.js';
import {
  startFaultWorkerContainer,
  startRawWorkerContainer,
  startRealExtensionWorker,
} from './helpers/worker-harness.js';

const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hosts: HostHandle[] = [];
const sessionNames = new Set<string>();
const extraContainerIds = new Set<string>();
const workspaces: string[] = [];
const fixtures: FixtureServer[] = [];
const volumes = new Set<string>();
let navigationCounter = 0;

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

function trackVolume(workspace: string, sessionName: string): string {
  const volume = volumeNameFor(workspace, sessionName);
  volumes.add(volume);
  return volume;
}

async function spawnHost(options: Parameters<typeof startMcpHost>[0]): Promise<HostHandle> {
  const host = await startMcpHost(options);
  hosts.push(host);
  return host;
}

async function newFixture(
  options?: Parameters<typeof startFixtureServer>[0],
): Promise<FixtureServer> {
  const fixture = await startFixtureServer(options);
  fixtures.push(fixture);
  return fixture;
}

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

function hostUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 501;
}

function hostGid(): number {
  return typeof process.getgid === 'function' ? process.getgid() : 20;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await delay(100);
  }
}

async function navigate(host: HostHandle, url: string): Promise<void> {
  navigationCounter += 1;
  const separator = url.includes('?') ? '&' : '?';
  const result = await host.callTool('browser_navigate', {
    url: url + separator + 'nav=' + String(navigationCounter),
  });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
}

async function evaluateFlag(host: HostHandle, flag: string): Promise<boolean> {
  const result = await host.callTool('browser_evaluate', {
    function: '() => document.documentElement.dataset[' + JSON.stringify(flag) + '] === "true"',
    format: 'json',
  });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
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
  let lastValue: boolean | undefined;
  for (;;) {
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
          '; last value=' +
          String(lastValue),
      );
    }
    await delay(200);
  }
}

async function closeWithBrowserClose(host: HostHandle, sessionName: string): Promise<void> {
  const result = await host.callTool('browser_close', {});
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  await waitFor(async () => (await listManagedContainers(sessionName)).length === 0, 30_000);
  await host.close().catch(() => undefined);
}

function writeVolumeScript(filePath: string, contentValue: string): string {
  return (
    "const fs = require('fs'); const path = require('path');" +
    ' const target = ' +
    JSON.stringify(filePath) +
    '; fs.mkdirSync(path.dirname(target), { recursive: true });' +
    ' fs.writeFileSync(target, ' +
    JSON.stringify(contentValue) +
    ", 'utf8');"
  );
}

describe('acceptance', () => {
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
    for (const containerId of extraContainerIds) {
      await removeContainer(containerId).catch(() => undefined);
    }
    extraContainerIds.clear();
    for (const volume of volumes) {
      await removeVolume(volume).catch(() => undefined);
    }
    volumes.clear();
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

  it('built command exposes the complete Playwright and AdGuard contract while hiding unsafe and WebMCP tools', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName, entrypoint: 'bin' });
    expect(await listManagedContainers(sessionName)).toEqual([]);
    const tools = await host.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names.filter((name) => name.startsWith('adguard_')).sort()).toEqual(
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
    for (const expectedBrowserTool of [
      'browser_navigate',
      'browser_click',
      'browser_type',
      'browser_snapshot',
      'browser_take_screenshot',
      'browser_evaluate',
      'browser_file_upload',
      'browser_tabs',
      'browser_wait_for',
      'browser_press_key',
      'browser_console_messages',
      'browser_network_requests',
      'browser_resize',
      'browser_handle_dialog',
      'browser_select_option',
      'browser_hover',
    ]) {
      expect(names).toContain(expectedBrowserTool);
    }
    expect(names).not.toContain('browser_run_code_unsafe');
    expect(names.filter((name) => name.startsWith('webmcp_'))).toEqual([]);
    for (const hiddenName of ['browser_run_code_unsafe', 'webmcp_submit']) {
      const result = await host.callTool(hiddenName, {});
      const text = expectToolError(result, '[invalid_input]');
      expect(text).toContain(hiddenName);
    }
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    expect(containers[0]!.running).toBe(true);
    const lines = host.stdoutLines.filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const message = JSON.parse(line) as { jsonrpc?: string };
      expect(message.jsonrpc).toBe('2.0');
    }
  }, 120_000);

  it('one container starts, a second host attaches, and concurrent calls serialize without corruption', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host1 = await spawnHost({ workspace, sessionName });
    const first = await host1.callTool('adguard_status', {});
    expect(first.isError, JSON.stringify(first)).not.toBe(true);
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const containerId = containers[0]!.id;
    expect(await containerAutoRemove(containerId)).toBe(true);

    const host2 = await spawnHost({ workspace, sessionName });
    const attached = await host2.listTools();
    expect(attached.some((tool) => tool.name === 'adguard_status')).toBe(true);
    expect((await listManagedContainers(sessionName)).map((container) => container.id)).toEqual([
      containerId,
    ]);

    const rule1 = '||acceptance-concurrent-one.example^';
    const rule2 = '||acceptance-concurrent-two.example^';
    const [result1, result2] = await Promise.all([
      host1.callTool('adguard_add_user_rules', { rules: [rule1] }),
      host2.callTool('adguard_add_user_rules', { rules: [rule2] }),
    ]);
    expect(parseJsonResult<{ added: string[] }>(result1).added).toEqual([rule1]);
    expect(parseJsonResult<{ added: string[] }>(result2).added).toEqual([rule2]);
    const rules = parseJsonResult<{ lines: string[]; rules: string }>(
      await host1.callTool('adguard_get_user_rules', {}),
    );
    expect(rules.lines).toEqual(expect.arrayContaining([rule1, rule2]));
    expect(rules.rules).toContain(rule1);
    expect(rules.rules).toContain(rule2);
    const after = await listManagedContainers(sessionName);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(containerId);
    expect(after[0]!.running).toBe(true);
  }, 180_000);

  it('user rule changes blocking on page load and survives immediate close in a persistent session', async () => {
    const fixture = await newFixture();
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const addHosts = ['host.docker.internal:host-gateway'];
    const host1 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    const rule = '||host.docker.internal^$script';
    const added = parseJsonResult<{ added: string[]; persisted: boolean; applied: string }>(
      await host1.callTool('adguard_add_user_rules', { rules: [rule] }),
    );
    expect(added.added).toEqual([rule]);
    expect(added.persisted).toBe(true);
    expect(added.applied).toBe('confirmed');
    await navigate(host1, fixture.adFixtureUrl);
    expect(await evaluateFlag(host1, 'fixtureAdLoaded')).toBe(false);
    expect(fixture.requestCount('/ad-script.js')).toBe(0);

    const removed = parseJsonResult<{ removed: string[] }>(
      await host1.callTool('adguard_remove_user_rules', { rules: [rule] }),
    );
    expect(removed.removed).toEqual([rule]);
    await navigate(host1, fixture.adFixtureUrl);
    await waitForFlag(host1, 'fixtureAdLoaded', true);
    expect(fixture.requestCount('/ad-script.js')).toBe(1);

    parseJsonResult(await host1.callTool('adguard_add_user_rules', { rules: [rule] }));
    await closeWithBrowserClose(host1, sessionName);

    const host2 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    const persisted = parseJsonResult<{ rules: string }>(
      await host2.callTool('adguard_get_user_rules', {}),
    );
    expect(persisted.rules).toContain(rule);
    const countBefore = fixture.requestCount('/ad-script.js');
    await navigate(host2, fixture.adFixtureUrl);
    expect(await evaluateFlag(host2, 'fixtureAdLoaded')).toBe(false);
    expect(fixture.requestCount('/ad-script.js')).toBe(countBefore);
    await closeWithBrowserClose(host2, sessionName);
  }, 240_000);

  it('AdGuard tools validate input, report applied status, and persist each mutation class', async () => {
    const fixture = await newFixture({ filterDelayMs: 100 });
    const addHosts = ['host.docker.internal:host-gateway'];

    const validationWorkspace = newWorkspace();
    const validationSession = newSessionName();
    const validationWorker = await startRealExtensionWorker({
      workspace: validationWorkspace,
      sessionName: validationSession,
      addHosts,
    });
    const validationHost = await spawnHost({
      workspace: validationWorkspace,
      sessionName: validationSession,
      addHosts,
    });

    const storageBefore = await validationWorker.readExtensionStorage();
    for (const invalidCall of [
      { name: 'adguard_set_setting', args: { key: 'filters-state', value: '{}' } },
      { name: 'adguard_add_custom_filter', args: { url: 'ftp://example.com/filter.txt' } },
      { name: 'adguard_set_allowlist', args: { domains: ['   '] } },
      {
        name: 'adguard_add_user_rules',
        args: { rules: ['||a.example^', '||b.example^\n||c.example^'] },
      },
      { name: 'adguard_set_filter_enabled', args: { filterId: 0, enabled: true } },
    ]) {
      const result = await validationHost.callTool(invalidCall.name, invalidCall.args);
      expectToolError(result, '[invalid_input]');
    }
    expect(await validationWorker.readExtensionStorage()).toEqual(storageBefore);

    const customUrl = fixture.filterUrl('/filters/block-script.txt');
    const addedFilter = parseJsonResult<{
      filterId: number;
      name: string;
      url: string;
      trusted: boolean;
      enabled: boolean;
      persisted: boolean;
      applied: string;
    }>(
      await validationHost.callTool('adguard_add_custom_filter', {
        url: customUrl,
        name: 'Acceptance Filter',
        trusted: false,
      }),
    );
    expect(addedFilter.filterId).toBeGreaterThanOrEqual(1000);
    expect(addedFilter.enabled).toBe(true);
    expect(addedFilter.persisted).toBe(true);
    expect(addedFilter.applied).toBe('confirmed');
    const duplicateText = expectToolError(
      await validationHost.callTool('adguard_add_custom_filter', {
        url: customUrl,
        name: 'Duplicate Acceptance Filter',
      }),
      '[conflict]',
    );
    expect(duplicateText).toContain(String(addedFilter.filterId));
    const afterConflict = parseJsonResult<{
      filters: Array<{ id: number; custom: boolean; url?: string }>;
    }>(await validationHost.callTool('adguard_get_filters', {}));
    expect(
      afterConflict.filters.filter((entry) => entry.custom && entry.url === customUrl),
    ).toHaveLength(1);

    const changedSetting = parseJsonResult<{
      key: string;
      value: boolean;
      persisted: boolean;
      applied: string;
    }>(
      await validationHost.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    expect(changedSetting).toEqual({
      key: 'disable-show-page-statistic',
      value: true,
      persisted: true,
      applied: 'unverified',
    });
    const paused = parseJsonResult<Record<string, unknown>>(
      await validationHost.callTool('adguard_set_protection', { enabled: false }),
    );
    expect(paused).toEqual({
      protectionEnabled: false,
      persisted: true,
      applied: 'unverified',
      note: 'AdGuard reloads the active tab.',
    });

    const filtersBefore = parseJsonResult<{
      filters: Array<{ id: number; group: { id: number; enabled: boolean; touched: boolean } }>;
    }>(await validationHost.callTool('adguard_get_filters', {}));
    const englishFilter = filtersBefore.filters.find((entry) => entry.id === 2);
    expect(englishFilter).toBeDefined();
    const groupId = englishFilter!.group.id;
    const disabledFilter = parseJsonResult<{
      filterId: number;
      enabled: boolean;
      persisted: boolean;
      applied: string;
    }>(
      await validationHost.callTool('adguard_set_filter_enabled', {
        filterId: 2,
        enabled: false,
      }),
    );
    expect(disabledFilter.enabled).toBe(false);
    expect(disabledFilter.persisted).toBe(true);
    await validationWorker.sendExtensionControl('disableFiltersGroup', { groupId });
    await waitFor(async () => {
      const storage = await validationWorker.readExtensionStorage(['adguard-settings']);
      const settings = storage['adguard-settings'] as Record<string, unknown> | undefined;
      const groupsRaw = settings?.['groups-state'];
      const filtersRaw = settings?.['filters-state'];
      if (typeof groupsRaw !== 'string' || typeof filtersRaw !== 'string') {
        return false;
      }
      const groups = JSON.parse(groupsRaw) as Record<
        string,
        { enabled: boolean; touched: boolean }
      >;
      const filterStates = JSON.parse(filtersRaw) as Record<string, { enabled: boolean }>;
      return (
        groups[String(groupId)]?.enabled === false &&
        groups[String(groupId)]?.touched === true &&
        filterStates['2']?.enabled === false
      );
    }, 10_000);
    const enabledFilter = parseJsonResult<{
      filterId: number;
      enabled: boolean;
      persisted: boolean;
      applied: string;
      group: { id: number; enabled: boolean; touched: boolean } | null;
    }>(
      await validationHost.callTool('adguard_set_filter_enabled', {
        filterId: 2,
        enabled: true,
      }),
    );
    expect(enabledFilter.applied).toBe('confirmed');
    expect(enabledFilter.group?.id).toBe(groupId);
    expect(enabledFilter.group?.enabled).toBe(true);
    expect(enabledFilter.group?.touched).toBe(true);

    const removedFilter = parseJsonResult<{
      filterId: number;
      removed: boolean;
      persisted: boolean;
      applied: string;
    }>(
      await validationHost.callTool('adguard_remove_custom_filter', {
        filterId: addedFilter.filterId,
      }),
    );
    expect(removedFilter).toEqual({
      filterId: addedFilter.filterId,
      removed: true,
      persisted: true,
      applied: 'confirmed',
    });
    const allowlist = parseJsonResult<{
      mode: string;
      domains: string[];
      content: string;
      persisted: boolean;
      applied: string;
    }>(
      await validationHost.callTool('adguard_set_allowlist', {
        domains: ['  host.docker.internal  '],
      }),
    );
    expect(allowlist).toEqual({
      mode: 'allowlist',
      domains: ['host.docker.internal'],
      content: 'host.docker.internal',
      persisted: true,
      applied: 'confirmed',
    });
    const replacedAllowlist = parseJsonResult<{
      mode: string;
      domains: string[];
      content: string;
    }>(
      await validationHost.callTool('adguard_set_allowlist', {
        domains: ['example.com'],
      }),
    );
    expect(replacedAllowlist.domains).toEqual(['example.com']);
    expect(
      parseJsonResult<{ domains: string[] }>(
        await validationHost.callTool('adguard_get_allowlist', {}),
      ),
    ).toMatchObject({ domains: ['example.com'] });
    const addedRule = parseJsonResult<{
      added: string[];
      rules: string;
      persisted: boolean;
      applied: string;
    }>(
      await validationHost.callTool('adguard_add_user_rules', {
        rules: ['||acceptance-validation.example^'],
      }),
    );
    expect(addedRule.added).toEqual(['||acceptance-validation.example^']);
    expect(addedRule.persisted).toBe(true);
    expect(addedRule.applied).toBe('confirmed');
    expect(
      parseJsonResult<{ rules: string }>(
        await validationHost.callTool('adguard_get_user_rules', {}),
      ),
    ).toMatchObject({ rules: '||acceptance-validation.example^' });

    const reset = parseJsonResult<Record<string, unknown>>(
      await validationHost.callTool('adguard_reset_extension', {}),
    );
    expect(reset).toEqual({ reset: true, persisted: true, applied: 'confirmed' });
    const resetSetting = parseJsonResult<{ settings: Record<string, unknown> }>(
      await validationHost.callTool('adguard_get_settings', {
        keys: ['disable-show-page-statistic'],
      }),
    );
    expect(resetSetting.settings['disable-show-page-statistic']).toBe(false);
    expect(
      parseJsonResult<{ rules: string; lines: string[] }>(
        await validationHost.callTool('adguard_get_user_rules', {}),
      ),
    ).toEqual({ rules: '', lines: [] });
    expect(
      parseJsonResult<{ domains: string[]; content: string }>(
        await validationHost.callTool('adguard_get_allowlist', {}),
      ),
    ).toMatchObject({ domains: [], content: '' });
    const resetFilters = parseJsonResult<{
      filters: Array<{ id: number; custom: boolean; url?: string; enabled: boolean }>;
    }>(await validationHost.callTool('adguard_get_filters', {}));
    expect(resetFilters.filters.some((entry) => entry.custom && entry.url === customUrl)).toBe(
      false,
    );
    expect(resetFilters.filters.find((entry) => entry.id === 2)?.enabled).toBe(true);

    await validationHost.close().catch(() => undefined);
    for (const container of await listManagedContainers(validationSession)) {
      await removeContainer(container.id).catch(() => undefined);
    }

    const persistentWorkspace = newWorkspace();
    const persistentSession = newSessionName();
    trackVolume(persistentWorkspace, persistentSession);
    const persistentUrl = fixture.filterUrl('/filters/block-script.txt');
    const persistentRule = '||acceptance-persistent.example^';
    const host1 = await spawnHost({
      workspace: persistentWorkspace,
      sessionName: persistentSession,
      persistent: true,
      addHosts,
    });
    parseJsonResult(
      await host1.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    parseJsonResult(await host1.callTool('adguard_set_protection', { enabled: false }));
    parseJsonResult(
      await host1.callTool('adguard_set_filter_enabled', { filterId: 2, enabled: false }),
    );
    const persistentFilter = parseJsonResult<{ filterId: number }>(
      await host1.callTool('adguard_add_custom_filter', {
        url: persistentUrl,
        name: 'Persistent Acceptance Filter',
      }),
    );
    parseJsonResult(await host1.callTool('adguard_set_allowlist', { domains: ['example.com'] }));
    parseJsonResult(await host1.callTool('adguard_add_user_rules', { rules: [persistentRule] }));
    await closeWithBrowserClose(host1, persistentSession);

    const host2 = await spawnHost({
      workspace: persistentWorkspace,
      sessionName: persistentSession,
      persistent: true,
      addHosts,
    });
    expect(
      parseJsonResult<{ settings: Record<string, unknown> }>(
        await host2.callTool('adguard_get_settings', {
          keys: ['disable-show-page-statistic'],
        }),
      ).settings['disable-show-page-statistic'],
    ).toBe(true);
    expect(
      parseJsonResult<{ protectionEnabled: boolean }>(await host2.callTool('adguard_status', {}))
        .protectionEnabled,
    ).toBe(false);
    const persistedFilters = parseJsonResult<{
      filters: Array<{
        id: number;
        enabled: boolean;
        custom: boolean;
        url?: string;
      }>;
    }>(await host2.callTool('adguard_get_filters', {}));
    expect(persistedFilters.filters.find((entry) => entry.id === 2)?.enabled).toBe(false);
    expect(
      persistedFilters.filters.some(
        (entry) =>
          entry.id === persistentFilter.filterId && entry.custom && entry.url === persistentUrl,
      ),
    ).toBe(true);
    expect(
      parseJsonResult<{ domains: string[] }>(await host2.callTool('adguard_get_allowlist', {}))
        .domains,
    ).toEqual(['example.com']);
    expect(
      parseJsonResult<{ rules: string }>(await host2.callTool('adguard_get_user_rules', {})).rules,
    ).toContain(persistentRule);
    parseJsonResult(
      await host2.callTool('adguard_remove_custom_filter', {
        filterId: persistentFilter.filterId,
      }),
    );
    await closeWithBrowserClose(host2, persistentSession);

    const host3 = await spawnHost({
      workspace: persistentWorkspace,
      sessionName: persistentSession,
      persistent: true,
      addHosts,
    });
    const afterRemoveFilters = parseJsonResult<{
      filters: Array<{ id: number; custom: boolean; url?: string }>;
    }>(await host3.callTool('adguard_get_filters', {}));
    expect(
      afterRemoveFilters.filters.some(
        (entry) => entry.id === persistentFilter.filterId || entry.url === persistentUrl,
      ),
    ).toBe(false);
    parseJsonResult(await host3.callTool('adguard_reset_extension', {}));
    await closeWithBrowserClose(host3, persistentSession);

    const host4 = await spawnHost({
      workspace: persistentWorkspace,
      sessionName: persistentSession,
      persistent: true,
      addHosts,
    });
    expect(
      parseJsonResult<{ settings: Record<string, unknown> }>(
        await host4.callTool('adguard_get_settings', {
          keys: ['disable-show-page-statistic'],
        }),
      ).settings['disable-show-page-statistic'],
    ).toBe(false);
    expect(
      parseJsonResult<{ protectionEnabled: boolean }>(await host4.callTool('adguard_status', {}))
        .protectionEnabled,
    ).toBe(true);
    const resetPersistedFilters = parseJsonResult<{
      filters: Array<{ id: number; custom: boolean; url?: string; enabled: boolean }>;
    }>(await host4.callTool('adguard_get_filters', {}));
    expect(
      resetPersistedFilters.filters.some(
        (entry) => entry.id === persistentFilter.filterId || entry.url === persistentUrl,
      ),
    ).toBe(false);
    expect(resetPersistedFilters.filters.find((entry) => entry.id === 2)?.enabled).toBe(true);
    expect(
      parseJsonResult<{ domains: string[] }>(await host4.callTool('adguard_get_allowlist', {}))
        .domains,
    ).toEqual([]);
    expect(
      parseJsonResult<{ rules: string }>(await host4.callTool('adguard_get_user_rules', {})).rules,
    ).toBe('');
    await closeWithBrowserClose(host4, persistentSession);
  }, 360_000);

  it('browser_close and CLI close remove containers while closing rejects later calls and delete-data removes volumes', async () => {
    const fixture = await newFixture();
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const volume = trackVolume(workspace, sessionName);
    const addHosts = ['host.docker.internal:host-gateway'];
    const host1 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    const host2 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    await host1.listTools();
    await host2.listTools();
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const containerId = containers[0]!.id;

    const listed = await runCliCommand({
      args: ['list', '--workspace', workspace],
      cwd: workspace,
    });
    expect(listed.code).toBe(0);
    expect(listed.stderr).toBe('');
    const lines = listed.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(lines).toContain(sessionName + '\trunning\tadguard-agent-browser:latest\tpersistent');

    await navigate(host2, fixture.url);
    const active = host2.callTool('browser_evaluate', {
      function:
        'async () => { const response = await fetch(' +
        JSON.stringify(fixture.holdUrl) +
        '); return response.status; }',
      format: 'json',
    });
    await waitFor(async () => fixture.requestCount('/hold') >= 1, 60_000);
    const closePromise = host1.callTool('browser_close', {});
    await waitForWorkerClosing(containerNameFor(workspace, sessionName), 30_000);
    const later = await host2.callTool('adguard_status', {});
    expectToolError(later, '[session_closing]');
    fixture.releaseHeldRequest();
    await active.catch(() => undefined);
    const closeResult = await closePromise;
    expect(closeResult.isError, JSON.stringify(closeResult)).not.toBe(true);
    expect(await waitForContainerRemoved(containerId, 30_000)).toBe(true);
    await waitFor(async () => (await listManagedContainers(sessionName)).length === 0, 10_000);

    const missing = await runCliCommand({
      args: ['close', '-s', sessionName, '--workspace', workspace],
      cwd: workspace,
    });
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain(sessionName);
    expect(missing.stderr).toMatch(/not running|not found|missing/i);

    const otherSession = newSessionName();
    const otherHost = await spawnHost({ workspace, sessionName: otherSession });
    await otherHost.listTools();
    const otherContainers = await listManagedContainers(otherSession);
    expect(otherContainers).toHaveLength(1);
    const otherClosed = await runCliCommand({
      args: ['close', '-s', otherSession, '--workspace', workspace],
      cwd: workspace,
    });
    expect(otherClosed.code).toBe(0);
    expect(await waitForContainerRemoved(otherContainers[0]!.id, 30_000)).toBe(true);
    expect(await listManagedContainers(otherSession)).toEqual([]);

    expect(await volumeExists(volume)).toBe(true);
    const deleted = await runCliCommand({
      args: ['delete-data', '-s', sessionName, '--workspace', workspace],
      cwd: workspace,
    });
    expect(deleted.code).toBe(0);
    expect(await volumeExists(volume)).toBe(false);
  }, 300_000);

  it('temporary sessions start clean and persistent sessions restore state after close and restart', async () => {
    const tempWorkspace = newWorkspace();
    const tempSession = newSessionName();
    const tempHost1 = await spawnHost({ workspace: tempWorkspace, sessionName: tempSession });
    parseJsonResult(
      await tempHost1.callTool('adguard_add_user_rules', {
        rules: ['||acceptance-temp.example^'],
      }),
    );
    parseJsonResult(
      await tempHost1.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    await closeWithBrowserClose(tempHost1, tempSession);
    const tempHost2 = await spawnHost({ workspace: tempWorkspace, sessionName: tempSession });
    expect(
      parseJsonResult<{ rules: string }>(await tempHost2.callTool('adguard_get_user_rules', {})),
    ).toMatchObject({ rules: '' });
    expect(
      parseJsonResult<{ settings: Record<string, unknown> }>(
        await tempHost2.callTool('adguard_get_settings', {
          keys: ['disable-show-page-statistic'],
        }),
      ).settings['disable-show-page-statistic'],
    ).toBe(false);
    await closeWithBrowserClose(tempHost2, tempSession);

    const persistentWorkspace = newWorkspace();
    const persistentSession = newSessionName();
    trackVolume(persistentWorkspace, persistentSession);
    const persistentRule = '||acceptance-persistent-restore.example^';
    const persistentHost1 = await spawnHost({
      workspace: persistentWorkspace,
      sessionName: persistentSession,
      persistent: true,
    });
    parseJsonResult(
      await persistentHost1.callTool('adguard_add_user_rules', { rules: [persistentRule] }),
    );
    parseJsonResult(
      await persistentHost1.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    await closeWithBrowserClose(persistentHost1, persistentSession);

    const persistentHost2 = await spawnHost({
      workspace: persistentWorkspace,
      sessionName: persistentSession,
      persistent: true,
    });
    expect(
      parseJsonResult<{ rules: string }>(
        await persistentHost2.callTool('adguard_get_user_rules', {}),
      ).rules,
    ).toContain(persistentRule);
    expect(
      parseJsonResult<{ settings: Record<string, unknown> }>(
        await persistentHost2.callTool('adguard_get_settings', {
          keys: ['disable-show-page-statistic'],
        }),
      ).settings['disable-show-page-statistic'],
    ).toBe(true);
    await closeWithBrowserClose(persistentHost2, persistentSession);
  }, 300_000);

  it('incompatible profile versions, corrupt metadata, and owner changes are refused while delete-data recovers', async () => {
    const workspace = newWorkspace();
    const readMetaScript =
      "const fs = require('fs'); process.stdout.write(fs.readFileSync('/data/meta.json', 'utf8'));";

    const higherSession = newSessionName();
    const higherVolume = trackVolume(workspace, higherSession);
    const higherMeta = {
      profileVersion: 2,
      workerVersion: PACKAGE_VERSION,
      extensionVersion: '5.6.3',
      chromiumVersion: '143.0.0.0',
      uid: hostUid(),
      gid: hostGid(),
    };
    await runVolumeNode(
      higherVolume,
      writeVolumeScript('/data/meta.json', JSON.stringify(higherMeta)),
      { uid: hostUid(), gid: hostGid() },
    );
    const higherHost = await spawnHost({
      workspace,
      sessionName: higherSession,
      persistent: true,
    });
    const higherResult = await higherHost.callTool('adguard_status', {});
    const higherText = expectToolError(higherResult, '[profile_incompatible]');
    expect(higherText).toMatch(/delete-data/i);
    expect(higherText).toMatch(/newer image/i);
    const higherMetaAfter = await runVolumeNode(higherVolume, readMetaScript, {
      uid: hostUid(),
      gid: hostGid(),
    });
    expect(JSON.parse(higherMetaAfter)).toEqual(higherMeta);
    await higherHost.close().catch(() => undefined);
    const closedHigher = await runCliCommand({
      args: ['close', '-s', higherSession, '--workspace', workspace],
      cwd: workspace,
    });
    expect(closedHigher.code).toBe(0);
    const deleted = await runCliCommand({
      args: ['delete-data', '-s', higherSession, '--workspace', workspace],
      cwd: workspace,
    });
    expect(deleted.code).toBe(0);
    expect(await volumeExists(higherVolume)).toBe(false);
    const recoveredHost = await spawnHost({
      workspace,
      sessionName: higherSession,
      persistent: true,
    });
    const recovered = await recoveredHost.callTool('adguard_status', {});
    expect(recovered.isError, JSON.stringify(recovered)).not.toBe(true);
    const recoveredMetaRaw = await runVolumeNode(higherVolume, readMetaScript, {
      uid: hostUid(),
      gid: hostGid(),
    });
    expect((JSON.parse(recoveredMetaRaw) as { profileVersion: number }).profileVersion).toBe(1);
    await closeWithBrowserClose(recoveredHost, higherSession);

    const corruptSession = newSessionName();
    const corruptVolume = trackVolume(workspace, corruptSession);
    await runVolumeNode(corruptVolume, writeVolumeScript('/data/meta.json', '{corrupt'), {
      uid: hostUid(),
      gid: hostGid(),
    });
    const corruptHost = await spawnHost({
      workspace,
      sessionName: corruptSession,
      persistent: true,
    });
    const corruptResult = await corruptHost.callTool('adguard_status', {});
    const corruptText = expectToolError(corruptResult, '[profile_incompatible]');
    expect(corruptText).toMatch(/delete-data/i);
    const corruptMetaAfter = await runVolumeNode(corruptVolume, readMetaScript, {
      uid: hostUid(),
      gid: hostGid(),
    });
    expect(corruptMetaAfter).toBe('{corrupt');
    await corruptHost.close().catch(() => undefined);
    const closedCorrupt = await runCliCommand({
      args: ['close', '-s', corruptSession, '--workspace', workspace],
      cwd: workspace,
    });
    expect(closedCorrupt.code).toBe(0);

    const ownerSession = newSessionName();
    const ownerVolume = trackVolume(workspace, ownerSession);
    const originalHost = await spawnHost({
      workspace,
      sessionName: ownerSession,
      persistent: true,
    });
    const originalStatus = await originalHost.callTool('adguard_status', {});
    expect(originalStatus.isError, JSON.stringify(originalStatus)).not.toBe(true);
    await closeWithBrowserClose(originalHost, ownerSession);
    const metaBefore = await runVolumeNode(ownerVolume, readMetaScript, {
      uid: hostUid(),
      gid: hostGid(),
    });
    const raw = await startRawWorkerContainer({
      workspace,
      sessionName: ownerSession,
      persistent: true,
      labelsUid: hostUid(),
      labelsGid: hostGid(),
      runtimeUid: 65534,
      runtimeGid: 65534,
    });
    extraContainerIds.add(raw.containerId);
    const ownerHost = await spawnHost({
      workspace,
      sessionName: ownerSession,
      persistent: true,
    });
    const ownerResult = await ownerHost.callTool('adguard_status', {});
    const ownerText = expectToolError(ownerResult, '[profile_incompatible]');
    expect(ownerText).toMatch(/original identity/i);
    expect(ownerText).toMatch(/delete-data/i);
    await ownerHost.close().catch(() => undefined);
    await removeContainer(raw.containerId);
    extraContainerIds.delete(raw.containerId);
    expect(await waitForContainerRemoved(raw.containerId, 30_000)).toBe(true);
    const metaAfter = await runVolumeNode(ownerVolume, readMetaScript, {
      uid: hostUid(),
      gid: hostGid(),
    });
    expect(metaAfter).toBe(metaBefore);
  }, 300_000);

  it('browser files stay under work, worker auth returns 401 without token, and logs and arguments never expose the token', async () => {
    const fixture = await newFixture();
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const addHosts = ['host.docker.internal:host-gateway'];
    writeFileSync(path.join(workspace, 'upload.txt'), 'acceptance upload');
    symlinkSync('/etc/hostname', path.join(workspace, 'escape-link.txt'));
    const host = await spawnHost({ workspace, sessionName, addHosts });
    const results: ToolResult[] = [];
    const record = (result: ToolResult): ToolResult => {
      results.push(result);
      return result;
    };

    const navigated = record(await host.callTool('browser_navigate', { url: fixture.uploadUrl }));
    expect(navigated.isError, JSON.stringify(navigated)).not.toBe(true);
    const clicked = record(
      await host.callTool('browser_click', { element: 'file input', target: '#file-input' }),
    );
    expect(clicked.isError, JSON.stringify(clicked)).not.toBe(true);
    const uploaded = record(
      await host.callTool('browser_file_upload', { paths: ['/work/upload.txt'] }),
    );
    expect(uploaded.isError, JSON.stringify(uploaded)).not.toBe(true);
    const evaluated = record(
      await host.callTool('browser_evaluate', {
        function: '() => document.documentElement.dataset.uploadedFile ?? null',
        format: 'json',
      }),
    );
    expect(evaluated.isError, JSON.stringify(evaluated)).not.toBe(true);
    expect(firstText(evaluated)).toContain('upload.txt');

    const clickedAgain = record(
      await host.callTool('browser_click', { element: 'file input', target: '#file-input' }),
    );
    expect(clickedAgain.isError, JSON.stringify(clickedAgain)).not.toBe(true);
    for (const uploadPath of ['/etc/hostname', '/work/escape-link.txt']) {
      const rejected = record(await host.callTool('browser_file_upload', { paths: [uploadPath] }));
      expect(rejected.isError, uploadPath + ': ' + JSON.stringify(rejected)).toBe(true);
      expect(firstText(rejected)).toMatch(/File access denied|outside allowed roots/i);
    }
    const cancelled = record(await host.callTool('browser_file_upload', {}));
    expect(cancelled.isError, JSON.stringify(cancelled)).not.toBe(true);
    const stillUploaded = record(
      await host.callTool('browser_evaluate', {
        function: '() => document.documentElement.dataset.uploadedFile ?? null',
        format: 'json',
      }),
    );
    expect(stillUploaded.isError, JSON.stringify(stillUploaded)).not.toBe(true);
    expect(firstText(stillUploaded)).toContain('upload.txt');

    const rejectedScreenshot = record(
      await host.callTool('browser_take_screenshot', {
        filename: '../escape-parent.png',
        type: 'png',
      }),
    );
    expect(rejectedScreenshot.isError, JSON.stringify(rejectedScreenshot)).toBe(true);
    expect(firstText(rejectedScreenshot)).toMatch(/File access denied|outside allowed roots/i);
    const rejectedFileNav = record(
      await host.callTool('browser_navigate', { url: 'file:///etc/hostname' }),
    );
    expect(rejectedFileNav.isError, JSON.stringify(rejectedFileNav)).toBe(true);
    expect(firstText(rejectedFileNav)).toMatch(/blocked/i);

    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const info = await inspectContainerByNameOrId(containers[0]!.id);
    expect(info).not.toBeNull();
    expect(info!.token).toBeDefined();
    const token = info!.token!;
    const baseUrl = 'http://127.0.0.1:' + String(info!.hostPort);
    const health = await fetch(baseUrl + '/health');
    expect(health.status).toBe(401);
    expect(await health.text()).not.toContain(token);
    const mcp = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0.0' },
        },
      }),
    });
    expect(mcp.status).toBe(401);
    expect(await mcp.text()).not.toContain(token);

    expect(JSON.stringify(results)).not.toContain(token);
    expect(host.stdoutLines.join('\n')).not.toContain(token);
    expect(host.stderr).not.toContain(token);
    expect(host.spawnedArgs.join(' ')).not.toContain(token);
    expect(await readContainerLogs(info!.id)).not.toContain(token);
    expect(existsSync(path.join(workspace, 'upload.txt'))).toBe(true);
  }, 300_000);

  it('ambiguous mutations return outcome_unknown without replay while queued cancellation returns cancelled', async () => {
    const fixture = await newFixture();
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const faultWorker = await startFaultWorkerContainer({
      workspace,
      sessionName,
      mode: 'custom-filter-message-timeout',
    });
    const host = await spawnHost({ workspace, sessionName });
    const url = fixture.filterUrl('/filters/block-script.txt');
    const timeoutResult = await host.callTool('adguard_add_custom_filter', {
      url,
      name: 'Fault Acceptance Filter',
      trusted: true,
    });
    const timeoutText = expectToolError(timeoutResult, '[outcome_unknown]');
    expect(timeoutText).toContain('adguard_get_filters');
    const timedOutState = await faultWorker.readFaultState();
    expect(timedOutState.counts.extensionMessages.subscribeToCustomFilter).toBe(1);
    expect(timedOutState.counts.toolCalls.adguard_add_custom_filter).toBe(1);
    const settings = timedOutState.storage['adguard-settings'];
    expect(typeof settings === 'object' && settings !== null && !Array.isArray(settings)).toBe(
      true,
    );
    expect(JSON.parse(String((settings as Record<string, unknown>)['custom-filters']))).toEqual([]);
    await faultWorker.releaseDelayedCommit();
    const filtersResult = parseJsonResult<{
      filters: Array<{ id: number; custom: boolean; url?: string; enabled: boolean }>;
    }>(await host.callTool('adguard_get_filters', {}));
    const reconciled = filtersResult.filters.find((entry) => entry.id === 1000);
    expect(reconciled).toMatchObject({ id: 1000, custom: true, url, enabled: true });
    const committedState = await faultWorker.readFaultState();
    expect(committedState.counts.extensionMessages.subscribeToCustomFilter).toBe(1);
    expect(committedState.counts.toolCalls.adguard_add_custom_filter).toBe(1);

    const deathFixture = await newFixture({ filterDelayMs: 5_000 });
    const deathWorkspace = newWorkspace();
    const deathSession = newSessionName();
    const addHosts = ['host.docker.internal:host-gateway'];
    const deathWorker = await startRealExtensionWorker({
      workspace: deathWorkspace,
      sessionName: deathSession,
      addHosts,
    });
    const deathHost = await spawnHost({
      workspace: deathWorkspace,
      sessionName: deathSession,
      addHosts,
    });
    const slowUrl = deathFixture.filterUrl('/filters/slow-script.txt');
    const pending = deathHost.callTool('adguard_add_custom_filter', {
      url: slowUrl,
      name: 'Slow Acceptance Filter',
    });
    const deadline = Date.now() + 30_000;
    while (deathFixture.requestCount('/filters/slow-script.txt') < 1) {
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for fixture filter request');
      }
      await delay(50);
    }
    await killContainer(deathWorker.containerId);
    const deathResult = await pending;
    const deathText = expectToolError(deathResult, '[outcome_unknown]');
    expect(deathText).toContain('adguard_get_filters');
    await delay(500);
    expect(deathFixture.requestCount('/filters/slow-script.txt')).toBe(1);

    let resolveFirst: ((value: ToolResult) => void) | undefined;
    const runOperation = vi.fn(
      async () =>
        await new Promise<ToolResult>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const bridge = { runOperation } as unknown as ExtensionBridge;
    const ensureReady = vi.fn(async () => ({}) as never);
    const browserManager = {
      ensureReady,
      getExtensionId: () => 'fake-extension',
      close: async () => undefined,
    } as unknown as BrowserManager;
    const core = createWorkerToolCore({ browserManager, createExtensionBridge: () => bridge });
    const first = core.callTool('adguard_get_settings', {});
    for (let attempt = 0; attempt < 100 && runOperation.mock.calls.length === 0; attempt += 1) {
      await delay(5);
    }
    expect(runOperation).toHaveBeenCalledTimes(1);
    const controller = new AbortController();
    const second = core.callTool('adguard_get_settings', {}, { signal: controller.signal });
    await delay(0);
    controller.abort();
    const secondResult = await second;
    const secondText = expectToolError(secondResult, '[cancelled]');
    expect(secondText).not.toContain('[outcome_unknown]');
    expect(runOperation).toHaveBeenCalledTimes(1);
    expect(ensureReady).not.toHaveBeenCalled();
    resolveFirst?.({ content: [{ type: 'text', text: JSON.stringify({ settings: {} }) }] });
    const firstResult = await first;
    expect(firstResult.isError).not.toBe(true);
    expect(runOperation).toHaveBeenCalledTimes(1);
  }, 360_000);
});
