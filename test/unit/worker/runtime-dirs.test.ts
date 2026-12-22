import { afterEach, describe, expect, it } from 'vitest';
import {
  accessSync,
  constants,
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { prepareRuntimeDirs } from '../../../src/worker/main.js';

describe('prepareRuntimeDirs', () => {
  const originalHome = process.env.HOME;
  const originalCache = process.env.XDG_CACHE_HOME;
  const created: string[] = [];

  afterEach(() => {
    if (originalHome === undefined) {
      delete process.env.HOME;
    } else {
      process.env.HOME = originalHome;
    }
    if (originalCache === undefined) {
      delete process.env.XDG_CACHE_HOME;
    } else {
      process.env.XDG_CACHE_HOME = originalCache;
    }
    for (const dir of created.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prepareRuntimeDirs creates /tmp/adguard-agent-home and /tmp/adguard-agent-cache with mode 0700 and writable access for the runtime UID', () => {
    const hadHome = existsSync('/tmp/adguard-agent-home');
    const hadCache = existsSync('/tmp/adguard-agent-cache');
    const result = prepareRuntimeDirs();
    expect(result).toEqual({
      homeDir: '/tmp/adguard-agent-home',
      cacheDir: '/tmp/adguard-agent-cache',
    });
    if (!hadHome) {
      created.push('/tmp/adguard-agent-home');
    }
    if (!hadCache) {
      created.push('/tmp/adguard-agent-cache');
    }
    for (const dir of [result.homeDir, result.cacheDir]) {
      expect(statSync(dir).isDirectory()).toBe(true);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      accessSync(dir, constants.R_OK | constants.W_OK);
    }
    expect(process.env.HOME).toBe('/tmp/adguard-agent-home');
    expect(process.env.XDG_CACHE_HOME).toBe('/tmp/adguard-agent-cache');
  });

  it('prepareRuntimeDirs ignores inherited HOME and rejects explicit paths outside /tmp or paths that fail the writability check', () => {
    process.env.HOME = '/home/node';
    const defaults = prepareRuntimeDirs();
    expect(defaults.homeDir).toBe('/tmp/adguard-agent-home');
    expect(defaults.cacheDir).toBe('/tmp/adguard-agent-cache');
    if (!existsSync('/tmp/adguard-agent-home')) {
      created.push('/tmp/adguard-agent-home');
    }
    if (!existsSync('/tmp/adguard-agent-cache')) {
      created.push('/tmp/adguard-agent-cache');
    }
    expect(process.env.HOME).not.toBe('/home/node');

    const base = '/tmp/adguard-agent-runtime-' + randomUUID();
    const homeDir = path.join(base, 'home');
    const cacheDir = path.join(base, 'cache');
    const explicit = prepareRuntimeDirs({ homeDir, cacheDir });
    expect(explicit).toEqual({ homeDir, cacheDir });
    created.push(base);
    for (const dir of [homeDir, cacheDir]) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(process.env.HOME).not.toBe('/home/node');
    }
    expect(process.env.HOME).toBe(homeDir);
    expect(process.env.XDG_CACHE_HOME).toBe(cacheDir);

    expect(() => prepareRuntimeDirs({ homeDir: '/home/node' })).toThrow(/tmp/i);
    expect(() =>
      prepareRuntimeDirs({ homeDir: path.join(process.cwd(), 'not-under-tmp') }),
    ).toThrow(/tmp/i);
    expect(() => prepareRuntimeDirs({ homeDir: '/tmp' })).toThrow(/tmp/i);

    const filePath = path.join(base, 'not-a-directory');
    writeFileSync(filePath, 'file');
    expect(() => prepareRuntimeDirs({ homeDir: filePath })).toThrow();

    const blockedParent = mkdtempSync(path.join(tmpdir(), 'adguard-agent-blocked-'));
    created.push(blockedParent);
    // A path whose parent is a regular file fails creation and therefore the writability check.
    expect(() =>
      prepareRuntimeDirs({ cacheDir: path.join(base, 'not-a-directory', 'child') }),
    ).toThrow();
  });
});
