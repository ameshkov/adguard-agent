import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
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
  it('README documents install, build, configuration, usage, cleanup, security caveats, and licensing sections', () => {
    const readme = readRepoFile('README.md');
    for (const heading of [
      '# AdGuard MCP Server',
      '## Requirements',
      '## Install And Build',
      '## Configuration',
      '## Usage',
      '## Cleanup',
      '## Security Caveats',
      '## Licensing And Source Offer',
      '## GPL-3.0 License Text',
    ]) {
      expect(readme.split('\n')).toContain(heading);
    }

    for (const phrase of [
      'Node.js 26',
      'pnpm 11.25.0',
      'Docker CLI',
      'local Unix socket',
      'network access',
      'pnpm install --frozen-lockfile',
      'pnpm build',
      'docker build -t adguard-mcp-browser:latest .',
      'pnpm link --global',
      'pnpm check',
      'pnpm test:integration',
    ]) {
      expect(readme).toContain(phrase);
    }

    for (const phrase of [
      '"command": "adguard-mcp"',
      '-s',
      '--session',
      'ADGUARD_MCP_SESSION',
      'default',
      '--workspace',
      'ADGUARD_MCP_WORKSPACE',
      'current directory',
      '--persistent',
      'ADGUARD_MCP_PERSISTENT',
      '1 or true',
      'temporary',
      '--image',
      'ADGUARD_MCP_IMAGE',
      'adguard-mcp-browser:latest',
      '--add-host <host:ip>',
      'repeatable',
      'Explicit flags win',
      '[A-Za-z0-9._-]{1,64}',
    ]) {
      expect(readme).toContain(phrase);
    }

    for (const phrase of [
      'Playwright browser tools',
      'fifteen',
      'adguard_*',
      'browser_run_code_unsafe',
      'webmcp_*',
      'hidden',
      'rejected',
      'named session',
      'list [--all]',
      'close [-s name]',
      'close-all',
      'delete-data [-s name]',
      'outcome_unknown',
    ]) {
      expect(readme).toContain(phrase);
    }

    for (const phrase of [
      'browser_close',
      'host exit',
      'container running',
      'delete-data',
      'refuses',
      'profile flush may be incomplete',
    ]) {
      expect(readme).toContain(phrase);
    }

    for (const phrase of [
      'non-root',
      'loopback-only',
      'random bearer token',
      'Docker child environment',
      'Docker metadata',
      'Docker access is a trusted boundary',
      'read-write at `/work`',
      'not a hard security boundary',
      'container mount set is the real boundary',
      '<all_urls>',
      'untrusted accounts or secrets',
      'Docker Desktop host gateway',
      'no credentials in the image or repository',
      'persistent profiles',
      'cookies',
      'site storage',
      'browsing data',
      'untrusted data',
      'local Unix socket Docker endpoint only',
    ]) {
      expect(readme).toContain(phrase);
    }

    for (const phrase of [
      'GPL-3.0',
      'v5.6.3',
      'Apache-2.0',
      'Chromium',
      '/app/LICENSE',
      '/app/THIRD_PARTY_NOTICES.md',
    ]) {
      expect(readme).toContain(phrase);
    }
  });

  it('design document matches verified CLI env syntax, error prefixes, filter results, browser launch, and reset reconciliation', () => {
    const design = readRepoFile('.sdd/specs/2026-12-21-adguard-mcp/design.md');
    expect(design).toContain('ADGUARD_MCP_PERSISTENT=1 or true');
    expect(design).toContain('[worker_unhealthy]');
    expect(design).toContain('[session_config_mismatch]');
    expect(design).toContain('user_scripts_enabled');
    expect(design).toContain('Default/Preferences');
    expect(design).toContain('--user-agent=');
    expect(design).toContain('Chrome/143.0.0.0');
    expect(design).toContain('applied: "confirmed" \\| "unverified"');
    expect(design).toMatch(/disabled group.*unverified/i);
    expect(design).toContain(
      'reconciliation names `adguard_status` plus all four read tools: `adguard_get_settings`, `adguard_get_filters`, `adguard_get_user_rules`, and `adguard_get_allowlist`',
    );
  });

  it('README and third-party notices include extension v5.6.3 source URL, archive checksum, and written source offer', () => {
    const readme = readRepoFile('README.md');
    const notices = readRepoFile('THIRD_PARTY_NOTICES.md');
    for (const document of [readme, notices]) {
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

  it('README includes the canonical GPL-3.0 license text matching LICENSE', () => {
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
    const readme = readRepoFile('README.md');
    expect(readme).toContain('https://www.gnu.org/licenses/gpl-3.0.txt');
    expect(readme).toContain(GPL_SHA256);
    const match = /## GPL-3\.0 License Text\r?\n[\s\S]*?```text\r?\n([\s\S]*?)```/.exec(readme);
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
    const extensionStage = dockerfile.slice(dockerfile.indexOf('FROM base AS extension'));
    const checksumIndex = extensionStage.indexOf('sha256sum -c -');
    const unzipIndex = extensionStage.indexOf('unzip -q');
    expect(checksumIndex).toBeGreaterThanOrEqual(0);
    expect(unzipIndex).toBeGreaterThan(checksumIndex);
    expect(extensionStage).toContain(ARCHIVE_SHA256);
  });

  it('integration test script uses serialized Vitest configuration with Docker timeouts', async () => {
    const pkg = JSON.parse(readRepoFile('package.json')) as {
      scripts: Record<string, string>;
    };
    expect(pkg.scripts['test:integration']).toBe(
      'pnpm build && docker build -t adguard-mcp-browser:latest . && vitest run test/integration --config vitest.integration.config.ts',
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
