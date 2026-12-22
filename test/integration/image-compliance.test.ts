import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { imageDefaultUser, readImageFile, runImageNode } from './helpers/docker.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const IMAGE = 'adguard-agent-browser:latest';
const SOURCE_URL = 'https://github.com/AdguardTeam/AdguardBrowserExtension/tree/v5.6.3';
const ARCHIVE_URL =
  'https://github.com/AdguardTeam/AdguardBrowserExtension/releases/download/v5.6.3/chrome-mv3.zip';
const ARCHIVE_SHA256 = '51ae829f5a53c02d3ee88651d949d9005620894071390d64e2700eeca8381fa1';

describe('worker image compliance', () => {
  it('image contains GPL-3.0 license and third-party notices matching the repository', async () => {
    const repoLicense = readFileSync(repoRoot + 'LICENSE', 'utf8');
    const repoNotices = readFileSync(repoRoot + 'THIRD_PARTY_NOTICES.md', 'utf8');

    const imageLicense = await readImageFile(IMAGE, '/app/LICENSE');
    expect(imageLicense).toBe(repoLicense);

    const imageNotices = await readImageFile(IMAGE, '/app/THIRD_PARTY_NOTICES.md');
    expect(imageNotices).toBe(repoNotices);
    for (const phrase of ['v5.6.3', SOURCE_URL, ARCHIVE_URL, ARCHIVE_SHA256, 'Written offer:']) {
      expect(imageNotices).toContain(phrase);
    }
  });

  it('image carries the unmodified pinned extension with non-root runtime and required paths', async () => {
    const manifestRaw = await readImageFile(IMAGE, '/opt/adguard/manifest.json');
    const manifest = JSON.parse(manifestRaw) as { version?: unknown };
    expect(typeof manifest.version).toBe('string');
    expect(manifest.version as string).toMatch(/^5\.6\.3/);

    const script = [
      "const fs = require('node:fs');",
      'process.stdout.write(JSON.stringify({',
      "  extensionDirMode: fs.statSync('/opt/adguard').mode & 0o777,",
      "  dataDirMode: fs.statSync('/data').mode & 0o777,",
      "  workExists: fs.existsSync('/work') && fs.statSync('/work').isDirectory(),",
      "  injectedNotice: fs.existsSync('/opt/adguard/LICENSE') || fs.existsSync('/opt/adguard/THIRD_PARTY_NOTICES.md'),",
      '  uid: process.getuid(),',
      '  gid: process.getgid(),',
      '}));',
    ].join(' ');
    const resultRaw = await runImageNode(IMAGE, script);
    const result = JSON.parse(resultRaw.trim()) as {
      extensionDirMode: number;
      dataDirMode: number;
      workExists: boolean;
      injectedNotice: boolean;
      uid: number;
      gid: number;
    };
    expect(result.extensionDirMode).toBe(0o777);
    expect(result.dataDirMode).toBe(0o777);
    expect(result.workExists).toBe(true);
    expect(result.injectedNotice).toBe(false);
    expect(result.uid).toBeGreaterThan(0);
    expect(await imageDefaultUser(IMAGE)).toBe('node');
  });
});
