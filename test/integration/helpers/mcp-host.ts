import {
  execFile,
  spawn,
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import {
  API_PROTOCOL,
  PACKAGE_VERSION,
  WORKER_REQUEST_TIMEOUT_MS,
  type ToolDefinition,
  type ToolResult,
} from '../../../src/shared/types.js';
import { containerNameFor } from '../../../src/host/session.js';
import { inspectContainerByNameOrId } from './docker.js';

const GUEST_ROOT = '/Volumes/My Shared Files/dev';
const HOST_ROOT = '/Volumes/dev';
const repoRoot = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));
const hasHostPathMapping = repoRoot === GUEST_ROOT || repoRoot.startsWith(GUEST_ROOT + '/');
const execFileAsync = promisify(execFile);

const PROXY_SCRIPT = [
  "const http = require('http');",
  'const targetHost = process.env.TARGET_HOST;',
  'const targetPort = Number(process.env.TARGET_PORT);',
  'const server = http.createServer((req, res) => {',
  '  const upstream = http.request(',
  '    {',
  '      host: targetHost,',
  '      port: targetPort,',
  '      path: req.url,',
  '      method: req.method,',
  '      headers: req.headers,',
  '    },',
  '    (upstreamRes) => {',
  '      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);',
  '      upstreamRes.pipe(res);',
  '    },',
  '  );',
  "  upstream.on('error', (error) => {",
  '    if (!res.headersSent) {',
  '      res.writeHead(502);',
  '    }',
  '    res.end(String(error));',
  '  });',
  '  req.pipe(upstream);',
  '});',
  "server.listen(8765, '0.0.0.0');",
].join('\n');

let dockerShimDir: string | undefined;

function getDockerShimDir(): string | undefined {
  if (!hasHostPathMapping) {
    return undefined;
  }
  if (dockerShimDir) {
    return dockerShimDir;
  }
  const whichResult = spawnSync('/bin/sh', ['-c', 'command -v docker'], { encoding: 'utf8' });
  const realDocker = whichResult.stdout.trim();
  if (realDocker.length === 0) {
    return undefined;
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'adguard-agent-docker-shim-'));
  const scriptPath = path.join(dir, 'docker');
  const script = [
    '#!/usr/bin/env node',
    "const { spawnSync } = require('node:child_process');",
    'const args = process.argv.slice(2);',
    'const guestRoot = ' + JSON.stringify(GUEST_ROOT) + ';',
    'const hostRoot = ' + JSON.stringify(HOST_ROOT) + ';',
    'const realDocker = ' + JSON.stringify(realDocker) + ';',
    'function rewrite(value) {',
    '  if (value === guestRoot) {',
    '    return hostRoot;',
    '  }',
    "  if (value.startsWith(guestRoot + '/')) {",
    '    return hostRoot + value.slice(guestRoot.length);',
    '  }',
    '  return value;',
    '}',
    'const rewritten = [];',
    'for (let i = 0; i < args.length; i += 1) {',
    '  const arg = args[i];',
    "  if ((arg === '-v' || arg === '--volume') && i + 1 < args.length) {",
    '    const value = args[i + 1];',
    "    const colon = value.indexOf(':');",
    '    if (colon === -1) {',
    '      rewritten.push(arg, rewrite(value));',
    '    } else {',
    '      rewritten.push(arg, rewrite(value.slice(0, colon)) + value.slice(colon));',
    '    }',
    '    i += 1;',
    '    continue;',
    '  }',
    "  if (arg.startsWith('--volume=')) {",
    "    const value = arg.slice('--volume='.length);",
    "    const colon = value.indexOf(':');",
    '    if (colon === -1) {',
    "      rewritten.push('--volume=' + rewrite(value));",
    '    } else {',
    "      rewritten.push('--volume=' + rewrite(value.slice(0, colon)) + value.slice(colon));",
    '    }',
    '    continue;',
    '  }',
    '  rewritten.push(arg);',
    '}',
    "const result = spawnSync(realDocker, rewritten, { stdio: 'inherit' });",
    'if (result.error) {',
    "  process.stderr.write(result.error.message + '\\n');",
    '  process.exit(127);',
    '}',
    'if (result.signal) {',
    '  process.kill(process.pid, result.signal);',
    '}',
    'process.exit(result.status === null ? 1 : result.status);',
  ].join('\n');
  writeFileSync(scriptPath, script);
  chmodSync(scriptPath, 0o755);
  dockerShimDir = dir;
  return dir;
}

function detectVmHostGateway(): string | undefined {
  if (!hasHostPathMapping) {
    return undefined;
  }
  const route = spawnSync('route', ['-n', 'get', 'default'], { encoding: 'utf8' });
  const match = /gateway:\s*([0-9.]+)/.exec(route.stdout);
  return match?.[1];
}

const vmHostGateway = detectVmHostGateway();
const portForwarders = new Map<number, { targetPort: number; promise: Promise<net.Server> }>();
const hostProxies = new Map<number, Promise<{ containerId: string; proxyPort: number }>>();
const proxyContainerIds = new Set<string>();

async function ensureHostProxy(workerHostPort: number): Promise<number> {
  if (!vmHostGateway) {
    return workerHostPort;
  }
  let existing = hostProxies.get(workerHostPort);
  if (!existing) {
    existing = (async () => {
      const name = 'adguard-agent-test-worker-proxy-' + randomUUID().slice(0, 8);
      const { stdout } = await execFileAsync(
        'docker',
        [
          'run',
          '--rm',
          '-d',
          '--name',
          name,
          '-p',
          '0.0.0.0::8765',
          '-e',
          'TARGET_HOST=host.docker.internal',
          '-e',
          'TARGET_PORT=' + String(workerHostPort),
          '--label',
          'adguard-agent.test-proxy=true',
          'adguard-agent-browser:latest',
          'node',
          '-e',
          PROXY_SCRIPT,
        ],
        { env: process.env },
      );
      const containerId = stdout.trim();
      proxyContainerIds.add(containerId);
      const inspect = await execFileAsync(
        'docker',
        [
          'inspect',
          '--format',
          '{{(index (index .NetworkSettings.Ports "8765/tcp") 0).HostPort}}',
          containerId,
        ],
        { env: process.env },
      );
      const proxyPort = Number(inspect.stdout.trim());
      if (!Number.isInteger(proxyPort) || proxyPort <= 0) {
        throw new Error('Worker proxy container did not publish a port');
      }
      return { containerId, proxyPort };
    })();
    hostProxies.set(workerHostPort, existing);
  }
  try {
    const proxy = await existing;
    return proxy.proxyPort;
  } catch (error) {
    hostProxies.delete(workerHostPort);
    throw error;
  }
}

async function ensurePortForward(localPort: number, targetPort: number): Promise<void> {
  if (!vmHostGateway) {
    return;
  }
  let existing = portForwarders.get(localPort);
  if (!existing || existing.targetPort !== targetPort) {
    const gateway = vmHostGateway;
    const promise = new Promise<net.Server>((resolve, reject) => {
      const server = net.createServer({ allowHalfOpen: true }, (client) => {
        const upstream = net.connect({ host: gateway, port: targetPort });
        client.pipe(upstream);
        upstream.pipe(client);
        const destroyBoth = () => {
          client.destroy();
          upstream.destroy();
        };
        client.on('error', destroyBoth);
        upstream.on('error', destroyBoth);
        client.on('close', () => upstream.destroy());
        upstream.on('close', () => client.destroy());
      });
      server.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code === 'EADDRINUSE') {
          resolve(server);
        } else {
          reject(error);
        }
      });
      server.listen(localPort, '127.0.0.1', () => resolve(server));
    });
    existing = { targetPort, promise };
    portForwarders.set(localPort, existing);
  }
  try {
    await existing.promise;
  } catch (error) {
    portForwarders.delete(localPort);
    throw error;
  }
}

export function createDockerBridgeEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const shimDir = getDockerShimDir();
  if (!shimDir) {
    return { ...baseEnv };
  }
  return {
    ...baseEnv,
    PATH: shimDir + path.delimiter + (baseEnv.PATH ?? ''),
  };
}

export async function bridgePublishedPort(workerHostPort: number): Promise<void> {
  if (!vmHostGateway) {
    return;
  }
  const proxyPort = await ensureHostProxy(workerHostPort);
  await ensurePortForward(workerHostPort, proxyPort);
}

export async function closePortForwarders(): Promise<void> {
  const entries = Array.from(portForwarders.entries());
  portForwarders.clear();
  for (const [, entry] of entries) {
    try {
      const server = await entry.promise;
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } catch {
      // Ignore forwarder cleanup failures.
    }
  }
  hostProxies.clear();
  const ids = new Set(proxyContainerIds);
  proxyContainerIds.clear();
  for (const id of ids) {
    try {
      await execFileAsync('docker', ['rm', '-f', id], { env: process.env });
    } catch {
      // Proxy container may already be removed.
    }
  }
}

class ChildProcessTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  readonly child: ChildProcessWithoutNullStreams;
  readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private resolveExit!: (value: { code: number | null; signal: NodeJS.Signals | null }) => void;
  private stdoutBuffer = '';
  private readonly onStdoutLine: (line: string) => void;
  private readonly onStderrChunk: (chunk: string) => void;

  constructor(
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
    callbacks: { onStdoutLine: (line: string) => void; onStderrChunk: (chunk: string) => void },
  ) {
    this.onStdoutLine = callbacks.onStdoutLine;
    this.onStderrChunk = callbacks.onStderrChunk;
    this.child = spawn(command, args, {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
    this.child.once('close', (code, signal) => {
      if (this.stdoutBuffer.length > 0) {
        const leftover = this.stdoutBuffer;
        this.stdoutBuffer = '';
        this.onStdoutLine(leftover);
      }
      this.resolveExit({ code, signal });
      this.onclose?.();
    });
    this.child.once('error', (error) => {
      this.onerror?.(error);
    });
  }

  async start(): Promise<void> {
    this.child.stdin.on('error', () => undefined);
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => {
      this.stdoutBuffer += chunk;
      for (;;) {
        const newline = this.stdoutBuffer.indexOf('\n');
        if (newline === -1) {
          break;
        }
        const line = this.stdoutBuffer.slice(0, newline).replace(/\r$/, '');
        this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
        this.onStdoutLine(line);
        if (line.trim().length === 0) {
          continue;
        }
        try {
          this.onmessage?.(JSON.parse(line) as JSONRPCMessage);
        } catch (error) {
          this.onerror?.(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => {
      this.onStderrChunk(chunk);
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw new Error('Host stdin is closed');
    }
    this.child.stdin.write(JSON.stringify(message) + '\n');
  }

  async close(): Promise<void> {
    if (!this.child.stdin.writableEnded) {
      this.child.stdin.end();
    }
  }

  get pid(): number | null {
    return this.child.pid ?? null;
  }
}

export interface HostHandle {
  pid: number | null;
  args: string[];
  spawnedArgs: string[];
  stdoutLines: string[];
  readonly stderr: string;
  listTools(): Promise<ToolDefinition[]>;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<ToolResult>;
  closeInput(): Promise<void>;
  waitForExit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  close(): Promise<void>;
}

export interface StartMcpHostOptions {
  workspace: string;
  sessionName: string;
  imageRef?: string;
  addHosts?: string[];
  persistent?: boolean;
  env?: NodeJS.ProcessEnv;
  entrypoint?: 'node' | 'bin';
  useDockerBridge?: boolean;
}

export async function startMcpHost(options: StartMcpHostOptions): Promise<HostHandle> {
  const scriptPath = path.join(repoRoot, 'dist', 'cli.js');
  if (!existsSync(scriptPath)) {
    throw new Error('Built CLI is missing at ' + scriptPath);
  }
  const cliArgs = ['--session', options.sessionName, '--workspace', options.workspace];
  if (options.imageRef) {
    cliArgs.push('--image', options.imageRef);
  }
  if (options.persistent === true) {
    cliArgs.push('--persistent');
  }
  for (const addHost of options.addHosts ?? []) {
    cliArgs.push('--add-host', addHost);
  }
  const entrypoint = options.entrypoint ?? 'node';
  const command = entrypoint === 'bin' ? scriptPath : process.execPath;
  const spawnArgs = entrypoint === 'bin' ? cliArgs : [scriptPath, ...cliArgs];
  const useDockerBridge = options.useDockerBridge !== false;
  const mergedEnv = { ...process.env, ...(options.env ?? {}) };
  const env = useDockerBridge ? createDockerBridgeEnv(mergedEnv) : mergedEnv;

  const stdoutLines: string[] = [];
  let stderrText = '';
  const transport = new ChildProcessTransport(command, spawnArgs, env, {
    onStdoutLine: (line) => stdoutLines.push(line),
    onStderrChunk: (chunk) => {
      stderrText += chunk;
    },
  });
  const client = new Client({ name: 'adguard-agent-integration-client', version: PACKAGE_VERSION });

  const containerName = containerNameFor(realpathSync(options.workspace), options.sessionName);
  let watcherStopped = false;
  let watcherTimer: NodeJS.Timeout | undefined;
  let watcherBusy = false;
  const stopWatcher = (): void => {
    watcherStopped = true;
    if (watcherTimer) {
      clearInterval(watcherTimer);
      watcherTimer = undefined;
    }
  };
  if (useDockerBridge && vmHostGateway) {
    watcherTimer = setInterval(() => {
      if (watcherStopped || watcherBusy) {
        return;
      }
      watcherBusy = true;
      void (async () => {
        try {
          const info = await inspectContainerByNameOrId(containerName);
          if (info && info.running && info.hostPort !== undefined) {
            await bridgePublishedPort(info.hostPort);
            stopWatcher();
          }
        } catch {
          // Retry on the next interval.
        } finally {
          watcherBusy = false;
        }
      })();
    }, 25);
    watcherTimer.unref();
  }
  transport.child.once('close', stopWatcher);

  await client.connect(transport);

  return {
    get pid() {
      return transport.pid;
    },
    args: spawnArgs,
    spawnedArgs: spawnArgs,
    stdoutLines,
    get stderr() {
      return stderrText;
    },
    async listTools(): Promise<ToolDefinition[]> {
      const result = await client.listTools();
      return result.tools;
    },
    async callTool(
      name: string,
      args?: Record<string, unknown>,
      toolOptions?: { signal?: AbortSignal },
    ): Promise<ToolResult> {
      return (await client.callTool(
        {
          name,
          arguments: args ?? {},
        },
        undefined,
        {
          timeout: WORKER_REQUEST_TIMEOUT_MS,
          ...(toolOptions?.signal ? { signal: toolOptions.signal } : {}),
        },
      )) as ToolResult;
    },
    async closeInput(): Promise<void> {
      stopWatcher();
      await transport.close();
    },
    async waitForExit(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
      const timeout = new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Timed out waiting for host process to exit'));
        }, 15_000);
        timer.unref();
      });
      const result = await Promise.race([transport.exitPromise, timeout]);
      stopWatcher();
      return result;
    },
    async close(): Promise<void> {
      stopWatcher();
      try {
        await transport.close();
      } catch {
        // Ignore stdin close failures.
      }
      let exited = false;
      try {
        await Promise.race([
          transport.exitPromise.then(() => {
            exited = true;
          }),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 5_000);
            timer.unref();
          }),
        ]);
      } catch {
        // Ignore exit wait failures.
      }
      if (!exited) {
        transport.child.kill('SIGKILL');
      }
      await client.close().catch(() => undefined);
    },
  };
}
export async function waitForWorkerClosing(
  containerName: string,
  timeoutMs = 30_000,
): Promise<void> {
  const started = Date.now();
  for (;;) {
    const info = await inspectContainerByNameOrId(containerName);
    if (info && info.hostPort !== undefined && info.token !== undefined) {
      try {
        await bridgePublishedPort(info.hostPort);
      } catch {
        // Retry bridging and health polling on the next attempt.
      }
      try {
        const response = await fetch('http://127.0.0.1:' + String(info.hostPort) + '/health', {
          headers: { Authorization: 'Bearer ' + info.token },
        });
        if (response.status === 503) {
          const body = (await response.json().catch(() => undefined)) as
            | { ok?: unknown; state?: unknown; protocol?: unknown; workerVersion?: unknown }
            | undefined;
          if (
            body?.ok === false &&
            body.state === 'closing' &&
            body.protocol === API_PROTOCOL &&
            body.workerVersion === PACKAGE_VERSION
          ) {
            return;
          }
        } else {
          try {
            await response.body?.cancel();
          } catch {
            // Ignore body cancel failures.
          }
        }
      } catch {
        // Retry on the next attempt.
      }
    }
    if (Date.now() - started >= timeoutMs) {
      throw new Error('Timed out waiting for worker closing health');
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

export async function runCliCommand(options: {
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  useDockerBridge?: boolean;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const scriptPath = path.join(repoRoot, 'dist', 'cli.js');
  if (!existsSync(scriptPath)) {
    throw new Error('Built CLI is missing at ' + scriptPath);
  }
  const mergedEnv = { ...process.env, ...(options.env ?? {}) };
  const child = spawn(process.execPath, [scriptPath, ...options.args], {
    cwd: options.cwd,
    env: options.useDockerBridge === false ? mergedEnv : createDockerBridgeEnv(mergedEnv),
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
  return await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

export async function runCliWithDeps(options: {
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  hostIdentity?: () => { uid: number; gid: number };
  useDockerBridge?: boolean;
}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const scriptPath = path.join(repoRoot, 'dist', 'cli.js');
  if (!existsSync(scriptPath)) {
    throw new Error('Built CLI is missing at ' + scriptPath);
  }
  const identity = options.hostIdentity
    ? options.hostIdentity()
    : {
        uid: typeof process.getuid === 'function' ? process.getuid() : -1,
        gid: typeof process.getgid === 'function' ? process.getgid() : -1,
      };
  const cliUrl = pathToFileURL(scriptPath).href;
  const script = [
    'const cli = await import(' + JSON.stringify(cliUrl) + ');',
    'const identity = ' + JSON.stringify(identity) + ';',
    'const code = await cli.runCli(',
    '  ' + JSON.stringify(options.args) + ',',
    '  process.env,',
    '  ' + JSON.stringify(options.cwd) + ',',
    '  { stdout: process.stdout, stderr: process.stderr },',
    '  { hostIdentity: () => ({ uid: identity.uid, gid: identity.gid }) },',
    ');',
    'process.exitCode = code;',
  ].join('\n');
  const mergedEnv = { ...process.env, ...(options.env ?? {}) };
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: options.cwd,
    env: options.useDockerBridge === false ? mergedEnv : createDockerBridgeEnv(mergedEnv),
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
  return await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}
