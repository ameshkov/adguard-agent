import { randomUUID, timingSafeEqual } from 'node:crypto';
import { accessSync, chmodSync, constants, mkdirSync, realpathSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  isInitializeRequest,
} from '@modelcontextprotocol/sdk/types.js';
import {
  API_PROTOCOL,
  DEFAULT_CACHE_DIR,
  DEFAULT_HOME_DIR,
  DEFAULT_PROFILE_DIR,
  DEFAULT_WORKSPACE_DIR,
  PACKAGE_VERSION,
  WORKER_ACTIVE_CALL_TIMEOUT_MS,
  WORKER_PORT,
  sessionClosingToolResult,
  type HealthResponse,
  type ToolCallOptions,
  type ToolDefinition,
  type ToolResult,
  type WorkerState,
  type WorkerToolCore,
} from '../shared/types.js';
import {
  ExtensionAbortedError,
  ExtensionBridgeOptions,
  createExtensionBridge,
  type ExtensionBridge,
} from './adguard/bridge.js';
import {
  ADGUARD_TOOL_NAMES,
  ADGUARD_TOOLS,
  cancelledToolResult,
  createAdguardToolHandlers,
  mapActiveCallFailureToToolResult,
  mapToolFailureToToolResult,
} from './adguard/tools.js';
import { BrowserManager, createBrowserManager } from './browser.js';
import {
  PlaywrightBridge,
  PlaywrightBridgeOptions,
  createPlaywrightBridge,
  filterPlaywrightTools,
  isHiddenPlaywrightTool,
} from './playwright.js';
import {
  ActiveCallAbortedError,
  CallDeadlineExceededError,
  QueuedCallCancelledError,
  QueuedCallClosedError,
  SerialQueue,
} from './queue.js';

export const WORKER_SHUTDOWN_GRACE_MS = 5_000;
export const WORKER_SHUTDOWN_RESPONSE_FLUSH_MS = 1_000;
export const WORKER_SHUTDOWN_FLUSH_POLL_MS = 25;

function prepareDirectory(dirValue: string, label: string): string {
  const resolved = path.resolve(dirValue);
  if (!resolved.startsWith('/tmp/')) {
    throw new Error('Worker ' + label + ' directory must be under /tmp: ' + dirValue);
  }
  try {
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
    chmodSync(resolved, 0o700);
    accessSync(resolved, constants.R_OK | constants.W_OK);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      'Worker ' + label + ' directory is not usable at ' + resolved + ': ' + message,
      { cause: error },
    );
  }
  return resolved;
}

export function prepareRuntimeDirs(options: { homeDir?: string; cacheDir?: string } = {}): {
  homeDir: string;
  cacheDir: string;
} {
  const homeDir = prepareDirectory(options.homeDir ?? DEFAULT_HOME_DIR, 'home');
  const cacheDir = prepareDirectory(options.cacheDir ?? DEFAULT_CACHE_DIR, 'cache');
  process.env.HOME = homeDir;
  process.env.XDG_CACHE_HOME = cacheDir;
  return { homeDir, cacheDir };
}

export function createLogBuffer(limit: number = 200): {
  log(message: string): void;
  recent(): string[];
} {
  const lines: string[] = [];
  return {
    log(message: string): void {
      const line = String(message);
      process.stderr.write(line + '\n');
      lines.push(line);
      while (lines.length > limit) {
        lines.shift();
      }
    },
    recent(): string[] {
      return [...lines];
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent || res.writableEnded) {
    return;
  }
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', Buffer.byteLength(text));
  res.end(text);
}

async function readRequestBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export const WORKER_SESSION_IDLE_TIMEOUT_MS = 3_600_000;
export const WORKER_SESSION_REAPER_INTERVAL_MS = 60_000;

export interface WorkerHttpServer extends http.Server {
  sessionCount(): number;
  activeRequestCount(): number;
  beginShutdown(): void;
  closeAllSessions(): Promise<void>;
}

export interface WorkerHttpServerOptions {
  token: string;
  toolCore: WorkerToolCore;
  workerVersion?: string;
  idleSessionTimeoutMs?: number;
  idleReaperIntervalMs?: number;
  now?: () => number;
  getState?: () => WorkerState;
}

export function createWorkerHttpServer(options: WorkerHttpServerOptions): WorkerHttpServer {
  if (!options.token) {
    throw new Error('Worker token is required');
  }
  const token = options.token;
  const workerVersion = options.workerVersion ?? PACKAGE_VERSION;
  const expectedTokenBytes = Buffer.from(token);
  const idleSessionTimeoutMs = options.idleSessionTimeoutMs ?? WORKER_SESSION_IDLE_TIMEOUT_MS;
  const idleReaperIntervalMs = options.idleReaperIntervalMs ?? WORKER_SESSION_REAPER_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const getState = options.getState ?? (() => options.toolCore.getState?.() ?? 'running');
  const sessions = new Map<
    string,
    { server: Server; transport: StreamableHTTPServerTransport; lastActivityAt: number }
  >();
  let activeRequests = 0;
  let httpShutdownStarted = false;

  const removeSession = async (sessionId: string): Promise<void> => {
    const entry = sessions.get(sessionId);
    if (!entry) {
      return;
    }
    sessions.delete(sessionId);
    try {
      await entry.transport.close();
    } catch {
      // Transport may already be closing.
    }
    try {
      await entry.server.close();
    } catch {
      // Server may already be closed.
    }
  };

  let reaperCleared = false;
  const reaper = setInterval(() => {
    const current = now();
    for (const [sessionId, entry] of [...sessions]) {
      if (current - entry.lastActivityAt >= idleSessionTimeoutMs) {
        void removeSession(sessionId);
      }
    }
  }, idleReaperIntervalMs);
  reaper.unref?.();
  const clearReaper = (): void => {
    if (reaperCleared) {
      return;
    }
    reaperCleared = true;
    clearInterval(reaper);
  };

  const isAuthorized = (req: IncomingMessage): boolean => {
    const header = req.headers.authorization;
    if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
      return false;
    }
    const supplied = Buffer.from(header.slice('Bearer '.length));
    if (supplied.length !== expectedTokenBytes.length) {
      return false;
    }
    return timingSafeEqual(supplied, expectedTokenBytes);
  };

  const createMcpServer = (): Server => {
    const mcpServer = new Server(
      { name: 'adguard-agent-worker', version: workerVersion },
      { capabilities: { tools: {} } },
    );
    mcpServer.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: await options.toolCore.listTools(),
    }));
    mcpServer.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const args = request.params.arguments as Record<string, unknown> | undefined;
      return await options.toolCore.callTool(request.params.name, args, {
        signal: extra.signal,
      });
    });
    return mcpServer;
  };

  const handleMcp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const sessionHeader = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;

    if (sessionId) {
      const entry = sessions.get(sessionId);
      if (!entry) {
        sendJson(res, 404, {
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found' },
          id: null,
        });
        return;
      }
      entry.lastActivityAt = now();
      let parsedBody: unknown;
      if (req.method === 'POST') {
        let raw: string;
        try {
          raw = await readRequestBody(req);
        } catch {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            error: { code: -32700, message: 'Parse error' },
            id: null,
          });
          return;
        }
        try {
          parsedBody = raw.length > 0 ? (JSON.parse(raw) as unknown) : undefined;
        } catch {
          sendJson(res, 400, {
            jsonrpc: '2.0',
            error: { code: -32700, message: 'Parse error' },
            id: null,
          });
          return;
        }
      }
      await entry.transport.handleRequest(req, res, parsedBody);
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
        id: null,
      });
      return;
    }

    let raw: string;
    try {
      raw = await readRequestBody(req);
    } catch {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error' },
        id: null,
      });
      return;
    }
    let parsedBody: unknown;
    try {
      parsedBody = raw.length > 0 ? (JSON.parse(raw) as unknown) : undefined;
    } catch {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32700, message: 'Parse error' },
        id: null,
      });
      return;
    }
    if (!isInitializeRequest(parsedBody)) {
      sendJson(res, 400, {
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Bad Request: No valid session ID provided' },
        id: null,
      });
      return;
    }

    const mcpServer = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (newSessionId: string) => {
        sessions.set(newSessionId, { server: mcpServer, transport, lastActivityAt: now() });
      },
      onsessionclosed: async (closedSessionId: string) => {
        await removeSession(closedSessionId);
      },
    });
    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
  };

  const server = http.createServer((req, res) => {
    activeRequests += 1;
    let decremented = false;
    const decrement = (): void => {
      if (decremented) {
        return;
      }
      decremented = true;
      activeRequests -= 1;
    };
    res.once('finish', decrement);
    res.once('close', decrement);
    void (async () => {
      const requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      const pathname = requestUrl.pathname;
      if (pathname !== '/health' && pathname !== '/mcp') {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
      if (!isAuthorized(req)) {
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (pathname === '/health') {
        if (req.method !== 'GET') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return;
        }
        const closing = httpShutdownStarted || getState() === 'closing';
        const body: HealthResponse = closing
          ? {
              ok: false,
              state: 'closing',
              protocol: API_PROTOCOL,
              workerVersion,
            }
          : {
              ok: true,
              state: 'running',
              protocol: API_PROTOCOL,
              workerVersion,
            };
        sendJson(res, closing ? 503 : 200, body);
        return;
      }
      if (httpShutdownStarted) {
        sendJson(res, 503, {
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Worker is closing' },
          id: null,
        });
        return;
      }
      await handleMcp(req, res);
    })().catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal server error' });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });
  const workerServer = server as WorkerHttpServer;
  workerServer.sessionCount = () => sessions.size;
  workerServer.activeRequestCount = () => activeRequests;
  workerServer.beginShutdown = () => {
    httpShutdownStarted = true;
  };
  workerServer.closeAllSessions = async () => {
    clearReaper();
    await Promise.all([...sessions.keys()].map((sessionId) => removeSession(sessionId)));
  };
  server.on('close', () => {
    clearReaper();
  });
  return workerServer;
}

export interface WorkerToolCoreOptions {
  browserManager: BrowserManager;
  workspaceDir?: string;
  getRecentLogs?: () => string[];
  createPlaywrightBridge?: (options: PlaywrightBridgeOptions) => Promise<PlaywrightBridge>;
  createExtensionBridge?: (options: ExtensionBridgeOptions) => ExtensionBridge;
  activeCallTimeoutMs?: number;
}

export function createWorkerToolCore(options: WorkerToolCoreOptions): WorkerToolCore & {
  getState(): WorkerState;
  shutdown(options?: { graceMs?: number }): Promise<void>;
} {
  const browserManager = options.browserManager;
  const getRecentLogs = options.getRecentLogs ?? (() => []);
  const queue = new SerialQueue();
  const playwrightFactory = options.createPlaywrightBridge ?? createPlaywrightBridge;
  const extensionFactory = options.createExtensionBridge ?? createExtensionBridge;
  let playwrightBridgePromise: Promise<PlaywrightBridge> | undefined;

  const getPlaywrightBridge = (): Promise<PlaywrightBridge> => {
    if (!playwrightBridgePromise) {
      const created = playwrightFactory({
        getContext: () => browserManager.ensureReady(),
        workspaceDir: options.workspaceDir,
      });
      const tracked = created.then(
        (bridge) => bridge,
        (error: unknown) => {
          playwrightBridgePromise = undefined;
          throw error;
        },
      );
      playwrightBridgePromise = tracked;
    }
    return playwrightBridgePromise;
  };

  const extensionBridge = extensionFactory({
    ensureContext: (callOptions) => browserManager.ensureReady({ signal: callOptions?.signal }),
    getExtensionId: () => browserManager.getExtensionId(),
    getRecentLogs,
  });
  const adguardHandlers = createAdguardToolHandlers(extensionBridge, getRecentLogs);
  const adguardToolNameSet = new Set<string>(ADGUARD_TOOL_NAMES);
  const activeCallTimeoutMs = options.activeCallTimeoutMs ?? WORKER_ACTIVE_CALL_TIMEOUT_MS;

  const hiddenToolResult = (name: string): ToolResult => ({
    isError: true,
    content: [{ type: 'text', text: '[invalid_input] Tool ' + name + ' is not available.' }],
  });
  let state: WorkerState = 'running';
  let shutdownPromise: Promise<void> | undefined;

  return {
    getState(): WorkerState {
      return state;
    },

    async listTools(): Promise<ToolDefinition[]> {
      const bridge = await getPlaywrightBridge();
      const playwrightTools = await bridge.listTools();
      return [...filterPlaywrightTools(playwrightTools), ...ADGUARD_TOOLS];
    },

    async callTool(
      name: string,
      args: Record<string, unknown> | undefined,
      callOptions?: ToolCallOptions,
    ): Promise<ToolResult> {
      if (isHiddenPlaywrightTool(name)) {
        return hiddenToolResult(name);
      }
      if (state === 'closing') {
        return sessionClosingToolResult();
      }
      const isBrowserClose = name === 'browser_close';
      if (isBrowserClose) {
        state = 'closing';
      }
      const callerSignal = callOptions?.signal;
      const queued = queue.run(
        async (signal): Promise<ToolResult> => {
          if (isBrowserClose) {
            try {
              const bridge = await getPlaywrightBridge();
              return await bridge.callTool(name, args, { signal });
            } catch (error) {
              if (error instanceof ExtensionAbortedError) {
                return mapActiveCallFailureToToolResult(name, getRecentLogs);
              }
              return mapToolFailureToToolResult(error, getRecentLogs);
            } finally {
              await browserManager.close().catch(() => undefined);
            }
          }
          if (adguardToolNameSet.has(name)) {
            const handler = adguardHandlers[name];
            if (!handler) {
              return hiddenToolResult(name);
            }
            try {
              return await handler(args, { signal });
            } catch (error) {
              if (error instanceof ExtensionAbortedError) {
                return mapActiveCallFailureToToolResult(name, getRecentLogs);
              }
              return mapToolFailureToToolResult(error, getRecentLogs);
            }
          }
          try {
            await browserManager.ensureReady({ signal });
            const bridge = await getPlaywrightBridge();
            return await bridge.callTool(name, args, { signal });
          } catch (error) {
            if (error instanceof ExtensionAbortedError) {
              return mapActiveCallFailureToToolResult(name, getRecentLogs);
            }
            return mapToolFailureToToolResult(error, getRecentLogs);
          }
        },
        { signal: callerSignal, deadlineMs: activeCallTimeoutMs },
      );
      try {
        return await queued;
      } catch (error) {
        if (error instanceof QueuedCallClosedError) {
          return sessionClosingToolResult();
        }
        if (error instanceof QueuedCallCancelledError) {
          if (isBrowserClose && shutdownPromise === undefined) {
            state = 'running';
          }
          return cancelledToolResult();
        }
        if (error instanceof ActiveCallAbortedError || error instanceof CallDeadlineExceededError) {
          return mapActiveCallFailureToToolResult(name, getRecentLogs);
        }
        if (error instanceof ExtensionAbortedError) {
          return mapActiveCallFailureToToolResult(name, getRecentLogs);
        }
        return mapToolFailureToToolResult(error, getRecentLogs);
      }
    },

    shutdown(shutdownOptions: { graceMs?: number } = {}): Promise<void> {
      state = 'closing';
      if (!shutdownPromise) {
        const graceMs = shutdownOptions.graceMs ?? WORKER_SHUTDOWN_GRACE_MS;
        shutdownPromise = (async () => {
          await queue.closeAndDrain(graceMs);
          await browserManager.close().catch(() => undefined);
          if (playwrightBridgePromise) {
            const bridge = await playwrightBridgePromise.catch(() => undefined);
            if (bridge) {
              await bridge.close().catch(() => undefined);
            }
          }
        })();
      }
      return shutdownPromise;
    },
  };
}

function createDefaultWorkerToolCoreWithLogs(env: NodeJS.ProcessEnv): {
  toolCore: WorkerToolCore;
  logs: ReturnType<typeof createLogBuffer>;
} {
  const logs = createLogBuffer();
  const browserManager = createBrowserManager({
    profileDir: env.ADGUARD_PROFILE_DIR || DEFAULT_PROFILE_DIR,
    getRecentLogs: () => logs.recent(),
    log: (message) => logs.log(message),
  });
  const toolCore = createWorkerToolCore({
    browserManager,
    workspaceDir: DEFAULT_WORKSPACE_DIR,
    getRecentLogs: () => logs.recent(),
  });
  return { toolCore, logs };
}

export function createDefaultWorkerToolCore(env: NodeJS.ProcessEnv = process.env): WorkerToolCore {
  return createDefaultWorkerToolCoreWithLogs(env).toolCore;
}

export interface WorkerRuntime {
  server: WorkerHttpServer;
  toolCore: WorkerToolCore;
}

export async function shutdownWorker(runtime: WorkerRuntime, graceMs?: number): Promise<void> {
  const server = runtime.server;
  server.beginShutdown();
  try {
    const coreShutdown =
      runtime.toolCore.shutdown?.({ graceMs: graceMs ?? WORKER_SHUTDOWN_GRACE_MS }) ??
      Promise.resolve();
    await coreShutdown;
    await server.closeAllSessions();
  } finally {
    const closePromise = new Promise<void>((resolve, reject) => {
      server.close((error?: Error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
    server.closeIdleConnections?.();
    const deadline = Date.now() + WORKER_SHUTDOWN_RESPONSE_FLUSH_MS;
    while (server.activeRequestCount() > 0 && Date.now() < deadline) {
      await new Promise<void>((resolve) => setTimeout(resolve, WORKER_SHUTDOWN_FLUSH_POLL_MS));
    }
    if (server.activeRequestCount() > 0) {
      server.closeAllConnections?.();
    }
    await closePromise;
  }
}

export function installWorkerSignalHandlers(
  handler: (signal: 'SIGTERM' | 'SIGINT') => void | Promise<void>,
  target: Pick<NodeJS.Process, 'once' | 'off'> = process,
): () => void {
  let fired = false;
  const cleanup = (): void => {
    target.off('SIGTERM', onTerm);
    target.off('SIGINT', onInterrupt);
  };
  const invoke = (signal: 'SIGTERM' | 'SIGINT'): void => {
    if (fired) {
      return;
    }
    fired = true;
    cleanup();
    const result = handler(signal);
    if (result !== undefined) {
      void Promise.resolve(result).catch(() => undefined);
    }
  };
  const onTerm = (): void => invoke('SIGTERM');
  const onInterrupt = (): void => invoke('SIGINT');
  target.once('SIGTERM', onTerm);
  target.once('SIGINT', onInterrupt);
  return cleanup;
}

export async function startWorkerRuntime(
  options: { env?: NodeJS.ProcessEnv; toolCore?: WorkerToolCore; listenPort?: number } = {},
): Promise<WorkerRuntime> {
  const env = options.env ?? process.env;
  const token = env.ADGUARD_WORKER_TOKEN;
  if (!token) {
    throw new Error('ADGUARD_WORKER_TOKEN is required to start the worker');
  }
  prepareRuntimeDirs();
  let logs: ReturnType<typeof createLogBuffer> | undefined;
  let toolCore: WorkerToolCore;
  if (options.toolCore) {
    toolCore = options.toolCore;
  } else {
    const created = createDefaultWorkerToolCoreWithLogs(env);
    toolCore = created.toolCore;
    logs = created.logs;
  }
  const server = createWorkerHttpServer({
    token,
    toolCore,
    getState: () => toolCore.getState?.() ?? 'running',
  });
  const port = options.listenPort ?? WORKER_PORT;
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '0.0.0.0');
  });
  const address = server.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : port;
  const listeningLine = 'AdGuard Agent worker listening on 0.0.0.0:' + String(boundPort);
  if (logs) {
    logs.log(listeningLine);
  } else {
    process.stderr.write(listeningLine + '\n');
  }
  return { server, toolCore };
}

export async function runWorkerMain(
  options: {
    env?: NodeJS.ProcessEnv;
    toolCore?: WorkerToolCore;
    exit?: (code: number) => void;
    signalTarget?: Pick<NodeJS.Process, 'once' | 'off'>;
    listenPort?: number;
  } = {},
): Promise<WorkerRuntime> {
  const runtime = await startWorkerRuntime({
    env: options.env,
    toolCore: options.toolCore,
    listenPort: options.listenPort,
  });
  const exit =
    options.exit ??
    ((code: number): void => {
      process.exitCode = code;
    });
  const remove = installWorkerSignalHandlers(async () => {
    try {
      await shutdownWorker(runtime);
    } finally {
      exit(0);
    }
  }, options.signalTarget ?? process);
  runtime.server.once('close', remove);
  return runtime;
}

export async function startWorkerFromEnv(
  options: { env?: NodeJS.ProcessEnv; toolCore?: WorkerToolCore } = {},
): Promise<http.Server> {
  const runtime = await startWorkerRuntime({
    env: options.env,
    toolCore: options.toolCore,
  });
  return runtime.server;
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(modulePath);
  } catch {
    return path.resolve(entry) === modulePath;
  }
}

if (isDirectExecution()) {
  void runWorkerMain().catch((error: unknown) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(message + '\n');
    process.exitCode = 1;
  });
}
