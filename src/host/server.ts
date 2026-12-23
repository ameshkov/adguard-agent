import type { Readable, Writable } from 'node:stream';
import toolCatalog from '../shared/tool-catalog.json' with { type: 'json' };
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import {
  CancelledBeforeDispatchError,
  PACKAGE_VERSION,
  ToolFailureError,
  reconciliationToolForTool,
  sessionClosingToolResult,
  type ServeConfig,
  type ToolCallOptions,
  type ToolDefinition,
  type ToolResult,
} from '../shared/types.js';
import { attachSession, type AttachSessionOptions, type AttachedSession } from './attach.js';
import { createDockerAdapter, type DockerAdapter } from './docker.js';
import {
  WORKER_TERMINATE_TIMEOUT_MS,
  connectWorkerClient,
  waitForWorkerHealth,
} from './worker-client.js';

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export interface HostRuntime {
  listTools(): Promise<ToolDefinition[]>;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: ToolCallOptions,
  ): Promise<ToolResult>;
  close(): Promise<void>;
}

interface HostRuntimeDeps {
  docker?: DockerAdapter;
  attachSession?: (options: AttachSessionOptions) => Promise<AttachedSession>;
  generateToken?: () => string;
  connectWorkerClient?: typeof connectWorkerClient;
  waitForWorkerHealth?: typeof waitForWorkerHealth;
  log?: (message: string) => void;
}

export interface StdioServerDeps extends HostRuntimeDeps {
  runtime?: HostRuntime;
  stdin?: Readable;
  stdout?: Writable;
  stderr?: Writable;
}

function isHiddenToolName(name: string): boolean {
  return name === 'browser_run_code_unsafe' || name.startsWith('webmcp_');
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function hostErrorToToolResult(error: unknown): ToolResult {
  const prefix = error instanceof ToolFailureError ? error.prefix : '[worker_unhealthy]';
  let message = error instanceof Error ? error.message : String(error);
  message = message.replace(/Bearer\s+[^\s]+/gi, 'Bearer [redacted]');
  return {
    isError: true,
    content: [{ type: 'text', text: prefix + ' ' + message }],
  };
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function createHostRuntime(config: ServeConfig, deps: HostRuntimeDeps = {}): HostRuntime {
  const docker = deps.docker ?? createDockerAdapter();
  const attachFn = deps.attachSession ?? attachSession;
  const log =
    deps.log ??
    ((message: string) => {
      process.stderr.write(message + '\n');
    });
  let attachPromise: Promise<AttachedSession> | undefined;
  let currentSession: AttachedSession | undefined;
  let closing = false;
  const activeCallControllers = new Set<AbortController>();
  const closedClients = new WeakSet<AttachedSession>();
  const cleanupPromises = new WeakMap<AttachedSession, Promise<void>>();

  const sessionClosingError = (): ToolFailureError =>
    new ToolFailureError('[session_closing]', 'Session is closing; the call was not started.');

  const cancelledBeforeDispatchError = (): CancelledBeforeDispatchError =>
    new CancelledBeforeDispatchError('Tool call was cancelled before it started.');

  const cancelledToolResult = (): ToolResult => ({
    isError: true,
    content: [{ type: 'text', text: '[cancelled] Tool call was cancelled before it started.' }],
  });

  const closeClientOnce = async (session: AttachedSession): Promise<void> => {
    if (closedClients.has(session)) {
      return;
    }
    closedClients.add(session);
    try {
      await session.worker.close();
    } catch {
      // Ignore close errors during cleanup.
    }
  };

  const terminateSessionOnce = (session: AttachedSession): Promise<void> => {
    const existing = cleanupPromises.get(session);
    if (existing) {
      return existing;
    }
    const cleanup = (async () => {
      await new Promise<void>((resolve) => {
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
          .then(() => session.worker.terminateSession())
          .then(finish, finish);
      });
      await closeClientOnce(session);
    })();
    cleanupPromises.set(session, cleanup);
    return cleanup;
  };

  const clearSession = (target?: AttachedSession): void => {
    if (
      target === undefined ||
      currentSession === target ||
      (currentSession !== undefined && currentSession.containerId === target.containerId)
    ) {
      currentSession = undefined;
    }
  };

  const ensureAttached = (): Promise<AttachedSession> => {
    if (closing) {
      return Promise.reject(sessionClosingError());
    }
    if (!attachPromise) {
      const created = attachFn({
        config,
        docker,
        generateToken: deps.generateToken,
        connectWorkerClient: deps.connectWorkerClient,
        waitForWorkerHealth: deps.waitForWorkerHealth,
      });
      attachPromise = created;
      created.then(
        (resolved) => {
          if (attachPromise === created) {
            attachPromise = undefined;
          }
          if (closing) {
            void terminateSessionOnce(resolved);
            return;
          }
          currentSession = resolved;
        },
        () => {
          if (attachPromise === created) {
            attachPromise = undefined;
          }
        },
      );
    }
    return attachPromise;
  };

  const throwIfCancelled = (signal?: AbortSignal): void => {
    if (signal?.aborted) {
      throw cancelledBeforeDispatchError();
    }
  };

  const resolveLiveSession = async (signal?: AbortSignal): Promise<AttachedSession> => {
    if (closing) {
      throw sessionClosingError();
    }
    throwIfCancelled(signal);
    if (currentSession) {
      const cached = currentSession;
      const inspected = await docker.inspectContainer(cached.containerName);
      if (closing) {
        throw sessionClosingError();
      }
      throwIfCancelled(signal);
      if (!inspected || !inspected.running || inspected.id !== cached.containerId) {
        clearSession(cached);
        await closeClientOnce(cached);
        if (closing) {
          throw sessionClosingError();
        }
        throwIfCancelled(signal);
        const attached = await ensureAttached();
        if (closing) {
          throw sessionClosingError();
        }
        throwIfCancelled(signal);
        return attached;
      }
      return cached;
    }
    throwIfCancelled(signal);
    const attached = await ensureAttached();
    if (closing) {
      throw sessionClosingError();
    }
    throwIfCancelled(signal);
    return attached;
  };

  const outcomeUnknownResult = (message: string): ToolResult =>
    hostErrorToToolResult(new ToolFailureError('[outcome_unknown]', message));

  const errorText = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  const handleBrowserClose = async (
    live: AttachedSession,
    args: Record<string, unknown> | undefined,
    callController: AbortController,
  ): Promise<ToolResult> => {
    const pinnedContainerId = live.containerId;
    const pinnedContainerName = live.containerName;
    const isSuppressed = (): boolean => closing;
    const suppressOutcome = async (error?: unknown): Promise<ToolResult> => {
      clearSession(live);
      if (closing) {
        await terminateSessionOnce(live);
      } else {
        await closeClientOnce(live);
      }
      const reason =
        error === undefined
          ? closing
            ? 'the host is closing'
            : 'the call was aborted'
          : errorText(error);
      return outcomeUnknownResult('browser_close outcome is unknown: ' + reason + '.');
    };

    if (callController.signal.aborted) {
      return cancelledToolResult();
    }

    let closeResult: ToolResult | undefined;
    let closeError: unknown;
    try {
      closeResult = await live.worker.callTool('browser_close', args, {
        signal: callController.signal,
      });
    } catch (error) {
      closeError = error;
    }
    if (isSuppressed()) {
      return await suppressOutcome(closeError);
    }
    if (closeError instanceof CancelledBeforeDispatchError) {
      return hostErrorToToolResult(closeError);
    }
    if (closeResult && closeResult.isError === true) {
      const first = closeResult.content[0];
      if (first && first.type === 'text' && first.text.startsWith('[session_closing]')) {
        clearSession(live);
        await closeClientOnce(live);
        return closeResult;
      }
    }
    const closeFailed = closeError !== undefined || closeResult?.isError === true;

    const recoverClose = async (): Promise<ToolResult> => {
      const inspected = await docker.inspectContainer(pinnedContainerName);
      if (isSuppressed()) {
        return await suppressOutcome(closeError);
      }
      if (inspected === null || inspected.id !== pinnedContainerId) {
        clearSession(live);
        await closeClientOnce(live);
        return outcomeUnknownResult(
          'browser_close outcome is unknown: the attached container is gone or was replaced.',
        );
      }
      if (isSuppressed()) {
        return await suppressOutcome(closeError);
      }
      const stopResult = await docker.stopContainer(pinnedContainerId);
      if (isSuppressed()) {
        return await suppressOutcome(closeError);
      }
      const removed = await docker.waitForContainerRemoval(pinnedContainerId);
      if (isSuppressed()) {
        return await suppressOutcome(closeError);
      }
      if (stopResult.forced || !removed) {
        if (isSuppressed()) {
          return await suppressOutcome(closeError);
        }
        await docker.forceRemoveContainer(pinnedContainerId);
        log(
          'adguard-agent: browser_close forced termination of container ' +
            pinnedContainerId +
            '; profile flush may be incomplete.',
        );
        clearSession(live);
        await closeClientOnce(live);
        return outcomeUnknownResult(
          'browser_close forced termination of container ' +
            pinnedContainerId +
            '; profile flush may be incomplete, so the outcome is unknown.',
        );
      }
      clearSession(live);
      await closeClientOnce(live);
      if (closeFailed) {
        return outcomeUnknownResult(
          'browser_close failed but stop recovery was attempted and the container stopped cleanly; the close outcome is unknown.' +
            (closeError === undefined ? '' : ' (' + errorText(closeError) + ')'),
        );
      }
      return closeResult!;
    };

    try {
      return await recoverClose();
    } catch (error) {
      if (closing) {
        return await suppressOutcome(error);
      }
      clearSession(live);
      await closeClientOnce(live);
      return outcomeUnknownResult('browser_close stop recovery failed: ' + errorText(error) + '.');
    }
  };

  const packagedToolCatalog = toolCatalog as unknown as ToolDefinition[];

  return {
    async listTools(): Promise<ToolDefinition[]> {
      if (closing) {
        throw sessionClosingError();
      }
      try {
        const session = currentSession ? await resolveLiveSession() : await ensureAttached();
        if (closing) {
          throw sessionClosingError();
        }
        const tools = await session.worker.listTools();
        return tools.filter((tool) => !isHiddenToolName(tool.name));
      } catch (error) {
        if (error instanceof ToolFailureError && error.prefix === '[docker_unavailable]') {
          return packagedToolCatalog.filter((tool) => !isHiddenToolName(tool.name));
        }
        throw error;
      }
    },

    async callTool(
      name: string,
      args?: Record<string, unknown>,
      options?: ToolCallOptions,
    ): Promise<ToolResult> {
      if (closing) {
        return sessionClosingToolResult();
      }
      if (options?.signal?.aborted) {
        return cancelledToolResult();
      }
      if (isHiddenToolName(name)) {
        return hostErrorToToolResult(
          new ToolFailureError('[invalid_input]', 'Tool ' + name + ' is not available.'),
        );
      }
      const callController = new AbortController();
      activeCallControllers.add(callController);
      const callerSignal = options?.signal;
      const onCallerAbort = (): void => callController.abort();
      if (callerSignal) {
        if (callerSignal.aborted) {
          callController.abort();
        } else {
          callerSignal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }
      try {
        try {
          const live = currentSession
            ? await resolveLiveSession(callController.signal)
            : await ensureAttached();
          if (closing) {
            return sessionClosingToolResult();
          }
          if (callController.signal.aborted) {
            return cancelledToolResult();
          }
          if (name === 'browser_close') {
            return await handleBrowserClose(live, args, callController);
          }
          try {
            return await live.worker.callTool(name, args, { signal: callController.signal });
          } catch (error) {
            if (error instanceof ToolFailureError) {
              throw error;
            }
            const reconciliationTool = reconciliationToolForTool(name);
            if (callController.signal.aborted && reconciliationTool === undefined) {
              throw new ToolFailureError(
                '[cancelled]',
                'Tool call "' + name + '" was cancelled after dispatch.',
              );
            }
            const message = error instanceof Error ? error.message : String(error);
            const reconcileText = reconciliationTool
              ? ' Reconcile state with ' + reconciliationTool + ' before retrying.'
              : ' Reconcile state with a read tool before retrying.';
            throw new ToolFailureError(
              '[outcome_unknown]',
              'Worker tool call "' +
                name +
                '" failed after dispatch; outcome is unknown.' +
                reconcileText +
                ' (' +
                message +
                ')',
            );
          }
        } catch (error) {
          return hostErrorToToolResult(error);
        }
      } finally {
        if (callerSignal) {
          callerSignal.removeEventListener('abort', onCallerAbort);
        }
        activeCallControllers.delete(callController);
      }
    },

    async close(): Promise<void> {
      closing = true;
      for (const controller of [...activeCallControllers]) {
        controller.abort();
      }
      const active = currentSession;
      currentSession = undefined;
      if (active) {
        await terminateSessionOnce(active);
      }
    },
  };
}

export async function runStdioServer(
  config: ServeConfig,
  deps: StdioServerDeps = {},
): Promise<void> {
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const runtime = deps.runtime ?? createHostRuntime(config, deps);
  const server = new Server(
    { name: 'adguard-agent', version: PACKAGE_VERSION },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: await runtime.listTools(),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const args = request.params.arguments as Record<string, unknown> | undefined;
    return await runtime.callTool(request.params.name, args, { signal: extra.signal });
  });
  const transport = new StdioServerTransport(stdin, stdout);
  try {
    await server.connect(transport);
  } catch (error) {
    await runtime.close().catch(() => undefined);
    throw error;
  }

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const shutdown = async (): Promise<void> => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      stdin.off('end', onStdinClosed);
      stdin.off('close', onStdinClosed);
      try {
        await runtime.close();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        stderr.write('adguard-agent: ' + message + '\n');
      }
      try {
        await transport.close();
      } catch {
        // Transport may already be closed.
      }
      try {
        await server.close();
      } catch {
        // Server may already be closed.
      }
      resolve();
    };
    const onStdinClosed = (): void => {
      void shutdown();
    };
    stdin.once('end', onStdinClosed);
    stdin.once('close', onStdinClosed);
    if (stdin.readableEnded || stdin.destroyed) {
      void shutdown();
    }
  });
}
