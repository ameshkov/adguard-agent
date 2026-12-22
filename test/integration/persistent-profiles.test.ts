import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION, type ToolResult } from '../../src/shared/types.js';
import { volumeNameFor } from '../../src/host/session.js';
import { startFixtureServer, type FixtureServer } from '../fixtures/page-server.js';
import {
  inspectContainerByNameOrId,
  listManagedContainers,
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
  type HostHandle,
} from './helpers/mcp-host.js';
import { startRawWorkerContainer } from './helpers/worker-harness.js';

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

async function closeWithBrowserClose(host: HostHandle, sessionName: string): Promise<void> {
  const result = await host.callTool('browser_close', {});
  expect(result.isError).not.toBe(true);
  await waitFor(async () => (await listManagedContainers(sessionName)).length === 0, 30_000);
  await host.close().catch(() => undefined);
}

function uid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 501;
}

function gid(): number {
  return typeof process.getgid === 'function' ? process.getgid() : 20;
}

function writeVolumeScript(filePath: string, content: string): string {
  return (
    "const fs = require('fs'); const path = require('path');" +
    ' const target = ' +
    JSON.stringify(filePath) +
    '; fs.mkdirSync(path.dirname(target), { recursive: true });' +
    ' fs.writeFileSync(target, ' +
    JSON.stringify(content) +
    ", 'utf8');"
  );
}

describe('persistent profiles', () => {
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

  it('temporary session starts clean after close and restart', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host1 = await spawnHost({ workspace, sessionName });
    const rule = '||temporary-session.example^';
    parseJsonResult(await host1.callTool('adguard_add_user_rules', { rules: [rule] }));
    parseJsonResult(
      await host1.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    const before = await listManagedContainers(sessionName);
    expect(before).toHaveLength(1);
    await closeWithBrowserClose(host1, sessionName);
    const host2 = await spawnHost({ workspace, sessionName });
    const rules = parseJsonResult<{ rules: string; lines: string[] }>(
      await host2.callTool('adguard_get_user_rules', {}),
    );
    expect(rules.rules).toBe('');
    expect(rules.lines).toEqual([]);
    const settings = parseJsonResult<{ settings: Record<string, unknown> }>(
      await host2.callTool('adguard_get_settings', { keys: ['disable-show-page-statistic'] }),
    );
    expect(settings.settings['disable-show-page-statistic']).toBe(false);
    const after = await listManagedContainers(sessionName);
    expect(after).toHaveLength(1);
    expect(after[0]!.id).not.toBe(before[0]!.id);
  }, 180_000);

  it('persistent session restores AdGuard state after close and restart with the same UID and GID', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const volume = trackVolume(workspace, sessionName);
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    const rule = '||persistent-state.example^';
    parseJsonResult(await host1.callTool('adguard_add_user_rules', { rules: [rule] }));
    parseJsonResult(
      await host1.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    await closeWithBrowserClose(host1, sessionName);
    const metaRaw = await runVolumeNode(
      volume,
      "const fs = require('fs'); process.stdout.write(fs.readFileSync('/data/meta.json', 'utf8'));",
      { uid: uid(), gid: gid() },
    );
    const meta = JSON.parse(metaRaw) as Record<string, unknown>;
    expect(meta.profileVersion).toBe(1);
    expect(typeof meta.workerVersion).toBe('string');
    expect(typeof meta.extensionVersion).toBe('string');
    expect(typeof meta.chromiumVersion).toBe('string');
    expect(meta.uid).toBe(uid());
    expect(meta.gid).toBe(gid());

    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    const rules = parseJsonResult<{ rules: string }>(
      await host2.callTool('adguard_get_user_rules', {}),
    );
    expect(rules.rules).toContain(rule);
    const settings = parseJsonResult<{ settings: Record<string, unknown> }>(
      await host2.callTool('adguard_get_settings', { keys: ['disable-show-page-statistic'] }),
    );
    expect(settings.settings['disable-show-page-statistic']).toBe(true);
  }, 180_000);

  it('immediate browser_close preserves setting change in a persistent session', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    parseJsonResult(
      await host1.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    await closeWithBrowserClose(host1, sessionName);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    const settings = parseJsonResult<{ settings: Record<string, unknown> }>(
      await host2.callTool('adguard_get_settings', { keys: ['disable-show-page-statistic'] }),
    );
    expect(settings.settings['disable-show-page-statistic']).toBe(true);
  }, 180_000);

  it('immediate browser_close preserves protection change in a persistent session', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    parseJsonResult(await host1.callTool('adguard_set_protection', { enabled: false }));
    await closeWithBrowserClose(host1, sessionName);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    const status = parseJsonResult<{ protectionEnabled: boolean }>(
      await host2.callTool('adguard_status', {}),
    );
    expect(status.protectionEnabled).toBe(false);
  }, 180_000);

  it('immediate browser_close preserves allowlist replacement in a persistent session', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    parseJsonResult(await host1.callTool('adguard_set_allowlist', { domains: ['example.com'] }));
    await closeWithBrowserClose(host1, sessionName);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    const allowlist = parseJsonResult<{ mode: string; domains: string[]; content: string }>(
      await host2.callTool('adguard_get_allowlist', {}),
    );
    expect(allowlist.domains).toEqual(['example.com']);
    expect(allowlist.content).toBe('example.com');
  }, 180_000);

  it('immediate browser_close preserves filter enable in a persistent session', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    parseJsonResult(
      await host1.callTool('adguard_set_filter_enabled', { filterId: 2, enabled: false }),
    );
    await closeWithBrowserClose(host1, sessionName);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    parseJsonResult(
      await host2.callTool('adguard_set_filter_enabled', { filterId: 2, enabled: true }),
    );
    await closeWithBrowserClose(host2, sessionName);
    const host3 = await spawnHost({ workspace, sessionName, persistent: true });
    const filters = parseJsonResult<{
      filters: Array<{ id: number; enabled: boolean }>;
    }>(await host3.callTool('adguard_get_filters', {}));
    expect(filters.filters.find((filter) => filter.id === 2)?.enabled).toBe(true);
  }, 240_000);

  it('immediate browser_close preserves filter disable in a persistent session', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    parseJsonResult(
      await host1.callTool('adguard_set_filter_enabled', { filterId: 2, enabled: false }),
    );
    await closeWithBrowserClose(host1, sessionName);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    const filters = parseJsonResult<{
      filters: Array<{ id: number; enabled: boolean }>;
    }>(await host2.callTool('adguard_get_filters', {}));
    expect(filters.filters.find((filter) => filter.id === 2)?.enabled).toBe(false);
  }, 180_000);

  it('immediate browser_close preserves custom filter add in a persistent session', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const addHosts = ['host.docker.internal:host-gateway'];
    const customUrl = fixture.filterUrl('/filters/block-script.txt');
    const host1 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    parseJsonResult(
      await host1.callTool('adguard_add_custom_filter', {
        url: customUrl,
        name: 'Immediate Filter',
        trusted: false,
      }),
    );
    await closeWithBrowserClose(host1, sessionName);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    const filters = parseJsonResult<{
      filters: Array<{ custom?: boolean; url?: string; name: string }>;
    }>(await host2.callTool('adguard_get_filters', {}));
    expect(
      filters.filters.some((filter) => filter.custom === true && filter.url === customUrl),
    ).toBe(true);
  }, 180_000);

  it('immediate browser_close preserves custom filter remove in a persistent session', async () => {
    const fixture = await startFixtureServer();
    fixtures.push(fixture);
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const addHosts = ['host.docker.internal:host-gateway'];
    const customUrl = fixture.filterUrl('/filters/block-script.txt');
    const host1 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    const added = parseJsonResult<{ filterId: number }>(
      await host1.callTool('adguard_add_custom_filter', {
        url: customUrl,
        name: 'Remove Filter',
        trusted: false,
      }),
    );
    await closeWithBrowserClose(host1, sessionName);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    const filtersBefore = parseJsonResult<{
      filters: Array<{ id: number; custom?: boolean; url?: string }>;
    }>(await host2.callTool('adguard_get_filters', {}));
    expect(
      filtersBefore.filters.some((filter) => filter.custom === true && filter.url === customUrl),
    ).toBe(true);
    parseJsonResult(
      await host2.callTool('adguard_remove_custom_filter', { filterId: added.filterId }),
    );
    await closeWithBrowserClose(host2, sessionName);
    const host3 = await spawnHost({ workspace, sessionName, persistent: true, addHosts });
    const filtersAfter = parseJsonResult<{
      filters: Array<{ id: number; custom?: boolean; url?: string }>;
    }>(await host3.callTool('adguard_get_filters', {}));
    expect(
      filtersAfter.filters.some(
        (filter) => filter.id === added.filterId || filter.url === customUrl,
      ),
    ).toBe(false);
  }, 240_000);

  it('immediate browser_close preserves user rules in a persistent session', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    const rule = '||persistent-user-rule.example^';
    parseJsonResult(await host1.callTool('adguard_add_user_rules', { rules: [rule] }));
    await closeWithBrowserClose(host1, sessionName);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    const rules = parseJsonResult<{ rules: string }>(
      await host2.callTool('adguard_get_user_rules', {}),
    );
    expect(rules.rules).toContain(rule);
  }, 180_000);

  it('immediate browser_close preserves reset extension in a persistent session', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    trackVolume(workspace, sessionName);
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    parseJsonResult(
      await host1.callTool('adguard_set_setting', {
        key: 'disable-show-page-statistic',
        value: true,
      }),
    );
    parseJsonResult(
      await host1.callTool('adguard_add_user_rules', { rules: ['||reset-rule.example^'] }),
    );
    parseJsonResult(await host1.callTool('adguard_reset_extension', {}));
    await closeWithBrowserClose(host1, sessionName);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    const settings = parseJsonResult<{ settings: Record<string, unknown> }>(
      await host2.callTool('adguard_get_settings', { keys: ['disable-show-page-statistic'] }),
    );
    expect(settings.settings['disable-show-page-statistic']).toBe(false);
    const rules = parseJsonResult<{ rules: string; lines: string[] }>(
      await host2.callTool('adguard_get_user_rules', {}),
    );
    expect(rules.rules).toBe('');
    expect(rules.lines).toEqual([]);
  }, 180_000);

  it('persistent profile rejects newer profileVersion with delete-data or newer-image guidance', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const volume = trackVolume(workspace, sessionName);
    const meta = {
      profileVersion: 2,
      workerVersion: PACKAGE_VERSION,
      extensionVersion: '5.6.3',
      chromiumVersion: '143.0.0.0',
      uid: uid(),
      gid: gid(),
    };
    await runVolumeNode(volume, writeVolumeScript('/data/meta.json', JSON.stringify(meta)), {
      uid: uid(),
      gid: gid(),
    });
    const host = await spawnHost({ workspace, sessionName, persistent: true });
    const result = await host.callTool('adguard_status', {});
    const text = expectToolError(result, '[profile_incompatible]');
    expect(text).toMatch(/delete-data/i);
    expect(text).toMatch(/newer image/i);
    const unchanged = await runVolumeNode(
      volume,
      "const fs = require('fs'); process.stdout.write(fs.readFileSync('/data/meta.json', 'utf8'));",
      { uid: uid(), gid: gid() },
    );
    expect(JSON.parse(unchanged)).toEqual(meta);
  }, 120_000);

  it('persistent profile rejects corrupt metadata and recommends delete-data', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const volume = trackVolume(workspace, sessionName);
    await runVolumeNode(volume, writeVolumeScript('/data/meta.json', '{corrupt'), {
      uid: uid(),
      gid: gid(),
    });
    const host = await spawnHost({ workspace, sessionName, persistent: true });
    const result = await host.callTool('adguard_status', {});
    const text = expectToolError(result, '[profile_incompatible]');
    expect(text).toMatch(/delete-data/i);
  }, 120_000);

  it('persistent profile rejects missing metadata over a non-empty profile directory and delete-data recovers', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const volume = trackVolume(workspace, sessionName);
    await runVolumeNode(volume, writeVolumeScript('/data/profile/Default/Preferences', '{}'), {
      uid: uid(),
      gid: gid(),
    });
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    const failed = await host1.callTool('adguard_status', {});
    const failedText = expectToolError(failed, '[profile_incompatible]');
    expect(failedText).toMatch(/delete-data/i);
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    await host1.close();
    const closed = await runCliCommand({
      args: ['close', '-s', sessionName, '--workspace', workspace],
      cwd: workspace,
    });
    expect(closed.code).toBe(0);
    const deleted = await runCliCommand({
      args: ['delete-data', '-s', sessionName, '--workspace', workspace],
      cwd: workspace,
    });
    expect(deleted.code).toBe(0);
    expect(await volumeExists(volume)).toBe(false);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    const recovered = await host2.callTool('adguard_status', {});
    expect(recovered.isError).not.toBe(true);
    const metaRaw = await runVolumeNode(
      volume,
      "const fs = require('fs'); process.stdout.write(fs.readFileSync('/data/meta.json', 'utf8'));",
      { uid: uid(), gid: gid() },
    );
    expect(JSON.parse(metaRaw).profileVersion).toBe(1);
  }, 180_000);

  it('persistent profile rejects owner UID or GID mismatch and the original identity succeeds', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const volume = trackVolume(workspace, sessionName);
    const host1 = await spawnHost({ workspace, sessionName, persistent: true });
    const rule = '||owner-profile.example^';
    parseJsonResult(await host1.callTool('adguard_add_user_rules', { rules: [rule] }));
    await closeWithBrowserClose(host1, sessionName);

    const raw = await startRawWorkerContainer({
      workspace,
      sessionName,
      persistent: true,
      labelsUid: uid(),
      labelsGid: gid(),
      runtimeUid: 65534,
      runtimeGid: 65534,
    });
    volumes.add(volume);
    const host2 = await spawnHost({ workspace, sessionName, persistent: true });
    const result = await host2.callTool('adguard_status', {});
    const text = expectToolError(result, '[profile_incompatible]');
    expect(text).toMatch(/original identity/i);
    expect(text).toMatch(/delete-data/i);
    await host2.close();
    await removeContainer(raw.containerId);
    expect(await waitForContainerRemoved(raw.containerId, 30_000)).toBe(true);

    const original = await startRawWorkerContainer({
      workspace,
      sessionName,
      persistent: true,
      labelsUid: uid(),
      labelsGid: gid(),
    });
    const host3 = await spawnHost({ workspace, sessionName, persistent: true });
    const rules = parseJsonResult<{ rules: string }>(
      await host3.callTool('adguard_get_user_rules', {}),
    );
    expect(rules.rules).toContain(rule);
    expect(await inspectContainerByNameOrId(original.containerId)).not.toBeNull();
  }, 240_000);
});
