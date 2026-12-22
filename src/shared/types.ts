import { readFileSync } from 'node:fs';
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

export const ADGUARD_RECONCILIATION_TOOLS = {
  adguard_set_setting: 'adguard_get_settings',
  adguard_set_protection: 'adguard_get_settings',
  adguard_reset_extension:
    'adguard_status, adguard_get_settings, adguard_get_filters, adguard_get_user_rules, adguard_get_allowlist',
  adguard_set_filter_enabled: 'adguard_get_filters',
  adguard_add_custom_filter: 'adguard_get_filters',
  adguard_remove_custom_filter: 'adguard_get_filters',
  adguard_add_user_rules: 'adguard_get_user_rules',
  adguard_remove_user_rules: 'adguard_get_user_rules',
  adguard_set_user_rules: 'adguard_get_user_rules',
  adguard_set_allowlist: 'adguard_get_allowlist',
} as const;

type AdguardMutationToolName = keyof typeof ADGUARD_RECONCILIATION_TOOLS;

export function reconciliationToolForTool(name: string): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(ADGUARD_RECONCILIATION_TOOLS, name)) {
    return undefined;
  }
  return ADGUARD_RECONCILIATION_TOOLS[name as AdguardMutationToolName];
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function loadPackageVersion(): string {
  const url = new URL('../../package.json', import.meta.url);
  const parsed: unknown = JSON.parse(readFileSync(url, 'utf8'));
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    typeof (parsed as { version?: unknown }).version !== 'string'
  ) {
    throw new Error('package.json does not contain a string version');
  }
  return (parsed as { version: string }).version;
}

export const PACKAGE_VERSION = loadPackageVersion();
export const API_PROTOCOL = 1 as const;
export const WORKER_PORT = 8765;
export const DEFAULT_SESSION_NAME = 'default';
export const DEFAULT_IMAGE = 'adguard-agent-browser:latest';
export const DEFAULT_ADGUARD_VERSION = '5.6.3';
export const DEFAULT_ADGUARD_SHA256 =
  '51ae829f5a53c02d3ee88651d949d9005620894071390d64e2700eeca8381fa1';
export const SESSION_NAME_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
export const DEFAULT_HOME_DIR = '/tmp/adguard-agent-home';
export const DEFAULT_CACHE_DIR = '/tmp/adguard-agent-cache';
export const DEFAULT_PROFILE_DIR = '/tmp/profile';
export const DEFAULT_WORKSPACE_DIR = '/work';
export const DEFAULT_EXTENSION_DIR = '/opt/adguard';
export const WORKER_REQUEST_TIMEOUT_MS = 300_000;
export const WORKER_ACTIVE_CALL_TIMEOUT_MS = 180_000;

export interface ServeConfig {
  sessionName: string;
  workspace: string;
  imageRef: string;
  addHosts: string[];
  persistent: boolean;
  uid: number;
  gid: number;
}

export interface ContainerInfo {
  id: string;
  name: string;
  imageId: string;
  running: boolean;
  labels: Record<string, string>;
  hostPort?: number;
  token?: string;
}

export type WorkerState = 'running' | 'closing';

export interface HealthResponse {
  ok: boolean;
  state: WorkerState;
  protocol: number;
  workerVersion: string;
}

export type ToolResult = CallToolResult;

export function sessionClosingToolResult(
  message = 'Session is closing; the call was not started.',
): ToolResult {
  const text = message.startsWith('[session_closing]') ? message : '[session_closing] ' + message;
  return {
    isError: true,
    content: [{ type: 'text', text }],
  };
}
export type ToolDefinition = Tool;

export interface ToolCallOptions {
  signal?: AbortSignal;
}

export interface WorkerToolCore {
  listTools(): Promise<ToolDefinition[]>;
  callTool(
    name: string,
    args: Record<string, unknown> | undefined,
    options?: ToolCallOptions,
  ): Promise<ToolResult>;
  getState?(): WorkerState;
  shutdown?(options?: { graceMs?: number }): Promise<void>;
}

export interface AdguardStatusResult {
  ready: true;
  version: string;
  protectionEnabled: boolean;
  enabledFilters: number;
  customFilters: number;
  userRulesCount: number;
  allowlistCount: number;
  rulesCount: number;
}

export type ToolErrorPrefix =
  | '[invalid_input]'
  | '[not_found]'
  | '[conflict]'
  | '[extension_rejected]'
  | '[extension_timeout]'
  | '[outcome_unknown]'
  | '[cancelled]'
  | '[session_closing]'
  | '[profile_incompatible]'
  | '[docker_unavailable]'
  | '[worker_unhealthy]'
  | '[session_config_mismatch]';

export class ToolFailureError extends Error {
  readonly prefix: ToolErrorPrefix;

  constructor(prefix: ToolErrorPrefix, message: string) {
    super(message);
    this.name = 'ToolFailureError';
    this.prefix = prefix;
  }
}

export class CancelledBeforeDispatchError extends ToolFailureError {
  constructor(message: string) {
    super('[cancelled]', message);
    this.name = 'CancelledBeforeDispatchError';
  }
}
