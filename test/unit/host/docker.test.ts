import { describe, expect, it } from 'vitest';
import {
  DockerCommandError,
  DockerNameConflictError,
  createDockerAdapter,
  type DockerCommandOptions,
  type DockerCommandResult,
  type DockerCommandRunner,
} from '../../../src/host/docker.js';
import { buildContainerLabels } from '../../../src/host/session.js';

class FakeRunner implements DockerCommandRunner {
  calls: Array<{ args: string[]; options?: DockerCommandOptions }> = [];
  private readonly handler: (
    args: string[],
    options?: DockerCommandOptions,
  ) => Promise<DockerCommandResult>;

  constructor(
    handler: (args: string[], options?: DockerCommandOptions) => Promise<DockerCommandResult>,
  ) {
    this.handler = handler;
  }

  async run(args: string[], options?: DockerCommandOptions): Promise<DockerCommandResult> {
    this.calls.push({ args, options });
    return this.handler(args, options);
  }
}

describe('host docker adapter', () => {
  it('assertLocalEndpoint uses a valid unix DOCKER_HOST and never invokes docker context inspect even when the current context is remote', async () => {
    const runner = new FakeRunner(async () => {
      throw new Error('docker context inspect must not run');
    });
    const adapter = createDockerAdapter({
      runner,
      env: { DOCKER_HOST: 'unix:///var/run/docker.sock' },
    });
    await expect(adapter.assertLocalEndpoint()).resolves.toBeUndefined();
    expect(runner.calls).toHaveLength(0);
  });

  it('assertLocalEndpoint rejects a non-unix DOCKER_HOST without invoking docker context inspect', async () => {
    const endpoints = [
      'tcp://127.0.0.1:2375',
      'ssh://user@example.com',
      'https://docker.example.com',
      'npipe:////./pipe/docker_engine',
    ];
    for (const endpoint of endpoints) {
      const runner = new FakeRunner(async () => {
        throw new Error('docker context inspect must not run');
      });
      const adapter = createDockerAdapter({ runner, env: { DOCKER_HOST: endpoint } });
      await expect(adapter.assertLocalEndpoint()).rejects.toMatchObject({
        prefix: '[docker_unavailable]',
      });
      expect(runner.calls).toHaveLength(0);
    }
  });

  it('assertLocalEndpoint inspects context only when DOCKER_HOST is unset and rejects non-unix context endpoints with [docker_unavailable]', async () => {
    const runner = new FakeRunner(async () => ({
      stdout: 'unix:///Users/admin/.colima/default/docker.sock\n',
      stderr: '',
    }));
    const adapter = createDockerAdapter({ runner, env: {} });
    await expect(adapter.assertLocalEndpoint()).resolves.toBeUndefined();
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]!.args).toEqual([
      'context',
      'inspect',
      '--format',
      '{{.Endpoints.docker.Host}}',
    ]);
    expect(runner.calls[0]!.options?.timeoutMs).toBe(10_000);

    const remoteRunner = new FakeRunner(async () => ({
      stdout: 'tcp://192.168.1.20:2375\n',
      stderr: '',
    }));
    const remoteAdapter = createDockerAdapter({ runner: remoteRunner, env: {} });
    await expect(remoteAdapter.assertLocalEndpoint()).rejects.toMatchObject({
      prefix: '[docker_unavailable]',
    });
    await expect(remoteAdapter.assertLocalEndpoint()).rejects.toThrow(/local|unix/i);
  });

  it("resolveImageId uses docker image inspect --format '{{.Id}}'", async () => {
    const imageId = 'sha256:' + 'b'.repeat(64);
    const runner = new FakeRunner(async () => ({ stdout: '  ' + imageId + '\n', stderr: '' }));
    const adapter = createDockerAdapter({ runner, env: {} });
    await expect(adapter.resolveImageId('adguard-agent-browser:latest')).resolves.toBe(imageId);
    expect(runner.calls[0]!.args).toEqual([
      'image',
      'inspect',
      '--format',
      '{{.Id}}',
      'adguard-agent-browser:latest',
    ]);
    expect(runner.calls[0]!.options?.timeoutMs).toBe(10_000);

    const missingRunner = new FakeRunner(async () => {
      throw new DockerCommandError('No such image', {
        exitCode: 1,
        stdout: '',
        stderr: 'Error response from daemon: No such image: adguard-agent-browser:latest',
      });
    });
    const missingAdapter = createDockerAdapter({ runner: missingRunner, env: {} });
    try {
      await missingAdapter.resolveImageId('adguard-agent-browser:latest');
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({ prefix: '[docker_unavailable]' });
      expect((error as Error).message).toContain('adguard-agent-browser:latest');
      expect((error as Error).message).toContain(
        'npx adguard-agent prepare --image adguard-agent-browser:latest',
      );
    }

    const digest = 'adguard-agent-browser@sha256:' + 'c'.repeat(64);
    const digestRunner = new FakeRunner(async () => {
      throw new DockerCommandError('No such image', {
        exitCode: 1,
        stdout: '',
        stderr: 'Error response from daemon: No such image: ' + digest,
      });
    });
    const digestAdapter = createDockerAdapter({ runner: digestRunner, env: {} });
    try {
      await digestAdapter.resolveImageId(digest);
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({ prefix: '[docker_unavailable]' });
      expect((error as Error).message).toContain(digest);
      expect((error as Error).message).toMatch(/load that image/i);
      expect((error as Error).message).toContain('npx adguard-agent prepare');
    }
  });

  it('buildImage passes image, extension version, checksum, optional Chrome version, and context directory to docker build', async () => {
    const runner = new FakeRunner(async () => ({ stdout: '', stderr: '' }));
    const adapter = createDockerAdapter({ runner, env: {} });

    await adapter.buildImage({
      imageRef: 'custom-image:v1',
      contextDir: '/tmp/build-context',
      adguardVersion: '5.6.3',
      adguardSha256: 'a'.repeat(64),
    });
    expect(runner.calls[0]!.args).toEqual([
      'build',
      '--tag',
      'custom-image:v1',
      '--build-arg',
      'ADGUARD_VERSION=5.6.3',
      '--build-arg',
      'ADGUARD_SHA256=' + 'a'.repeat(64),
      '/tmp/build-context',
    ]);
    expect(runner.calls[0]!.options?.timeoutMs).toBe(30 * 60 * 1000);

    await adapter.buildImage({
      imageRef: 'custom-image:v2',
      contextDir: '/tmp/build-context',
      adguardVersion: '5.7.0',
      adguardSha256: 'b'.repeat(64),
      chromeVersion: '143.0.7499.40',
    });
    expect(runner.calls[1]!.args).toEqual([
      'build',
      '--tag',
      'custom-image:v2',
      '--build-arg',
      'ADGUARD_VERSION=5.7.0',
      '--build-arg',
      'ADGUARD_SHA256=' + 'b'.repeat(64),
      '--build-arg',
      'CHROME_VERSION=143.0.7499.40',
      '/tmp/build-context',
    ]);
  });

  it('buildImage maps Docker build failures to docker_unavailable without leaking tokens', async () => {
    const runner = new FakeRunner(async () => {
      throw new DockerCommandError('docker build failed', {
        exitCode: 1,
        stderr: 'Error response from daemon: failed to solve',
      });
    });
    const adapter = createDockerAdapter({ runner, env: {} });
    await expect(
      adapter.buildImage({
        imageRef: 'custom-image:v1',
        contextDir: '/tmp/build-context',
        adguardVersion: '5.6.3',
        adguardSha256: 'a'.repeat(64),
      }),
    ).rejects.toMatchObject({ prefix: '[docker_unavailable]' });
  });

  it('runSessionContainer emits exact temporary-session arguments', async () => {
    const runner = new FakeRunner(async () => ({ stdout: 'container-id\n', stderr: '' }));
    const adapter = createDockerAdapter({ runner, env: {} });
    const labels = buildContainerLabels({
      sessionName: 'sess',
      workspace: '/abs/work',
      imageRef: 'img:tag',
      uid: 501,
      gid: 20,
    });
    const id = await adapter.runSessionContainer(
      {
        containerName: 'adguard-agent-sess-0123456789ab',
        workspace: '/abs/work',
        imageRef: 'img:tag',
        labels,
        uid: 501,
        gid: 20,
        addHosts: ['host.docker.internal:host-gateway', 'example.com:127.0.0.1'],
      },
      'secret-token',
    );
    expect(id).toBe('container-id');
    expect(runner.calls[0]!.args).toEqual([
      'run',
      '--rm',
      '-d',
      '--name',
      'adguard-agent-sess-0123456789ab',
      '--label',
      'adguard-agent.managed=true',
      '--label',
      'adguard-agent.session=sess',
      '--label',
      'adguard-agent.workspace=/abs/work',
      '--label',
      'adguard-agent.persistent=false',
      '--label',
      'adguard-agent.image=img:tag',
      '--label',
      'adguard-agent.uid=501',
      '--label',
      'adguard-agent.gid=20',
      '--user',
      '501:20',
      '-e',
      'HOME=/tmp/adguard-agent-home',
      '-p',
      '127.0.0.1::8765',
      '-v',
      '/abs/work:/work',
      '--add-host',
      'host.docker.internal:host-gateway',
      '--add-host',
      'example.com:127.0.0.1',
      '-e',
      'ADGUARD_WORKER_TOKEN',
      'img:tag',
    ]);
    expect(runner.calls[0]!.args).not.toContain('/data');
    expect(runner.calls[0]!.options?.timeoutMs).toBe(10_000);

    await adapter.runSessionContainer(
      {
        containerName: 'adguard-agent-sess-0123456789ab',
        workspace: '/abs/work',
        imageRef: 'img:tag',
        labels,
        uid: 501,
        gid: 20,
        addHosts: [],
      },
      'secret-token',
    );
    expect(runner.calls[1]!.args).not.toContain('--add-host');
  });

  it('runSessionContainer passes the bearer token only in child environment', async () => {
    const runner = new FakeRunner(async () => ({ stdout: 'container-id\n', stderr: '' }));
    const adapter = createDockerAdapter({ runner, env: {} });
    const token = 'token-that-must-not-appear-in-args';
    const labels = buildContainerLabels({
      sessionName: 'sess',
      workspace: '/abs/work',
      imageRef: 'img:tag',
      uid: 501,
      gid: 20,
    });
    await adapter.runSessionContainer(
      {
        containerName: 'name',
        workspace: '/abs/work',
        imageRef: 'img:tag',
        labels,
        uid: 501,
        gid: 20,
        addHosts: [],
      },
      token,
    );
    const call = runner.calls[0]!;
    expect(call.options?.env?.ADGUARD_WORKER_TOKEN).toBe(token);
    expect(JSON.stringify(call.args)).not.toContain(token);
    for (const arg of call.args) {
      expect(arg).not.toContain(token);
    }
  });

  it('runSessionContainer redacts the bearer token from Docker errors', async () => {
    const token = 'token-that-must-not-leak-from-errors';
    const runner = new FakeRunner(async () => {
      throw new DockerCommandError('docker run failed with ' + token, {
        exitCode: 125,
        stdout: 'stdout includes ' + token,
        stderr: 'stderr includes ' + token,
      });
    });
    const adapter = createDockerAdapter({ runner, env: {} });
    const labels = buildContainerLabels({
      sessionName: 'sess',
      workspace: '/abs/work',
      imageRef: 'img:tag',
      uid: 501,
      gid: 20,
    });
    let caught: unknown;
    try {
      await adapter.runSessionContainer(
        {
          containerName: 'adguard-agent-sess-0123456789ab',
          workspace: '/abs/work',
          imageRef: 'img:tag',
          labels,
          uid: 501,
          gid: 20,
        },
        token,
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ prefix: '[docker_unavailable]' });
    const message = (caught as Error).message;
    expect(message).toContain('[redacted]');
    expect(message).not.toContain(token);
    expect(runner.calls[0]!.args.join(' ')).not.toContain(token);
    for (const arg of runner.calls[0]!.args) {
      expect(arg).not.toContain(token);
    }
  });

  it('inspectContainer returns null for missing container and parses existing container', async () => {
    const missingRunner = new FakeRunner(async () => {
      throw new DockerCommandError('No such object', {
        exitCode: 1,
        stdout: '',
        stderr: 'Error response from daemon: No such object: missing-name',
      });
    });
    const missingAdapter = createDockerAdapter({ runner: missingRunner, env: {} });
    await expect(missingAdapter.inspectContainer('missing-name')).resolves.toBeNull();
    expect(missingRunner.calls[0]!.args).toEqual(['inspect', 'missing-name']);
    expect(missingRunner.calls[0]!.options?.timeoutMs).toBe(10_000);

    const inspect = [
      {
        Id: 'cid',
        Name: '/existing',
        Image: 'sha256:' + 'd'.repeat(64),
        State: { Running: true },
        Config: { Labels: { 'adguard-agent.managed': 'true' }, Env: ['ADGUARD_WORKER_TOKEN=tok'] },
        NetworkSettings: { Ports: { '8765/tcp': [{ HostPort: '40000' }] } },
      },
    ];
    const existingRunner = new FakeRunner(async () => ({
      stdout: JSON.stringify(inspect),
      stderr: '',
    }));
    const existingAdapter = createDockerAdapter({ runner: existingRunner, env: {} });
    const parsed = await existingAdapter.inspectContainer('existing');
    expect(parsed).toEqual({
      id: 'cid',
      name: 'existing',
      imageId: 'sha256:' + 'd'.repeat(64),
      running: true,
      labels: { 'adguard-agent.managed': 'true' },
      hostPort: 40000,
      token: 'tok',
    });
  });

  it('runSessionContainer emits exact persistent-session arguments with a named volume and profile directory', async () => {
    const runner = new FakeRunner(async () => ({ stdout: 'container-id\n', stderr: '' }));
    const adapter = createDockerAdapter({ runner, env: {} });
    const labels = buildContainerLabels({
      sessionName: 'sess',
      workspace: '/abs/work',
      imageRef: 'img:tag',
      persistent: true,
      uid: 501,
      gid: 20,
    });
    await adapter.runSessionContainer(
      {
        containerName: 'adguard-agent-sess-0123456789ab',
        workspace: '/abs/work',
        imageRef: 'img:tag',
        labels,
        uid: 501,
        gid: 20,
        persistent: true,
        volumeName: 'adguard-agent-data-0123456789ab',
        addHosts: ['host.docker.internal:host-gateway'],
      },
      'secret-token',
    );
    const args = runner.calls[0]!.args;
    expect(args).toEqual([
      'run',
      '--rm',
      '-d',
      '--name',
      'adguard-agent-sess-0123456789ab',
      '--label',
      'adguard-agent.managed=true',
      '--label',
      'adguard-agent.session=sess',
      '--label',
      'adguard-agent.workspace=/abs/work',
      '--label',
      'adguard-agent.persistent=true',
      '--label',
      'adguard-agent.image=img:tag',
      '--label',
      'adguard-agent.uid=501',
      '--label',
      'adguard-agent.gid=20',
      '--user',
      '501:20',
      '-e',
      'HOME=/tmp/adguard-agent-home',
      '-p',
      '127.0.0.1::8765',
      '-v',
      '/abs/work:/work',
      '-v',
      'adguard-agent-data-0123456789ab:/data',
      '-e',
      'ADGUARD_PROFILE_DIR=/data/profile',
      '--add-host',
      'host.docker.internal:host-gateway',
      '-e',
      'ADGUARD_WORKER_TOKEN',
      'img:tag',
    ]);
  });

  it('runSessionContainer reports container name conflict separately', async () => {
    const runner = new FakeRunner(async () => {
      throw new DockerCommandError('docker run failed', {
        exitCode: 125,
        stdout: '',
        stderr:
          'Error response from daemon: Conflict. The container name "/adguard-agent-sess-0123456789ab" is already in use by container "abc". You have to remove (or rename) that container to be able to reuse that name.',
      });
    });
    const adapter = createDockerAdapter({ runner, env: {} });
    const labels = buildContainerLabels({
      sessionName: 'sess',
      workspace: '/abs/work',
      imageRef: 'img:tag',
      uid: 501,
      gid: 20,
    });
    try {
      await adapter.runSessionContainer(
        {
          containerName: 'adguard-agent-sess-0123456789ab',
          workspace: '/abs/work',
          imageRef: 'img:tag',
          labels,
          uid: 501,
          gid: 20,
        },
        'token',
      );
      throw new Error('expected conflict');
    } catch (error) {
      expect(error).toBeInstanceOf(DockerNameConflictError);
      expect((error as DockerNameConflictError).containerName).toBe(
        'adguard-agent-sess-0123456789ab',
      );
    }
  });

  it('listManagedContainers queries docker ps with a 20 second timeout and scopes to workspace unless all is true', async () => {
    const imageId = 'sha256:' + 'e'.repeat(64);
    const makeInspect = (id: string, name: string) =>
      JSON.stringify([
        {
          Id: id,
          Name: '/' + name,
          Image: imageId,
          State: { Running: true },
          Config: { Labels: { 'adguard-agent.managed': 'true' }, Env: [] },
          NetworkSettings: { Ports: {} },
        },
      ]);
    const runner = new FakeRunner(async (args) => {
      if (args[0] === 'ps') {
        return { stdout: 'id-1\nid-2\n', stderr: '' };
      }
      if (args[1] === 'id-1') {
        return { stdout: makeInspect('id-1', 'adguard-agent-a-111111111111'), stderr: '' };
      }
      if (args[1] === 'id-2') {
        return { stdout: makeInspect('id-2', 'adguard-agent-b-222222222222'), stderr: '' };
      }
      throw new Error('unexpected docker args ' + args.join(' '));
    });
    const adapter = createDockerAdapter({ runner, env: {} });
    const scoped = await adapter.listManagedContainers({ workspace: '/abs/work' });
    expect(scoped.map((container) => ({ id: container.id, name: container.name }))).toEqual([
      { id: 'id-1', name: 'adguard-agent-a-111111111111' },
      { id: 'id-2', name: 'adguard-agent-b-222222222222' },
    ]);
    expect(runner.calls[0]!.args).toEqual([
      'ps',
      '--filter',
      'label=adguard-agent.managed=true',
      '--filter',
      'label=adguard-agent.workspace=/abs/work',
      '--format',
      '{{.ID}}',
    ]);
    expect(runner.calls[0]!.options?.timeoutMs).toBe(20_000);
    expect(runner.calls[1]!.args).toEqual(['inspect', 'id-1']);
    expect(runner.calls[1]!.options?.timeoutMs).toBe(10_000);
    expect(runner.calls[2]!.args).toEqual(['inspect', 'id-2']);

    runner.calls.length = 0;
    await adapter.listManagedContainers({ workspace: '/abs/work', all: true });
    expect(runner.calls[0]!.args).toEqual([
      'ps',
      '--filter',
      'label=adguard-agent.managed=true',
      '--format',
      '{{.ID}}',
    ]);
  });

  it('stopContainer runs docker stop -t 20 and detects forced termination', async () => {
    let output = 'cid\n';
    let advance = 0;
    let clock = 0;
    const runner = new FakeRunner(async () => {
      clock += advance;
      return { stdout: output, stderr: '' };
    });
    const adapter = createDockerAdapter({ runner, env: {}, now: () => clock });
    expect(await adapter.stopContainer('cid')).toEqual({ forced: false });
    expect(runner.calls[0]!.args).toEqual(['stop', '-t', '20', 'cid']);
    expect(runner.calls[0]!.options?.timeoutMs).toBe(30_000);

    output = 'cid\n';
    const sigkillRunner = new FakeRunner(async () => ({
      stdout: '',
      stderr: 'Container cid did not exit, sending SIGKILL',
    }));
    const sigkillAdapter = createDockerAdapter({ runner: sigkillRunner, env: {} });
    expect(await sigkillAdapter.stopContainer('cid')).toEqual({ forced: true });

    const failedRunner = new FakeRunner(async () => ({
      stdout: '',
      stderr: 'Error response from daemon: failed to exit container',
    }));
    const failedAdapter = createDockerAdapter({ runner: failedRunner, env: {} });
    expect(await failedAdapter.stopContainer('cid')).toEqual({ forced: true });

    advance = 20_000;
    clock = 0;
    runner.calls.length = 0;
    const elapsedAdapter = createDockerAdapter({ runner, env: {}, now: () => clock });
    expect(await elapsedAdapter.stopContainer('cid')).toEqual({ forced: true });
  });

  it('forceRemoveContainer runs docker rm -f and tolerates a missing container', async () => {
    const runner = new FakeRunner(async () => ({ stdout: 'name\n', stderr: '' }));
    const adapter = createDockerAdapter({ runner, env: {} });
    await expect(adapter.forceRemoveContainer('name')).resolves.toBeUndefined();
    expect(runner.calls[0]!.args).toEqual(['rm', '-f', 'name']);
    expect(runner.calls[0]!.options?.timeoutMs).toBe(10_000);

    const missingRunner = new FakeRunner(async () => {
      throw new DockerCommandError('No such container', {
        exitCode: 1,
        stdout: '',
        stderr: 'Error response from daemon: No such container: name',
      });
    });
    const missingAdapter = createDockerAdapter({ runner: missingRunner, env: {} });
    await expect(missingAdapter.forceRemoveContainer('name')).resolves.toBeUndefined();
  });

  it('waitForContainerRemoval polls inspect until absent and returns false after 5 seconds', async () => {
    let clock = 0;
    const sleeps: number[] = [];
    let inspectCalls = 0;
    const inspectBody = JSON.stringify([
      {
        Id: 'cid',
        Name: '/name',
        Image: 'sha256:' + 'f'.repeat(64),
        State: { Running: true },
        Config: {},
      },
    ]);
    const runner = new FakeRunner(async (args) => {
      if (args[0] === 'inspect') {
        inspectCalls += 1;
        if (inspectCalls <= 2) {
          return { stdout: inspectBody, stderr: '' };
        }
        throw new DockerCommandError('No such object', {
          exitCode: 1,
          stderr: 'Error response from daemon: No such object: name',
        });
      }
      throw new Error('unexpected ' + args.join(' '));
    });
    const adapter = createDockerAdapter({
      runner,
      env: {},
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    await expect(adapter.waitForContainerRemoval('name')).resolves.toBe(true);
    expect(sleeps).toEqual([250, 250]);
    expect(clock).toBe(500);

    clock = 0;
    sleeps.length = 0;
    inspectCalls = 0;
    const persistentRunner = new FakeRunner(async () => ({ stdout: inspectBody, stderr: '' }));
    const persistentAdapter = createDockerAdapter({
      runner: persistentRunner,
      env: {},
      now: () => clock,
      sleep: async (ms) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    await expect(persistentAdapter.waitForContainerRemoval('name')).resolves.toBe(false);
    expect(clock).toBe(5_000);
    expect(sleeps.length).toBeGreaterThan(0);
    expect(sleeps.every((ms) => ms === 250)).toBe(true);

    let optionClock = 0;
    const optionSleeps: number[] = [];
    const optionRunner = new FakeRunner(async () => {
      throw new DockerCommandError('No such object', {
        exitCode: 1,
        stderr: 'Error response from daemon: No such object: name',
      });
    });
    const optionAdapter = createDockerAdapter({ runner: optionRunner, env: {} });
    await expect(
      optionAdapter.waitForContainerRemoval('name', {
        timeoutMs: 1_000,
        pollIntervalMs: 100,
        now: () => optionClock,
        sleep: async (ms) => {
          optionSleeps.push(ms);
          optionClock += ms;
        },
      }),
    ).resolves.toBe(true);
    expect(optionSleeps).toEqual([]);
  });

  it('removeVolume runs docker volume rm and reports a missing volume', async () => {
    const runner = new FakeRunner(async () => ({ stdout: 'vol\n', stderr: '' }));
    const adapter = createDockerAdapter({ runner, env: {} });
    await expect(adapter.removeVolume('vol')).resolves.toBe(true);
    expect(runner.calls[0]!.args).toEqual(['volume', 'rm', 'vol']);
    expect(runner.calls[0]!.options?.timeoutMs).toBe(10_000);

    const missingRunner = new FakeRunner(async () => {
      throw new DockerCommandError('No such volume', {
        exitCode: 1,
        stdout: '',
        stderr: 'Error response from daemon: No such volume: vol',
      });
    });
    const missingAdapter = createDockerAdapter({ runner: missingRunner, env: {} });
    await expect(missingAdapter.removeVolume('vol')).resolves.toBe(false);

    const failingRunner = new FakeRunner(async () => {
      throw new DockerCommandError('permission denied', {
        exitCode: 1,
        stdout: '',
        stderr: 'Error response from daemon: permission denied',
      });
    });
    const failingAdapter = createDockerAdapter({ runner: failingRunner, env: {} });
    await expect(failingAdapter.removeVolume('vol')).rejects.toMatchObject({
      prefix: '[docker_unavailable]',
    });
  });

  it('docker command failures distinguish missing binary, stopped daemon, and timeout', async () => {
    const missingRunner = new FakeRunner(async () => {
      throw new DockerCommandError('spawn docker ENOENT', { code: 'ENOENT' });
    });
    const missingAdapter = createDockerAdapter({ runner: missingRunner, env: {} });
    try {
      await missingAdapter.inspectContainer('name');
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({ prefix: '[docker_unavailable]' });
      expect((error as Error).message).toMatch(/docker/i);
      expect((error as Error).message).toMatch(/not found|not available|install/i);
    }

    const stoppedRunner = new FakeRunner(async () => {
      throw new DockerCommandError('Command failed', {
        exitCode: 1,
        stdout: '',
        stderr:
          'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?',
      });
    });
    const stoppedAdapter = createDockerAdapter({ runner: stoppedRunner, env: {} });
    try {
      await stoppedAdapter.inspectContainer('name');
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({ prefix: '[docker_unavailable]' });
      expect((error as Error).message).toMatch(/connection|connect/i);
      expect((error as Error).message).toMatch(/start Docker/i);
    }

    const timeoutRunner = new FakeRunner(async () => {
      throw new DockerCommandError('docker timed out', { timedOut: true, code: 'ETIMEDOUT' });
    });
    const timeoutAdapter = createDockerAdapter({ runner: timeoutRunner, env: {} });
    try {
      await timeoutAdapter.inspectContainer('name');
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({ prefix: '[docker_unavailable]' });
      expect((error as Error).message).toMatch(/timed out/i);
      expect((error as Error).message).toMatch(/10\s?(s|000 ms)/i);
    }
    expect(timeoutRunner.calls[0]!.options?.timeoutMs).toBe(10_000);
  });
});
