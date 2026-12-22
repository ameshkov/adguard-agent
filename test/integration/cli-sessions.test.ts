import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { volumeNameFor } from '../../src/host/session.js';
import {
  listManagedContainers,
  removeContainer,
  removeVolume,
  volumeExists,
  waitForContainerRemoved,
} from './helpers/docker.js';
import {
  closePortForwarders,
  runCliCommand,
  startMcpHost,
  type HostHandle,
} from './helpers/mcp-host.js';

const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hosts: HostHandle[] = [];
const sessionNames = new Set<string>();
const workspaces: string[] = [];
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

async function spawnHost(options: Parameters<typeof startMcpHost>[0]): Promise<HostHandle> {
  const host = await startMcpHost(options);
  hosts.push(host);
  return host;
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

describe('CLI session commands', () => {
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
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await closePortForwarders();
  });

  it('CLI list shows running sessions with session name, state, image, and persistence mode and list --all includes other workspaces', async () => {
    const workspace1 = newWorkspace();
    const workspace2 = newWorkspace();
    const session1 = newSessionName();
    const session2 = newSessionName();
    volumes.add(volumeNameFor(workspace2, session2));
    const host1 = await spawnHost({ workspace: workspace1, sessionName: session1 });
    const host2 = await spawnHost({
      workspace: workspace2,
      sessionName: session2,
      persistent: true,
    });
    await host1.listTools();
    await host2.listTools();
    const scoped = await runCliCommand({
      args: ['list', '--workspace', workspace1],
      cwd: workspace1,
    });
    expect(scoped.code).toBe(0);
    expect(scoped.stderr).toBe('');
    const scopedLines = scoped.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(scopedLines).toContain(session1 + '\trunning\tadguard-agent-browser:latest\ttemporary');
    expect(scopedLines.some((line) => line.includes(session2))).toBe(false);

    const all = await runCliCommand({ args: ['list', '--all'], cwd: workspace1 });
    expect(all.code).toBe(0);
    expect(all.stderr).toBe('');
    const allLines = all.stdout
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(allLines).toContain(session1 + '\trunning\tadguard-agent-browser:latest\ttemporary');
    expect(allLines).toContain(session2 + '\trunning\tadguard-agent-browser:latest\tpersistent');
    const sessionNamesInOutput = allLines.map((line) => line.split('\t')[0] ?? '');
    expect(sessionNamesInOutput).toEqual([...sessionNamesInOutput].sort());
  }, 120_000);

  it('CLI close removes one session and reports a missing session with a non-zero exit code', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName });
    await host.listTools();
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const containerId = containers[0]!.id;
    const closed = await runCliCommand({
      args: ['close', '-s', sessionName, '--workspace', workspace],
      cwd: workspace,
    });
    expect(closed.code).toBe(0);
    expect(await waitForContainerRemoved(containerId, 30_000)).toBe(true);
    const missing = await runCliCommand({
      args: ['close', '-s', sessionName, '--workspace', workspace],
      cwd: workspace,
    });
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain(sessionName);
    expect(missing.stderr).toMatch(/not running|not found|missing/i);
  }, 120_000);

  it('CLI close-all removes every session in the current workspace and leaves other workspaces running', async () => {
    const workspace1 = newWorkspace();
    const workspace2 = newWorkspace();
    const session1 = newSessionName();
    const session2 = newSessionName();
    const sessionOther = newSessionName();
    const host1 = await spawnHost({ workspace: workspace1, sessionName: session1 });
    const host2 = await spawnHost({ workspace: workspace1, sessionName: session2 });
    const hostOther = await spawnHost({ workspace: workspace2, sessionName: sessionOther });
    await host1.listTools();
    await host2.listTools();
    await hostOther.listTools();
    const containers1 = (await listManagedContainers(session1)).map((container) => container.id);
    const containers2 = (await listManagedContainers(session2)).map((container) => container.id);
    const containersOther = (await listManagedContainers(sessionOther)).map(
      (container) => container.id,
    );
    expect(containers1).toHaveLength(1);
    expect(containers2).toHaveLength(1);
    expect(containersOther).toHaveLength(1);
    const result = await runCliCommand({
      args: ['close-all', '--workspace', workspace1],
      cwd: workspace1,
    });
    expect(result.code).toBe(0);
    expect(await waitForContainerRemoved(containers1[0]!, 30_000)).toBe(true);
    expect(await waitForContainerRemoved(containers2[0]!, 30_000)).toBe(true);
    const otherAfter = await listManagedContainers(sessionOther);
    expect(otherAfter).toHaveLength(1);
    expect(otherAfter[0]!.id).toBe(containersOther[0]);
    expect(otherAfter[0]!.running).toBe(true);
  }, 120_000);

  it('CLI delete-data refuses a running session and removes the persistent volume after close', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const volume = volumeNameFor(workspace, sessionName);
    volumes.add(volume);
    const host = await spawnHost({
      workspace,
      sessionName,
      persistent: true,
    });
    await host.listTools();
    await waitFor(async () => await volumeExists(volume), 30_000);
    const refused = await runCliCommand({
      args: ['delete-data', '-s', sessionName, '--workspace', workspace],
      cwd: workspace,
    });
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toMatch(/close/i);
    expect(await volumeExists(volume)).toBe(true);
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const closed = await runCliCommand({
      args: ['close', '-s', sessionName, '--workspace', workspace],
      cwd: workspace,
    });
    expect(closed.code).toBe(0);
    expect(await waitForContainerRemoved(containers[0]!.id, 30_000)).toBe(true);
    const removed = await runCliCommand({
      args: ['delete-data', '-s', sessionName, '--workspace', workspace],
      cwd: workspace,
    });
    expect(removed.code).toBe(0);
    expect(await volumeExists(volume)).toBe(false);
  }, 120_000);
});
