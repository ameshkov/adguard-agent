import { afterEach, describe, expect, it, vi } from 'vitest';
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CURRENT_PROFILE_VERSION,
  PROFILE_META_FILENAME,
  ProfileIncompatibleError,
  buildProfileMetadata,
  checkProfileCompatibility,
  profileMetaPathFor,
  writeProfileMetadataAtomically,
  type ProfileMetadata,
} from '../../../src/worker/profile.js';
import { PACKAGE_VERSION } from '../../../src/shared/types.js';

function validMetadata(overrides: Partial<ProfileMetadata> = {}): ProfileMetadata {
  return {
    profileVersion: 1,
    workerVersion: PACKAGE_VERSION,
    extensionVersion: '5.6.3',
    chromiumVersion: '143.0.0.0',
    uid: 501,
    gid: 20,
    ...overrides,
  };
}

describe('worker profile', () => {
  const roots: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function makeRoot(): string {
    const root = mkdtempSync(path.join(tmpdir(), 'adguard-profile-'));
    roots.push(root);
    return root;
  }

  it('profileMetaPathFor resolves /data/profile to /data/meta.json and temporary profile paths to undefined', () => {
    expect(CURRENT_PROFILE_VERSION).toBe(1);
    expect(PROFILE_META_FILENAME).toBe('meta.json');
    expect(profileMetaPathFor('/data/profile')).toBe('/data/meta.json');
    expect(profileMetaPathFor('/data/profile/')).toBe('/data/meta.json');
    expect(profileMetaPathFor('/tmp/profile')).toBeUndefined();
    expect(profileMetaPathFor('/data/profile/sub')).toBeUndefined();
    expect(profileMetaPathFor('/data/profile-other')).toBeUndefined();
  });

  it('checkProfileCompatibility initializes missing or empty profiles without metadata', async () => {
    const root = makeRoot();
    const profileDir = path.join(root, 'profile');
    const metaPath = path.join(root, 'meta.json');
    await expect(
      checkProfileCompatibility({ profileDir, metaPath, uid: 501, gid: 20 }),
    ).resolves.toBeUndefined();
    mkdirSync(profileDir);
    await expect(
      checkProfileCompatibility({ profileDir, metaPath, uid: 501, gid: 20 }),
    ).resolves.toBeUndefined();
    expect(existsSync(metaPath)).toBe(false);
  });

  it('checkProfileCompatibility rejects missing metadata over a non-empty profile with delete-data guidance', async () => {
    const root = makeRoot();
    const profileDir = path.join(root, 'profile');
    const metaPath = path.join(root, 'meta.json');
    mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
    writeFileSync(path.join(profileDir, 'Default', 'Preferences'), '{}');
    try {
      await checkProfileCompatibility({ profileDir, metaPath, uid: 501, gid: 20 });
      throw new Error('expected profile_incompatible');
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileIncompatibleError);
      expect(error).toMatchObject({ prefix: '[profile_incompatible]' });
      expect((error as Error).message).toMatch(/delete-data/);
    }
    expect(existsSync(metaPath)).toBe(false);
  });

  it('checkProfileCompatibility rejects unreadable, corrupt, and shape-invalid metadata with delete-data guidance', async () => {
    const root = makeRoot();
    const profileDir = path.join(root, 'profile');
    const metaPath = path.join(root, 'meta.json');
    const contents = [
      '{not json',
      '[]',
      'null',
      '"text"',
      JSON.stringify({ profileVersion: 1 }),
      JSON.stringify({ ...validMetadata(), workerVersion: 123 }),
      JSON.stringify({ ...validMetadata(), uid: '501' }),
      JSON.stringify({ ...validMetadata(), profileVersion: '1' }),
      JSON.stringify({ ...validMetadata(), profileVersion: 1.5 }),
      JSON.stringify({ ...validMetadata(), chromiumVersion: null }),
      JSON.stringify({ ...validMetadata(), extensionVersion: '' }),
    ];
    for (const content of contents) {
      writeFileSync(metaPath, content);
      try {
        await checkProfileCompatibility({ profileDir, metaPath, uid: 501, gid: 20 });
        throw new Error('expected profile_incompatible for ' + content);
      } catch (error) {
        expect(error).toBeInstanceOf(ProfileIncompatibleError);
        expect(error).toMatchObject({ prefix: '[profile_incompatible]' });
        expect((error as Error).message).toMatch(/delete-data/);
      }
    }
    const unreadableMetaPath = path.join(root, 'meta-directory');
    mkdirSync(unreadableMetaPath);
    try {
      await checkProfileCompatibility({
        profileDir,
        metaPath: unreadableMetaPath,
        uid: 501,
        gid: 20,
      });
      throw new Error('expected unreadable metadata failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileIncompatibleError);
      expect(error).toMatchObject({ prefix: '[profile_incompatible]' });
      expect((error as Error).message).toMatch(/delete-data/);
    }
  });

  it('checkProfileCompatibility rejects UID or GID owner mismatch with original-identity or delete-data guidance', async () => {
    const root = makeRoot();
    const profileDir = path.join(root, 'profile');
    const metaPath = path.join(root, 'meta.json');
    writeFileSync(metaPath, JSON.stringify(validMetadata()));
    for (const identity of [
      { uid: 502, gid: 20 },
      { uid: 501, gid: 21 },
    ]) {
      try {
        await checkProfileCompatibility({ profileDir, metaPath, ...identity });
        throw new Error('expected owner mismatch');
      } catch (error) {
        expect(error).toBeInstanceOf(ProfileIncompatibleError);
        expect(error).toMatchObject({ prefix: '[profile_incompatible]' });
        const message = (error as Error).message;
        expect(message).toMatch(/original identity/i);
        expect(message).toMatch(/delete-data/);
      }
    }
    await expect(
      checkProfileCompatibility({ profileDir, metaPath, uid: 501, gid: 20 }),
    ).resolves.toBeUndefined();
  });

  it('checkProfileCompatibility accepts current profileVersion and rejects newer versions with delete-data or newer-image guidance', async () => {
    const root = makeRoot();
    const profileDir = path.join(root, 'profile');
    const metaPath = path.join(root, 'meta.json');
    writeFileSync(metaPath, JSON.stringify(validMetadata({ profileVersion: 1 })));
    await expect(
      checkProfileCompatibility({ profileDir, metaPath, uid: 501, gid: 20 }),
    ).resolves.toBeUndefined();
    const newer = validMetadata({ profileVersion: 2 });
    writeFileSync(metaPath, JSON.stringify(newer));
    try {
      await checkProfileCompatibility({ profileDir, metaPath, uid: 501, gid: 20 });
      throw new Error('expected newer version refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileIncompatibleError);
      expect(error).toMatchObject({ prefix: '[profile_incompatible]' });
      const message = (error as Error).message;
      expect(message).toMatch(/delete-data/);
      expect(message).toMatch(/newer image/i);
    }
  });

  it('checkProfileCompatibility runs registered migrations for older profileVersion and refuses older versions without a registered migration', async () => {
    const root = makeRoot();
    const profileDir = path.join(root, 'profile');
    const metaPath = path.join(root, 'meta.json');
    mkdirSync(profileDir);
    writeFileSync(metaPath, JSON.stringify(validMetadata({ profileVersion: 0 })));
    const migration = vi.fn(
      async (context: { profileDir: string; fromVersion: number; toVersion: number }) => {
        expect(context).toEqual({ profileDir, fromVersion: 0, toVersion: 1 });
        writeFileSync(path.join(context.profileDir, 'migrated.txt'), '1');
      },
    );
    await checkProfileCompatibility({
      profileDir,
      metaPath,
      uid: 501,
      gid: 20,
      migrations: { 0: migration },
    });
    expect(migration).toHaveBeenCalledTimes(1);
    expect(readFileSync(path.join(profileDir, 'migrated.txt'), 'utf8')).toBe('1');

    try {
      await checkProfileCompatibility({ profileDir, metaPath, uid: 501, gid: 20 });
      throw new Error('expected unsupported older version');
    } catch (error) {
      expect(error).toBeInstanceOf(ProfileIncompatibleError);
      expect(error).toMatchObject({ prefix: '[profile_incompatible]' });
      expect((error as Error).message).toMatch(/migration/i);
      expect((error as Error).message).toMatch(/delete-data/);
    }
  });

  it('writeProfileMetadataAtomically writes metadata through a temporary file, fsync, rename, and directory fsync and preserves old metadata on failure', () => {
    const root = makeRoot();
    const metaPath = path.join(root, 'meta.json');
    const oldMetadata = validMetadata({ profileVersion: 1, workerVersion: 'old' });
    const newMetadata = buildProfileMetadata({
      workerVersion: PACKAGE_VERSION,
      extensionVersion: '5.6.3',
      chromiumVersion: '143.0.0.0',
      uid: 501,
      gid: 20,
    });
    writeFileSync(metaPath, JSON.stringify(oldMetadata));
    const fsyncSpy = vi.spyOn(fs, 'fsyncSync');
    const renameSpy = vi.spyOn(fs, 'renameSync');
    writeProfileMetadataAtomically(metaPath, newMetadata);
    expect(fsyncSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(metaPath, 'utf8'))).toEqual(newMetadata);
    expect(readdirSync(root)).toEqual(['meta.json']);

    waitForExistingDir(root);
    renameSpy.mockRestore();
    const failingRename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('rename failed');
    });
    try {
      expect(() => writeProfileMetadataAtomically(metaPath, oldMetadata)).toThrow();
      expect(JSON.parse(readFileSync(metaPath, 'utf8'))).toEqual(newMetadata);
      expect(readdirSync(root)).toEqual(['meta.json']);
    } finally {
      failingRename.mockRestore();
      fsyncSpy.mockRestore();
    }
  });

  it('buildProfileMetadata emits profileVersion 1, supporting component versions, and owner UID and GID', () => {
    expect(
      buildProfileMetadata({
        workerVersion: PACKAGE_VERSION,
        extensionVersion: '5.6.3',
        chromiumVersion: '143.0.0.0',
        uid: 501,
        gid: 20,
      }),
    ).toEqual({
      profileVersion: 1,
      workerVersion: PACKAGE_VERSION,
      extensionVersion: '5.6.3',
      chromiumVersion: '143.0.0.0',
      uid: 501,
      gid: 20,
    });
    expect(
      buildProfileMetadata({
        workerVersion: PACKAGE_VERSION,
        extensionVersion: '5.6.3',
        chromiumVersion: '143.0.0.0',
        uid: 501,
        gid: 20,
        profileVersion: 2,
      }).profileVersion,
    ).toBe(2);
  });
});

function waitForExistingDir(dir: string): void {
  if (!existsSync(dir)) {
    throw new Error('expected directory to exist: ' + dir);
  }
}
