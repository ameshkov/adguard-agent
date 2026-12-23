import { lstatSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { createConnection } from '@playwright/mcp';
import type { BrowserContext } from 'playwright';
import { PACKAGE_VERSION, type ToolResult } from '../shared/types.js';

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const IN_PROCESS_REQUEST_TIMEOUT_MS = 240_000;

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const PLAYWRIGHT_OUTPUT_DIR_NAME = '.adguard-agent-mcp';

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const PLAYWRIGHT_MCP_CONFIG: NonNullable<Parameters<typeof createConnection>[0]> = {
  browser: { isolated: false },
  capabilities: ['storage'],
  ignoreRoots: true,
  outputDir: '/work/' + PLAYWRIGHT_OUTPUT_DIR_NAME,
  webmcp: false,
  allowUnrestrictedFileAccess: false,
};

function ensurePlaywrightOutputGitignore(outputDir: string, workspaceDir: string): void {
  try {
    const stats = lstatSync(outputDir);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      return;
    }
    const realWorkspace = realpathSync(workspaceDir);
    const realOutput = realpathSync(outputDir);
    if (realOutput !== path.join(realWorkspace, PLAYWRIGHT_OUTPUT_DIR_NAME)) {
      return;
    }
    writeFileSync(path.join(realOutput, '.gitignore'), '*\n', { flag: 'wx' });
  } catch {
    // Best effort: output directory validation or .gitignore creation must not fail a tool call.
  }
}

export function isHiddenPlaywrightTool(name: string): boolean {
  return name === 'browser_run_code_unsafe' || name.startsWith('webmcp_');
}

export function filterPlaywrightTools(tools: Tool[]): Tool[] {
  return tools.filter((tool) => !isHiddenPlaywrightTool(tool.name));
}

type PlaywrightServer = Awaited<ReturnType<typeof createConnection>>;

type PlaywrightConnectionFactory = (
  config: Parameters<typeof createConnection>[0],
  getContext: () => Promise<BrowserContext>,
) => Promise<PlaywrightServer>;

export interface PlaywrightBridgeOptions {
  getContext: () => Promise<BrowserContext>;
  workspaceDir?: string;
  createConnection?: PlaywrightConnectionFactory;
}

export interface PlaywrightBridge {
  listTools(): Promise<Tool[]>;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    options?: { signal?: AbortSignal },
  ): Promise<ToolResult>;
  close(): Promise<void>;
}

export async function createPlaywrightBridge(
  options: PlaywrightBridgeOptions,
): Promise<PlaywrightBridge> {
  const workspaceDir = options.workspaceDir ?? '/work';
  const outputDir = path.join(workspaceDir, PLAYWRIGHT_OUTPUT_DIR_NAME);
  process.chdir(workspaceDir);
  const factory: PlaywrightConnectionFactory =
    options.createConnection ?? ((config, getContext) => createConnection(config, getContext));
  const server = await factory({ ...PLAYWRIGHT_MCP_CONFIG, outputDir }, options.getContext);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'adguard-agent-worker', version: PACKAGE_VERSION });
  await server.connect(serverTransport);
  await client.connect(clientTransport, { timeout: IN_PROCESS_REQUEST_TIMEOUT_MS });

  return {
    async listTools(): Promise<Tool[]> {
      const result = await client.listTools(undefined, {
        timeout: IN_PROCESS_REQUEST_TIMEOUT_MS,
      });
      return filterPlaywrightTools(result.tools);
    },

    async callTool(
      name: string,
      args?: Record<string, unknown>,
      callOptions?: { signal?: AbortSignal },
    ): Promise<ToolResult> {
      if (isHiddenPlaywrightTool(name)) {
        return {
          isError: true,
          content: [{ type: 'text', text: '[invalid_input] Tool ' + name + ' is not available.' }],
        };
      }
      const result = (await client.callTool({ name, arguments: args ?? {} }, undefined, {
        timeout: IN_PROCESS_REQUEST_TIMEOUT_MS,
        ...(callOptions?.signal ? { signal: callOptions.signal } : {}),
      })) as ToolResult;
      ensurePlaywrightOutputGitignore(outputDir, workspaceDir);
      return result;
    },

    async close(): Promise<void> {
      try {
        await client.close();
      } catch {
        // Client may already be closed.
      }
      try {
        await server.close();
      } catch {
        // Server may already be closed.
      }
    },
  };
}
