import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export interface FixtureServer {
  port: number;
  url: string;
  adFixtureUrl: string;
  builtinAdFixtureUrl: string;
  holdUrl: string;
  uploadUrl: string;
  filterUrl(path: string): string;
  requestCount(path: string): number;
  releaseHeldRequest(): void;
  close(): Promise<void>;
}

export interface StartFixtureServerOptions {
  filterDelayMs?: number;
}

const FIXTURE_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '  <meta charset="utf-8">',
  '  <title>AdGuard Agent Fixture</title>',
  '</head>',
  '<body>',
  '  <h1 id="fixture-heading">AdGuard Agent Fixture Page</h1>',
  '  <p id="fixture-text">Deterministic local fixture content.</p>',
  '</body>',
  '</html>',
].join('\n');

const AD_FIXTURE_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '  <meta charset="utf-8">',
  '  <title>AdGuard Agent Ad Fixture</title>',
  '  <script src="/ad-script.js"></script>',
  '</head>',
  '<body>',
  '  <h1 id="ad-fixture-heading">AdGuard Agent Ad Fixture Page</h1>',
  '</body>',
  '</html>',
].join('\n');

const UPLOAD_HTML = [
  '<!doctype html>',
  '<html lang="en">',
  '<head>',
  '  <meta charset="utf-8">',
  '  <title>AdGuard Agent Upload Fixture</title>',
  '</head>',
  '<body>',
  '  <input id="file-input" type="file">',
  '  <script>',
  "    window.__fixturePageGlobal = 'main-world';",
  "    document.documentElement.dataset.pageGlobalPresent = 'true';",
  "    document.getElementById('file-input').addEventListener('change', function () {",
  "      document.documentElement.dataset.uploadedFile = this.files[0]?.name ?? '';",
  '    });',
  '  </script>',
  '</body>',
  '</html>',
].join('\n');

const AD_SCRIPT = 'document.documentElement.dataset.fixtureAdLoaded = "true";\n';
const BUILTIN_AD_SCRIPT = 'document.documentElement.dataset.builtinAdLoaded = "true";\n';
const BLOCK_SCRIPT_FILTER = '||host.docker.internal^$script\n';

const GUEST_ROOT = '/Volumes/My Shared Files/dev';
const repoRoot = realpathSync(fileURLToPath(new URL('../../', import.meta.url)));
const isSharedVmEnvironment = repoRoot === GUEST_ROOT || repoRoot.startsWith(GUEST_ROOT + '/');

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

function startContainerFixtureProxy(port: number): string | undefined {
  if (!isSharedVmEnvironment) {
    return undefined;
  }
  const vmIp = findVmIpv4();
  if (!vmIp) {
    return undefined;
  }
  const name = 'adguard-agent-test-fixture-proxy-' + randomUUID().slice(0, 8);
  const output = execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '-d',
      '--name',
      name,
      '-p',
      String(port) + ':8765',
      '-e',
      'TARGET_HOST=' + vmIp,
      '-e',
      'TARGET_PORT=' + String(port),
      '--label',
      'adguard-agent.test-proxy=true',
      'adguard-agent-browser:latest',
      'node',
      '-e',
      PROXY_SCRIPT,
    ],
    { encoding: 'utf8', env: process.env },
  );
  return output.trim();
}

function removeContainer(containerId: string | undefined): void {
  if (!containerId) {
    return;
  }
  try {
    execFileSync('docker', ['rm', '-f', containerId], { env: process.env });
  } catch {
    // Container may already be removed.
  }
}

export async function startFixtureServer(
  options: StartFixtureServerOptions = {},
): Promise<FixtureServer> {
  const filterDelayMs = options.filterDelayMs ?? 0;
  if (!Number.isFinite(filterDelayMs) || filterDelayMs < 0 || filterDelayMs >= 15_000) {
    throw new Error(
      'filterDelayMs must be >= 0 and < 15000 to stay below extension download timeout',
    );
  }
  const counts = new Map<string, number>();
  const increment = (path: string): void => {
    counts.set(path, (counts.get(path) ?? 0) + 1);
  };
  const heldResponses = new Set<http.ServerResponse>();
  let holdReleased = false;
  let builtinFixtureHtml = '';
  const server = http.createServer((request, response) => {
    const requestUrl = new URL(request.url ?? '/', 'http://localhost');
    const pathname = requestUrl.pathname;
    const send = (status: number, contentType: string, body: string): void => {
      response.statusCode = status;
      response.setHeader('Content-Type', contentType);
      response.setHeader('Cache-Control', 'no-store');
      response.end(body);
    };
    if (pathname === '/index.html' || pathname === '/') {
      send(200, 'text/html; charset=utf-8', FIXTURE_HTML);
      return;
    }
    if (pathname === '/hold') {
      increment(pathname);
      if (holdReleased) {
        send(200, 'text/plain; charset=utf-8', 'released');
        return;
      }
      response.statusCode = 200;
      response.setHeader('Content-Type', 'text/plain; charset=utf-8');
      response.setHeader('Cache-Control', 'no-store');
      heldResponses.add(response);
      response.on('close', () => {
        heldResponses.delete(response);
      });
      return;
    }
    if (pathname === '/upload.html') {
      send(200, 'text/html; charset=utf-8', UPLOAD_HTML);
      return;
    }
    if (pathname === '/ad-fixture.html') {
      send(200, 'text/html; charset=utf-8', AD_FIXTURE_HTML);
      return;
    }
    if (pathname === '/builtin-ad-fixture.html') {
      send(200, 'text/html; charset=utf-8', builtinFixtureHtml);
      return;
    }
    if (pathname === '/ad-script.js') {
      increment(pathname);
      send(200, 'application/javascript; charset=utf-8', AD_SCRIPT);
      return;
    }
    if (pathname === '/tag/js/gpt.js') {
      increment(pathname);
      send(200, 'application/javascript; charset=utf-8', BUILTIN_AD_SCRIPT);
      return;
    }
    if (pathname === '/filters/block-script.txt') {
      increment(pathname);
      send(200, 'text/plain; charset=utf-8', BLOCK_SCRIPT_FILTER);
      return;
    }
    if (pathname === '/filters/slow-script.txt') {
      increment(pathname);
      setTimeout(() => {
        if (!response.writableEnded && !response.destroyed) {
          send(200, 'text/plain; charset=utf-8', BLOCK_SCRIPT_FILTER);
        }
      }, filterDelayMs);
      return;
    }
    send(404, 'text/plain; charset=utf-8', 'Not found');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '0.0.0.0', () => resolve());
  });
  const address = server.address() as AddressInfo;
  const port = address.port;
  const hostBase = 'http://host.docker.internal:' + String(port);
  builtinFixtureHtml = [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <title>AdGuard Agent Builtin Ad Fixture</title>',
    '  <script src="http://doubleclick.net:' + String(port) + '/tag/js/gpt.js"></script>',
    '</head>',
    '<body>',
    '  <h1 id="builtin-ad-fixture-heading">AdGuard Agent Builtin Ad Fixture Page</h1>',
    '</body>',
    '</html>',
  ].join('\n');
  const proxyContainerId = startContainerFixtureProxy(port);
  return {
    port,
    url: hostBase + '/index.html',
    adFixtureUrl: hostBase + '/ad-fixture.html',
    builtinAdFixtureUrl: hostBase + '/builtin-ad-fixture.html',
    holdUrl: hostBase + '/hold',
    uploadUrl: hostBase + '/upload.html',
    filterUrl(path: string): string {
      const normalized = path.startsWith('/') ? path : '/' + path;
      return hostBase + normalized;
    },
    requestCount(path: string): number {
      const normalized = path.startsWith('/') ? path : '/' + path;
      return counts.get(normalized) ?? 0;
    },
    releaseHeldRequest(): void {
      holdReleased = true;
      for (const response of heldResponses) {
        if (!response.writableEnded && !response.destroyed) {
          response.end('released');
        }
      }
      heldResponses.clear();
    },
    async close(): Promise<void> {
      for (const response of heldResponses) {
        if (!response.writableEnded && !response.destroyed) {
          response.end('closed');
        }
      }
      heldResponses.clear();
      removeContainer(proxyContainerId);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
