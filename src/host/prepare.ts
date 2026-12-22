import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ADGUARD_SHA256, DEFAULT_ADGUARD_VERSION } from '../shared/types.js';
import type { DockerAdapter } from './docker.js';

const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('../../', import.meta.url)));
const ADGUARD_RELEASES_API =
  'https://api.github.com/repos/AdguardTeam/AdguardBrowserExtension/releases/latest';
const CHROME_LATEST_API =
  'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json';
const BUILD_CONTEXT_FILES = [
  'Dockerfile',
  'Dockerfile.dockerignore',
  'package.json',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'tsconfig.build.json',
  'src',
  'LICENSE',
  'THIRD_PARTY_NOTICES.md',
];

export interface PrepareWorkerImageOptions {
  imageRef: string;
  adguardVersion?: string;
  adguardSha256?: string;
  chromeVersion?: string;
  packageRoot?: string;
  fetchImpl?: typeof fetch;
}

function adguardArchiveUrl(version: string): string {
  return (
    'https://github.com/AdguardTeam/AdguardBrowserExtension/releases/download/v' +
    version +
    '/chrome-mv3.zip'
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  subject: string,
  headers?: Record<string, string>,
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchImpl(url, headers === undefined ? undefined : { headers });
  } catch (error) {
    throw new Error('Failed to fetch ' + subject + ': ' + errorMessage(error));
  }
  if (!response.ok) {
    throw new Error('Failed to fetch ' + subject + ': HTTP ' + String(response.status) + '.');
  }
  try {
    return await response.json();
  } catch (error) {
    throw new Error('Failed to parse ' + subject + ': ' + errorMessage(error));
  }
}

async function downloadSha256(
  fetchImpl: typeof fetch,
  url: string,
  subject: string,
): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(url);
  } catch (error) {
    throw new Error(
      'Failed to download ' +
        subject +
        ' to calculate its SHA-256 checksum: ' +
        errorMessage(error),
    );
  }
  if (!response.ok) {
    throw new Error(
      'Failed to download ' +
        subject +
        ' to calculate its SHA-256 checksum: HTTP ' +
        String(response.status) +
        '.',
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return createHash('sha256').update(bytes).digest('hex');
}

function normalizeReleaseVersion(version: string, subject: string): string {
  const normalized = version.startsWith('v') ? version.slice(1) : version;
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(normalized)) {
    throw new Error(subject + ' returned an invalid version: ' + version);
  }
  return normalized;
}

async function resolveAdguardRelease(
  requestedVersion: string | undefined,
  providedSha256: string | undefined,
  fetchImpl: typeof fetch,
): Promise<{ version: string; sha256: string }> {
  let version = requestedVersion;
  if (version === undefined) {
    const release = await fetchJson(fetchImpl, ADGUARD_RELEASES_API, 'latest AdGuard release', {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'adguard-agent',
    });
    if (!isRecord(release) || typeof release.tag_name !== 'string') {
      throw new Error('Latest AdGuard release response does not contain tag_name.');
    }
    version = normalizeReleaseVersion(release.tag_name, 'Latest AdGuard release');
  }
  if (providedSha256 !== undefined) {
    return { version, sha256: providedSha256.toLowerCase() };
  }
  if (version === DEFAULT_ADGUARD_VERSION) {
    return { version, sha256: DEFAULT_ADGUARD_SHA256 };
  }
  const sha256 = await downloadSha256(
    fetchImpl,
    adguardArchiveUrl(version),
    'AdGuard Browser Extension v' + version,
  );
  return { version, sha256 };
}

async function resolveChromeVersion(
  requestedVersion: string | undefined,
  fetchImpl: typeof fetch,
): Promise<string> {
  if (requestedVersion !== undefined) {
    return requestedVersion;
  }
  const data = await fetchJson(fetchImpl, CHROME_LATEST_API, 'latest Chrome for Testing version');
  const stable = isRecord(data) && isRecord(data.channels) ? data.channels.Stable : undefined;
  const version = isRecord(stable) ? stable.version : undefined;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(version)) {
    throw new Error('Latest Chrome for Testing response does not contain a Stable version.');
  }
  return version;
}

function prepareBuildContext(packageRoot: string): {
  contextDir: string;
  cleanup: () => void;
} {
  if (!existsSync(path.join(packageRoot, 'Dockerfile'))) {
    throw new Error(
      'Worker image build context is missing from this installation. Reinstall adguard-agent.',
    );
  }
  const rootLockfile = path.join(packageRoot, 'pnpm-lock.yaml');
  if (existsSync(rootLockfile)) {
    return { contextDir: packageRoot, cleanup: () => undefined };
  }
  const packagedLockfile = path.join(packageRoot, 'docker-context', 'pnpm-lock.yaml');
  if (!existsSync(packagedLockfile)) {
    throw new Error(
      'Worker image build context is missing pnpm-lock.yaml. Reinstall adguard-agent.',
    );
  }
  const contextDir = mkdtempSync(path.join(tmpdir(), 'adguard-agent-build-'));
  try {
    for (const entry of BUILD_CONTEXT_FILES) {
      const source = path.join(packageRoot, entry);
      if (!existsSync(source)) {
        throw new Error('Worker image build context is missing ' + entry + '.');
      }
      cpSync(source, path.join(contextDir, entry), { recursive: true });
    }
    cpSync(packagedLockfile, path.join(contextDir, 'pnpm-lock.yaml'));
  } catch (error) {
    rmSync(contextDir, { recursive: true, force: true });
    throw error;
  }
  return {
    contextDir,
    cleanup: () => rmSync(contextDir, { recursive: true, force: true }),
  };
}

export async function prepareWorkerImage(
  docker: DockerAdapter,
  options: PrepareWorkerImageOptions,
): Promise<void> {
  const packageRoot = options.packageRoot ?? PACKAGE_ROOT;
  const buildContext = prepareBuildContext(packageRoot);
  try {
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    const [adguard, chromeVersion] = await Promise.all([
      resolveAdguardRelease(options.adguardVersion, options.adguardSha256, fetchImpl),
      resolveChromeVersion(options.chromeVersion, fetchImpl),
    ]);
    const buildSpec = {
      imageRef: options.imageRef,
      contextDir: buildContext.contextDir,
      adguardVersion: adguard.version,
      adguardSha256: adguard.sha256,
      chromeVersion,
    };
    await docker.buildImage(buildSpec);
  } finally {
    buildContext.cleanup();
  }
}
