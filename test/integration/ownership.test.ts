import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  PACKAGE_VERSION,
  WORKER_REQUEST_TIMEOUT_MS,
  type ToolResult,
} from '../../src/shared/types.js';
import { volumeNameFor } from '../../src/host/session.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/page-server.js';
import {
  execContainer,
  listManagedContainers,
  removeContainer,
  removeVolume,
  volumeExists,
  waitForContainerRemoved,
} from './helpers/docker.js';
import { closePortForwarders, startMcpHost, type HostHandle } from './helpers/mcp-host.js';
import { startRawWorkerContainer } from './helpers/worker-harness.js';

const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hosts: HostHandle[] = [];
const sessionNames = new Set<string>();
const workspaces: string[] = [];
const fixtures: FixtureServer[] = [];
const volumes = new Set<string>();
const extraContainerIds = new Set<string>();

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

function hostUid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : -1;
}

function hostGid(): number {
  return typeof process.getgid === 'function' ? process.getgid() : -1;
}

describe('runtime ownership', () => {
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

  it('browser screenshot files use the host UID and GID', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({
      workspace,
      sessionName,
      addHosts: ['host.docker.internal:host-gateway'],
    });
    const navigated = await host.callTool('browser_navigate', { url: fixture.url });
    expect(navigated.isError, JSON.stringify(navigated)).not.toBe(true);
    const screenshot = await host.callTool('browser_take_screenshot', {
      filename: 'owned.png',
      type: 'png',
    });
    expect(screenshot.isError, JSON.stringify(screenshot)).not.toBe(true);
    const filePath = path.join(workspace, 'owned.png');
    expect(existsSync(filePath)).toBe(true);
    const hostStat = statSync(filePath);
    expect(hostStat.uid).toBe(hostUid());
    expect(hostStat.gid).toBe(hostGid());

    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const containerStat = await execContainer(containers[0]!.id, [
      'stat',
      '-c',
      '%u:%g',
      '/work/owned.png',
    ]);
    expect(containerStat.code, containerStat.stderr).toBe(0);
    expect(containerStat.stdout.trim()).toBe(hostUid() + ':' + hostGid());
  }, 240_000);

  it('non-1000 runtime UID and GID write work, data, home, and cache with correct ownership', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    chmodSync(workspace, 0o777);
    const sessionName = newSessionName();
    const volume = volumeNameFor(workspace, sessionName);
    volumes.add(volume);
    const raw = await startRawWorkerContainer({
      workspace,
      sessionName,
      persistent: true,
      labelsUid: 12345,
      labelsGid: 12346,
      runtimeUid: 12345,
      runtimeGid: 12346,
      addHosts: ['host.docker.internal:host-gateway'],
    });
    extraContainerIds.add(raw.containerId);

    const transport = new StreamableHTTPClientTransport(
      new URL('http://127.0.0.1:' + String(raw.hostPort) + '/mcp'),
      {
        requestInit: { headers: { Authorization: 'Bearer ' + raw.token } },
      },
    );
    const client = new Client({ name: 'ownership-direct-client', version: PACKAGE_VERSION });
    await client.connect(transport);
    const rule = '||non-1000-ownership.example^';
    try {
      const navigated = (await client.callTool(
        { name: 'browser_navigate', arguments: { url: fixture.url } },
        undefined,
        { timeout: WORKER_REQUEST_TIMEOUT_MS },
      )) as ToolResult;
      expect(navigated.isError, JSON.stringify(navigated)).not.toBe(true);
      const screenshot = (await client.callTool(
        { name: 'browser_take_screenshot', arguments: { filename: 'non-1000.png', type: 'png' } },
        undefined,
        { timeout: WORKER_REQUEST_TIMEOUT_MS },
      )) as ToolResult;
      expect(screenshot.isError, JSON.stringify(screenshot)).not.toBe(true);
      const added = (await client.callTool(
        { name: 'adguard_add_user_rules', arguments: { rules: [rule] } },
        undefined,
        { timeout: WORKER_REQUEST_TIMEOUT_MS },
      )) as ToolResult;
      expect(added.isError, JSON.stringify(added)).not.toBe(true);
      const read = (await client.callTool(
        { name: 'adguard_get_user_rules', arguments: {} },
        undefined,
        { timeout: WORKER_REQUEST_TIMEOUT_MS },
      )) as ToolResult;
      expect(read.isError, JSON.stringify(read)).not.toBe(true);
      expect(firstText(read)).toContain(rule);
    } finally {
      await transport.terminateSession().catch(() => undefined);
      await client.close().catch(() => undefined);
    }

    const screenshotStat = await execContainer(raw.containerId, [
      'stat',
      '-c',
      '%u:%g',
      '/work/non-1000.png',
    ]);
    expect(screenshotStat.code, screenshotStat.stderr).toBe(0);
    expect(screenshotStat.stdout.trim()).toBe('12345:12346');

    const metaStat = await execContainer(raw.containerId, [
      'stat',
      '-c',
      '%u:%g',
      '/data/meta.json',
    ]);
    expect(metaStat.code, metaStat.stderr).toBe(0);
    expect(metaStat.stdout.trim()).toBe('12345:12346');

    for (const directory of ['/tmp/adguard-agent-home', '/tmp/adguard-agent-cache']) {
      const dirStat = await execContainer(raw.containerId, ['stat', '-c', '%u:%g:%a', directory]);
      expect(dirStat.code, dirStat.stderr).toBe(0);
      expect(dirStat.stdout.trim()).toBe('12345:12346:700');
    }

    const cleanup = await execContainer(
      raw.containerId,
      ['rm', '-rf', '/work/.adguard-agent-mcp', '/work/non-1000.png'],
      { user: '12345:12346' },
    );
    expect(cleanup.code, cleanup.stderr).toBe(0);

    await removeContainer(raw.containerId);
    extraContainerIds.delete(raw.containerId);
    expect(await waitForContainerRemoved(raw.containerId, 30_000)).toBe(true);
    await removeVolume(volume);
    expect(await volumeExists(volume)).toBe(false);
  }, 240_000);
});
