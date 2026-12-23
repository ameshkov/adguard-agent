import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DockerAdapter } from '../../../src/host/docker.js';
import { prepareWorkerImage } from '../../../src/host/prepare.js';

const ADGUARD_RELEASES_API =
  'https://api.github.com/repos/AdguardTeam/AdguardBrowserExtension/releases/latest';
const CHROME_LATEST_API =
  'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';

function makePackageRoot(): string {
  const root = mkdtempSync(path.join(realpathSync(tmpdir()), 'adguard-agent-prepare-'));
  writeFileSync(path.join(root, 'Dockerfile'), 'FROM scratch\n');
  writeFileSync(path.join(root, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
  return root;
}

function fakeDocker() {
  const buildImage = vi.fn(async () => undefined);
  return {
    docker: { buildImage } as unknown as DockerAdapter,
    buildImage,
  };
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('prepare worker image', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('uses the latest AdGuard release, its calculated checksum, and the latest stable Chrome by default', async () => {
    const packageRoot = makePackageRoot();
    roots.push(packageRoot);
    const { docker, buildImage } = fakeDocker();
    const archive = new TextEncoder().encode('latest archive bytes');
    const expectedSha = createHash('sha256').update(archive).digest('hex');
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === ADGUARD_RELEASES_API) {
        return jsonResponse({ tag_name: 'v9.9.9' });
      }
      if (url === CHROME_LATEST_API) {
        return jsonResponse({ channels: { Stable: { version: '160.0.8195.19' } } });
      }
      if (
        url ===
        'https://github.com/AdguardTeam/AdguardBrowserExtension/releases/download/v9.9.9/chrome-mv3.zip'
      ) {
        return new Response(archive);
      }
      throw new Error('unexpected fetch ' + url);
    });

    await prepareWorkerImage(docker, {
      imageRef: 'adguard-agent-browser:latest',
      packageRoot,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl.mock.calls.map((call) => String(call[0]))).toContain(ADGUARD_RELEASES_API);
    expect(fetchImpl.mock.calls.map((call) => String(call[0]))).toContain(CHROME_LATEST_API);
    expect(buildImage).toHaveBeenCalledWith({
      imageRef: 'adguard-agent-browser:latest',
      contextDir: packageRoot,
      adguardVersion: '9.9.9',
      adguardSha256: expectedSha,
      chromeVersion: '160.0.8195.19',
    });
  });

  it('uses the pinned checksum when the latest AdGuard release is the pinned default version', async () => {
    const packageRoot = makePackageRoot();
    roots.push(packageRoot);
    const { docker, buildImage } = fakeDocker();
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === ADGUARD_RELEASES_API) {
        return jsonResponse({ tag_name: 'v5.6.3' });
      }
      if (url === CHROME_LATEST_API) {
        return jsonResponse({ channels: { Stable: { version: '160.0.8195.19' } } });
      }
      throw new Error('unexpected fetch ' + url);
    });

    await prepareWorkerImage(docker, {
      imageRef: 'adguard-agent-browser:latest',
      packageRoot,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(buildImage).toHaveBeenCalledWith(
      expect.objectContaining({
        adguardVersion: '5.6.3',
        adguardSha256: '51ae829f5a53c02d3ee88651d949d9005620894071390d64e2700eeca8381fa1',
        chromeVersion: '160.0.8195.19',
      }),
    );
  });

  it('downloads a custom AdGuard version to calculate its SHA-256 checksum and passes the Chrome version', async () => {
    const packageRoot = makePackageRoot();
    roots.push(packageRoot);
    const { docker, buildImage } = fakeDocker();
    const archive = new TextEncoder().encode('custom archive bytes');
    const expectedSha = createHash('sha256').update(archive).digest('hex');
    const fetchImpl = vi.fn(async () => new Response(archive));

    await prepareWorkerImage(docker, {
      imageRef: 'custom:tag',
      adguardVersion: '5.7.0',
      chromeVersion: '143.0.7499.40',
      packageRoot,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledWith(
      'https://github.com/AdguardTeam/AdguardBrowserExtension/releases/download/v5.7.0/chrome-mv3.zip',
    );
    expect(buildImage).toHaveBeenCalledWith({
      imageRef: 'custom:tag',
      contextDir: packageRoot,
      adguardVersion: '5.7.0',
      adguardSha256: expectedSha,
      chromeVersion: '143.0.7499.40',
    });
  });

  it('uses provided checksums and versions without network access', async () => {
    const packageRoot = makePackageRoot();
    roots.push(packageRoot);
    const { docker, buildImage } = fakeDocker();
    const fetchImpl = vi.fn(async () => {
      throw new Error('fetch must not run when all versions and checksums are provided');
    });
    const provided = 'C'.repeat(64);

    await prepareWorkerImage(docker, {
      imageRef: 'custom:tag',
      adguardVersion: '5.7.0',
      adguardSha256: provided,
      chromeVersion: '143.0.7499.40',
      packageRoot,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).not.toHaveBeenCalled();
    expect(buildImage).toHaveBeenCalledWith(
      expect.objectContaining({
        adguardVersion: '5.7.0',
        adguardSha256: provided.toLowerCase(),
        chromeVersion: '143.0.7499.40',
      }),
    );
  });

  it('assembles a temporary build context from the packaged lockfile when the package root has no root lockfile', async () => {
    const packageRoot = mkdtempSync(
      path.join(realpathSync(tmpdir()), 'adguard-agent-prepare-packed-'),
    );
    roots.push(packageRoot);
    for (const dir of ['src/host', 'docker-context']) {
      mkdirSync(path.join(packageRoot, dir), { recursive: true });
    }
    for (const file of [
      'Dockerfile',
      'Dockerfile.dockerignore',
      'package.json',
      'pnpm-workspace.yaml',
      'tsconfig.json',
      'tsconfig.build.json',
      'LICENSE',
      'THIRD_PARTY_NOTICES.md',
      'src/host/example.ts',
      'docker-context/pnpm-lock.yaml',
    ]) {
      writeFileSync(path.join(packageRoot, file), file + '\n');
    }
    let observedContext = '';
    let observedLockfile = '';
    const buildImage = vi.fn(async (spec: { contextDir: string }) => {
      observedContext = spec.contextDir;
      observedLockfile = readFileSync(path.join(spec.contextDir, 'pnpm-lock.yaml'), 'utf8');
      expect(existsSync(path.join(spec.contextDir, 'src/host/example.ts'))).toBe(true);
      expect(existsSync(path.join(spec.contextDir, 'patches'))).toBe(false);
    });
    const docker = { buildImage } as unknown as DockerAdapter;

    await prepareWorkerImage(docker, {
      imageRef: 'adguard-agent-browser:latest',
      adguardVersion: '5.6.3',
      chromeVersion: '160.0.8195.19',
      packageRoot,
    });

    expect(observedContext).not.toBe(packageRoot);
    expect(observedLockfile).toBe('docker-context/pnpm-lock.yaml\n');
    expect(existsSync(observedContext)).toBe(false);
  });

  it('fails when the archive download fails or the installation has no build context', async () => {
    const packageRoot = makePackageRoot();
    roots.push(packageRoot);
    const { docker } = fakeDocker();
    const notFound = vi.fn(async () => new Response('missing', { status: 404 }));
    await expect(
      prepareWorkerImage(docker, {
        imageRef: 'custom:tag',
        adguardVersion: '9.9.9',
        chromeVersion: '143.0.7499.40',
        packageRoot,
        fetchImpl: notFound as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 404/);

    await expect(
      prepareWorkerImage(docker, {
        imageRef: 'adguard-agent-browser:latest',
        adguardVersion: '5.6.3',
        chromeVersion: '160.0.8195.19',
        packageRoot: path.join(packageRoot, 'missing'),
      }),
    ).rejects.toThrow(/build context is missing/i);
  });

  it('fails with a clear error when latest version metadata cannot be fetched', async () => {
    const packageRoot = makePackageRoot();
    roots.push(packageRoot);
    const { docker } = fakeDocker();
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url === ADGUARD_RELEASES_API) {
        return jsonResponse({}, 500);
      }
      return jsonResponse({ channels: { Stable: { version: '160.0.8195.19' } } });
    });
    await expect(
      prepareWorkerImage(docker, {
        imageRef: 'adguard-agent-browser:latest',
        packageRoot,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/Failed to fetch latest AdGuard release: HTTP 500/);

    const invalidChrome = vi.fn(async () =>
      jsonResponse({ channels: { Stable: { version: 'not-a-version' } } }),
    );
    await expect(
      prepareWorkerImage(docker, {
        imageRef: 'adguard-agent-browser:latest',
        adguardVersion: '5.6.3',
        packageRoot,
        fetchImpl: invalidChrome as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/does not contain a Stable version/);
  });
});
