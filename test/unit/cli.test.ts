import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import {
  CliUsageError,
  formatHelp,
  main,
  parseCliArgs,
  resolveServeConfig,
  runCli,
  isValidImageReference,
  type CliDeps,
} from '../../src/cli.js';
import type { DockerAdapter } from '../../src/host/docker.js';
import { containerNameFor, volumeNameFor } from '../../src/host/session.js';
import { PACKAGE_VERSION, type ContainerInfo } from '../../src/shared/types.js';

function captureStream(): { stream: Writable; text: () => string } {
  let output = '';
  const stream = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => output };
}

function makeFakeDocker(overrides: Partial<Record<keyof DockerAdapter, unknown>> = {}) {
  return {
    assertLocalEndpoint: vi.fn(async () => undefined),
    buildImage: vi.fn(async () => undefined),
    resolveImageId: vi.fn(async () => 'sha256:' + 'a'.repeat(64)),
    inspectContainer: vi.fn(async () => null as ContainerInfo | null),
    runSessionContainer: vi.fn(async () => 'container-id'),
    listManagedContainers: vi.fn(async () => [] as ContainerInfo[]),
    stopContainer: vi.fn(async () => ({ forced: false })),
    forceRemoveContainer: vi.fn(async () => undefined),
    waitForContainerRemoval: vi.fn(async () => true),
    removeVolume: vi.fn(async () => true),
    logs: vi.fn(async () => ''),
    ...overrides,
  };
}

function makeCliDocker(overrides: Partial<Record<keyof DockerAdapter, unknown>> = {}): {
  docker: DockerAdapter;
  methods: ReturnType<typeof makeFakeDocker>;
} {
  const methods = makeFakeDocker(overrides);
  return { docker: methods as unknown as DockerAdapter, methods };
}

function makeSessionContainer(
  workspacePath: string,
  sessionName: string,
  overrides: Partial<ContainerInfo> = {},
): ContainerInfo {
  return {
    id: 'container-id',
    name: containerNameFor(workspacePath, sessionName),
    imageId: 'sha256:' + 'a'.repeat(64),
    running: true,
    labels: {
      'adguard-agent.managed': 'true',
      'adguard-agent.session': sessionName,
      'adguard-agent.workspace': workspacePath,
      'adguard-agent.persistent': 'false',
      'adguard-agent.image': 'adguard-agent-browser:latest',
      'adguard-agent.uid': '501',
      'adguard-agent.gid': '20',
    },
    ...overrides,
  };
}

const cliHostIdentity = () => ({ uid: 501, gid: 20 });

describe('cli', () => {
  let root: string;
  let workspace: string;
  const restrictedPaths: string[] = [];

  beforeEach(() => {
    root = mkdtempSync(path.join(realpathSync(tmpdir()), 'adguard-agent-cli-'));
    workspace = path.join(root, 'workspace');
    mkdirSync(workspace, { mode: 0o755 });
  });

  afterEach(() => {
    for (const restricted of restrictedPaths.splice(0)) {
      chmodSync(restricted, 0o700);
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('parseCliArgs uses defaults and environment fallbacks', () => {
    expect(parseCliArgs([], {}, workspace)).toEqual({
      kind: 'serve',
      sessionName: 'default',
      workspace,
      imageRef: 'adguard-agent-browser:latest',
      addHosts: [],
      persistent: false,
    });

    expect(
      parseCliArgs(
        [],
        {
          ADGUARD_AGENT_SESSION: 'env-session',
          ADGUARD_AGENT_WORKSPACE: '/env/workspace',
          ADGUARD_AGENT_IMAGE: 'env-image:v1',
        },
        workspace,
      ),
    ).toEqual({
      kind: 'serve',
      sessionName: 'env-session',
      workspace: '/env/workspace',
      imageRef: 'env-image:v1',
      addHosts: [],
      persistent: false,
    });
  });

  it('parseCliArgs lets explicit flags win over environment', () => {
    const env = {
      ADGUARD_AGENT_SESSION: 'env-session',
      ADGUARD_AGENT_WORKSPACE: '/env/workspace',
      ADGUARD_AGENT_IMAGE: 'env-image:v1',
    };
    expect(
      parseCliArgs(
        [
          '-s',
          'short-session',
          '--session',
          'long-session',
          '--workspace',
          '/flag/workspace',
          '--image',
          'flag-image:v2',
          '--add-host',
          'host.docker.internal:host-gateway',
          '--add-host',
          'example.com:127.0.0.1',
        ],
        env,
        workspace,
      ),
    ).toEqual({
      kind: 'serve',
      sessionName: 'long-session',
      workspace: '/flag/workspace',
      imageRef: 'flag-image:v2',
      addHosts: ['host.docker.internal:host-gateway', 'example.com:127.0.0.1'],
      persistent: false,
    });

    expect(
      parseCliArgs(
        [
          '--session=eq-session',
          '--workspace=/eq/workspace',
          '--image=eq-image:tag',
          '--add-host=h:1.2.3.4',
        ],
        env,
        workspace,
      ),
    ).toEqual({
      kind: 'serve',
      sessionName: 'eq-session',
      workspace: '/eq/workspace',
      imageRef: 'eq-image:tag',
      addHosts: ['h:1.2.3.4'],
      persistent: false,
    });

    expect(parseCliArgs(['--help'], {}, workspace)).toEqual({ kind: 'help' });
    expect(parseCliArgs(['--version'], {}, workspace)).toEqual({ kind: 'version' });
    expect(parseCliArgs(['-v'], {}, workspace)).toEqual({ kind: 'version' });
  });

  it('resolveServeConfig rejects invalid session names', () => {
    const invalid = ['', 'a'.repeat(65), 'has space', 'path/sep', 'path\\sep', 'bad:name'];
    for (const sessionName of invalid) {
      expect(() =>
        resolveServeConfig(['--session', sessionName], {}, '/nonexistent/workspace', () => ({
          uid: 0,
          gid: 0,
        })),
      ).toThrowError(/session/i);
    }
    expect(() =>
      resolveServeConfig([], { ADGUARD_AGENT_SESSION: '' }, '/nonexistent/workspace', () => ({
        uid: 0,
        gid: 0,
      })),
    ).toThrowError(/session/i);
    for (const sessionName of ['valid', 'A.b_c-1']) {
      expect(
        resolveServeConfig(['--session', sessionName], {}, workspace, () => ({
          uid: 501,
          gid: 20,
        })).sessionName,
      ).toBe(sessionName);
    }
  });

  it('parseCliArgs parses prepare defaults and image, Chrome, AdGuard, and checksum options', () => {
    expect(parseCliArgs(['prepare'], {}, workspace)).toEqual({
      kind: 'prepare',
      imageRef: 'adguard-agent-browser:latest',
    });
    expect(
      parseCliArgs(
        [
          'prepare',
          '--image=custom:tag',
          '--adguard-version',
          'v5.7.0',
          '--chrome-version',
          '143.0.7499.40',
          '--adguard-sha256=' + 'a'.repeat(64),
        ],
        { ADGUARD_AGENT_IMAGE: 'env-image:tag' },
        workspace,
      ),
    ).toEqual({
      kind: 'prepare',
      imageRef: 'custom:tag',
      adguardVersion: 'v5.7.0',
      chromeVersion: '143.0.7499.40',
      adguardSha256: 'a'.repeat(64),
    });
    expect(
      parseCliArgs(['prepare'], { ADGUARD_AGENT_IMAGE: 'env-image:tag' }, workspace),
    ).toMatchObject({ imageRef: 'env-image:tag' });
  });

  it('parseCliArgs rejects prepare-inapplicable flags and prepare-only flags on other commands', () => {
    const invalid = [
      ['prepare', '-s', 'sess'],
      ['prepare', '--workspace', '/ws'],
      ['prepare', '--persistent'],
      ['prepare', '--add-host', 'h:1.2.3.4'],
      ['prepare', '--all'],
      ['list', '--adguard-version', '5.6.3'],
      ['list', '--chrome-version', '143.0.7499.40'],
      ['close', '--adguard-sha256', 'a'.repeat(64)],
    ];
    for (const argv of invalid) {
      expect(() => parseCliArgs(argv, {}, workspace)).toThrowError(CliUsageError);
    }
  });

  it('parseCliArgs rejects unknown flags, misplaced commands, and positional arguments', () => {
    const cases = [
      ['--unknown'],
      ['--unknown=value'],
      ['stray'],
      ['--session', 'valid', 'list'],
      ['list', 'stray'],
      ['close', 'extra'],
    ];
    for (const argv of cases) {
      expect(() => parseCliArgs(argv, { ADGUARD_AGENT_SESSION: 'env' }, workspace)).toThrowError(
        CliUsageError,
      );
    }
  });

  it('parseCliArgs accepts --persistent and resolves ADGUARD_AGENT_PERSISTENT 1 or true', () => {
    expect(parseCliArgs([], {}, workspace)).toMatchObject({ persistent: false });
    expect(parseCliArgs([], { ADGUARD_AGENT_PERSISTENT: '1' }, workspace)).toMatchObject({
      persistent: true,
    });
    expect(parseCliArgs([], { ADGUARD_AGENT_PERSISTENT: 'true' }, workspace)).toMatchObject({
      persistent: true,
    });
    for (const value of ['0', 'false', 'yes', '', 'TRUE']) {
      expect(parseCliArgs([], { ADGUARD_AGENT_PERSISTENT: value }, workspace)).toMatchObject({
        persistent: false,
      });
    }
    expect(
      parseCliArgs(['--persistent'], { ADGUARD_AGENT_PERSISTENT: '0' }, workspace),
    ).toMatchObject({ persistent: true });
    expect(
      parseCliArgs(['--persistent'], { ADGUARD_AGENT_PERSISTENT: '1' }, workspace),
    ).toMatchObject({ persistent: true });
    for (const argv of [['--persistent=true'], ['--persistent=false'], ['--persistent=1']]) {
      expect(() => parseCliArgs(argv, {}, workspace)).toThrowError(CliUsageError);
    }
  });

  it('parseCliArgs parses list, close, close-all, and delete-data with session and workspace selection', () => {
    expect(parseCliArgs(['list', '--all', '--workspace', '/flag/ws'], {}, workspace)).toEqual({
      kind: 'list',
      workspace: '/flag/ws',
      all: true,
    });
    expect(parseCliArgs(['list'], { ADGUARD_AGENT_WORKSPACE: '/env/ws' }, workspace)).toEqual({
      kind: 'list',
      workspace: '/env/ws',
      all: false,
    });
    expect(
      parseCliArgs(
        ['close', '-s', 'flag-session', '--workspace', '/flag/ws'],
        { ADGUARD_AGENT_SESSION: 'env-session', ADGUARD_AGENT_WORKSPACE: '/env/ws' },
        workspace,
      ),
    ).toEqual({
      kind: 'close',
      workspace: '/flag/ws',
      sessionName: 'flag-session',
    });
    expect(parseCliArgs(['close'], { ADGUARD_AGENT_SESSION: 'env-session' }, workspace)).toEqual({
      kind: 'close',
      workspace,
      sessionName: 'env-session',
    });
    expect(
      parseCliArgs(
        ['close-all', '--workspace', '/flag/ws'],
        { ADGUARD_AGENT_WORKSPACE: '/env/ws' },
        workspace,
      ),
    ).toEqual({
      kind: 'close-all',
      workspace: '/flag/ws',
    });
    expect(parseCliArgs(['close-all'], {}, workspace)).toEqual({
      kind: 'close-all',
      workspace,
    });
    expect(
      parseCliArgs(
        ['delete-data', '--session', 'flag-session', '--workspace', '/flag/ws'],
        { ADGUARD_AGENT_SESSION: 'env-session', ADGUARD_AGENT_WORKSPACE: '/env/ws' },
        workspace,
      ),
    ).toEqual({
      kind: 'delete-data',
      workspace: '/flag/ws',
      sessionName: 'flag-session',
    });
    expect(
      parseCliArgs(['delete-data'], { ADGUARD_AGENT_SESSION: 'env-session' }, workspace),
    ).toEqual({
      kind: 'delete-data',
      workspace,
      sessionName: 'env-session',
    });
    expect(() =>
      parseCliArgs(['list', '--workspace', '/ws', '--all'], {}, workspace),
    ).not.toThrow();
    const misplacedCommands = [
      ['--workspace', '/ws', 'list'],
      ['--session', 'valid', 'close'],
      ['--workspace', '/ws', 'close-all'],
      ['--persistent', 'delete-data'],
    ];
    const inapplicable: string[][] = [
      ['list', '--session', 's'],
      ['list', '--image', 'img:tag'],
      ['list', '--persistent'],
      ['list', '--add-host', 'h:1.2.3.4'],
      ['close', '--persistent'],
      ['close', '--all'],
      ['close', '--image', 'img:tag'],
      ['close', '--add-host', 'h:1.2.3.4'],
      ['close-all', '-s', 's'],
      ['close-all', '--all'],
      ['close-all', '--image', 'img:tag'],
      ['close-all', '--persistent'],
      ['delete-data', '--persistent'],
      ['delete-data', '--image', 'img:tag'],
      ['delete-data', '--all'],
      ['--all'],
      ['--all=true'],
    ];
    for (const argv of [...misplacedCommands, ...inapplicable]) {
      expect(() => parseCliArgs(argv, {}, workspace)).toThrowError(CliUsageError);
    }
  });

  it('resolveServeConfig carries persistent from flag or environment', () => {
    const identity = () => ({ uid: 501, gid: 20 });
    expect(resolveServeConfig([], {}, workspace, identity).persistent).toBe(false);
    expect(
      resolveServeConfig([], { ADGUARD_AGENT_PERSISTENT: '1' }, workspace, identity).persistent,
    ).toBe(true);
    expect(
      resolveServeConfig([], { ADGUARD_AGENT_PERSISTENT: 'true' }, workspace, identity).persistent,
    ).toBe(true);
    expect(
      resolveServeConfig([], { ADGUARD_AGENT_PERSISTENT: '0' }, workspace, identity).persistent,
    ).toBe(false);
    expect(
      resolveServeConfig(['--persistent'], { ADGUARD_AGENT_PERSISTENT: '0' }, workspace, identity)
        .persistent,
    ).toBe(true);
  });

  it('parseCliArgs rejects missing values for -s, --session, --workspace, --image, and --add-host', () => {
    const flags = ['-s', '--session', '--workspace', '--image', '--add-host'];
    for (const flag of flags) {
      expect(() => parseCliArgs([flag], {}, workspace)).toThrowError(CliUsageError);
    }
    for (const flag of ['--session', '--workspace', '--image', '--add-host']) {
      expect(() => parseCliArgs([flag + '='], {}, workspace)).toThrowError(CliUsageError);
    }
    expect(() =>
      parseCliArgs(['--session', '--image', 'valid:latest'], {}, workspace),
    ).toThrowError(CliUsageError);
  });

  it('runCli prepare builds the requested worker image and validates prepare options', async () => {
    writeFileSync(path.join(root, 'Dockerfile'), 'FROM scratch\n');
    writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    const { docker, methods } = makeCliDocker();
    const deps: CliDeps = { docker, hostIdentity: cliHostIdentity, packageRoot: root };
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runCli(
      [
        'prepare',
        '--image',
        'custom:tag',
        '--adguard-version',
        'v5.7.0',
        '--chrome-version',
        '143.0.7499.40',
        '--adguard-sha256',
        'A'.repeat(64),
      ],
      {},
      workspace,
      { stdout: stdout.stream, stderr: stderr.stream },
      deps,
    );
    expect(code).toBe(0);
    expect(stderr.text()).toBe('');
    expect(methods.assertLocalEndpoint).toHaveBeenCalledTimes(1);
    expect(methods.buildImage).toHaveBeenCalledWith({
      imageRef: 'custom:tag',
      contextDir: root,
      adguardVersion: '5.7.0',
      adguardSha256: 'a'.repeat(64),
      chromeVersion: '143.0.7499.40',
    });
    expect(stdout.text()).toContain('Building worker image custom:tag...');
    expect(stdout.text()).toContain('Worker image custom:tag is ready.');

    for (const [argv, pattern] of [
      [['prepare', '--image', 'bad image!!'], /Invalid image reference/],
      [['prepare', '--adguard-version', 'bad'], /Invalid AdGuard version/],
      [['prepare', '--chrome-version', '143'], /Invalid Chrome version/],
      [
        ['prepare', '--adguard-version', '5.6.3', '--adguard-sha256', 'abc'],
        /Invalid AdGuard archive SHA-256/,
      ],
      [['prepare', '--adguard-sha256', 'a'.repeat(64)], /requires --adguard-version/],
    ] as Array<[string[], RegExp]>) {
      const error = captureStream();
      const invalidCode = await runCli(
        argv,
        {},
        workspace,
        { stdout: captureStream().stream, stderr: error.stream },
        deps,
      );
      expect(invalidCode).toBe(1);
      expect(error.text()).toMatch(pattern);
      expect(methods.buildImage).toHaveBeenCalledTimes(1);
    }
  });

  it('runCli writes invalid-argument errors to stderr and returns exit code 1', async () => {
    expect(typeof main).toBe('function');
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runCli(['--unknown'], {}, workspace, {
      stdout: stdout.stream,
      stderr: stderr.stream,
    });
    expect(code).toBe(1);
    expect(stdout.text()).toBe('');
    expect(stderr.text()).toMatch(/unknown/i);

    const helpOut = captureStream();
    const helpErr = captureStream();
    const helpCode = await runCli(['--help'], {}, workspace, {
      stdout: helpOut.stream,
      stderr: helpErr.stream,
    });
    expect(helpCode).toBe(0);
    expect(helpOut.text()).toContain('--session');
    expect(helpOut.text()).toContain('adguard-agent prepare');
    expect(helpOut.text()).toContain('--chrome-version');
    expect(helpOut.text()).toContain('--adguard-version');
    expect(helpOut.text()).toContain(PACKAGE_VERSION);
    expect(helpOut.text()).toContain('-v, --version');
    expect(helpErr.text()).toBe('');

    for (const flag of ['--version', '-v']) {
      const versionOut = captureStream();
      const versionErr = captureStream();
      const versionCode = await runCli([flag], {}, workspace, {
        stdout: versionOut.stream,
        stderr: versionErr.stream,
      });
      expect(versionCode).toBe(0);
      expect(versionOut.text()).toBe(PACKAGE_VERSION + '\n');
      expect(versionErr.text()).toBe('');
    }
  });

  it('runCli list prints session name, running state, image, and persistence mode and list --all includes other workspaces', async () => {
    const canonical = realpathSync(workspace);
    const otherWorkspace = path.join(root, 'other');
    mkdirSync(otherWorkspace);
    const sessionA = makeSessionContainer(canonical, 'alpha', {
      labels: {
        'adguard-agent.managed': 'true',
        'adguard-agent.session': 'alpha',
        'adguard-agent.workspace': canonical,
        'adguard-agent.persistent': 'false',
        'adguard-agent.image': 'img:alpha',
        'adguard-agent.uid': '501',
        'adguard-agent.gid': '20',
      },
    });
    const sessionB = makeSessionContainer(canonical, 'beta', {
      labels: {
        'adguard-agent.managed': 'true',
        'adguard-agent.session': 'beta',
        'adguard-agent.workspace': canonical,
        'adguard-agent.persistent': 'true',
        'adguard-agent.image': 'img:beta',
        'adguard-agent.uid': '501',
        'adguard-agent.gid': '20',
      },
    });
    const otherSession = makeSessionContainer(otherWorkspace, 'other', {
      labels: {
        'adguard-agent.managed': 'true',
        'adguard-agent.session': 'other',
        'adguard-agent.workspace': realpathSync(otherWorkspace),
        'adguard-agent.persistent': 'false',
        'adguard-agent.image': 'img:other',
        'adguard-agent.uid': '501',
        'adguard-agent.gid': '20',
      },
    });
    const allContainers = [sessionB, otherSession, sessionA];
    const { docker, methods } = makeCliDocker({
      listManagedContainers: vi.fn(async (options: { workspace?: string; all?: boolean }) =>
        allContainers.filter(
          (container) =>
            options.all === true ||
            container.labels['adguard-agent.workspace'] === options.workspace,
        ),
      ),
    });
    const deps: CliDeps = { docker, hostIdentity: cliHostIdentity };

    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runCli(
      ['list'],
      {},
      workspace,
      { stdout: stdout.stream, stderr: stderr.stream },
      deps,
    );
    expect(code).toBe(0);
    expect(stderr.text()).toBe('');
    expect(stdout.text()).toBe(
      'alpha\trunning\timg:alpha\ttemporary\nbeta\trunning\timg:beta\tpersistent\n',
    );
    expect(methods.listManagedContainers).toHaveBeenCalledWith({
      workspace: canonical,
      all: false,
    });

    const allOut = captureStream();
    const allErr = captureStream();
    const allCode = await runCli(
      ['list', '--all'],
      {},
      workspace,
      { stdout: allOut.stream, stderr: allErr.stream },
      deps,
    );
    expect(allCode).toBe(0);
    expect(allErr.text()).toBe('');
    expect(allOut.text()).toBe(
      'alpha\trunning\timg:alpha\ttemporary\nbeta\trunning\timg:beta\tpersistent\nother\trunning\timg:other\ttemporary\n',
    );
    expect(methods.listManagedContainers).toHaveBeenLastCalledWith({
      workspace: canonical,
      all: true,
    });
  });

  it('runCli close stops the selected container, waits for removal, and reports a missing session with a non-zero exit code', async () => {
    const canonical = realpathSync(workspace);
    const container = makeSessionContainer(canonical, 'sess');
    const { docker, methods } = makeCliDocker({
      inspectContainer: vi.fn(async () => container),
    });
    const deps: CliDeps = { docker, hostIdentity: cliHostIdentity };
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runCli(
      ['close', '-s', 'sess'],
      {},
      workspace,
      { stdout: stdout.stream, stderr: stderr.stream },
      deps,
    );
    expect(code).toBe(0);
    expect(stderr.text()).toBe('');
    expect(methods.inspectContainer).toHaveBeenCalledWith(containerNameFor(canonical, 'sess'));
    expect(methods.stopContainer).toHaveBeenCalledWith(container.id);
    expect(methods.waitForContainerRemoval).toHaveBeenCalledWith(container.id);
    expect(methods.forceRemoveContainer).not.toHaveBeenCalled();

    const missing = makeCliDocker({
      inspectContainer: vi.fn(async () => null),
    });
    const missingErr = captureStream();
    const missingCode = await runCli(
      ['close', '-s', 'missing'],
      {},
      workspace,
      { stdout: captureStream().stream, stderr: missingErr.stream },
      { docker: missing.docker, hostIdentity: cliHostIdentity },
    );
    expect(missingCode).toBe(1);
    expect(missingErr.text()).toContain('missing');
    expect(missingErr.text()).toMatch(/not running|not found|missing/i);
    expect(missing.methods.stopContainer).not.toHaveBeenCalled();
    expect(missing.methods.waitForContainerRemoval).not.toHaveBeenCalled();
    expect(missing.methods.forceRemoveContainer).not.toHaveBeenCalled();
  });

  it('runCli close rejects an unrelated container holding the canonical name with conflict and makes no stop or removal call', async () => {
    const canonical = realpathSync(workspace);
    const base = makeSessionContainer(canonical, 'sess');
    const candidates: ContainerInfo[] = [
      { ...base, labels: { ...base.labels, 'adguard-agent.managed': 'false' } },
      { ...base, labels: { ...base.labels, 'adguard-agent.session': 'other' } },
      { ...base, labels: { ...base.labels, 'adguard-agent.workspace': '/other/workspace' } },
      { ...base, name: 'unexpected-container-name' },
    ];
    for (const candidate of candidates) {
      const { docker, methods } = makeCliDocker({
        inspectContainer: vi.fn(async () => candidate),
      });
      const stderr = captureStream();
      const code = await runCli(
        ['close', '-s', 'sess'],
        {},
        workspace,
        { stdout: captureStream().stream, stderr: stderr.stream },
        { docker, hostIdentity: cliHostIdentity },
      );
      expect(code).toBe(1);
      expect(stderr.text()).toContain('[conflict]');
      expect(stderr.text()).toContain(candidate.name);
      expect(methods.stopContainer).not.toHaveBeenCalled();
      expect(methods.waitForContainerRemoval).not.toHaveBeenCalled();
      expect(methods.forceRemoveContainer).not.toHaveBeenCalled();
    }
  });

  it('runCli close force-removes and warns when graceful stop times out', async () => {
    const canonical = realpathSync(workspace);
    const container = makeSessionContainer(canonical, 'sess');
    const scenarios = [
      { stop: { forced: true }, removed: true },
      { stop: { forced: false }, removed: false },
    ];
    for (const scenario of scenarios) {
      const { docker, methods } = makeCliDocker({
        inspectContainer: vi.fn(async () => container),
        stopContainer: vi.fn(async () => scenario.stop),
        waitForContainerRemoval: vi.fn(async () => scenario.removed),
      });
      const stderr = captureStream();
      const code = await runCli(
        ['close', '-s', 'sess'],
        {},
        workspace,
        { stdout: captureStream().stream, stderr: stderr.stream },
        { docker, hostIdentity: cliHostIdentity },
      );
      expect(code).toBe(0);
      expect(methods.forceRemoveContainer).toHaveBeenCalledWith(container.id);
      expect(stderr.text()).toContain('profile flush may be incomplete');
    }
  });

  it('runCli close-all stops every managed session in the current workspace', async () => {
    const canonical = realpathSync(workspace);
    const first = makeSessionContainer(canonical, 'first', { id: 'first-container-id' });
    const second = makeSessionContainer(canonical, 'second', { id: 'second-container-id' });
    const { docker, methods } = makeCliDocker({
      listManagedContainers: vi.fn(async (options: { workspace?: string; all?: boolean }) => {
        expect(options).toEqual({ workspace: canonical, all: false });
        return [second, first];
      }),
    });
    const stderr = captureStream();
    const code = await runCli(
      ['close-all'],
      {},
      workspace,
      { stdout: captureStream().stream, stderr: stderr.stream },
      { docker, hostIdentity: cliHostIdentity },
    );
    expect(code).toBe(0);
    expect(stderr.text()).toBe('');
    expect(methods.listManagedContainers).toHaveBeenCalledTimes(1);
    expect(methods.stopContainer).toHaveBeenCalledTimes(2);
    expect(methods.stopContainer).toHaveBeenNthCalledWith(1, second.id);
    expect(methods.stopContainer).toHaveBeenNthCalledWith(2, first.id);
    expect(methods.waitForContainerRemoval).toHaveBeenNthCalledWith(1, second.id);
    expect(methods.waitForContainerRemoval).toHaveBeenNthCalledWith(2, first.id);
    expect(methods.forceRemoveContainer).not.toHaveBeenCalled();
  });

  it('runCli close and close-all pin container IDs and never stop or remove a healthy replacement that reuses a canonical name', async () => {
    const canonical = realpathSync(workspace);
    const target = makeSessionContainer(canonical, 'sess', { id: 'target-container-id' });
    const replacement = makeSessionContainer(canonical, 'sess', {
      id: 'replacement-container-id',
      running: true,
    });
    const calls: string[] = [];
    let nameReused = false;
    const { docker, methods } = makeCliDocker({
      inspectContainer: vi.fn(async () => (nameReused ? replacement : target)),
      stopContainer: vi.fn(async (identifier: string) => {
        calls.push('stop:' + identifier);
        if (identifier === target.id) {
          nameReused = true;
        }
        return { forced: true };
      }),
      waitForContainerRemoval: vi.fn(async (identifier: string) => {
        calls.push('wait:' + identifier);
        return false;
      }),
      forceRemoveContainer: vi.fn(async (identifier: string) => {
        calls.push('remove:' + identifier);
      }),
    });
    const stderr = captureStream();
    const code = await runCli(
      ['close', '-s', 'sess'],
      {},
      workspace,
      { stdout: captureStream().stream, stderr: stderr.stream },
      { docker, hostIdentity: cliHostIdentity },
    );
    expect(code).toBe(0);
    expect(calls).toEqual(['stop:' + target.id, 'wait:' + target.id, 'remove:' + target.id]);
    expect(methods.stopContainer).not.toHaveBeenCalledWith(target.name);
    expect(methods.forceRemoveContainer).not.toHaveBeenCalledWith(replacement.id);
    expect(methods.forceRemoveContainer).not.toHaveBeenCalledWith(target.name);
    expect(stderr.text()).toContain('profile flush may be incomplete');

    const first = makeSessionContainer(canonical, 'first', { id: 'first-container-id' });
    const second = makeSessionContainer(canonical, 'second', { id: 'second-container-id' });
    const allCalls: string[] = [];
    const closeAll = makeCliDocker({
      listManagedContainers: vi.fn(async () => [first, second]),
      stopContainer: vi.fn(async (identifier: string) => {
        allCalls.push('stop:' + identifier);
        return { forced: false };
      }),
      waitForContainerRemoval: vi.fn(async (identifier: string) => {
        allCalls.push('wait:' + identifier);
        return true;
      }),
      forceRemoveContainer: vi.fn(async (identifier: string) => {
        allCalls.push('remove:' + identifier);
      }),
    });
    const allCode = await runCli(
      ['close-all'],
      {},
      workspace,
      { stdout: captureStream().stream, stderr: captureStream().stream },
      { docker: closeAll.docker, hostIdentity: cliHostIdentity },
    );
    expect(allCode).toBe(0);
    expect(allCalls).toEqual([
      'stop:first-container-id',
      'wait:first-container-id',
      'stop:second-container-id',
      'wait:second-container-id',
    ]);
    for (const identifier of [first.name, second.name, 'replacement-container-id']) {
      expect(closeAll.methods.stopContainer).not.toHaveBeenCalledWith(identifier);
      expect(closeAll.methods.waitForContainerRemoval).not.toHaveBeenCalledWith(identifier);
      expect(closeAll.methods.forceRemoveContainer).not.toHaveBeenCalledWith(identifier);
    }
  });

  it('runCli close-all rejects a container whose actual name does not match the canonical name for its session label and makes no stop or removal call', async () => {
    const canonical = realpathSync(workspace);
    const valid = makeSessionContainer(canonical, 'valid');
    const canonicalBad = makeSessionContainer(canonical, 'bad');
    const conflictCases: ContainerInfo[] = [
      { ...canonicalBad, name: 'wrong-actual-name' },
      { ...canonicalBad, labels: { ...canonicalBad.labels, 'adguard-agent.managed': 'false' } },
      { ...canonicalBad, labels: { ...canonicalBad.labels, 'adguard-agent.workspace': '/other' } },
      (() => {
        const labels = { ...canonicalBad.labels };
        delete labels['adguard-agent.session'];
        return { ...canonicalBad, labels };
      })(),
    ];
    for (const conflicting of conflictCases) {
      const { docker, methods } = makeCliDocker({
        listManagedContainers: vi.fn(async () => [valid, conflicting]),
      });
      const stderr = captureStream();
      const code = await runCli(
        ['close-all'],
        {},
        workspace,
        { stdout: captureStream().stream, stderr: stderr.stream },
        { docker, hostIdentity: cliHostIdentity },
      );
      expect(code).toBe(1);
      expect(stderr.text()).toContain('[conflict]');
      expect(stderr.text()).toContain(conflicting.name);
      expect(methods.stopContainer).not.toHaveBeenCalled();
      expect(methods.waitForContainerRemoval).not.toHaveBeenCalled();
      expect(methods.forceRemoveContainer).not.toHaveBeenCalled();
    }
  });

  it('runCli delete-data refuses a running session and removes the volume when stopped', async () => {
    const canonical = realpathSync(workspace);
    const volume = volumeNameFor(canonical, 'sess');
    const running = makeSessionContainer(canonical, 'sess');
    const runningFake = makeCliDocker({ inspectContainer: vi.fn(async () => running) });
    const runningErr = captureStream();
    const runningCode = await runCli(
      ['delete-data', '-s', 'sess'],
      {},
      workspace,
      { stdout: captureStream().stream, stderr: runningErr.stream },
      { docker: runningFake.docker, hostIdentity: cliHostIdentity },
    );
    expect(runningCode).toBe(1);
    expect(runningErr.text()).toMatch(/close/i);
    expect(runningFake.methods.removeVolume).not.toHaveBeenCalled();

    const stopped = makeSessionContainer(canonical, 'sess', { running: false });
    const stoppedFake = makeCliDocker({ inspectContainer: vi.fn(async () => stopped) });
    const stoppedCode = await runCli(
      ['delete-data', '-s', 'sess'],
      {},
      workspace,
      { stdout: captureStream().stream, stderr: captureStream().stream },
      { docker: stoppedFake.docker, hostIdentity: cliHostIdentity },
    );
    expect(stoppedCode).toBe(0);
    expect(stoppedFake.methods.removeVolume).toHaveBeenCalledWith(volume);

    const absentFake = makeCliDocker({ inspectContainer: vi.fn(async () => null) });
    const absentCode = await runCli(
      ['delete-data', '-s', 'sess'],
      {},
      workspace,
      { stdout: captureStream().stream, stderr: captureStream().stream },
      { docker: absentFake.docker, hostIdentity: cliHostIdentity },
    );
    expect(absentCode).toBe(0);
    expect(absentFake.methods.removeVolume).toHaveBeenCalledWith(volume);

    const missingVolumeFake = makeCliDocker({
      inspectContainer: vi.fn(async () => null),
      removeVolume: vi.fn(async () => false),
    });
    const missingOut = captureStream();
    const missingErr = captureStream();
    const missingCode = await runCli(
      ['delete-data', '-s', 'sess'],
      {},
      workspace,
      { stdout: missingOut.stream, stderr: missingErr.stream },
      { docker: missingVolumeFake.docker, hostIdentity: cliHostIdentity },
    );
    expect(missingCode).toBe(0);
    const missingText = missingOut.text() + missingErr.text();
    expect(missingText).toMatch(/no data volume/i);
    expect(missingText).toContain(volume);
  });

  it('runCli delete-data rejects running and stopped unrelated containers holding the canonical name with conflict before checking running state and makes no volume-removal call', async () => {
    const canonical = realpathSync(workspace);
    const base = makeSessionContainer(canonical, 'sess');
    const labelCases: Array<Record<string, string>> = [
      { ...base.labels, 'adguard-agent.managed': 'false' },
      { ...base.labels, 'adguard-agent.session': 'other' },
      { ...base.labels, 'adguard-agent.workspace': '/other/workspace' },
    ];
    for (const labels of labelCases) {
      for (const running of [true, false]) {
        const candidate = { ...base, labels, running };
        const { docker, methods } = makeCliDocker({
          inspectContainer: vi.fn(async () => candidate),
        });
        const stderr = captureStream();
        const code = await runCli(
          ['delete-data', '-s', 'sess'],
          {},
          workspace,
          { stdout: captureStream().stream, stderr: stderr.stream },
          { docker, hostIdentity: cliHostIdentity },
        );
        expect(code).toBe(1);
        expect(stderr.text()).toContain('[conflict]');
        expect(stderr.text()).toContain(candidate.name);
        expect(stderr.text()).not.toMatch(/close.*first/i);
        expect(methods.removeVolume).not.toHaveBeenCalled();
      }
    }
  });

  it('runCli validates workspace, session name, and host UID before session command Docker work', async () => {
    const cases: Array<{
      argv: string[];
      cwd: string;
      identity: () => { uid: number; gid: number };
    }> = [
      {
        argv: ['close', '--workspace', path.join(root, 'missing-workspace')],
        cwd: workspace,
        identity: cliHostIdentity,
      },
      {
        argv: ['close', '-s', 'bad/name'],
        cwd: workspace,
        identity: cliHostIdentity,
      },
      {
        argv: ['close'],
        cwd: workspace,
        identity: () => ({ uid: 0, gid: 0 }),
      },
      {
        argv: ['delete-data', '-s', 'bad/name'],
        cwd: workspace,
        identity: cliHostIdentity,
      },
    ];
    for (const testCase of cases) {
      const { docker, methods } = makeCliDocker();
      const stderr = captureStream();
      const code = await runCli(
        testCase.argv,
        {},
        testCase.cwd,
        { stdout: captureStream().stream, stderr: stderr.stream },
        { docker, hostIdentity: testCase.identity },
      );
      expect(code).toBe(1);
      expect(stderr.text().length).toBeGreaterThan(0);
      for (const method of Object.values(methods)) {
        expect(method).not.toHaveBeenCalled();
      }
    }

    const badSessionErr = captureStream();
    const badSessionCode = await runCli(
      ['close', '-s', 'bad/name'],
      {},
      workspace,
      { stdout: captureStream().stream, stderr: badSessionErr.stream },
      { hostIdentity: cliHostIdentity },
    );
    expect(badSessionCode).toBe(1);
    expect(badSessionErr.text()).toBe(
      'Invalid session name "bad/name": must match ^[A-Za-z0-9._-]{1,64}$.\n',
    );
  });

  it('runCli serve passes persistent configuration to the stdio server', async () => {
    const runServer = vi.fn(async () => undefined);
    const stdout = captureStream();
    const stderr = captureStream();
    const code = await runCli(
      ['--persistent'],
      {},
      workspace,
      { stdout: stdout.stream, stderr: stderr.stream },
      { hostIdentity: cliHostIdentity, runServer },
    );
    expect(code).toBe(0);
    expect(runServer).toHaveBeenCalledTimes(1);
    expect(runServer).toHaveBeenCalledWith(
      expect.objectContaining({
        persistent: true,
        workspace: realpathSync(workspace),
        uid: 501,
        gid: 20,
      }),
    );
    const secondRun = vi.fn(async () => undefined);
    await runCli(
      [],
      { ADGUARD_AGENT_PERSISTENT: '1' },
      workspace,
      { stdout: captureStream().stream, stderr: captureStream().stream },
      { hostIdentity: cliHostIdentity, runServer: secondRun },
    );
    expect(secondRun).toHaveBeenCalledWith(expect.objectContaining({ persistent: true }));
  });

  it('resolveServeConfig validates the workspace directory', () => {
    const missing = path.join(root, 'missing');
    expect(() =>
      resolveServeConfig(['--workspace', missing], {}, workspace, () => ({ uid: 501, gid: 20 })),
    ).toThrowError(CliUsageError);
    try {
      resolveServeConfig(['--workspace', missing], {}, workspace, () => ({ uid: 501, gid: 20 }));
    } catch (error) {
      expect((error as Error).message).toContain(missing);
    }

    const file = path.join(root, 'file.txt');
    writeFileSync(file, 'not a directory');
    try {
      resolveServeConfig(['--workspace', file], {}, workspace, () => ({ uid: 501, gid: 20 }));
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(CliUsageError);
      expect((error as Error).message).toContain(file);
    }

    const restricted = path.join(root, 'restricted');
    mkdirSync(restricted, { mode: 0o755 });
    chmodSync(restricted, 0o500);
    restrictedPaths.push(restricted);
    try {
      resolveServeConfig(['--workspace', restricted], {}, workspace, () => ({
        uid: 501,
        gid: 20,
      }));
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(CliUsageError);
      expect((error as Error).message).toContain(restricted);
    }

    const relative = path.join(root, 'relative-ws');
    mkdirSync(relative, { mode: 0o755 });
    const resolved = resolveServeConfig(['--workspace', 'relative-ws'], {}, root, () => ({
      uid: 501,
      gid: 20,
    }));
    expect(resolved.workspace).toBe(realpathSync(relative));
    expect(path.isAbsolute(resolved.workspace)).toBe(true);
  });

  it('resolveServeConfig rejects a root host UID', () => {
    try {
      resolveServeConfig([], {}, workspace, () => ({ uid: 0, gid: 0 }));
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(CliUsageError);
      expect((error as Error).message).toMatch(/root|non-root/i);
    }
    const config = resolveServeConfig([], {}, workspace, () => ({ uid: 501, gid: 20 }));
    expect(config.uid).toBe(501);
    expect(config.gid).toBe(20);
  });

  it('resolveServeConfig validates image references and add-host entries', () => {
    const identity = () => ({ uid: 501, gid: 20 });
    expect(
      resolveServeConfig(['--image', 'adguard-agent-browser:latest'], {}, workspace, identity)
        .imageRef,
    ).toBe('adguard-agent-browser:latest');
    expect(
      resolveServeConfig(
        ['--image', 'adguard-agent-browser@sha256:' + 'a'.repeat(64)],
        {},
        workspace,
        identity,
      ).imageRef,
    ).toBe('adguard-agent-browser@sha256:' + 'a'.repeat(64));
    expect(isValidImageReference('ghcr.io/org/image:v1.2.3')).toBe(true);
    expect(isValidImageReference('localhost:5000/repo/image')).toBe(true);
    for (const bad of [
      '',
      'bad image',
      ' repo:latest',
      'repo:latest ',
      'repo@sha256:abc',
      'repo:',
      'http://example.com/image',
      '-bad',
    ]) {
      expect(isValidImageReference(bad)).toBe(false);
      expect(() => resolveServeConfig(['--image', bad], {}, workspace, identity)).toThrowError(
        CliUsageError,
      );
    }

    expect(
      resolveServeConfig(
        ['--add-host', 'host.docker.internal:host-gateway', '--add-host', 'example.com:127.0.0.1'],
        {},
        workspace,
        identity,
      ).addHosts,
    ).toEqual(['host.docker.internal:host-gateway', 'example.com:127.0.0.1']);

    for (const bad of [
      'missing-colon',
      ':127.0.0.1',
      'host:',
      'host:not-an-ip',
      'bad host:1.2.3.4',
    ]) {
      expect(() => resolveServeConfig(['--add-host', bad], {}, workspace, identity)).toThrowError(
        CliUsageError,
      );
    }
  });

  it('formatHelp lists persistent option and session commands', () => {
    const help = formatHelp();
    expect(help).toContain('adguard-agent ' + PACKAGE_VERSION);
    expect(help).toContain('-v, --version');
    expect(help).toContain('--session');
    expect(help).toContain('--workspace');
    expect(help).toContain('--persistent');
    expect(help).toContain('ADGUARD_AGENT_PERSISTENT=1 or true');
    expect(help).toContain('--image');
    expect(help).toContain('--add-host');
    expect(help).toContain('list');
    expect(help).toContain('close');
    expect(help).toContain('close-all');
    expect(help).toContain('delete-data');
    expect(help).toContain('--all');
  });
});
