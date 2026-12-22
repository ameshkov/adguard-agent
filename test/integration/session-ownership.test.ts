import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PACKAGE_VERSION, type ToolResult } from '../../src/shared/types.js';
import { containerNameFor, volumeNameFor } from '../../src/host/session.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/page-server.js';
import {
  inspectContainerByNameOrId,
  listManagedContainers,
  removeContainer,
  removeVolume,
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
  startLifecycleWorkerContainer,
  startStuckClosingWorkerContainer,
} from './helpers/worker-harness.js';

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

function expectToolError(result: ToolResult, prefix: string): string {
  expect(result.isError).toBe(true);
  const text = firstText(result);
  expect(text.startsWith(prefix)).toBe(true);
  return text;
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

describe('session ownership and lifecycle', () => {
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

  it('attaches a second host to an existing container and keeps one container with shared state', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const addHosts = ['host.docker.internal:host-gateway'];
    const host1 = await spawnHost({ workspace, sessionName, addHosts });
    const host2 = await spawnHost({ workspace, sessionName, addHosts });
    const rule = '||shared-state.example^';
    const added = parseJsonResult<{ added: string[]; rules: string }>(
      await host1.callTool('adguard_add_user_rules', { rules: [rule] }),
    );
    expect(added.added).toEqual([rule]);
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const containerId = containers[0]!.id;
    const read = parseJsonResult<{ rules: string }>(
      await host2.callTool('adguard_get_user_rules', {}),
    );
    expect(read.rules).toContain(rule);
    const after = await listManagedContainers(sessionName);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(containerId);
    expect(after[0]!.running).toBe(true);
  }, 180_000);

  it('concurrent calls from two hosts run in serialized order on one worker', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const addHosts = ['host.docker.internal:host-gateway'];
    const host1 = await spawnHost({ workspace, sessionName, addHosts });
    const host2 = await spawnHost({ workspace, sessionName, addHosts });
    const navigated = await host1.callTool('browser_navigate', { url: fixture.url });
    expect(navigated.isError).not.toBe(true);
    const active = host1.callTool('browser_evaluate', {
      function:
        'async () => { const response = await fetch(' +
        JSON.stringify(fixture.holdUrl) +
        '); return response.status; }',
      format: 'json',
    });
    await waitFor(async () => fixture.requestCount('/hold') >= 1, 60_000);
    let secondSettled = false;
    const second = host2.callTool('adguard_get_settings', {}).then((result) => {
      secondSettled = true;
      return result;
    });
    await sleep(500);
    expect(secondSettled).toBe(false);
    fixture.releaseHeldRequest();
    const activeResult = await active;
    expect(activeResult.isError).not.toBe(true);
    const secondResult = await second;
    expect(secondResult.isError).not.toBe(true);
    expect(secondSettled).toBe(true);
  }, 180_000);

  it('host exit cleanly terminates its MCP session while leaving the container and state intact', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const addHosts = ['host.docker.internal:host-gateway'];
    const host1 = await spawnHost({ workspace, sessionName, addHosts });
    const rule = '||preserved-after-host-exit.example^';
    const navigated = await host1.callTool('browser_navigate', { url: fixture.url });
    expect(navigated.isError).not.toBe(true);
    const added = parseJsonResult<{ added: string[] }>(
      await host1.callTool('adguard_add_user_rules', { rules: [rule] }),
    );
    expect(added.added).toEqual([rule]);
    const before = await listManagedContainers(sessionName);
    expect(before).toHaveLength(1);
    const originalId = before[0]!.id;
    await host1.closeInput();
    const exit = await host1.waitForExit();
    expect(exit.code).toBe(0);
    const inspected = await inspectContainerByNameOrId(originalId);
    expect(inspected?.running).toBe(true);
    const during = await listManagedContainers(sessionName);
    expect(during.map((container) => container.id)).toEqual([originalId]);

    const host2 = await spawnHost({ workspace, sessionName, addHosts });
    const read = parseJsonResult<{ rules: string }>(
      await host2.callTool('adguard_get_user_rules', {}),
    );
    expect(read.rules).toContain(rule);
    const locationResult = await host2.callTool('browser_evaluate', {
      function: '() => window.location.href',
      format: 'json',
    });
    expect(locationResult.isError).not.toBe(true);
    expect(firstText(locationResult)).toContain(fixture.url);
    const after = await listManagedContainers(sessionName);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(originalId);
  }, 180_000);

  it('browser_close from one host rejects a later call from another host with session_closing and removes the container', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const addHosts = ['host.docker.internal:host-gateway'];
    const host1 = await spawnHost({ workspace, sessionName, addHosts });
    const host2 = await spawnHost({ workspace, sessionName, addHosts });
    const navigated = await host2.callTool('browser_navigate', { url: fixture.url });
    expect(navigated.isError).not.toBe(true);
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const originalId = containers[0]!.id;
    const containerName = containerNameFor(workspace, sessionName);
    const active = host2.callTool('browser_evaluate', {
      function:
        'async () => { const response = await fetch(' +
        JSON.stringify(fixture.holdUrl) +
        '); return response.status; }',
      format: 'json',
    });
    await waitFor(async () => fixture.requestCount('/hold') >= 1, 60_000);
    const closePromise = host1.callTool('browser_close', {});
    await waitForWorkerClosing(containerName, 30_000);
    const later = await host2.callTool('adguard_status', {});
    const laterText = expectToolError(later, '[session_closing]');
    expect(laterText.length).toBeGreaterThan('[session_closing]'.length);
    const during = await inspectContainerByNameOrId(originalId);
    expect(during?.running).toBe(true);
    const duringList = await listManagedContainers(sessionName);
    expect(duringList.map((container) => container.id)).toEqual([originalId]);
    fixture.releaseHeldRequest();
    await active.catch(() => undefined);
    const closeResult = await closePromise;
    expect(closeResult.isError).not.toBe(true);
    expect(await waitForContainerRemoved(originalId, 30_000)).toBe(true);
    await waitFor(async () => (await listManagedContainers(sessionName)).length === 0, 10_000);
  }, 180_000);

  it('rejects a persistent mode mismatch with session_config_mismatch and a close action', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const persistentHost = await spawnHost({ workspace, sessionName, persistent: true });
    await persistentHost.listTools();
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const originalId = containers[0]!.id;
    const temporaryHost = await spawnHost({ workspace, sessionName });
    const result = await temporaryHost.callTool('adguard_status', {});
    const text = expectToolError(result, '[session_config_mismatch]');
    expect(text).toContain('adguard-agent close -s ' + sessionName);
    const after = await listManagedContainers(sessionName);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).toBe(originalId);
  }, 120_000);

  it('stuck closing container returns session_closing after waiting and CLI close force-removes it with a warning', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const stuck = await startStuckClosingWorkerContainer({ workspace, sessionName });
    const host = await spawnHost({ workspace, sessionName });
    const startedAt = Date.now();
    const result = await host.callTool('adguard_status', {});
    const elapsed = Date.now() - startedAt;
    const text = expectToolError(result, '[session_closing]');
    expect(text).toContain(containerNameFor(workspace, sessionName));
    expect(text).toContain('adguard-agent close -s ' + sessionName);
    expect(elapsed).toBeGreaterThanOrEqual(24_000);
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    expect(stuck.containerId.startsWith(containers[0]!.id)).toBe(true);
    const cli = await runCliCommand({
      args: ['close', '-s', sessionName, '--workspace', workspace],
      cwd: workspace,
    });
    expect(cli.code).toBe(0);
    expect(cli.stderr).toContain('profile flush may be incomplete');
    expect(await waitForContainerRemoved(stuck.containerId, 30_000)).toBe(true);
    expect(await listManagedContainers(sessionName)).toEqual([]);
  }, 180_000);

  it('idle MCP session expiry reinitializes the host session once and removes the expired worker session', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const lifecycle = await startLifecycleWorkerContainer({
      workspace,
      sessionName,
      idleSessionTimeoutMs: 600,
      idleReaperIntervalMs: 50,
    });
    const host = await spawnHost({ workspace, sessionName });
    const first = await host.callTool('adguard_status', {});
    expect(first.isError).not.toBe(true);
    expect(await lifecycle.toolCallCount('adguard_status')).toBe(1);
    expect(await lifecycle.sessionCount()).toBe(1);
    await waitFor(async () => (await lifecycle.sessionCount()) === 0, 10_000);
    const second = await host.callTool('adguard_status', {});
    expect(second.isError).not.toBe(true);
    expect(await lifecycle.toolCallCount('adguard_status')).toBe(2);
    expect(await lifecycle.sessionCount()).toBe(1);

    await waitFor(async () => (await lifecycle.sessionCount()) === 0, 10_000);
    const tools = await host.listTools();
    expect(tools.some((tool) => tool.name === 'adguard_status')).toBe(true);
    expect(await lifecycle.sessionCount()).toBe(1);

    await waitFor(async () => (await lifecycle.sessionCount()) === 0, 10_000);
    const [statusResult, settingsResult] = await Promise.all([
      host.callTool('adguard_status', {}),
      host.callTool('adguard_get_settings', {}),
    ]);
    expect(statusResult.isError).not.toBe(true);
    expect(settingsResult.isError).not.toBe(true);
    expect(await lifecycle.toolCallCount('adguard_status')).toBe(3);
    expect(await lifecycle.toolCallCount('adguard_get_settings')).toBe(1);
    expect(await lifecycle.sessionCount()).toBe(1);
  }, 120_000);

  it('onsessionclosed DELETE removes the session record and closes it', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const lifecycle = await startLifecycleWorkerContainer({
      workspace,
      sessionName,
      idleSessionTimeoutMs: 600_000,
      idleReaperIntervalMs: 60_000,
    });
    const baseUrl = 'http://127.0.0.1:' + String(lifecycle.hostPort);
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + lifecycle.token } },
    });
    const client = new Client({ name: 'direct-lifecycle-client', version: PACKAGE_VERSION });
    await client.connect(transport);
    try {
      const sessionId = transport.sessionId;
      expect(sessionId).toBeTruthy();
      expect(await lifecycle.sessionCount()).toBe(1);
      await transport.terminateSession();
      await waitFor(async () => (await lifecycle.sessionCount()) === 0, 5_000);
      const response = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + lifecycle.token,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'mcp-session-id': sessionId!,
          'mcp-protocol-version': '2025-06-18',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session not found' },
        id: null,
      });
    } finally {
      await client.close().catch(() => undefined);
    }
  }, 120_000);
});
