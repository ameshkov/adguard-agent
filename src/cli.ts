#!/usr/bin/env node
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_IMAGE,
  DEFAULT_SESSION_NAME,
  PACKAGE_VERSION,
  SESSION_NAME_PATTERN,
  ToolFailureError,
  type ContainerInfo,
  type ServeConfig,
} from './shared/types.js';
import { createDockerAdapter, type DockerAdapter } from './host/docker.js';
import { prepareWorkerImage } from './host/prepare.js';
import { runStdioServer } from './host/server.js';
import { assertManagedSessionLabels, containerNameFor, volumeNameFor } from './host/session.js';

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CliUsageError';
  }
}

export type ParsedCli =
  | { kind: 'help' }
  | { kind: 'version' }
  | {
      kind: 'serve';
      sessionName: string;
      workspace: string;
      imageRef: string;
      addHosts: string[];
      persistent: boolean;
    }
  | {
      kind: 'prepare';
      imageRef: string;
      adguardVersion?: string;
      adguardSha256?: string;
      chromeVersion?: string;
    }
  | { kind: 'list'; workspace: string; all: boolean }
  | { kind: 'close'; workspace: string; sessionName: string }
  | { kind: 'close-all'; workspace: string }
  | { kind: 'delete-data'; workspace: string; sessionName: string };

export interface CliIo {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

export interface CliDeps {
  docker?: DockerAdapter;
  hostIdentity?: () => { uid: number; gid: number };
  runServer?: (config: ServeConfig) => Promise<void>;
  packageRoot?: string;
  fetchImpl?: typeof fetch;
}

type CliCommandKind = 'serve' | 'prepare' | 'list' | 'close' | 'close-all' | 'delete-data';

const COMMAND_NAMES = new Set<string>(['prepare', 'list', 'close', 'close-all', 'delete-data']);

function isPersistentEnv(value: string | undefined): boolean {
  return value === '1' || value === 'true';
}

export function parseCliArgs(argv: string[], env: NodeJS.ProcessEnv, cwd: string): ParsedCli {
  let command: CliCommandKind = 'serve';
  let startIndex = 0;
  const first = argv[0];
  if (first !== undefined && COMMAND_NAMES.has(first)) {
    command = first as CliCommandKind;
    startIndex = 1;
  }

  let sessionName: string | undefined;
  let workspace: string | undefined;
  let imageRef: string | undefined;
  let adguardVersion: string | undefined;
  let adguardSha256: string | undefined;
  let chromeVersion: string | undefined;
  let persistentFlag = false;
  let all = false;
  const addHosts: string[] = [];

  const rejectInapplicable = (flag: string): void => {
    if (command === 'serve') {
      throw new CliUsageError('Unknown option: ' + flag);
    }
    throw new CliUsageError('Option ' + flag + ' is not applicable to ' + command + '.');
  };

  for (let index = startIndex; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '--help' || arg === '-h') {
      return { kind: 'help' };
    }
    if (arg === '--version' || arg === '-v') {
      return { kind: 'version' };
    }
    if (arg === '--persistent') {
      if (command !== 'serve') {
        rejectInapplicable(arg);
      }
      persistentFlag = true;
      continue;
    }
    if (arg === '--all') {
      if (command !== 'list') {
        rejectInapplicable(arg);
      }
      all = true;
      continue;
    }
    if (arg === '-s') {
      if (command !== 'serve' && command !== 'close' && command !== 'delete-data') {
        rejectInapplicable(arg);
      }
      sessionName = takeSeparatedValue(argv, index, arg);
      index += 1;
      continue;
    }
    if (arg.startsWith('--')) {
      const equalsIndex = arg.indexOf('=');
      const flag = equalsIndex >= 0 ? arg.slice(0, equalsIndex) : arg;
      const inlineValue = equalsIndex >= 0 ? arg.slice(equalsIndex + 1) : undefined;
      if (flag === '--persistent' || flag === '--all') {
        if (inlineValue !== undefined) {
          throw new CliUsageError('Option ' + flag + ' does not take a value.');
        }
      }
      if (
        ![
          '--session',
          '--workspace',
          '--image',
          '--add-host',
          '--adguard-version',
          '--adguard-sha256',
          '--chrome-version',
        ].includes(flag)
      ) {
        throw new CliUsageError('Unknown option: ' + flag);
      }
      if (
        flag === '--session' &&
        command !== 'serve' &&
        command !== 'close' &&
        command !== 'delete-data'
      ) {
        rejectInapplicable(flag);
      }
      if (flag === '--workspace' && command === 'prepare') {
        rejectInapplicable(flag);
      }
      if (flag === '--image' && command !== 'serve' && command !== 'prepare') {
        rejectInapplicable(flag);
      }
      if (flag === '--add-host' && command !== 'serve') {
        rejectInapplicable(flag);
      }
      if (
        (flag === '--adguard-version' ||
          flag === '--adguard-sha256' ||
          flag === '--chrome-version') &&
        command !== 'prepare'
      ) {
        rejectInapplicable(flag);
      }
      const value = readOptionValue(argv, index, flag, inlineValue);
      if (inlineValue === undefined) {
        index += 1;
      }
      switch (flag) {
        case '--session':
          sessionName = value;
          break;
        case '--workspace':
          workspace = value;
          break;
        case '--image':
          imageRef = value;
          break;
        case '--add-host':
          addHosts.push(value);
          break;
        case '--adguard-version':
          adguardVersion = value;
          break;
        case '--adguard-sha256':
          adguardSha256 = value;
          break;
        case '--chrome-version':
          chromeVersion = value;
          break;
      }
      continue;
    }
    if (arg.startsWith('-')) {
      if (arg !== '-h') {
        throw new CliUsageError('Unknown option: ' + arg);
      }
      return { kind: 'help' };
    }
    throw new CliUsageError('Unexpected argument or command: ' + arg);
  }

  const resolvedWorkspace = workspace ?? env.ADGUARD_AGENT_WORKSPACE ?? cwd;
  if (command === 'serve') {
    return {
      kind: 'serve',
      sessionName: sessionName ?? env.ADGUARD_AGENT_SESSION ?? DEFAULT_SESSION_NAME,
      workspace: resolvedWorkspace,
      imageRef: imageRef ?? env.ADGUARD_AGENT_IMAGE ?? DEFAULT_IMAGE,
      addHosts,
      persistent: persistentFlag || isPersistentEnv(env.ADGUARD_AGENT_PERSISTENT),
    };
  }
  if (command === 'prepare') {
    return {
      kind: 'prepare',
      imageRef: imageRef ?? env.ADGUARD_AGENT_IMAGE ?? DEFAULT_IMAGE,
      ...(adguardVersion !== undefined ? { adguardVersion } : {}),
      ...(adguardSha256 !== undefined ? { adguardSha256 } : {}),
      ...(chromeVersion !== undefined ? { chromeVersion } : {}),
    };
  }
  if (command === 'list') {
    return { kind: 'list', workspace: resolvedWorkspace, all };
  }
  if (command === 'close-all') {
    return { kind: 'close-all', workspace: resolvedWorkspace };
  }
  const resolvedSession = sessionName ?? env.ADGUARD_AGENT_SESSION ?? DEFAULT_SESSION_NAME;
  if (command === 'close') {
    return { kind: 'close', workspace: resolvedWorkspace, sessionName: resolvedSession };
  }
  return { kind: 'delete-data', workspace: resolvedWorkspace, sessionName: resolvedSession };
}

function takeSeparatedValue(argv: string[], index: number, flag: string): string {
  const next = argv[index + 1];
  if (next === undefined || next.length === 0 || next.startsWith('-')) {
    throw new CliUsageError('Option ' + flag + ' requires a value.');
  }
  return next;
}

function readOptionValue(
  argv: string[],
  index: number,
  flag: string,
  inlineValue: string | undefined,
): string {
  if (inlineValue !== undefined) {
    if (inlineValue.length === 0) {
      throw new CliUsageError('Option ' + flag + ' requires a non-empty value.');
    }
    return inlineValue;
  }
  return takeSeparatedValue(argv, index, flag);
}

function validateSessionName(sessionName: string): void {
  if (!SESSION_NAME_PATTERN.test(sessionName)) {
    throw new CliUsageError(
      'Invalid session name "' + sessionName + '": must match ' + SESSION_NAME_PATTERN.source + '.',
    );
  }
}

function resolveWorkspaceDir(requestedPath: string, cwd: string): string {
  const requestedWorkspace = path.resolve(cwd, requestedPath);
  let stats;
  try {
    stats = statSync(requestedWorkspace);
  } catch {
    throw new CliUsageError(
      'Workspace directory does not exist or is not accessible: ' + requestedWorkspace,
    );
  }
  if (!stats.isDirectory()) {
    throw new CliUsageError('Workspace path is not a directory: ' + requestedWorkspace);
  }
  try {
    accessSync(requestedWorkspace, constants.R_OK | constants.W_OK);
  } catch {
    throw new CliUsageError(
      'Workspace directory is not readable and writable: ' + requestedWorkspace,
    );
  }
  try {
    return realpathSync(requestedWorkspace);
  } catch {
    throw new CliUsageError('Workspace directory could not be resolved: ' + requestedWorkspace);
  }
}

function resolveHostIdentity(hostIdentity: () => { uid: number; gid: number }): {
  uid: number;
  gid: number;
} {
  const identity = hostIdentity();
  if (!Number.isInteger(identity.uid) || identity.uid <= 0) {
    throw new CliUsageError(
      'Refusing to run as root (UID ' + identity.uid + '): a non-root host user is required.',
    );
  }
  if (!Number.isInteger(identity.gid) || identity.gid < 0) {
    throw new CliUsageError('Invalid host GID: ' + identity.gid);
  }
  return identity;
}

export function resolveServeConfig(
  argv: string[],
  env: NodeJS.ProcessEnv,
  cwd: string,
  hostIdentity: () => { uid: number; gid: number } = defaultHostIdentity,
): ServeConfig {
  const parsed = parseCliArgs(argv, env, cwd);
  if (parsed.kind !== 'serve') {
    throw new CliUsageError(
      'Command ' + parsed.kind + ' cannot be resolved to a serve configuration.',
    );
  }
  validateSessionName(parsed.sessionName);
  const workspace = resolveWorkspaceDir(parsed.workspace, cwd);
  const identity = resolveHostIdentity(hostIdentity);
  if (!isValidImageReference(parsed.imageRef)) {
    throw new CliUsageError('Invalid image reference: ' + parsed.imageRef);
  }
  for (const entry of parsed.addHosts) {
    if (!isValidAddHost(entry)) {
      throw new CliUsageError('Invalid --add-host entry: ' + entry);
    }
  }

  return {
    sessionName: parsed.sessionName,
    workspace,
    imageRef: parsed.imageRef,
    addHosts: parsed.addHosts,
    persistent: parsed.persistent,
    uid: identity.uid,
    gid: identity.gid,
  };
}

function defaultHostIdentity(): { uid: number; gid: number } {
  return {
    uid: typeof process.getuid === 'function' ? process.getuid() : -1,
    gid: typeof process.getgid === 'function' ? process.getgid() : -1,
  };
}

export function isValidImageReference(ref: string): boolean {
  if (ref.length === 0 || /\s/.test(ref) || ref.startsWith('-') || ref.endsWith('/')) {
    return false;
  }
  let nameAndTag = ref;
  const digestIndex = ref.indexOf('@');
  if (digestIndex !== -1) {
    const digest = ref.slice(digestIndex + 1);
    if (ref.indexOf('@', digestIndex + 1) !== -1) {
      return false;
    }
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
      return false;
    }
    nameAndTag = ref.slice(0, digestIndex);
  }
  if (nameAndTag.length === 0) {
    return false;
  }
  let name = nameAndTag;
  const lastSlash = nameAndTag.lastIndexOf('/');
  const lastColon = nameAndTag.lastIndexOf(':');
  if (lastColon > lastSlash) {
    const tag = nameAndTag.slice(lastColon + 1);
    name = nameAndTag.slice(0, lastColon);
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(tag)) {
      return false;
    }
  }
  if (name.length === 0) {
    return false;
  }
  const parts = name.split('/');
  if (parts.some((part) => part.length === 0)) {
    return false;
  }
  let pathParts = parts;
  if (parts.length > 1) {
    const first = parts[0]!;
    if (first === 'localhost' || first.includes('.') || first.includes(':')) {
      if (
        !/^(?:(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*)|localhost)(?::[0-9]{1,5})?$/.test(
          first,
        )
      ) {
        return false;
      }
      pathParts = parts.slice(1);
    }
  }
  if (pathParts.length === 0) {
    return false;
  }
  const componentPattern = /^[a-z0-9]+(?:(?:[._]|__|[-]+)[a-z0-9]+)*$/;
  return pathParts.every((part) => componentPattern.test(part));
}

function normalizeAdguardVersion(value: string): string {
  const normalized = value.startsWith('v') ? value.slice(1) : value;
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(normalized)) {
    throw new CliUsageError('Invalid AdGuard version: ' + value);
  }
  return normalized;
}

function validateChromeVersion(value: string): string {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(value)) {
    throw new CliUsageError(
      'Invalid Chrome version: ' +
        value +
        '. Use a Chrome for Testing version such as 143.0.7499.40.',
    );
  }
  return value;
}

function validateAdguardSha256(value: string): string {
  if (!/^[0-9a-fA-F]{64}$/.test(value)) {
    throw new CliUsageError('Invalid AdGuard archive SHA-256: ' + value);
  }
  return value.toLowerCase();
}

function resolvePrepareConfig(parsed: Extract<ParsedCli, { kind: 'prepare' }>): {
  imageRef: string;
  adguardVersion?: string;
  adguardSha256?: string;
  chromeVersion?: string;
} {
  if (!isValidImageReference(parsed.imageRef)) {
    throw new CliUsageError('Invalid image reference: ' + parsed.imageRef);
  }
  if (parsed.adguardSha256 !== undefined && parsed.adguardVersion === undefined) {
    throw new CliUsageError('Option --adguard-sha256 requires --adguard-version.');
  }
  return {
    imageRef: parsed.imageRef,
    ...(parsed.adguardVersion !== undefined
      ? { adguardVersion: normalizeAdguardVersion(parsed.adguardVersion) }
      : {}),
    ...(parsed.adguardSha256 !== undefined
      ? { adguardSha256: validateAdguardSha256(parsed.adguardSha256) }
      : {}),
    ...(parsed.chromeVersion !== undefined
      ? { chromeVersion: validateChromeVersion(parsed.chromeVersion) }
      : {}),
  };
}

function isValidAddHost(entry: string): boolean {
  if (entry.length === 0 || /\s/.test(entry)) {
    return false;
  }
  const colonIndex = entry.indexOf(':');
  if (colonIndex <= 0 || colonIndex === entry.length - 1) {
    return false;
  }
  const host = entry.slice(0, colonIndex);
  const address = entry.slice(colonIndex + 1);
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)) {
    return false;
  }
  if (address === 'host-gateway') {
    return true;
  }
  return isIP(address) !== 0;
}

export function formatHelp(): string {
  return [
    'adguard-agent ' + PACKAGE_VERSION,
    '',
    'Usage:',
    '  adguard-agent [options]',
    '  adguard-agent prepare [--image <ref>] [--chrome-version <version>] [--adguard-version <version>]',
    '  adguard-agent list [--all] [--workspace <dir>]',
    '  adguard-agent close [-s <name>] [--workspace <dir>]',
    '  adguard-agent close-all [--workspace <dir>]',
    '  adguard-agent delete-data [-s <name>] [--workspace <dir>]',
    '',
    'Runs the stdio MCP server, prepares the worker image, or manages session containers.',
    '',
    'Options:',
    '  -s, --session <name>          Session name (env: ADGUARD_AGENT_SESSION, default: default)',
    '      --workspace <dir>         Workspace directory mounted at /work (env: ADGUARD_AGENT_WORKSPACE, default: current directory)',
    '      --persistent              Mount a persistent profile volume at /data (env: ADGUARD_AGENT_PERSISTENT=1 or true)',
    '      --image <ref>             Worker image reference (env: ADGUARD_AGENT_IMAGE, default: ' +
      DEFAULT_IMAGE +
      ')',
    '      --add-host <host:ip>      Add a Docker host entry; repeatable',
    '      --adguard-version <ver>   AdGuard Browser Extension version for prepare (default: latest release)',
    '      --adguard-sha256 <hash>   AdGuard extension archive SHA-256 for prepare',
    '      --chrome-version <ver>    Chrome for Testing version for prepare (default: latest stable)',
    '  -v, --version                 Print the version',
    '  -h, --help                    Show this help',
  ].join('\n');
}

function writeCliError(io: CliIo, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof ToolFailureError) {
    io.stderr.write(error.prefix + ' ' + message + '\n');
    return;
  }
  io.stderr.write(message + '\n');
}

interface SessionStopTarget {
  containerId: string;
  containerName: string;
  sessionName: string;
}

async function stopSessionContainer(
  docker: DockerAdapter,
  target: SessionStopTarget,
  io: CliIo,
): Promise<void> {
  const stop = await docker.stopContainer(target.containerId);
  const removed = await docker.waitForContainerRemoval(target.containerId);
  if (stop.forced || !removed) {
    await docker.forceRemoveContainer(target.containerId);
    io.stderr.write(
      'Warning: session "' +
        target.sessionName +
        '" (container ' +
        target.containerName +
        ') required forced termination; profile flush may be incomplete.\n',
    );
  }
}

async function runSessionCommand(
  parsed: Exclude<
    ParsedCli,
    { kind: 'help' } | { kind: 'version' } | { kind: 'serve' } | { kind: 'prepare' }
  >,
  workspace: string,
  identity: { uid: number; gid: number },
  docker: DockerAdapter,
  io: CliIo,
): Promise<number> {
  void identity;
  if (parsed.kind === 'list') {
    await docker.assertLocalEndpoint();
    const containers = await docker.listManagedContainers({
      workspace,
      all: parsed.all,
    });
    const rows = containers
      .map((container) => ({
        sessionName: container.labels['adguard-agent.session'] ?? '',
        imageRef: container.labels['adguard-agent.image'] ?? '',
        persistence:
          container.labels['adguard-agent.persistent'] === 'true' ? 'persistent' : 'temporary',
      }))
      .sort((left, right) => {
        if (left.sessionName < right.sessionName) {
          return -1;
        }
        if (left.sessionName > right.sessionName) {
          return 1;
        }
        return 0;
      });
    for (const row of rows) {
      io.stdout.write(
        row.sessionName + '\trunning\t' + row.imageRef + '\t' + row.persistence + '\n',
      );
    }
    return 0;
  }

  if (parsed.kind === 'close') {
    await docker.assertLocalEndpoint();
    const canonicalName = containerNameFor(workspace, parsed.sessionName);
    const container: ContainerInfo | null = await docker.inspectContainer(canonicalName);
    if (!container) {
      io.stderr.write(
        'Session "' + parsed.sessionName + '" is not running in workspace ' + workspace + '.\n',
      );
      return 1;
    }
    assertManagedSessionLabels(container, {
      workspace,
      sessionName: parsed.sessionName,
      containerName: canonicalName,
    });
    await stopSessionContainer(
      docker,
      { containerId: container.id, containerName: container.name, sessionName: parsed.sessionName },
      io,
    );
    return 0;
  }

  if (parsed.kind === 'close-all') {
    await docker.assertLocalEndpoint();
    const containers = await docker.listManagedContainers({ workspace, all: false });
    const targets: SessionStopTarget[] = [];
    for (const container of containers) {
      const sessionLabel = container.labels['adguard-agent.session'] ?? '';
      const canonicalName = containerNameFor(workspace, sessionLabel);
      assertManagedSessionLabels(container, {
        workspace,
        sessionName: sessionLabel,
        containerName: canonicalName,
      });
      targets.push({
        containerId: container.id,
        containerName: container.name,
        sessionName: sessionLabel,
      });
    }
    for (const target of targets) {
      await stopSessionContainer(docker, target, io);
    }
    return 0;
  }

  await docker.assertLocalEndpoint();
  const canonicalName = containerNameFor(workspace, parsed.sessionName);
  const container: ContainerInfo | null = await docker.inspectContainer(canonicalName);
  if (container) {
    assertManagedSessionLabels(container, {
      workspace,
      sessionName: parsed.sessionName,
      containerName: canonicalName,
    });
    if (container.running) {
      io.stderr.write(
        'Session "' +
          parsed.sessionName +
          '" is running. Close the session first with: adguard-agent close -s ' +
          parsed.sessionName +
          '\n',
      );
      return 1;
    }
  }
  const volumeName = volumeNameFor(workspace, parsed.sessionName);
  const removed = await docker.removeVolume(volumeName);
  if (!removed) {
    io.stdout.write(
      'No data volume exists for session "' + parsed.sessionName + '" (' + volumeName + ').\n',
    );
  } else {
    io.stdout.write('Removed data volume ' + volumeName + '.\n');
  }
  return 0;
}

export async function runCli(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
  io: CliIo = { stdout: process.stdout, stderr: process.stderr },
  deps: CliDeps = {},
): Promise<number> {
  try {
    const parsed = parseCliArgs(argv, env, cwd);
    if (parsed.kind === 'help') {
      io.stdout.write(formatHelp() + '\n');
      return 0;
    }
    if (parsed.kind === 'version') {
      io.stdout.write(PACKAGE_VERSION + '\n');
      return 0;
    }
    if (parsed.kind === 'prepare') {
      const config = resolvePrepareConfig(parsed);
      const docker = deps.docker ?? createDockerAdapter();
      await docker.assertLocalEndpoint();
      io.stdout.write('Building worker image ' + config.imageRef + '...\n');
      await prepareWorkerImage(docker, {
        ...config,
        packageRoot: deps.packageRoot,
        fetchImpl: deps.fetchImpl,
      });
      io.stdout.write('Worker image ' + config.imageRef + ' is ready.\n');
      return 0;
    }
    const hostIdentity = deps.hostIdentity ?? defaultHostIdentity;
    if (parsed.kind === 'serve') {
      const config = resolveServeConfig(argv, env, cwd, hostIdentity);
      try {
        const runServer = deps.runServer ?? runStdioServer;
        await runServer(config);
        return 0;
      } catch (error) {
        writeCliError(io, error);
        return 1;
      }
    }
    try {
      if (parsed.kind === 'close' || parsed.kind === 'delete-data') {
        validateSessionName(parsed.sessionName);
      }
      const workspace = resolveWorkspaceDir(parsed.workspace, cwd);
      const identity = resolveHostIdentity(hostIdentity);
      const docker = deps.docker ?? createDockerAdapter();
      return await runSessionCommand(parsed, workspace, identity, docker, io);
    } catch (error) {
      writeCliError(io, error);
      return 1;
    }
  } catch (error) {
    writeCliError(io, error);
    return 1;
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const code = await runCli(argv);
  if (code !== 0) {
    process.exitCode = code;
  }
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(modulePath);
  } catch {
    return path.resolve(entry) === modulePath;
  }
}

if (isDirectExecution()) {
  void main().catch((error: unknown) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  });
}
