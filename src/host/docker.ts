import { spawn } from 'node:child_process';
import { ToolFailureError, type ContainerInfo } from '../shared/types.js';
import { parseContainerInspect, parseImageId } from './session.js';

const DOCKER_COMMAND_TIMEOUT_MS = 10_000;
const DOCKER_STOP_TIMEOUT_SECONDS = 20;
const DOCKER_STOP_COMMAND_TIMEOUT_MS = 30_000;
const DOCKER_PS_TIMEOUT_MS = 20_000;
const CONTAINER_REMOVAL_WAIT_MS = 5_000;
const CONTAINER_REMOVAL_POLL_INTERVAL_MS = 250;
const DOCKER_BUILD_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface DockerCommandOptions {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface DockerCommandResult {
  stdout: string;
  stderr: string;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface DockerCommandRunner {
  run(args: string[], options?: DockerCommandOptions): Promise<DockerCommandResult>;
}

interface DockerCommandErrorDetails {
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  code?: string;
  timedOut?: boolean;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export class DockerCommandError extends Error {
  readonly exitCode: number | null | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly code: string | undefined;
  readonly timedOut: boolean;

  constructor(message: string, details: DockerCommandErrorDetails = {}) {
    super(message);
    this.name = 'DockerCommandError';
    this.exitCode = details.exitCode;
    this.stdout = details.stdout ?? '';
    this.stderr = details.stderr ?? '';
    this.code = details.code;
    this.timedOut = details.timedOut ?? false;
  }
}

export class DockerNameConflictError extends ToolFailureError {
  readonly containerName: string;

  constructor(containerName: string, message?: string) {
    super(
      '[conflict]',
      message ??
        'Container name ' +
          containerName +
          ' is already in use by another container; refusing to start or remove it.',
    );
    this.name = 'DockerNameConflictError';
    this.containerName = containerName;
  }
}

export interface RunSessionContainerSpec {
  containerName: string;
  workspace: string;
  imageRef: string;
  labels: Record<string, string>;
  uid: number;
  gid: number;
  persistent?: boolean;
  volumeName?: string;
  addHosts?: string[];
}

interface StopContainerResult {
  forced: boolean;
}

interface WaitForContainerRemovalOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface BuildWorkerImageSpec {
  imageRef: string;
  contextDir: string;
  adguardVersion: string;
  adguardSha256: string;
  chromeVersion?: string;
}

export interface DockerAdapter {
  assertLocalEndpoint(): Promise<void>;
  buildImage(spec: BuildWorkerImageSpec): Promise<void>;
  resolveImageId(imageRef: string): Promise<string>;
  inspectContainer(name: string): Promise<ContainerInfo | null>;
  runSessionContainer(spec: RunSessionContainerSpec, token: string): Promise<string>;
  listManagedContainers(options: { workspace?: string; all?: boolean }): Promise<ContainerInfo[]>;
  stopContainer(name: string): Promise<StopContainerResult>;
  forceRemoveContainer(name: string): Promise<void>;
  waitForContainerRemoval(name: string, options?: WaitForContainerRemovalOptions): Promise<boolean>;
  removeVolume(volumeName: string): Promise<boolean>;
  logs(container: string, tailLines?: number): Promise<string>;
}

export interface DockerAdapterDeps {
  runner?: DockerCommandRunner;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

function createDefaultRunner(): DockerCommandRunner {
  return {
    run(args, options = {}) {
      const timeoutMs = options.timeoutMs ?? DOCKER_COMMAND_TIMEOUT_MS;
      const env = options.env ?? process.env;
      return new Promise<DockerCommandResult>((resolve, reject) => {
        let settled = false;
        let stdout = '';
        let stderr = '';
        const child = spawn('docker', args, {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const timer = setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // Process already exited.
          }
          reject(
            new DockerCommandError(
              'docker ' + args.join(' ') + ' timed out after ' + timeoutMs + ' ms',
              {
                timedOut: true,
                code: 'ETIMEDOUT',
                stdout,
                stderr,
              },
            ),
          );
        }, timeoutMs);
        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.on('error', (error: NodeJS.ErrnoException) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          reject(
            new DockerCommandError(error.message, {
              code: error.code,
              stdout,
              stderr,
            }),
          );
        });
        child.on('close', (code, signal) => {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          if (code === 0) {
            resolve({ stdout, stderr });
          } else {
            reject(
              new DockerCommandError(
                'docker ' +
                  args.join(' ') +
                  ' exited with code ' +
                  String(code ?? signal ?? 'unknown'),
                {
                  exitCode: code,
                  code: signal ? 'ESIGNAL' : undefined,
                  stdout,
                  stderr,
                },
              ),
            );
          }
        });
      });
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function redactTokensInText(text: string, redactTokens?: string[]): string {
  let redacted = text;
  for (const token of redactTokens ?? []) {
    if (token.length > 0) {
      redacted = redacted.split(token).join('[redacted]');
    }
  }
  return redacted;
}

function errorText(error: unknown): string {
  if (error instanceof DockerCommandError) {
    return [error.message, error.stderr, error.stdout].filter((part) => part.length > 0).join('\n');
  }
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  if (error instanceof DockerCommandError) {
    return error.code;
  }
  if (isRecord(error) && typeof error.code === 'string') {
    return error.code;
  }
  return undefined;
}

function isDaemonUnavailableText(lower: string): boolean {
  return (
    lower.includes('cannot connect to the docker daemon') ||
    lower.includes('is the docker daemon running') ||
    lower.includes('error during connect') ||
    lower.includes('connection refused') ||
    /dial unix[^\n]*connect/.test(lower) ||
    lower.includes('docker daemon is not running') ||
    lower.includes('docker desktop is not running')
  );
}

function mapDockerError(
  error: unknown,
  args: string[],
  timeoutMs: number,
  redactTokens?: string[],
): ToolFailureError {
  if (error instanceof ToolFailureError) {
    const redacted = redactTokensInText(error.message, redactTokens);
    return redacted === error.message ? error : new ToolFailureError(error.prefix, redacted);
  }
  const text = redactTokensInText(errorText(error), redactTokens);
  const lower = text.toLowerCase();
  const code = errorCode(error);
  if (
    (error instanceof DockerCommandError && error.timedOut) ||
    code === 'ETIMEDOUT' ||
    lower.includes('timed out')
  ) {
    return new ToolFailureError(
      '[docker_unavailable]',
      'docker ' + (args[0] ?? 'command') + ' timed out after ' + timeoutMs + ' ms.',
    );
  }
  if (
    code === 'ENOENT' ||
    lower.includes('spawn docker enoent') ||
    lower.includes('docker: command not found') ||
    lower.includes('command not found: docker') ||
    lower.includes('docker cli not found')
  ) {
    return new ToolFailureError(
      '[docker_unavailable]',
      'Docker CLI not found: the "docker" command is not available. Install Docker and make sure docker is on PATH.',
    );
  }
  if (isDaemonUnavailableText(lower)) {
    return new ToolFailureError(
      '[docker_unavailable]',
      'Cannot connect to the Docker daemon. Start Docker and try again. (' + text.trim() + ')',
    );
  }
  return new ToolFailureError(
    '[docker_unavailable]',
    'docker command failed: ' + (text.trim() || 'unknown error'),
  );
}

function isLocalUnixEndpoint(value: string): boolean {
  return value.startsWith('unix://') && value.length > 'unix://'.length;
}

function isMissingContainerError(error: unknown): boolean {
  if (error instanceof DockerCommandError && (error.code === 'ENOENT' || error.timedOut)) {
    return false;
  }
  const lower = errorText(error).toLowerCase();
  if (isDaemonUnavailableText(lower)) {
    return false;
  }
  return (
    lower.includes('no such object') ||
    lower.includes('no such container') ||
    lower.includes('no such id')
  );
}

function isMissingVolumeError(error: unknown): boolean {
  if (error instanceof DockerCommandError && (error.code === 'ENOENT' || error.timedOut)) {
    return false;
  }
  const lower = errorText(error).toLowerCase();
  if (isDaemonUnavailableText(lower)) {
    return false;
  }
  return lower.includes('no such volume') || lower.includes('volume not found');
}

function isNameConflictError(error: unknown, redactTokens?: string[]): boolean {
  const lower = redactTokensInText(errorText(error), redactTokens).toLowerCase();
  return (
    lower.includes('already in use') ||
    (lower.includes('conflict') && lower.includes('container name'))
  );
}

function isMissingImageError(error: unknown): boolean {
  if (error instanceof DockerCommandError && (error.code === 'ENOENT' || error.timedOut)) {
    return false;
  }
  const lower = errorText(error).toLowerCase();
  if (isDaemonUnavailableText(lower)) {
    return false;
  }
  return (
    lower.includes('no such image') ||
    lower.includes('image not found') ||
    lower.includes('no such object')
  );
}

export function createDockerAdapter(deps: DockerAdapterDeps = {}): DockerAdapter {
  const env = deps.env ?? process.env;
  const runner = deps.runner ?? createDefaultRunner();
  const now = deps.now ?? (() => Date.now());
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const invoke = (
    args: string[],
    extraEnv?: NodeJS.ProcessEnv,
    timeoutMs: number = DOCKER_COMMAND_TIMEOUT_MS,
  ): Promise<DockerCommandResult> => {
    return runner.run(args, {
      env: { ...env, ...(extraEnv ?? {}) },
      timeoutMs,
    });
  };

  const inspectContainer = async (name: string): Promise<ContainerInfo | null> => {
    const args = ['inspect', name];
    let result: DockerCommandResult;
    try {
      result = await invoke(args, undefined, DOCKER_COMMAND_TIMEOUT_MS);
    } catch (error) {
      if (isMissingContainerError(error)) {
        return null;
      }
      throw mapDockerError(error, args, DOCKER_COMMAND_TIMEOUT_MS);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout) as unknown;
    } catch {
      throw new ToolFailureError(
        '[docker_unavailable]',
        'docker inspect returned invalid JSON for container ' + name + '.',
      );
    }
    try {
      return parseContainerInspect(parsed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ToolFailureError(
        '[docker_unavailable]',
        'docker inspect returned unexpected data for container ' + name + ': ' + message,
      );
    }
  };

  return {
    async assertLocalEndpoint(): Promise<void> {
      if (env.DOCKER_HOST !== undefined) {
        if (!isLocalUnixEndpoint(env.DOCKER_HOST)) {
          throw new ToolFailureError(
            '[docker_unavailable]',
            'Unsupported Docker endpoint "' +
              env.DOCKER_HOST +
              '": this server supports only a local Unix socket Docker endpoint.',
          );
        }
        return;
      }
      const args = ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'];
      let result: DockerCommandResult;
      try {
        result = await invoke(args, undefined, DOCKER_COMMAND_TIMEOUT_MS);
      } catch (error) {
        throw mapDockerError(error, args, DOCKER_COMMAND_TIMEOUT_MS);
      }
      const endpoint = result.stdout.trim();
      if (!isLocalUnixEndpoint(endpoint)) {
        throw new ToolFailureError(
          '[docker_unavailable]',
          'Unsupported Docker endpoint "' +
            (endpoint || '(empty)') +
            '": this server supports only a local Unix socket Docker endpoint.',
        );
      }
    },

    async resolveImageId(imageRef: string): Promise<string> {
      const args = ['image', 'inspect', '--format', '{{.Id}}', imageRef];
      let result: DockerCommandResult;
      try {
        result = await invoke(args, undefined, DOCKER_COMMAND_TIMEOUT_MS);
      } catch (error) {
        if (isMissingImageError(error)) {
          if (imageRef.includes('@sha256:')) {
            throw new ToolFailureError(
              '[docker_unavailable]',
              'Worker image ' +
                imageRef +
                ' is not available locally. Load that image into the local Docker daemon and try again. To build the default local worker image, run: npx adguard-agent prepare',
            );
          }
          throw new ToolFailureError(
            '[docker_unavailable]',
            'Worker image ' +
              imageRef +
              ' is missing. Build it with: npx adguard-agent prepare --image ' +
              imageRef,
          );
        }
        throw mapDockerError(error, args, DOCKER_COMMAND_TIMEOUT_MS);
      }
      try {
        return parseImageId(result.stdout);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new ToolFailureError(
          '[docker_unavailable]',
          'docker image inspect returned an invalid image ID for ' + imageRef + ': ' + message,
        );
      }
    },

    async buildImage(spec: BuildWorkerImageSpec): Promise<void> {
      const args = [
        'build',
        '--tag',
        spec.imageRef,
        '--build-arg',
        'ADGUARD_VERSION=' + spec.adguardVersion,
        '--build-arg',
        'ADGUARD_SHA256=' + spec.adguardSha256,
      ];
      if (spec.chromeVersion !== undefined) {
        args.push('--build-arg', 'CHROME_VERSION=' + spec.chromeVersion);
      }
      args.push(spec.contextDir);
      try {
        await invoke(args, undefined, DOCKER_BUILD_TIMEOUT_MS);
      } catch (error) {
        throw mapDockerError(error, args, DOCKER_BUILD_TIMEOUT_MS);
      }
    },

    inspectContainer,

    async runSessionContainer(spec: RunSessionContainerSpec, token: string): Promise<string> {
      const args = ['run', '--rm', '-d', '--name', spec.containerName];
      for (const [key, value] of Object.entries(spec.labels)) {
        args.push('--label', key + '=' + value);
      }
      args.push('--user', String(spec.uid) + ':' + String(spec.gid));
      args.push('-e', 'HOME=/tmp/adguard-agent-home');
      args.push('-p', '127.0.0.1::8765');
      args.push('-v', spec.workspace + ':/work');
      if (spec.persistent === true) {
        if (!spec.volumeName) {
          throw new ToolFailureError(
            '[invalid_input]',
            'Persistent session container requires a volume name.',
          );
        }
        args.push('-v', spec.volumeName + ':/data');
        args.push('-e', 'ADGUARD_PROFILE_DIR=/data/profile');
      }
      for (const hostEntry of spec.addHosts ?? []) {
        args.push('--add-host', hostEntry);
      }
      args.push('-e', 'ADGUARD_WORKER_TOKEN');
      args.push(spec.imageRef);
      let result: DockerCommandResult;
      try {
        result = await invoke(args, { ADGUARD_WORKER_TOKEN: token }, DOCKER_COMMAND_TIMEOUT_MS);
      } catch (error) {
        if (isNameConflictError(error, [token])) {
          throw new DockerNameConflictError(spec.containerName);
        }
        throw mapDockerError(error, args, DOCKER_COMMAND_TIMEOUT_MS, [token]);
      }
      const containerId = result.stdout.trim();
      if (containerId.length === 0) {
        throw new ToolFailureError(
          '[docker_unavailable]',
          'docker run returned an empty container ID.',
        );
      }
      return containerId;
    },

    async listManagedContainers(options: {
      workspace?: string;
      all?: boolean;
    }): Promise<ContainerInfo[]> {
      const args = ['ps', '--filter', 'label=adguard-agent.managed=true'];
      if (!options.all && options.workspace !== undefined) {
        args.push('--filter', 'label=adguard-agent.workspace=' + options.workspace);
      }
      args.push('--format', '{{.ID}}');
      let result: DockerCommandResult;
      try {
        result = await invoke(args, undefined, DOCKER_PS_TIMEOUT_MS);
      } catch (error) {
        throw mapDockerError(error, args, DOCKER_PS_TIMEOUT_MS);
      }
      const ids = result.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      const containers: ContainerInfo[] = [];
      for (const id of ids) {
        const inspected = await inspectContainer(id);
        if (inspected) {
          containers.push(inspected);
        }
      }
      return containers;
    },

    async stopContainer(name: string): Promise<StopContainerResult> {
      const args = ['stop', '-t', String(DOCKER_STOP_TIMEOUT_SECONDS), name];
      const startedAt = now();
      let result: DockerCommandResult;
      try {
        result = await invoke(args, undefined, DOCKER_STOP_COMMAND_TIMEOUT_MS);
      } catch (error) {
        throw mapDockerError(error, args, DOCKER_STOP_COMMAND_TIMEOUT_MS);
      }
      const output = [result.stdout, result.stderr].join('\n');
      const forcedByOutput = /sigkill|failed[- ]to[- ]exit|did not exit/i.test(output);
      const elapsed = now() - startedAt;
      const forced = forcedByOutput || elapsed >= DOCKER_STOP_TIMEOUT_SECONDS * 1_000;
      return { forced };
    },

    async forceRemoveContainer(name: string): Promise<void> {
      const args = ['rm', '-f', name];
      try {
        await invoke(args, undefined, DOCKER_COMMAND_TIMEOUT_MS);
      } catch (error) {
        if (isMissingContainerError(error)) {
          return;
        }
        throw mapDockerError(error, args, DOCKER_COMMAND_TIMEOUT_MS);
      }
    },

    async waitForContainerRemoval(
      name: string,
      options: WaitForContainerRemovalOptions = {},
    ): Promise<boolean> {
      const timeoutMs = options.timeoutMs ?? CONTAINER_REMOVAL_WAIT_MS;
      const pollIntervalMs = options.pollIntervalMs ?? CONTAINER_REMOVAL_POLL_INTERVAL_MS;
      const wait = options.sleep ?? sleep;
      const clock = options.now ?? now;
      const startedAt = clock();
      for (;;) {
        if (clock() - startedAt >= timeoutMs) {
          return false;
        }
        const inspected = await inspectContainer(name);
        if (!inspected) {
          return true;
        }
        const elapsed = clock() - startedAt;
        if (elapsed >= timeoutMs) {
          return false;
        }
        await wait(Math.min(pollIntervalMs, timeoutMs - elapsed));
      }
    },

    async removeVolume(volumeName: string): Promise<boolean> {
      const args = ['volume', 'rm', volumeName];
      try {
        await invoke(args, undefined, DOCKER_COMMAND_TIMEOUT_MS);
        return true;
      } catch (error) {
        if (isMissingVolumeError(error)) {
          return false;
        }
        throw mapDockerError(error, args, DOCKER_COMMAND_TIMEOUT_MS);
      }
    },

    async logs(container: string, tailLines: number = 100): Promise<string> {
      const args = ['logs', '--tail', String(tailLines), container];
      try {
        const result = await invoke(args, undefined, DOCKER_COMMAND_TIMEOUT_MS);
        return [result.stdout, result.stderr].filter((part) => part.length > 0).join('\n');
      } catch {
        return '';
      }
    },
  };
}
