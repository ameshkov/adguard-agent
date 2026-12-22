import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ToolResult } from '../../src/shared/types.js';
import { volumeNameFor } from '../../src/host/session.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/page-server.js';
import {
  listManagedContainers,
  removeContainer,
  removeVolume,
  signalContainer,
  waitForContainerRemoved,
} from './helpers/docker.js';
import { closePortForwarders, startMcpHost, type HostHandle } from './helpers/mcp-host.js';
import { startLifecycleWorkerContainer } from './helpers/worker-harness.js';

const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hosts: HostHandle[] = [];
const sessionNames = new Set<string>();
const workspaces: string[] = [];
const fixtures: FixtureServer[] = [];
const volumes = new Set<string>();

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

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('worker shutdown', () => {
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

  it('SIGTERM waits up to 5 seconds, rejects an unstarted queued call, closes Chromium, and stops the container', async () => {
    const fixture = await startFixtureServer({ filterDelayMs: 12_000 });
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const addHosts = ['host.docker.internal:host-gateway'];
    const host1 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    const rule = '||sigterm-persisted-rule.example^';
    parseJsonResult(await host1.callTool('adguard_add_user_rules', { rules: [rule] }));
    const active = host1
      .callTool('adguard_add_custom_filter', {
        url: fixture.filterUrl('/filters/slow-script.txt'),
        name: 'Slow Filter',
        trusted: false,
      })
      .then(
        (result) => ({ kind: 'result' as const, result }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
    await waitFor(async () => fixture.requestCount('/filters/slow-script.txt') >= 1, 30_000);
    const queued = host1
      .callTool('adguard_set_setting', {
        key: 'hide-rate-block',
        value: true,
      })
      .then(
        (result) => ({ kind: 'result' as const, result }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
    await sleep(300);
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const containerId = containers[0]!.id;
    const signalAt = Date.now();
    await signalContainer(containerId, 'SIGTERM');
    const queuedOutcome = await queued;
    expect(queuedOutcome.kind).toBe('result');
    if (queuedOutcome.kind === 'result') {
      expect(queuedOutcome.result.isError).toBe(true);
      const text = firstText(queuedOutcome.result);
      expect(text.startsWith('[session_closing]'), text).toBe(true);
    }
    const activeOutcome = await active;
    if (activeOutcome.kind === 'result') {
      expect(activeOutcome.result.isError).toBe(true);
    }
    const removed = await waitForContainerRemoved(containerId, 15_000);
    const removalElapsed = Date.now() - signalAt;
    expect(removed).toBe(true);
    expect(removalElapsed).toBeGreaterThanOrEqual(4_000);
    expect(removalElapsed).toBeLessThan(12_000);
    await host1.close().catch(() => undefined);

    const host2 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    const rules = parseJsonResult<{ rules: string }>(
      await host2.callTool('adguard_get_user_rules', {}),
    );
    expect(rules.rules).toContain(rule);
    const settings = parseJsonResult<{ settings: Record<string, unknown> }>(
      await host2.callTool('adguard_get_settings', { keys: ['hide-rate-block'] }),
    );
    expect(settings.settings['hide-rate-block']).toBe(false);
  }, 240_000);

  it('SIGINT closes Chromium and flushes a persistent profile before container exit', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    const rule = '||sigint-persisted-rule.example^';
    parseJsonResult(await host1.callTool('adguard_add_user_rules', { rules: [rule] }));
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const containerId = containers[0]!.id;
    const signalAt = Date.now();
    await signalContainer(containerId, 'SIGINT');
    const removed = await waitForContainerRemoved(containerId, 10_000);
    expect(removed).toBe(true);
    expect(Date.now() - signalAt).toBeLessThan(10_000);
    await host1.close().catch(() => undefined);

    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    const rules = parseJsonResult<{ rules: string }>(
      await host2.callTool('adguard_get_user_rules', {}),
    );
    expect(rules.rules).toContain(rule);
  }, 180_000);

  it('worker runtime uses /tmp home and cache directories with mode 0700', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const lifecycle = await startLifecycleWorkerContainer({
      workspace,
      sessionName,
      idleSessionTimeoutMs: 600_000,
      idleReaperIntervalMs: 60_000,
    });
    const dirs = await lifecycle.runtimeDirs();
    expect(dirs.home).toBe('/tmp/adguard-agent-home');
    expect(dirs.cache).toBe('/tmp/adguard-agent-cache');
    expect(dirs.homeMode).toBe(0o700);
    expect(dirs.cacheMode).toBe(0o700);
    await removeContainer(lifecycle.containerId);
    expect(await waitForContainerRemoved(lifecycle.containerId, 30_000)).toBe(true);
    expect(await listManagedContainers(sessionName)).toEqual([]);
  }, 120_000);
});
