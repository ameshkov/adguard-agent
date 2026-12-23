import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  buildContainerLabels,
  containerNameFor,
  volumeNameFor,
} from '../../../src/host/session.js';
import { waitForWorkerHealth } from '../../../src/host/worker-client.js';
import { API_PROTOCOL, PACKAGE_VERSION } from '../../../src/shared/types.js';
import { readContainerHostPort, readContainerToken, removeContainer } from './docker.js';
import { bridgePublishedPort, createDockerBridgeEnv } from './mcp-host.js';

const execFileAsync = promisify(execFile);
const HARNESS_IMAGE = 'adguard-agent-browser:latest';
const FRONT_PORT = 8765;
const INTERNAL_PORT = 8766;

export interface RealExtensionWorkerHandle {
  containerId: string;
  token: string;
  hostPort: number;
  readExtensionStorage(keys?: string[] | null): Promise<Record<string, unknown>>;
  writeExtensionStorage(values: Record<string, unknown>): Promise<void>;
  sendExtensionControl(type: string, data?: unknown): Promise<unknown>;
  readPersistedUserRules(): Promise<string>;
  getLocale(): Promise<{ uiLanguage: string; languages: string[] }>;
}

export type FaultWorkerMode =
  | 'durability-timeout'
  | 'custom-filter-message-timeout'
  | 'group-compensation-reject'
  | 'group-compensation-timeout';

export interface FaultWorkerState {
  storage: Record<string, unknown>;
  callLog: string[];
  counts: {
    toolCalls: Record<string, number>;
    extensionMessages: Record<string, number>;
  };
}

export interface FaultWorkerHandle {
  containerId: string;
  token: string;
  hostPort: number;
  callLog(): Promise<string[]>;
  readFaultState(): Promise<FaultWorkerState>;
  releaseDelayedCommit(): Promise<void>;
}

export interface LifecycleWorkerHandle {
  containerId: string;
  token: string;
  hostPort: number;
  sessionCount(): Promise<number>;
  toolCallCount(name: string): Promise<number>;
  runtimeDirs(): Promise<{
    home: string;
    cache: string;
    homeMode: number;
    cacheMode: number;
  }>;
}

interface HarnessContainer {
  containerId: string;
  token: string;
  hostPort: number;
}

interface StartHarnessContainerOptions {
  workspace: string;
  sessionName: string;
  addHosts?: string[];
  script: string;
  skipHealthWait?: boolean;
}

async function startHarnessContainer(
  options: StartHarnessContainerOptions,
): Promise<HarnessContainer> {
  const workspace = realpathSync(options.workspace);
  writeFileSync(path.join(workspace, 'worker-harness.mjs'), options.script);
  const uid = typeof process.getuid === 'function' ? process.getuid() : -1;
  const gid = typeof process.getgid === 'function' ? process.getgid() : -1;
  if (uid <= 0 || gid < 0) {
    throw new Error('Unable to determine non-root host UID/GID for harness container');
  }
  const token = randomBytes(32).toString('hex');
  const containerName = containerNameFor(workspace, options.sessionName);
  const labels = buildContainerLabels({
    sessionName: options.sessionName,
    workspace,
    imageRef: HARNESS_IMAGE,
    persistent: false,
    uid,
    gid,
  });
  const args = ['run', '--rm', '-d', '--name', containerName];
  for (const [key, value] of Object.entries(labels)) {
    args.push('--label', key + '=' + value);
  }
  args.push('--user', String(uid) + ':' + String(gid));
  args.push('-e', 'HOME=/tmp/adguard-agent-home');
  args.push('-p', '127.0.0.1::' + String(FRONT_PORT));
  args.push('-v', workspace + ':/work');
  for (const hostEntry of options.addHosts ?? []) {
    args.push('--add-host', hostEntry);
  }
  args.push('-e', 'ADGUARD_WORKER_TOKEN');
  args.push(HARNESS_IMAGE, 'node', '/work/worker-harness.mjs');
  const env = createDockerBridgeEnv({ ...process.env, ADGUARD_WORKER_TOKEN: token });
  const { stdout } = await execFileAsync('docker', args, { env });
  const containerId = stdout.trim();
  if (containerId.length === 0) {
    throw new Error('docker run returned an empty harness container id');
  }
  try {
    const hostPort = await readContainerHostPort(containerId);
    const containerToken = await readContainerToken(containerId);
    await bridgePublishedPort(hostPort);
    if (options.skipHealthWait !== true) {
      await waitForWorkerHealth({
        hostPort,
        token: containerToken,
        timeoutMs: 60_000,
        attemptTimeoutMs: 2_000,
        intervalMs: 250,
      });
    }
    return { containerId, token: containerToken, hostPort };
  } catch (error) {
    await removeContainer(containerId);
    throw error;
  }
}

async function harnessRequest<T>(
  handle: { hostPort: number; token: string },
  pathname: string,
  init: RequestInit = {},
): Promise<T> {
  const headers: Record<string, string> = {
    Authorization: 'Bearer ' + handle.token,
    ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' }),
  };
  const response = await fetch('http://127.0.0.1:' + String(handle.hostPort) + pathname, {
    ...init,
    headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      'Harness request ' + pathname + ' failed with HTTP ' + String(response.status) + ': ' + text,
    );
  }
  return (text.length > 0 ? JSON.parse(text) : undefined) as T;
}

function realHarnessScript(): string {
  return `import http from 'node:http';
import {
  prepareRuntimeDirs,
  createLogBuffer,
  createWorkerToolCore,
  createWorkerHttpServer,
} from '/app/dist/worker/main.js';
import { createBrowserManager } from '/app/dist/worker/browser.js';
import {
  openExtensionPopup,
  sendExtensionMessage,
  waitForAppInitialized,
} from '/app/dist/worker/adguard/bridge.js';

const token = process.env.ADGUARD_WORKER_TOKEN;
if (!token) {
  throw new Error('ADGUARD_WORKER_TOKEN is required');
}
const INTERNAL_PORT = ${INTERNAL_PORT};
const FRONT_PORT = ${FRONT_PORT};

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const text = JSON.stringify(body === undefined ? null : body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isAuthorized(req) {
  return req.headers.authorization === 'Bearer ' + token;
}

function proxyRequest(req, res) {
  const upstream = http.request(
    {
      host: '127.0.0.1',
      port: INTERNAL_PORT,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: '127.0.0.1:' + String(INTERNAL_PORT) },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
    }
    res.end(String(error));
  });
  req.on('aborted', () => upstream.destroy());
  res.on('close', () => {
    if (!res.writableEnded) {
      upstream.destroy();
    }
  });
  req.pipe(upstream);
}

prepareRuntimeDirs();
const profileDir = process.env.ADGUARD_PROFILE_DIR || '/tmp/profile';
const logs = createLogBuffer();
const browserManager = createBrowserManager({
  profileDir,
  getRecentLogs: () => logs.recent(),
  log: (message) => logs.log(message),
});
const toolCore = createWorkerToolCore({
  browserManager,
  workspaceDir: '/work',
  getRecentLogs: () => logs.recent(),
});
const workerServer = createWorkerHttpServer({ token, toolCore });
await new Promise((resolve, reject) => {
  const onError = (error) => reject(error);
  workerServer.once('error', onError);
  workerServer.listen(INTERNAL_PORT, '127.0.0.1', () => {
    workerServer.off('error', onError);
    logs.log('AdGuard Agent worker listening on 127.0.0.1:' + String(INTERNAL_PORT));
    resolve();
  });
});

async function withPopup(operation) {
  const context = await browserManager.ensureReady();
  const page = await openExtensionPopup(context, browserManager.getExtensionId());
  try {
    return await operation(page);
  } finally {
    await page.close().catch(() => undefined);
  }
}

const frontServer = http.createServer((req, res) => {
  void (async () => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = requestUrl.pathname;
    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (pathname === '/health' || pathname === '/mcp') {
      proxyRequest(req, res);
      return;
    }
    if (pathname === '/__test/storage') {
      if (req.method === 'GET') {
        const rawKeys = requestUrl.searchParams.get('keys');
        const keys = rawKeys === null ? null : JSON.parse(rawKeys);
        const result = await withPopup((page) =>
          page.evaluate(
            (requestedKeys) => {
              const local = globalThis.chrome?.storage?.local;
              if (!local || typeof local.get !== 'function') {
                return Promise.reject(new Error('chrome.storage.local.get is unavailable'));
              }
              return Promise.resolve(local.get(requestedKeys));
            },
            keys,
            { isolatedContext: false },
          ),
        );
        sendJson(
          res,
          200,
          typeof result === 'object' && result !== null && !Array.isArray(result) ? result : {},
        );
        return;
      }
      if (req.method === 'POST' || req.method === 'PUT') {
        const body = JSON.parse(await readBody(req));
        const values =
          body && typeof body === 'object' && body.values && typeof body.values === 'object'
            ? body.values
            : body;
        await withPopup((page) =>
          page.evaluate(
            (toWrite) => {
              const local = globalThis.chrome?.storage?.local;
              if (!local || typeof local.set !== 'function') {
                return Promise.reject(new Error('chrome.storage.local.set is unavailable'));
              }
              return Promise.resolve(local.set(toWrite));
            },
            values,
            { isolatedContext: false },
          ),
        );
        sendJson(res, 200, { ok: true });
        return;
      }
      sendJson(res, 405, { error: 'Method not allowed' });
      return;
    }
    if (pathname === '/__test/extension-message') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const body = JSON.parse(await readBody(req));
      const result = await withPopup(async (page) => {
        await waitForAppInitialized(page, { timeoutMs: 60000 });
        return await sendExtensionMessage(page, body.type, body.data);
      });
      sendJson(res, 200, result === undefined ? null : result);
      return;
    }
    if (pathname === '/__test/user-rules') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const result = await withPopup(async (page) => {
        await waitForAppInitialized(page, { timeoutMs: 60000 });
        return await sendExtensionMessage(page, 'getUserRules');
      });
      sendJson(res, 200, result || {});
      return;
    }
    if (pathname === '/__test/locale') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const result = await withPopup((page) =>
        page.evaluate(
          () => {
            const chromeApi = globalThis.chrome;
            const uiLanguage =
              typeof chromeApi?.i18n?.getUILanguage === 'function'
                ? chromeApi.i18n.getUILanguage()
                : '';
            const nav = globalThis.navigator;
            const raw = nav?.languages ?? [nav?.language];
            const languages = Array.from(raw ?? []).filter((value) => typeof value === 'string');
            return {
              uiLanguage: typeof uiLanguage === 'string' ? uiLanguage : '',
              languages,
            };
          },
          undefined,
          { isolatedContext: false },
        ),
      );
      sendJson(res, 200, result || { uiLanguage: '', languages: [] });
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  })().catch((error) => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
});
await new Promise((resolve, reject) => {
  const onError = (error) => reject(error);
  frontServer.once('error', onError);
  frontServer.listen(FRONT_PORT, '0.0.0.0', () => {
    frontServer.off('error', onError);
    resolve();
  });
});
`;
}

function faultHarnessScript(mode: FaultWorkerMode): string {
  return `import http from 'node:http';
import {
  prepareRuntimeDirs,
  createWorkerToolCore,
  createWorkerHttpServer,
} from '/app/dist/worker/main.js';
import {
  ExtensionAbortedError,
  ExtensionRejectedError,
  ExtensionTimeoutError,
} from '/app/dist/worker/adguard/bridge.js';

const MODE = ${JSON.stringify(mode)};
const token = process.env.ADGUARD_WORKER_TOKEN;
if (!token) {
  throw new Error('ADGUARD_WORKER_TOKEN is required');
}
const INTERNAL_PORT = ${INTERNAL_PORT};
const FRONT_PORT = ${FRONT_PORT};

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const text = JSON.stringify(body === undefined ? null : body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(text);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isAuthorized(req) {
  return req.headers.authorization === 'Bearer ' + token;
}

function proxyRequest(req, res) {
  const upstream = http.request(
    {
      host: '127.0.0.1',
      port: INTERNAL_PORT,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: '127.0.0.1:' + String(INTERNAL_PORT) },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
    }
    res.end(String(error));
  });
  req.on('aborted', () => upstream.destroy());
  res.on('close', () => {
    if (!res.writableEnded) {
      upstream.destroy();
    }
  });
  req.pipe(upstream);
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function initialStorage() {
  const settings = {};
  if (MODE === 'durability-timeout') {
    settings['disable-show-page-statistic'] = false;
    settings['filters-state'] = '{}';
    settings['groups-state'] = '{}';
    settings['custom-filters'] = '[]';
    settings['filters-metadata'] = JSON.stringify({ filters: [], groups: [], tags: [] });
  } else if (MODE === 'custom-filter-message-timeout') {
    settings['custom-filters'] = '[]';
    settings['filters-state'] = '{}';
    settings['groups-state'] = '{}';
    settings['filters-metadata'] = JSON.stringify({ filters: [], groups: [], tags: [] });
    settings['allowlist-domains'] = '[]';
    settings['block-list-domains'] = '[]';
    settings['default-allowlist-mode'] = true;
  } else {
    settings['filters-state'] = JSON.stringify({
      1: { enabled: false, installed: true, loaded: true, disabledAsUnused: false },
    });
    settings['groups-state'] = JSON.stringify({ 1: { enabled: false, touched: true } });
    settings['custom-filters'] = '[]';
    settings['filters-metadata'] = JSON.stringify({
      filters: [
        {
          filterId: 1,
          name: 'Test Filter',
          groupId: 1,
          enabled: false,
          installed: true,
          loaded: true,
          disabledAsUnused: false,
          languages: [],
        },
      ],
      groups: [
        {
          groupId: 1,
          groupName: 'Test Group',
          groupDescription: '',
          displayNumber: 0,
          enabled: false,
          touched: true,
          filters: [],
        },
      ],
      tags: [],
    });
  }
  return { 'adguard-settings': settings };
}

const storage = initialStorage();
const counts = { toolCalls: {}, extensionMessages: {} };
const callLog = [];
const INTERNAL_KEYS = new Set([
  'filters-state',
  'groups-state',
  'custom-filters',
  'filters-metadata',
  'allowlist-domains',
  'block-list-domains',
]);

function getSettings() {
  if (
    typeof storage['adguard-settings'] !== 'object' ||
    storage['adguard-settings'] === null ||
    Array.isArray(storage['adguard-settings'])
  ) {
    storage['adguard-settings'] = {};
  }
  return storage['adguard-settings'];
}

function parseField(name, fallback) {
  const raw = getSettings()[name];
  if (typeof raw !== 'string') {
    return clone(fallback);
  }
  try {
    return JSON.parse(raw);
  } catch {
    return clone(fallback);
  }
}

function writeField(name, value) {
  getSettings()[name] = JSON.stringify(value);
}

function buildOptionsData() {
  const settings = getSettings();
  const metadata = parseField('filters-metadata', { filters: [], groups: [], tags: [] });
  const filterStates = parseField('filters-state', {});
  const groupStates = parseField('groups-state', {});
  const customFilters = parseField('custom-filters', []);
  const baseFilters = Array.isArray(metadata.filters) ? metadata.filters : [];
  const filters = baseFilters.map((entry) => {
    const state = filterStates[String(entry.filterId)] || {};
    return {
      ...entry,
      enabled: typeof state.enabled === 'boolean' ? state.enabled : entry.enabled === true,
      installed:
        typeof state.installed === 'boolean' ? state.installed : entry.installed === true,
      loaded: typeof state.loaded === 'boolean' ? state.loaded : entry.loaded === true,
      disabledAsUnused:
        typeof state.disabledAsUnused === 'boolean'
          ? state.disabledAsUnused
          : entry.disabledAsUnused === true,
      languages: Array.isArray(entry.languages) ? entry.languages : [],
    };
  });
  for (const custom of Array.isArray(customFilters) ? customFilters : []) {
    if (filters.some((entry) => entry.filterId === custom.filterId)) {
      continue;
    }
    const state = filterStates[String(custom.filterId)] || {};
    filters.push({
      ...custom,
      languages: [],
      enabled: state.enabled === true,
      installed: state.installed !== false,
      loaded: state.loaded !== false,
      disabledAsUnused: state.disabledAsUnused === true,
    });
  }
  const baseGroups = Array.isArray(metadata.groups) ? metadata.groups : [];
  const categories = baseGroups.map((group) => {
    const state = groupStates[String(group.groupId)] || {};
    return {
      ...group,
      enabled: typeof state.enabled === 'boolean' ? state.enabled : group.enabled === true,
      touched: typeof state.touched === 'boolean' ? state.touched : group.touched === true,
      filters: filters.filter((entry) => entry.groupId === group.groupId),
    };
  });
  const values = {};
  for (const [key, value] of Object.entries(settings)) {
    if (!INTERNAL_KEYS.has(key) && ['boolean', 'number', 'string'].includes(typeof value)) {
      values[key] = value;
    }
  }
  return {
    appVersion: '5.6.3',
    settings: { values, names: {}, defaultValues: {} },
    filtersInfo: { rulesCount: 0 },
    filtersMetadata: { filters, categories },
  };
}

function setGroupState(groupId, enabled, touched) {
  const states = parseField('groups-state', {});
  const current = states[String(groupId)] || {};
  states[String(groupId)] = { ...current, enabled, touched };
  writeField('groups-state', states);
}

function setFilterState(filterId, enabled) {
  const states = parseField('filters-state', {});
  const current = states[String(filterId)] || {
    enabled: false,
    installed: true,
    loaded: true,
    disabledAsUnused: false,
  };
  states[String(filterId)] = { ...current, enabled };
  writeField('filters-state', states);
}

let delayedCustom = null;

async function handleMessage(type, data) {
  if (type === 'getIsAppInitialized') {
    return true;
  }
  if (type === 'getOptionsData') {
    return buildOptionsData();
  }
  if (type === 'getUserRules') {
    return { content: '' };
  }
  if (type === 'getAllowlistDomains') {
    return { content: '' };
  }
  if (MODE === 'durability-timeout') {
    if (type === 'changeUserSetting') {
      return true;
    }
    return true;
  }
  if (MODE === 'custom-filter-message-timeout') {
    if (type === 'subscribeToCustomFilter') {
      const filter = data && typeof data === 'object' ? data.filter || {} : {};
      return await new Promise((resolve) => {
        delayedCustom = {
          filter: {
            customUrl: typeof filter.customUrl === 'string' ? filter.customUrl : '',
            name: typeof filter.name === 'string' ? filter.name : '',
            trusted: filter.trusted === true,
          },
          resolve,
          released: false,
        };
      });
    }
    return true;
  }
  if (type === 'enableFiltersGroup') {
    const groupId = data && typeof data === 'object' ? data.groupId : 1;
    setGroupState(groupId, true, true);
    return true;
  }
  if (type === 'disableFiltersGroup') {
    const groupId = data && typeof data === 'object' ? data.groupId : 1;
    setGroupState(groupId, false, true);
    return true;
  }
  if (type === 'disableFilter') {
    const filterId = data && typeof data === 'object' ? data.filterId : 1;
    setFilterState(filterId, false);
    return true;
  }
  if (type === 'addAndEnableFilter') {
    if (MODE === 'group-compensation-reject') {
      throw new ExtensionRejectedError('engine update failed');
    }
    return await new Promise(() => {});
  }
  return true;
}

function releaseDelayedCommit() {
  if (MODE !== 'custom-filter-message-timeout' || !delayedCustom || delayedCustom.released) {
    return;
  }
  delayedCustom.released = true;
  const { filter, resolve } = delayedCustom;
  const filterId = 1000;
  const metadataEntry = {
    filterId,
    displayNumber: 0,
    groupId: 7,
    name: filter.name.length > 0 ? filter.name : 'Fixture Filter',
    description: '',
    homepage: '',
    version: '1.0',
    checksum: null,
    tags: [0],
    customUrl: filter.customUrl,
    trusted: filter.trusted === true,
    expires: 0,
    timeUpdated: Date.now(),
  };
  const customList = parseField('custom-filters', []);
  customList.push(metadataEntry);
  writeField('custom-filters', customList);
  const filterStates = parseField('filters-state', {});
  filterStates[String(filterId)] = {
    enabled: true,
    installed: true,
    loaded: true,
    disabledAsUnused: false,
  };
  writeField('filters-state', filterStates);
  setGroupState(7, true, true);
  const metadata = parseField('filters-metadata', { filters: [], groups: [], tags: [] });
  metadata.filters.push({
    filterId,
    name: metadataEntry.name,
    groupId: 7,
    enabled: true,
    installed: true,
    loaded: true,
    disabledAsUnused: false,
    languages: [],
    customUrl: metadataEntry.customUrl,
    trusted: metadataEntry.trusted,
    displayNumber: 0,
    description: '',
    homepage: '',
    version: '1.0',
    checksum: null,
    tags: [0],
    expires: 0,
    timeUpdated: metadataEntry.timeUpdated,
  });
  metadata.groups.push({
    groupId: 7,
    groupName: 'Custom filters',
    groupDescription: '',
    displayNumber: 0,
    enabled: true,
    touched: true,
    filters: [],
  });
  writeField('filters-metadata', metadata);
  resolve(metadataEntry);
}

function readStorage(keys) {
  if (keys === null || keys === undefined) {
    return clone(storage);
  }
  const requested = Array.isArray(keys) ? keys : [keys];
  const output = {};
  for (const key of requested) {
    if (Object.prototype.hasOwnProperty.call(storage, key)) {
      output[key] = clone(storage[key]);
    }
  }
  return output;
}

function sendMessage(type, data, options = {}) {
  counts.extensionMessages[type] = (counts.extensionMessages[type] || 0) + 1;
  callLog.push('extension:' + type);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timeoutMs = options.timeoutMs ?? 15000;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(
        new ExtensionTimeoutError(
          'AdGuard extension message ' +
            type +
            ' timed out after ' +
            timeoutMs +
            ' ms',
        ),
      );
    }, timeoutMs);
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new ExtensionAbortedError('AdGuard extension message ' + type + ' was aborted'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (options.signal) {
        options.signal.removeEventListener('abort', onAbort);
      }
    };
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
    Promise.resolve()
      .then(() => handleMessage(type, data))
      .then(
        (value) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          resolve(value);
        },
        (error) => {
          if (settled) {
            return;
          }
          settled = true;
          cleanup();
          reject(error);
        },
      );
  });
}

const fakePage = {
  send: sendMessage,
  readStorage,
  getLocale: async () => ({ uiLanguage: 'en-US', languages: ['en-US', 'en'] }),
  waitForAppInitialized: async () => undefined,
};
const fakeExtensionBridge = {
  async runOperation(operation) {
    return await operation(fakePage);
  },
};
const fakePlaywrightBridge = {
  async listTools() {
    return [];
  },
  async callTool() {
    return { content: [] };
  },
  async close() {},
};
const fakeBrowserManager = {
  async ensureReady() {
    return {};
  },
  getExtensionId() {
    return 'fake-extension';
  },
  async close() {},
};

prepareRuntimeDirs();
const baseToolCore = createWorkerToolCore({
  browserManager: fakeBrowserManager,
  workspaceDir: '/work',
  createExtensionBridge: () => fakeExtensionBridge,
  createPlaywrightBridge: async () => fakePlaywrightBridge,
});
const toolCore = {
  listTools: () => baseToolCore.listTools(),
  async callTool(name, args, options) {
    counts.toolCalls[name] = (counts.toolCalls[name] || 0) + 1;
    callLog.push('tool:' + name);
    return await baseToolCore.callTool(name, args, options);
  },
};
const workerServer = createWorkerHttpServer({ token, toolCore });
await new Promise((resolve, reject) => {
  const onError = (error) => reject(error);
  workerServer.once('error', onError);
  workerServer.listen(INTERNAL_PORT, '127.0.0.1', () => {
    workerServer.off('error', onError);
    resolve();
  });
});

const frontServer = http.createServer((req, res) => {
  void (async () => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = requestUrl.pathname;
    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (pathname === '/health' || pathname === '/mcp') {
      proxyRequest(req, res);
      return;
    }
    if (pathname === '/__test/state') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      sendJson(res, 200, {
        storage: clone(storage),
        callLog: [...callLog],
        counts: clone(counts),
      });
      return;
    }
    if (pathname === '/__test/call-log') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      sendJson(res, 200, [...callLog]);
      return;
    }
    if (pathname === '/__test/release') {
      if (req.method !== 'POST') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      releaseDelayedCommit();
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  })().catch((error) => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
});
await new Promise((resolve, reject) => {
  const onError = (error) => reject(error);
  frontServer.once('error', onError);
  frontServer.listen(FRONT_PORT, '0.0.0.0', () => {
    frontServer.off('error', onError);
    resolve();
  });
});
`;
}

export async function startRealExtensionWorker(options: {
  workspace: string;
  sessionName: string;
  addHosts?: string[];
}): Promise<RealExtensionWorkerHandle> {
  const container = await startHarnessContainer({
    workspace: options.workspace,
    sessionName: options.sessionName,
    addHosts: options.addHosts,
    script: realHarnessScript(),
  });
  return {
    ...container,
    async readExtensionStorage(keys?: string[] | null): Promise<Record<string, unknown>> {
      const query =
        keys === undefined || keys === null
          ? ''
          : '?keys=' + encodeURIComponent(JSON.stringify(keys));
      return await harnessRequest<Record<string, unknown>>(container, '/__test/storage' + query);
    },
    async writeExtensionStorage(values: Record<string, unknown>): Promise<void> {
      await harnessRequest(container, '/__test/storage', {
        method: 'POST',
        body: JSON.stringify({ values }),
      });
    },
    async sendExtensionControl(type: string, data?: unknown): Promise<unknown> {
      return await harnessRequest(container, '/__test/extension-message', {
        method: 'POST',
        body: JSON.stringify({ type, data }),
      });
    },
    async readPersistedUserRules(): Promise<string> {
      const response = await harnessRequest<{ content?: unknown }>(container, '/__test/user-rules');
      return typeof response?.content === 'string' ? response.content : '';
    },
    async getLocale(): Promise<{ uiLanguage: string; languages: string[] }> {
      return await harnessRequest<{ uiLanguage: string; languages: string[] }>(
        container,
        '/__test/locale',
      );
    },
  };
}

export async function startFaultWorkerContainer(options: {
  workspace: string;
  sessionName: string;
  mode: FaultWorkerMode;
}): Promise<FaultWorkerHandle> {
  const container = await startHarnessContainer({
    workspace: options.workspace,
    sessionName: options.sessionName,
    script: faultHarnessScript(options.mode),
  });
  return {
    ...container,
    async callLog(): Promise<string[]> {
      return await harnessRequest<string[]>(container, '/__test/call-log');
    },
    async readFaultState(): Promise<FaultWorkerState> {
      return await harnessRequest<FaultWorkerState>(container, '/__test/state');
    },
    async releaseDelayedCommit(): Promise<void> {
      await harnessRequest(container, '/__test/release', {
        method: 'POST',
        body: JSON.stringify({}),
      });
    },
  };
}
function lifecycleHarnessScript(options: {
  idleSessionTimeoutMs: number;
  idleReaperIntervalMs: number;
}): string {
  return `import http from 'node:http';
import { statSync } from 'node:fs';
import {
  prepareRuntimeDirs,
  createWorkerHttpServer,
} from '/app/dist/worker/main.js';

const token = process.env.ADGUARD_WORKER_TOKEN;
if (!token) {
  throw new Error('ADGUARD_WORKER_TOKEN is required');
}
prepareRuntimeDirs();
const INTERNAL_PORT = ${INTERNAL_PORT};
const FRONT_PORT = ${FRONT_PORT};

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const text = JSON.stringify(body === undefined ? null : body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(text);
}

function isAuthorized(req) {
  return req.headers.authorization === 'Bearer ' + token;
}

function proxyRequest(req, res) {
  const upstream = http.request(
    {
      host: '127.0.0.1',
      port: INTERNAL_PORT,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: '127.0.0.1:' + String(INTERNAL_PORT) },
    },
    (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    },
  );
  upstream.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
    }
    res.end(String(error));
  });
  req.on('aborted', () => upstream.destroy());
  res.on('close', () => {
    if (!res.writableEnded) {
      upstream.destroy();
    }
  });
  req.pipe(upstream);
}

const toolCalls = {};
const toolCore = {
  async listTools() {
    return [
      {
        name: 'adguard_status',
        description: 'Fake status',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
    ];
  },
  async callTool(name, args) {
    toolCalls[name] = (toolCalls[name] || 0) + 1;
    return {
      content: [{ type: 'text', text: JSON.stringify({ name, args: args ?? null }) }],
    };
  },
};
const workerServer = createWorkerHttpServer({
  token,
  toolCore,
  idleSessionTimeoutMs: ${options.idleSessionTimeoutMs},
  idleReaperIntervalMs: ${options.idleReaperIntervalMs},
});
await new Promise((resolve, reject) => {
  const onError = (error) => reject(error);
  workerServer.once('error', onError);
  workerServer.listen(INTERNAL_PORT, '127.0.0.1', () => {
    workerServer.off('error', onError);
    resolve();
  });
});

const frontServer = http.createServer((req, res) => {
  void (async () => {
    const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = requestUrl.pathname;
    if (!isAuthorized(req)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    if (pathname === '/health' || pathname === '/mcp') {
      proxyRequest(req, res);
      return;
    }
    if (pathname === '/__test/session-count') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      sendJson(res, 200, workerServer.sessionCount());
      return;
    }
    if (pathname === '/__test/tool-calls') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const name = requestUrl.searchParams.get('name') || '';
      sendJson(res, 200, toolCalls[name] || 0);
      return;
    }
    if (pathname === '/__test/runtime-dirs') {
      if (req.method !== 'GET') {
        sendJson(res, 405, { error: 'Method not allowed' });
        return;
      }
      const home = process.env.HOME;
      const cache = process.env.XDG_CACHE_HOME;
      sendJson(res, 200, {
        home,
        cache,
        homeMode: statSync(home).mode & 0o777,
        cacheMode: statSync(cache).mode & 0o777,
      });
      return;
    }
    sendJson(res, 404, { error: 'Not found' });
  })().catch((error) => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
});
await new Promise((resolve, reject) => {
  const onError = (error) => reject(error);
  frontServer.once('error', onError);
  frontServer.listen(FRONT_PORT, '0.0.0.0', () => {
    frontServer.off('error', onError);
    resolve();
  });
});
`;
}

function stuckClosingHarnessScript(): string {
  return `import http from 'node:http';
import { API_PROTOCOL, PACKAGE_VERSION } from '/app/dist/shared/types.js';

const token = process.env.ADGUARD_WORKER_TOKEN;
if (!token) {
  throw new Error('ADGUARD_WORKER_TOKEN is required');
}
const FRONT_PORT = ${FRONT_PORT};

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const text = JSON.stringify(body === undefined ? null : body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(text);
}

function isAuthorized(req) {
  return req.headers.authorization === 'Bearer ' + token;
}

process.on('SIGTERM', () => {});
process.on('SIGINT', () => {});

const frontServer = http.createServer((req, res) => {
  const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = requestUrl.pathname;
  if (!isAuthorized(req)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }
  if (pathname === '/health' && req.method === 'GET') {
    sendJson(res, 503, {
      ok: false,
      state: 'closing',
      protocol: API_PROTOCOL,
      workerVersion: PACKAGE_VERSION,
    });
    return;
  }
  sendJson(res, 404, { error: 'Not found' });
});
await new Promise((resolve, reject) => {
  const onError = (error) => reject(error);
  frontServer.once('error', onError);
  frontServer.listen(FRONT_PORT, '0.0.0.0', () => {
    frontServer.off('error', onError);
    resolve();
  });
});
`;
}

export async function startLifecycleWorkerContainer(options: {
  workspace: string;
  sessionName: string;
  idleSessionTimeoutMs: number;
  idleReaperIntervalMs: number;
}): Promise<LifecycleWorkerHandle> {
  const container = await startHarnessContainer({
    workspace: options.workspace,
    sessionName: options.sessionName,
    script: lifecycleHarnessScript({
      idleSessionTimeoutMs: options.idleSessionTimeoutMs,
      idleReaperIntervalMs: options.idleReaperIntervalMs,
    }),
  });
  return {
    ...container,
    async sessionCount(): Promise<number> {
      return await harnessRequest<number>(container, '/__test/session-count');
    },
    async toolCallCount(name: string): Promise<number> {
      return await harnessRequest<number>(
        container,
        '/__test/tool-calls?name=' + encodeURIComponent(name),
      );
    },
    async runtimeDirs(): Promise<{
      home: string;
      cache: string;
      homeMode: number;
      cacheMode: number;
    }> {
      return await harnessRequest<{
        home: string;
        cache: string;
        homeMode: number;
        cacheMode: number;
      }>(container, '/__test/runtime-dirs');
    },
  };
}

export async function startStuckClosingWorkerContainer(options: {
  workspace: string;
  sessionName: string;
}): Promise<{ containerId: string; token: string; hostPort: number }> {
  const container = await startHarnessContainer({
    workspace: options.workspace,
    sessionName: options.sessionName,
    script: stuckClosingHarnessScript(),
    skipHealthWait: true,
  });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const response = await fetch('http://127.0.0.1:' + String(container.hostPort) + '/health', {
          headers: { Authorization: 'Bearer ' + container.token },
        });
        if (response.status === 503) {
          const body = (await response.json()) as {
            ok?: unknown;
            state?: unknown;
            protocol?: unknown;
            workerVersion?: unknown;
          };
          if (
            body.ok === false &&
            body.state === 'closing' &&
            body.protocol === API_PROTOCOL &&
            body.workerVersion === PACKAGE_VERSION
          ) {
            return container;
          }
        } else {
          try {
            await response.body?.cancel();
          } catch {
            // Ignore body cancel failures.
          }
        }
      } catch {
        // Retry on the next attempt.
      }
      if (Date.now() >= deadline) {
        throw new Error('Stuck closing worker did not report closing health');
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (error) {
    await removeContainer(container.containerId);
    throw error;
  }
}

function healthMismatchHarnessScript(protocol: number, workerVersion: string): string {
  return `import http from 'node:http';

const token = process.env.ADGUARD_WORKER_TOKEN;
if (!token) {
  throw new Error('ADGUARD_WORKER_TOKEN is required');
}
const protocol = ${JSON.stringify(protocol)};
const workerVersion = ${JSON.stringify(workerVersion)};

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const text = JSON.stringify(body === undefined ? null : body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(text);
}

function isAuthorized(req) {
  return req.headers.authorization === 'Bearer ' + token;
}

const server = http.createServer((req, res) => {
  const requestUrl = new URL(req.url || '/', 'http://127.0.0.1');
  if (!isAuthorized(req)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }
  if (requestUrl.pathname === '/health' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, state: 'running', protocol, workerVersion });
    return;
  }
  sendJson(res, 404, { error: 'Not found' });
});
await new Promise((resolve, reject) => {
  const onError = (error) => reject(error);
  server.once('error', onError);
  server.listen(8765, '0.0.0.0', () => {
    server.off('error', onError);
    resolve();
  });
});
`;
}

export async function startHealthMismatchWorkerContainer(options: {
  workspace: string;
  sessionName: string;
  protocol?: number;
  workerVersion?: string;
}): Promise<{ containerId: string; token: string; hostPort: number }> {
  const protocol = options.protocol ?? API_PROTOCOL;
  const workerVersion = options.workerVersion ?? PACKAGE_VERSION;
  const container = await startHarnessContainer({
    workspace: options.workspace,
    sessionName: options.sessionName,
    script: healthMismatchHarnessScript(protocol, workerVersion),
    skipHealthWait: true,
  });
  try {
    const deadline = Date.now() + 30_000;
    for (;;) {
      try {
        const response = await fetch('http://127.0.0.1:' + String(container.hostPort) + '/health', {
          headers: { Authorization: 'Bearer ' + container.token },
        });
        if (response.status === 200) {
          const body = (await response.json()) as {
            ok?: unknown;
            state?: unknown;
            protocol?: unknown;
            workerVersion?: unknown;
          };
          if (
            body.ok === true &&
            body.state === 'running' &&
            body.protocol === protocol &&
            body.workerVersion === workerVersion
          ) {
            return container;
          }
        } else {
          try {
            await response.body?.cancel();
          } catch {
            // Ignore body cancel failures.
          }
        }
      } catch {
        // Retry on the next attempt.
      }
      if (Date.now() >= deadline) {
        throw new Error('Health mismatch worker did not report the expected health response');
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch (error) {
    await removeContainer(container.containerId);
    throw error;
  }
}

export async function startRawWorkerContainer(options: {
  workspace: string;
  sessionName: string;
  persistent: boolean;
  labelsUid: number;
  labelsGid: number;
  runtimeUid?: number;
  runtimeGid?: number;
  addHosts?: string[];
}): Promise<{ containerId: string; token: string; hostPort: number }> {
  const workspace = realpathSync(options.workspace);
  const token = randomBytes(32).toString('hex');
  const containerName = containerNameFor(workspace, options.sessionName);
  const volumeName = volumeNameFor(workspace, options.sessionName);
  const labels = buildContainerLabels({
    sessionName: options.sessionName,
    workspace,
    imageRef: HARNESS_IMAGE,
    persistent: options.persistent,
    uid: options.labelsUid,
    gid: options.labelsGid,
  });
  const runtimeUid = options.runtimeUid ?? options.labelsUid;
  const runtimeGid = options.runtimeGid ?? options.labelsGid;
  const args = ['run', '--rm', '-d', '--name', containerName];
  for (const [key, value] of Object.entries(labels)) {
    args.push('--label', key + '=' + value);
  }
  args.push('--user', String(runtimeUid) + ':' + String(runtimeGid));
  args.push('-e', 'HOME=/tmp/adguard-agent-home');
  args.push('-p', '127.0.0.1::' + String(FRONT_PORT));
  args.push('-v', workspace + ':/work');
  if (options.persistent) {
    args.push('-v', volumeName + ':/data');
    args.push('-e', 'ADGUARD_PROFILE_DIR=/data/profile');
  }
  for (const hostEntry of options.addHosts ?? []) {
    args.push('--add-host', hostEntry);
  }
  args.push('-e', 'ADGUARD_WORKER_TOKEN');
  args.push(HARNESS_IMAGE);
  const env = createDockerBridgeEnv({ ...process.env, ADGUARD_WORKER_TOKEN: token });
  const { stdout } = await execFileAsync('docker', args, { env });
  const containerId = stdout.trim();
  if (containerId.length === 0) {
    throw new Error('docker run returned an empty raw worker container id');
  }
  try {
    const hostPort = await readContainerHostPort(containerId);
    const containerToken = await readContainerToken(containerId);
    await bridgePublishedPort(hostPort);
    await waitForWorkerHealth({
      hostPort,
      token: containerToken,
      timeoutMs: 60_000,
      attemptTimeoutMs: 2_000,
      intervalMs: 250,
    });
    return { containerId, token: containerToken, hostPort };
  } catch (error) {
    await removeContainer(containerId);
    throw error;
  }
}
