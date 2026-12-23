import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, type BrowserContext, type Page, type Worker } from 'patchright';
import { DEFAULT_EXTENSION_DIR, DEFAULT_PROFILE_DIR, PACKAGE_VERSION } from '../shared/types.js';
import {
  ExtensionAbortedError,
  ExtensionUnavailableError,
  openExtensionPopup,
  waitForAppInitialized,
} from './adguard/bridge.js';
import {
  buildProfileMetadata,
  checkProfileCompatibility,
  profileMetaPathFor,
  writeProfileMetadataAtomically,
  type ProfileMigration,
} from './profile.js';

export interface BrowserManagerOptions {
  profileDir?: string;
  extensionDir?: string;
  readinessTimeoutMs?: number;
  readinessPollIntervalMs?: number;
  getRecentLogs?: () => string[];
  log?: (message: string) => void;
  profileMetaPath?: string;
  profileMigrations?: Record<number, ProfileMigration>;
  runtimeUid?: number;
  runtimeGid?: number;
  workerVersion?: string;
  launchPersistentContext?: (
    userDataDir: string,
    options: {
      headless: boolean;
      channel: 'chromium';
      executablePath?: string;
      args: string[];
      handleSIGTERM: boolean;
      handleSIGINT: boolean;
      handleSIGHUP: boolean;
    },
  ) => Promise<BrowserContext>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface BrowserManager {
  ensureReady(options?: { signal?: AbortSignal }): Promise<BrowserContext>;
  getExtensionId(): string;
  close(): Promise<void>;
}

const EXTENSION_SERVICE_WORKER_URL = /^chrome-extension:\/\/([^/]+)\/pages\/background\.js$/;
const CHROME_COMPAT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36';

function customChromeExecutablePath(): string | undefined {
  const candidate = process.env.ADGUARD_CHROME_EXECUTABLE_PATH;
  return candidate !== undefined && candidate.length > 0 && existsSync(candidate)
    ? candidate
    : undefined;
}

function extensionIdForPath(extensionDir: string): string {
  const hash = createHash('sha256').update(extensionDir).digest('hex').slice(0, 32);
  return Array.from(hash, (character) => String.fromCharCode(97 + parseInt(character, 16))).join(
    '',
  );
}

function prepareExtensionProfile(profileDir: string, extensionDir: string): void {
  try {
    const preferencesDir = path.join(profileDir, 'Default');
    const preferencesPath = path.join(preferencesDir, 'Preferences');
    mkdirSync(preferencesDir, { recursive: true, mode: 0o700 });
    let preferences: Record<string, unknown> = {};
    if (existsSync(preferencesPath)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(preferencesPath, 'utf8'));
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          preferences = parsed as Record<string, unknown>;
        }
      } catch {
        preferences = {};
      }
    }
    const extensions =
      typeof preferences.extensions === 'object' &&
      preferences.extensions !== null &&
      !Array.isArray(preferences.extensions)
        ? (preferences.extensions as Record<string, unknown>)
        : {};
    const settings =
      typeof extensions.settings === 'object' &&
      extensions.settings !== null &&
      !Array.isArray(extensions.settings)
        ? (extensions.settings as Record<string, unknown>)
        : {};
    const extensionId = extensionIdForPath(extensionDir);
    const current =
      typeof settings[extensionId] === 'object' &&
      settings[extensionId] !== null &&
      !Array.isArray(settings[extensionId])
        ? (settings[extensionId] as Record<string, unknown>)
        : {};
    settings[extensionId] = { ...current, user_scripts_enabled: true };
    extensions.settings = settings;
    preferences.extensions = extensions;
    writeFileSync(preferencesPath, JSON.stringify(preferences));
  } catch {
    // Profile preferences are best-effort; browser launch will surface fatal profile errors.
  }
}

function extensionIdFromUrl(url: string): string | undefined {
  const match = EXTENSION_SERVICE_WORKER_URL.exec(url);
  return match?.[1];
}

function formatLogs(getRecentLogs?: () => string[]): string {
  const lines = getRecentLogs?.() ?? [];
  return lines.length > 0 ? lines.join('\n') : '(no worker logs)';
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(new ExtensionAbortedError('AdGuard readiness was aborted'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      reject(new ExtensionAbortedError('AdGuard readiness was aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function readExtensionVersion(popup: Page): Promise<string> {
  try {
    const version = await popup.evaluate(
      () => {
        const candidate = (
          globalThis as unknown as {
            chrome?: { runtime?: { getManifest?: () => { version?: unknown } } };
          }
        ).chrome;
        return candidate?.runtime?.getManifest?.()?.version;
      },
      undefined,
      { isolatedContext: false },
    );
    if (typeof version === 'string' && version.length > 0) {
      return version;
    }
  } catch {
    // Fall back to a placeholder when the manifest is unavailable.
  }
  return 'unknown';
}

function readChromiumVersion(context: BrowserContext): string {
  try {
    const version = context.browser?.()?.version?.();
    if (typeof version === 'string' && version.length > 0) {
      return version;
    }
  } catch {
    // Fall back to a placeholder when the browser version is unavailable.
  }
  return 'unknown';
}

interface StartupState {
  promise: Promise<BrowserContext>;
  controller: AbortController;
  waiters: number;
  settled: boolean;
}

export function createBrowserManager(options: BrowserManagerOptions = {}): BrowserManager {
  const profileDir = options.profileDir ?? process.env.ADGUARD_PROFILE_DIR ?? DEFAULT_PROFILE_DIR;
  const extensionDir = options.extensionDir ?? DEFAULT_EXTENSION_DIR;
  const readinessTimeoutMs = options.readinessTimeoutMs ?? 60_000;
  const readinessPollIntervalMs = options.readinessPollIntervalMs ?? 500;
  const getRecentLogs = options.getRecentLogs ?? (() => []);
  const log = options.log ?? (() => undefined);
  const profileMetaPath = options.profileMetaPath ?? profileMetaPathFor(profileDir);
  const profileMigrations = options.profileMigrations ?? {};
  const runtimeUid =
    options.runtimeUid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
  const runtimeGid =
    options.runtimeGid ?? (typeof process.getgid === 'function' ? process.getgid() : -1);
  const workerVersion = options.workerVersion ?? PACKAGE_VERSION;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const launch =
    options.launchPersistentContext ??
    ((
      userDataDir: string,
      launchOptions: {
        headless: boolean;
        channel: 'chromium';
        executablePath?: string;
        args: string[];
        handleSIGTERM: boolean;
        handleSIGINT: boolean;
        handleSIGHUP: boolean;
      },
    ) => {
      prepareExtensionProfile(userDataDir, extensionDir);
      const executablePath = customChromeExecutablePath();
      return chromium.launchPersistentContext(userDataDir, {
        ...launchOptions,
        ...(executablePath !== undefined ? { executablePath } : {}),
        args: [...launchOptions.args, '--user-agent=' + CHROME_COMPAT_USER_AGENT],
      });
    });

  let context: BrowserContext | undefined;
  let extensionId: string | undefined;
  let startup: StartupState | undefined;

  const findExtensionId = async (
    launched: BrowserContext,
    deadline: number,
    signal: AbortSignal,
  ): Promise<string> => {
    for (const worker of launched.serviceWorkers()) {
      const id = extensionIdFromUrl(worker.url());
      if (id) {
        return id;
      }
    }
    for (;;) {
      if (signal.aborted) {
        throw new ExtensionAbortedError('AdGuard readiness was aborted');
      }
      const remaining = deadline - now();
      if (remaining <= 0) {
        break;
      }
      let worker: Worker;
      try {
        worker = await raceWithAbort(
          launched.waitForEvent('serviceworker', { timeout: remaining }),
          signal,
        );
      } catch (error) {
        if (error instanceof ExtensionAbortedError || signal.aborted) {
          throw new ExtensionAbortedError('AdGuard readiness was aborted');
        }
        break;
      }
      const id = extensionIdFromUrl(worker.url());
      if (id) {
        return id;
      }
    }
    throw new ExtensionUnavailableError(
      'AdGuard extension service worker was not found',
      formatLogs(getRecentLogs),
    );
  };

  const start = async (
    signal: AbortSignal,
  ): Promise<{ context: BrowserContext; extensionId: string; isClosed: () => boolean }> => {
    let launched: BrowserContext | undefined;
    let popup: Page | undefined;
    let launchedClosed = false;
    const assertLaunchedOpen = (): void => {
      if (launchedClosed) {
        throw new Error('Chromium context closed during startup');
      }
    };
    try {
      if (profileMetaPath) {
        await checkProfileCompatibility({
          profileDir,
          metaPath: profileMetaPath,
          uid: runtimeUid,
          gid: runtimeGid,
          migrations: profileMigrations,
        });
        if (signal.aborted) {
          throw new ExtensionAbortedError('AdGuard readiness was aborted');
        }
      }
      log('AdGuard Agent worker: launching Chromium');
      const executablePath = customChromeExecutablePath();
      launched = await launch(profileDir, {
        headless: true,
        channel: 'chromium',
        ...(executablePath !== undefined ? { executablePath } : {}),
        args: [
          '--disable-extensions-except=' + extensionDir,
          '--load-extension=' + extensionDir,
          '--disable-dev-shm-usage',
        ],
        handleSIGTERM: false,
        handleSIGINT: false,
        handleSIGHUP: false,
      });
      const startedContext = launched;
      startedContext.on('close', () => {
        launchedClosed = true;
        if (context === startedContext) {
          context = undefined;
          extensionId = undefined;
        }
      });
      assertLaunchedOpen();
      if (signal.aborted) {
        throw new ExtensionAbortedError('AdGuard readiness was aborted');
      }
      const deadline = now() + readinessTimeoutMs;
      const foundExtensionId = await findExtensionId(launched, deadline, signal);
      assertLaunchedOpen();
      if (signal.aborted) {
        throw new ExtensionAbortedError('AdGuard readiness was aborted');
      }
      popup = await openExtensionPopup(launched, foundExtensionId);
      assertLaunchedOpen();
      await waitForAppInitialized(popup, {
        timeoutMs: Math.max(1, deadline - now()),
        pollIntervalMs: readinessPollIntervalMs,
        getRecentLogs,
        sleep,
        now,
        signal,
      });
      assertLaunchedOpen();
      if (signal.aborted) {
        throw new ExtensionAbortedError('AdGuard readiness was aborted');
      }
      log('AdGuard Agent worker: browser ready');
      if (profileMetaPath) {
        const extensionVersion = await readExtensionVersion(popup);
        assertLaunchedOpen();
        const chromiumVersion = readChromiumVersion(launched);
        assertLaunchedOpen();
        if (signal.aborted) {
          throw new ExtensionAbortedError('AdGuard readiness was aborted');
        }
        try {
          writeProfileMetadataAtomically(
            profileMetaPath,
            buildProfileMetadata({
              workerVersion,
              extensionVersion,
              chromiumVersion,
              uid: runtimeUid,
              gid: runtimeGid,
            }),
          );
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error('Failed to write persistent profile metadata: ' + message, {
            cause: error,
          });
        }
      }
      assertLaunchedOpen();
      if (signal.aborted) {
        throw new ExtensionAbortedError('AdGuard readiness was aborted');
      }
      return {
        context: launched,
        extensionId: foundExtensionId,
        isClosed: () => launchedClosed,
      };
    } catch (error) {
      log(
        'AdGuard Agent worker: browser startup failed: ' +
          (error instanceof Error ? error.message : String(error)),
      );
      if (popup) {
        await popup.close().catch(() => undefined);
        popup = undefined;
      }
      if (launched) {
        await launched.close().catch(() => undefined);
      }
      if (signal.aborted && !(error instanceof ExtensionAbortedError)) {
        throw new ExtensionAbortedError('AdGuard readiness was aborted');
      }
      throw error;
    } finally {
      if (popup) {
        await popup.close().catch(() => undefined);
      }
    }
  };

  const ensureReady = (ensureOptions: { signal?: AbortSignal } = {}): Promise<BrowserContext> => {
    const signal = ensureOptions.signal;
    if (signal?.aborted) {
      return Promise.reject(new ExtensionAbortedError('AdGuard readiness was aborted'));
    }
    if (context) {
      return Promise.resolve(context);
    }
    if (startup && startup.controller.signal.aborted) {
      const cleanup = startup.promise;
      return cleanup
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => {
          if (signal?.aborted) {
            throw new ExtensionAbortedError('AdGuard readiness was aborted');
          }
          return ensureReady(ensureOptions);
        });
    }
    if (!startup) {
      const controller = new AbortController();
      const raw = start(controller.signal).then(async (result) => {
        if (controller.signal.aborted) {
          await result.context.close().catch(() => undefined);
          throw new ExtensionAbortedError('AdGuard readiness was aborted');
        }
        if (result.isClosed()) {
          await result.context.close().catch(() => undefined);
          throw new Error('Chromium context closed during startup');
        }
        context = result.context;
        extensionId = result.extensionId;
        return result.context;
      });
      const state = {
        promise: undefined as unknown as Promise<BrowserContext>,
        controller,
        waiters: 0,
        settled: false,
      };
      const tracked = raw.finally(() => {
        state.settled = true;
        if (startup === state) {
          startup = undefined;
        }
      });
      void tracked.catch(() => undefined);
      state.promise = tracked;
      startup = state;
    }
    const state = startup;
    state.waiters += 1;
    return new Promise<BrowserContext>((resolve, reject) => {
      let done = false;
      const cleanup = (): void => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };
      const onAbort = (): void => {
        if (done) {
          return;
        }
        done = true;
        cleanup();
        state.waiters -= 1;
        reject(new ExtensionAbortedError('AdGuard readiness was aborted'));
        if (state.waiters <= 0 && !state.settled && !state.controller.signal.aborted) {
          state.controller.abort();
        }
      };
      const finish = (callback: () => void): void => {
        if (done) {
          return;
        }
        done = true;
        cleanup();
        state.waiters -= 1;
        callback();
      };
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      state.promise.then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    });
  };

  return {
    ensureReady,

    getExtensionId(): string {
      if (!extensionId) {
        throw new Error('Browser is not ready');
      }
      return extensionId;
    },

    async close(): Promise<void> {
      const state = startup;
      if (state && !state.controller.signal.aborted) {
        state.controller.abort();
      }
      const current = context;
      context = undefined;
      extensionId = undefined;
      if (current) {
        await current.close().catch(() => undefined);
      }
      if (state) {
        await state.promise.catch(() => undefined);
      }
    },
  };
}
