import { describe, expect, it, vi } from 'vitest';
import {
  PACKAGE_VERSION,
  ToolFailureError,
  type ContainerInfo,
  type ServeConfig,
  type ToolResult,
} from '../../../src/shared/types.js';
import { attachSession } from '../../../src/host/attach.js';
import {
  DockerNameConflictError,
  createDockerAdapter,
  type DockerAdapter,
  type DockerCommandResult,
  type DockerCommandRunner,
} from '../../../src/host/docker.js';
import { containerNameFor, volumeNameFor } from '../../../src/host/session.js';
import { WorkerClosingError, type WorkerClient } from '../../../src/host/worker-client.js';

const imageId = 'sha256:' + 'a'.repeat(64);
const otherImageId = 'sha256:' + 'b'.repeat(64);
const config: ServeConfig = {
  sessionName: 'sess',
  workspace: '/abs/workspace',
  imageRef: 'adguard-agent-browser:latest',
  addHosts: ['host.docker.internal:host-gateway'],
  persistent: false,
  uid: 501,
  gid: 20,
};
const containerName = containerNameFor(config.workspace, config.sessionName);
const labels = {
  'adguard-agent.managed': 'true',
  'adguard-agent.session': 'sess',
  'adguard-agent.workspace': '/abs/workspace',
  'adguard-agent.persistent': 'false',
  'adguard-agent.image': 'adguard-agent-browser:latest',
  'adguard-agent.uid': '501',
  'adguard-agent.gid': '20',
};

function makeFakeWorkerClient() {
  const listTools = vi.fn(async () => []);
  const callTool = vi.fn(async (): Promise<ToolResult> => ({
    content: [{ type: 'text', text: 'ok' }],
  }));
  const terminateSession = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  const worker: WorkerClient = { listTools, callTool, terminateSession, close };
  return { worker, listTools, callTool, terminateSession, close };
}

function inertDockerMethods() {
  return {
    buildImage: vi.fn(async () => undefined),
    listManagedContainers: vi.fn(async () => []),
    stopContainer: vi.fn(async () => ({ forced: false })),
    forceRemoveContainer: vi.fn(async () => undefined),
    waitForContainerRemoval: vi.fn(async () => true),
    removeVolume: vi.fn(async () => true),
  };
}

function makeDockerInfo(overrides: Partial<ContainerInfo> = {}): ContainerInfo {
  return {
    id: 'container-id',
    name: containerName,
    imageId,
    running: true,
    labels: { ...labels },
    hostPort: 45678,
    token: 'generated-token',
    ...overrides,
  };
}

function makeDockerRunner(containerInspect: unknown): DockerCommandRunner {
  return {
    async run(args: string[]): Promise<DockerCommandResult> {
      if (args[0] === 'image') {
        return { stdout: imageId + '\n', stderr: '' };
      }
      if (args[0] === 'inspect') {
        return { stdout: JSON.stringify(containerInspect), stderr: '' };
      }
      throw new Error('unexpected docker call: ' + args.join(' '));
    },
  };
}

const localDockerEnv = { DOCKER_HOST: 'unix:///var/run/docker.sock' };

describe('attachSession', () => {
  it('attachSession checks local endpoint and resolves image id before running', async () => {
    const order: string[] = [];
    const assertLocalEndpoint = vi.fn(async () => {
      order.push('assertLocalEndpoint');
    });
    const resolveImageId = vi.fn(async (ref: string) => {
      order.push('resolveImageId');
      expect(ref).toBe(config.imageRef);
      return imageId;
    });
    let inspectCount = 0;
    const inspectContainer = vi.fn(async () => {
      order.push('inspectContainer');
      inspectCount += 1;
      return inspectCount === 1 ? null : makeDockerInfo();
    });
    const runSessionContainer = vi.fn(async () => {
      order.push('runSessionContainer');
      return 'container-id';
    });
    const logs = vi.fn(async () => '');
    const docker: DockerAdapter = {
      assertLocalEndpoint,
      resolveImageId,
      inspectContainer,
      runSessionContainer,
      logs,
      ...inertDockerMethods(),
    };
    const fakeWorker = makeFakeWorkerClient();
    const waitForWorkerHealth = vi.fn(
      async (_options: { hostPort: number; token: string; getLogs?: () => Promise<string> }) => ({
        ok: true,
        state: 'running',
        protocol: 1,
        workerVersion: PACKAGE_VERSION,
      }),
    );
    const connectWorkerClient = vi.fn(async () => fakeWorker.worker);
    const generateToken = vi.fn(() => 'generated-token');
    const attached = await attachSession({
      config,
      docker,
      generateToken,
      waitForWorkerHealth: waitForWorkerHealth as never,
      connectWorkerClient: connectWorkerClient as never,
    });
    expect(order.slice(0, 4)).toEqual([
      'assertLocalEndpoint',
      'resolveImageId',
      'inspectContainer',
      'runSessionContainer',
    ]);
    expect(attached).toMatchObject({
      containerName,
      containerId: 'container-id',
      imageId,
      hostPort: 45678,
      token: 'generated-token',
      worker: fakeWorker.worker,
    });
  });

  it('attachSession starts one container when no matching container exists, inspects port/token, waits health, and connects worker', async () => {
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(makeDockerInfo()),
      runSessionContainer: vi.fn(async () => 'container-id'),
      logs: vi.fn(async () => 'container logs'),
      ...inertDockerMethods(),
    };
    const fakeWorker = makeFakeWorkerClient();
    const waitForWorkerHealth = vi.fn(
      async (_options: { hostPort: number; token: string; getLogs?: () => Promise<string> }) => ({
        ok: true,
        state: 'running',
        protocol: 1,
        workerVersion: PACKAGE_VERSION,
      }),
    );
    const connectWorkerClient = vi.fn(async () => fakeWorker.worker);
    const generateToken = vi.fn(() => 'generated-token');
    const attached = await attachSession({
      config,
      docker,
      generateToken,
      waitForWorkerHealth: waitForWorkerHealth as never,
      connectWorkerClient: connectWorkerClient as never,
    });
    expect(generateToken).toHaveBeenCalledTimes(1);
    expect(docker.runSessionContainer).toHaveBeenCalledTimes(1);
    expect(docker.runSessionContainer).toHaveBeenCalledWith(
      {
        containerName,
        workspace: config.workspace,
        imageRef: config.imageRef,
        labels,
        uid: config.uid,
        gid: config.gid,
        persistent: false,
        addHosts: config.addHosts,
      },
      'generated-token',
    );
    expect(docker.inspectContainer).toHaveBeenCalledTimes(2);
    expect(docker.inspectContainer).toHaveBeenNthCalledWith(1, containerName);
    expect(docker.inspectContainer).toHaveBeenNthCalledWith(2, 'container-id');
    expect(waitForWorkerHealth).toHaveBeenCalledTimes(1);
    const healthOptions = waitForWorkerHealth.mock.calls[0]?.[0] as {
      hostPort: number;
      token: string;
      getLogs: () => Promise<string>;
    };
    expect(healthOptions.hostPort).toBe(45678);
    expect(healthOptions.token).toBe('generated-token');
    expect(await healthOptions.getLogs()).toBe('container logs');
    expect(docker.logs).toHaveBeenCalledWith('container-id');
    expect(connectWorkerClient).toHaveBeenCalledTimes(1);
    expect(connectWorkerClient).toHaveBeenCalledWith({
      hostPort: 45678,
      token: 'generated-token',
    });
    expect(attached).toEqual({
      containerName,
      containerId: 'container-id',
      imageId,
      hostPort: 45678,
      token: 'generated-token',
      worker: fakeWorker.worker,
    });
  });

  it('attachSession reuses a running matching container without docker run when image id, labels, and health match', async () => {
    const existing = makeDockerInfo({
      id: 'existing-container-id',
      hostPort: 40000,
      token: 'existing-token',
    });
    const runSessionContainer = vi.fn(async () => 'should-not-run');
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer: vi.fn(async () => existing),
      runSessionContainer,
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
    };
    const fakeWorker = makeFakeWorkerClient();
    const waitForWorkerHealth = vi.fn(
      async (_options: { hostPort: number; token: string; getLogs?: () => Promise<string> }) => ({
        ok: true,
        state: 'running',
        protocol: 1,
        workerVersion: PACKAGE_VERSION,
      }),
    );
    const connectWorkerClient = vi.fn(async () => fakeWorker.worker);
    const generateToken = vi.fn(() => 'should-not-generate');
    const attached = await attachSession({
      config,
      docker,
      generateToken,
      waitForWorkerHealth: waitForWorkerHealth as never,
      connectWorkerClient: connectWorkerClient as never,
    });
    expect(docker.inspectContainer).toHaveBeenCalledWith(containerName);
    expect(runSessionContainer).not.toHaveBeenCalled();
    expect(generateToken).not.toHaveBeenCalled();
    expect(waitForWorkerHealth).toHaveBeenCalledWith(
      expect.objectContaining({ hostPort: 40000, token: 'existing-token' }),
    );
    expect(connectWorkerClient).toHaveBeenCalledWith({
      hostPort: 40000,
      token: 'existing-token',
    });
    expect(attached).toMatchObject({
      containerName,
      containerId: 'existing-container-id',
      imageId,
      hostPort: 40000,
      token: 'existing-token',
    });
  });

  it('attachSession rejects unrelated container holding session name with [conflict]', async () => {
    const unrelatedCases: Array<Record<string, string>> = [
      { ...labels, 'adguard-agent.managed': 'false' },
      { ...labels, 'adguard-agent.session': 'other-session' },
      { ...labels, 'adguard-agent.workspace': '/other/workspace' },
    ];
    for (const candidateLabels of unrelatedCases) {
      const runSessionContainer = vi.fn(async () => 'should-not-run');
      const docker: DockerAdapter = {
        assertLocalEndpoint: vi.fn(async () => undefined),
        resolveImageId: vi.fn(async () => imageId),
        inspectContainer: vi.fn(async () => makeDockerInfo({ labels: candidateLabels })),
        runSessionContainer,
        logs: vi.fn(async () => ''),
        ...inertDockerMethods(),
      };
      const waitForWorkerHealth = vi.fn();
      const connectWorkerClient = vi.fn();
      try {
        await attachSession({
          config,
          docker,
          generateToken: () => 'token',
          waitForWorkerHealth: waitForWorkerHealth as never,
          connectWorkerClient: connectWorkerClient as never,
        });
        throw new Error('expected conflict');
      } catch (error) {
        expect(error).toBeInstanceOf(ToolFailureError);
        expect(error).toMatchObject({ prefix: '[conflict]' });
        expect((error as Error).message).toContain(containerName);
      }
      expect(runSessionContainer).not.toHaveBeenCalled();
      expect(waitForWorkerHealth).not.toHaveBeenCalled();
      expect(connectWorkerClient).not.toHaveBeenCalled();
    }
  });

  it('attachSession returns [conflict] for an unrelated container without worker endpoint metadata', async () => {
    const inspect = [
      {
        Id: 'foreign-container-id',
        Name: '/' + containerName,
        Image: otherImageId,
        State: { Running: true },
        Config: { Labels: { 'com.docker.compose.project': 'other' } },
      },
    ];
    const docker = createDockerAdapter({
      runner: makeDockerRunner(inspect),
      env: localDockerEnv,
    });
    const waitForWorkerHealth = vi.fn();
    const connectWorkerClient = vi.fn();
    try {
      await attachSession({
        config,
        docker,
        generateToken: () => 'token',
        waitForWorkerHealth: waitForWorkerHealth as never,
        connectWorkerClient: connectWorkerClient as never,
      });
      throw new Error('expected conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolFailureError);
      expect(error).toMatchObject({ prefix: '[conflict]' });
      expect((error as Error).message).toContain(containerName);
    }
    expect(waitForWorkerHealth).not.toHaveBeenCalled();
    expect(connectWorkerClient).not.toHaveBeenCalled();
  });

  it('attachSession rejects a managed matching container without endpoint metadata with [session_config_mismatch]', async () => {
    const endpointCases: Array<{ env?: string[]; ports?: Record<string, unknown> }> = [
      {},
      { env: ['ADGUARD_WORKER_TOKEN=existing-token'] },
      { ports: { '8765/tcp': [{ HostPort: '40000' }] } },
    ];
    for (const endpointCase of endpointCases) {
      const inspect = [
        {
          Id: 'existing-container-id',
          Name: '/' + containerName,
          Image: imageId,
          State: { Running: true },
          Config: {
            Labels: { ...labels },
            Env: endpointCase.env,
          },
          NetworkSettings: endpointCase.ports ? { Ports: endpointCase.ports } : undefined,
        },
      ];
      const docker = createDockerAdapter({
        runner: makeDockerRunner(inspect),
        env: localDockerEnv,
      });
      const runSessionContainer = vi.spyOn(docker, 'runSessionContainer');
      const waitForWorkerHealth = vi.fn();
      const connectWorkerClient = vi.fn();
      try {
        await attachSession({
          config,
          docker,
          generateToken: () => 'token',
          waitForWorkerHealth: waitForWorkerHealth as never,
          connectWorkerClient: connectWorkerClient as never,
        });
        throw new Error('expected mismatch');
      } catch (error) {
        expect(error).toBeInstanceOf(ToolFailureError);
        expect(error).toMatchObject({ prefix: '[session_config_mismatch]' });
        expect((error as Error).message).toContain(containerName);
        expect((error as Error).message).toMatch(/close/i);
      }
      expect(runSessionContainer).not.toHaveBeenCalled();
      expect(waitForWorkerHealth).not.toHaveBeenCalled();
      expect(connectWorkerClient).not.toHaveBeenCalled();
    }
  });

  it('attachSession rejects image mismatch with [session_config_mismatch]', async () => {
    const runSessionContainer = vi.fn(async () => 'should-not-run');
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer: vi.fn(async () =>
        makeDockerInfo({ imageId: otherImageId, labels: { ...labels } }),
      ),
      runSessionContainer,
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
    };
    const waitForWorkerHealth = vi.fn();
    const connectWorkerClient = vi.fn();
    try {
      await attachSession({
        config,
        docker,
        generateToken: () => 'token',
        waitForWorkerHealth: waitForWorkerHealth as never,
        connectWorkerClient: connectWorkerClient as never,
      });
      throw new Error('expected mismatch');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolFailureError);
      expect(error).toMatchObject({ prefix: '[session_config_mismatch]' });
      expect((error as Error).message).toContain(containerName);
      expect((error as Error).message).toMatch(/close/i);
    }
    expect(runSessionContainer).not.toHaveBeenCalled();
    expect(waitForWorkerHealth).not.toHaveBeenCalled();
    expect(connectWorkerClient).not.toHaveBeenCalled();
  });

  it('attachSession validates persistence mode, image reference label, image ID, UID, GID, and running state and returns session_config_mismatch with a close action', async () => {
    const mismatches: ContainerInfo[] = [
      makeDockerInfo({ labels: { ...labels, 'adguard-agent.persistent': 'true' } }),
      makeDockerInfo({ labels: { ...labels, 'adguard-agent.image': 'other:latest' } }),
      makeDockerInfo({ imageId: otherImageId }),
      makeDockerInfo({ labels: { ...labels, 'adguard-agent.uid': '999' } }),
      makeDockerInfo({ labels: { ...labels, 'adguard-agent.gid': '999' } }),
      makeDockerInfo({ running: false }),
    ];
    for (const existing of mismatches) {
      const runSessionContainer = vi.fn(async () => 'should-not-run');
      const forceRemoveContainer = vi.fn(async () => undefined);
      const docker: DockerAdapter = {
        assertLocalEndpoint: vi.fn(async () => undefined),
        resolveImageId: vi.fn(async () => imageId),
        inspectContainer: vi.fn(async () => existing),
        runSessionContainer,
        logs: vi.fn(async () => ''),
        ...inertDockerMethods(),
        forceRemoveContainer,
      };
      const waitForWorkerHealth = vi.fn();
      const connectWorkerClient = vi.fn();
      try {
        await attachSession({
          config,
          docker,
          generateToken: () => 'token',
          waitForWorkerHealth: waitForWorkerHealth as never,
          connectWorkerClient: connectWorkerClient as never,
        });
        throw new Error('expected config mismatch');
      } catch (error) {
        expect(error).toBeInstanceOf(ToolFailureError);
        expect(error).toMatchObject({ prefix: '[session_config_mismatch]' });
        expect((error as Error).message).toContain('adguard-agent close -s sess');
      }
      expect(runSessionContainer).not.toHaveBeenCalled();
      expect(forceRemoveContainer).not.toHaveBeenCalled();
      expect(waitForWorkerHealth).not.toHaveBeenCalled();
      expect(connectWorkerClient).not.toHaveBeenCalled();
    }
  });

  it('attachSession treats non-managed, wrong session, or wrong workspace containers as conflict without removing them', async () => {
    const conflicts: ContainerInfo[] = [
      makeDockerInfo({ labels: { ...labels, 'adguard-agent.managed': 'false' } }),
      makeDockerInfo({ labels: { ...labels, 'adguard-agent.session': 'other' } }),
      makeDockerInfo({ labels: { ...labels, 'adguard-agent.workspace': '/other/workspace' } }),
    ];
    for (const existing of conflicts) {
      const runSessionContainer = vi.fn(async () => 'should-not-run');
      const forceRemoveContainer = vi.fn(async () => undefined);
      const docker: DockerAdapter = {
        assertLocalEndpoint: vi.fn(async () => undefined),
        resolveImageId: vi.fn(async () => imageId),
        inspectContainer: vi.fn(async () => existing),
        runSessionContainer,
        logs: vi.fn(async () => ''),
        ...inertDockerMethods(),
        forceRemoveContainer,
      };
      try {
        await attachSession({
          config,
          docker,
          generateToken: () => 'token',
          waitForWorkerHealth: vi.fn() as never,
          connectWorkerClient: vi.fn() as never,
        });
        throw new Error('expected conflict');
      } catch (error) {
        expect(error).toBeInstanceOf(ToolFailureError);
        expect(error).toMatchObject({ prefix: '[conflict]' });
        expect((error as Error).message).toContain(existing.name);
      }
      expect(runSessionContainer).not.toHaveBeenCalled();
      expect(forceRemoveContainer).not.toHaveBeenCalled();
    }
  });

  it('attachSession starts a persistent container with the named volume, profile directory environment, and persistent labels', async () => {
    const persistentConfig: ServeConfig = { ...config, persistent: true };
    const persistentLabels = {
      ...labels,
      'adguard-agent.persistent': 'true',
    };
    const runSpecs: unknown[] = [];
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(makeDockerInfo({ labels: persistentLabels })),
      runSessionContainer: vi.fn(async (spec) => {
        runSpecs.push(spec);
        return 'container-id';
      }),
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
    };
    const fakeWorker = makeFakeWorkerClient();
    const waitForWorkerHealth = vi.fn(
      async (_options: { hostPort: number; token: string; getLogs?: () => Promise<string> }) => ({
        ok: true,
        state: 'running',
        protocol: 1,
        workerVersion: PACKAGE_VERSION,
      }),
    );
    const attached = await attachSession({
      config: persistentConfig,
      docker,
      generateToken: () => 'generated-token',
      waitForWorkerHealth: waitForWorkerHealth as never,
      connectWorkerClient: (async () => fakeWorker.worker) as never,
    });
    expect(runSpecs).toEqual([
      {
        containerName,
        workspace: persistentConfig.workspace,
        imageRef: persistentConfig.imageRef,
        labels: persistentLabels,
        uid: persistentConfig.uid,
        gid: persistentConfig.gid,
        persistent: true,
        volumeName: volumeNameFor(persistentConfig.workspace, persistentConfig.sessionName),
        addHosts: persistentConfig.addHosts,
      },
    ]);
    expect(attached).toMatchObject({
      containerName,
      containerId: 'container-id',
      imageId,
    });
  });

  it('attachSession handles a concurrent start name conflict by re-running discovery and attaching only to a matching healthy winner', async () => {
    const winner = makeDockerInfo({
      id: 'winner-id',
      hostPort: 41000,
      token: 'winner-token',
    });
    const makeConflictDocker = (discovered: ContainerInfo) => {
      const runSessionContainer = vi.fn(async () => {
        throw new DockerNameConflictError(containerName);
      });
      const forceRemoveContainer = vi.fn(async () => undefined);
      const docker: DockerAdapter = {
        assertLocalEndpoint: vi.fn(async () => undefined),
        resolveImageId: vi.fn(async () => imageId),
        inspectContainer: vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(discovered),
        runSessionContainer,
        logs: vi.fn(async () => ''),
        ...inertDockerMethods(),
        forceRemoveContainer,
      };
      return { docker, runSessionContainer, forceRemoveContainer };
    };

    const matched = makeConflictDocker(winner);
    const fakeWorker = makeFakeWorkerClient();
    const waitForWorkerHealth = vi.fn(async () => ({
      ok: true,
      state: 'running',
      protocol: 1,
      workerVersion: PACKAGE_VERSION,
    }));
    const connectWorkerClient = vi.fn(async () => fakeWorker.worker);
    const attached = await attachSession({
      config,
      docker: matched.docker,
      generateToken: () => 'generated-token',
      waitForWorkerHealth: waitForWorkerHealth as never,
      connectWorkerClient: connectWorkerClient as never,
    });
    expect(attached).toMatchObject({ containerId: 'winner-id', hostPort: 41000 });
    expect(matched.runSessionContainer).toHaveBeenCalledTimes(1);
    expect(matched.forceRemoveContainer).not.toHaveBeenCalled();
    expect(connectWorkerClient).toHaveBeenCalledWith({
      hostPort: 41000,
      token: 'winner-token',
    });

    const unrelated = makeConflictDocker(
      makeDockerInfo({ labels: { ...labels, 'adguard-agent.managed': 'false' } }),
    );
    await expect(
      attachSession({
        config,
        docker: unrelated.docker,
        generateToken: () => 'generated-token',
        waitForWorkerHealth: vi.fn() as never,
        connectWorkerClient: vi.fn() as never,
      }),
    ).rejects.toMatchObject({ prefix: '[conflict]' });
    expect(unrelated.forceRemoveContainer).not.toHaveBeenCalled();

    const mismatched = makeConflictDocker(makeDockerInfo({ imageId: otherImageId }));
    try {
      await attachSession({
        config,
        docker: mismatched.docker,
        generateToken: () => 'generated-token',
        waitForWorkerHealth: vi.fn() as never,
        connectWorkerClient: vi.fn() as never,
      });
      throw new Error('expected config mismatch');
    } catch (error) {
      expect(error).toMatchObject({ prefix: '[session_config_mismatch]' });
      expect((error as Error).message).toContain('adguard-agent close -s sess');
    }
    expect(mismatched.forceRemoveContainer).not.toHaveBeenCalled();
  });

  it('attachSession polls a starting matching container until health succeeds within the 30 second deadline', async () => {
    const existing = makeDockerInfo({ id: 'existing-id' });
    const runSessionContainer = vi.fn(async () => 'should-not-run');
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer: vi.fn(async () => existing),
      runSessionContainer,
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
    };
    let attempts = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(
          JSON.stringify({
            ok: false,
            state: 'starting',
            protocol: 1,
            workerVersion: PACKAGE_VERSION,
          }),
          { status: 503, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, state: 'running', protocol: 1, workerVersion: PACKAGE_VERSION }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });
    try {
      const fakeWorker = makeFakeWorkerClient();
      const attached = await attachSession({
        config,
        docker,
        generateToken: () => 'generated-token',
        connectWorkerClient: (async () => fakeWorker.worker) as never,
      });
      expect(attempts).toBe(2);
      expect(attached).toMatchObject({ containerId: 'existing-id' });
      expect(runSessionContainer).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('attachSession waits for a closing container removal for up to 25 seconds and starts a new container only after inspect shows it absent', async () => {
    const closingHealth = {
      ok: false as const,
      state: 'closing' as const,
      protocol: 1,
      workerVersion: PACKAGE_VERSION,
    };
    const closing = makeDockerInfo({
      id: 'closing-id',
      hostPort: 40000,
      token: 'closing-token',
    });
    const replacement = makeDockerInfo({
      id: 'new-id',
      hostPort: 42000,
      token: 'generated-token',
    });
    let clock = 0;
    const sleeps: number[] = [];
    const inspectContainer = vi
      .fn()
      .mockResolvedValueOnce(closing)
      .mockResolvedValueOnce(closing)
      .mockResolvedValueOnce(closing)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(replacement);
    const runSessionContainer = vi.fn(async () => {
      expect(clock).toBe(500);
      expect(sleeps).toEqual([250, 250]);
      return 'new-id';
    });
    const forceRemoveContainer = vi.fn(async () => undefined);
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer,
      runSessionContainer,
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
      forceRemoveContainer,
    };
    const waitForWorkerHealth = vi
      .fn()
      .mockRejectedValueOnce(new WorkerClosingError(closingHealth))
      .mockResolvedValueOnce({
        ok: true,
        state: 'running',
        protocol: 1,
        workerVersion: PACKAGE_VERSION,
      });
    const fakeWorker = makeFakeWorkerClient();
    const attached = await attachSession({
      config,
      docker,
      generateToken: () => 'generated-token',
      waitForWorkerHealth: waitForWorkerHealth as never,
      connectWorkerClient: (async () => fakeWorker.worker) as never,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(sleeps).toEqual([250, 250]);
    expect(clock).toBe(500);
    expect(runSessionContainer).toHaveBeenCalledTimes(1);
    expect(forceRemoveContainer).not.toHaveBeenCalled();
    expect(attached).toMatchObject({ containerId: 'new-id', hostPort: 42000 });
  });

  it('attachSession returns session_closing after 25 seconds when the closing container remains', async () => {
    const closing = makeDockerInfo({
      id: 'closing-id',
      hostPort: 40000,
      token: 'closing-token',
    });
    const inspectContainer = vi.fn(async () => closing);
    const runSessionContainer = vi.fn(async () => 'should-not-run');
    const forceRemoveContainer = vi.fn(async () => undefined);
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer,
      runSessionContainer,
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
      forceRemoveContainer,
    };
    let clock = 0;
    const sleeps: number[] = [];
    const waitForWorkerHealth = vi.fn(async () => {
      throw new WorkerClosingError({
        ok: false,
        state: 'closing',
        protocol: 1,
        workerVersion: PACKAGE_VERSION,
      });
    });
    try {
      await attachSession({
        config,
        docker,
        generateToken: () => 'generated-token',
        waitForWorkerHealth: waitForWorkerHealth as never,
        connectWorkerClient: vi.fn() as never,
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      });
      throw new Error('expected session_closing');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolFailureError);
      expect(error).toMatchObject({ prefix: '[session_closing]' });
      expect((error as Error).message).toContain(containerName);
      expect((error as Error).message).toContain('adguard-agent close -s sess');
    }
    expect(clock).toBe(25_000);
    expect(sleeps.every((ms) => ms === 250)).toBe(true);
    expect(runSessionContainer).not.toHaveBeenCalled();
    expect(forceRemoveContainer).not.toHaveBeenCalled();
  });

  it('attachSession returns session_config_mismatch when a closing container identity mismatches while waiting', async () => {
    const closing = makeDockerInfo({
      id: 'closing-id',
      hostPort: 40000,
      token: 'closing-token',
    });
    const mismatched = makeDockerInfo({
      id: 'closing-id',
      hostPort: 40000,
      token: 'closing-token',
      imageId: otherImageId,
    });
    const inspectContainer = vi
      .fn()
      .mockResolvedValueOnce(closing)
      .mockResolvedValueOnce(mismatched);
    const runSessionContainer = vi.fn(async () => 'should-not-run');
    const forceRemoveContainer = vi.fn(async () => undefined);
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer,
      runSessionContainer,
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
      forceRemoveContainer,
    };
    let clock = 0;
    try {
      await attachSession({
        config,
        docker,
        generateToken: () => 'generated-token',
        waitForWorkerHealth: (async () => {
          throw new WorkerClosingError({
            ok: false,
            state: 'closing',
            protocol: 1,
            workerVersion: PACKAGE_VERSION,
          });
        }) as never,
        connectWorkerClient: vi.fn() as never,
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
        },
      });
      throw new Error('expected config mismatch');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolFailureError);
      expect(error).toMatchObject({ prefix: '[session_config_mismatch]' });
      expect((error as Error).message).toContain(containerName);
      expect((error as Error).message).toContain('adguard-agent close -s sess');
    }
    expect(runSessionContainer).not.toHaveBeenCalled();
    expect(forceRemoveContainer).not.toHaveBeenCalled();
  });

  it('attachSession pins the launched container ID and never inspects, logs, or removes a healthy replacement that reuses the canonical name', async () => {
    const launchedInfo = makeDockerInfo({ id: 'launched-id' });
    const replacementInfo = makeDockerInfo({
      id: 'replacement-id',
      token: 'replacement-token',
      hostPort: 43000,
    });
    const events: string[] = [];
    let nameReused = false;
    const stopContainer = vi.fn(async (identifier: string) => {
      events.push('stop:' + identifier);
      return { forced: false };
    });
    const waitForContainerRemoval = vi.fn(async (identifier: string) => {
      events.push('wait:' + identifier);
      return true;
    });
    const forceRemoveContainer = vi.fn(async (identifier: string) => {
      events.push('forceRemove:' + identifier);
    });
    const inspectContainer = vi.fn(async (identifier: string) => {
      events.push('inspect:' + identifier);
      if (!nameReused) {
        return null;
      }
      return identifier === containerName ? replacementInfo : launchedInfo;
    });
    const logs = vi.fn(async (identifier: string) => {
      events.push('logs:' + identifier);
      return 'launched logs';
    });
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer,
      runSessionContainer: vi.fn(async () => {
        nameReused = true;
        return 'launched-id';
      }),
      logs,
      ...inertDockerMethods(),
      stopContainer,
      waitForContainerRemoval,
      forceRemoveContainer,
    };
    const waitForWorkerHealth = vi.fn(async (options: { getLogs?: () => Promise<string> }) => {
      const observed = (await options.getLogs?.()) ?? '';
      expect(observed).toBe('launched logs');
      throw new ToolFailureError(
        '[worker_unhealthy]',
        'Worker health check timed out. Worker logs:\n' + observed,
      );
    });
    try {
      await attachSession({
        config,
        docker,
        generateToken: () => 'token',
        waitForWorkerHealth: waitForWorkerHealth as never,
        connectWorkerClient: vi.fn() as never,
      });
      throw new Error('expected unhealthy');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolFailureError);
      expect(error).toMatchObject({ prefix: '[worker_unhealthy]' });
    }
    expect(inspectContainer).toHaveBeenNthCalledWith(1, containerName);
    expect(inspectContainer).toHaveBeenNthCalledWith(2, 'launched-id');
    expect(logs.mock.calls.every((call) => call[0] === 'launched-id')).toBe(true);
    expect(forceRemoveContainer).toHaveBeenCalledTimes(1);
    expect(forceRemoveContainer).toHaveBeenCalledWith('launched-id');
    expect(stopContainer).not.toHaveBeenCalled();
    expect(waitForContainerRemoval).not.toHaveBeenCalled();
    expect(events).not.toContain('forceRemove:' + containerName);
    expect(events).not.toContain('forceRemove:replacement-id');
    expect(events).not.toContain('stop:replacement-id');
  });

  it('attachSession attaches to the launched container ID even when the canonical name points to a healthy replacement after startup', async () => {
    const launchedInfo = makeDockerInfo({
      id: 'launched-id',
      hostPort: 44000,
      token: 'launched-token',
    });
    const replacementInfo = makeDockerInfo({
      id: 'replacement-id',
      hostPort: 45000,
      token: 'replacement-token',
    });
    let nameReused = false;
    const inspectContainer = vi.fn(async (identifier: string) => {
      if (!nameReused) {
        return null;
      }
      return identifier === containerName ? replacementInfo : launchedInfo;
    });
    const forceRemoveContainer = vi.fn(async () => undefined);
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer,
      runSessionContainer: vi.fn(async () => {
        nameReused = true;
        return 'launched-id';
      }),
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
      forceRemoveContainer,
    };
    const fakeWorker = makeFakeWorkerClient();
    const attached = await attachSession({
      config,
      docker,
      generateToken: () => 'token',
      waitForWorkerHealth: (async () => ({
        ok: true,
        state: 'running',
        protocol: 1,
        workerVersion: PACKAGE_VERSION,
      })) as never,
      connectWorkerClient: (async () => fakeWorker.worker) as never,
    });
    expect(attached).toMatchObject({
      containerId: 'launched-id',
      hostPort: 44000,
      token: 'launched-token',
    });
    expect(inspectContainer).toHaveBeenNthCalledWith(2, 'launched-id');
    expect(forceRemoveContainer).not.toHaveBeenCalled();
  });

  it('attachSession force-removes an unhealthy container it started and returns worker_unhealthy with logs', async () => {
    const secretToken = 'started-container-secret-token';
    const events: string[] = [];
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(makeDockerInfo({ id: 'new-id', token: secretToken })),
      runSessionContainer: vi.fn(async () => 'new-id'),
      logs: vi.fn(async (container: string) => {
        events.push('logs:' + container);
        return 'worker log line ' + secretToken;
      }),
      ...inertDockerMethods(),
    };
    docker.forceRemoveContainer = vi.fn(async (container: string) => {
      events.push('forceRemove:' + container);
    });
    const waitForWorkerHealth = vi.fn(async (options: { getLogs?: () => Promise<string> }) => {
      const logs = (await options.getLogs?.()) ?? '';
      throw new ToolFailureError(
        '[worker_unhealthy]',
        'Worker health check timed out. Worker logs:\n' + logs,
      );
    });
    try {
      await attachSession({
        config,
        docker,
        generateToken: () => secretToken,
        waitForWorkerHealth: waitForWorkerHealth as never,
        connectWorkerClient: vi.fn() as never,
      });
      throw new Error('expected unhealthy');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolFailureError);
      expect(error).toMatchObject({ prefix: '[worker_unhealthy]' });
      expect((error as Error).message).toContain('worker log line');
      expect((error as Error).message).not.toContain(secretToken);
      expect((error as Error).message.split('Worker logs:').length - 1).toBe(1);
    }
    expect(docker.logs).toHaveBeenCalledWith('new-id');
    expect(docker.forceRemoveContainer).toHaveBeenCalledWith('new-id');
    const logsIndex = events.findIndex((event) => event.startsWith('logs:'));
    const forceIndex = events.findIndex((event) => event.startsWith('forceRemove:'));
    expect(logsIndex).toBeGreaterThanOrEqual(0);
    expect(forceIndex).toBeGreaterThan(logsIndex);
  });

  it('attachSession includes captured worker logs when MCP connection fails with worker_unhealthy and still removes the new container', async () => {
    const secretToken = 'connect-failure-secret-token';
    const events: string[] = [];
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(makeDockerInfo({ id: 'new-id', token: secretToken })),
      runSessionContainer: vi.fn(async () => 'new-id'),
      logs: vi.fn(async (container: string) => {
        events.push('logs:' + container);
        return 'worker connect log line ' + secretToken;
      }),
      ...inertDockerMethods(),
    };
    docker.forceRemoveContainer = vi.fn(async (container: string) => {
      events.push('forceRemove:' + container);
    });
    try {
      await attachSession({
        config,
        docker,
        generateToken: () => secretToken,
        waitForWorkerHealth: (async () => ({
          ok: true,
          state: 'running',
          protocol: 1,
          workerVersion: PACKAGE_VERSION,
        })) as never,
        connectWorkerClient: (async () => {
          throw new ToolFailureError(
            '[worker_unhealthy]',
            'Failed to connect to the worker MCP endpoint: socket closed',
          );
        }) as never,
      });
      throw new Error('expected connect failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolFailureError);
      expect(error).toMatchObject({ prefix: '[worker_unhealthy]' });
      const message = (error as Error).message;
      expect(message).toContain('Failed to connect to the worker MCP endpoint: socket closed');
      expect(message).toContain('worker connect log line');
      expect(message).not.toContain(secretToken);
      expect(message.split('Worker logs:').length - 1).toBe(1);
    }
    expect(docker.logs).toHaveBeenCalledWith('new-id');
    expect(docker.forceRemoveContainer).toHaveBeenCalledWith('new-id');
    const logsIndex = events.findIndex((event) => event.startsWith('logs:'));
    const forceIndex = events.findIndex((event) => event.startsWith('forceRemove:'));
    expect(logsIndex).toBeGreaterThanOrEqual(0);
    expect(forceIndex).toBeGreaterThan(logsIndex);
  });

  it("attachSession does not remove another host's unhealthy container and returns worker_unhealthy with logs", async () => {
    const secretToken = 'other-host-secret-token';
    const existing = makeDockerInfo({
      id: 'other-host-id',
      token: secretToken,
    });
    const runSessionContainer = vi.fn(async () => 'should-not-run');
    const forceRemoveContainer = vi.fn(async () => undefined);
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer: vi.fn(async () => existing),
      runSessionContainer,
      logs: vi.fn(async () => 'other host logs ' + secretToken),
      ...inertDockerMethods(),
      forceRemoveContainer,
    };
    const waitForWorkerHealth = vi.fn(async (options: { getLogs?: () => Promise<string> }) => {
      const logs = (await options.getLogs?.()) ?? '';
      throw new ToolFailureError(
        '[worker_unhealthy]',
        'Worker health check timed out. Worker logs:\n' + logs,
      );
    });
    try {
      await attachSession({
        config,
        docker,
        generateToken: () => 'generated-token',
        waitForWorkerHealth: waitForWorkerHealth as never,
        connectWorkerClient: vi.fn() as never,
      });
      throw new Error('expected unhealthy');
    } catch (error) {
      expect(error).toBeInstanceOf(ToolFailureError);
      expect(error).toMatchObject({ prefix: '[worker_unhealthy]' });
      expect((error as Error).message).toContain('other host logs');
      expect((error as Error).message).not.toContain(secretToken);
    }
    expect(runSessionContainer).not.toHaveBeenCalled();
    expect(forceRemoveContainer).not.toHaveBeenCalled();
  });

  it('attachSession errors never include the bearer token', async () => {
    const secretToken = 'super-secret-attach-token';
    const dockerForHealth: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(makeDockerInfo({ token: secretToken })),
      runSessionContainer: vi.fn(async () => 'container-id'),
      logs: vi.fn(async () => 'logs ' + secretToken),
      ...inertDockerMethods(),
    };
    try {
      await attachSession({
        config,
        docker: dockerForHealth,
        generateToken: () => secretToken,
        waitForWorkerHealth: (async () => {
          throw new Error('health failed for ' + secretToken);
        }) as never,
        connectWorkerClient: (async () => makeFakeWorkerClient().worker) as never,
      });
      throw new Error('expected failure');
    } catch (error) {
      expect((error as Error).message).not.toContain(secretToken);
      expect((error as Error).stack ?? '').not.toContain(secretToken);
    }

    const dockerForConnect: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer: vi
        .fn()
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(makeDockerInfo({ token: secretToken })),
      runSessionContainer: vi.fn(async () => 'container-id'),
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
    };
    try {
      await attachSession({
        config,
        docker: dockerForConnect,
        generateToken: () => secretToken,
        waitForWorkerHealth: (async () => ({
          ok: true,
          state: 'running',
          protocol: 1,
          workerVersion: PACKAGE_VERSION,
        })) as never,
        connectWorkerClient: (async () => {
          throw new Error('connect failed for ' + secretToken);
        }) as never,
      });
      throw new Error('expected failure');
    } catch (error) {
      expect((error as Error).message).not.toContain(secretToken);
      expect((error as Error).stack ?? '').not.toContain(secretToken);
    }
  });

  it('attachSession waits through a stopped closing container with the same ID until it is removed and then starts a replacement', async () => {
    const closingHealth = {
      ok: false as const,
      state: 'closing' as const,
      protocol: 1,
      workerVersion: PACKAGE_VERSION,
    };
    const closing = makeDockerInfo({
      id: 'closing-id',
      hostPort: 40000,
      token: 'closing-token',
    });
    const stoppedClosing = makeDockerInfo({
      id: 'closing-id',
      hostPort: 40000,
      token: 'closing-token',
      running: false,
    });
    const replacement = makeDockerInfo({
      id: 'new-id',
      hostPort: 42000,
      token: 'generated-token',
    });
    const inspectContainer = vi
      .fn()
      .mockResolvedValueOnce(closing)
      .mockResolvedValueOnce(stoppedClosing)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(replacement);
    const runSessionContainer = vi.fn(async () => 'new-id');
    const forceRemoveContainer = vi.fn(async () => undefined);
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer,
      runSessionContainer,
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
      forceRemoveContainer,
    };
    let clock = 0;
    const sleeps: number[] = [];
    const waitForWorkerHealth = vi
      .fn()
      .mockRejectedValueOnce(new WorkerClosingError(closingHealth))
      .mockResolvedValueOnce({
        ok: true,
        state: 'running',
        protocol: 1,
        workerVersion: PACKAGE_VERSION,
      });
    const fakeWorker = makeFakeWorkerClient();
    const attached = await attachSession({
      config,
      docker,
      generateToken: () => 'generated-token',
      waitForWorkerHealth: waitForWorkerHealth as never,
      connectWorkerClient: (async () => fakeWorker.worker) as never,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(attached).toMatchObject({ containerId: 'new-id', hostPort: 42000 });
    expect(inspectContainer).toHaveBeenCalledTimes(4);
    expect(runSessionContainer).toHaveBeenCalledTimes(1);
    expect(waitForWorkerHealth).toHaveBeenCalledTimes(2);
    expect(sleeps).toEqual([250]);
    expect(forceRemoveContainer).not.toHaveBeenCalled();
  });

  it('attachSession returns to discovery and attaches a healthy replacement that appears while waiting for closing removal', async () => {
    const closingHealth = {
      ok: false as const,
      state: 'closing' as const,
      protocol: 1,
      workerVersion: PACKAGE_VERSION,
    };
    const closing = makeDockerInfo({
      id: 'closing-id',
      hostPort: 40000,
      token: 'closing-token',
    });
    const replacement = makeDockerInfo({
      id: 'replacement-id',
      hostPort: 45000,
      token: 'replacement-token',
    });
    let inspectCalls = 0;
    const inspectContainer = vi.fn(async () => {
      inspectCalls += 1;
      return inspectCalls === 1 ? closing : replacement;
    });
    const runSessionContainer = vi.fn(async () => 'should-not-run');
    const forceRemoveContainer = vi.fn(async () => undefined);
    const docker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => imageId),
      inspectContainer,
      runSessionContainer,
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
      forceRemoveContainer,
    };
    let clock = 0;
    const sleeps: number[] = [];
    const waitForWorkerHealth = vi
      .fn()
      .mockRejectedValueOnce(new WorkerClosingError(closingHealth))
      .mockResolvedValueOnce({
        ok: true,
        state: 'running',
        protocol: 1,
        workerVersion: PACKAGE_VERSION,
      });
    const fakeWorker = makeFakeWorkerClient();
    const connectWorkerClient = vi.fn(async () => fakeWorker.worker);
    const attached = await attachSession({
      config,
      docker,
      generateToken: () => 'generated-token',
      waitForWorkerHealth: waitForWorkerHealth as never,
      connectWorkerClient: connectWorkerClient as never,
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(attached).toMatchObject({
      containerId: 'replacement-id',
      hostPort: 45000,
      token: 'replacement-token',
    });
    expect(inspectContainer).toHaveBeenCalledTimes(3);
    expect(runSessionContainer).not.toHaveBeenCalled();
    expect(waitForWorkerHealth).toHaveBeenCalledTimes(2);
    expect(connectWorkerClient).toHaveBeenCalledWith({
      hostPort: 45000,
      token: 'replacement-token',
    });
    expect(sleeps).toEqual([]);
    expect(forceRemoveContainer).not.toHaveBeenCalled();
  });
});
