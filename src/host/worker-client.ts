import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  API_PROTOCOL,
  CancelledBeforeDispatchError,
  PACKAGE_VERSION,
  ToolFailureError,
  WORKER_REQUEST_TIMEOUT_MS,
  reconciliationToolForTool,
  type HealthResponse,
  type ToolCallOptions,
  type ToolDefinition,
  type ToolResult,
} from '../shared/types.js';

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const WORKER_HEALTH_TIMEOUT_MS = 30_000;
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const WORKER_HEALTH_ATTEMPT_TIMEOUT_MS = 1_000;
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const WORKER_HEALTH_INTERVAL_MS = 250;
export const WORKER_TERMINATE_TIMEOUT_MS = 2_000;

export class WorkerClosingError extends Error {
  readonly health: HealthResponse;

  constructor(health: HealthResponse) {
    super('Worker is closing');
    this.name = 'WorkerClosingError';
    this.health = health;
  }
}

export interface WaitForWorkerHealthOptions {
  hostPort: number | string;
  token: string;
  expectedProtocol?: number;
  expectedVersion?: string;
  timeoutMs?: number;
  attemptTimeoutMs?: number;
  intervalMs?: number;
  getLogs?: () => Promise<string>;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface WorkerClient {
  listTools(): Promise<ToolDefinition[]>;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<ToolResult>;
  terminateSession(): Promise<void>;
  close(): Promise<void>;
}

export interface ConnectWorkerClientOptions {
  hostPort: number | string;
  token: string;
}

function redactToken(text: string, token: string): string {
  if (token.length === 0) {
    return text;
  }
  return text.split(token).join('[redacted]');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    if (typeof current === 'object' && 'cause' in current) {
      current = (current as { cause?: unknown }).cause;
    } else {
      break;
    }
  }
  return chain;
}

function isMcpSessionNotFoundError(error: unknown): boolean {
  return errorChain(error).some((entry) => {
    if (!(entry instanceof StreamableHTTPError) || entry.code !== 404) {
      return false;
    }
    const message = entry.message;
    return message.includes('Session not found') || message.includes('-32001');
  });
}

export async function waitForWorkerHealth(
  options: WaitForWorkerHealthOptions,
): Promise<HealthResponse> {
  const timeoutMs = options.timeoutMs ?? WORKER_HEALTH_TIMEOUT_MS;
  const attemptTimeoutMs = options.attemptTimeoutMs ?? WORKER_HEALTH_ATTEMPT_TIMEOUT_MS;
  const intervalMs = options.intervalMs ?? WORKER_HEALTH_INTERVAL_MS;
  const expectedProtocol = options.expectedProtocol ?? API_PROTOCOL;
  const expectedVersion = options.expectedVersion ?? PACKAGE_VERSION;
  const fetchImpl =
    options.fetchImpl ??
    ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      fetch(input, init));
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const url = 'http://127.0.0.1:' + String(options.hostPort) + '/health';
  const deadline = now() + timeoutMs;
  let lastError = '';
  let attempts = 0;

  for (;;) {
    const remaining = deadline - now();
    if (attempts > 0 && remaining <= 0) {
      break;
    }
    const budget = Math.max(
      1,
      Math.min(attemptTimeoutMs, remaining > 0 ? remaining : attemptTimeoutMs),
    );
    attempts += 1;
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + options.token },
        signal: AbortSignal.timeout(budget),
      });
      if (response.status === 401 || response.status === 403) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore body cancel failures.
        }
        throw new ToolFailureError(
          '[worker_unhealthy]',
          'Worker health endpoint rejected authentication with HTTP ' +
            String(response.status) +
            '. Check the worker token and restart the session.',
        );
      }
      if (response.status === 200 || response.status === 503) {
        let body: unknown;
        try {
          body = (await response.json()) as unknown;
        } catch {
          body = undefined;
          lastError = 'health endpoint returned invalid JSON';
        }
        if (typeof body === 'object' && body !== null) {
          const health = body as Partial<HealthResponse>;
          if (typeof health.protocol === 'number' && health.protocol !== expectedProtocol) {
            throw new ToolFailureError(
              '[session_config_mismatch]',
              'Worker protocol ' +
                String(health.protocol) +
                ' does not match expected protocol ' +
                String(expectedProtocol) +
                '. Close the session and rebuild or update the worker image.',
            );
          }
          if (
            typeof health.workerVersion === 'string' &&
            health.workerVersion !== expectedVersion
          ) {
            throw new ToolFailureError(
              '[session_config_mismatch]',
              'Worker version ' +
                health.workerVersion +
                ' does not match expected version ' +
                expectedVersion +
                '. Close the session and rebuild or update the worker image.',
            );
          }
          if (
            response.status === 503 &&
            health.ok === false &&
            health.state === 'closing' &&
            typeof health.protocol === 'number' &&
            typeof health.workerVersion === 'string'
          ) {
            throw new WorkerClosingError({
              ok: false,
              state: 'closing',
              protocol: health.protocol,
              workerVersion: health.workerVersion,
            });
          }
          if (
            response.status === 200 &&
            health.ok === true &&
            health.state === 'running' &&
            typeof health.protocol === 'number' &&
            typeof health.workerVersion === 'string'
          ) {
            return {
              ok: true,
              state: 'running',
              protocol: health.protocol,
              workerVersion: health.workerVersion,
            };
          }
          lastError =
            'worker health not ready (ok=' +
            String(health.ok) +
            ', state=' +
            String(health.state) +
            ')';
        }
      } else {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore body cancel failures.
        }
        lastError = 'health endpoint returned HTTP ' + String(response.status);
      }
    } catch (error) {
      if (error instanceof ToolFailureError || error instanceof WorkerClosingError) {
        throw error;
      }
      lastError = errorMessage(error);
    }
    const wait = Math.min(intervalMs, deadline - now());
    if (wait <= 0) {
      break;
    }
    await sleep(wait);
  }

  let logs = '';
  if (options.getLogs) {
    try {
      logs = await options.getLogs();
    } catch {
      logs = '';
    }
  }
  const safeLastError = redactToken(lastError, options.token);
  const safeLogs = redactToken(logs, options.token);
  throw new ToolFailureError(
    '[worker_unhealthy]',
    'Worker health check timed out after ' +
      String(timeoutMs) +
      ' ms.' +
      (safeLastError.length > 0 ? ' Last error: ' + safeLastError + '.' : '') +
      (safeLogs.length > 0 ? ' Worker logs:\n' + safeLogs : ''),
  );
}

export async function connectWorkerClient(
  options: ConnectWorkerClientOptions,
): Promise<WorkerClient> {
  const url = new URL('http://127.0.0.1:' + String(options.hostPort) + '/mcp');
  const redact = (error: unknown): string => redactToken(errorMessage(error), options.token);
  const reconnectAbortController = new AbortController();

  const terminateTransportBounded = (transport: StreamableHTTPClientTransport): Promise<void> =>
    new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, WORKER_TERMINATE_TIMEOUT_MS);
      Promise.resolve()
        .then(() => transport.terminateSession())
        .then(finish, finish);
    });

  const disposeCreatedSession = async (created: {
    client: Client;
    transport: StreamableHTTPClientTransport;
  }): Promise<void> => {
    await terminateTransportBounded(created.transport);
    await created.client.close().catch(() => undefined);
  };

  const createSession = async (): Promise<{
    client: Client;
    transport: StreamableHTTPClientTransport;
  }> => {
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: {
        headers: { Authorization: 'Bearer ' + options.token },
      },
    });
    const client = new Client({ name: 'adguard-agent-host', version: PACKAGE_VERSION });
    try {
      await client.connect(transport, {
        timeout: WORKER_REQUEST_TIMEOUT_MS,
        signal: reconnectAbortController.signal,
      });
    } catch (error) {
      await disposeCreatedSession({ client, transport });
      throw error;
    }
    return { client, transport };
  };

  interface SessionState {
    client: Client;
    transport: StreamableHTTPClientTransport;
    inFlight: number;
    idleWaiters: Array<() => void>;
  }

  const toSessionState = (created: {
    client: Client;
    transport: StreamableHTTPClientTransport;
  }): SessionState => ({
    client: created.client,
    transport: created.transport,
    inFlight: 0,
    idleWaiters: [],
  });

  let initial: { client: Client; transport: StreamableHTTPClientTransport };
  try {
    initial = await createSession();
  } catch (error) {
    throw new ToolFailureError(
      '[worker_unhealthy]',
      'Failed to connect to the worker MCP endpoint: ' + redact(error),
    );
  }

  let session: SessionState | undefined = toSessionState(initial);
  let reconnectPromise: Promise<SessionState> | undefined;
  let closed = false;

  const waitForSessionIdle = (active: SessionState): Promise<void> => {
    if (active.inFlight === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      active.idleWaiters.push(resolve);
    });
  };

  const reconnectFailure = (error: unknown): ToolFailureError => {
    if (error instanceof ToolFailureError) {
      return error;
    }
    return new ToolFailureError(
      '[worker_unhealthy]',
      'Failed to reconnect to the worker MCP endpoint: ' + redact(error),
    );
  };

  const startReinitialize = (expired?: SessionState): Promise<SessionState> => {
    if (reconnectPromise) {
      return reconnectPromise;
    }
    if (closed) {
      return Promise.reject(new Error('Worker client is closed'));
    }
    if (expired === undefined) {
      if (session) {
        return Promise.resolve(session);
      }
    } else if (session && session !== expired) {
      return Promise.resolve(session);
    }
    const retiring = expired ?? session;
    if (retiring !== undefined && session === retiring) {
      session = undefined;
    }
    const tracked: Promise<SessionState> = (async () => {
      if (retiring) {
        await waitForSessionIdle(retiring);
        await retiring.client.close().catch(() => undefined);
      }
      if (closed) {
        throw new Error('Worker client is closed');
      }
      const created = await createSession();
      const next = toSessionState(created);
      if (closed) {
        await disposeCreatedSession(next);
        throw new Error('Worker client is closed');
      }
      session = next;
      return next;
    })();
    reconnectPromise = tracked;
    tracked.then(
      () => {
        if (reconnectPromise === tracked) {
          reconnectPromise = undefined;
        }
      },
      () => {
        if (reconnectPromise === tracked) {
          reconnectPromise = undefined;
        }
      },
    );
    return tracked;
  };

  const getActiveSession = (): Promise<SessionState> => {
    if (closed) {
      return Promise.reject(new Error('Worker client is closed'));
    }
    if (session) {
      return Promise.resolve(session);
    }
    if (reconnectPromise) {
      return reconnectPromise;
    }
    return startReinitialize();
  };

  const awaitCancellable = <T>(
    operation: Promise<T>,
    signal: AbortSignal | undefined,
    cancelled: () => CancelledBeforeDispatchError,
  ): Promise<T> => {
    if (signal === undefined) {
      return operation;
    }
    if (signal.aborted) {
      void operation.catch(() => undefined);
      return Promise.reject(cancelled());
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        void operation.catch(() => undefined);
        reject(cancelled());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      operation.then(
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
  };

  const runInFlight = async <T>(active: SessionState, action: () => Promise<T>): Promise<T> => {
    active.inFlight += 1;
    try {
      return await action();
    } finally {
      active.inFlight -= 1;
      if (active.inFlight === 0) {
        const waiters = active.idleWaiters.splice(0);
        for (const resolve of waiters) {
          resolve();
        }
      }
    }
  };

  const mapCallFailure = (
    name: string,
    error: unknown,
    aborted: boolean = false,
  ): ToolFailureError => {
    if (error instanceof ToolFailureError) {
      return error;
    }
    const reconciliationTool = reconciliationToolForTool(name);
    if (aborted && reconciliationTool === undefined) {
      return new ToolFailureError(
        '[cancelled]',
        'Worker tool call "' + name + '" was cancelled after dispatch.',
      );
    }
    const reconcileText = reconciliationTool
      ? ' Reconcile state with ' + reconciliationTool + ' before retrying.'
      : ' Reconcile state with a read tool before retrying.';
    return new ToolFailureError(
      '[outcome_unknown]',
      'Worker tool call "' +
        name +
        '" failed after dispatch; outcome is unknown.' +
        reconcileText +
        ' (' +
        redact(error) +
        ')',
    );
  };

  const mapListFailure = (error: unknown): ToolFailureError => {
    if (error instanceof ToolFailureError) {
      return error;
    }
    return new ToolFailureError(
      '[worker_unhealthy]',
      'Worker tools/list request failed: ' + redact(error),
    );
  };

  const listOnce = async (active: SessionState): Promise<ToolDefinition[]> => {
    const result = await active.client.listTools(undefined, {
      timeout: WORKER_REQUEST_TIMEOUT_MS,
    });
    return result.tools;
  };

  return {
    async listTools(): Promise<ToolDefinition[]> {
      let active: SessionState;
      try {
        active = await getActiveSession();
      } catch (error) {
        throw reconnectFailure(error);
      }
      try {
        return await runInFlight(active, () => listOnce(active));
      } catch (error) {
        if (!isMcpSessionNotFoundError(error)) {
          throw mapListFailure(error);
        }
        let next: SessionState;
        try {
          next = await startReinitialize(active);
        } catch (reconnectError) {
          throw reconnectFailure(reconnectError);
        }
        try {
          return await runInFlight(next, () => listOnce(next));
        } catch (secondError) {
          throw mapListFailure(secondError);
        }
      }
    },

    async callTool(
      name: string,
      args?: Record<string, unknown>,
      callOptions?: ToolCallOptions,
    ): Promise<ToolResult> {
      const signal = callOptions?.signal;
      const cancelledError = (reason: string): CancelledBeforeDispatchError =>
        new CancelledBeforeDispatchError('Worker tool call "' + name + '" ' + reason);
      if (signal?.aborted) {
        throw cancelledError('was cancelled before dispatch.');
      }
      const requestOptions = {
        timeout: WORKER_REQUEST_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      };
      const invoke = async (active: SessionState): Promise<ToolResult> =>
        await runInFlight(
          active,
          async () =>
            (await active.client.callTool(
              { name, arguments: args ?? {} },
              undefined,
              requestOptions,
            )) as ToolResult,
        );

      let active: SessionState;
      try {
        active = await awaitCancellable(getActiveSession(), signal, () =>
          cancelledError('was cancelled before dispatch.'),
        );
      } catch (error) {
        if (signal?.aborted) {
          throw cancelledError('was cancelled before dispatch.');
        }
        throw reconnectFailure(error);
      }
      if (signal?.aborted) {
        throw cancelledError('was cancelled before dispatch.');
      }
      try {
        return await invoke(active);
      } catch (error) {
        if (!isMcpSessionNotFoundError(error)) {
          throw mapCallFailure(name, error, signal?.aborted === true);
        }
        if (signal?.aborted) {
          throw cancelledError('was cancelled before resend.');
        }
        let next: SessionState;
        try {
          next = await awaitCancellable(startReinitialize(active), signal, () =>
            cancelledError('was cancelled before resend.'),
          );
        } catch (reconnectError) {
          if (signal?.aborted) {
            throw cancelledError('was cancelled before resend.');
          }
          throw reconnectFailure(reconnectError);
        }
        if (signal?.aborted) {
          throw cancelledError('was cancelled before resend.');
        }
        try {
          return await invoke(next);
        } catch (secondError) {
          throw mapCallFailure(name, secondError, signal?.aborted === true);
        }
      }
    },

    async terminateSession(): Promise<void> {
      closed = true;
      reconnectAbortController.abort();
      const active = session;
      session = undefined;
      if (!active) {
        return;
      }
      await terminateTransportBounded(active.transport);
      await active.client.close().catch(() => undefined);
    },

    async close(): Promise<void> {
      closed = true;
      reconnectAbortController.abort();
      const active = session;
      session = undefined;
      if (active) {
        await active.client.close().catch(() => undefined);
      }
    },
  };
}
