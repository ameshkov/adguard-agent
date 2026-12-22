import { createHash } from 'node:crypto';
import { ToolFailureError, type ContainerInfo } from '../shared/types.js';

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function buildSessionKey(workspacePath: string, sessionName: string): string {
  return workspacePath + '\0' + sessionName;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function slugForSession(sessionName: string): string {
  return sessionName.toLowerCase().slice(0, 24);
}

export function containerNameFor(workspacePath: string, sessionName: string): string {
  const hash = createHash('sha256')
    .update(buildSessionKey(workspacePath, sessionName))
    .digest('hex')
    .slice(0, 12);
  return 'adguard-agent-' + slugForSession(sessionName) + '-' + hash;
}

export function volumeNameFor(workspacePath: string, sessionName: string): string {
  const hash = createHash('sha256')
    .update(buildSessionKey(workspacePath, sessionName))
    .digest('hex')
    .slice(0, 12);
  return 'adguard-agent-data-' + hash;
}

export function buildContainerLabels(input: {
  sessionName: string;
  workspace: string;
  imageRef: string;
  persistent?: boolean;
  uid: number;
  gid: number;
}): Record<string, string> {
  return {
    'adguard-agent.managed': 'true',
    'adguard-agent.session': input.sessionName,
    'adguard-agent.workspace': input.workspace,
    'adguard-agent.persistent': input.persistent === true ? 'true' : 'false',
    'adguard-agent.image': input.imageRef,
    'adguard-agent.uid': String(input.uid),
    'adguard-agent.gid': String(input.gid),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseContainerInspect(output: unknown): ContainerInfo {
  const entry = Array.isArray(output) ? output[0] : output;
  if (!isRecord(entry)) {
    throw new Error('Docker inspect output does not contain a container object');
  }
  if (typeof entry.Id !== 'string' || entry.Id.length === 0) {
    throw new Error('Docker inspect output is missing the container Id');
  }
  if (typeof entry.Image !== 'string' || entry.Image.length === 0) {
    throw new Error('Docker inspect output is missing the image id');
  }
  if (typeof entry.Name !== 'string' || entry.Name.length === 0) {
    throw new Error('Docker inspect output is missing the container name');
  }
  const name = entry.Name.startsWith('/') ? entry.Name.slice(1) : entry.Name;
  if (name.length === 0) {
    throw new Error('Docker inspect output contains an empty container name');
  }
  const state = isRecord(entry.State) ? entry.State : {};
  const config = isRecord(entry.Config) ? entry.Config : {};
  const labels: Record<string, string> = {};
  if (isRecord(config.Labels)) {
    for (const [key, value] of Object.entries(config.Labels)) {
      if (typeof value === 'string') {
        labels[key] = value;
      }
    }
  }
  const envEntries = Array.isArray(config.Env) ? config.Env : [];
  let token: string | undefined;
  for (const entryValue of envEntries) {
    if (typeof entryValue === 'string' && entryValue.startsWith('ADGUARD_WORKER_TOKEN=')) {
      const value = entryValue.slice('ADGUARD_WORKER_TOKEN='.length);
      if (value.length > 0) {
        token = value;
      }
    }
  }
  const network = isRecord(entry.NetworkSettings) ? entry.NetworkSettings : {};
  const ports = isRecord(network.Ports) ? network.Ports : {};
  const bindings = ports['8765/tcp'];
  let hostPort: number | undefined;
  if (Array.isArray(bindings) && bindings.length > 0 && isRecord(bindings[0])) {
    const rawPort = bindings[0].HostPort;
    if (typeof rawPort === 'string' && rawPort.length > 0) {
      hostPort = Number(rawPort);
    } else if (typeof rawPort === 'number') {
      hostPort = rawPort;
    }
  }
  if (hostPort === undefined || !Number.isInteger(hostPort) || hostPort <= 0 || hostPort > 65535) {
    hostPort = undefined;
  }
  return {
    id: entry.Id,
    name,
    imageId: entry.Image,
    running: state.Running === true,
    labels,
    ...(hostPort === undefined ? {} : { hostPort }),
    ...(token === undefined ? {} : { token }),
  };
}

export function assertManagedSessionLabels(
  container: ContainerInfo,
  expected: { workspace: string; sessionName: string; containerName: string },
): void {
  const label = (key: string): string | undefined => container.labels[key];
  if (
    container.name !== expected.containerName ||
    label('adguard-agent.managed') !== 'true' ||
    label('adguard-agent.session') !== expected.sessionName ||
    label('adguard-agent.workspace') !== expected.workspace
  ) {
    throw new ToolFailureError(
      '[conflict]',
      'Container ' +
        (container.name || expected.containerName) +
        ' is not a matching managed session container; refusing to attach to or remove it.',
    );
  }
}

export function parseImageId(stdout: string): string {
  const imageId = stdout.trim();
  if (imageId.length === 0) {
    throw new Error('docker image inspect returned an empty image id');
  }
  return imageId;
}
