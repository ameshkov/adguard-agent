import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ToolFailureError } from '../shared/types.js';

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const CURRENT_PROFILE_VERSION = 1;
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const PROFILE_META_FILENAME = 'meta.json';

export interface ProfileMetadata {
  profileVersion: number;
  workerVersion: string;
  extensionVersion: string;
  chromiumVersion: string;
  uid: number;
  gid: number;
}

export type ProfileMigration = (context: {
  profileDir: string;
  fromVersion: number;
  toVersion: number;
}) => void | Promise<void>;

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export class ProfileIncompatibleError extends ToolFailureError {
  constructor(message: string) {
    super('[profile_incompatible]', message);
    this.name = 'ProfileIncompatibleError';
  }
}

export function profileMetaPathFor(profileDir: string): string | undefined {
  if (path.resolve(profileDir) !== '/data/profile') {
    return undefined;
  }
  return '/data/' + PROFILE_META_FILENAME;
}

function incompatible(message: string): ProfileIncompatibleError {
  return new ProfileIncompatibleError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseProfileMetadata(raw: string): ProfileMetadata {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw incompatible(
      'Persistent profile metadata is corrupt and cannot be parsed. Run adguard-agent delete-data to reset the profile.',
    );
  }
  if (!isRecord(parsed)) {
    throw incompatible(
      'Persistent profile metadata is corrupt: expected a JSON object. Run adguard-agent delete-data to reset the profile.',
    );
  }
  const valid =
    typeof parsed.profileVersion === 'number' &&
    Number.isInteger(parsed.profileVersion) &&
    parsed.profileVersion >= 0 &&
    typeof parsed.workerVersion === 'string' &&
    parsed.workerVersion.length > 0 &&
    typeof parsed.extensionVersion === 'string' &&
    parsed.extensionVersion.length > 0 &&
    typeof parsed.chromiumVersion === 'string' &&
    parsed.chromiumVersion.length > 0 &&
    typeof parsed.uid === 'number' &&
    Number.isInteger(parsed.uid) &&
    parsed.uid >= 0 &&
    typeof parsed.gid === 'number' &&
    Number.isInteger(parsed.gid) &&
    parsed.gid >= 0;
  if (!valid) {
    throw incompatible(
      'Persistent profile metadata is corrupt or has an invalid shape. Run adguard-agent delete-data to reset the profile.',
    );
  }
  return {
    profileVersion: parsed.profileVersion as number,
    workerVersion: parsed.workerVersion as string,
    extensionVersion: parsed.extensionVersion as string,
    chromiumVersion: parsed.chromiumVersion as string,
    uid: parsed.uid as number,
    gid: parsed.gid as number,
  };
}

export async function checkProfileCompatibility(options: {
  profileDir: string;
  metaPath: string;
  uid: number;
  gid: number;
  supportedVersion?: number;
  migrations?: Record<number, ProfileMigration>;
}): Promise<void> {
  const supportedVersion = options.supportedVersion ?? CURRENT_PROFILE_VERSION;
  const migrations = options.migrations ?? {};

  let raw: string | undefined;
  try {
    raw = fs.readFileSync(options.metaPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw incompatible(
        'Persistent profile metadata is unreadable. Run adguard-agent delete-data to reset the profile.',
      );
    }
  }

  if (raw === undefined) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(options.profileDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw incompatible(
          'Persistent profile directory is unreadable. Run adguard-agent delete-data to reset the profile.',
        );
      }
    }
    if (entries.length > 0) {
      throw incompatible(
        'Persistent profile metadata is missing but the profile directory is not empty. Run adguard-agent delete-data to reset the profile.',
      );
    }
    return;
  }

  const metadata = parseProfileMetadata(raw);
  if (metadata.uid !== options.uid || metadata.gid !== options.gid) {
    throw incompatible(
      'Persistent profile belongs to UID ' +
        String(metadata.uid) +
        ' and GID ' +
        String(metadata.gid) +
        ', but the runtime identity is UID ' +
        String(options.uid) +
        ' and GID ' +
        String(options.gid) +
        '. Use the original identity (UID ' +
        String(metadata.uid) +
        ', GID ' +
        String(metadata.gid) +
        ') or run adguard-agent delete-data.',
    );
  }
  if (metadata.profileVersion === supportedVersion) {
    return;
  }
  if (metadata.profileVersion > supportedVersion) {
    throw incompatible(
      'Persistent profile version ' +
        String(metadata.profileVersion) +
        ' is newer than supported version ' +
        String(supportedVersion) +
        '. Run adguard-agent delete-data to reset the profile or use a newer image that supports profile version ' +
        String(metadata.profileVersion) +
        '.',
    );
  }

  let currentVersion = metadata.profileVersion;
  while (currentVersion < supportedVersion) {
    const migration = migrations[currentVersion];
    if (!migration) {
      throw incompatible(
        'Persistent profile version ' +
          String(currentVersion) +
          ' has no registered migration to version ' +
          String(currentVersion + 1) +
          '. Run adguard-agent delete-data to reset the profile.',
      );
    }
    const nextVersion = currentVersion + 1;
    await migration({
      profileDir: options.profileDir,
      fromVersion: currentVersion,
      toVersion: nextVersion,
    });
    currentVersion = nextVersion;
  }
}

export function buildProfileMetadata(options: {
  workerVersion: string;
  extensionVersion: string;
  chromiumVersion: string;
  uid: number;
  gid: number;
  profileVersion?: number;
}): ProfileMetadata {
  return {
    profileVersion: options.profileVersion ?? CURRENT_PROFILE_VERSION,
    workerVersion: options.workerVersion,
    extensionVersion: options.extensionVersion,
    chromiumVersion: options.chromiumVersion,
    uid: options.uid,
    gid: options.gid,
  };
}

export function writeProfileMetadataAtomically(metaPath: string, metadata: ProfileMetadata): void {
  const directory = path.dirname(metaPath);
  const tempPath = path.join(
    directory,
    '.' + path.basename(metaPath) + '.tmp-' + String(process.pid) + '-' + randomUUID(),
  );
  let fileDescriptor: number | undefined;
  let renamed = false;
  try {
    fileDescriptor = fs.openSync(tempPath, 'wx', 0o644);
    fs.writeFileSync(fileDescriptor, JSON.stringify(metadata, null, 2) + '\n', 'utf8');
    fs.fsyncSync(fileDescriptor);
    fs.closeSync(fileDescriptor);
    fileDescriptor = undefined;
    fs.renameSync(tempPath, metaPath);
    renamed = true;
    const directoryDescriptor = fs.openSync(directory, 'r');
    try {
      fs.fsyncSync(directoryDescriptor);
    } finally {
      fs.closeSync(directoryDescriptor);
    }
  } catch (error) {
    if (fileDescriptor !== undefined) {
      try {
        fs.closeSync(fileDescriptor);
      } catch {
        // Ignore close errors while cleaning up.
      }
    }
    if (!renamed) {
      try {
        if (fs.existsSync(tempPath)) {
          fs.unlinkSync(tempPath);
        }
      } catch {
        // Ignore cleanup errors.
      }
    }
    throw error;
  }
}
