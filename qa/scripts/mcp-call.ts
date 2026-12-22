/**
 * Small manual QA helper for the AdGuard Agent stdio server.
 *
 * Usage:
 *   node qa/scripts/mcp-call.ts [options] tools
 *   node qa/scripts/mcp-call.ts [options] call <tool-name> [json-args]
 *
 * Each invocation starts a fresh host process. The named session container
 * persists after the helper exits, so later invocations attach to the same
 * browser and AdGuard state until browser_close or CLI close removes it.
 *
 * Inside the macOS sandbox VM the helper also bridges the host Docker engine:
 * it translates guest workspace bind-mount paths to host paths and forwards
 * published worker ports back to 127.0.0.1 so the host CLI can attach.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const GUEST_ROOT = '/Volumes/My Shared Files/dev';
const HOST_ROOT = '/Volumes/dev';
const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const hasHostPathMapping = repoRoot === GUEST_ROOT || repoRoot.startsWith(GUEST_ROOT + '/');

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

function createDockerShim(): string | undefined {
  if (!hasHostPathMapping) {
    return undefined;
  }
  const whichResult = spawnSync('/bin/sh', ['-c', 'command -v docker'], { encoding: 'utf8' });
  const realDocker = whichResult.stdout.trim();
  if (realDocker.length === 0) {
    return undefined;
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'adguard-agent-qa-shim-'));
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
    'process.exit(result.status === null ? 1 : result.status);',
  ].join('\n');
  writeFileSync(scriptPath, script);
  chmodSync(scriptPath, 0o755);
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

interface ContainerInspect {
  State?: { Running?: boolean };
  NetworkSettings?: {
    Ports?: Record<string, Array<{ HostPort?: string }> | null>;
  };
}

function inspectContainer(name: string): ContainerInspect | undefined {
  try {
    const output = execFileSync('docker', ['inspect', name], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed: unknown = JSON.parse(output);
    if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'object') {
      return parsed[0] as ContainerInspect;
    }
  } catch {
    // Container does not exist yet.
  }
  return undefined;
}

function publishedPort(info: ContainerInspect | undefined): number | undefined {
  const binding = info?.NetworkSettings?.Ports?.['8765/tcp']?.[0];
  if (!binding || typeof binding.HostPort !== 'string') {
    return undefined;
  }
  const port = Number(binding.HostPort);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function containerNameFor(workspacePath: string, sessionName: string): string {
  const key = workspacePath + '\0' + sessionName;
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 12);
  return 'adguard-agent-' + sessionName.toLowerCase().slice(0, 24) + '-' + hash;
}

function removeContainer(nameOrId: string): void {
  try {
    execFileSync('docker', ['rm', '-f', nameOrId], { stdio: 'ignore' });
  } catch {
    // Container may already be gone.
  }
}

interface SandboxBridge {
  watch(): Promise<void>;
  dispose(): Promise<void>;
}

function createSandboxBridge(options: {
  containerName: string;
  workerImage: string;
}): SandboxBridge {
  let stopped = false;
  let proxyContainerId: string | undefined;
  let forwarder: net.Server | undefined;
  const vmGateway = detectVmHostGateway();

  async function ensureBridge(workerHostPort: number): Promise<void> {
    if (!vmGateway) {
      return;
    }
    const name = 'adguard-agent-qa-worker-proxy-' + randomUUID().slice(0, 8);
    proxyContainerId = execFileSync(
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
        'adguard-agent.qa-worker-proxy=true',
        options.workerImage,
        'node',
        '-e',
        PROXY_SCRIPT,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim();
    let proxyPort: number | undefined;
    for (let attempt = 0; attempt < 400 && !stopped; attempt += 1) {
      proxyPort = publishedPort(inspectContainer(proxyContainerId));
      if (proxyPort !== undefined) {
        break;
      }
      await sleep(25);
    }
    if (proxyPort === undefined) {
      throw new Error('QA worker proxy did not publish a port');
    }
    await new Promise<void>((resolve, reject) => {
      const gateway = vmGateway;
      const server = net.createServer({ allowHalfOpen: true }, (client) => {
        const upstream = net.connect({ host: gateway, port: proxyPort });
        client.pipe(upstream);
        upstream.pipe(client);
        const destroyBoth = (): void => {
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
          resolve();
        } else {
          reject(error);
        }
      });
      server.listen(workerHostPort, '127.0.0.1', () => {
        forwarder = server;
        resolve();
      });
    });
  }

  return {
    async watch(): Promise<void> {
      if (!vmGateway) {
        return;
      }
      for (;;) {
        if (stopped) {
          return;
        }
        const info = inspectContainer(options.containerName);
        const workerHostPort = publishedPort(info);
        if (info?.State?.Running === true && workerHostPort !== undefined) {
          try {
            await ensureBridge(workerHostPort);
            if (!stopped) {
              return;
            }
          } catch (error) {
            if (!stopped) {
              process.stderr.write(
                'qa: worker port bridge failed: ' +
                  (error instanceof Error ? error.message : String(error)) +
                  '\n',
              );
            }
          }
        }
        await sleep(25);
      }
    },
    async dispose(): Promise<void> {
      stopped = true;
      if (forwarder) {
        const server = forwarder;
        forwarder = undefined;
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      if (proxyContainerId) {
        removeContainer(proxyContainerId);
        proxyContainerId = undefined;
      }
    },
  };
}

const defaultWorkspace = fileURLToPath(new URL('../output/workspace', import.meta.url));

const argv = process.argv.slice(2);
const cliArgs = argv[0] === '--' ? argv.slice(1) : argv;
const { values, positionals } = parseArgs({
  args: cliArgs,
  allowPositionals: true,
  options: {
    workspace: { type: 'string', default: defaultWorkspace },
    session: { type: 'string', default: 'qa' },
    persistent: { type: 'boolean', default: false },
    image: { type: 'string' },
    'add-host': { type: 'string', multiple: true },
  },
});

const workspace = path.resolve(values.workspace);
mkdirSync(workspace, { recursive: true });
const canonicalWorkspace = realpathSync(workspace);

const [command, toolName, rawArgs] = positionals;
if (command !== 'tools' && command !== 'call') {
  console.error('Usage: mcp-call.ts [options] tools | call <tool-name> [json-args]');
  process.exit(2);
}
if (command === 'call' && !toolName) {
  console.error('Missing tool name for call.');
  process.exit(2);
}

let args: Record<string, unknown> = {};
if (rawArgs !== undefined) {
  try {
    const parsed: unknown = JSON.parse(rawArgs);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('arguments must be a JSON object');
    }
    args = parsed as Record<string, unknown>;
  } catch (error) {
    console.error(
      'Invalid JSON arguments: ' + (error instanceof Error ? error.message : String(error)),
    );
    process.exit(2);
  }
}

const cliPath = fileURLToPath(new URL('../../dist/cli.js', import.meta.url));
const hostArgs = [cliPath, '--workspace', workspace, '--session', values.session];
if (values.persistent) hostArgs.push('--persistent');
if (values.image) hostArgs.push('--image', values.image);
for (const addHost of values['add-host'] ?? []) {
  hostArgs.push('--add-host', addHost);
}

const shimDir = createDockerShim();
const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (typeof value === 'string') env[key] = value;
}
if (shimDir) {
  env.PATH = shimDir + path.delimiter + (env.PATH ?? '');
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: hostArgs,
  cwd: workspace,
  env,
});
const client = new Client({ name: 'adguard-agent-manual-qa', version: '1.0.0' });
const bridge = createSandboxBridge({
  containerName: containerNameFor(canonicalWorkspace, values.session),
  workerImage: values.image ?? 'adguard-agent-browser:latest',
});
let watchTask: Promise<void> | undefined;
try {
  watchTask = bridge.watch();
  await client.connect(transport);
  if (command === 'tools') {
    const result = await client.listTools();
    for (const tool of result.tools) {
      console.log(tool.name);
    }
  } else {
    const result = await client.callTool({ name: toolName!, arguments: args });
    console.log(JSON.stringify(result, null, 2));
  }
} finally {
  await client.close().catch(() => undefined);
  await bridge.dispose();
  await watchTask?.catch(() => undefined);
  if (shimDir) {
    rmSync(shimDir, { recursive: true, force: true });
  }
}
