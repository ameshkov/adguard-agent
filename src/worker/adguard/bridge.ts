import type { BrowserContext, Page } from 'patchright';
import {
  EXTENSION_HANDLER_NAME,
  EXTENSION_MESSAGE_TYPES,
  type ExtensionMessage,
  type ExtensionMessageType,
} from './messages.js';

export class ExtensionBridgeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ExtensionTimeoutError extends ExtensionBridgeError {}

export class ExtensionReadinessTimeoutError extends ExtensionBridgeError {}

export class ExtensionRejectedError extends ExtensionBridgeError {}

export class ExtensionTransportError extends ExtensionBridgeError {}

export class ExtensionAbortedError extends ExtensionBridgeError {}

export class ExtensionUnavailableError extends ExtensionBridgeError {
  readonly reason: string;

  constructor(reason: string, logs?: string) {
    super(logs ? reason + ' Worker logs: ' + logs : reason);
    this.reason = reason;
  }
}

export class ExtensionPageLoadError extends ExtensionBridgeError {}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const DEFAULT_MESSAGE_TIMEOUT_MS = 15_000;

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ExtensionAbortedError('AdGuard operation was aborted');
  }
}

function isTransportLossMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes('target closed') ||
    lower.includes('has been closed') ||
    lower.includes('page closed') ||
    lower.includes('context closed') ||
    lower.includes('browser closed') ||
    lower.includes('crashed') ||
    lower.includes('session already detached') ||
    lower.includes('pipe has been closed') ||
    lower.includes('browser has disconnected') ||
    lower.includes('browser has been disconnected') ||
    lower.includes('execution context was destroyed') ||
    lower.includes('frame was detached') ||
    lower.includes('receiving end does not exist') ||
    lower.includes('could not establish connection') ||
    lower.includes('message port closed') ||
    lower.includes('port closed') ||
    lower.includes('closed port') ||
    lower.includes('missing listener') ||
    lower.includes('no listener')
  );
}

function classifyEvaluateError(error: unknown, action: string): ExtensionBridgeError {
  if (error instanceof ExtensionBridgeError) {
    return error;
  }
  const message = errorMessage(error);
  if (isTransportLossMessage(message)) {
    return new ExtensionTransportError(action + ' failed: ' + message, { cause: error });
  }
  return new ExtensionRejectedError(message, { cause: error });
}

async function sleepWithAbort(
  sleep: (ms: number) => Promise<void>,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  throwIfAborted(signal);
  if (!signal) {
    await sleep(ms);
    return;
  }
  let onAbort: (() => void) | undefined;
  try {
    await Promise.race([
      sleep(ms),
      new Promise<void>((_resolve, reject) => {
        onAbort = () => reject(new ExtensionAbortedError('AdGuard operation was aborted'));
        signal.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
  throwIfAborted(signal);
}

export async function openExtensionPopup(
  context: BrowserContext,
  extensionId: string,
): Promise<Page> {
  const url = 'chrome-extension://' + extensionId + '/pages/popup.html';
  let page: Page | undefined;
  try {
    const newPage = context.newPage as (options?: { background?: boolean }) => Promise<Page>;
    page = await newPage.call(context, { background: true });
    await page.goto(url);
    return page;
  } catch (error) {
    if (page) {
      await page.close().catch(() => undefined);
    }
    throw new ExtensionPageLoadError('navigation to ' + url + ' failed: ' + errorMessage(error), {
      cause: error,
    });
  }
}

interface SendExtensionMessageOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export async function sendExtensionMessage<T = unknown>(
  page: Page,
  type: ExtensionMessageType,
  data?: unknown,
  options: SendExtensionMessageOptions = {},
): Promise<T> {
  throwIfAborted(options.signal);
  const timeoutMs = options.timeoutMs ?? DEFAULT_MESSAGE_TIMEOUT_MS;
  const envelope: ExtensionMessage = {
    handlerName: EXTENSION_HANDLER_NAME,
    type,
    data,
  };
  let timer: NodeJS.Timeout | undefined;
  let abortHandler: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new ExtensionTimeoutError(
          'AdGuard extension message ' + type + ' timed out after ' + timeoutMs + ' ms',
        ),
      );
    }, timeoutMs);
  });
  const abortPromise = new Promise<never>((_resolve, reject) => {
    if (options.signal) {
      abortHandler = () =>
        reject(new ExtensionAbortedError('AdGuard extension message ' + type + ' was aborted'));
      options.signal.addEventListener('abort', abortHandler, { once: true });
    }
  });
  try {
    const result = await Promise.race([
      page.evaluate(
        (message) => {
          const chromeApi = (
            globalThis as {
              chrome?: {
                runtime?: {
                  sendMessage?: (payload: unknown) => unknown;
                };
              };
            }
          ).chrome;
          const runtime = chromeApi?.runtime;
          if (!runtime || typeof runtime.sendMessage !== 'function') {
            return Promise.reject(new Error('chrome.runtime.sendMessage is unavailable'));
          }
          return Promise.resolve(runtime.sendMessage(message));
        },
        envelope,
        { isolatedContext: false },
      ),
      timeoutPromise,
      abortPromise,
    ]);
    return result as T;
  } catch (error) {
    if (error instanceof ExtensionBridgeError) {
      throw error;
    }
    throw classifyEvaluateError(error, 'AdGuard extension message ' + type);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (abortHandler && options.signal) {
      options.signal.removeEventListener('abort', abortHandler);
    }
  }
}

interface BoundedEvaluateOptions {
  action: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  evaluate: () => Promise<unknown>;
}

async function evaluateWithBounds(options: BoundedEvaluateOptions): Promise<unknown> {
  throwIfAborted(options.signal);
  const timeoutMs = options.timeoutMs ?? DEFAULT_MESSAGE_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  let abortHandler: (() => void) | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new ExtensionTimeoutError(options.action + ' timed out after ' + timeoutMs + ' ms'));
    }, timeoutMs);
  });
  const abortPromise = new Promise<never>((_resolve, reject) => {
    if (options.signal) {
      abortHandler = () => reject(new ExtensionAbortedError(options.action + ' was aborted'));
      options.signal.addEventListener('abort', abortHandler, { once: true });
    }
  });
  try {
    return await Promise.race([options.evaluate(), timeoutPromise, abortPromise]);
  } catch (error) {
    if (error instanceof ExtensionBridgeError) {
      throw error;
    }
    throw classifyEvaluateError(error, options.action);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
    if (abortHandler && options.signal) {
      options.signal.removeEventListener('abort', abortHandler);
    }
  }
}

function formatLogs(getRecentLogs?: () => string[]): string {
  const lines = getRecentLogs?.() ?? [];
  return lines.length > 0 ? lines.join('\n') : '(no worker logs)';
}

function isRetryableProbeError(error: unknown): boolean {
  if (error instanceof ExtensionAbortedError) {
    return false;
  }
  if (error instanceof ExtensionTimeoutError || error instanceof ExtensionTransportError) {
    return true;
  }
  const message = errorMessage(error).toLowerCase();
  return (
    message.includes('receiving end does not exist') ||
    message.includes('could not establish connection') ||
    message.includes('message port closed') ||
    message.includes('port closed') ||
    message.includes('closed port') ||
    message.includes('missing listener') ||
    message.includes('no listener') ||
    message.includes('undefined')
  );
}

export interface WaitForAppInitializedOptions {
  timeoutMs?: number;
  messageTimeoutMs?: number;
  pollIntervalMs?: number;
  getRecentLogs?: () => string[];
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  signal?: AbortSignal;
}

export async function waitForAppInitialized(
  page: Page,
  options: WaitForAppInitializedOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const messageTimeoutMs = options.messageTimeoutMs ?? DEFAULT_MESSAGE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const signal = options.signal;
  throwIfAborted(signal);
  const deadline = now() + timeoutMs;
  let firstAttempt = true;

  for (;;) {
    if (!firstAttempt && now() >= deadline) {
      break;
    }
    firstAttempt = false;
    throwIfAborted(signal);
    const remainingBeforeProbe = Math.max(0, deadline - now());
    try {
      const result = await sendExtensionMessage(
        page,
        EXTENSION_MESSAGE_TYPES.getIsAppInitialized,
        undefined,
        {
          timeoutMs: Math.max(1, Math.min(messageTimeoutMs, remainingBeforeProbe)),
          signal,
        },
      );
      if (result === true) {
        return;
      }
    } catch (error) {
      if (error instanceof ExtensionAbortedError || signal?.aborted) {
        throw new ExtensionAbortedError('AdGuard readiness probe was aborted');
      }
      if (!isRetryableProbeError(error)) {
        throw error;
      }
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      break;
    }
    await sleepWithAbort(sleep, Math.min(pollIntervalMs, remaining), signal);
  }

  throw new ExtensionReadinessTimeoutError(
    'AdGuard app did not initialize within ' +
      timeoutMs +
      ' ms. Worker logs: ' +
      formatLogs(options.getRecentLogs),
  );
}

export interface ExtensionOperationPage {
  send<T = unknown>(
    type: ExtensionMessageType,
    data?: unknown,
    options?: SendExtensionMessageOptions,
  ): Promise<T>;
  readStorage(
    keys?: string[] | null,
    options?: SendExtensionMessageOptions,
  ): Promise<Record<string, unknown>>;
  getLocale(options?: SendExtensionMessageOptions): Promise<{
    uiLanguage: string;
    languages: string[];
  }>;
  waitForAppInitialized(options?: { signal?: AbortSignal }): Promise<void>;
}

export interface ExtensionBridge {
  runOperation<T>(
    operation: (page: ExtensionOperationPage) => Promise<T>,
    options?: { signal?: AbortSignal },
  ): Promise<T>;
}

export interface ExtensionBridgeOptions {
  ensureContext: (options?: { signal?: AbortSignal }) => Promise<BrowserContext>;
  getExtensionId: () => string;
  messageTimeoutMs?: number;
  readinessTimeoutMs?: number;
  readinessPollIntervalMs?: number;
  getRecentLogs?: () => string[];
}

export function createExtensionBridge(options: ExtensionBridgeOptions): ExtensionBridge {
  return {
    async runOperation<T>(
      operation: (page: ExtensionOperationPage) => Promise<T>,
      runOptions: { signal?: AbortSignal } = {},
    ): Promise<T> {
      const runSignal = runOptions.signal;
      let context: BrowserContext;
      try {
        context = await options.ensureContext({ signal: runSignal });
      } catch (error) {
        if (runSignal?.aborted) {
          throw new ExtensionAbortedError('AdGuard operation was aborted');
        }
        throw error;
      }
      throwIfAborted(runSignal);
      const extensionId = options.getExtensionId();
      let page: Page | undefined;
      try {
        page = await openExtensionPopup(context, extensionId);
        throwIfAborted(runSignal);
        const openedPage = page;
        const operationPage: ExtensionOperationPage = {
          send<T = unknown>(
            type: ExtensionMessageType,
            data?: unknown,
            sendOptions: SendExtensionMessageOptions = {},
          ): Promise<T> {
            return sendExtensionMessage<T>(openedPage, type, data, {
              timeoutMs: sendOptions.timeoutMs ?? options.messageTimeoutMs,
              signal: sendOptions.signal ?? runSignal,
            });
          },
          async readStorage(
            keys?: string[] | null,
            readOptions: SendExtensionMessageOptions = {},
          ): Promise<Record<string, unknown>> {
            const result = await evaluateWithBounds({
              action: 'AdGuard storage read',
              timeoutMs: readOptions.timeoutMs ?? options.messageTimeoutMs,
              signal: readOptions.signal ?? runSignal,
              evaluate: () =>
                openedPage.evaluate(
                  (requestedKeys) => {
                    const chromeApi = (
                      globalThis as {
                        chrome?: {
                          storage?: {
                            local?: {
                              get?: (keys?: unknown) => unknown;
                            };
                          };
                        };
                      }
                    ).chrome;
                    const local = chromeApi?.storage?.local;
                    if (!local || typeof local.get !== 'function') {
                      return Promise.reject(new Error('chrome.storage.local.get is unavailable'));
                    }
                    return Promise.resolve(local.get(requestedKeys ?? null));
                  },
                  keys ?? null,
                  { isolatedContext: false },
                ),
            });
            if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
              return result as Record<string, unknown>;
            }
            return {};
          },
          async getLocale(
            readOptions: SendExtensionMessageOptions = {},
          ): Promise<{ uiLanguage: string; languages: string[] }> {
            const result = await evaluateWithBounds({
              action: 'AdGuard locale read',
              timeoutMs: readOptions.timeoutMs ?? options.messageTimeoutMs,
              signal: readOptions.signal ?? runSignal,
              evaluate: () =>
                openedPage.evaluate(
                  () => {
                    const chromeApi = (
                      globalThis as {
                        chrome?: {
                          i18n?: {
                            getUILanguage?: () => unknown;
                          };
                        };
                      }
                    ).chrome;
                    const uiLanguage =
                      typeof chromeApi?.i18n?.getUILanguage === 'function'
                        ? chromeApi.i18n.getUILanguage()
                        : '';
                    const nav = (
                      globalThis as {
                        navigator?: {
                          languages?: ArrayLike<unknown>;
                          language?: unknown;
                        };
                      }
                    ).navigator;
                    const raw = nav?.languages ?? [nav?.language];
                    const languages = Array.from(raw ?? []).filter(
                      (value): value is string => typeof value === 'string',
                    );
                    return {
                      uiLanguage: typeof uiLanguage === 'string' ? uiLanguage : '',
                      languages,
                    };
                  },
                  undefined,
                  { isolatedContext: false },
                ),
            });
            if (typeof result !== 'object' || result === null) {
              return { uiLanguage: '', languages: [] };
            }
            const record = result as { uiLanguage?: unknown; languages?: unknown };
            return {
              uiLanguage: typeof record.uiLanguage === 'string' ? record.uiLanguage : '',
              languages: Array.isArray(record.languages)
                ? record.languages.filter((value): value is string => typeof value === 'string')
                : [],
            };
          },
          waitForAppInitialized(waitOptions: { signal?: AbortSignal } = {}): Promise<void> {
            return waitForAppInitialized(openedPage, {
              timeoutMs: options.readinessTimeoutMs,
              messageTimeoutMs: options.messageTimeoutMs,
              pollIntervalMs: options.readinessPollIntervalMs,
              getRecentLogs: options.getRecentLogs,
              signal: waitOptions.signal ?? runSignal,
            });
          },
        };
        await operationPage.waitForAppInitialized();
        throwIfAborted(runSignal);
        return await operation(operationPage);
      } finally {
        if (page) {
          await page.close().catch(() => undefined);
        }
      }
    },
  };
}
