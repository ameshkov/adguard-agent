import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  API_PROTOCOL,
  CancelledBeforeDispatchError,
  PACKAGE_VERSION,
  type ToolDefinition,
  type ToolResult,
  type WorkerToolCore,
} from '../../../src/shared/types.js';
import {
  WORKER_HEALTH_ATTEMPT_TIMEOUT_MS,
  WORKER_HEALTH_INTERVAL_MS,
  WORKER_HEALTH_TIMEOUT_MS,
  WORKER_TERMINATE_TIMEOUT_MS,
  WorkerClosingError,
  connectWorkerClient,
  waitForWorkerHealth,
} from '../../../src/host/worker-client.js';
import { createWorkerHttpServer } from '../../../src/worker/main.js';

const healthBody = {
  ok: true,
  state: 'running',
  protocol: API_PROTOCOL,
  workerVersion: PACKAGE_VERSION,
};

function makeTool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
  };
}

function makeFakeCore(options?: {
  callTool?: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
}) {
  const calls: Array<{ name: string; args?: Record<string, unknown> }> = [];
  const core: WorkerToolCore = {
    listTools: vi.fn(async () => [makeTool('adguard_status')]),
    callTool: vi.fn(async (name, args) => {
      calls.push({ name, args });
      if (options?.callTool) {
        return (await options.callTool(name, args)) as never;
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ name, args: args ?? null }) }],
      };
    }),
  };
  return { core, calls };
}

async function startWorkerServer(token: string, core: WorkerToolCore) {
  const server = createWorkerHttpServer({ token, toolCore: core });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return { server, port: address.port };
}

async function stopServer(server: Server | undefined): Promise<void> {
  if (!server) {
    return;
  }
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

async function settleWithin<T>(promise: Promise<T>, timeoutMs = 1_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error('operation did not settle within ' + String(timeoutMs) + ' ms')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

describe('host worker client', () => {
  const servers: Server[] = [];
  const workers: Array<{ close(): Promise<void> }> = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const worker of workers.splice(0)) {
      await worker.close().catch(() => undefined);
    }
    for (const server of servers.splice(0)) {
      await stopServer(server);
    }
  });

  it('waitForWorkerHealth sends bearer auth, polls every 250 ms with 1 s per-attempt timeout, and returns health on 200', async () => {
    expect(WORKER_HEALTH_TIMEOUT_MS).toBe(30_000);
    expect(WORKER_HEALTH_ATTEMPT_TIMEOUT_MS).toBe(1_000);
    expect(WORKER_HEALTH_INTERVAL_MS).toBe(250);
    const token = 'health-token';
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout');
    let clock = 0;
    const sleeps: number[] = [];
    const fetchCalls: Array<{ url: string; authorization: string | null }> = [];
    let attempt = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      fetchCalls.push({ url: String(input), authorization: headers.get('authorization') });
      attempt += 1;
      if (attempt < 3) {
        return jsonResponse(
          { ok: false, state: 'starting', protocol: 1, workerVersion: PACKAGE_VERSION },
          503,
        );
      }
      return jsonResponse(healthBody);
    }) as typeof fetch;
    const health = await waitForWorkerHealth({
      hostPort: 1234,
      token,
      fetchImpl,
      now: () => clock,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        clock += ms;
      },
    });
    expect(health).toEqual(healthBody);
    expect(fetchCalls).toHaveLength(3);
    for (const call of fetchCalls) {
      expect(call.url).toBe('http://127.0.0.1:1234/health');
      expect(call.authorization).toBe('Bearer ' + token);
    }
    expect(sleeps).toEqual([250, 250]);
    expect(clock).toBe(500);
    expect(timeoutSpy.mock.calls[0]?.[0]).toBe(1_000);
  });

  it('waitForWorkerHealth rejects protocol and worker version mismatches with [session_config_mismatch] and times out at 30 s with logs', async () => {
    const token = 'secret-health-token';
    const fetchCall = vi.fn();
    const protocolFetch = (async () => {
      fetchCall();
      return jsonResponse({ ...healthBody, protocol: 2 });
    }) as typeof fetch;
    await expect(
      waitForWorkerHealth({ hostPort: 1234, token, fetchImpl: protocolFetch }),
    ).rejects.toMatchObject({ prefix: '[session_config_mismatch]' });
    expect(fetchCall).toHaveBeenCalledTimes(1);

    const versionCall = vi.fn();
    const versionFetch = (async () => {
      versionCall();
      return jsonResponse({ ...healthBody, workerVersion: '9.9.9' });
    }) as typeof fetch;
    await expect(
      waitForWorkerHealth({ hostPort: 1234, token, fetchImpl: versionFetch }),
    ).rejects.toMatchObject({ prefix: '[session_config_mismatch]' });
    expect(versionCall).toHaveBeenCalledTimes(1);

    let clock = 0;
    const sleeps: number[] = [];
    const timeoutFetch = (async () =>
      jsonResponse({ ok: false, state: 'starting' }, 503)) as typeof fetch;
    try {
      await waitForWorkerHealth({
        hostPort: 1234,
        token,
        fetchImpl: timeoutFetch,
        getLogs: async () => 'worker-log-line ' + token,
        now: () => clock,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          clock += ms;
        },
      });
      throw new Error('expected timeout');
    } catch (error) {
      expect(error).toMatchObject({ prefix: '[worker_unhealthy]' });
      const message = (error as Error).message;
      expect(message).toContain('30000 ms');
      expect(message).toContain('worker-log-line');
      expect(message).not.toContain(token);
    }
    expect(clock).toBe(30_000);
    expect(sleeps.every((ms) => ms === 250)).toBe(true);
  });

  it('waitForWorkerHealth fails immediately on HTTP 401 and 403 authentication responses without polling or leaking the token or response body', async () => {
    for (const status of [401, 403]) {
      const token = 'secret-health-token-' + status;
      const bodyText = 'sensitive-response-body ' + token;
      const cancel = vi.fn(async () => undefined);
      let attempts = 0;
      let clock = 0;
      const sleeps: number[] = [];
      const fetchImpl = (async () => {
        attempts += 1;
        return {
          status,
          body: { cancel },
          json: async () => ({ error: bodyText }),
          text: async () => bodyText,
        } as unknown as Response;
      }) as typeof fetch;
      try {
        await waitForWorkerHealth({
          hostPort: 1234,
          token,
          fetchImpl,
          now: () => clock,
          sleep: async (ms: number) => {
            sleeps.push(ms);
            clock += ms;
          },
        });
        throw new Error('expected authentication failure');
      } catch (error) {
        expect(error).toMatchObject({ prefix: '[worker_unhealthy]' });
        const message = (error as Error).message;
        expect(message).toMatch(/authentication|Unauthorized|Forbidden/i);
        expect(message).toContain(String(status));
        expect(message).not.toContain(token);
        expect(message).not.toContain('sensitive-response-body');
      }
      expect(attempts).toBe(1);
      expect(sleeps).toEqual([]);
      expect(cancel).toHaveBeenCalledTimes(1);
    }
  });

  it('waitForWorkerHealth throws WorkerClosingError for HTTP 503 closing health with matching protocol and version', async () => {
    const closingBody = {
      ok: false,
      state: 'closing',
      protocol: API_PROTOCOL,
      workerVersion: PACKAGE_VERSION,
    };
    const fetchCall = vi.fn();
    const fetchImpl = (async () => {
      fetchCall();
      return jsonResponse(closingBody, 503);
    }) as typeof fetch;
    try {
      await waitForWorkerHealth({ hostPort: 1234, token: 'closing-token', fetchImpl });
      throw new Error('expected WorkerClosingError');
    } catch (error) {
      expect(error).toBeInstanceOf(WorkerClosingError);
      expect((error as WorkerClosingError).health).toEqual(closingBody);
    }
    expect(fetchCall).toHaveBeenCalledTimes(1);
  });

  it('waitForWorkerHealth rejects protocol or version mismatch in a closing health reply with session_config_mismatch', async () => {
    const closingBody = {
      ok: false,
      state: 'closing',
      protocol: API_PROTOCOL,
      workerVersion: PACKAGE_VERSION,
    };
    for (const body of [
      { ...closingBody, protocol: 2 },
      { ...closingBody, workerVersion: '9.9.9' },
    ]) {
      const fetchCall = vi.fn();
      const fetchImpl = (async () => {
        fetchCall();
        return jsonResponse(body, 503);
      }) as typeof fetch;
      try {
        await waitForWorkerHealth({ hostPort: 1234, token: 'closing-token', fetchImpl });
        throw new Error('expected mismatch');
      } catch (error) {
        expect(error).toMatchObject({ prefix: '[session_config_mismatch]' });
        expect(error).not.toBeInstanceOf(WorkerClosingError);
      }
      expect(fetchCall).toHaveBeenCalledTimes(1);
    }
  });

  it('connectWorkerClient sends Authorization bearer header and exposes listTools, callTool, terminateSession, close — no token in errors', async () => {
    const token = 'bearer-token-value';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const originalFetch = globalThis.fetch;
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) => originalFetch(input, init));
    const client = await connectWorkerClient({ hostPort: started.port, token });
    workers.push(client);
    const sawBearer = fetchSpy.mock.calls.some(([input, init]) => {
      const headers =
        init?.headers !== undefined
          ? new Headers(init.headers)
          : input instanceof Request
            ? input.headers
            : new Headers();
      return headers.get('authorization') === 'Bearer ' + token;
    });
    expect(sawBearer).toBe(true);
    const tools = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['adguard_status']);
    const result = await client.callTool('adguard_status', { key: 'value' });
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify({ name: 'adguard_status', args: { key: 'value' } }) },
    ]);
    await expect(client.terminateSession()).resolves.toBeUndefined();
    await expect(client.close()).resolves.toBeUndefined();

    const errorToken = 'token-inside-worker-error';
    const failingCore = makeFakeCore({
      callTool: async () => {
        throw new Error('worker failed for ' + errorToken);
      },
    });
    const failingStarted = await startWorkerServer(errorToken, failingCore.core);
    servers.push(failingStarted.server);
    const failingClient = await connectWorkerClient({
      hostPort: failingStarted.port,
      token: errorToken,
    });
    workers.push(failingClient);
    try {
      await failingClient.callTool('adguard_status', {});
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({ prefix: '[outcome_unknown]' });
      expect((error as Error).message).not.toContain(errorToken);
    }
    const wrongToken = 'wrong-token-must-not-leak';
    const wrongServer = await startWorkerServer('real-token', fake.core);
    servers.push(wrongServer.server);
    try {
      await connectWorkerClient({ hostPort: wrongServer.port, token: wrongToken });
      throw new Error('expected failure');
    } catch (error) {
      expect((error as Error).message).not.toContain(wrongToken);
    }
  });

  it('connectWorkerClient configures a 300000 ms timeout on worker tool requests', async () => {
    const token = 'timeout-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const callSpy = vi.spyOn(Client.prototype, 'callTool');
    const listSpy = vi.spyOn(Client.prototype, 'listTools');
    const requestSpy = vi.spyOn(
      Client.prototype as unknown as {
        request: (...args: unknown[]) => Promise<unknown>;
      },
      'request',
    );
    const client = await connectWorkerClient({ hostPort: started.port, token });
    workers.push(client);
    await client.listTools();
    await client.callTool('adguard_status', {});
    expect(listSpy).toHaveBeenCalledWith(undefined, { timeout: 300_000 });
    expect(callSpy).toHaveBeenCalledWith({ name: 'adguard_status', arguments: {} }, undefined, {
      timeout: 300_000,
    });
    const toolRequests = requestSpy.mock.calls.filter((args) => {
      const request = args[0] as { method?: string } | undefined;
      return request?.method === 'tools/list' || request?.method === 'tools/call';
    });
    expect(toolRequests.length).toBeGreaterThanOrEqual(2);
    for (const call of toolRequests) {
      expect(call[2]).toMatchObject({ timeout: 300_000 });
    }
  });

  it('terminateSession enforces a 2-second deadline and still closes client', async () => {
    expect(WORKER_TERMINATE_TIMEOUT_MS).toBe(2_000);
    const token = 'terminate-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const client = await connectWorkerClient({ hostPort: started.port, token });
    workers.push(client);
    const terminateSpy = vi
      .spyOn(StreamableHTTPClientTransport.prototype, 'terminateSession')
      .mockImplementation(() => new Promise<void>(() => undefined));
    const closeSpy = vi.spyOn(Client.prototype, 'close');
    vi.useFakeTimers();
    let settled = false;
    const terminated = client.terminateSession().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await terminated;
    expect(settled).toBe(true);
    expect(terminateSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('callTool reinitializes the MCP session and sends once after explicit session-not-found rejection', async () => {
    const token = 'reinit-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const originalFetch = globalThis.fetch;
    let toolCallAttempts = 0;
    let initializeRequests = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      let bodyText = '';
      if (init?.body !== undefined) {
        bodyText = String(init.body);
      } else if (input instanceof Request) {
        bodyText = await input.clone().text();
      }
      if (bodyText.includes('"initialize"')) {
        initializeRequests += 1;
      }
      if (bodyText.includes('"tools/call"')) {
        toolCallAttempts += 1;
        if (toolCallAttempts === 1) {
          return jsonResponse(
            { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
            404,
          );
        }
      }
      return originalFetch(input, init);
    });
    try {
      const client = await connectWorkerClient({ hostPort: started.port, token });
      workers.push(client);
      const result = await client.callTool('adguard_set_setting', {
        key: 'hide-rate-block',
        value: true,
      });
      expect(result.content).toEqual([
        {
          type: 'text',
          text: JSON.stringify({
            name: 'adguard_set_setting',
            args: { key: 'hide-rate-block', value: true },
          }),
        },
      ]);
      expect(toolCallAttempts).toBe(2);
      expect(initializeRequests).toBe(2);
      expect(fake.calls).toHaveLength(1);
      expect(fake.calls[0]).toEqual({
        name: 'adguard_set_setting',
        args: { key: 'hide-rate-block', value: true },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('callTool returns outcome_unknown without resend on transport loss, timeout, or abort after dispatch', async () => {
    const token = 'no-replay-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const originalFetch = globalThis.fetch;
    let attempts = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const bodyText =
        init?.body !== undefined
          ? String(init.body)
          : input instanceof Request
            ? await input.clone().text()
            : '';
      if (bodyText.includes('"tools/call"')) {
        attempts += 1;
        throw new Error('socket closed after dispatch');
      }
      return originalFetch(input, init);
    });
    try {
      const client = await connectWorkerClient({ hostPort: started.port, token });
      workers.push(client);
      await expect(
        client.callTool('adguard_set_setting', { key: 'hide-rate-block', value: true }),
      ).rejects.toMatchObject({ prefix: '[outcome_unknown]' });
      expect(attempts).toBe(1);
      expect(fake.calls).toHaveLength(0);
    } finally {
      fetchSpy.mockRestore();
    }

    const timeoutFake = makeFakeCore();
    const timeoutStarted = await startWorkerServer('timeout-no-replay', timeoutFake.core);
    servers.push(timeoutStarted.server);
    const timeoutClient = await connectWorkerClient({
      hostPort: timeoutStarted.port,
      token: 'timeout-no-replay',
    });
    workers.push(timeoutClient);
    const callSpy = vi
      .spyOn(Client.prototype, 'callTool')
      .mockRejectedValueOnce(new DOMException('The operation timed out', 'TimeoutError'));
    try {
      await expect(
        timeoutClient.callTool('adguard_set_setting', { key: 'hide-rate-block', value: true }),
      ).rejects.toMatchObject({ prefix: '[outcome_unknown]' });
      expect(callSpy).toHaveBeenCalledTimes(1);
      expect(timeoutFake.calls).toHaveLength(0);
    } finally {
      callSpy.mockRestore();
    }

    const abortFake = makeFakeCore({
      callTool: () => new Promise(() => undefined),
    });
    const abortStarted = await startWorkerServer('abort-no-replay', abortFake.core);
    servers.push(abortStarted.server);
    const abortClient = await connectWorkerClient({
      hostPort: abortStarted.port,
      token: 'abort-no-replay',
    });
    workers.push(abortClient);
    const controller = new AbortController();
    const pending = abortClient.callTool(
      'adguard_set_setting',
      { key: 'hide-rate-block', value: true },
      { signal: controller.signal },
    );
    for (let attempt = 0; attempt < 50 && abortFake.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    controller.abort();
    await expect(pending).rejects.toMatchObject({ prefix: '[outcome_unknown]' });
    expect(abortFake.calls.length).toBeLessThanOrEqual(1);
  });

  it('callTool does not resend twice on a second session-not-found rejection', async () => {
    const token = 'twice-not-found';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const originalFetch = globalThis.fetch;
    let attempts = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const bodyText =
        init?.body !== undefined
          ? String(init.body)
          : input instanceof Request
            ? await input.clone().text()
            : '';
      if (bodyText.includes('"tools/call"')) {
        attempts += 1;
        return jsonResponse(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
          404,
        );
      }
      return originalFetch(input, init);
    });
    try {
      const client = await connectWorkerClient({ hostPort: started.port, token });
      workers.push(client);
      await expect(
        client.callTool('adguard_set_setting', { key: 'hide-rate-block', value: true }),
      ).rejects.toMatchObject({ prefix: '[outcome_unknown]' });
      expect(attempts).toBe(2);
      expect(fake.calls).toHaveLength(0);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('callTool forwards AbortSignal to worker request and names reconciliation read tool in outcome_unknown errors', async () => {
    const fake = makeFakeCore();
    const started = await startWorkerServer('signal-token', fake.core);
    servers.push(started.server);
    const client = await connectWorkerClient({ hostPort: started.port, token: 'signal-token' });
    workers.push(client);
    const callSpy = vi.spyOn(Client.prototype, 'callTool');
    const controller = new AbortController();
    await client.callTool(
      'adguard_set_setting',
      { key: 'hide-rate-block', value: true },
      { signal: controller.signal },
    );
    expect(callSpy).toHaveBeenCalledWith(
      { name: 'adguard_set_setting', arguments: { key: 'hide-rate-block', value: true } },
      undefined,
      expect.objectContaining({ timeout: 300_000, signal: controller.signal }),
    );
    callSpy.mockRestore();

    const failingFake = makeFakeCore({
      callTool: async () => {
        throw new Error('worker failed after dispatch');
      },
    });
    const failingStarted = await startWorkerServer('reconcile-token', failingFake.core);
    servers.push(failingStarted.server);
    const failingClient = await connectWorkerClient({
      hostPort: failingStarted.port,
      token: 'reconcile-token',
    });
    workers.push(failingClient);
    try {
      await failingClient.callTool('adguard_set_setting', {
        key: 'hide-rate-block',
        value: true,
      });
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({ prefix: '[outcome_unknown]' });
      expect((error as Error).message).toContain('adguard_get_settings');
    }
    try {
      await failingClient.callTool('adguard_add_custom_filter', {
        url: 'https://example.com/filter.txt',
      });
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toMatchObject({ prefix: '[outcome_unknown]' });
      expect((error as Error).message).toContain('adguard_get_filters');
    }
  });

  it('listTools reinitializes the MCP session and sends once after explicit session-not-found rejection', async () => {
    const token = 'list-reinit-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const originalFetch = globalThis.fetch;
    let initializeRequests = 0;
    let listAttempts = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const bodyText =
        init?.body !== undefined
          ? String(init.body)
          : input instanceof Request
            ? await input.clone().text()
            : '';
      if (bodyText.includes('"initialize"')) {
        initializeRequests += 1;
      }
      if (bodyText.includes('"tools/list"')) {
        listAttempts += 1;
        if (listAttempts === 1) {
          return jsonResponse(
            { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
            404,
          );
        }
      }
      return originalFetch(input, init);
    });
    try {
      const client = await connectWorkerClient({ hostPort: started.port, token });
      workers.push(client);
      const tools = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(['adguard_status']);
      expect(listAttempts).toBe(2);
      expect(initializeRequests).toBe(2);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('listTools and callTool share one in-flight session reinitialization after session expiry', async () => {
    const token = 'shared-reinit-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const originalFetch = globalThis.fetch;
    let initializeRequests = 0;
    let firstListAttempts = 0;
    let firstCallAttempts = 0;
    let observedFirstWave = 0;
    let releaseFirstWave: () => void = () => undefined;
    const firstWaveSeen = new Promise<void>((resolve) => {
      releaseFirstWave = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const bodyText =
        init?.body !== undefined
          ? String(init.body)
          : input instanceof Request
            ? await input.clone().text()
            : '';
      if (bodyText.includes('"initialize"')) {
        initializeRequests += 1;
      }
      if (bodyText.includes('"tools/list"') && firstListAttempts === 0) {
        firstListAttempts += 1;
        observedFirstWave += 1;
        if (observedFirstWave === 2) {
          releaseFirstWave();
        }
        await firstWaveSeen;
        return jsonResponse(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
          404,
        );
      }
      if (bodyText.includes('"tools/call"') && firstCallAttempts === 0) {
        firstCallAttempts += 1;
        observedFirstWave += 1;
        if (observedFirstWave === 2) {
          releaseFirstWave();
        }
        await firstWaveSeen;
        return jsonResponse(
          { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
          404,
        );
      }
      if (bodyText.includes('"tools/list"')) {
        firstListAttempts += 1;
      }
      if (bodyText.includes('"tools/call"')) {
        firstCallAttempts += 1;
      }
      return originalFetch(input, init);
    });
    try {
      const client = await connectWorkerClient({ hostPort: started.port, token });
      workers.push(client);
      const [tools, result] = await Promise.all([
        client.listTools(),
        client.callTool('adguard_set_setting', { key: 'hide-rate-block', value: true }),
      ]);
      expect(tools.map((tool) => tool.name)).toEqual(['adguard_status']);
      expect(result.content).toEqual([
        {
          type: 'text',
          text: JSON.stringify({
            name: 'adguard_set_setting',
            args: { key: 'hide-rate-block', value: true },
          }),
        },
      ]);
      expect(initializeRequests).toBe(2);
      expect(firstListAttempts).toBe(2);
      expect(firstCallAttempts).toBe(2);
      expect(fake.calls).toHaveLength(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('concurrent tool calls after session expiry each dispatch once with one replacement session and no false outcome_unknown', async () => {
    const token = 'concurrent-calls-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const originalFetch = globalThis.fetch;
    let initializeRequests = 0;
    let callRequests = 0;
    let releaseFirstWave: () => void = () => undefined;
    const firstWaveSeen = new Promise<void>((resolve) => {
      releaseFirstWave = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const bodyText =
        init?.body !== undefined
          ? String(init.body)
          : input instanceof Request
            ? await input.clone().text()
            : '';
      if (bodyText.includes('"initialize"')) {
        initializeRequests += 1;
      }
      if (bodyText.includes('"tools/call"')) {
        callRequests += 1;
        if (callRequests <= 2) {
          if (callRequests === 2) {
            releaseFirstWave();
          }
          await firstWaveSeen;
          return jsonResponse(
            { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
            404,
          );
        }
      }
      return originalFetch(input, init);
    });
    try {
      const client = await connectWorkerClient({ hostPort: started.port, token });
      workers.push(client);
      const [first, second] = await Promise.all([
        client.callTool('adguard_set_setting', { key: 'hide-rate-block', value: true }),
        client.callTool('adguard_set_setting', {
          key: 'stealth-remove-x-client',
          value: false,
        }),
      ]);
      expect(first.isError).toBeUndefined();
      expect(second.isError).toBeUndefined();
      expect(initializeRequests).toBe(2);
      expect(callRequests).toBe(4);
      expect(fake.calls).toHaveLength(2);
      expect(fake.calls).toEqual(
        expect.arrayContaining([
          { name: 'adguard_set_setting', args: { key: 'hide-rate-block', value: true } },
          {
            name: 'adguard_set_setting',
            args: { key: 'stealth-remove-x-client', value: false },
          },
        ]),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('failed reconnect leaves no stale session installed and a later call retries and succeeds', async () => {
    const token = 'failed-reconnect-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const originalFetch = globalThis.fetch;
    let initializeRequests = 0;
    let callRequests = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const bodyText =
        init?.body !== undefined
          ? String(init.body)
          : input instanceof Request
            ? await input.clone().text()
            : '';
      if (bodyText.includes('"initialize"')) {
        initializeRequests += 1;
        if (initializeRequests === 2) {
          throw new Error('reconnect initialize failed');
        }
      }
      if (bodyText.includes('"tools/call"')) {
        callRequests += 1;
        if (callRequests === 1) {
          return jsonResponse(
            { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
            404,
          );
        }
      }
      return originalFetch(input, init);
    });
    try {
      const client = await connectWorkerClient({ hostPort: started.port, token });
      workers.push(client);
      await expect(
        client.callTool('adguard_set_setting', { key: 'hide-rate-block', value: true }),
      ).rejects.toMatchObject({ prefix: '[worker_unhealthy]' });
      expect(initializeRequests).toBe(2);
      expect(callRequests).toBe(1);
      expect(fake.calls).toHaveLength(0);

      const result = await client.callTool('adguard_status', {});
      expect(result.content).toEqual([
        { type: 'text', text: JSON.stringify({ name: 'adguard_status', args: {} }) },
      ]);
      expect(initializeRequests).toBe(3);
      expect(callRequests).toBe(2);
      expect(fake.calls).toEqual([{ name: 'adguard_status', args: {} }]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('late reconnect after close or terminateSession closes the new client without installing it', async () => {
    for (const method of ['close', 'terminateSession'] as const) {
      const token = 'late-reconnect-' + method;
      const fake = makeFakeCore();
      const started = await startWorkerServer(token, fake.core);
      servers.push(started.server);
      const originalFetch = globalThis.fetch;
      let initializeRequests = 0;
      let callRequests = 0;
      let reconnectStarted: () => void = () => undefined;
      const reconnectSeen = new Promise<void>((resolve) => {
        reconnectStarted = resolve;
      });
      let releaseReconnect: () => void = () => undefined;
      const reconnectGate = new Promise<void>((resolve) => {
        releaseReconnect = resolve;
      });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const bodyText =
          init?.body !== undefined
            ? String(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : '';
        if (bodyText.includes('"initialize"')) {
          initializeRequests += 1;
          if (initializeRequests === 2) {
            reconnectStarted();
            await reconnectGate;
          }
        }
        if (bodyText.includes('"tools/call"')) {
          callRequests += 1;
          if (callRequests === 1) {
            return jsonResponse(
              { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
              404,
            );
          }
        }
        return originalFetch(input, init);
      });
      const closeSpy = vi.spyOn(Client.prototype, 'close');
      try {
        const client = await connectWorkerClient({ hostPort: started.port, token });
        workers.push(client);
        const pending = client.callTool('adguard_set_setting', {
          key: 'hide-rate-block',
          value: true,
        });
        const observed = pending.catch((error: unknown) => error);
        await reconnectSeen;
        await client[method]();
        const closedBeforeRelease = closeSpy.mock.calls.length;
        releaseReconnect();
        await observed;
        const startedWaiting = Date.now();
        while (closeSpy.mock.calls.length < closedBeforeRelease + 1) {
          if (Date.now() - startedWaiting > 2_000) {
            throw new Error('late reconnect client was not closed');
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(closeSpy.mock.calls.length).toBeGreaterThanOrEqual(closedBeforeRelease + 1);
        expect(initializeRequests).toBe(2);
        await expect(client.callTool('adguard_status', {})).rejects.toBeInstanceOf(Error);
        expect(initializeRequests).toBe(2);
        expect(fake.calls).toHaveLength(0);
      } finally {
        closeSpy.mockRestore();
        fetchSpy.mockRestore();
      }
    }
  });

  it('callTool returns [cancelled] before dispatch when the signal is already aborted', async () => {
    const token = 'pre-aborted-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const client = await connectWorkerClient({ hostPort: started.port, token });
    workers.push(client);
    const controller = new AbortController();
    controller.abort();
    const cases: Array<[string, Record<string, unknown>]> = [
      ['adguard_get_settings', {}],
      ['adguard_status', {}],
      ['browser_take_screenshot', {}],
      ['adguard_set_setting', { key: 'hide-rate-block', value: true }],
    ];
    for (const [name, args] of cases) {
      const error = await client
        .callTool(name, args, { signal: controller.signal })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CancelledBeforeDispatchError);
      expect(error).toMatchObject({ prefix: '[cancelled]' });
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('callTool classifies aborted non-mutations after dispatch as [cancelled] and mutations as outcome_unknown', async () => {
    const token = 'post-dispatch-abort-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const client = await connectWorkerClient({ hostPort: started.port, token });
    workers.push(client);
    const callSpy = vi.spyOn(Client.prototype, 'callTool');
    try {
      for (const name of ['adguard_get_settings', 'adguard_status', 'browser_take_screenshot']) {
        let markStarted: () => void = () => undefined;
        const startedCall = new Promise<void>((resolve) => {
          markStarted = resolve;
        });
        callSpy.mockImplementationOnce(async (_request, _schema, options) => {
          const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
          markStarted();
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              resolve();
              return;
            }
            signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          throw new DOMException('The operation was aborted.', 'AbortError');
        });
        const controller = new AbortController();
        const pending = client.callTool(name, {}, { signal: controller.signal });
        await startedCall;
        controller.abort();
        const error = await pending.catch((caught: unknown) => caught);
        expect(error).not.toBeInstanceOf(CancelledBeforeDispatchError);
        expect(error).toMatchObject({ prefix: '[cancelled]' });
      }

      let markMutationStarted: () => void = () => undefined;
      const mutationStarted = new Promise<void>((resolve) => {
        markMutationStarted = resolve;
      });
      callSpy.mockImplementationOnce(async (_request, _schema, options) => {
        const signal = (options as { signal?: AbortSignal } | undefined)?.signal;
        markMutationStarted();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) {
            resolve();
            return;
          }
          signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        throw new DOMException('The operation was aborted.', 'AbortError');
      });
      const mutationController = new AbortController();
      const mutationPending = client.callTool(
        'adguard_set_setting',
        { key: 'hide-rate-block', value: true },
        { signal: mutationController.signal },
      );
      await mutationStarted;
      mutationController.abort();
      try {
        await mutationPending;
        throw new Error('expected mutation abort failure');
      } catch (error) {
        expect(error).toMatchObject({ prefix: '[outcome_unknown]' });
        expect((error as Error).message).toContain('adguard_get_settings');
      }
      expect(callSpy).toHaveBeenCalledTimes(4);
      expect(fake.calls).toHaveLength(0);
    } finally {
      callSpy.mockRestore();
    }
  });

  it('callTool returns [cancelled] for a mutation without reinitialization or resend when cancelled after session-not-found', async () => {
    const token = 'cancel-before-reinit-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const client = await connectWorkerClient({ hostPort: started.port, token });
    workers.push(client);
    const controller = new AbortController();
    const callSpy = vi.spyOn(Client.prototype, 'callTool').mockImplementationOnce(async () => {
      controller.abort();
      throw new StreamableHTTPError(404, 'Session not found');
    });
    const connectSpy = vi.spyOn(Client.prototype, 'connect');
    try {
      const error = await client
        .callTool(
          'adguard_set_setting',
          { key: 'hide-rate-block', value: true },
          { signal: controller.signal },
        )
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CancelledBeforeDispatchError);
      expect(error).toMatchObject({ prefix: '[cancelled]' });
      expect(callSpy).toHaveBeenCalledTimes(1);
      expect(connectSpy).not.toHaveBeenCalled();
      expect(fake.calls).toHaveLength(0);
    } finally {
      connectSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  it('callTool returns [cancelled] for a mutation cancelled after reinitialization before resend', async () => {
    const token = 'cancel-after-reinit-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const client = await connectWorkerClient({ hostPort: started.port, token });
    workers.push(client);
    const controller = new AbortController();
    const callSpy = vi
      .spyOn(Client.prototype, 'callTool')
      .mockRejectedValueOnce(new StreamableHTTPError(404, 'Session not found'));
    const originalConnect = Client.prototype.connect;
    let reinitConnects = 0;
    const connectSpy = vi.spyOn(Client.prototype, 'connect').mockImplementation(async function (
      this: Client,
      ...args: Parameters<Client['connect']>
    ) {
      const result = await originalConnect.apply(this, args);
      reinitConnects += 1;
      controller.abort();
      return result;
    });
    try {
      const error = await client
        .callTool(
          'adguard_set_setting',
          { key: 'hide-rate-block', value: true },
          { signal: controller.signal },
        )
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(CancelledBeforeDispatchError);
      expect(error).toMatchObject({ prefix: '[cancelled]' });
      expect(callSpy).toHaveBeenCalledTimes(1);
      expect(reinitConnects).toBe(1);
      expect(fake.calls).toHaveLength(0);
    } finally {
      connectSpy.mockRestore();
      callSpy.mockRestore();
    }
  });

  it('callTool preserves an already-settled successful result when the signal aborts', async () => {
    const token = 'settled-result-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const client = await connectWorkerClient({ hostPort: started.port, token });
    workers.push(client);
    const controller = new AbortController();
    let markStarted: () => void = () => undefined;
    const startedCall = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseResult: (result: ToolResult) => void = () => undefined;
    const deferred = new Promise<ToolResult>((resolve) => {
      releaseResult = resolve;
    });
    const callSpy = vi.spyOn(Client.prototype, 'callTool').mockImplementationOnce(() => {
      markStarted();
      return deferred;
    });
    try {
      const settled: ToolResult = { content: [{ type: 'text', text: 'settled-ok' }] };
      const pending = client.callTool('adguard_get_settings', {}, { signal: controller.signal });
      await startedCall;
      releaseResult(settled);
      controller.abort();
      await expect(pending).resolves.toEqual(settled);
      expect(callSpy).toHaveBeenCalledTimes(1);
    } finally {
      callSpy.mockRestore();
    }
  });

  it('aborting callers during a shared reconnect returns [cancelled] promptly without resend while another caller finishes', async () => {
    const token = 'abort-pending-reconnect-token';
    const fake = makeFakeCore();
    const started = await startWorkerServer(token, fake.core);
    servers.push(started.server);
    const originalFetch = globalThis.fetch;
    let initializeRequests = 0;
    let callRequests = 0;
    let reconnectStarted: () => void = () => undefined;
    const reconnectSeen = new Promise<void>((resolve) => {
      reconnectStarted = resolve;
    });
    let releaseReconnect: () => void = () => undefined;
    const reconnectGate = new Promise<void>((resolve) => {
      releaseReconnect = resolve;
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const bodyText =
        init?.body !== undefined
          ? String(init.body)
          : input instanceof Request
            ? await input.clone().text()
            : '';
      if (bodyText.includes('"initialize"')) {
        initializeRequests += 1;
        if (initializeRequests === 2) {
          reconnectStarted();
          await reconnectGate;
        }
      }
      if (bodyText.includes('"tools/call"')) {
        callRequests += 1;
        if (callRequests === 1) {
          return jsonResponse(
            { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
            404,
          );
        }
      }
      return originalFetch(input, init);
    });
    try {
      const client = await connectWorkerClient({ hostPort: started.port, token });
      workers.push(client);
      const firstController = new AbortController();
      const firstObserved = client
        .callTool(
          'adguard_set_setting',
          { key: 'hide-rate-block', value: true },
          { signal: firstController.signal },
        )
        .catch((error: unknown) => error);
      await reconnectSeen;
      const second = client.callTool('adguard_status', {});
      const thirdController = new AbortController();
      const thirdObserved = client
        .callTool('adguard_get_settings', {}, { signal: thirdController.signal })
        .catch((error: unknown) => error);
      firstController.abort();
      thirdController.abort();
      const [firstError, thirdError] = await settleWithin(
        Promise.all([firstObserved, thirdObserved]),
      );
      expect(firstError).toBeInstanceOf(CancelledBeforeDispatchError);
      expect(firstError).toMatchObject({ prefix: '[cancelled]' });
      expect(thirdError).toBeInstanceOf(CancelledBeforeDispatchError);
      expect(thirdError).toMatchObject({ prefix: '[cancelled]' });
      expect(callRequests).toBe(1);
      expect(fake.calls).toHaveLength(0);
      releaseReconnect();
      const result = await second;
      expect(result.content).toEqual([
        { type: 'text', text: JSON.stringify({ name: 'adguard_status', args: {} }) },
      ]);
      expect(initializeRequests).toBe(2);
      expect(callRequests).toBe(2);
      expect(fake.calls).toEqual([{ name: 'adguard_status', args: {} }]);
    } finally {
      releaseReconnect();
      fetchSpy.mockRestore();
    }
  });

  it('close and terminateSession abort a pending reconnect handshake and dispose the pending client', async () => {
    for (const method of ['close', 'terminateSession'] as const) {
      const token = 'close-pending-reconnect-' + method;
      const fake = makeFakeCore();
      const started = await startWorkerServer(token, fake.core);
      servers.push(started.server);
      const originalFetch = globalThis.fetch;
      let initializeRequests = 0;
      let callRequests = 0;
      let reconnectStarted: () => void = () => undefined;
      const reconnectSeen = new Promise<void>((resolve) => {
        reconnectStarted = resolve;
      });
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const bodyText =
          init?.body !== undefined
            ? String(init.body)
            : input instanceof Request
              ? await input.clone().text()
              : '';
        if (bodyText.includes('"initialize"')) {
          initializeRequests += 1;
          if (initializeRequests === 2) {
            reconnectStarted();
            const signal = init?.signal;
            await new Promise<void>((_resolve, reject) => {
              const abort = (): void => {
                reject(new DOMException('The operation was aborted.', 'AbortError'));
              };
              if (signal?.aborted) {
                abort();
                return;
              }
              signal?.addEventListener('abort', abort, { once: true });
            });
          }
        }
        if (bodyText.includes('"tools/call"')) {
          callRequests += 1;
          if (callRequests === 1) {
            return jsonResponse(
              { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null },
              404,
            );
          }
        }
        return originalFetch(input, init);
      });
      const closeSpy = vi.spyOn(Client.prototype, 'close');
      try {
        const client = await connectWorkerClient({ hostPort: started.port, token });
        workers.push(client);
        const pending = client.callTool('adguard_set_setting', {
          key: 'hide-rate-block',
          value: true,
        });
        const observed = pending.catch((error: unknown) => error);
        await reconnectSeen;
        closeSpy.mockClear();
        await client[method]();
        const error = await settleWithin(observed);
        expect(error).toBeInstanceOf(Error);
        expect(callRequests).toBe(1);
        expect(fake.calls).toHaveLength(0);
        const startedWaiting = Date.now();
        while (closeSpy.mock.calls.length < 1) {
          if (Date.now() - startedWaiting > 2_000) {
            throw new Error('pending reconnect client was not disposed');
          }
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        expect(closeSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
        expect(initializeRequests).toBe(2);
        await expect(client.callTool('adguard_status', {})).rejects.toBeInstanceOf(Error);
        expect(initializeRequests).toBe(2);
        expect(fake.calls).toHaveLength(0);
      } finally {
        closeSpy.mockRestore();
        fetchSpy.mockRestore();
      }
    }
  });
});
