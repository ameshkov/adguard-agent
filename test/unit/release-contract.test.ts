import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const readRepoFile = (relativePath: string): string =>
  readFileSync(repoRoot + relativePath, 'utf8');

const SOURCE_URL = 'https://github.com/AdguardTeam/AdguardBrowserExtension/tree/v5.6.3';
const ARCHIVE_URL =
  'https://github.com/AdguardTeam/AdguardBrowserExtension/releases/download/v5.6.3/chrome-mv3.zip';
const ARCHIVE_SHA256 = '51ae829f5a53c02d3ee88651d949d9005620894071390d64e2700eeca8381fa1';
const GPL_SHA256 = '3972dc9744f6499f0f9b2dbf76696f2ae7ad8af9b23dde66d6af86c9dfb36986';
const WRITTEN_OFFER =
  'Written offer: the complete corresponding source code for the unmodified AdGuard Browser Extension v5.6.3 is available at https://github.com/AdguardTeam/AdguardBrowserExtension/tree/v5.6.3. For any recipient of this image, the corresponding source is available from that source URL for at least three years from the date of distribution.';

function sha256(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

describe('release contract', () => {
  it('README is a landing page with description, features, installation, quick start, and documentation links', () => {
    const readme = readRepoFile('README.md');
    for (const heading of [
      '# AdGuard Agent MCP',
      '## Description',
      '## Features',
      '## Installation',
      '## Quick Start',
      '## Documentation',
    ]) {
      expect(readme.split('\n')).toContain(heading);
    }

    for (const phrase of [
      'Playwright browser tools',
      'fifteen',
      'adguard_*',
      'npm install -g adguard-agent',
      'npx',
      'npx -y adguard-agent prepare',
      '--chrome-version',
      '--adguard-version',
      '"command": "npx"',
      '"command": "adguard-agent"',
      'mcp-compress-router add adguard-agent',
      'opencode mcp add adguard-agent',
      'claude mcp add adguard-agent',
      'codex mcp add adguard-agent',
      '--workspace',
      'Block ads on website.com',
      'browser_close',
      'docs/README.md',
      'docs/reference/licensing.md',
    ]) {
      expect(readme).toContain(phrase);
    }

    for (const match of readme.matchAll(/\]\(([^)]+)\)/g)) {
      const target = match[1]?.split('#')[0] ?? '';
      if (target.length === 0 || /^https?:/.test(target)) {
        continue;
      }
      expect(existsSync(repoRoot + target), target).toBe(true);
    }
  });

  it('licensing reference and third-party notices include extension v5.6.3 source URL, archive checksum, and written source offer', () => {
    const licensing = readRepoFile('docs/reference/licensing.md');
    const notices = readRepoFile('THIRD_PARTY_NOTICES.md');
    for (const document of [licensing, notices]) {
      expect(document).toContain('v5.6.3');
      expect(document).toContain(SOURCE_URL);
      expect(document).toContain(ARCHIVE_URL);
      expect(document).toContain(ARCHIVE_SHA256);
      expect(document).toContain('GPL-3.0');
      expect(document).toContain('Apache-2.0');
      expect(document).toContain('Chromium');
      expect(document).toContain(WRITTEN_OFFER);
    }
    expect(notices).toContain('unmodified');
    expect(notices).toContain('/opt/adguard');
    expect(notices).toContain('1.67.0-alpha-2026-12-17');
    expect(notices).toContain('0.0.88');
    expect(notices).toContain('/app/LICENSE');
    expect(notices).toContain('/app/THIRD_PARTY_NOTICES.md');
  });

  it('licensing reference includes the canonical GPL-3.0 license text matching LICENSE', () => {
    const license = readRepoFile('LICENSE');
    expect(sha256(license)).toBe(GPL_SHA256);
    for (const marker of [
      'GNU GENERAL PUBLIC LICENSE',
      'Version 3, 29 June 2007',
      'END OF TERMS AND CONDITIONS',
      'How to Apply These Terms to Your New Programs',
    ]) {
      expect(license).toContain(marker);
    }
    const licensing = readRepoFile('docs/reference/licensing.md');
    expect(licensing).toContain('https://www.gnu.org/licenses/gpl-3.0.txt');
    expect(licensing).toContain(GPL_SHA256);
    const match = /## GPL-3\.0 License Text\r?\n[\s\S]*?```text\r?\n([\s\S]*?)```/.exec(licensing);
    expect(match).not.toBeNull();
    expect(match![1]).toBe(license);
  });

  it('Dockerfile copies license and notice files into the runtime image as non-root', () => {
    const dockerfile = readRepoFile('Dockerfile');
    const runtimeIndex = dockerfile.indexOf('FROM base AS runtime');
    expect(runtimeIndex).toBeGreaterThanOrEqual(0);
    const runtimeStage = dockerfile.slice(runtimeIndex);
    expect(runtimeStage).toContain('COPY LICENSE /app/LICENSE');
    expect(runtimeStage).toContain('COPY THIRD_PARTY_NOTICES.md /app/THIRD_PARTY_NOTICES.md');
    expect(runtimeStage).toContain('COPY --from=extension /opt/adguard /opt/adguard');
    expect(runtimeStage).toContain('USER node');
    expect(runtimeStage).toContain('chmod 0777 /opt/adguard');
    expect(runtimeStage).toContain('chmod 0777 /data');
    expect(runtimeStage).not.toMatch(/COPY[^\n]*\/opt\/adguard\/.*LICENSE/);
    expect(runtimeStage).not.toMatch(/COPY[^\n]*\/opt\/adguard\/.*THIRD_PARTY_NOTICES/);
    expect(runtimeStage).toContain('ARG ADGUARD_VERSION');
    expect(runtimeStage).toContain('ARG ADGUARD_SHA256');
    expect(runtimeStage).toContain('ARG CHROME_VERSION');
    expect(runtimeStage).toContain('ADGUARD_CHROME_EXECUTABLE_PATH=/opt/chrome-for-testing');
    const extensionStage = dockerfile.slice(dockerfile.indexOf('FROM base AS extension'));
    expect(extensionStage).toContain('ARG ADGUARD_VERSION');
    expect(extensionStage).toContain('ARG ADGUARD_SHA256');
    const checksumIndex = extensionStage.indexOf('sha256sum -c -');
    const unzipIndex = extensionStage.indexOf('unzip -q');
    expect(checksumIndex).toBeGreaterThanOrEqual(0);
    expect(unzipIndex).toBeGreaterThan(checksumIndex);
    expect(extensionStage).toContain(ARCHIVE_SHA256);
  });

  it('npm package includes the worker image build context for prepare', () => {
    const pkg = JSON.parse(readRepoFile('package.json')) as {
      files: string[];
      scripts: Record<string, string>;
    };
    for (const entry of [
      'dist',
      'src',
      'Dockerfile',
      'Dockerfile.dockerignore',
      'docker-context/pnpm-lock.yaml',
      'pnpm-workspace.yaml',
      'tsconfig.json',
      'tsconfig.build.json',
    ]) {
      expect(pkg.files).toContain(entry);
    }
    expect(pkg.scripts.prepack).toContain('docker-context/pnpm-lock.yaml');
  });

  it('integration test script uses serialized Vitest configuration with Docker timeouts', async () => {
    const pkg = JSON.parse(readRepoFile('package.json')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['test:integration']).toBe(
      'pnpm build && docker build -t adguard-agent-browser:latest . && vitest run test/integration --config vitest.integration.config.ts',
    );
    expect(pkg.scripts.check).toBe(
      'pnpm typecheck && pnpm lint && pnpm format:check && pnpm test:unit',
    );
    const configModule = (await import('../../vitest.integration.config.js')) as {
      default: { test: Record<string, unknown> };
    };
    expect(configModule.default.test).toMatchObject({
      environment: 'node',
      fileParallelism: false,
      maxWorkers: 1,
      testTimeout: 300_000,
      hookTimeout: 300_000,
    });
  });
});
