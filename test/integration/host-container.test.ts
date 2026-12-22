import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION, type ToolResult } from '../../src/shared/types.js';
import { startFixtureServer } from '../fixtures/page-server.js';
import {
  inspectContainerByNameOrId,
  listManagedContainers,
  removeContainer,
} from './helpers/docker.js';
import { closePortForwarders, startMcpHost, type HostHandle } from './helpers/mcp-host.js';

const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hosts: HostHandle[] = [];
const sessionNames = new Set<string>();
const workspaces: string[] = [];
const fixtureServers: Array<{ close(): Promise<void> }> = [];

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

function listFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFiles(entryPath));
    } else {
      files.push(entryPath);
    }
  }
  return files;
}

describe('Docker host and worker container integration', () => {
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
    for (const server of fixtureServers.splice(0)) {
      await server.close().catch(() => undefined);
    }
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await closePortForwarders();
  });

  it('starts no container before the first tools request', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName });
    expect(await listManagedContainers(sessionName)).toEqual([]);
    const tools = await host.listTools();
    expect(tools.some((tool) => tool.name === 'adguard_status')).toBe(true);
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    expect(containers[0]!.running).toBe(true);
  });

  it('runs the built bin entry point directly', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName, entrypoint: 'bin' });
    expect(host.pid).toBeGreaterThan(0);
    const tools = await host.listTools();
    expect(tools.some((tool) => tool.name === 'adguard_status')).toBe(true);
  });

  it('returns Playwright tools and adguard_status while hiding unsafe and webmcp tools', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName });
    const tools = await host.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('browser_navigate');
    expect(names).toContain('browser_take_screenshot');
    expect(names).toContain('adguard_status');
    expect(names).not.toContain('browser_run_code_unsafe');
    expect(names.filter((name) => name.startsWith('webmcp_'))).toEqual([]);

    const unsafe = await host.callTool('browser_run_code_unsafe', { code: '1 + 1' });
    expect(unsafe.isError).toBe(true);
    expect(firstText(unsafe).startsWith('[invalid_input]')).toBe(true);
    const webmcp = await host.callTool('webmcp_test', {});
    expect(webmcp.isError).toBe(true);
    expect(firstText(webmcp).startsWith('[invalid_input]')).toBe(true);
  });

  it('starts one session container on a first tools/call', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName });
    expect(await listManagedContainers(sessionName)).toHaveLength(0);
    const result = await host.callTool('adguard_status', {});
    expect(result.isError).not.toBe(true);
    const status = JSON.parse(firstText(result)) as { ready: boolean };
    expect(status.ready).toBe(true);
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    expect(containers[0]!.running).toBe(true);
  });

  it('loads a fixture page and saves a screenshot under the workspace', async () => {
    const fixture = await startFixtureServer();
    fixtureServers.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({
      workspace,
      sessionName,
      addHosts: ['host.docker.internal:host-gateway'],
    });
    const navigated = await host.callTool('browser_navigate', { url: fixture.url });
    expect(navigated.isError).not.toBe(true);
    const screenshot = await host.callTool('browser_take_screenshot', {
      filename: 'fixture.png',
      type: 'png',
    });
    expect(screenshot.isError).not.toBe(true);
    const pngFiles = listFiles(workspace).filter((file) => file.toLowerCase().endsWith('.png'));
    expect(pngFiles.length).toBeGreaterThan(0);
  });

  it('returns live AdGuard status from the extension', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName });
    const result = await host.callTool('adguard_status', {});
    expect(result.isError).not.toBe(true);
    const status = JSON.parse(firstText(result)) as {
      ready: boolean;
      version: string;
      protectionEnabled: boolean;
      enabledFilters: number;
      customFilters: number;
      userRulesCount: number;
      allowlistCount: number;
      rulesCount: number;
    };
    expect(Object.keys(status).sort()).toEqual(
      [
        'allowlistCount',
        'customFilters',
        'enabledFilters',
        'protectionEnabled',
        'ready',
        'rulesCount',
        'userRulesCount',
        'version',
      ].sort(),
    );
    expect(status.ready).toBe(true);
    expect(typeof status.version).toBe('string');
    expect(status.version).toMatch(/^5\.6\.3/);
    expect(status.protectionEnabled).toBe(true);
    expect(status.enabledFilters).toBeGreaterThan(0);
    expect(status.customFilters).toBe(0);
    expect(status.userRulesCount).toBe(0);
    expect(status.allowlistCount).toBe(0);
    expect(status.rulesCount).toBeGreaterThan(0);
  });

  it('writes only MCP JSON-RPC to stdout in serve mode', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName });
    await host.listTools();
    await host.callTool('adguard_status', {});
    await host.callTool('browser_run_code_unsafe', {});
    const lines = host.stdoutLines.filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const message = JSON.parse(line) as { jsonrpc?: string };
      expect(message.jsonrpc).toBe('2.0');
    }
    expect(host.stderr).not.toContain('"jsonrpc"');
  });

  it('exits on stdin close without stopping the container', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName });
    await host.listTools();
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const containerId = containers[0]!.id;
    await host.closeInput();
    const exit = await host.waitForExit();
    expect(exit.code).toBe(0);
    const info = await inspectContainerByNameOrId(containerId);
    expect(info?.running).toBe(true);
  });

  it('attaches a new host to the running session without starting a second container', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const firstHost = await spawnHost({ workspace, sessionName });
    await firstHost.listTools();
    const firstContainers = await listManagedContainers(sessionName);
    expect(firstContainers).toHaveLength(1);
    const containerId = firstContainers[0]!.id;
    await firstHost.closeInput();
    await firstHost.waitForExit();

    const secondHost = await spawnHost({ workspace, sessionName });
    const tools = await secondHost.listTools();
    expect(tools.some((tool) => tool.name === 'adguard_status')).toBe(true);
    const secondContainers = await listManagedContainers(sessionName);
    expect(secondContainers).toEqual([{ id: containerId, running: true }]);
  });

  it('worker endpoints require the bearer token', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName });
    await host.listTools();
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const info = await inspectContainerByNameOrId(containers[0]!.id);
    expect(info).not.toBeNull();
    const healthUrl = 'http://127.0.0.1:' + String(info!.hostPort) + '/health';

    const missingToken = await fetch(healthUrl);
    expect(missingToken.status).toBe(401);
    expect(await missingToken.text()).not.toContain(info!.token);

    const wrongToken = await fetch(healthUrl, {
      headers: { Authorization: 'Bearer wrong-token' },
    });
    expect(wrongToken.status).toBe(401);
    expect(await wrongToken.text()).not.toContain(info!.token);

    const authorized = await fetch(healthUrl, {
      headers: { Authorization: 'Bearer ' + info!.token },
    });
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toEqual({
      ok: true,
      state: 'running',
      protocol: 1,
      workerVersion: PACKAGE_VERSION,
    });

    expect(host.stdoutLines.join('\n')).not.toContain(info!.token);
    expect(host.stderr).not.toContain(info!.token);
    expect(host.args.join(' ')).not.toContain(info!.token);
    expect(host.spawnedArgs.join(' ')).not.toContain(info!.token);
  });
});
