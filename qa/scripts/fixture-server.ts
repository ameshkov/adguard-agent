/**
 * Deterministic fixture server for manual QA scenarios.
 *
 * Serves `qa/fixtures/` on port 8099 by default. The worker container
 * reaches it at `http://host.docker.internal:8099`.
 *
 * Inside the macOS sandbox VM the Docker engine runs on the host, so a
 * small proxy container publishes the port on the host and forwards to
 * this process, mirroring the integration test fixture setup.
 */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GUEST_ROOT = '/Volumes/My Shared Files/dev';
const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const fixturesDir = realpathSync(fileURLToPath(new URL('../fixtures/', import.meta.url)));
const isSharedVmEnvironment = repoRoot === GUEST_ROOT || repoRoot.startsWith(GUEST_ROOT + '/');

const portArgument = process.argv.find((arg) => arg.startsWith('--port='));
const port = portArgument ? Number(portArgument.slice('--port='.length)) : 8099;
if (!Number.isInteger(port) || port <= 0 || port > 65535) {
  console.error('Invalid --port= value: ' + String(portArgument));
  process.exit(2);
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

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

function findVmIpv4(): string | undefined {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        return address.address;
      }
    }
  }
  return undefined;
}

function startContainerFixtureProxy(listenPort: number): string | undefined {
  if (!isSharedVmEnvironment) {
    return undefined;
  }
  const vmIp = findVmIpv4();
  if (!vmIp) {
    return undefined;
  }
  const name = 'adguard-agent-qa-fixture-proxy-' + randomUUID().slice(0, 8);
  const output = execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '-d',
      '--name',
      name,
      '--label',
      'adguard-agent.qa-fixture-proxy=true',
      '-p',
      String(listenPort) + ':8765',
      '-e',
      'TARGET_HOST=' + vmIp,
      '-e',
      'TARGET_PORT=' + String(listenPort),
      'adguard-agent-browser:latest',
      'node',
      '-e',
      PROXY_SCRIPT,
    ],
    { encoding: 'utf8' },
  );
  console.log('Fixture proxy container: ' + output.trim());
  return output.trim();
}

function removeContainer(containerId: string | undefined): void {
  if (!containerId) {
    return;
  }
  try {
    execFileSync('docker', ['rm', '-f', containerId], { stdio: 'ignore' });
  } catch {
    // Container may already be removed.
  }
}

function resolveFixturePath(pathname: string): string | undefined {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (relative.length === 0 || relative.includes('..') || relative.includes('\0')) {
    return undefined;
  }
  const candidate = path.resolve(fixturesDir, relative);
  if (!candidate.startsWith(fixturesDir + path.sep)) {
    return undefined;
  }
  return candidate;
}

const server = http.createServer((request, response) => {
  const requestUrl = new URL(request.url ?? '/', 'http://localhost');
  const filePath = resolveFixturePath(requestUrl.pathname);
  const send = (status: number, contentType: string, body: string | Buffer): void => {
    response.statusCode = status;
    response.setHeader('Content-Type', contentType);
    response.setHeader('Cache-Control', 'no-store');
    response.end(body);
  };
  if (!filePath) {
    send(404, 'text/plain; charset=utf-8', 'Not found');
    return;
  }
  void readFile(filePath)
    .then((body) => {
      const contentType = CONTENT_TYPES[path.extname(filePath)] ?? 'application/octet-stream';
      send(200, contentType, body);
    })
    .catch(() => {
      send(404, 'text/plain; charset=utf-8', 'Not found');
    });
});

let proxyContainerId: string | undefined;
try {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => resolve());
  });
  proxyContainerId = startContainerFixtureProxy(port);
} catch (error) {
  removeContainer(proxyContainerId);
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const hostBaseUrl = 'http://host.docker.internal:' + String(port);
console.log('AdGuard Agent QA fixture server is serving ' + fixturesDir);
console.log('  Worker URL: ' + hostBaseUrl);
console.log('  Local URL:  http://localhost:' + String(port));
if (proxyContainerId) {
  console.log('  Proxy container ' + proxyContainerId + ' publishes the host port.');
}
console.log('Fixtures:');
console.log('  ' + hostBaseUrl + '/index.html');
console.log('  ' + hostBaseUrl + '/ad-fixture.html');
console.log('  ' + hostBaseUrl + '/builtin-ad-fixture.html');
console.log('  ' + hostBaseUrl + '/upload.html');
console.log('  ' + hostBaseUrl + '/tag/js/gpt.js');
console.log('  ' + hostBaseUrl + '/filters/block-ad.txt');
console.log('Press Ctrl+C to stop.');

let stopping = false;
const shutdown = (): void => {
  if (stopping) {
    return;
  }
  stopping = true;
  removeContainer(proxyContainerId);
  server.closeAllConnections?.();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
