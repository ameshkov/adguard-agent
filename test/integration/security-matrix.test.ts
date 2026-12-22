import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION, type ToolResult } from '../../src/shared/types.js';
import { buildContainerLabels, containerNameFor, volumeNameFor } from '../../src/host/session.js';
import {
  createImageVariant,
  createStoppedContainer,
  inspectContainerByNameOrId,
  listManagedContainers,
  readContainerLogs,
  removeContainer,
  removeImage,
  removeVolume,
  startUnrelatedContainer,
} from './helpers/docker.js';
import {
  closePortForwarders,
  runCliWithDeps,
  startMcpHost,
  type HostHandle,
} from './helpers/mcp-host.js';
import {
  startHealthMismatchWorkerContainer,
  startRawWorkerContainer,
} from './helpers/worker-harness.js';

const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hosts: HostHandle[] = [];
const sessionNames = new Set<string>();
const extraContainerIds = new Set<string>();
const imageTags = new Set<string>();
const volumes = new Set<string>();
const workspaces: string[] = [];
const restrictedPaths: string[] = [];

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

function expectToolError(result: ToolResult, prefix: string): string {
  expect(result.isError).toBe(true);
  const text = firstText(result);
  expect(text.startsWith(prefix)).toBe(true);
  return text;
}

function uid(): number {
  return typeof process.getuid === 'function' ? process.getuid() : 501;
}

function gid(): number {
  return typeof process.getgid === 'function' ? process.getgid() : 20;
}

describe('security and failure matrix', () => {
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
    for (const tag of imageTags) {
      await removeImage(tag).catch(() => undefined);
    }
    imageTags.clear();
    for (const volume of volumes) {
      await removeVolume(volume).catch(() => undefined);
    }
    volumes.clear();
    for (const restricted of restrictedPaths.splice(0)) {
      chmodSync(restricted, 0o700);
    }
    for (const workspace of workspaces.splice(0)) {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    await closePortForwarders();
  });

  it('worker endpoints reject missing and wrong bearer tokens on health and mcp without leaking the token', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({ workspace, sessionName });
    await host.listTools();
    const containers = await listManagedContainers(sessionName);
    expect(containers).toHaveLength(1);
    const info = await inspectContainerByNameOrId(containers[0]!.id);
    expect(info).not.toBeNull();
    expect(info!.hostPort).toBeDefined();
    expect(info!.token).toBeDefined();
    const token = info!.token!;
    const baseUrl = 'http://127.0.0.1:' + String(info!.hostPort);

    for (const headers of [{}, { Authorization: 'Bearer wrong-token' }]) {
      const health = await fetch(baseUrl + '/health', { headers });
      expect(health.status).toBe(401);
      expect(await health.text()).not.toContain(token);

      const mcp = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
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
    }

    const authorized = await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + token },
    });
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toEqual({
      ok: true,
      state: 'running',
      protocol: 1,
      workerVersion: PACKAGE_VERSION,
    });

    const result = await host.callTool('adguard_status', {});
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).not.toContain(token);
    expect(host.stdoutLines.join('\n')).not.toContain(token);
    expect(host.stderr).not.toContain(token);
    expect(host.spawnedArgs.join(' ')).not.toContain(token);
    expect(await readContainerLogs(info!.id)).not.toContain(token);
  }, 180_000);

  it('missing worker image still allows tools/list, fails tool calls with build guidance, and starts no container', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const imageRef = 'adguard-agent-missing-image:' + randomUUID().slice(0, 8);
    const host = await spawnHost({ workspace, sessionName, imageRef });
    const tools = await host.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('browser_navigate');
    expect(names).toContain('adguard_status');
    expect(names).toContain('adguard_set_user_rules');
    expect(names.some((name) => name === 'browser_run_code_unsafe')).toBe(false);
    expect(names.some((name) => name.startsWith('webmcp_'))).toBe(false);
    expect(await listManagedContainers(sessionName)).toEqual([]);

    const result = await host.callTool('adguard_status', {});
    const text = expectToolError(result, '[docker_unavailable]');
    expect(text).toContain(imageRef);
    expect(text).toContain('npx adguard-agent prepare --image ' + imageRef);
    expect(await listManagedContainers(sessionName)).toEqual([]);
    const lines = host.stdoutLines.filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const message = JSON.parse(line) as { jsonrpc?: string };
      expect(message.jsonrpc).toBe('2.0');
    }
  }, 120_000);

  it('remote Docker endpoint returns docker_unavailable explaining local-only support before Docker work', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const host = await spawnHost({
      workspace,
      sessionName,
      env: { DOCKER_HOST: 'tcp://127.0.0.1:2375' },
      useDockerBridge: false,
    });
    const result = await host.callTool('adguard_status', {});
    const text = expectToolError(result, '[docker_unavailable]');
    expect(text).toContain('Unsupported Docker endpoint "tcp://127.0.0.1:2375"');
    expect(text).toContain('local Unix socket Docker endpoint');
    expect(await listManagedContainers(sessionName)).toEqual([]);
  }, 120_000);

  it('image ID mismatch returns session_config_mismatch with a close action and leaves the container untouched', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const variantTag = 'adguard-agent-variant:' + randomUUID().slice(0, 8);
    imageTags.add(variantTag);
    await createImageVariant('adguard-agent-browser:latest', variantTag);
    const containerName = containerNameFor(workspace, sessionName);
    const labels = buildContainerLabels({
      sessionName,
      workspace,
      imageRef: 'adguard-agent-browser:latest',
      persistent: false,
      uid: uid(),
      gid: gid(),
    });
    const containerId = await createStoppedContainer({
      name: containerName,
      image: variantTag,
      labels,
    });
    extraContainerIds.add(containerId);
    const host = await spawnHost({ workspace, sessionName });
    const result = await host.callTool('adguard_status', {});
    const text = expectToolError(result, '[session_config_mismatch]');
    expect(text).toContain('adguard-agent close -s ' + sessionName);
    const inspected = await inspectContainerByNameOrId(containerId);
    expect(inspected).not.toBeNull();
    expect(inspected!.id).toBe(containerId);
  }, 180_000);

  it('worker protocol or version mismatch returns session_config_mismatch with close guidance', async () => {
    const workspace = newWorkspace();
    const protocolSession = newSessionName();
    const protocolWorker = await startHealthMismatchWorkerContainer({
      workspace,
      sessionName: protocolSession,
      protocol: 99,
    });
    extraContainerIds.add(protocolWorker.containerId);
    const protocolHost = await spawnHost({ workspace, sessionName: protocolSession });
    const protocolResult = await protocolHost.callTool('adguard_status', {});
    const protocolText = expectToolError(protocolResult, '[session_config_mismatch]');
    expect(protocolText).toMatch(/Worker protocol 99 does not match expected protocol 1/);
    expect(protocolText).toContain('adguard-agent close -s ' + protocolSession);
    expect(protocolText).toMatch(/rebuild|update/);
    const protocolContainer = await inspectContainerByNameOrId(protocolWorker.containerId);
    expect(protocolContainer?.running).toBe(true);

    const versionSession = newSessionName();
    const versionWorker = await startHealthMismatchWorkerContainer({
      workspace,
      sessionName: versionSession,
      workerVersion: '9.9.9',
    });
    extraContainerIds.add(versionWorker.containerId);
    const versionHost = await spawnHost({ workspace, sessionName: versionSession });
    const versionResult = await versionHost.callTool('adguard_status', {});
    const versionText = expectToolError(versionResult, '[session_config_mismatch]');
    expect(versionText).toContain(
      'Worker version 9.9.9 does not match expected version ' + PACKAGE_VERSION,
    );
    expect(versionText).toContain('adguard-agent close -s ' + versionSession);
    expect(versionText).toMatch(/rebuild|update/);
    const versionContainer = await inspectContainerByNameOrId(versionWorker.containerId);
    expect(versionContainer?.running).toBe(true);
  }, 180_000);

  it('persistent mode and UID label mismatches return session_config_mismatch with a close action', async () => {
    const workspace = newWorkspace();
    const persistentSession = newSessionName();
    volumes.add(volumeNameFor(workspace, persistentSession));
    const persistentWorker = await startRawWorkerContainer({
      workspace,
      sessionName: persistentSession,
      persistent: true,
      labelsUid: uid(),
      labelsGid: gid(),
    });
    extraContainerIds.add(persistentWorker.containerId);
    const temporaryHost = await spawnHost({ workspace, sessionName: persistentSession });
    const persistentResult = await temporaryHost.callTool('adguard_status', {});
    const persistentText = expectToolError(persistentResult, '[session_config_mismatch]');
    expect(persistentText).toContain('adguard-agent close -s ' + persistentSession);
    const persistentContainer = await inspectContainerByNameOrId(persistentWorker.containerId);
    expect(persistentContainer?.running).toBe(true);

    const uidSession = newSessionName();
    const differentUid = uid() === 12345 ? 12346 : 12345;
    const uidWorker = await startRawWorkerContainer({
      workspace,
      sessionName: uidSession,
      persistent: false,
      labelsUid: differentUid,
      labelsGid: gid(),
      runtimeUid: uid(),
      runtimeGid: gid(),
    });
    extraContainerIds.add(uidWorker.containerId);
    const uidHost = await spawnHost({ workspace, sessionName: uidSession });
    const uidResult = await uidHost.callTool('adguard_status', {});
    const uidText = expectToolError(uidResult, '[session_config_mismatch]');
    expect(uidText).toContain('adguard-agent close -s ' + uidSession);
    const uidContainer = await inspectContainerByNameOrId(uidWorker.containerId);
    expect(uidContainer?.running).toBe(true);
  }, 180_000);

  it('unrelated container holding the session name returns conflict and is never removed', async () => {
    const workspace = newWorkspace();
    const sessionName = newSessionName();
    const containerName = containerNameFor(workspace, sessionName);
    const unrelatedId = await startUnrelatedContainer(containerName);
    extraContainerIds.add(unrelatedId);
    const host = await spawnHost({ workspace, sessionName });
    const result = await host.callTool('adguard_status', {});
    const text = expectToolError(result, '[conflict]');
    expect(text).toContain(containerName);
    const inspected = await inspectContainerByNameOrId(unrelatedId);
    expect(inspected).not.toBeNull();
    expect(inspected!.running).toBe(true);
    expect(inspected!.id).toBe(unrelatedId);
    expect(await listManagedContainers(sessionName)).toEqual([]);
  }, 120_000);

  it('missing Docker CLI and stopped Docker daemon return docker_unavailable with actionable messages', async () => {
    const workspace = newWorkspace();
    const missingCliSession = newSessionName();
    const missingCliHost = await spawnHost({
      workspace,
      sessionName: missingCliSession,
      env: { PATH: '' },
      useDockerBridge: false,
    });
    const missingCliResult = await missingCliHost.callTool('adguard_status', {});
    const missingCliText = expectToolError(missingCliResult, '[docker_unavailable]');
    expect(missingCliText).toContain('docker');
    expect(missingCliText).toContain('Docker CLI not found');
    expect(missingCliText).toContain('Install Docker');
    expect(await listManagedContainers(missingCliSession)).toEqual([]);

    const stoppedDaemonSession = newSessionName();
    const missingSocket = 'unix:///tmp/adguard-agent-missing-' + randomUUID() + '.sock';
    const stoppedDaemonHost = await spawnHost({
      workspace,
      sessionName: stoppedDaemonSession,
      env: { DOCKER_HOST: missingSocket },
      useDockerBridge: false,
    });
    const stoppedDaemonResult = await stoppedDaemonHost.callTool('adguard_status', {});
    const stoppedDaemonText = expectToolError(stoppedDaemonResult, '[docker_unavailable]');
    expect(stoppedDaemonText).toContain('Cannot connect to the Docker daemon');
    expect(stoppedDaemonText).toContain('Start Docker');
    expect(await listManagedContainers(stoppedDaemonSession)).toEqual([]);
  }, 120_000);

  it('root host identity and invalid workspaces are rejected before Docker work', async () => {
    const workspace = newWorkspace();
    const validIdentity = () => ({ uid: 501, gid: 20 });
    const baseEnv: NodeJS.ProcessEnv = { PATH: '' };

    const root = await runCliWithDeps({
      args: ['--session', 'sess', '--workspace', workspace],
      cwd: workspace,
      env: baseEnv,
      hostIdentity: () => ({ uid: 0, gid: 0 }),
      useDockerBridge: false,
    });
    expect(root.code).toBe(1);
    expect(root.stdout).toBe('');
    expect(root.stderr).toContain('Refusing to run as root (UID 0)');
    expect(root.stderr).toMatch(/non-root host user/i);

    const missingPath = path.join(workspace, 'does-not-exist');
    const missing = await runCliWithDeps({
      args: ['--session', 'sess', '--workspace', missingPath],
      cwd: workspace,
      env: baseEnv,
      hostIdentity: validIdentity,
      useDockerBridge: false,
    });
    expect(missing.code).toBe(1);
    expect(missing.stdout).toBe('');
    expect(missing.stderr).toContain(
      'Workspace directory does not exist or is not accessible: ' + missingPath,
    );

    const filePath = path.join(workspace, 'regular-file.txt');
    writeFileSync(filePath, 'not a directory');
    const file = await runCliWithDeps({
      args: ['--session', 'sess', '--workspace', filePath],
      cwd: workspace,
      env: baseEnv,
      hostIdentity: validIdentity,
      useDockerBridge: false,
    });
    expect(file.code).toBe(1);
    expect(file.stdout).toBe('');
    expect(file.stderr).toContain('Workspace path is not a directory: ' + filePath);

    const readOnly = path.join(workspace, 'read-only');
    mkdirSync(readOnly);
    chmodSync(readOnly, 0o500);
    restrictedPaths.push(readOnly);
    const notWritable = await runCliWithDeps({
      args: ['--session', 'sess', '--workspace', readOnly],
      cwd: workspace,
      env: baseEnv,
      hostIdentity: validIdentity,
      useDockerBridge: false,
    });
    expect(notWritable.code).toBe(1);
    expect(notWritable.stdout).toBe('');
    expect(notWritable.stderr).toContain(
      'Workspace directory is not readable and writable: ' + readOnly,
    );

    const invalidSession = await runCliWithDeps({
      args: ['--session', 'bad/name', '--workspace', workspace],
      cwd: workspace,
      env: baseEnv,
      hostIdentity: validIdentity,
      useDockerBridge: false,
    });
    expect(invalidSession.code).toBe(1);
    expect(invalidSession.stdout).toBe('');
    expect(invalidSession.stderr).toContain('Invalid session name "bad/name"');
    expect(invalidSession.stderr).toContain('[A-Za-z0-9._-]{1,64}');

    const invalidImageRef = 'bad image!!';
    const invalidImage = await runCliWithDeps({
      args: ['--session', 'sess', '--workspace', workspace, '--image', invalidImageRef],
      cwd: workspace,
      env: baseEnv,
      hostIdentity: validIdentity,
      useDockerBridge: false,
    });
    expect(invalidImage.code).toBe(1);
    expect(invalidImage.stdout).toBe('');
    expect(invalidImage.stderr).toContain('Invalid image reference: ' + invalidImageRef);
  }, 120_000);
});
