import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { request as httpRequest, type Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  API_PROTOCOL,
  PACKAGE_VERSION,
  type ToolCallOptions,
  type WorkerToolCore,
} from '../../../src/shared/types.js';
import { createLogBuffer, createWorkerHttpServer } from '../../../src/worker/main.js';

interface FakeCore {
  core: WorkerToolCore;
  listCalls: number;
  callCalls: Array<{ name: string; args: Record<string, unknown> | undefined }>;
  callOptions: Array<ToolCallOptions | undefined>;
  onCall?: (
    name: string,
    args: Record<string, unknown> | undefined,
    options?: ToolCallOptions,
  ) => Promise<unknown>;
}

function createFakeCore(): FakeCore {
  const fake: FakeCore = {
    listCalls: 0,
    callCalls: [],
    callOptions: [],
    core: {
      async listTools() {
        fake.listCalls += 1;
        return [
          {
            name: 'adguard_status',
            description: 'Get AdGuard status',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          },
        ];
      },
      async callTool(name, args, options) {
        fake.callCalls.push({ name, args });
        fake.callOptions.push(options);
        if (fake.onCall) {
          return (await fake.onCall(name, args, options)) as never;
        }
        return {
          content: [{ type: 'text', text: JSON.stringify({ name, args: args ?? null }) }],
        };
      },
    },
  };
  return fake;
}

async function startServer(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return 'http://127.0.0.1:' + address.port;
}

async function stopServer(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('worker http server', () => {
  const servers: Server[] = [];
  const clients: Client[] = [];

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      await client.close().catch(() => undefined);
    }
    for (const server of servers.splice(0)) {
      await stopServer(server);
    }
  });

  it('health and mcp reject missing and wrong bearer tokens with 401', async () => {
    const token = 'worker-secret-token';
    const fake = createFakeCore();
    const server = createWorkerHttpServer({ token, toolCore: fake.core });
    servers.push(server);
    const baseUrl = await startServer(server);

    for (const headers of [{}, { Authorization: 'Bearer wrong-token' }]) {
      const health = await fetch(baseUrl + '/health', { headers });
      expect(health.status).toBe(401);
      const healthText = await health.text();
      expect(healthText).not.toContain(token);

      const mcp = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '1.0.0' },
          },
        }),
      });
      expect(mcp.status).toBe(401);
      const mcpText = await mcp.text();
      expect(mcpText).not.toContain(token);
    }
    expect(fake.listCalls).toBe(0);
    expect(fake.callCalls).toHaveLength(0);
  });

  it('worker health and mcp reject unauthorized requests without echoing the token', async () => {
    const token = 'unauthorized-secret-token';
    const stderrChunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const fake = createFakeCore();
      const server = createWorkerHttpServer({ token, toolCore: fake.core });
      servers.push(server);
      const baseUrl = await startServer(server);
      for (const headers of [{}, { Authorization: 'Bearer wrong-token' }]) {
        const health = await fetch(baseUrl + '/health', { headers });
        expect(health.status).toBe(401);
        expect(await health.text()).not.toContain(token);

        const mcp = await fetch(baseUrl + '/mcp', {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-06-18',
              capabilities: {},
              clientInfo: { name: 'test', version: '1.0.0' },
            },
          }),
        });
        expect(mcp.status).toBe(401);
        expect(await mcp.text()).not.toContain(token);
      }
      expect(stderrChunks.join('')).not.toContain(token);
      expect(fake.listCalls).toBe(0);
      expect(fake.callCalls).toHaveLength(0);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it('health returns exact running body with protocol and package version', async () => {
    const token = 'health-token';
    const fake = createFakeCore();
    const server = createWorkerHttpServer({ token, toolCore: fake.core });
    servers.push(server);
    const baseUrl = await startServer(server);
    const response = await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + token },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      ok: true,
      state: 'running',
      protocol: API_PROTOCOL,
      workerVersion: PACKAGE_VERSION,
    });
  });

  it('health returns 503 closing body with ok false and state closing when worker state is closing', async () => {
    const token = 'closing-health-token';
    const fake = createFakeCore();
    const server = createWorkerHttpServer({
      token,
      toolCore: fake.core,
      getState: () => 'closing',
    });
    servers.push(server);
    const baseUrl = await startServer(server);
    const response = await fetch(baseUrl + '/health', {
      headers: { Authorization: 'Bearer ' + token },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      ok: false,
      state: 'closing',
      protocol: API_PROTOCOL,
      workerVersion: PACKAGE_VERSION,
    });
  });

  it('beginShutdown marks health closing and rejects new MCP work while keeping the listener open', async () => {
    const token = 'begin-shutdown-token';
    const fake = createFakeCore();
    const server = createWorkerHttpServer({
      token,
      toolCore: fake.core,
      getState: () => 'running',
    });
    servers.push(server);
    const baseUrl = await startServer(server);
    const initialized = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'begin-shutdown-client', version: '1.0.0' },
        },
      }),
    });
    expect(initialized.status).toBe(200);
    const sessionId = initialized.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    await initialized.body?.cancel();

    server.beginShutdown();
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
    const callResponse = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId!,
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'adguard_status', arguments: {} },
      }),
    });
    expect(callResponse.status).toBe(503);
    expect(await callResponse.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Worker is closing' },
      id: null,
    });
    const initializeResponse = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'begin-shutdown-client-2', version: '1.0.0' },
        },
      }),
    });
    expect(initializeResponse.status).toBe(503);
    await initializeResponse.body?.cancel();
    expect(fake.callCalls).toHaveLength(0);
    expect(fake.listCalls).toBe(0);
    expect(server.listening).toBe(true);
  });

  it('mcp sessions expire after the idle timeout and explicitly close transport and server', async () => {
    const token = 'idle-token';
    const fake = createFakeCore();
    const server = createWorkerHttpServer({
      token,
      toolCore: fake.core,
      idleSessionTimeoutMs: 100,
      idleReaperIntervalMs: 5,
    });
    servers.push(server);
    const baseUrl = await startServer(server);
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    });
    const client = new Client({ name: 'idle-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(transport);
    const sessionId = transport.sessionId;
    expect(sessionId).toBeTruthy();
    expect(server.sessionCount()).toBe(1);
    const transportClose = vi.spyOn(StreamableHTTPServerTransport.prototype, 'close');
    const serverClose = vi.spyOn(McpServer.prototype, 'close');
    try {
      await waitFor(() => server.sessionCount() === 0);
      expect(transportClose).toHaveBeenCalled();
      expect(serverClose).toHaveBeenCalled();
      const response = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          'mcp-session-id': sessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Session not found' },
        id: null,
      });
    } finally {
      transportClose.mockRestore();
      serverClose.mockRestore();
    }
  });

  it('session activity resets the idle timer', async () => {
    let clock = 0;
    const token = 'activity-token';
    const fake = createFakeCore();
    const server = createWorkerHttpServer({
      token,
      toolCore: fake.core,
      idleSessionTimeoutMs: 1_000,
      idleReaperIntervalMs: 5,
      now: () => clock,
    });
    servers.push(server);
    const baseUrl = await startServer(server);
    const initializeResponse = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'activity-client', version: '1.0.0' },
        },
      }),
    });
    expect(initializeResponse.status).toBe(200);
    const sessionId = initializeResponse.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    await initializeResponse.body?.cancel();
    expect(server.sessionCount()).toBe(1);
    clock = 500;
    const listResponse = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId!,
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    expect(listResponse.status).toBe(200);
    await listResponse.body?.cancel();
    clock = 1_200;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.sessionCount()).toBe(1);
    clock = 1_600;
    await waitFor(() => server.sessionCount() === 0);
  });

  it('onsessionclosed on DELETE closes transport and server once and removes the session record', async () => {
    const token = 'delete-token';
    const fake = createFakeCore();
    const server = createWorkerHttpServer({ token, toolCore: fake.core });
    servers.push(server);
    const baseUrl = await startServer(server);
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    });
    const client = new Client({ name: 'delete-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(transport);
    const sessionId = transport.sessionId;
    expect(server.sessionCount()).toBe(1);
    const transportClose = vi.spyOn(StreamableHTTPServerTransport.prototype, 'close');
    const serverClose = vi.spyOn(McpServer.prototype, 'close');
    try {
      await transport.terminateSession();
      await waitFor(() => server.sessionCount() === 0);
      expect(server.sessionCount()).toBe(0);
      expect(transportClose).toHaveBeenCalledTimes(1);
      expect(serverClose).toHaveBeenCalledTimes(1);
      const response = await fetch(baseUrl + '/mcp', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          'mcp-session-id': sessionId!,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      expect(response.status).toBe(404);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(transportClose).toHaveBeenCalledTimes(1);
      expect(serverClose).toHaveBeenCalledTimes(1);
    } finally {
      transportClose.mockRestore();
      serverClose.mockRestore();
    }
  });

  it('createWorkerHttpServer closeAllSessions closes all sessions and clears its reaper interval', async () => {
    const token = 'close-all-token';
    const fake = createFakeCore();
    const server = createWorkerHttpServer({ token, toolCore: fake.core });
    servers.push(server);
    const baseUrl = await startServer(server);
    const transports: StreamableHTTPClientTransport[] = [];
    for (let index = 0; index < 2; index += 1) {
      const transport = new StreamableHTTPClientTransport(new URL(baseUrl + '/mcp'), {
        requestInit: { headers: { Authorization: 'Bearer ' + token } },
      });
      const client = new Client({ name: 'close-all-client-' + index, version: '1.0.0' });
      clients.push(client);
      await client.connect(transport);
      transports.push(transport);
    }
    expect(server.sessionCount()).toBe(2);
    const transportClose = vi.spyOn(StreamableHTTPServerTransport.prototype, 'close');
    const serverClose = vi.spyOn(McpServer.prototype, 'close');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');
    try {
      await server.closeAllSessions();
      expect(server.sessionCount()).toBe(0);
      expect(transportClose).toHaveBeenCalledTimes(2);
      expect(serverClose).toHaveBeenCalledTimes(2);
      expect(clearIntervalSpy).toHaveBeenCalled();
    } finally {
      transportClose.mockRestore();
      serverClose.mockRestore();
      clearIntervalSpy.mockRestore();
    }
  });

  it('createWorkerHttpServer tracks active HTTP requests until each response finishes or closes', async () => {
    const token = 'active-request-token';
    const fake = createFakeCore();
    let release: (() => void) | undefined;
    fake.onCall = async (name, args) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return {
        content: [{ type: 'text', text: JSON.stringify({ name, args: args ?? null }) }],
      };
    };
    const server = createWorkerHttpServer({ token, toolCore: fake.core });
    servers.push(server);
    const baseUrl = await startServer(server);
    expect(server.activeRequestCount()).toBe(0);

    const initializeResponse = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'active-client', version: '1.0.0' },
        },
      }),
    });
    expect(initializeResponse.status).toBe(200);
    const sessionId = initializeResponse.headers.get('mcp-session-id');
    expect(sessionId).toBeTruthy();
    await initializeResponse.body?.cancel();
    const pendingCall = fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'mcp-session-id': sessionId!,
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'adguard_status', arguments: {} },
      }),
    });
    await waitFor(() => server.activeRequestCount() > 0 && release !== undefined);
    expect(server.activeRequestCount()).toBeGreaterThan(0);
    release!();
    const callResponse = await pendingCall;
    expect(callResponse.status).toBe(200);
    await callResponse.body?.cancel();
    await waitFor(() => server.activeRequestCount() === 0);

    const held = httpRequest(new URL(baseUrl + '/mcp'), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Content-Length': '100000',
      },
    });
    held.on('error', () => undefined);
    held.write('{"jsonrpc":"2.0"');
    held.flushHeaders();
    await waitFor(() => server.activeRequestCount() === 1);
    held.destroy();
    await waitFor(() => server.activeRequestCount() === 0);
  });

  it('mcp serves stateful Streamable HTTP tools/list and tools/call through injected core', async () => {
    const token = 'mcp-token';
    const fake = createFakeCore();
    const server = createWorkerHttpServer({ token, toolCore: fake.core });
    servers.push(server);
    const baseUrl = await startServer(server);
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(transport);
    const sessionId = transport.sessionId;
    expect(sessionId).toBeTruthy();

    const listed = await client.listTools();
    expect(fake.listCalls).toBe(1);
    expect(listed.tools).toEqual([
      {
        name: 'adguard_status',
        description: 'Get AdGuard status',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      },
    ]);

    const called = await client.callTool({
      name: 'adguard_status',
      arguments: { withValue: 1 },
    });
    expect(fake.callCalls).toEqual([{ name: 'adguard_status', args: { withValue: 1 } }]);
    expect(called.content).toEqual([
      { type: 'text', text: JSON.stringify({ name: 'adguard_status', args: { withValue: 1 } }) },
    ]);

    const listedAgain = await client.listTools();
    expect(fake.listCalls).toBe(2);
    expect(listedAgain.tools).toHaveLength(1);
    expect(transport.sessionId).toBe(sessionId);
  });

  it('mcp tools/call passes the request AbortSignal to the worker tool core and preserves cancellation', async () => {
    const token = 'abort-token';
    const fake = createFakeCore();
    let observedSignal: AbortSignal | undefined;
    let observedAborted = false;
    fake.onCall = async (_name, _args, options) => {
      observedSignal = options?.signal;
      await new Promise<void>((resolve) => {
        if (!options?.signal) {
          resolve();
          return;
        }
        options.signal.addEventListener(
          'abort',
          () => {
            observedAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      return { content: [{ type: 'text', text: '[cancelled] cancelled by core' }] };
    };
    const server = createWorkerHttpServer({ token, toolCore: fake.core });
    servers.push(server);
    const baseUrl = await startServer(server);
    const transport = new StreamableHTTPClientTransport(new URL(baseUrl + '/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    });
    const client = new Client({ name: 'abort-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(transport);
    const controller = new AbortController();
    const pending = client
      .callTool({ name: 'adguard_status', arguments: {} }, undefined, { signal: controller.signal })
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    for (let attempt = 0; attempt < 20 && !observedSignal; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(observedSignal).toBeInstanceOf(AbortSignal);
    controller.abort();
    const outcome = await pending;
    for (let attempt = 0; attempt < 50 && !observedAborted; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(observedAborted).toBe(true);
    expect(fake.callCalls).toHaveLength(1);
    if (!outcome.ok) {
      expect(outcome.error).toBeDefined();
    }
  });

  it('mcp rejects unknown session ids with 404 JSON-RPC error -32001 before tool dispatch', async () => {
    const token = 'session-token';
    const fake = createFakeCore();
    const server = createWorkerHttpServer({ token, toolCore: fake.core });
    servers.push(server);
    const baseUrl = await startServer(server);
    const response = await fetch(baseUrl + '/mcp', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'mcp-session-id': 'unknown-session-id',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Session not found' },
      id: null,
    });
    const deleteResponse = await fetch(baseUrl + '/mcp', {
      method: 'DELETE',
      headers: {
        Authorization: 'Bearer ' + token,
        'mcp-session-id': 'unknown-session-id',
      },
    });
    expect(deleteResponse.status).toBe(404);
    expect(fake.callCalls).toHaveLength(0);
    expect(fake.listCalls).toBe(0);
  });

  it('worker logs stay on stderr', async () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      stdoutChunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    try {
      const logs = createLogBuffer(2);
      logs.log('line-one');
      logs.log('line-two');
      logs.log('line-three');
      expect(logs.recent()).toEqual(['line-two', 'line-three']);
      expect(stderrChunks.join('')).toContain('line-one');
      expect(stdoutChunks).toEqual([]);

      const token = 'log-token';
      const fake = createFakeCore();
      const server = createWorkerHttpServer({ token, toolCore: fake.core });
      servers.push(server);
      const baseUrl = await startServer(server);
      const response = await fetch(baseUrl + '/health', {
        headers: { Authorization: 'Bearer ' + token },
      });
      expect(response.status).toBe(200);
      expect(stdoutChunks).toEqual([]);
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });
});
