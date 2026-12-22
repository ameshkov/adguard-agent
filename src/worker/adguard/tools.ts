import { z } from 'zod';
import {
  ToolFailureError,
  reconciliationToolForTool,
  type AdguardStatusResult,
  type ToolDefinition,
  type ToolResult,
} from '../../shared/types.js';
import {
  ExtensionAbortedError,
  ExtensionBridgeError,
  ExtensionPageLoadError,
  ExtensionReadinessTimeoutError,
  ExtensionRejectedError,
  ExtensionTimeoutError,
  ExtensionTransportError,
  ExtensionUnavailableError,
  type ExtensionBridge,
  type ExtensionOperationPage,
} from './bridge.js';
import {
  ADGUARD_STORAGE_KEY,
  BLOCK_LIST_DOMAINS_KEY,
  ALLOWLIST_DOMAINS_KEY,
  DurabilityTimeoutError,
  parseCustomFilters,
  parseDomainList,
  parseFilterStates,
  parseGroupStates,
  readAdguardSettings,
  verifyResetDurability,
  waitForDurableState,
} from './durability.js';
import {
  EXTENSION_MESSAGE_TYPES,
  type ExtensionAllowlistResponse,
  type ExtensionCustomFilterMetadata,
  type ExtensionOptionsData,
  type ExtensionUserRulesResponse,
  type SettingValue,
} from './messages.js';
import {
  SETTING_DEFAULTS,
  SETTING_KEYS,
  describeWhitelistedSettingRules,
  isSettingKey,
  validateSetting,
} from './settings.js';
import {
  MAX_ALLOWLIST_CONTENT_LENGTH,
  MAX_ALLOWLIST_DOMAIN_LENGTH,
  MAX_ALLOWLIST_DOMAINS,
  MAX_FILTER_NAME_LENGTH,
  MAX_FILTER_URL_LENGTH,
  MAX_RULE_ENTRIES,
  MAX_RULE_LINE_LENGTH,
  appendUserRulesText,
  formatAllowlistValue,
  isValidFilterUrl,
  isValidRuleLine,
  normalizeUserRulesText,
  parseAllowlistContent,
  removeUserRulesText,
  splitNonEmptyLines,
  userRulesTextLimitIssues,
} from './transforms.js';

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const ADGUARD_STATUS_TOOL_NAME = 'adguard_status';
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const ADGUARD_STATUS_INPUT_SCHEMA = z.object({}).strict();

const ADGUARD_GET_SETTINGS_INPUT_SCHEMA = z
  .object({
    keys: z
      .array(
        z.string().refine((key) => isSettingKey(key), {
          message: 'must be a whitelisted setting key',
        }),
      )
      .optional(),
  })
  .strict();

const SETTING_VALUE_SCHEMA = z.union([z.boolean(), z.number(), z.string()]);

const ADGUARD_SET_SETTING_INPUT_SCHEMA = z
  .object({
    key: z.string(),
    value: SETTING_VALUE_SCHEMA,
  })
  .strict()
  .superRefine((value, ctx) => {
    const result = validateSetting(value.key, value.value);
    if (!result.ok) {
      ctx.addIssue({
        code: 'custom',
        message: result.message,
        path: isSettingKey(value.key) ? ['value'] : ['key'],
      });
    }
  });

const ADGUARD_SET_PROTECTION_INPUT_SCHEMA = z
  .object({
    enabled: z.boolean(),
  })
  .strict();

const ADGUARD_RESET_EXTENSION_INPUT_SCHEMA = z.object({}).strict();

const ADGUARD_GET_FILTERS_INPUT_SCHEMA = z
  .object({
    includeDisabled: z.boolean().default(true),
  })
  .strict();

const FILTER_ID_SCHEMA = z.number().int().positive();

const ADGUARD_SET_FILTER_ENABLED_INPUT_SCHEMA = z
  .object({
    filterId: FILTER_ID_SCHEMA,
    enabled: z.boolean(),
  })
  .strict();

const ADGUARD_ADD_CUSTOM_FILTER_INPUT_SCHEMA = z
  .object({
    url: z
      .string()
      .max(MAX_FILTER_URL_LENGTH, 'must be at most ' + MAX_FILTER_URL_LENGTH + ' characters')
      .refine(isValidFilterUrl, { message: 'must be a valid http or https URL' }),
    name: z
      .string()
      .max(MAX_FILTER_NAME_LENGTH, 'must be at most ' + MAX_FILTER_NAME_LENGTH + ' characters')
      .default(''),
    trusted: z.boolean().default(false),
  })
  .strict();

const ADGUARD_REMOVE_CUSTOM_FILTER_INPUT_SCHEMA = z
  .object({
    filterId: z
      .number()
      .int()
      .min(1000, 'only custom filters can be removed; filterId must be at least 1000'),
  })
  .strict();

const ADGUARD_GET_USER_RULES_INPUT_SCHEMA = z.object({}).strict();

const RULE_LINE_SCHEMA = z.string().superRefine((line, ctx) => {
  if (!isValidRuleLine(line)) {
    ctx.addIssue({
      code: 'custom',
      message:
        'must be a non-empty single line without CR or LF and at most ' +
        MAX_RULE_LINE_LENGTH +
        ' characters',
    });
  }
});

const RULE_ARRAY_SCHEMA = z
  .array(RULE_LINE_SCHEMA)
  .max(MAX_RULE_ENTRIES, 'must contain at most ' + MAX_RULE_ENTRIES + ' entries');

const ADGUARD_ADD_USER_RULES_INPUT_SCHEMA = z
  .object({
    rules: RULE_ARRAY_SCHEMA,
  })
  .strict();

const ADGUARD_REMOVE_USER_RULES_INPUT_SCHEMA = z
  .object({
    rules: RULE_ARRAY_SCHEMA,
  })
  .strict();

const ADGUARD_SET_USER_RULES_INPUT_SCHEMA = z
  .object({
    rules: z.string(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const normalized = normalizeUserRulesText(value.rules);
    for (const message of userRulesTextLimitIssues(normalized.rules)) {
      ctx.addIssue({
        code: 'custom',
        message,
        path: ['rules'],
      });
    }
  });

const ADGUARD_GET_ALLOWLIST_INPUT_SCHEMA = z.object({}).strict();

const ADGUARD_SET_ALLOWLIST_INPUT_SCHEMA = z
  .object({
    domains: z
      .array(
        z
          .string()
          .max(
            MAX_ALLOWLIST_DOMAIN_LENGTH,
            'must be at most ' + MAX_ALLOWLIST_DOMAIN_LENGTH + ' characters',
          )
          .refine((domain) => domain.trim().length > 0, { message: 'must not be empty' })
          .refine((domain) => !domain.includes('\r') && !domain.includes('\n'), {
            message: 'must not contain CR or LF',
          }),
      )
      .max(MAX_ALLOWLIST_DOMAINS, 'must contain at most ' + MAX_ALLOWLIST_DOMAINS + ' domains'),
  })
  .strict()
  .superRefine((value, ctx) => {
    const normalizedContent = formatAllowlistValue(value.domains);
    if (splitNonEmptyLines(normalizedContent).length > MAX_ALLOWLIST_DOMAINS) {
      ctx.addIssue({
        code: 'custom',
        message: 'normalized allowlist must contain at most ' + MAX_ALLOWLIST_DOMAINS + ' domains',
        path: ['domains'],
      });
    }
    if (normalizedContent.length > MAX_ALLOWLIST_CONTENT_LENGTH) {
      ctx.addIssue({
        code: 'custom',
        message:
          'normalized allowlist content must be at most ' +
          MAX_ALLOWLIST_CONTENT_LENGTH +
          ' characters',
        path: ['domains'],
      });
    }
  });

export const ADGUARD_TOOL_NAMES = [
  'adguard_status',
  'adguard_get_settings',
  'adguard_set_setting',
  'adguard_set_protection',
  'adguard_reset_extension',
  'adguard_get_filters',
  'adguard_set_filter_enabled',
  'adguard_add_custom_filter',
  'adguard_remove_custom_filter',
  'adguard_get_user_rules',
  'adguard_add_user_rules',
  'adguard_remove_user_rules',
  'adguard_set_user_rules',
  'adguard_get_allowlist',
  'adguard_set_allowlist',
] as const;

type AdguardToolName = (typeof ADGUARD_TOOL_NAMES)[number];

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const ADGUARD_INPUT_SCHEMAS: Record<string, z.ZodType> = {
  adguard_status: ADGUARD_STATUS_INPUT_SCHEMA,
  adguard_get_settings: ADGUARD_GET_SETTINGS_INPUT_SCHEMA,
  adguard_set_setting: ADGUARD_SET_SETTING_INPUT_SCHEMA,
  adguard_set_protection: ADGUARD_SET_PROTECTION_INPUT_SCHEMA,
  adguard_reset_extension: ADGUARD_RESET_EXTENSION_INPUT_SCHEMA,
  adguard_get_filters: ADGUARD_GET_FILTERS_INPUT_SCHEMA,
  adguard_set_filter_enabled: ADGUARD_SET_FILTER_ENABLED_INPUT_SCHEMA,
  adguard_add_custom_filter: ADGUARD_ADD_CUSTOM_FILTER_INPUT_SCHEMA,
  adguard_remove_custom_filter: ADGUARD_REMOVE_CUSTOM_FILTER_INPUT_SCHEMA,
  adguard_get_user_rules: ADGUARD_GET_USER_RULES_INPUT_SCHEMA,
  adguard_add_user_rules: ADGUARD_ADD_USER_RULES_INPUT_SCHEMA,
  adguard_remove_user_rules: ADGUARD_REMOVE_USER_RULES_INPUT_SCHEMA,
  adguard_set_user_rules: ADGUARD_SET_USER_RULES_INPUT_SCHEMA,
  adguard_get_allowlist: ADGUARD_GET_ALLOWLIST_INPUT_SCHEMA,
  adguard_set_allowlist: ADGUARD_SET_ALLOWLIST_INPUT_SCHEMA,
};

function schemaToToolInput(schema: z.ZodType): ToolDefinition['inputSchema'] {
  const json = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  delete json.$schema;
  return json as ToolDefinition['inputSchema'];
}

function defineTool(name: AdguardToolName, description: string, schema: z.ZodType): ToolDefinition {
  return {
    name,
    description,
    inputSchema: schemaToToolInput(schema),
  };
}

const USER_RULES_SYNTAX_URL =
  'https://raw.githubusercontent.com/AdguardTeam/KnowledgeBase/refs/heads/master/docs/general/ad-filtering/create-own-filters.md';
const SCRIPTLETS_REFERENCE_URL =
  'https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-scriptlets.md';
const TRUSTED_SCRIPTLETS_REFERENCE_URL =
  'https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-trusted-scriptlets.md';
const SCRIPTLETS_COMPATIBILITY_URL =
  'https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/compatibility-table.md';
const USER_RULES_REFERENCE_TEXT =
  ' Filter rule syntax: ' +
  USER_RULES_SYNTAX_URL +
  '. Scriptlets reference: ' +
  SCRIPTLETS_REFERENCE_URL +
  '. Trusted scriptlets: ' +
  TRUSTED_SCRIPTLETS_REFERENCE_URL +
  '. Scriptlets compatibility table: ' +
  SCRIPTLETS_COMPATIBILITY_URL +
  '.';
const WHITELISTED_SETTINGS_TEXT =
  'Only the explicit allowlist of user-facing AdGuard settings ("whitelisted" keys) is accessible; internal extension storage keys and unknown keys are rejected.';
const WHITELISTED_SETTING_KEYS_TEXT = SETTING_KEYS.join(', ');
const WHITELISTED_SETTING_RULES_TEXT = describeWhitelistedSettingRules();

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const ADGUARD_STATUS_TOOL: ToolDefinition = defineTool(
  ADGUARD_STATUS_TOOL_NAME,
  'Read the AdGuard extension status, including version, protection, filter counts, user rules, allowlist, and rule count.',
  ADGUARD_STATUS_INPUT_SCHEMA,
);

export const ADGUARD_TOOLS: ToolDefinition[] = [
  ADGUARD_STATUS_TOOL,
  defineTool(
    'adguard_get_settings',
    'Read AdGuard settings. ' +
      WHITELISTED_SETTINGS_TEXT +
      ' Whitelisted keys: ' +
      WHITELISTED_SETTING_KEYS_TEXT +
      '. Omit "keys" to read all whitelisted settings.',
    ADGUARD_GET_SETTINGS_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_set_setting',
    'Change one AdGuard setting. ' +
      WHITELISTED_SETTINGS_TEXT +
      ' Whitelisted keys and allowed values: ' +
      WHITELISTED_SETTING_RULES_TEXT +
      '. Use adguard_get_settings to read current values.',
    ADGUARD_SET_SETTING_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_set_protection',
    'Enable or pause AdGuard protection.',
    ADGUARD_SET_PROTECTION_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_reset_extension',
    'Reset AdGuard extension settings, rules, filters, allowlist, and related state.',
    ADGUARD_RESET_EXTENSION_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_get_filters',
    'List AdGuard filters with their groups and enabled state.',
    ADGUARD_GET_FILTERS_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_set_filter_enabled',
    'Enable or disable a filter by filter id.',
    ADGUARD_SET_FILTER_ENABLED_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_add_custom_filter',
    'Subscribe to and enable a custom filter URL.',
    ADGUARD_ADD_CUSTOM_FILTER_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_remove_custom_filter',
    'Remove a custom filter by filter id.',
    ADGUARD_REMOVE_CUSTOM_FILTER_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_get_user_rules',
    'Read the AdGuard user rules.',
    ADGUARD_GET_USER_RULES_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_add_user_rules',
    'Append one or more user rules without duplicates.' + USER_RULES_REFERENCE_TEXT,
    ADGUARD_ADD_USER_RULES_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_remove_user_rules',
    'Remove one or more exact user rules.',
    ADGUARD_REMOVE_USER_RULES_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_set_user_rules',
    'Replace the full AdGuard user rules text.' + USER_RULES_REFERENCE_TEXT,
    ADGUARD_SET_USER_RULES_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_get_allowlist',
    'Read the active AdGuard allowlist or blocklist domains.',
    ADGUARD_GET_ALLOWLIST_INPUT_SCHEMA,
  ),
  defineTool(
    'adguard_set_allowlist',
    'Replace the active AdGuard allowlist or blocklist domains.',
    ADGUARD_SET_ALLOWLIST_INPUT_SCHEMA,
  ),
];

function countNonEmptyLines(content: unknown): number {
  if (typeof content !== 'string') {
    return 0;
  }
  return content.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function buildAdguardStatusResult(input: {
  optionsData: ExtensionOptionsData;
  userRulesResponse: ExtensionUserRulesResponse;
  allowlistResponse: ExtensionAllowlistResponse;
}): AdguardStatusResult {
  const optionsData = input.optionsData ?? {};
  const filters = optionsData.filtersMetadata?.filters;
  const filterList = Array.isArray(filters) ? filters : [];
  let enabledFilters = 0;
  let customFilters = 0;
  for (const entry of filterList) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const filterId = entry.filterId;
    if (typeof filterId !== 'number' || !Number.isFinite(filterId)) {
      continue;
    }
    if (filterId >= 1 && filterId <= 999 && entry.enabled === true) {
      enabledFilters += 1;
    }
    if (filterId >= 1000) {
      customFilters += 1;
    }
  }
  return {
    ready: true,
    version: typeof optionsData.appVersion === 'string' ? optionsData.appVersion : '',
    protectionEnabled: optionsData.settings?.values?.['adguard-disabled'] !== true,
    enabledFilters,
    customFilters,
    userRulesCount: countNonEmptyLines(input.userRulesResponse?.content),
    allowlistCount: countNonEmptyLines(input.allowlistResponse?.content),
    rulesCount:
      typeof optionsData.filtersInfo?.rulesCount === 'number'
        ? optionsData.filtersInfo.rulesCount
        : 0,
  };
}

function formatRecentLogs(getRecentLogs: () => string[]): string {
  const lines = getRecentLogs().slice(-20);
  return lines.length > 0 ? lines.join('\n') : '(no worker logs)';
}

function asSentence(text: string): string {
  return text.endsWith('.') ? text : text + '.';
}

function invalidInputToolResult(toolName: string, error: z.ZodError): ToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: '[invalid_input] ' + toolName + ' input is invalid: ' + formatZodIssues(error),
      },
    ],
  };
}

function invalidInputMessageToolResult(toolName: string, issues: string[]): ToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text:
          '[invalid_input] ' +
          toolName +
          ' input is invalid: ' +
          issues.map((issue) => 'rules: ' + issue).join('; '),
      },
    ],
  };
}

function jsonTextResult(value: unknown): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
  };
}

export function mapToolFailureToToolResult(
  error: unknown,
  getRecentLogs: () => string[],
): ToolResult {
  if (error instanceof ExtensionAbortedError) {
    throw error;
  }
  if (error instanceof ToolFailureError) {
    return {
      isError: true,
      content: [{ type: 'text', text: error.prefix + ' ' + error.message }],
    };
  }
  const logs = formatRecentLogs(getRecentLogs);
  const suffix = ' Worker logs: ' + logs + '.';
  let text: string;
  if (error instanceof ExtensionTimeoutError) {
    text = '[extension_timeout] AdGuard extension message timed out.' + suffix;
  } else if (error instanceof ExtensionReadinessTimeoutError) {
    text = '[extension_timeout] AdGuard app did not initialize within 60000 ms.' + suffix;
  } else if (error instanceof ExtensionRejectedError) {
    text = '[extension_rejected] ' + asSentence(error.message) + suffix;
  } else if (error instanceof ExtensionTransportError) {
    text =
      '[extension_rejected] ' +
      asSentence('AdGuard extension transport failed: ' + error.message) +
      suffix;
  } else if (error instanceof ExtensionUnavailableError) {
    text =
      '[extension_rejected] ' +
      asSentence('AdGuard extension is unavailable: ' + error.reason) +
      suffix;
  } else if (error instanceof ExtensionPageLoadError) {
    text =
      '[extension_rejected] ' +
      asSentence('AdGuard extension page failed to load: ' + error.message) +
      suffix;
  } else if (error instanceof ExtensionBridgeError) {
    text = '[extension_rejected] ' + asSentence('AdGuard bridge failed: ' + error.message) + suffix;
  } else {
    const message = error instanceof Error ? error.message : String(error);
    text =
      '[worker_unhealthy] ' +
      asSentence('AdGuard browser failed to start or execute: ' + message) +
      suffix;
  }
  return {
    isError: true,
    content: [{ type: 'text', text }],
  };
}

function mapMutationFailureToToolResult(
  error: unknown,
  reconciliationTool: string,
  mutationSent: boolean,
  getRecentLogs: () => string[],
): ToolResult {
  if (error instanceof ToolFailureError) {
    return {
      isError: true,
      content: [{ type: 'text', text: error.prefix + ' ' + error.message }],
    };
  }
  if (error instanceof ExtensionRejectedError && !mutationSent) {
    const logs = formatRecentLogs(getRecentLogs);
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: '[extension_rejected] ' + asSentence(error.message) + ' Worker logs: ' + logs + '.',
        },
      ],
    };
  }
  const logs = formatRecentLogs(getRecentLogs);
  const message = error instanceof Error ? error.message : String(error);
  const reason =
    error instanceof DurabilityTimeoutError ||
    error instanceof ExtensionTimeoutError ||
    error instanceof ExtensionTransportError ||
    error instanceof ExtensionAbortedError
      ? message
      : 'AdGuard mutation failed after it was sent: ' + message;
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text:
          '[outcome_unknown] AdGuard mutation outcome is unknown; check state with ' +
          reconciliationTool +
          ' before trying another mutation. ' +
          asSentence(reason) +
          ' Worker logs: ' +
          logs +
          '.',
      },
    ],
  };
}

export function cancelledToolResult(): ToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: '[cancelled] AdGuard tool call was cancelled before it started.',
      },
    ],
  };
}

export function mapActiveCallFailureToToolResult(
  toolName: string,
  getRecentLogs: () => string[],
): ToolResult {
  const logs = formatRecentLogs(getRecentLogs);
  const reconciliationTool = reconciliationToolForTool(toolName);
  if (reconciliationTool) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text:
            '[outcome_unknown] AdGuard mutation outcome is unknown because the call was aborted or timed out; check state with ' +
            reconciliationTool +
            ' before trying another mutation. Worker logs: ' +
            logs +
            '.',
        },
      ],
    };
  }
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text:
          '[cancelled] AdGuard tool call "' +
          toolName +
          '" was cancelled. Worker logs: ' +
          logs +
          '.',
      },
    ],
  };
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const issuePath = issue.path.length > 0 ? issue.path.join('.') : '(root)';
      return issuePath + ': ' + issue.message;
    })
    .join('; ');
}

interface AdguardToolHandlerOptions {
  signal?: AbortSignal;
}

export type AdguardToolHandler = (
  args: unknown,
  options?: AdguardToolHandlerOptions,
) => Promise<ToolResult>;

function parseInput<T>(
  schema: z.ZodType<T>,
  toolName: string,
  args: unknown,
): { ok: true; data: T } | { ok: false; result: ToolResult } {
  const input = args === undefined ? {} : args;
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, result: invalidInputToolResult(toolName, parsed.error) };
  }
  return { ok: true, data: parsed.data };
}

async function readOptionsData(
  page: ExtensionOperationPage,
  signal?: AbortSignal,
): Promise<ExtensionOptionsData> {
  return page.send<ExtensionOptionsData>(EXTENSION_MESSAGE_TYPES.getOptionsData, undefined, {
    signal,
  });
}

async function readUserRulesContent(
  page: ExtensionOperationPage,
  signal?: AbortSignal,
): Promise<string> {
  const response = await page.send<ExtensionUserRulesResponse>(
    EXTENSION_MESSAGE_TYPES.getUserRules,
    undefined,
    { signal },
  );
  return typeof response?.content === 'string' ? response.content : '';
}

function isAllowlistMode(optionsData: ExtensionOptionsData): boolean {
  return optionsData.settings?.values?.['default-allowlist-mode'] !== false;
}

function arraysEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function reconciliationToolForMutation(toolName: string): string {
  const tool = reconciliationToolForTool(toolName);
  if (!tool) {
    throw new Error('Missing reconciliation tool for ' + toolName);
  }
  return tool;
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function createAdguardStatusHandler(
  bridge: ExtensionBridge,
  getRecentLogs: () => string[] = () => [],
): AdguardToolHandler {
  return async (args: unknown, options?: AdguardToolHandlerOptions): Promise<ToolResult> => {
    const parsed = parseInput(ADGUARD_STATUS_INPUT_SCHEMA, ADGUARD_STATUS_TOOL_NAME, args);
    if (!parsed.ok) {
      return parsed.result;
    }
    try {
      return await bridge.runOperation(
        async (page) => {
          const optionsData = await readOptionsData(page, options?.signal);
          const userRulesResponse = await page.send<ExtensionUserRulesResponse>(
            EXTENSION_MESSAGE_TYPES.getUserRules,
            undefined,
            { signal: options?.signal },
          );
          const allowlistResponse = await page.send<ExtensionAllowlistResponse>(
            EXTENSION_MESSAGE_TYPES.getAllowlistDomains,
            undefined,
            { signal: options?.signal },
          );
          return jsonTextResult(
            buildAdguardStatusResult({
              optionsData,
              userRulesResponse,
              allowlistResponse,
            }),
          );
        },
        { signal: options?.signal },
      );
    } catch (error) {
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };
}

export function createAdguardToolHandlers(
  bridge: ExtensionBridge,
  getRecentLogs: () => string[] = () => [],
): Record<string, AdguardToolHandler> {
  const statusHandler = createAdguardStatusHandler(bridge, getRecentLogs);

  const getSettings: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(ADGUARD_GET_SETTINGS_INPUT_SCHEMA, 'adguard_get_settings', args);
    if (!parsed.ok) {
      return parsed.result;
    }
    try {
      return await bridge.runOperation(
        async (page) => {
          const optionsData = await readOptionsData(page, options?.signal);
          const values = optionsData?.settings?.values ?? {};
          const selected = parsed.data.keys ?? SETTING_KEYS;
          const settings: Record<string, SettingValue> = {};
          for (const key of selected) {
            const candidate = values[key];
            const value =
              typeof candidate === 'boolean' ||
              typeof candidate === 'number' ||
              typeof candidate === 'string'
                ? candidate
                : SETTING_DEFAULTS[key];
            settings[key] = value;
          }
          return jsonTextResult({ settings });
        },
        { signal: options?.signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const setSetting: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(ADGUARD_SET_SETTING_INPUT_SCHEMA, 'adguard_set_setting', args);
    if (!parsed.ok) {
      return parsed.result;
    }
    const { key, value } = parsed.data;
    try {
      return await bridge.runOperation(
        async (page) => {
          let mutationSent = false;
          try {
            await page.send(
              EXTENSION_MESSAGE_TYPES.changeUserSetting,
              { key, value },
              { signal: options?.signal },
            );
            mutationSent = true;
            await waitForDurableState({
              check: async () => {
                const storage = await page.readStorage([ADGUARD_STORAGE_KEY]);
                return readAdguardSettings(storage)[key] === value;
              },
              signal: options?.signal,
              failureMessage: 'Setting "' + key + '" was not persisted',
              reconciliationTool: reconciliationToolForMutation('adguard_set_setting'),
            });
            return jsonTextResult({ key, value, persisted: true, applied: 'unverified' });
          } catch (error) {
            return mapMutationFailureToToolResult(
              error,
              reconciliationToolForMutation('adguard_set_setting'),
              mutationSent,
              getRecentLogs,
            );
          }
        },
        { signal: options?.signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const setProtection: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(ADGUARD_SET_PROTECTION_INPUT_SCHEMA, 'adguard_set_protection', args);
    if (!parsed.ok) {
      return parsed.result;
    }
    const enabled = parsed.data.enabled;
    try {
      return await bridge.runOperation(
        async (page) => {
          let mutationSent = false;
          try {
            await page.send(
              EXTENSION_MESSAGE_TYPES.changeApplicationFilteringPaused,
              { state: !enabled },
              { signal: options?.signal },
            );
            mutationSent = true;
            await waitForDurableState({
              check: async () => {
                const storage = await page.readStorage([ADGUARD_STORAGE_KEY]);
                return readAdguardSettings(storage)['adguard-disabled'] === !enabled;
              },
              signal: options?.signal,
              failureMessage: 'Protection state was not persisted',
              reconciliationTool: reconciliationToolForMutation('adguard_set_protection'),
            });
            return jsonTextResult({
              protectionEnabled: enabled,
              persisted: true,
              applied: 'unverified',
              note: 'AdGuard reloads the active tab.',
            });
          } catch (error) {
            return mapMutationFailureToToolResult(
              error,
              reconciliationToolForMutation('adguard_set_protection'),
              mutationSent,
              getRecentLogs,
            );
          }
        },
        { signal: options?.signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const getUserRules: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(ADGUARD_GET_USER_RULES_INPUT_SCHEMA, 'adguard_get_user_rules', args);
    if (!parsed.ok) {
      return parsed.result;
    }
    try {
      return await bridge.runOperation(
        async (page) => {
          const rules = await readUserRulesContent(page, options?.signal);
          return jsonTextResult({ rules, lines: splitNonEmptyLines(rules) });
        },
        { signal: options?.signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const addUserRules: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(ADGUARD_ADD_USER_RULES_INPUT_SCHEMA, 'adguard_add_user_rules', args);
    if (!parsed.ok) {
      return parsed.result;
    }
    try {
      return await bridge.runOperation(
        async (page) => {
          const existing = await readUserRulesContent(page, options?.signal);
          const updated = appendUserRulesText(existing, parsed.data.rules);
          const limitIssues = userRulesTextLimitIssues(updated.rules);
          if (limitIssues.length > 0) {
            return invalidInputMessageToolResult('adguard_add_user_rules', limitIssues);
          }
          let mutationSent = false;
          try {
            await page.send(
              EXTENSION_MESSAGE_TYPES.saveUserRules,
              { value: updated.rules },
              { signal: options?.signal },
            );
            mutationSent = true;
            await waitForDurableState({
              check: async () =>
                (await readUserRulesContent(page, options?.signal)) === updated.rules,
              signal: options?.signal,
              failureMessage: 'User rules were not persisted',
              reconciliationTool: reconciliationToolForMutation('adguard_add_user_rules'),
            });
            return jsonTextResult({
              added: updated.added,
              skipped: updated.skipped,
              rules: updated.rules,
              persisted: true,
              applied: 'confirmed',
            });
          } catch (error) {
            return mapMutationFailureToToolResult(
              error,
              reconciliationToolForMutation('adguard_add_user_rules'),
              mutationSent,
              getRecentLogs,
            );
          }
        },
        { signal: options?.signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const removeUserRules: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(
      ADGUARD_REMOVE_USER_RULES_INPUT_SCHEMA,
      'adguard_remove_user_rules',
      args,
    );
    if (!parsed.ok) {
      return parsed.result;
    }
    try {
      return await bridge.runOperation(
        async (page) => {
          const existing = await readUserRulesContent(page, options?.signal);
          const updated = removeUserRulesText(existing, parsed.data.rules);
          let mutationSent = false;
          try {
            await page.send(
              EXTENSION_MESSAGE_TYPES.saveUserRules,
              { value: updated.rules },
              { signal: options?.signal },
            );
            mutationSent = true;
            await waitForDurableState({
              check: async () =>
                (await readUserRulesContent(page, options?.signal)) === updated.rules,
              signal: options?.signal,
              failureMessage: 'User rules were not persisted',
              reconciliationTool: reconciliationToolForMutation('adguard_remove_user_rules'),
            });
            return jsonTextResult({
              removed: updated.removed,
              notFound: updated.notFound,
              rules: updated.rules,
              persisted: true,
              applied: 'confirmed',
            });
          } catch (error) {
            return mapMutationFailureToToolResult(
              error,
              reconciliationToolForMutation('adguard_remove_user_rules'),
              mutationSent,
              getRecentLogs,
            );
          }
        },
        { signal: options?.signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const setUserRules: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(ADGUARD_SET_USER_RULES_INPUT_SCHEMA, 'adguard_set_user_rules', args);
    if (!parsed.ok) {
      return parsed.result;
    }
    const normalized = normalizeUserRulesText(parsed.data.rules);
    try {
      return await bridge.runOperation(
        async (page) => {
          let mutationSent = false;
          try {
            await page.send(
              EXTENSION_MESSAGE_TYPES.saveUserRules,
              { value: normalized.rules },
              { signal: options?.signal },
            );
            mutationSent = true;
            await waitForDurableState({
              check: async () =>
                (await readUserRulesContent(page, options?.signal)) === normalized.rules,
              signal: options?.signal,
              failureMessage: 'User rules were not persisted',
              reconciliationTool: reconciliationToolForMutation('adguard_set_user_rules'),
            });
            return jsonTextResult({
              rules: normalized.rules,
              count: normalized.count,
              persisted: true,
              applied: 'confirmed',
            });
          } catch (error) {
            return mapMutationFailureToToolResult(
              error,
              reconciliationToolForMutation('adguard_set_user_rules'),
              mutationSent,
              getRecentLogs,
            );
          }
        },
        { signal: options?.signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const getAllowlist: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(ADGUARD_GET_ALLOWLIST_INPUT_SCHEMA, 'adguard_get_allowlist', args);
    if (!parsed.ok) {
      return parsed.result;
    }
    try {
      return await bridge.runOperation(
        async (page) => {
          const optionsData = await readOptionsData(page, options?.signal);
          const response = await page.send<ExtensionAllowlistResponse>(
            EXTENSION_MESSAGE_TYPES.getAllowlistDomains,
            undefined,
            { signal: options?.signal },
          );
          const normalized = parseAllowlistContent(response);
          return jsonTextResult({
            mode: isAllowlistMode(optionsData) ? 'allowlist' : 'blocklist',
            domains: normalized.domains,
            content: normalized.content,
          });
        },
        { signal: options?.signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const setAllowlist: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(ADGUARD_SET_ALLOWLIST_INPUT_SCHEMA, 'adguard_set_allowlist', args);
    if (!parsed.ok) {
      return parsed.result;
    }
    const value = formatAllowlistValue(parsed.data.domains);
    try {
      return await bridge.runOperation(
        async (page) => {
          const optionsData = await readOptionsData(page, options?.signal);
          const allowlistMode = isAllowlistMode(optionsData);
          const activeKey = allowlistMode ? ALLOWLIST_DOMAINS_KEY : BLOCK_LIST_DOMAINS_KEY;
          let mutationSent = false;
          try {
            await page.send(
              EXTENSION_MESSAGE_TYPES.saveAllowlistDomains,
              { value },
              { signal: options?.signal },
            );
            mutationSent = true;
            const response = await page.send<ExtensionAllowlistResponse>(
              EXTENSION_MESSAGE_TYPES.getAllowlistDomains,
              undefined,
              { signal: options?.signal },
            );
            const normalized = parseAllowlistContent(response);
            await waitForDurableState({
              check: async () => {
                const storage = await page.readStorage([ADGUARD_STORAGE_KEY]);
                return arraysEqual(parseDomainList(storage, activeKey), normalized.domains);
              },
              signal: options?.signal,
              failureMessage: 'Allowlist was not persisted',
              reconciliationTool: reconciliationToolForMutation('adguard_set_allowlist'),
            });
            return jsonTextResult({
              mode: allowlistMode ? 'allowlist' : 'blocklist',
              domains: normalized.domains,
              content: normalized.content,
              persisted: true,
              applied: 'confirmed',
            });
          } catch (error) {
            return mapMutationFailureToToolResult(
              error,
              reconciliationToolForMutation('adguard_set_allowlist'),
              mutationSent,
              getRecentLogs,
            );
          }
        },
        { signal: options?.signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const getFilters: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(ADGUARD_GET_FILTERS_INPUT_SCHEMA, 'adguard_get_filters', args);
    if (!parsed.ok) {
      return parsed.result;
    }
    const includeDisabled = parsed.data.includeDisabled;
    try {
      return await bridge.runOperation(
        async (page) => {
          const optionsData = await readOptionsData(page, options?.signal);
          const filters = Array.isArray(optionsData?.filtersMetadata?.filters)
            ? optionsData.filtersMetadata.filters
            : [];
          const categories = Array.isArray(optionsData?.filtersMetadata?.categories)
            ? optionsData.filtersMetadata.categories
            : [];
          const result = [];
          for (const entry of filters) {
            const enabled = entry.enabled === true;
            if (!includeDisabled && !enabled) {
              continue;
            }
            const category = categories.find((group) => group.groupId === entry.groupId);
            const group = category
              ? {
                  id: category.groupId,
                  name: typeof category.groupName === 'string' ? category.groupName : '',
                  enabled: category.enabled === true,
                  touched: category.touched === true,
                }
              : {
                  id: typeof entry.groupId === 'number' ? entry.groupId : 0,
                  name: '',
                  enabled: false,
                  touched: false,
                };
            const mapped: Record<string, unknown> = {
              id: entry.filterId,
              name: typeof entry.name === 'string' ? entry.name : '',
              group,
              enabled,
              installed: entry.installed === true,
              custom: entry.filterId >= 1000,
            };
            if (typeof entry.customUrl === 'string') {
              mapped.url = entry.customUrl;
            }
            if (typeof entry.trusted === 'boolean') {
              mapped.trusted = entry.trusted;
            }
            result.push(mapped);
          }
          return jsonTextResult({ filters: result });
        },
        { signal: options?.signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const setFilterEnabled: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(
      ADGUARD_SET_FILTER_ENABLED_INPUT_SCHEMA,
      'adguard_set_filter_enabled',
      args,
    );
    if (!parsed.ok) {
      return parsed.result;
    }
    const filterId = parsed.data.filterId;
    const enabled = parsed.data.enabled;
    const signal = options?.signal;
    const reconciliationTool = reconciliationToolForMutation('adguard_set_filter_enabled');
    try {
      return await bridge.runOperation(
        async (page) => {
          const optionsData = await readOptionsData(page, signal);
          const filters = Array.isArray(optionsData?.filtersMetadata?.filters)
            ? optionsData.filtersMetadata.filters
            : [];
          const categories = Array.isArray(optionsData?.filtersMetadata?.categories)
            ? optionsData.filtersMetadata.categories
            : [];
          const entry = filters.find((candidate) => candidate.filterId === filterId);
          if (!entry) {
            throw new ToolFailureError('[not_found]', 'Filter ' + filterId + ' was not found.');
          }
          const category = categories.find((group) => group.groupId === entry.groupId);
          const groupId = typeof entry.groupId === 'number' ? entry.groupId : undefined;
          const groupResult = category
            ? {
                id: category.groupId,
                name: typeof category.groupName === 'string' ? category.groupName : '',
                enabled: category.enabled === true,
                touched: category.touched === true,
              }
            : null;

          const readStates = async (): Promise<{ group: unknown; filter: unknown }> => {
            try {
              const storage = await page.readStorage([ADGUARD_STORAGE_KEY]);
              const groupStates = parseGroupStates(storage);
              const filterStates = parseFilterStates(storage);
              return {
                group: groupId === undefined ? null : (groupStates[String(groupId)] ?? null),
                filter: filterStates[String(filterId)] ?? null,
              };
            } catch {
              return { group: null, filter: null };
            }
          };

          if (!enabled) {
            const applied = category && category.enabled === true ? 'confirmed' : 'unverified';
            let mutationSent = false;
            try {
              await page.send(EXTENSION_MESSAGE_TYPES.disableFilter, { filterId }, { signal });
              mutationSent = true;
              await waitForDurableState({
                check: async () => {
                  const storage = await page.readStorage([ADGUARD_STORAGE_KEY]);
                  return parseFilterStates(storage)[String(filterId)]?.enabled === false;
                },
                signal,
                failureMessage: 'Filter ' + filterId + ' was not persisted as disabled',
                reconciliationTool,
              });
              return jsonTextResult({
                filterId,
                enabled: false,
                persisted: true,
                applied,
                group: groupResult,
              });
            } catch (error) {
              return mapMutationFailureToToolResult(
                error,
                reconciliationTool,
                mutationSent,
                getRecentLogs,
              );
            }
          }

          const originalEnabled = entry.enabled === true;
          const originallyDisabled = !originalEnabled;
          const touchedDisabled =
            category !== undefined && category.touched === true && category.enabled !== true;
          let persistedGroupState: { enabled: boolean; touched: boolean } | undefined;
          const successGroup = groupResult ? { ...groupResult, enabled: true } : null;
          const successGroupWithState = () =>
            successGroup && persistedGroupState
              ? {
                  ...successGroup,
                  enabled: persistedGroupState.enabled,
                  touched: persistedGroupState.touched,
                }
              : successGroup;

          const sendRollback = async (): Promise<unknown> => {
            let firstError: unknown;
            if (groupId !== undefined) {
              try {
                await page.send(
                  EXTENSION_MESSAGE_TYPES.disableFiltersGroup,
                  { groupId },
                  { signal },
                );
              } catch (error) {
                firstError = error;
              }
            }
            if (originallyDisabled) {
              try {
                await page.send(EXTENSION_MESSAGE_TYPES.disableFilter, { filterId }, { signal });
              } catch (error) {
                if (firstError === undefined) {
                  firstError = error;
                }
              }
            }
            return firstError;
          };

          const verifyRollback = async (): Promise<boolean> => {
            if (groupId === undefined) {
              return false;
            }
            try {
              await waitForDurableState({
                check: async () => {
                  const storage = await page.readStorage([ADGUARD_STORAGE_KEY]);
                  const groupState = parseGroupStates(storage)[String(groupId)];
                  if (!groupState || groupState.enabled !== false || groupState.touched !== true) {
                    return false;
                  }
                  const filterState = parseFilterStates(storage)[String(filterId)];
                  if (originallyDisabled) {
                    if (!filterState || filterState.enabled !== false) {
                      return false;
                    }
                  } else if (!filterState || filterState.enabled !== originalEnabled) {
                    return false;
                  }
                  return true;
                },
                signal,
                failureMessage: 'Filter rollback state was not persisted',
                reconciliationTool,
              });
              return true;
            } catch {
              return false;
            }
          };

          const outcomeUnknownWithStates = (
            error: unknown,
            states: { group: unknown; filter: unknown },
          ) => {
            const logs = formatRecentLogs(getRecentLogs);
            const message = error instanceof Error ? error.message : String(error);
            return {
              isError: true,
              content: [
                {
                  type: 'text' as const,
                  text:
                    '[outcome_unknown] AdGuard filter enable outcome is unknown; check state with ' +
                    reconciliationTool +
                    ' before trying another mutation. Group state: ' +
                    JSON.stringify(states.group) +
                    '. Filter state: ' +
                    JSON.stringify(states.filter) +
                    '. (' +
                    message +
                    ') Worker logs: ' +
                    logs +
                    '.',
                },
              ],
            };
          };

          const extensionRejectedWithRollback = (error: ExtensionRejectedError) => {
            const logs = formatRecentLogs(getRecentLogs);
            return {
              isError: true,
              content: [
                {
                  type: 'text' as const,
                  text:
                    '[extension_rejected] ' +
                    asSentence(error.message) +
                    ' Rollback completed: group ' +
                    String(groupId) +
                    ' was disabled and filter ' +
                    String(filterId) +
                    ' was restored. Worker logs: ' +
                    logs +
                    '.',
                },
              ],
            };
          };

          if (!touchedDisabled) {
            let mutationSent = false;
            try {
              await page.send(EXTENSION_MESSAGE_TYPES.addAndEnableFilter, { filterId }, { signal });
              mutationSent = true;
              await waitForDurableState({
                check: async () => {
                  const storage = await page.readStorage([ADGUARD_STORAGE_KEY]);
                  const filterState = parseFilterStates(storage)[String(filterId)];
                  if (filterState?.enabled !== true) {
                    return false;
                  }
                  if (groupId !== undefined) {
                    const groupState = parseGroupStates(storage)[String(groupId)];
                    if (!groupState || groupState.enabled !== true || groupState.touched !== true) {
                      return false;
                    }
                    persistedGroupState = groupState;
                  }
                  return true;
                },
                signal,
                failureMessage: 'Filter ' + filterId + ' was not persisted as enabled',
                reconciliationTool,
              });
              return jsonTextResult({
                filterId,
                enabled: true,
                persisted: true,
                applied: 'confirmed',
                group: successGroupWithState(),
              });
            } catch (error) {
              return mapMutationFailureToToolResult(
                error,
                reconciliationTool,
                mutationSent,
                getRecentLogs,
              );
            }
          }

          if (groupId === undefined) {
            throw new ToolFailureError('[not_found]', 'Filter ' + filterId + ' has no group.');
          }
          let mutationSent = false;
          try {
            await page.send(EXTENSION_MESSAGE_TYPES.enableFiltersGroup, { groupId }, { signal });
            mutationSent = true;
          } catch (error) {
            return mapMutationFailureToToolResult(
              error,
              reconciliationTool,
              mutationSent,
              getRecentLogs,
            );
          }

          mutationSent = false;
          try {
            await page.send(EXTENSION_MESSAGE_TYPES.addAndEnableFilter, { filterId }, { signal });
            mutationSent = true;
          } catch (error) {
            if (error instanceof ExtensionRejectedError) {
              const rollbackError = await sendRollback();
              if (rollbackError === undefined && (await verifyRollback())) {
                return extensionRejectedWithRollback(error);
              }
              const states = await readStates();
              return outcomeUnknownWithStates(error, states);
            }
            await sendRollback();
            const states = await readStates();
            return outcomeUnknownWithStates(error, states);
          }

          try {
            await waitForDurableState({
              check: async () => {
                const storage = await page.readStorage([ADGUARD_STORAGE_KEY]);
                const filterState = parseFilterStates(storage)[String(filterId)];
                const groupState = parseGroupStates(storage)[String(groupId)];
                if (
                  filterState?.enabled !== true ||
                  groupState?.enabled !== true ||
                  groupState.touched !== true
                ) {
                  return false;
                }
                persistedGroupState = groupState;
                return true;
              },
              signal,
              failureMessage:
                'Filter ' + filterId + ' and group ' + groupId + ' were not persisted as enabled',
              reconciliationTool,
            });
            return jsonTextResult({
              filterId,
              enabled: true,
              persisted: true,
              applied: 'confirmed',
              group: successGroupWithState(),
            });
          } catch (error) {
            const states = await readStates();
            return outcomeUnknownWithStates(error, states);
          }
        },
        { signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const addCustomFilter: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(
      ADGUARD_ADD_CUSTOM_FILTER_INPUT_SCHEMA,
      'adguard_add_custom_filter',
      args,
    );
    if (!parsed.ok) {
      return parsed.result;
    }
    const { url, name, trusted } = parsed.data;
    const signal = options?.signal;
    const reconciliationTool = reconciliationToolForMutation('adguard_add_custom_filter');
    try {
      return await bridge.runOperation(
        async (page) => {
          const initialStorage = await page.readStorage([ADGUARD_STORAGE_KEY]);
          const existing = parseCustomFilters(initialStorage).find(
            (entry) => entry.customUrl === url,
          );
          if (existing) {
            throw new ToolFailureError(
              '[conflict]',
              'Custom filter URL ' +
                url +
                ' already exists as filter id ' +
                existing.filterId +
                '.',
            );
          }
          let mutationSent = false;
          try {
            const response = await page.send<ExtensionCustomFilterMetadata>(
              EXTENSION_MESSAGE_TYPES.subscribeToCustomFilter,
              { filter: { customUrl: url, name, trusted } },
              { timeoutMs: 60_000, signal },
            );
            mutationSent = true;
            const filterId = response?.filterId;
            if (typeof filterId !== 'number') {
              throw new Error('AdGuard extension did not return a custom filter id.');
            }
            const resultName =
              typeof response.name === 'string' && response.name.length > 0 ? response.name : name;
            const resultTrusted =
              typeof response.trusted === 'boolean' ? response.trusted : trusted;
            await waitForDurableState({
              check: async () => {
                const storage = await page.readStorage([ADGUARD_STORAGE_KEY]);
                const present = parseCustomFilters(storage).some(
                  (entry) =>
                    entry.filterId === filterId &&
                    entry.customUrl === url &&
                    entry.trusted === resultTrusted &&
                    (name.length === 0 || entry.name === name || entry.name === resultName),
                );
                return present && parseFilterStates(storage)[String(filterId)]?.enabled === true;
              },
              signal,
              failureMessage: 'Custom filter ' + filterId + ' was not persisted',
              reconciliationTool,
            });
            return jsonTextResult({
              filterId,
              name: resultName,
              url,
              trusted: resultTrusted,
              enabled: true,
              persisted: true,
              applied: 'confirmed',
            });
          } catch (error) {
            return mapMutationFailureToToolResult(
              error,
              reconciliationTool,
              mutationSent,
              getRecentLogs,
            );
          }
        },
        { signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const removeCustomFilter: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(
      ADGUARD_REMOVE_CUSTOM_FILTER_INPUT_SCHEMA,
      'adguard_remove_custom_filter',
      args,
    );
    if (!parsed.ok) {
      return parsed.result;
    }
    const filterId = parsed.data.filterId;
    const signal = options?.signal;
    const reconciliationTool = reconciliationToolForMutation('adguard_remove_custom_filter');
    try {
      return await bridge.runOperation(
        async (page) => {
          const initialStorage = await page.readStorage([ADGUARD_STORAGE_KEY]);
          const existing = parseCustomFilters(initialStorage).find(
            (entry) => entry.filterId === filterId,
          );
          if (!existing) {
            throw new ToolFailureError(
              '[not_found]',
              'Custom filter ' + filterId + ' was not found.',
            );
          }
          let mutationSent = false;
          try {
            await page.send(
              EXTENSION_MESSAGE_TYPES.removeAntiBannerFilter,
              { filterId },
              { signal },
            );
            mutationSent = true;
            await waitForDurableState({
              check: async () => {
                const storage = await page.readStorage([ADGUARD_STORAGE_KEY]);
                const customAbsent = !parseCustomFilters(storage).some(
                  (entry) => entry.filterId === filterId,
                );
                const filterStates = parseFilterStates(storage);
                const filterAbsent = !Object.prototype.hasOwnProperty.call(
                  filterStates,
                  String(filterId),
                );
                return customAbsent && filterAbsent;
              },
              signal,
              failureMessage: 'Custom filter ' + filterId + ' was not removed',
              reconciliationTool,
            });
            return jsonTextResult({
              filterId,
              removed: true,
              persisted: true,
              applied: 'confirmed',
            });
          } catch (error) {
            return mapMutationFailureToToolResult(
              error,
              reconciliationTool,
              mutationSent,
              getRecentLogs,
            );
          }
        },
        { signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  const resetExtension: AdguardToolHandler = async (args, options) => {
    const parsed = parseInput(
      ADGUARD_RESET_EXTENSION_INPUT_SCHEMA,
      'adguard_reset_extension',
      args,
    );
    if (!parsed.ok) {
      return parsed.result;
    }
    const signal = options?.signal;
    const reconciliationTool = reconciliationToolForMutation('adguard_reset_extension');
    try {
      return await bridge.runOperation(
        async (page) => {
          let mutationSent = false;
          try {
            const response = await page.send<unknown>(
              EXTENSION_MESSAGE_TYPES.resetSettings,
              undefined,
              { signal },
            );
            mutationSent = true;
            if (response !== true) {
              const logs = formatRecentLogs(getRecentLogs);
              return {
                isError: true,
                content: [
                  {
                    type: 'text' as const,
                    text:
                      '[extension_rejected] AdGuard resetSettings returned ' +
                      String(response) +
                      '. Worker logs: ' +
                      logs +
                      '.',
                  },
                ],
              };
            }
            await verifyResetDurability(page, { signal });
            return jsonTextResult({ reset: true, persisted: true, applied: 'confirmed' });
          } catch (error) {
            return mapMutationFailureToToolResult(
              error,
              reconciliationTool,
              mutationSent,
              getRecentLogs,
            );
          }
        },
        { signal },
      );
    } catch (error) {
      if (error instanceof ExtensionAbortedError) {
        throw error;
      }
      return mapToolFailureToToolResult(error, getRecentLogs);
    }
  };

  return {
    adguard_status: statusHandler,
    adguard_get_settings: getSettings,
    adguard_set_setting: setSetting,
    adguard_set_protection: setProtection,
    adguard_get_user_rules: getUserRules,
    adguard_add_user_rules: addUserRules,
    adguard_remove_user_rules: removeUserRules,
    adguard_set_user_rules: setUserRules,
    adguard_get_allowlist: getAllowlist,
    adguard_set_allowlist: setAllowlist,
    adguard_get_filters: getFilters,
    adguard_set_filter_enabled: setFilterEnabled,
    adguard_add_custom_filter: addCustomFilter,
    adguard_remove_custom_filter: removeCustomFilter,
    adguard_reset_extension: resetExtension,
  };
}
