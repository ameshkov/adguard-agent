import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import type { ToolResult } from '../../src/shared/types.js';
import type { BrowserManager } from '../../src/worker/browser.js';
import type { ExtensionBridge } from '../../src/worker/adguard/bridge.js';
import { createWorkerToolCore } from '../../src/worker/main.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/page-server.js';
import { killContainer, listManagedContainers, removeContainer } from './helpers/docker.js';
import { closePortForwarders, startMcpHost, type HostHandle } from './helpers/mcp-host.js';
import {
  startFaultWorkerContainer,
  startRealExtensionWorker,
  type FaultWorkerHandle,
  type FaultWorkerMode,
} from './helpers/worker-harness.js';

const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hosts: HostHandle[] = [];
const sessionNames = new Set<string>();
const workspaces: string[] = [];
const fixtures: FixtureServer[] = [];

function firstText(result: ToolResult): string {
  const block = result.content[0];
  if (!block || block.type !== 'text' || typeof block.text !== 'string') {
    throw new Error('expected a text tool result');
  }
  return block.text;
}

function parseJsonResult<T>(result: ToolResult): T {
  expect(result.isError).not.toBe(true);
  return JSON.parse(firstText(result)) as T;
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

interface FaultSession {
  fixture: FixtureServer;
  workspace: string;
  sessionName: string;
  worker: FaultWorkerHandle;
  host: HostHandle;
}

async function startFaultSession(
  mode: FaultWorkerMode,
  options: { filterDelayMs?: number } = {},
): Promise<FaultSession> {
  const fixture = await startFixtureServer({ filterDelayMs: options.filterDelayMs });
  fixtures.push(fixture);
  const workspace = newWorkspace();
  const sessionName = newSessionName();
  const worker = await startFaultWorkerContainer({ workspace, sessionName, mode });
  const host = await startMcpHost({ workspace, sessionName });
  hosts.push(host);
  return { fixture, workspace, sessionName, worker, host };
}

describe('AdGuard tool faults and no-replay behavior', () => {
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

  it('custom filter add message timeout returns outcome_unknown once then delayed commit reconciles with adguard_get_filters', async () => {
    const { fixture, host, worker } = await startFaultSession('custom-filter-message-timeout');
    const url = fixture.filterUrl('/filters/block-script.txt');
    const result = await host.callTool('adguard_add_custom_filter', {
      url,
      name: 'Fixture Filter',
      trusted: true,
    });
    const timeoutText = expectToolError(result, '[outcome_unknown]');
    expect(timeoutText).toContain('adguard_get_filters');

    const timedOutState = await worker.readFaultState();
    expect(timedOutState.counts.extensionMessages.subscribeToCustomFilter).toBe(1);
    expect(timedOutState.counts.toolCalls.adguard_add_custom_filter).toBe(1);
    expect(
      parseJsonField<unknown[]>(readAdguardSettings(timedOutState.storage), 'custom-filters', []),
    ).toEqual([]);

    await worker.releaseDelayedCommit();
    const filtersResult = parseJsonResult<{
      filters: Array<{
        id: number;
        enabled: boolean;
        custom: boolean;
        url?: string;
        trusted?: boolean;
      }>;
    }>(await host.callTool('adguard_get_filters', {}));
    const customFilter = filtersResult.filters.find((entry) => entry.id === 1000);
    expect(customFilter).toBeDefined();
    expect(customFilter).toMatchObject({
      id: 1000,
      enabled: true,
      custom: true,
      url,
      trusted: true,
    });

    const committedState = await worker.readFaultState();
    const committedSettings = readAdguardSettings(committedState.storage);
    const customFilters = parseJsonField<
      Array<{ filterId: number; customUrl: string; trusted: boolean }>
    >(committedSettings, 'custom-filters', []);
    expect(customFilters).toHaveLength(1);
    expect(customFilters[0]).toMatchObject({
      filterId: 1000,
      customUrl: url,
      trusted: true,
    });
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(committedSettings, 'filters-state', {})[
        '1000'
      ]?.enabled,
    ).toBe(true);
    expect(committedState.counts.extensionMessages.subscribeToCustomFilter).toBe(1);
    expect(committedState.counts.toolCalls.adguard_add_custom_filter).toBe(1);
  });

  it('worker death after mutation dispatch returns outcome_unknown with no replay', async () => {
    const fixture = await startFixtureServer({ filterDelayMs: 5_000 });
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const addHosts = ['host.docker.internal:host-gateway'];
    const worker = await startRealExtensionWorker({ workspace, sessionName, addHosts });
    const host = await startMcpHost({ workspace, sessionName, addHosts });
    hosts.push(host);
    const url = fixture.filterUrl('/filters/slow-script.txt');
    const pending = host.callTool('adguard_add_custom_filter', {
      url,
      name: 'Slow Filter',
    });
    const deadline = Date.now() + 30_000;
    while (fixture.requestCount('/filters/slow-script.txt') < 1) {
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for fixture filter request');
      }
      await delay(50);
    }
    await killContainer(worker.containerId);
    const result = await pending;
    const text = expectToolError(result, '[outcome_unknown]');
    expect(text).toContain('adguard_get_filters');
    await delay(500);
    expect(fixture.requestCount('/filters/slow-script.txt')).toBe(1);
  });

  it('durability timeout returns outcome_unknown once naming adguard_get_settings', async () => {
    const { host, worker } = await startFaultSession('durability-timeout');
    const result = await host.callTool('adguard_set_setting', {
      key: 'disable-show-page-statistic',
      value: true,
    });
    const text = expectToolError(result, '[outcome_unknown]');
    expect(text).toContain('adguard_get_settings');
    const state = await worker.readFaultState();
    expect(readAdguardSettings(state.storage)['disable-show-page-statistic']).toBe(false);
    expect(state.counts.toolCalls.adguard_set_setting).toBe(1);
    expect(state.counts.extensionMessages.changeUserSetting).toBe(1);
  });

  it('filter group compensation on injected rejection returns extension_rejected with rollback note and rolled-back persisted states', async () => {
    const { host, worker } = await startFaultSession('group-compensation-reject');
    const result = await host.callTool('adguard_set_filter_enabled', {
      filterId: 1,
      enabled: true,
    });
    const text = expectToolError(result, '[extension_rejected]');
    expect(text.toLowerCase()).toContain('rollback');

    const state = await worker.readFaultState();
    const settings = readAdguardSettings(state.storage);
    expect(
      parseJsonField<Record<string, { enabled: boolean; touched: boolean }>>(
        settings,
        'groups-state',
        {},
      )['1'],
    ).toEqual({ enabled: false, touched: true });
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(settings, 'filters-state', {})['1']
        ?.enabled,
    ).toBe(false);
    expect(state.counts.extensionMessages.enableFiltersGroup).toBe(1);
    expect(state.counts.extensionMessages.addAndEnableFilter).toBe(1);
    expect(state.counts.extensionMessages.disableFiltersGroup).toBe(1);
    expect(state.counts.extensionMessages.disableFilter).toBe(1);

    const filtersResult = parseJsonResult<{
      filters: Array<{
        id: number;
        enabled: boolean;
        group: { id: number; enabled: boolean; touched: boolean };
      }>;
    }>(await host.callTool('adguard_get_filters', {}));
    const filter = filtersResult.filters.find((entry) => entry.id === 1);
    expect(filter).toBeDefined();
    expect(filter?.enabled).toBe(false);
    expect(filter?.group.id).toBe(1);
    expect(filter?.group.enabled).toBe(false);
    expect(filter?.group.touched).toBe(true);
  });

  it('filter group compensation on injected timeout returns outcome_unknown with observed persisted states', async () => {
    const { host, worker } = await startFaultSession('group-compensation-timeout');
    const result = await host.callTool('adguard_set_filter_enabled', {
      filterId: 1,
      enabled: true,
    });
    const text = expectToolError(result, '[outcome_unknown]');
    expect(text).toContain('adguard_get_filters');
    expect(text).toContain('"enabled":false');
    expect(text).toContain('"touched":true');

    const state = await worker.readFaultState();
    const settings = readAdguardSettings(state.storage);
    expect(
      parseJsonField<Record<string, { enabled: boolean; touched: boolean }>>(
        settings,
        'groups-state',
        {},
      )['1'],
    ).toEqual({ enabled: false, touched: true });
    expect(
      parseJsonField<Record<string, { enabled: boolean }>>(settings, 'filters-state', {})['1']
        ?.enabled,
    ).toBe(false);

    const filtersResult = parseJsonResult<{
      filters: Array<{
        id: number;
        enabled: boolean;
        group: { id: number; enabled: boolean; touched: boolean };
      }>;
    }>(await host.callTool('adguard_get_filters', {}));
    const filter = filtersResult.filters.find((entry) => entry.id === 1);
    expect(filter).toBeDefined();
    expect(filter?.enabled).toBe(false);
    expect(filter?.group.id).toBe(1);
    expect(filter?.group.enabled).toBe(false);
    expect(filter?.group.touched).toBe(true);
  });

  it('queued cancellation returns [cancelled] without browser or extension work', async () => {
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
    const core = createWorkerToolCore({
      browserManager,
      createExtensionBridge: () => bridge,
    });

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
  });
});
