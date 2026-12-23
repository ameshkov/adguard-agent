import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowserContext } from 'patchright';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  IN_PROCESS_REQUEST_TIMEOUT_MS,
  PLAYWRIGHT_MCP_CONFIG,
  PLAYWRIGHT_OUTPUT_DIR_NAME,
  createPlaywrightBridge,
  filterPlaywrightTools,
  isHiddenPlaywrightTool,
  type PlaywrightBridge,
} from '../../../src/worker/playwright.js';

interface FakeConnection {
  calls: Array<{ name: string; arguments?: Record<string, unknown> }>;
  getContextCalls: number;
}

function makeFakeServer(options: {
  tools?: Tool[];
  onCall?: (
    params: { name: string; arguments?: Record<string, unknown> },
    getContext: () => Promise<BrowserContext>,
  ) => Promise<CallToolResult> | CallToolResult;
}): { server: Server; calls: FakeConnection['calls'] } {
  const calls: FakeConnection['calls'] = [];
  const server = new Server(
    { name: 'fake-playwright', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  const tools: Tool[] = options.tools ?? [
    {
      name: 'browser_navigate',
      description: 'Navigate',
      inputSchema: { type: 'object', properties: {} },
    },
  ];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    calls.push({
      name: request.params.name,
      arguments: request.params.arguments as Record<string, unknown> | undefined,
    });
    if (options.onCall) {
      return await options.onCall(
        {
          name: request.params.name,
          arguments: request.params.arguments as Record<string, unknown> | undefined,
        },
        // The bridge passes the context getter to createConnection; tests replace it below.
        () => Promise.reject(new Error('context getter not wired')),
      );
    }
    return { content: [{ type: 'text', text: 'ok' }] };
  });
  return { server, calls };
}

describe('Playwright bridge', () => {
  const bridges: PlaywrightBridge[] = [];

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) {
      await bridge.close().catch(() => undefined);
    }
    vi.restoreAllMocks();
  });

  it('createPlaywrightBridge changes cwd to /work and calls createConnection with exact config', async () => {
    const chdirCalls: string[] = [];
    const chdirSpy = vi.spyOn(process, 'chdir').mockImplementation((dir) => {
      chdirCalls.push(String(dir));
    });
    const events: string[] = [];
    chdirSpy.mockImplementation((dir) => {
      chdirCalls.push(String(dir));
      events.push('chdir');
    });
    const context = {} as BrowserContext;
    const getContext = vi.fn(async () => context);
    const fake = makeFakeServer({});
    let capturedConfig: unknown;
    let capturedGetter: unknown;
    const createConnection = vi.fn(async (config: unknown, getter: unknown) => {
      events.push('createConnection');
      capturedConfig = config;
      capturedGetter = getter;
      return fake.server;
    });
    const bridge = await createPlaywrightBridge({
      getContext,
      createConnection: createConnection as never,
    });
    bridges.push(bridge);
    expect(chdirCalls).toEqual(['/work']);
    expect(events).toEqual(['chdir', 'createConnection']);
    expect(capturedConfig).toEqual({
      browser: { isolated: false },
      capabilities: ['storage'],
      ignoreRoots: true,
      outputDir: '/work/.adguard-agent-mcp',
      webmcp: false,
      allowUnrestrictedFileAccess: false,
    });
    expect(PLAYWRIGHT_MCP_CONFIG).toEqual(capturedConfig);
    expect(capturedGetter).toBe(getContext);
  });

  it('creates .gitignore lazily after automatic output creates .adguard-agent-mcp in the workspace', async () => {
    const workspace = mkdtempSync(path.join(realpathSync(tmpdir()), 'adguard-agent-playwright-'));
    try {
      vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
      const context = {} as BrowserContext;
      const getContext = vi.fn(async () => context);
      const outputDir = path.join(workspace, PLAYWRIGHT_OUTPUT_DIR_NAME);
      const fake = makeFakeServer({
        onCall: async (params) => {
          if (params.name === 'browser_take_screenshot') {
            mkdirSync(outputDir, { recursive: true });
            writeFileSync(path.join(outputDir, 'page-1.png'), 'png');
          }
          return { content: [{ type: 'text', text: 'ok' }] };
        },
      });
      let capturedOutputDir: string | undefined;
      const createConnection = vi.fn(async (config: unknown) => {
        capturedOutputDir = (config as { outputDir?: string }).outputDir;
        return fake.server;
      });
      const bridge = await createPlaywrightBridge({
        getContext,
        workspaceDir: workspace,
        createConnection: createConnection as never,
      });
      bridges.push(bridge);
      expect(capturedOutputDir).toBe(outputDir);
      expect(existsSync(outputDir)).toBe(false);

      await bridge.callTool('browser_navigate', { url: 'https://example.com' });
      expect(existsSync(outputDir)).toBe(false);

      await bridge.callTool('browser_take_screenshot', {});
      expect(readFileSync(path.join(outputDir, '.gitignore'), 'utf8')).toBe('*\n');
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('does not follow an output directory symlink when creating .gitignore', async () => {
    const workspace = mkdtempSync(path.join(realpathSync(tmpdir()), 'adguard-agent-playwright-'));
    const outside = mkdtempSync(path.join(realpathSync(tmpdir()), 'adguard-agent-outside-'));
    try {
      vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
      const outputDir = path.join(workspace, PLAYWRIGHT_OUTPUT_DIR_NAME);
      symlinkSync('.', outputDir);
      const fake = makeFakeServer({});
      const bridge = await createPlaywrightBridge({
        getContext: vi.fn(async () => ({}) as BrowserContext),
        workspaceDir: workspace,
        createConnection: vi.fn(async () => fake.server) as never,
      });
      bridges.push(bridge);

      await expect(bridge.callTool('browser_navigate', {})).resolves.toEqual({
        content: [{ type: 'text', text: 'ok' }],
      });
      expect(existsSync(path.join(workspace, '.gitignore'))).toBe(false);

      rmSync(outputDir);
      symlinkSync(outside, outputDir);
      await expect(bridge.callTool('browser_navigate', {})).resolves.toEqual({
        content: [{ type: 'text', text: 'ok' }],
      });
      expect(existsSync(path.join(outside, '.gitignore'))).toBe(false);
    } finally {
      rmSync(workspace, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('keeps Playwright calls successful when .adguard-agent-mcp is a file or .gitignore cannot be written', async () => {
    const workspace = mkdtempSync(path.join(realpathSync(tmpdir()), 'adguard-agent-playwright-'));
    try {
      vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
      const outputDir = path.join(workspace, PLAYWRIGHT_OUTPUT_DIR_NAME);
      writeFileSync(outputDir, 'not a directory');
      const fake = makeFakeServer({});
      const bridge = await createPlaywrightBridge({
        getContext: vi.fn(async () => ({}) as BrowserContext),
        workspaceDir: workspace,
        createConnection: vi.fn(async () => fake.server) as never,
      });
      bridges.push(bridge);

      await expect(bridge.callTool('browser_navigate', {})).resolves.toEqual({
        content: [{ type: 'text', text: 'ok' }],
      });
      expect(readFileSync(outputDir, 'utf8')).toBe('not a directory');

      rmSync(outputDir);
      mkdirSync(path.join(outputDir, '.gitignore'), { recursive: true });
      await expect(bridge.callTool('browser_navigate', {})).resolves.toEqual({
        content: [{ type: 'text', text: 'ok' }],
      });
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it('getContext is requested only when a browser tool executes', async () => {
    vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
    const context = {} as BrowserContext;
    const getContext = vi.fn(async () => context);
    let storedGetter: (() => Promise<BrowserContext>) | undefined;
    const fake = makeFakeServer({
      onCall: async (_params, _getter) => ({
        content: [{ type: 'text', text: 'navigated' }],
      }),
    });
    const bridge = await createPlaywrightBridge({
      getContext,
      createConnection: (async (_config: unknown, getter: () => Promise<BrowserContext>) => {
        storedGetter = getter;
        const server = fake.server;
        server.setRequestHandler(CallToolRequestSchema, async (request) => {
          fake.calls.push({
            name: request.params.name,
            arguments: request.params.arguments as Record<string, unknown> | undefined,
          });
          if (request.params.name === 'browser_navigate') {
            await getter();
          }
          return { content: [{ type: 'text', text: 'navigated' }] };
        });
        return server;
      }) as never,
    });
    bridges.push(bridge);
    expect(getContext).not.toHaveBeenCalled();
    await bridge.listTools();
    expect(getContext).not.toHaveBeenCalled();
    const hidden = await bridge.callTool('browser_run_code_unsafe', { code: '1+1' });
    expect(hidden.isError).toBe(true);
    expect(getContext).not.toHaveBeenCalled();
    await bridge.callTool('browser_navigate', { url: 'https://example.com' });
    expect(storedGetter).toBeDefined();
    expect(getContext).toHaveBeenCalledTimes(1);
  });

  it('listTools removes browser_run_code_unsafe and every webmcp_* name', async () => {
    vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
    const tools: Tool[] = [
      {
        name: 'browser_navigate',
        description: 'Navigate',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'browser_run_code_unsafe',
        description: 'Unsafe',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'webmcp_submit',
        description: 'WebMCP',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'webmcp_anything_else',
        description: 'WebMCP',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
    const fake = makeFakeServer({ tools });
    const bridge = await createPlaywrightBridge({
      getContext: async () => ({}) as BrowserContext,
      createConnection: (async () => fake.server) as never,
    });
    bridges.push(bridge);
    const listed = await bridge.listTools();
    expect(listed.map((tool) => tool.name)).toEqual(['browser_navigate']);
    expect(isHiddenPlaywrightTool('browser_run_code_unsafe')).toBe(true);
    expect(isHiddenPlaywrightTool('webmcp_submit')).toBe(true);
    expect(isHiddenPlaywrightTool('browser_navigate')).toBe(false);
    expect(filterPlaywrightTools(tools).map((tool) => tool.name)).toEqual(['browser_navigate']);
  });

  it('describes isolated-world evaluation for browser_evaluate without changing other tools', () => {
    const tools: Tool[] = [
      {
        name: 'browser_evaluate',
        description: 'Evaluate JavaScript expression on page or element',
        inputSchema: {
          type: 'object',
          properties: {
            function: { type: 'string', description: 'old function description' },
            format: { type: 'string', enum: ['json', 'string', 'default'] },
          },
          required: ['function'],
        },
      },
      {
        name: 'browser_navigate',
        description: 'Navigate',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
    const filtered = filterPlaywrightTools(tools);
    const evaluateTool = filtered.find((tool) => tool.name === 'browser_evaluate');
    expect(evaluateTool?.description).toContain('isolated world');
    expect(evaluateTool?.description).toContain('Page-defined globals');
    expect(evaluateTool?.description).toContain('DOM APIs');
    const schema = JSON.stringify(evaluateTool?.inputSchema);
    expect(schema).toContain('without access to page JavaScript globals');
    expect(schema).toContain('"format":{"type":"string","enum":["json","string","default"]}');
    expect(evaluateTool?.inputSchema.required).toEqual(['function']);
    expect(filtered.find((tool) => tool.name === 'browser_navigate')?.description).toBe('Navigate');
    expect(tools[0]?.description).toBe('Evaluate JavaScript expression on page or element');
  });

  it('callTool rejects hidden names without contacting the embedded connection', async () => {
    vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
    const fake = makeFakeServer({});
    let connectionCalls = 0;
    const bridge = await createPlaywrightBridge({
      getContext: async () => ({}) as BrowserContext,
      createConnection: (async () => {
        connectionCalls += 1;
        return fake.server;
      }) as never,
    });
    bridges.push(bridge);
    for (const name of ['browser_run_code_unsafe', 'webmcp_submit', 'webmcp_other']) {
      const result = await bridge.callTool(name, {});
      expect(result.isError).toBe(true);
      expect(result.content[0]).toMatchObject({ type: 'text' });
      expect((result.content[0] as { text: string }).text.startsWith('[invalid_input]')).toBe(true);
    }
    expect(fake.calls).toHaveLength(0);
    expect(connectionCalls).toBe(1);
  });

  it('in-process requests use 240000 ms timeout', async () => {
    vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
    const fake = makeFakeServer({});
    const listSpy = vi.spyOn(Client.prototype, 'listTools');
    const callSpy = vi.spyOn(Client.prototype, 'callTool');
    const bridge = await createPlaywrightBridge({
      getContext: async () => ({}) as BrowserContext,
      createConnection: (async () => fake.server) as never,
    });
    bridges.push(bridge);
    await bridge.listTools();
    expect(listSpy).toHaveBeenCalledWith(undefined, {
      timeout: IN_PROCESS_REQUEST_TIMEOUT_MS,
    });
    expect(IN_PROCESS_REQUEST_TIMEOUT_MS).toBe(240_000);
    await bridge.callTool('browser_navigate', { url: 'https://example.com' });
    expect(callSpy).toHaveBeenCalledWith(
      { name: 'browser_navigate', arguments: { url: 'https://example.com' } },
      undefined,
      { timeout: 240_000 },
    );
  });

  it('callTool returns original content blocks, including image blocks, unchanged', async () => {
    vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
    const imageResult: CallToolResult = {
      content: [
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        { type: 'text', text: 'screenshot saved' },
      ],
    };
    const fake = makeFakeServer({
      onCall: async () => imageResult,
    });
    const bridge = await createPlaywrightBridge({
      getContext: async () => ({}) as BrowserContext,
      createConnection: (async () => fake.server) as never,
    });
    bridges.push(bridge);
    const result = await bridge.callTool('browser_take_screenshot', { filename: 'shot.png' });
    expect(result).toEqual(imageResult);
    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({
      type: 'image',
      data: 'iVBORw0KGgo=',
      mimeType: 'image/png',
    });
    expect(result.content[1]).toEqual({ type: 'text', text: 'screenshot saved' });
  });

  it('PlaywrightBridge.callTool forwards AbortSignal to the in-process MCP client request and rejects when aborted', async () => {
    vi.spyOn(process, 'chdir').mockImplementation(() => undefined);
    const neverResult = new Promise<CallToolResult>(() => undefined);
    const fake = makeFakeServer({
      onCall: async () => neverResult,
    });
    const bridge = await createPlaywrightBridge({
      getContext: async () => ({}) as BrowserContext,
      createConnection: (async () => fake.server) as never,
    });
    bridges.push(bridge);
    const callSpy = vi.spyOn(Client.prototype, 'callTool');
    const controller = new AbortController();
    const pending = bridge
      .callTool('browser_navigate', { url: 'https://example.com' }, { signal: controller.signal })
      .then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
    await Promise.resolve();
    expect(callSpy).toHaveBeenCalledWith(
      { name: 'browser_navigate', arguments: { url: 'https://example.com' } },
      undefined,
      expect.objectContaining({ timeout: 240_000, signal: controller.signal }),
    );
    controller.abort();
    const outcome = await pending;
    expect(outcome.ok).toBe(false);
  });
});
