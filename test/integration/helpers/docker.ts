import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import type { ContainerInfo } from '../../../src/shared/types.js';
import { parseContainerInspect } from '../../../src/host/session.js';

const execFileAsync = promisify(execFile);

export interface ManagedContainerSummary {
  id: string;
  running: boolean;
}

async function runDocker(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('docker', args, { env: process.env });
  return stdout;
}

export async function listManagedContainers(
  sessionName: string,
): Promise<ManagedContainerSummary[]> {
  const stdout = await runDocker([
    'ps',
    '-a',
    '--filter',
    'label=adguard-agent.managed=true',
    '--filter',
    'label=adguard-agent.session=' + sessionName,
    '--format',
    '{{json .}}',
  ]);
  const containers: ManagedContainerSummary[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    const parsed = JSON.parse(line) as {
      ID?: string;
      Id?: string;
      State?: string;
      Status?: string;
    };
    const id = parsed.ID ?? parsed.Id ?? '';
    if (id.length === 0) {
      continue;
    }
    const running = parsed.State === 'running' || /^Up\b/.test(parsed.Status ?? '');
    containers.push({ id, running });
  }
  return containers;
}

export async function inspectContainerByNameOrId(nameOrId: string): Promise<ContainerInfo | null> {
  let stdout: string;
  try {
    stdout = await runDocker(['inspect', nameOrId]);
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(stdout) as unknown;
    return parseContainerInspect(parsed);
  } catch {
    return null;
  }
}

export async function removeContainer(id: string): Promise<void> {
  try {
    await runDocker(['rm', '-f', id]);
  } catch {
    // Container may already be removed.
  }
}

export async function killContainer(id: string): Promise<void> {
  try {
    await runDocker(['kill', id]);
  } catch {
    // Container may already be stopped or removed.
  }
}

export async function readContainerHostPort(id: string): Promise<number> {
  const info = await inspectContainerByNameOrId(id);
  if (!info || info.hostPort === undefined) {
    throw new Error('Container ' + id + ' does not expose a published host port');
  }
  return info.hostPort;
}

export async function readContainerToken(id: string): Promise<string> {
  const info = await inspectContainerByNameOrId(id);
  if (!info || info.token === undefined) {
    throw new Error('Container ' + id + ' does not expose a worker bearer token');
  }
  return info.token;
}

export async function volumeExists(name: string): Promise<boolean> {
  try {
    await runDocker(['volume', 'inspect', name]);
    return true;
  } catch {
    return false;
  }
}

export async function removeVolume(name: string): Promise<void> {
  try {
    await runDocker(['volume', 'rm', name]);
  } catch {
    // Volume may already be removed.
  }
}

export async function runVolumeNode(
  volumeName: string,
  script: string,
  options: { uid: number; gid: number },
): Promise<string> {
  const { stdout } = await execFileAsync(
    'docker',
    [
      'run',
      '--rm',
      '--user',
      String(options.uid) + ':' + String(options.gid),
      '-v',
      volumeName + ':/data',
      'adguard-agent-browser:latest',
      'node',
      '-e',
      script,
    ],
    { env: process.env },
  );
  return stdout;
}

export async function signalContainer(id: string, signal: 'SIGTERM' | 'SIGINT'): Promise<void> {
  await runDocker(['kill', '--signal', signal, id]);
}

async function runDockerProcess(args: string[]): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return await new Promise((resolve, reject) => {
    const child = spawn('docker', args, {
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

export async function execContainer(
  containerId: string,
  args: string[],
  options: { user?: string } = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const dockerArgs = ['exec'];
  if (options.user !== undefined) {
    dockerArgs.push('--user', options.user);
  }
  dockerArgs.push(containerId, ...args);
  return await runDockerProcess(dockerArgs);
}

export async function readContainerLogs(containerId: string, tailLines = 100): Promise<string> {
  const result = await runDockerProcess(['logs', '--tail', String(tailLines), containerId]);
  return [result.stdout, result.stderr].filter((part) => part.length > 0).join('\n');
}

export async function containerAutoRemove(containerId: string): Promise<boolean> {
  const stdout = await runDocker([
    'inspect',
    '--format',
    '{{.HostConfig.AutoRemove}}',
    containerId,
  ]);
  return stdout.trim() === 'true';
}

export async function createImageVariant(sourceImage: string, tag: string): Promise<string> {
  const created = (await runDocker(['create', sourceImage])).trim();
  if (created.length === 0) {
    throw new Error('docker create returned an empty container id');
  }
  try {
    await runDocker(['commit', '--change', 'ENV ADGUARD_AGENT_TEST_VARIANT=1', created, tag]);
    const imageId = (await runDocker(['image', 'inspect', '--format', '{{.Id}}', tag])).trim();
    if (imageId.length === 0) {
      throw new Error('docker image inspect returned an empty image id');
    }
    return imageId;
  } finally {
    try {
      await runDocker(['rm', '-f', created]);
    } catch {
      // Temporary container may already be removed.
    }
  }
}

export async function removeImage(ref: string): Promise<void> {
  try {
    await runDocker(['image', 'rm', '-f', ref]);
  } catch {
    // Image may already be removed.
  }
}

export async function createStoppedContainer(options: {
  name: string;
  image: string;
  labels?: Record<string, string>;
  command?: string[];
}): Promise<string> {
  const args = ['create', '--name', options.name];
  for (const [key, value] of Object.entries(options.labels ?? {})) {
    args.push('--label', key + '=' + value);
  }
  args.push(options.image);
  if (options.command !== undefined) {
    args.push(...options.command);
  }
  const containerId = (await runDocker(args)).trim();
  if (containerId.length === 0) {
    throw new Error('docker create returned an empty container id');
  }
  return containerId;
}

export async function startUnrelatedContainer(
  name: string,
  image: string = 'adguard-agent-browser:latest',
): Promise<string> {
  const { stdout } = await execFileAsync(
    'docker',
    ['run', '--rm', '-d', '--name', name, image, 'node', '-e', 'setInterval(() => {}, 1000)'],
    { env: process.env },
  );
  const containerId = stdout.trim();
  if (containerId.length === 0) {
    throw new Error('docker run returned an empty unrelated container id');
  }
  return containerId;
}

export async function readImageFile(image: string, filePath: string): Promise<string> {
  const script =
    "const fs = require('node:fs'); process.stdout.write(fs.readFileSync(" +
    JSON.stringify(filePath) +
    ", 'utf8'));";
  const result = await runDockerProcess([
    'run',
    '--rm',
    '--entrypoint',
    'node',
    image,
    '-e',
    script,
  ]);
  if (result.code !== 0) {
    throw new Error('docker run failed to read image file: ' + result.stderr.trim());
  }
  return result.stdout;
}

export async function runImageNode(image: string, script: string): Promise<string> {
  const result = await runDockerProcess(['run', '--rm', image, 'node', '-e', script]);
  if (result.code !== 0) {
    throw new Error('docker run failed to run image node: ' + result.stderr.trim());
  }
  return result.stdout;
}

export async function imageDefaultUser(image: string): Promise<string> {
  return (await runDocker(['image', 'inspect', '--format', '{{.Config.User}}', image])).trim();
}

export async function waitForContainerRemoved(
  nameOrId: string,
  timeoutMs = 30_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const info = await inspectContainerByNameOrId(nameOrId);
    if (!info) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
