import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import { API_PROTOCOL, PACKAGE_VERSION, type WorkerToolCore } from '../../../src/shared/types.js';
import {
  WORKER_SHUTDOWN_GRACE_MS,
  WORKER_SHUTDOWN_RESPONSE_FLUSH_MS,
  createWorkerHttpServer,
  installWorkerSignalHandlers,
  runWorkerMain,
  shutdownWorker,
  type WorkerHttpServer,
} from '../../../src/worker/main.js';

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function makeCore(options?: {
  shutdown?: (options?: { graceMs?: number }) => Promise<void>;
  state?: () => 'running' | 'closing';
}): WorkerToolCore {
  return {
    listTools: vi.fn(async () => []),
    callTool: vi.fn(async () => ({ content: [] })),
    getState: options?.state ?? (() => 'running'),
    shutdown: options?.shutdown ?? vi.fn(async () => undefined),
  };
}

describe('worker shutdown', () => {
  const originalHome = process.env.HOME;
  const originalCache = process.env.XDG_CACHE_HOME;
  const servers: WorkerHttpServer[] = [];

  afterEach(async () => {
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
    for (const server of servers.splice(0)) {
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it('shutdownWorker sets closing, waits for tool core shutdown with a 5 second default grace, closes all MCP sessions and SSE streams before awaiting the HTTP server close callback, and bounds response flushing', async () => {
    expect(WORKER_SHUTDOWN_GRACE_MS).toBe(5_000);
    expect(WORKER_SHUTDOWN_RESPONSE_FLUSH_MS).toBe(1_000);
    let state: 'running' | 'closing' = 'running';
    let releaseShutdown: () => void = () => undefined;
    const shutdownGate = new Promise<void>((resolve) => {
      releaseShutdown = resolve;
    });
    const shutdown = vi.fn(async (options?: { graceMs?: number }) => {
      expect(options).toEqual({ graceMs: 5_000 });
      state = 'closing';
      await shutdownGate;
    });
    const toolCore = makeCore({ shutdown, state: () => state });
    const events: string[] = [];
    let closeCallback: (() => void) | undefined;
    let closeAllCalled = false;
    const server = {
      beginShutdown: vi.fn(() => {
        events.push('beginShutdown');
      }),
      close: vi.fn((callback?: () => void) => {
        events.push('server.close');
        closeCallback = callback;
        if (closeAllCalled) {
          callback?.();
        }
      }),
      closeAllSessions: vi.fn(async () => {
        events.push('closeAllSessions');
        closeAllCalled = true;
        closeCallback?.();
      }),
      closeIdleConnections: vi.fn(() => {
        events.push('closeIdleConnections');
      }),
      activeRequestCount: vi.fn(() => 0),
      closeAllConnections: vi.fn(() => {
        events.push('closeAllConnections');
      }),
    } as unknown as WorkerHttpServer;
    const runtime = { server, toolCore };
    const pending = shutdownWorker(runtime);
    await Promise.resolve();
    expect(state).toBe('closing');
    expect(shutdown).toHaveBeenCalledWith({ graceMs: 5_000 });
    expect(server.beginShutdown).toHaveBeenCalledTimes(1);
    expect(server.close).not.toHaveBeenCalled();
    expect(server.closeAllSessions).not.toHaveBeenCalled();
    releaseShutdown();
    await pending;
    expect(server.close).toHaveBeenCalledTimes(1);
    expect(server.closeAllSessions).toHaveBeenCalledTimes(1);
    expect(server.closeIdleConnections).toHaveBeenCalledTimes(1);
    expect(server.closeAllConnections).not.toHaveBeenCalled();
    expect(events).toEqual([
      'beginShutdown',
      'closeAllSessions',
      'server.close',
      'closeIdleConnections',
    ]);
  });

  it('shutdownWorker calls server.close only after tool core shutdown and session cleanup finish', async () => {
    let releaseCore: () => void = () => undefined;
    const coreGate = new Promise<void>((resolve) => {
      releaseCore = resolve;
    });
    let releaseSessions: () => void = () => undefined;
    const sessionsGate = new Promise<void>((resolve) => {
      releaseSessions = resolve;
    });
    const events: string[] = [];
    const server = {
      beginShutdown: vi.fn(() => {
        events.push('beginShutdown');
      }),
      close: vi.fn((callback?: () => void) => {
        events.push('server.close');
        callback?.();
      }),
      closeAllSessions: vi.fn(async () => {
        events.push('closeAllSessions');
        await sessionsGate;
        events.push('sessionsClosed');
      }),
      closeIdleConnections: vi.fn(() => {
        events.push('closeIdleConnections');
      }),
      activeRequestCount: vi.fn(() => 0),
      closeAllConnections: vi.fn(),
    } as unknown as WorkerHttpServer;
    const toolCore = makeCore({
      shutdown: vi.fn(async () => {
        events.push('coreShutdownStart');
        await coreGate;
        events.push('coreShutdownDone');
      }),
    });
    const pending = shutdownWorker({ server, toolCore });
    for (let index = 0; index < 10; index += 1) {
      await Promise.resolve();
    }
    expect(events).toEqual(['beginShutdown', 'coreShutdownStart']);
    expect(server.close).not.toHaveBeenCalled();
    expect(server.closeAllSessions).not.toHaveBeenCalled();
    releaseCore();
    for (let index = 0; index < 10; index += 1) {
      await Promise.resolve();
    }
    expect(events).toEqual([
      'beginShutdown',
      'coreShutdownStart',
      'coreShutdownDone',
      'closeAllSessions',
    ]);
    expect(server.close).not.toHaveBeenCalled();
    releaseSessions();
    await pending;
    expect(events).toEqual([
      'beginShutdown',
      'coreShutdownStart',
      'coreShutdownDone',
      'closeAllSessions',
      'sessionsClosed',
      'server.close',
      'closeIdleConnections',
    ]);
  });

  it('shutdownWorker keeps health and MCP rejection reachable while tool core shutdown drains', async () => {
    const token = 'shutdown-http-token';
    let state: 'running' | 'closing' = 'running';
    let releaseShutdown: () => void = () => undefined;
    const shutdownGate = new Promise<void>((resolve) => {
      releaseShutdown = resolve;
    });
    const callTool = vi.fn(async () => ({ content: [] }));
    const toolCore: WorkerToolCore = {
      listTools: vi.fn(async () => []),
      callTool,
      getState: () => state,
      shutdown: vi.fn(async () => {
        state = 'closing';
        await shutdownGate;
      }),
    };
    const server = createWorkerHttpServer({
      token,
      toolCore,
      getState: () => toolCore.getState?.() ?? 'running',
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address() as AddressInfo;
    const baseUrl = 'http://127.0.0.1:' + String(address.port);
    const pending = shutdownWorker({ server, toolCore });
    await waitFor(() => state === 'closing');
    expect(server.listening).toBe(true);
    const health = await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + token },
    });
    expect(health.status).toBe(503);
    expect(await health.json()).toEqual({
      ok: false,
      state: 'closing',
      protocol: API_PROTOCOL,
      workerVersion: PACKAGE_VERSION,
    });
    const mcp = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'shutdown-client', version: '1.0.0' },
        },
      }),
    });
    expect(mcp.status).toBe(503);
    await mcp.body?.cancel();
    expect(callTool).not.toHaveBeenCalled();
    expect(server.listening).toBe(true);
    releaseShutdown();
    await pending;
    expect(server.listening).toBe(false);
  });

  it('shutdownWorker closes active MCP sessions before awaiting server close and waits boundedly for active responses before forcing remaining connections closed', async () => {
    vi.useFakeTimers();
    try {
      const toolCore = makeCore();
      let active = 1;
      let closeCallback: (() => void) | undefined;
      let closeAllCalled = false;
      let forced = false;
      const maybeClose = (): void => {
        if (closeCallback && closeAllCalled && (active === 0 || forced)) {
          const callback = closeCallback;
          closeCallback = undefined;
          callback();
        }
      };
      const drainServer = {
        beginShutdown: vi.fn(),
        close: vi.fn((callback?: () => void) => {
          closeCallback = callback;
          maybeClose();
        }),
        closeAllSessions: vi.fn(async () => {
          closeAllCalled = true;
          maybeClose();
        }),
        closeIdleConnections: vi.fn(),
        activeRequestCount: vi.fn(() => {
          maybeClose();
          return active;
        }),
        closeAllConnections: vi.fn(() => {
          forced = true;
          maybeClose();
        }),
      } as unknown as WorkerHttpServer;
      const drain = shutdownWorker({ server: drainServer, toolCore });
      await vi.advanceTimersByTimeAsync(0);
      expect(drainServer.closeAllSessions).toHaveBeenCalledTimes(1);
      expect(drainServer.closeIdleConnections).toHaveBeenCalledTimes(1);
      active = 0;
      await vi.advanceTimersByTimeAsync(25);
      await drain;
      expect(drainServer.closeAllConnections).not.toHaveBeenCalled();

      let forceCallback: (() => void) | undefined;
      let forceCloseAllCalled = false;
      let forceForced = false;
      const maybeForceClose = (): void => {
        if (forceCallback && forceCloseAllCalled && forceForced) {
          const callback = forceCallback;
          forceCallback = undefined;
          callback();
        }
      };
      const forceServer = {
        beginShutdown: vi.fn(),
        close: vi.fn((callback?: () => void) => {
          forceCallback = callback;
          maybeForceClose();
        }),
        closeAllSessions: vi.fn(async () => {
          forceCloseAllCalled = true;
          maybeForceClose();
        }),
        closeIdleConnections: vi.fn(),
        activeRequestCount: vi.fn(() => 1),
        closeAllConnections: vi.fn(() => {
          forceForced = true;
          maybeForceClose();
        }),
      } as unknown as WorkerHttpServer;
      const force = shutdownWorker({ server: forceServer, toolCore: makeCore() });
      await vi.advanceTimersByTimeAsync(1_100);
      await force;
      expect(forceServer.closeAllConnections).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('installWorkerSignalHandlers invokes the handler once for the first SIGTERM or SIGINT and removes both listeners', async () => {
    for (const firstSignal of ['SIGTERM', 'SIGINT'] as const) {
      const emitter = new EventEmitter();
      const target = emitter as unknown as Pick<NodeJS.Process, 'once' | 'off'>;
      const handler = vi.fn(async (_signal: 'SIGTERM' | 'SIGINT') => undefined);
      const remove = installWorkerSignalHandlers(handler, target);
      expect(emitter.listenerCount('SIGTERM')).toBe(1);
      expect(emitter.listenerCount('SIGINT')).toBe(1);
      emitter.emit(firstSignal);
      emitter.emit(firstSignal === 'SIGTERM' ? 'SIGINT' : 'SIGTERM');
      await Promise.resolve();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith(firstSignal);
      expect(emitter.listenerCount('SIGTERM')).toBe(0);
      expect(emitter.listenerCount('SIGINT')).toBe(0);
      remove();
    }
  });

  it('runWorkerMain starts the worker on an injected port, prepares /tmp home and cache directories for the runtime UID, installs signal handlers, shuts down once on signal, and exits with code 0', async () => {
    const emitter = new EventEmitter();
    const exit = vi.fn();
    let state: 'running' | 'closing' = 'running';
    const toolCore = makeCore({
      state: () => state,
      shutdown: vi.fn(async () => {
        state = 'closing';
      }),
    });
    const runtime = await runWorkerMain({
      env: { ADGUARD_WORKER_TOKEN: 'worker-token' },
      toolCore,
      exit,
      signalTarget: emitter as unknown as Pick<NodeJS.Process, 'once' | 'off'>,
      listenPort: 0,
    });
    servers.push(runtime.server);
    expect(runtime.server.listening).toBe(true);
    const address = runtime.server.address() as AddressInfo;
    expect(address.port).toBeGreaterThan(0);
    expect(toolCore.listTools).not.toHaveBeenCalled();
    expect(toolCore.callTool).not.toHaveBeenCalled();
    expect(process.env.HOME).toBe('/tmp/adguard-agent-home');
    expect(process.env.XDG_CACHE_HOME).toBe('/tmp/adguard-agent-cache');
    expect(emitter.listenerCount('SIGTERM')).toBe(1);
    expect(emitter.listenerCount('SIGINT')).toBe(1);
    emitter.emit('SIGTERM');
    await waitFor(() => exit.mock.calls.length > 0);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
    expect(toolCore.shutdown).toHaveBeenCalledTimes(1);
    expect(runtime.server.listening).toBe(false);
    expect(emitter.listenerCount('SIGTERM')).toBe(0);
    expect(emitter.listenerCount('SIGINT')).toBe(0);
    emitter.emit('SIGINT');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(toolCore.shutdown).toHaveBeenCalledTimes(1);
  });
});
