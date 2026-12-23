import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import {
  CancelledBeforeDispatchError,
  ToolFailureError,
  type ContainerInfo,
  type ServeConfig,
  type ToolDefinition,
  type ToolResult,
  type WorkerToolCore,
} from '../../../src/shared/types.js';
import {
  createHostRuntime,
  hostErrorToToolResult,
  runStdioServer,
  type HostRuntime,
} from '../../../src/host/server.js';
import type { AttachedSession } from '../../../src/host/attach.js';
import type { DockerAdapter } from '../../../src/host/docker.js';
import { connectWorkerClient, type WorkerClient } from '../../../src/host/worker-client.js';
import { createWorkerHttpServer } from '../../../src/worker/main.js';

const config: ServeConfig = {
  sessionName: 'sess',
  workspace: '/abs/workspace',
  imageRef: 'adguard-agent-browser:latest',
  addHosts: [],
  persistent: false,
  uid: 501,
  gid: 20,
};

function makeTool(name: string): ToolDefinition {
  return {
    name,
    description: name,
    inputSchema: { type: 'object', properties: {} },
  };
}

function makeWorker(overrides?: {
  listTools?: () => Promise<ToolDefinition[]>;
  callTool?: (
    name: string,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ) => Promise<ToolResult>;
}) {
  const listTools = vi.fn(overrides?.listTools ?? (async () => [makeTool('adguard_status')]));
  const callTool = vi.fn(
    overrides?.callTool ??
      (async (name: string, args?: Record<string, unknown>): Promise<ToolResult> => ({
        content: [{ type: 'text', text: JSON.stringify({ name, args: args ?? null }) }],
      })),
  );
  const terminateSession = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  const worker: WorkerClient = { listTools, callTool, terminateSession, close };
  return { worker, listTools, callTool, terminateSession, close };
}

function inertDockerMethods() {
  return {
    buildImage: vi.fn(async () => undefined),
    listManagedContainers: vi.fn(async () => []),
    stopContainer: vi.fn(async () => ({ forced: false })),
    forceRemoveContainer: vi.fn(async () => undefined),
    waitForContainerRemoval: vi.fn(async () => true),
    removeVolume: vi.fn(async () => true),
  };
}

function makeInspectInfo(overrides: Partial<ContainerInfo> = {}): ContainerInfo {
  return {
    id: 'container-id',
    name: 'adguard-agent-sess-0123456789ab',
    imageId: 'sha256:' + 'a'.repeat(64),
    running: true,
    labels: {
      'adguard-agent.managed': 'true',
      'adguard-agent.session': 'sess',
      'adguard-agent.workspace': '/abs/workspace',
      'adguard-agent.persistent': 'false',
      'adguard-agent.image': 'adguard-agent-browser:latest',
      'adguard-agent.uid': '501',
      'adguard-agent.gid': '20',
    },
    ...overrides,
  };
}

function makeFakeDocker(overrides: Partial<Record<keyof DockerAdapter, unknown>> = {}) {
  const methods = {
    assertLocalEndpoint: vi.fn(async () => undefined),
    resolveImageId: vi.fn(async () => 'sha256:' + 'a'.repeat(64)),
    inspectContainer: vi.fn(async () => makeInspectInfo()),
    runSessionContainer: vi.fn(async () => 'container-id'),
    logs: vi.fn(async () => ''),
    ...inertDockerMethods(),
  };
  return {
    docker: { ...methods, ...overrides } as unknown as DockerAdapter,
    methods: { ...methods, ...overrides },
  };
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

function makeSession(workerOverrides?: Parameters<typeof makeWorker>[0]): {
  session: AttachedSession;
  worker: ReturnType<typeof makeWorker>;
} {
  const worker = makeWorker(workerOverrides);
  const session: AttachedSession = {
    containerName: 'adguard-agent-sess-0123456789ab',
    containerId: 'container-id',
    imageId: 'sha256:' + 'a'.repeat(64),
    hostPort: 45678,
    token: 'token-value',
    worker: worker.worker,
  };
  return { session, worker };
}

function resultText(result: ToolResult): string {
  const first = result.content[0];
  if (!first || first.type !== 'text') {
    throw new Error('expected text result');
  }
  return first.text;
}

async function waitForLine(
  getLines: () => string[],
  predicate: (line: string) => boolean,
  timeoutMs = 3_000,
): Promise<string> {
  const started = Date.now();
  for (;;) {
    const lines = getLines();
    const found = lines.find(predicate);
    if (found) {
      return found;
    }
    if (Date.now() - started > timeoutMs) {
      throw new Error('timed out waiting for stdout line; lines=' + JSON.stringify(lines));
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('host server runtime', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('createHostRuntime starts no attach until first listTools or callTool', async () => {
    const { session } = makeSession();
    const attachSession = vi.fn(async () => session);
    const fakeDocker = makeFakeDocker();
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession,
    });
    expect(attachSession).not.toHaveBeenCalled();
    await runtime.listTools();
    expect(attachSession).toHaveBeenCalledTimes(1);
    await runtime.listTools();
    expect(attachSession).toHaveBeenCalledTimes(1);

    const secondAttach = vi.fn(async () => makeSession().session);
    const secondRuntime = createHostRuntime(config, { attachSession: secondAttach });
    expect(secondAttach).not.toHaveBeenCalled();
    await secondRuntime.callTool('browser_navigate', { url: 'https://example.com' });
    expect(secondAttach).toHaveBeenCalledTimes(1);
  });

  it('listTools returns the packaged catalog when Docker or the worker image is unavailable while callTool still fails', async () => {
    const attachSession = vi.fn(async () => {
      throw new ToolFailureError(
        '[docker_unavailable]',
        'Worker image adguard-agent-browser:latest is missing. Build it with: npx adguard-agent prepare',
      );
    });
    const runtime = createHostRuntime(config, { attachSession });
    const tools = await runtime.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toContain('browser_navigate');
    expect(names).toContain('adguard_status');
    expect(names).toContain('adguard_set_user_rules');
    expect(names.some((name) => name === 'browser_run_code_unsafe')).toBe(false);
    expect(names.some((name) => name.startsWith('webmcp_'))).toBe(false);
    expect(attachSession).toHaveBeenCalledTimes(1);

    const result = await runtime.callTool('adguard_status', {});
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[docker_unavailable]')).toBe(true);
    expect(resultText(result)).toContain('npx adguard-agent prepare');
    expect(attachSession).toHaveBeenCalledTimes(2);
  });

  it('listTools returns worker tools filtered for hidden names', async () => {
    const { session } = makeSession({
      listTools: async () => [
        makeTool('browser_navigate'),
        makeTool('browser_run_code_unsafe'),
        makeTool('webmcp_submit'),
        makeTool('webmcp_other'),
        makeTool('adguard_status'),
      ],
    });
    const runtime = createHostRuntime(config, {
      attachSession: async () => session,
    });
    const tools = await runtime.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(['browser_navigate', 'adguard_status']);
  });

  it('callTool rejects hidden names before worker dispatch and forwards other calls once', async () => {
    const { session, worker } = makeSession();
    const attachSession = vi.fn(async () => session);
    const runtime = createHostRuntime(config, { attachSession });
    for (const name of ['browser_run_code_unsafe', 'webmcp_submit', 'webmcp_other']) {
      const hiddenResult = await runtime.callTool(name, {});
      expect(hiddenResult.isError).toBe(true);
      expect(resultText(hiddenResult).startsWith('[invalid_input]')).toBe(true);
    }
    expect(attachSession).not.toHaveBeenCalled();
    expect(worker.callTool).not.toHaveBeenCalled();

    const expected: ToolResult = {
      content: [{ type: 'text', text: 'forwarded' }],
    };
    worker.callTool.mockResolvedValueOnce(expected);
    const forwarded = await runtime.callTool('browser_navigate', { url: 'https://example.com' });
    expect(forwarded).toEqual(expected);
    expect(worker.callTool).toHaveBeenCalledTimes(1);
    expect(worker.callTool).toHaveBeenCalledWith(
      'browser_navigate',
      {
        url: 'https://example.com',
      },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    await runtime.callTool('browser_run_code_unsafe', {});
    expect(worker.callTool).toHaveBeenCalledTimes(1);
  });

  it('callTool maps missing image, stopped Docker, and remote endpoint failures to [docker_unavailable] tool results with isError true', async () => {
    const messages = [
      'Worker image adguard-agent-browser:latest is missing. Build it from the AdGuard Agent source checkout.',
      'Cannot connect to the Docker daemon. Start Docker and try again.',
      'Unsupported Docker endpoint "tcp://127.0.0.1:2375": local Unix socket only.',
    ];
    for (const message of messages) {
      const runtime = createHostRuntime(config, {
        attachSession: async () => {
          throw new ToolFailureError('[docker_unavailable]', message);
        },
      });
      const result = await runtime.callTool('adguard_status', {});
      expect(result.isError).toBe(true);
      expect(resultText(result)).toBe('[docker_unavailable] ' + message);
    }
  });

  it('callTool maps unrelated name conflict to [conflict] and image or identity mismatch to [session_config_mismatch]', async () => {
    const conflictRuntime = createHostRuntime(config, {
      attachSession: async () => {
        throw new ToolFailureError(
          '[conflict]',
          'Container name belongs to an unrelated container.',
        );
      },
    });
    const conflict = await conflictRuntime.callTool('adguard_status', {});
    expect(conflict.isError).toBe(true);
    expect(resultText(conflict).startsWith('[conflict]')).toBe(true);

    const mismatchRuntime = createHostRuntime(config, {
      attachSession: async () => {
        throw new ToolFailureError(
          '[session_config_mismatch]',
          'Running session container uses a different image.',
        );
      },
    });
    const mismatch = await mismatchRuntime.callTool('browser_navigate', { url: 'https://x' });
    expect(mismatch.isError).toBe(true);
    expect(resultText(mismatch).startsWith('[session_config_mismatch]')).toBe(true);
  });

  it('callTool maps health timeout or unhealthy worker to [worker_unhealthy] with logs', async () => {
    const runtime = createHostRuntime(config, {
      attachSession: async () => {
        throw new ToolFailureError(
          '[worker_unhealthy]',
          'Worker health check timed out after 30000 ms. Worker logs:\nhealth-log-line',
        );
      },
    });
    const result = await runtime.callTool('adguard_status', {});
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[worker_unhealthy]')).toBe(true);
    expect(text).toContain('health-log-line');
  });

  it('callTool maps worker forwarding failure to [outcome_unknown] tool result with isError true', async () => {
    const toolFailureRuntime = createHostRuntime(config, {
      attachSession: async () =>
        makeSession({
          callTool: async () => {
            throw new ToolFailureError('[outcome_unknown]', 'worker transport failed');
          },
        }).session,
    });
    const first = await toolFailureRuntime.callTool('adguard_status', {});
    expect(first.isError).toBe(true);
    expect(resultText(first)).toBe('[outcome_unknown] worker transport failed');

    const genericRuntime = createHostRuntime(config, {
      attachSession: async () =>
        makeSession({
          callTool: async () => {
            throw new Error('socket closed after send');
          },
        }).session,
    });
    const second = await genericRuntime.callTool('adguard_status', {});
    expect(second.isError).toBe(true);
    expect(resultText(second).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(second)).toContain('socket closed after send');
  });

  it('callTool forwards browser image and resource content blocks unchanged', async () => {
    const screenshot: ToolResult = {
      content: [
        { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
        {
          type: 'resource',
          resource: { uri: 'file:///work/page.html', mimeType: 'text/html', text: '<p>hi</p>' },
        },
        { type: 'resource_link', uri: 'file:///work/page.html', name: 'page.html' },
        { type: 'audio', data: 'AA==', mimeType: 'audio/wav' },
        { type: 'text', text: 'done' },
      ],
    };
    const runtime = createHostRuntime(config, {
      attachSession: async () =>
        makeSession({
          callTool: async () => screenshot,
        }).session,
    });
    const result = await runtime.callTool('browser_take_screenshot', {});
    expect(result).toEqual(screenshot);
    expect(result.content[0]).toEqual({
      type: 'image',
      data: 'iVBORw0KGgo=',
      mimeType: 'image/png',
    });
  });

  it('concurrent first requests share one attach promise', async () => {
    const { session, worker } = makeSession();
    let resolveAttach: (value: AttachedSession) => void = () => undefined;
    const deferred = new Promise<AttachedSession>((resolve) => {
      resolveAttach = resolve;
    });
    const attachSession = vi.fn(() => deferred);
    const runtime = createHostRuntime(config, { attachSession });
    const listed = runtime.listTools();
    const called = runtime.callTool('browser_navigate', { url: 'https://example.com' });
    expect(attachSession).toHaveBeenCalledTimes(1);
    resolveAttach(session);
    await expect(listed).resolves.toHaveLength(1);
    await expect(called).resolves.toEqual({
      content: [
        {
          type: 'text',
          text: JSON.stringify({ name: 'browser_navigate', args: { url: 'https://example.com' } }),
        },
      ],
    });
    expect(attachSession).toHaveBeenCalledTimes(1);
    expect(worker.listTools).toHaveBeenCalledTimes(1);
    expect(worker.callTool).toHaveBeenCalledTimes(1);
  });

  it('close terminates the worker MCP session and never stops the container', async () => {
    const { session, worker } = makeSession();
    const fakeDocker: DockerAdapter = {
      assertLocalEndpoint: vi.fn(async () => undefined),
      resolveImageId: vi.fn(async () => 'sha256:' + 'a'.repeat(64)),
      inspectContainer: vi.fn(async () => null),
      runSessionContainer: vi.fn(async () => 'container-id'),
      logs: vi.fn(async () => ''),
      ...inertDockerMethods(),
    };
    const runtime = createHostRuntime(config, {
      docker: fakeDocker,
      attachSession: async () => session,
    });
    await runtime.listTools();
    await runtime.close();
    expect(worker.terminateSession).toHaveBeenCalledTimes(1);
    expect(worker.close).toHaveBeenCalledTimes(1);
    for (const spy of Object.values(fakeDocker)) {
      expect(spy).not.toHaveBeenCalled();
    }
  });

  it('callTool replaces an exited or replaced container before dispatch and sends the call once', async () => {
    for (const inspection of [
      null,
      makeInspectInfo({ id: 'different-container-id', name: 'other-container' }),
    ]) {
      const first = makeSession();
      const second = makeSession({
        callTool: async (name, args) => ({
          content: [{ type: 'text', text: 'second:' + name + ':' + JSON.stringify(args ?? {}) }],
        }),
      });
      const attachSession = vi
        .fn()
        .mockResolvedValueOnce(first.session)
        .mockResolvedValueOnce(second.session);
      const fakeDocker = makeFakeDocker({
        inspectContainer: vi.fn(async () => inspection),
      });
      const runtime = createHostRuntime(config, {
        docker: fakeDocker.docker,
        attachSession,
      });
      await runtime.listTools();
      const result = await runtime.callTool('adguard_status', {});
      expect(resultText(result)).toBe('second:adguard_status:{}');
      expect(attachSession).toHaveBeenCalledTimes(2);
      expect(first.worker.close).toHaveBeenCalledTimes(1);
      expect(first.worker.callTool).not.toHaveBeenCalled();
      expect(second.worker.callTool).toHaveBeenCalledTimes(1);
      expect(fakeDocker.methods.inspectContainer).toHaveBeenCalledWith(first.session.containerName);
    }
  });

  it('listTools reattaches after the container exits before dispatch', async () => {
    const first = makeSession();
    const second = makeSession({
      listTools: async () => [makeTool('adguard_status'), makeTool('browser_navigate')],
    });
    const attachSession = vi
      .fn()
      .mockResolvedValueOnce(first.session)
      .mockResolvedValueOnce(second.session);
    const fakeDocker = makeFakeDocker({
      inspectContainer: vi.fn(async () => null),
    });
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession,
    });
    const initial = await runtime.listTools();
    expect(initial.map((tool) => tool.name)).toEqual(['adguard_status']);
    const listed = await runtime.listTools();
    expect(listed.map((tool) => tool.name)).toEqual(['adguard_status', 'browser_navigate']);
    expect(attachSession).toHaveBeenCalledTimes(2);
    expect(first.worker.close).toHaveBeenCalledTimes(1);
    expect(second.worker.listTools).toHaveBeenCalledTimes(1);
    expect(fakeDocker.methods.inspectContainer).toHaveBeenCalledWith(first.session.containerName);
  });

  it('browser_close runs the worker close barrier, re-inspects the attached ID, stops that container ID with docker stop -t 20, waits for removal by ID, and returns the close result after a clean stop', async () => {
    const events: string[] = [];
    const closeResult: ToolResult = { content: [{ type: 'text', text: 'closed cleanly' }] };
    const session = makeSession({
      callTool: async (name) => {
        events.push('worker:' + name);
        return closeResult;
      },
    });
    const attachSession = vi.fn(async () => session.session);
    const inspectContainer = vi.fn(async (name: string) => {
      events.push('inspect:' + name);
      return makeInspectInfo({ name });
    });
    const stopContainer = vi.fn(async (identifier: string) => {
      events.push('stop:' + identifier);
      return { forced: false };
    });
    const waitForContainerRemoval = vi.fn(async (identifier: string) => {
      events.push('wait:' + identifier);
      return true;
    });
    const fakeDocker = makeFakeDocker({
      inspectContainer,
      stopContainer,
      waitForContainerRemoval,
    });
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession,
    });
    await runtime.listTools();
    events.length = 0;
    const result = await runtime.callTool('browser_close', {});
    expect(result).toEqual(closeResult);
    expect(stopContainer).toHaveBeenCalledWith(session.session.containerId);
    expect(waitForContainerRemoval).toHaveBeenCalledWith(session.session.containerId);
    expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
    expect(session.worker.close).toHaveBeenCalledTimes(1);
    expect(inspectContainer).toHaveBeenCalledWith(session.session.containerName);
    expect(events).toEqual([
      'inspect:' + session.session.containerName,
      'worker:browser_close',
      'inspect:' + session.session.containerName,
      'stop:' + session.session.containerId,
      'wait:' + session.session.containerId,
    ]);
    await runtime.listTools();
    expect(attachSession).toHaveBeenCalledTimes(2);
  });

  it('browser_close replaces an exited container before dispatch, sends the close call once, and stops only the new pinned container', async () => {
    const first = makeSession();
    const second = makeSession({
      callTool: async () => ({ content: [{ type: 'text', text: 'closed second' }] }),
    });
    second.session.containerId = 'second-container-id';
    second.session.containerName = 'adguard-agent-sess-222222222222';
    const attachSession = vi
      .fn()
      .mockResolvedValueOnce(first.session)
      .mockResolvedValueOnce(second.session);
    const inspectContainer = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(
        makeInspectInfo({ id: 'second-container-id', name: second.session.containerName }),
      );
    const stopContainer = vi.fn(async () => ({ forced: false }));
    const waitForContainerRemoval = vi.fn(async () => true);
    const fakeDocker = makeFakeDocker({
      inspectContainer,
      stopContainer,
      waitForContainerRemoval,
    });
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession,
    });
    await runtime.listTools();
    const result = await runtime.callTool('browser_close', {});
    expect(resultText(result)).toBe('closed second');
    expect(second.worker.callTool).toHaveBeenCalledTimes(1);
    expect(second.worker.callTool).toHaveBeenCalledWith(
      'browser_close',
      {},
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(first.worker.callTool).not.toHaveBeenCalled();
    expect(first.worker.close).toHaveBeenCalledTimes(1);
    expect(stopContainer).toHaveBeenCalledTimes(1);
    expect(stopContainer).toHaveBeenCalledWith('second-container-id');
    expect(waitForContainerRemoval).toHaveBeenCalledTimes(1);
    expect(waitForContainerRemoval).toHaveBeenCalledWith('second-container-id');
  });

  it('browser_close still attempts docker stop by container ID when the worker close call fails and returns an error stating stop recovery was attempted', async () => {
    const cases: Array<{
      callTool: (
        name: string,
        args?: Record<string, unknown>,
        options?: { signal?: AbortSignal },
      ) => Promise<ToolResult>;
    }> = [
      {
        callTool: async () => {
          throw new Error('worker close connection failed');
        },
      },
      {
        callTool: async () => ({
          isError: true,
          content: [{ type: 'text', text: '[worker_unhealthy] close failed' }],
        }),
      },
    ];
    for (const closeCase of cases) {
      const session = makeSession({ callTool: closeCase.callTool });
      const stopContainer = vi.fn(async () => ({ forced: false }));
      const waitForContainerRemoval = vi.fn(async () => true);
      const fakeDocker = makeFakeDocker({ stopContainer, waitForContainerRemoval });
      const runtime = createHostRuntime(config, {
        docker: fakeDocker.docker,
        attachSession: async () => session.session,
      });
      await runtime.listTools();
      const result = await runtime.callTool('browser_close', {});
      expect(result.isError).toBe(true);
      const text = resultText(result);
      expect(text.startsWith('[outcome_unknown]')).toBe(true);
      expect(text).toContain('stop recovery was attempted');
      expect(stopContainer).toHaveBeenCalledWith(session.session.containerId);
      expect(waitForContainerRemoval).toHaveBeenCalledWith(session.session.containerId);
      expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
      expect(session.worker.close).toHaveBeenCalledTimes(1);
    }
  });

  it('browser_close converts Docker recovery failures to outcome_unknown, clears the stale session, and closes the worker client', async () => {
    const scenarios: Array<{
      name: string;
      failureMessage: string;
      dockerOverrides: () => Partial<Record<keyof DockerAdapter, unknown>>;
    }> = [
      {
        name: 'inspection',
        failureMessage: 'inspect failed',
        dockerOverrides: () => ({
          inspectContainer: vi
            .fn()
            .mockResolvedValueOnce(makeInspectInfo())
            .mockRejectedValueOnce(new Error('inspect failed')),
        }),
      },
      {
        name: 'stop',
        failureMessage: 'stop failed',
        dockerOverrides: () => ({
          stopContainer: vi.fn(async () => {
            throw new Error('stop failed');
          }),
        }),
      },
      {
        name: 'removal wait',
        failureMessage: 'wait failed',
        dockerOverrides: () => ({
          waitForContainerRemoval: vi.fn(async () => {
            throw new Error('wait failed');
          }),
        }),
      },
      {
        name: 'forced removal',
        failureMessage: 'force remove failed',
        dockerOverrides: () => ({
          stopContainer: vi.fn(async () => ({ forced: true })),
          forceRemoveContainer: vi.fn(async () => {
            throw new Error('force remove failed');
          }),
        }),
      },
    ];

    for (const scenario of scenarios) {
      const session = makeSession();
      const attachSession = vi.fn(async () => session.session);
      const base = makeFakeDocker(scenario.dockerOverrides());
      const runtime = createHostRuntime(config, {
        docker: base.docker,
        attachSession,
      });
      await runtime.listTools();
      const result = await runtime.callTool('browser_close', {});
      expect(result.isError, scenario.name).toBe(true);
      const text = resultText(result);
      expect(text.startsWith('[outcome_unknown]'), scenario.name).toBe(true);
      expect(text, scenario.name).toContain('stop recovery failed');
      expect(text, scenario.name).toContain(scenario.failureMessage);
      expect(session.worker.close, scenario.name).toHaveBeenCalledTimes(1);
      const later = await runtime.callTool('adguard_status', {});
      expect(resultText(later), scenario.name).toContain('adguard_status');
      expect(attachSession, scenario.name).toHaveBeenCalledTimes(2);
    }
  });

  it('browser_close does not stop or remove a replacement container when the attached container is absent or has a different ID', async () => {
    for (const postInspect of [
      null,
      makeInspectInfo({ id: 'replacement-container-id', name: 'replacement' }),
    ]) {
      const session = makeSession();
      const stopContainer = vi.fn(async () => ({ forced: false }));
      const waitForContainerRemoval = vi.fn(async () => true);
      const forceRemoveContainer = vi.fn(async () => undefined);
      const fakeDocker = makeFakeDocker({
        inspectContainer: vi
          .fn()
          .mockResolvedValueOnce(makeInspectInfo())
          .mockResolvedValueOnce(postInspect),
        stopContainer,
        waitForContainerRemoval,
        forceRemoveContainer,
      });
      const runtime = createHostRuntime(config, {
        docker: fakeDocker.docker,
        attachSession: async () => session.session,
      });
      await runtime.listTools();
      const result = await runtime.callTool('browser_close', {});
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
      expect(stopContainer).not.toHaveBeenCalled();
      expect(waitForContainerRemoval).not.toHaveBeenCalled();
      expect(forceRemoveContainer).not.toHaveBeenCalled();
    }
  });

  it('browser_close client cancellation after dispatch inspects and stops only the pinned container and returns outcome_unknown', async () => {
    let markStarted: () => void = () => undefined;
    const callStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const session = makeSession({
      callTool: (_name, _args, options) =>
        new Promise<ToolResult>((_resolve, reject) => {
          markStarted();
          const abort = (): void =>
            reject(
              new ToolFailureError('[outcome_unknown]', 'browser_close cancelled after dispatch'),
            );
          if (options?.signal?.aborted) {
            abort();
            return;
          }
          options?.signal?.addEventListener('abort', abort, { once: true });
        }),
    });
    const stopContainer = vi.fn(async () => ({ forced: false }));
    const waitForContainerRemoval = vi.fn(async () => true);
    const forceRemoveContainer = vi.fn(async () => undefined);
    const fakeDocker = makeFakeDocker({
      stopContainer,
      waitForContainerRemoval,
      forceRemoveContainer,
    });
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession: async () => session.session,
    });
    await runtime.listTools();
    const controller = new AbortController();
    const pending = runtime.callTool('browser_close', {}, { signal: controller.signal });
    await callStarted;
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
    expect(stopContainer).toHaveBeenCalledTimes(1);
    expect(stopContainer).toHaveBeenCalledWith(session.session.containerId);
    expect(waitForContainerRemoval).toHaveBeenCalledTimes(1);
    expect(waitForContainerRemoval).toHaveBeenCalledWith(session.session.containerId);
    expect(forceRemoveContainer).not.toHaveBeenCalled();
    expect(session.worker.close).toHaveBeenCalledTimes(1);
    expect(session.worker.terminateSession).not.toHaveBeenCalled();
  });

  it('browser_close client cancellation after dispatch does not stop a healthy replacement that reuses the canonical name', async () => {
    let markStarted: () => void = () => undefined;
    const callStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const session = makeSession({
      callTool: (_name, _args, options) =>
        new Promise<ToolResult>((_resolve, reject) => {
          markStarted();
          const abort = (): void =>
            reject(
              new ToolFailureError('[outcome_unknown]', 'browser_close cancelled after dispatch'),
            );
          if (options?.signal?.aborted) {
            abort();
            return;
          }
          options?.signal?.addEventListener('abort', abort, { once: true });
        }),
    });
    const stopContainer = vi.fn(async () => ({ forced: false }));
    const waitForContainerRemoval = vi.fn(async () => true);
    const forceRemoveContainer = vi.fn(async () => undefined);
    const inspectContainer = vi
      .fn()
      .mockResolvedValueOnce(makeInspectInfo())
      .mockResolvedValueOnce(
        makeInspectInfo({ id: 'replacement-container-id', name: 'replacement' }),
      );
    const fakeDocker = makeFakeDocker({
      inspectContainer,
      stopContainer,
      waitForContainerRemoval,
      forceRemoveContainer,
    });
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession: async () => session.session,
    });
    await runtime.listTools();
    const controller = new AbortController();
    const pending = runtime.callTool('browser_close', {}, { signal: controller.signal });
    await callStarted;
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
    expect(inspectContainer).toHaveBeenCalledWith(session.session.containerName);
    expect(stopContainer).not.toHaveBeenCalled();
    expect(waitForContainerRemoval).not.toHaveBeenCalled();
    expect(forceRemoveContainer).not.toHaveBeenCalled();
    expect(session.worker.close).toHaveBeenCalledTimes(1);
  });

  it('browser_close returns [cancelled] without Docker recovery when the worker cancels before dispatch and keeps the session usable', async () => {
    const { session, worker } = makeSession({
      callTool: async (name) => {
        if (name === 'browser_close') {
          throw new CancelledBeforeDispatchError(
            'Worker tool call "browser_close" was cancelled before dispatch.',
          );
        }
        return { content: [{ type: 'text', text: 'later:' + name }] };
      },
    });
    const attachSession = vi.fn(async () => session);
    const fakeDocker = makeFakeDocker();
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession,
    });
    await runtime.listTools();
    const result = await runtime.callTool('browser_close', {});
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[cancelled]')).toBe(true);
    expect(text).not.toContain('[outcome_unknown]');
    expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
    expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
    expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
    expect(worker.close).not.toHaveBeenCalled();
    expect(worker.terminateSession).not.toHaveBeenCalled();
    const later = await runtime.callTool('adguard_status', {});
    expect(resultText(later)).toBe('later:adguard_status');
    expect(attachSession).toHaveBeenCalledTimes(1);
    expect(worker.callTool).toHaveBeenCalledTimes(2);
  });

  it('browser_close treats a post-dispatch [cancelled] failure or result as outcome_unknown and still attempts pinned recovery', async () => {
    const cases: Array<{
      callTool: (
        name: string,
        args?: Record<string, unknown>,
        options?: { signal?: AbortSignal },
      ) => Promise<ToolResult>;
    }> = [
      {
        callTool: async () => {
          throw new ToolFailureError(
            '[cancelled]',
            'Worker tool call "browser_close" was cancelled after dispatch.',
          );
        },
      },
      {
        callTool: async () => ({
          isError: true,
          content: [{ type: 'text', text: '[cancelled] browser_close cancelled after dispatch' }],
        }),
      },
    ];
    for (const closeCase of cases) {
      const session = makeSession({ callTool: closeCase.callTool });
      const stopContainer = vi.fn(async () => ({ forced: false }));
      const waitForContainerRemoval = vi.fn(async () => true);
      const forceRemoveContainer = vi.fn(async () => undefined);
      const fakeDocker = makeFakeDocker({
        stopContainer,
        waitForContainerRemoval,
        forceRemoveContainer,
      });
      const runtime = createHostRuntime(config, {
        docker: fakeDocker.docker,
        attachSession: async () => session.session,
      });
      await runtime.listTools();
      const result = await runtime.callTool('browser_close', {});
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
      expect(stopContainer).toHaveBeenCalledWith(session.session.containerId);
      expect(waitForContainerRemoval).toHaveBeenCalledWith(session.session.containerId);
      expect(forceRemoveContainer).not.toHaveBeenCalled();
      expect(session.worker.close).toHaveBeenCalledTimes(1);
    }
  });

  it('browser_close logs forced termination and returns outcome_unknown when stop is forced or removal times out', async () => {
    const scenarios = [
      { stop: { forced: true }, removed: true },
      { stop: { forced: false }, removed: false },
    ];
    for (const scenario of scenarios) {
      const session = makeSession();
      const stopContainer = vi.fn(async () => scenario.stop);
      const waitForContainerRemoval = vi.fn(async () => scenario.removed);
      const forceRemoveContainer = vi.fn(async () => undefined);
      const log = vi.fn();
      const fakeDocker = makeFakeDocker({
        stopContainer,
        waitForContainerRemoval,
        forceRemoveContainer,
      });
      const runtime = createHostRuntime(config, {
        docker: fakeDocker.docker,
        attachSession: async () => session.session,
        log,
      });
      await runtime.listTools();
      const result = await runtime.callTool('browser_close', {});
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
      expect(forceRemoveContainer).toHaveBeenCalledWith(session.session.containerId);
      expect(stopContainer).toHaveBeenCalledWith(session.session.containerId);
      expect(waitForContainerRemoval).toHaveBeenCalledWith(session.session.containerId);
      expect(log).toHaveBeenCalled();
      expect(log.mock.calls.map((call) => String(call[0])).join('\n')).toMatch(
        /forced termination/i,
      );
    }
  });

  it('browser_close returns a worker session_closing response unchanged without calling docker stop', async () => {
    const closingResult: ToolResult = {
      isError: true,
      content: [
        { type: 'text', text: '[session_closing] Session is closing; the call was not started.' },
      ],
    };
    const session = makeSession({ callTool: async () => closingResult });
    const stopContainer = vi.fn(async () => ({ forced: false }));
    const waitForContainerRemoval = vi.fn(async () => true);
    const forceRemoveContainer = vi.fn(async () => undefined);
    const fakeDocker = makeFakeDocker({
      stopContainer,
      waitForContainerRemoval,
      forceRemoveContainer,
    });
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession: async () => session.session,
    });
    await runtime.listTools();
    const result = await runtime.callTool('browser_close', {});
    expect(result).toEqual(closingResult);
    expect(stopContainer).not.toHaveBeenCalled();
    expect(waitForContainerRemoval).not.toHaveBeenCalled();
    expect(forceRemoveContainer).not.toHaveBeenCalled();
    expect(session.worker.close).toHaveBeenCalledTimes(1);
  });

  it('close stops accepting new calls, aborts in-flight calls, terminates the MCP session within 2 seconds, closes the client, and never stops the container', async () => {
    let observedSignal: AbortSignal | undefined;
    let started: () => void = () => undefined;
    const callStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const session = makeSession({
      callTool: (_name, _args, options) => {
        observedSignal = options?.signal;
        started();
        return new Promise<ToolResult>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () =>
              reject(
                new ToolFailureError(
                  '[outcome_unknown]',
                  'worker call aborted during host shutdown',
                ),
              ),
            { once: true },
          );
        });
      },
    });
    const fakeDocker = makeFakeDocker();
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession: async () => session.session,
    });
    await runtime.listTools();
    const pending = runtime.callTool('adguard_set_setting', {
      key: 'hide-rate-block',
      value: true,
    });
    await callStarted;
    const closing = runtime.close();
    const rejected = await runtime.callTool('adguard_status', {});
    expect(rejected.isError).toBe(true);
    expect(resultText(rejected)).toBe(
      '[session_closing] Session is closing; the call was not started.',
    );
    await closing;
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
    expect(observedSignal?.aborted).toBe(true);
    expect(session.worker.terminateSession).toHaveBeenCalledTimes(1);
    expect(session.worker.close).toHaveBeenCalledTimes(1);
    expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
    expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
    expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
  });

  it('close during an active browser_close suppresses Docker stop recovery and leaves the container running', async () => {
    let started: () => void = () => undefined;
    const closeStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const session = makeSession({
      callTool: (_name, _args, options) => {
        started();
        return new Promise<ToolResult>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () => reject(new ToolFailureError('[outcome_unknown]', 'browser_close aborted')),
            { once: true },
          );
        });
      },
    });
    const fakeDocker = makeFakeDocker();
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession: async () => session.session,
    });
    await runtime.listTools();
    const pending = runtime.callTool('browser_close', {});
    await closeStarted;
    await runtime.close();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
    expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
    expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
    expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
    expect(session.worker.terminateSession).toHaveBeenCalledTimes(1);
    expect(session.worker.close).toHaveBeenCalledTimes(1);
  });

  it('close during an active browser_close terminates the worker MCP session and closes the client', async () => {
    const token = 'close-race-token';
    let browserCloseStarted = false;
    let releaseBrowserClose: () => void = () => undefined;
    const toolCore: WorkerToolCore = {
      listTools: async () => [makeTool('adguard_status')],
      callTool: async (name, _args, options) => {
        if (name === 'browser_close') {
          browserCloseStarted = true;
          await new Promise<void>((resolve) => {
            releaseBrowserClose = resolve;
            if (options?.signal?.aborted) {
              resolve();
              return;
            }
            options?.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
        }
        return { content: [{ type: 'text', text: 'ok' }] };
      },
    };
    const workerServer = createWorkerHttpServer({ token, toolCore });
    await new Promise<void>((resolve, reject) => {
      workerServer.once('error', reject);
      workerServer.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (workerServer.address() as AddressInfo).port;
    const client = await connectWorkerClient({ hostPort: port, token });
    const session: AttachedSession = {
      containerName: 'adguard-agent-sess-0123456789ab',
      containerId: 'container-id',
      imageId: 'sha256:' + 'a'.repeat(64),
      hostPort: port,
      token,
      worker: client,
    };
    const fakeDocker = makeFakeDocker();
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession: async () => session,
    });
    try {
      await runtime.listTools();
      expect(workerServer.sessionCount()).toBe(1);
      const pending = runtime.callTool('browser_close', {});
      await waitFor(() => browserCloseStarted);
      await runtime.close();
      await waitFor(() => workerServer.sessionCount() === 0, 1_000);
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
      expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
      expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
      expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
    } finally {
      releaseBrowserClose();
      await client.close().catch(() => undefined);
      workerServer.closeAllConnections?.();
      await new Promise<void>((resolve) => workerServer.close(() => resolve()));
      await workerServer.closeAllSessions().catch(() => undefined);
    }
  });

  it('close during a delayed browser_close re-inspection suppresses stop recovery and leaves the container running', async () => {
    let resolvePostInspect: (value: ContainerInfo) => void = () => undefined;
    const delayedInspect = new Promise<ContainerInfo>((resolve) => {
      resolvePostInspect = resolve;
    });
    let postInspectRequested = false;
    const inspectContainer = vi
      .fn()
      .mockResolvedValueOnce(makeInspectInfo())
      .mockImplementationOnce(async () => {
        postInspectRequested = true;
        return await delayedInspect;
      });
    const session = makeSession();
    const fakeDocker = makeFakeDocker({ inspectContainer });
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession: async () => session.session,
    });
    await runtime.listTools();
    const pending = runtime.callTool('browser_close', {});
    await waitFor(() => postInspectRequested);
    const closing = runtime.close();
    resolvePostInspect(makeInspectInfo({ id: session.session.containerId }));
    await closing;
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
    expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
    expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
    expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
    expect(session.worker.terminateSession).toHaveBeenCalledTimes(1);
    expect(session.worker.close).toHaveBeenCalledTimes(1);
  });

  it('close during a pending attach resolves without waiting and cleans up the session if attach resolves later', async () => {
    let resolveAttach: (value: AttachedSession) => void = () => undefined;
    const attachDeferred = new Promise<AttachedSession>((resolve) => {
      resolveAttach = resolve;
    });
    let attachResolved = false;
    const attachSession = vi.fn(() => attachDeferred);
    const fakeDocker = makeFakeDocker();
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession,
    });
    const pendingListing = runtime.listTools().catch(() => undefined);
    expect(attachSession).toHaveBeenCalledTimes(1);
    await runtime.close();
    expect(attachResolved).toBe(false);
    const newResult = await runtime.callTool('adguard_status', {});
    expect(newResult.isError).toBe(true);
    expect(resultText(newResult)).toBe(
      '[session_closing] Session is closing; the call was not started.',
    );
    const lateSession = makeSession();
    resolveAttach(lateSession.session);
    attachResolved = true;
    await waitFor(() => lateSession.worker.terminateSession.mock.calls.length > 0);
    await waitFor(() => lateSession.worker.close.mock.calls.length > 0);
    expect(lateSession.worker.terminateSession).toHaveBeenCalledTimes(1);
    expect(lateSession.worker.close).toHaveBeenCalledTimes(1);
    await pendingListing;

    let rejectAttach: (error: unknown) => void = () => undefined;
    const rejectDeferred = new Promise<AttachedSession>((_resolve, reject) => {
      rejectAttach = reject;
    });
    const rejectingRuntime = createHostRuntime(config, {
      docker: makeFakeDocker().docker,
      attachSession: vi.fn(() => rejectDeferred),
    });
    const pendingRejectListing = rejectingRuntime.listTools().catch(() => undefined);
    await rejectingRuntime.close();
    rejectAttach(new Error('late attach failure'));
    await pendingRejectListing;
    const rejectedNewCall = await rejectingRuntime.callTool('adguard_status', {});
    expect(resultText(rejectedNewCall)).toBe(
      '[session_closing] Session is closing; the call was not started.',
    );
  });

  it('serve logs use stderr, not stdout', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    stdout.on('data', (chunk: Buffer | string) => stdoutChunks.push(chunk.toString()));
    stderr.on('data', (chunk: Buffer | string) => stderrChunks.push(chunk.toString()));
    const runtime: HostRuntime = {
      listTools: vi.fn(async () => [makeTool('adguard_status')]),
      callTool: vi.fn(async (name: string) => ({
        content: [{ type: 'text' as const, text: 'ok:' + name }],
      })),
      close: vi.fn(async () => {
        throw new Error('shutdown-note');
      }),
    };
    const processStdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const running = runStdioServer(config, {
      runtime,
      stdin,
      stdout,
      stderr,
    });
    try {
      stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test-client', version: '1.0.0' },
          },
        }) + '\n',
      );
      const allLines = () =>
        stdoutChunks
          .join('')
          .split('\n')
          .filter((line) => line.length > 0);
      await waitForLine(allLines, (line) => line.includes('"id":1'));
      stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n',
      );
      const listLine = await waitForLine(allLines, (line) => line.includes('"id":2'));
      const listMessage = JSON.parse(listLine) as {
        result: { tools: Array<{ name: string }> };
      };
      expect(listMessage.result.tools.map((tool) => tool.name)).toEqual(['adguard_status']);
      stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'adguard_status', arguments: {} },
        }) + '\n',
      );
      const callLine = await waitForLine(allLines, (line) => line.includes('"id":3'));
      const callMessage = JSON.parse(callLine) as {
        result: { content: Array<{ type: string; text: string }> };
      };
      expect(callMessage.result.content).toEqual([{ type: 'text', text: 'ok:adguard_status' }]);
      stdin.end();
      await running;
      expect(runtime.close).toHaveBeenCalledTimes(1);
      expect(processStdoutSpy).not.toHaveBeenCalled();
      const finalLines = stdoutChunks
        .join('')
        .split('\n')
        .filter((line) => line.length > 0);
      for (const line of finalLines) {
        const parsed = JSON.parse(line) as { jsonrpc?: string };
        expect(parsed.jsonrpc).toBe('2.0');
      }
      expect(stdoutChunks.join('')).not.toContain('shutdown-note');
      expect(stderrChunks.join('')).toContain('shutdown-note');
    } finally {
      processStdoutSpy.mockRestore();
      stdin.destroy();
    }
  });

  it('hostErrorToToolResult converts ToolFailureError and generic errors', () => {
    expect(
      hostErrorToToolResult(new ToolFailureError('[conflict]', 'container name is taken')),
    ).toEqual({
      isError: true,
      content: [{ type: 'text', text: '[conflict] container name is taken' }],
    });
    const generic = hostErrorToToolResult(new Error('unexpected failure'));
    expect(generic.isError).toBe(true);
    expect(resultText(generic)).toContain('unexpected failure');
  });

  it('hostErrorToToolResult redacts bearer authorization values in tool errors', () => {
    const secret = 'secret-value';
    const cases: Array<{ error: unknown; prefix: string }> = [
      {
        error: new ToolFailureError('[docker_unavailable]', 'worker said Bearer ' + secret),
        prefix: '[docker_unavailable]',
      },
      { error: new Error('worker said Bearer ' + secret), prefix: '[worker_unhealthy]' },
    ];
    for (const entry of cases) {
      const result = hostErrorToToolResult(entry.error);
      expect(result.isError).toBe(true);
      const text = resultText(result);
      expect(text.startsWith(entry.prefix)).toBe(true);
      expect(text).toContain('Bearer [redacted]');
      expect(text).not.toContain(secret);
    }
  });

  it('callTool passes the MCP request signal to the worker client', async () => {
    const { session, worker } = makeSession();
    const forwarded: { signal?: AbortSignal } = {};
    worker.callTool.mockImplementationOnce(
      (_name, _args, options) =>
        new Promise<ToolResult>((_resolve, reject) => {
          forwarded.signal = options?.signal;
          options?.signal?.addEventListener(
            'abort',
            () => reject(new ToolFailureError('[outcome_unknown]', 'caller aborted')),
            { once: true },
          );
        }),
    );
    const runtime = createHostRuntime(config, {
      attachSession: async () => session,
    });
    const controller = new AbortController();
    const pending = runtime.callTool(
      'adguard_set_setting',
      { key: 'hide-rate-block', value: true },
      { signal: controller.signal },
    );
    await waitFor(() => worker.callTool.mock.calls.length > 0);
    expect(worker.callTool).toHaveBeenCalledWith(
      'adguard_set_setting',
      { key: 'hide-rate-block', value: true },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(forwarded.signal?.aborted).toBe(false);
    controller.abort();
    expect(forwarded.signal?.aborted).toBe(true);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result).startsWith('[outcome_unknown]')).toBe(true);
  });

  it('tools/call cancellation after dispatch returns outcome_unknown tool result and sends once', async () => {
    const { session, worker } = makeSession({
      callTool: (_name, _args, options) =>
        new Promise<ToolResult>((_resolve, reject) => {
          options?.signal?.addEventListener(
            'abort',
            () =>
              reject(
                new ToolFailureError(
                  '[outcome_unknown]',
                  'Worker tool call failed after dispatch; outcome is unknown. Reconcile state with adguard_get_settings before retrying.',
                ),
              ),
            { once: true },
          );
        }),
    });
    const runtime = createHostRuntime(config, {
      attachSession: async () => session,
    });
    const controller = new AbortController();
    const pending = runtime.callTool(
      'adguard_set_setting',
      { key: 'hide-rate-block', value: true },
      { signal: controller.signal },
    );
    await Promise.resolve();
    controller.abort();
    const result = await pending;
    expect(result.isError).toBe(true);
    const text = resultText(result);
    expect(text.startsWith('[outcome_unknown]')).toBe(true);
    expect(text).toContain('adguard_get_settings');
    expect(worker.callTool).toHaveBeenCalledTimes(1);
  });

  it('callTool outcome_unknown names reconciliation tool for AdGuard mutations', async () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['adguard_set_setting', { key: 'hide-rate-block', value: true }, 'adguard_get_settings'],
      ['adguard_set_filter_enabled', { filterId: 2, enabled: true }, 'adguard_get_filters'],
      [
        'adguard_add_custom_filter',
        { url: 'https://example.com/filter.txt' },
        'adguard_get_filters',
      ],
      ['adguard_remove_custom_filter', { filterId: 1000 }, 'adguard_get_filters'],
      ['adguard_add_user_rules', { rules: ['||example.com^'] }, 'adguard_get_user_rules'],
      ['adguard_set_allowlist', { domains: ['example.com'] }, 'adguard_get_allowlist'],
      [
        'adguard_reset_extension',
        {},
        'adguard_status, adguard_get_settings, adguard_get_filters, adguard_get_user_rules, adguard_get_allowlist',
      ],
    ];
    for (const [name, args, expectedTool] of cases) {
      const runtime = createHostRuntime(config, {
        attachSession: async () =>
          makeSession({
            callTool: async () => {
              throw new Error('socket closed after send');
            },
          }).session,
      });
      const result = await runtime.callTool(name, args);
      expect(result.isError).toBe(true);
      const text = resultText(result);
      expect(text.startsWith('[outcome_unknown]')).toBe(true);
      expect(text).toContain(expectedTool);
    }
  });

  it('pre-aborted ordinary and browser_close calls return [cancelled] before attach, worker dispatch, or Docker stop', async () => {
    const callCases: Array<[string, Record<string, unknown>]> = [
      ['adguard_set_setting', { key: 'hide-rate-block', value: true }],
      ['browser_close', {}],
    ];
    for (const [name, args] of callCases) {
      const attachSession = vi.fn(async () => makeSession().session);
      const fakeDocker = makeFakeDocker();
      const runtime = createHostRuntime(config, {
        docker: fakeDocker.docker,
        attachSession,
      });
      const controller = new AbortController();
      controller.abort();
      const result = await runtime.callTool(name, args, { signal: controller.signal });
      expect(result.isError).toBe(true);
      expect(resultText(result)).toBe('[cancelled] Tool call was cancelled before it started.');
      expect(attachSession).not.toHaveBeenCalled();
      expect(fakeDocker.methods.inspectContainer).not.toHaveBeenCalled();
      expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
      expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
      expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
    }

    for (const [name, args] of callCases) {
      const { session, worker } = makeSession();
      const fakeDocker = makeFakeDocker();
      const runtime = createHostRuntime(config, {
        docker: fakeDocker.docker,
        attachSession: async () => session,
      });
      await runtime.listTools();
      const controller = new AbortController();
      controller.abort();
      const result = await runtime.callTool(name, args, { signal: controller.signal });
      expect(resultText(result)).toBe('[cancelled] Tool call was cancelled before it started.');
      expect(worker.callTool).not.toHaveBeenCalled();
      expect(fakeDocker.methods.inspectContainer).not.toHaveBeenCalled();
      expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
      expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
      expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
    }
  });

  it('abort during attach returns [cancelled] and performs no dispatch or Docker stop for ordinary and browser_close calls', async () => {
    const callCases: Array<[string, Record<string, unknown>]> = [
      ['adguard_set_setting', { key: 'hide-rate-block', value: true }],
      ['browser_close', {}],
    ];
    for (const [name, args] of callCases) {
      let resolveAttach: (value: AttachedSession) => void = () => undefined;
      const deferred = new Promise<AttachedSession>((resolve) => {
        resolveAttach = resolve;
      });
      const attachSession = vi.fn(() => deferred);
      const { session, worker } = makeSession();
      const fakeDocker = makeFakeDocker();
      const runtime = createHostRuntime(config, {
        docker: fakeDocker.docker,
        attachSession,
      });
      const controller = new AbortController();
      const pending = runtime.callTool(name, args, { signal: controller.signal });
      expect(attachSession).toHaveBeenCalledTimes(1);
      controller.abort();
      resolveAttach(session);
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(resultText(result)).toBe('[cancelled] Tool call was cancelled before it started.');
      expect(worker.callTool).not.toHaveBeenCalled();
      expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
      expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
      expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
    }
  });

  it('abort during live-session inspection returns [cancelled] before dispatch or Docker stop', async () => {
    const callCases: Array<[string, Record<string, unknown>]> = [
      ['adguard_set_setting', { key: 'hide-rate-block', value: true }],
      ['browser_close', {}],
    ];
    for (const [name, args] of callCases) {
      const { session, worker } = makeSession();
      let resolveInspect: (value: ContainerInfo) => void = () => undefined;
      const inspectDeferred = new Promise<ContainerInfo>((resolve) => {
        resolveInspect = resolve;
      });
      const inspectContainer = vi.fn(async () => inspectDeferred);
      const fakeDocker = makeFakeDocker({ inspectContainer });
      const runtime = createHostRuntime(config, {
        docker: fakeDocker.docker,
        attachSession: async () => session,
      });
      await runtime.listTools();
      const controller = new AbortController();
      const pending = runtime.callTool(name, args, { signal: controller.signal });
      expect(inspectContainer).toHaveBeenCalledTimes(1);
      controller.abort();
      resolveInspect(makeInspectInfo());
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(resultText(result)).toBe('[cancelled] Tool call was cancelled before it started.');
      expect(worker.callTool).not.toHaveBeenCalled();
      expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
      expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
      expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
    }
  });

  it('abort during live-session inspection of a missing, stopped, or replaced container returns [cancelled] without a second attach or Docker stop', async () => {
    const staleCases: Array<{ inspect: ContainerInfo | null }> = [
      { inspect: null },
      { inspect: makeInspectInfo({ running: false }) },
      {
        inspect: makeInspectInfo({ id: 'replacement-container-id', name: 'replacement' }),
      },
    ];
    const callCases: Array<[string, Record<string, unknown>]> = [
      ['adguard_set_setting', { key: 'hide-rate-block', value: true }],
      ['browser_close', {}],
    ];
    for (const stale of staleCases) {
      for (const [name, args] of callCases) {
        const { session, worker } = makeSession();
        let resolveInspect: (value: ContainerInfo | null) => void = () => undefined;
        const inspectDeferred = new Promise<ContainerInfo | null>((resolve) => {
          resolveInspect = resolve;
        });
        const inspectContainer = vi.fn(() => inspectDeferred);
        const attachSession = vi.fn(async () => session);
        const fakeDocker = makeFakeDocker({ inspectContainer });
        const runtime = createHostRuntime(config, {
          docker: fakeDocker.docker,
          attachSession,
        });
        await runtime.listTools();
        const controller = new AbortController();
        const pending = runtime.callTool(name, args, { signal: controller.signal });
        expect(inspectContainer).toHaveBeenCalledTimes(1);
        controller.abort();
        resolveInspect(stale.inspect);
        const result = await pending;
        expect(result.isError).toBe(true);
        expect(resultText(result)).toBe('[cancelled] Tool call was cancelled before it started.');
        expect(attachSession).toHaveBeenCalledTimes(1);
        expect(worker.callTool).not.toHaveBeenCalled();
        expect(worker.close).not.toHaveBeenCalled();
        expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
        expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
        expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
      }
    }
  });

  it('abort while closing a stale session client returns [cancelled] before a replacement attach', async () => {
    const first = makeSession();
    const second = makeSession();
    let resolveClose: () => void = () => undefined;
    const closeDeferred = new Promise<undefined>((resolve) => {
      resolveClose = () => resolve(undefined);
    });
    first.worker.close.mockImplementationOnce(() => closeDeferred);
    const inspectContainer = vi.fn(async () => null);
    const attachSession = vi
      .fn()
      .mockResolvedValueOnce(first.session)
      .mockResolvedValueOnce(second.session);
    const fakeDocker = makeFakeDocker({ inspectContainer });
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession,
    });
    await runtime.listTools();
    const controller = new AbortController();
    const pending = runtime.callTool(
      'adguard_set_setting',
      {
        key: 'hide-rate-block',
        value: true,
      },
      { signal: controller.signal },
    );
    await waitFor(() => first.worker.close.mock.calls.length > 0);
    controller.abort();
    resolveClose();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(resultText(result)).toBe('[cancelled] Tool call was cancelled before it started.');
    expect(attachSession).toHaveBeenCalledTimes(1);
    expect(second.worker.callTool).not.toHaveBeenCalled();
    expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
    expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
    expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
  });

  it('browser_close cancelled during reconnect after session-not-found returns [cancelled] without Docker stop and reuses the session', async () => {
    const token = 'browser-close-reconnect-cancel-token';
    const dispatched: Array<{ name: string; args?: Record<string, unknown> }> = [];
    const toolCore: WorkerToolCore = {
      listTools: async () => [makeTool('adguard_status')],
      callTool: async (name, args) => {
        dispatched.push({ name, args });
        return { content: [{ type: 'text', text: 'worker:' + name }] };
      },
    };
    const workerServer = createWorkerHttpServer({ token, toolCore });
    await new Promise<void>((resolve, reject) => {
      workerServer.once('error', reject);
      workerServer.listen(0, '127.0.0.1', () => resolve());
    });
    const port = (workerServer.address() as AddressInfo).port;
    const client = await connectWorkerClient({ hostPort: port, token });
    const session: AttachedSession = {
      containerName: 'adguard-agent-sess-0123456789ab',
      containerId: 'container-id',
      imageId: 'sha256:' + 'a'.repeat(64),
      hostPort: port,
      token,
      worker: client,
    };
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
        if (initializeRequests === 1) {
          reconnectStarted();
          await reconnectGate;
        }
      }
      if (bodyText.includes('"tools/call"')) {
        callRequests += 1;
        if (callRequests === 1) {
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32001, message: 'Session not found' },
              id: null,
            }),
            { status: 404, headers: { 'Content-Type': 'application/json' } },
          );
        }
      }
      return originalFetch(input, init);
    });
    const fakeDocker = makeFakeDocker();
    const runtime = createHostRuntime(config, {
      docker: fakeDocker.docker,
      attachSession: async () => session,
    });
    try {
      await runtime.listTools();
      const controller = new AbortController();
      const pending = runtime.callTool('browser_close', {}, { signal: controller.signal });
      await reconnectSeen;
      controller.abort();
      const result = await settleWithin(pending);
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[cancelled]')).toBe(true);
      expect(resultText(result)).not.toContain('[outcome_unknown]');
      expect(callRequests).toBe(1);
      expect(dispatched).toHaveLength(0);
      expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
      expect(fakeDocker.methods.waitForContainerRemoval).not.toHaveBeenCalled();
      expect(fakeDocker.methods.forceRemoveContainer).not.toHaveBeenCalled();
      releaseReconnect();
      const later = await runtime.callTool('adguard_status', {});
      expect(resultText(later)).toBe('worker:adguard_status');
      expect(dispatched).toEqual([{ name: 'adguard_status', args: {} }]);
      expect(fakeDocker.methods.stopContainer).not.toHaveBeenCalled();
    } finally {
      releaseReconnect();
      fetchSpy.mockRestore();
      await client.close().catch(() => undefined);
      workerServer.closeAllConnections?.();
      await new Promise<void>((resolve) => workerServer.close(() => resolve()));
      await workerServer.closeAllSessions().catch(() => undefined);
    }
  });

  it('callTool maps aborted non-mutation worker failures after dispatch to [cancelled] and mutations to outcome_unknown', async () => {
    const nonMutationCases: Array<[string, Record<string, unknown>]> = [
      ['adguard_get_settings', {}],
      ['adguard_status', {}],
      ['browser_take_screenshot', {}],
    ];
    for (const [name, args] of nonMutationCases) {
      let markStarted: () => void = () => undefined;
      const startedCall = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const { session, worker } = makeSession({
        callTool: (_name, _args, options) =>
          new Promise<ToolResult>((_resolve, reject) => {
            markStarted();
            const abort = (): void => reject(new Error('socket closed after abort'));
            if (options?.signal?.aborted) {
              abort();
              return;
            }
            options?.signal?.addEventListener('abort', abort, { once: true });
          }),
      });
      const runtime = createHostRuntime(config, {
        docker: makeFakeDocker().docker,
        attachSession: async () => session,
      });
      const controller = new AbortController();
      const pending = runtime.callTool(name, args, { signal: controller.signal });
      await startedCall;
      controller.abort();
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[cancelled]')).toBe(true);
      expect(resultText(result)).not.toContain('[outcome_unknown]');
      expect(worker.callTool).toHaveBeenCalledTimes(1);
    }

    let markMutationStarted: () => void = () => undefined;
    const mutationStarted = new Promise<void>((resolve) => {
      markMutationStarted = resolve;
    });
    const mutation = makeSession({
      callTool: (_name, _args, options) =>
        new Promise<ToolResult>((_resolve, reject) => {
          markMutationStarted();
          const abort = (): void => reject(new Error('socket closed after abort'));
          if (options?.signal?.aborted) {
            abort();
            return;
          }
          options?.signal?.addEventListener('abort', abort, { once: true });
        }),
    });
    const mutationRuntime = createHostRuntime(config, {
      docker: makeFakeDocker().docker,
      attachSession: async () => mutation.session,
    });
    const mutationController = new AbortController();
    const mutationPending = mutationRuntime.callTool(
      'adguard_set_setting',
      { key: 'hide-rate-block', value: true },
      { signal: mutationController.signal },
    );
    await mutationStarted;
    mutationController.abort();
    const mutationResult = await mutationPending;
    expect(mutationResult.isError).toBe(true);
    const mutationText = resultText(mutationResult);
    expect(mutationText.startsWith('[outcome_unknown]')).toBe(true);
    expect(mutationText).toContain('adguard_get_settings');
    expect(mutation.worker.callTool).toHaveBeenCalledTimes(1);
  });

  it('callTool preserves an already-settled successful result when the caller signal aborts', async () => {
    let markStarted: () => void = () => undefined;
    const startedCall = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseResult: (result: ToolResult) => void = () => undefined;
    const deferred = new Promise<ToolResult>((resolve) => {
      releaseResult = resolve;
    });
    const { session, worker } = makeSession({
      callTool: () => {
        markStarted();
        return deferred;
      },
    });
    const runtime = createHostRuntime(config, {
      docker: makeFakeDocker().docker,
      attachSession: async () => session,
    });
    const controller = new AbortController();
    const settled: ToolResult = { content: [{ type: 'text', text: 'settled-ok' }] };
    const pending = runtime.callTool('adguard_get_settings', {}, { signal: controller.signal });
    await startedCall;
    releaseResult(settled);
    controller.abort();
    await expect(pending).resolves.toEqual(settled);
    expect(worker.callTool).toHaveBeenCalledTimes(1);
  });
});
