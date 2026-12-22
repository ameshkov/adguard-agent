import { randomBytes } from 'node:crypto';
import { ToolFailureError, type ContainerInfo, type ServeConfig } from '../shared/types.js';
import {
  DockerNameConflictError,
  createDockerAdapter,
  type DockerAdapter,
  type RunSessionContainerSpec,
} from './docker.js';
import {
  assertManagedSessionLabels,
  buildContainerLabels,
  containerNameFor,
  volumeNameFor,
} from './session.js';
import {
  WorkerClosingError,
  connectWorkerClient,
  waitForWorkerHealth,
  type WorkerClient,
} from './worker-client.js';

export const SESSION_CLOSING_WAIT_MS = 25_000;
export const SESSION_CLOSING_POLL_INTERVAL_MS = 250;

export interface AttachSessionOptions {
  config: ServeConfig;
  docker?: DockerAdapter;
  generateToken?: () => string;
  connectWorkerClient?: typeof connectWorkerClient;
  waitForWorkerHealth?: typeof waitForWorkerHealth;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  closingWaitMs?: number;
  closingPollIntervalMs?: number;
}

export interface AttachedSession {
  containerName: string;
  containerId: string;
  imageId: string;
  hostPort: number;
  token: string;
  worker: WorkerClient;
}

function requireEndpoint(
  container: ContainerInfo,
  containerName: string,
  sessionName: string,
): { hostPort: number; token: string } {
  if (container.hostPort === undefined || container.token === undefined) {
    throw new ToolFailureError(
      '[session_config_mismatch]',
      'Session container ' +
        containerName +
        ' is missing worker connection metadata. Run adguard-mcp close -s ' +
        sessionName +
        ' and start the session again.',
    );
  }
  return { hostPort: container.hostPort, token: container.token };
}

function sanitizeError(error: unknown, tokens: string[]): Error {
  let message = error instanceof Error ? error.message : String(error);
  for (const token of tokens) {
    if (token.length > 0) {
      message = message.split(token).join('[redacted]');
    }
  }
  if (error instanceof ToolFailureError) {
    return new ToolFailureError(error.prefix, message);
  }
  return new Error(message);
}

function configMismatchError(
  containerName: string,
  sessionName: string,
  detail: string,
): ToolFailureError {
  return new ToolFailureError(
    '[session_config_mismatch]',
    'Session container ' +
      containerName +
      ' ' +
      detail +
      ' Run adguard-mcp close -s ' +
      sessionName +
      ' and start the session again.',
  );
}

function validateStableContainerIdentity(
  container: ContainerInfo,
  expected: { config: ServeConfig; labels: Record<string, string>; imageId: string },
): void {
  const config = expected.config;
  assertManagedSessionLabels(container, {
    workspace: config.workspace,
    sessionName: config.sessionName,
    containerName: containerNameFor(config.workspace, config.sessionName),
  });
  const configurationLabels = [
    'adguard-mcp.persistent',
    'adguard-mcp.image',
    'adguard-mcp.uid',
    'adguard-mcp.gid',
  ];
  const labelMismatch = configurationLabels.some(
    (key) => container.labels[key] !== expected.labels[key],
  );
  if (labelMismatch) {
    throw configMismatchError(
      container.name,
      config.sessionName,
      'does not match the requested persistence mode, image reference, UID, or GID.',
    );
  }
  if (container.imageId !== expected.imageId) {
    throw configMismatchError(container.name, config.sessionName, 'uses a different image ID.');
  }
}

export function validateAttachableContainer(
  container: ContainerInfo,
  expected: { config: ServeConfig; labels: Record<string, string>; imageId: string },
): void {
  validateStableContainerIdentity(container, expected);
  if (!container.running) {
    throw configMismatchError(container.name, expected.config.sessionName, 'is not running.');
  }
}

export async function attachSession(options: AttachSessionOptions): Promise<AttachedSession> {
  const config = options.config;
  const docker = options.docker ?? createDockerAdapter();
  const generateToken = options.generateToken ?? (() => randomBytes(32).toString('hex'));
  const waitForWorkerHealthFn = options.waitForWorkerHealth ?? waitForWorkerHealth;
  const connectWorkerClientFn = options.connectWorkerClient ?? connectWorkerClient;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  const closingWaitMs = options.closingWaitMs ?? SESSION_CLOSING_WAIT_MS;
  const closingPollIntervalMs = options.closingPollIntervalMs ?? SESSION_CLOSING_POLL_INTERVAL_MS;
  const tokens: string[] = [];

  try {
    await docker.assertLocalEndpoint();
    const imageId = await docker.resolveImageId(config.imageRef);
    const containerName = containerNameFor(config.workspace, config.sessionName);
    const labels = buildContainerLabels({
      sessionName: config.sessionName,
      workspace: config.workspace,
      imageRef: config.imageRef,
      persistent: config.persistent,
      uid: config.uid,
      gid: config.gid,
    });
    const volumeName = config.persistent
      ? volumeNameFor(config.workspace, config.sessionName)
      : undefined;

    const closingError = (): ToolFailureError =>
      new ToolFailureError(
        '[session_closing]',
        'Session container ' +
          containerName +
          ' is still closing after ' +
          String(closingWaitMs) +
          ' ms. Wait for it to stop or run adguard-mcp close -s ' +
          config.sessionName +
          ' to force cleanup.',
      );

    const waitForClosingRemoval = async (closingId: string): Promise<boolean> => {
      const startedAt = now();
      for (;;) {
        const elapsed = now() - startedAt;
        if (elapsed >= closingWaitMs) {
          throw closingError();
        }
        const inspected = await docker.inspectContainer(containerName);
        if (!inspected) {
          return false;
        }
        if (inspected.id !== closingId) {
          return true;
        }
        validateStableContainerIdentity(inspected, { config, labels, imageId });
        const afterInspect = now() - startedAt;
        if (afterInspect >= closingWaitMs) {
          throw closingError();
        }
        await sleep(Math.min(closingPollIntervalMs, closingWaitMs - afterInspect));
      }
    };

    for (;;) {
      const existing: ContainerInfo | null = await docker.inspectContainer(containerName);
      let existingReady = false;
      let existingEndpoint: { hostPort: number; token: string } | undefined;
      let existingContainer: ContainerInfo | undefined;
      if (existing) {
        validateAttachableContainer(existing, { config, labels, imageId });
        const endpoint = requireEndpoint(existing, containerName, config.sessionName);
        const existingId = existing.id;
        tokens.push(endpoint.token);
        try {
          await waitForWorkerHealthFn({
            hostPort: endpoint.hostPort,
            token: endpoint.token,
            getLogs: () => docker.logs(existingId),
          });
          existingReady = true;
          existingEndpoint = endpoint;
          existingContainer = existing;
        } catch (error) {
          if (error instanceof WorkerClosingError) {
            if (await waitForClosingRemoval(existingId)) {
              continue;
            }
          } else if (
            error instanceof ToolFailureError &&
            error.prefix === '[session_config_mismatch]'
          ) {
            const message = error.message.includes('adguard-mcp close -s')
              ? error.message
              : error.message +
                ' Run adguard-mcp close -s ' +
                config.sessionName +
                ' and start the session again.';
            throw new ToolFailureError(error.prefix, message);
          } else {
            throw error;
          }
        }
      }
      if (existingReady && existingEndpoint && existingContainer) {
        const worker = await connectWorkerClientFn({
          hostPort: existingEndpoint.hostPort,
          token: existingEndpoint.token,
        });
        return {
          containerName,
          containerId: existingContainer.id,
          imageId,
          hostPort: existingEndpoint.hostPort,
          token: existingEndpoint.token,
          worker,
        };
      }

      const generatedToken = generateToken();
      tokens.push(generatedToken);
      const spec: RunSessionContainerSpec = {
        containerName,
        workspace: config.workspace,
        imageRef: config.imageRef,
        labels,
        uid: config.uid,
        gid: config.gid,
        persistent: config.persistent,
        ...(volumeName === undefined ? {} : { volumeName }),
        addHosts: config.addHosts,
      };
      let startedId: string;
      try {
        startedId = await docker.runSessionContainer(spec, generatedToken);
      } catch (error) {
        if (error instanceof DockerNameConflictError) {
          continue;
        }
        throw error;
      }

      try {
        const started = await docker.inspectContainer(startedId);
        if (!started) {
          throw new ToolFailureError(
            '[worker_unhealthy]',
            'Container ' + containerName + ' was not found after docker run.',
          );
        }
        const endpoint = requireEndpoint(started, containerName, config.sessionName);
        tokens.push(endpoint.token);
        await waitForWorkerHealthFn({
          hostPort: endpoint.hostPort,
          token: endpoint.token,
          getLogs: () => docker.logs(startedId),
        });
        const worker = await connectWorkerClientFn({
          hostPort: endpoint.hostPort,
          token: endpoint.token,
        });
        return {
          containerName,
          containerId: started.id,
          imageId,
          hostPort: endpoint.hostPort,
          token: endpoint.token,
          worker,
        };
      } catch (error) {
        const logs = await docker.logs(startedId).catch(() => '');
        try {
          await docker.forceRemoveContainer(startedId);
        } catch {
          // Ignore cleanup failures and preserve the startup error.
        }
        if (error instanceof ToolFailureError && error.prefix !== '[worker_unhealthy]') {
          throw error;
        }
        if (error instanceof ToolFailureError) {
          const logSuffix =
            logs.length > 0 && !error.message.includes('Worker logs:')
              ? ' Worker logs:\n' + logs
              : '';
          throw new ToolFailureError(error.prefix, error.message + logSuffix);
        }
        const message = error instanceof Error ? error.message : String(error);
        const logSuffix = logs.length > 0 ? ' Worker logs:\n' + logs : '';
        throw new ToolFailureError(
          '[worker_unhealthy]',
          'Worker failed to start: ' + message + logSuffix,
        );
      }
    }
  } catch (error) {
    throw sanitizeError(error, tokens);
  }
}
