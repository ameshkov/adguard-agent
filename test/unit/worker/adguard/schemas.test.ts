import { describe, expect, it } from 'vitest';
import {
  ADGUARD_INPUT_SCHEMAS,
  ADGUARD_TOOL_NAMES,
  ADGUARD_TOOLS,
} from '../../../../src/worker/adguard/tools.js';
import { SETTING_KEYS } from '../../../../src/worker/adguard/settings.js';
import {
  MAX_FILTER_NAME_LENGTH,
  MAX_FILTER_URL_LENGTH,
  MAX_RULE_ENTRIES,
  MAX_RULE_LINE_LENGTH,
  MAX_USER_RULES_LINES,
  MAX_USER_RULES_TEXT_LENGTH,
} from '../../../../src/worker/adguard/transforms.js';

const EXPECTED_TOOL_NAMES = [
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
];

const VALID_ARGS: Record<string, Record<string, unknown>> = {
  adguard_status: {},
  adguard_get_settings: {},
  adguard_set_setting: { key: 'hide-rate-block', value: true },
  adguard_set_protection: { enabled: true },
  adguard_reset_extension: {},
  adguard_get_filters: {},
  adguard_set_filter_enabled: { filterId: 2, enabled: true },
  adguard_add_custom_filter: { url: 'https://example.com/filter.txt' },
  adguard_remove_custom_filter: { filterId: 1000 },
  adguard_get_user_rules: {},
  adguard_add_user_rules: { rules: ['||example.com^'] },
  adguard_remove_user_rules: { rules: ['||example.com^'] },
  adguard_set_user_rules: { rules: '||example.com^' },
  adguard_get_allowlist: {},
  adguard_set_allowlist: { domains: ['example.com'] },
};

const REQUIRED_FIELDS: Record<string, string[]> = {
  adguard_status: [],
  adguard_get_settings: [],
  adguard_set_setting: ['key', 'value'],
  adguard_set_protection: ['enabled'],
  adguard_reset_extension: [],
  adguard_get_filters: [],
  adguard_set_filter_enabled: ['filterId', 'enabled'],
  adguard_add_custom_filter: ['url'],
  adguard_remove_custom_filter: ['filterId'],
  adguard_get_user_rules: [],
  adguard_add_user_rules: ['rules'],
  adguard_remove_user_rules: ['rules'],
  adguard_set_user_rules: ['rules'],
  adguard_get_allowlist: [],
  adguard_set_allowlist: ['domains'],
};

function schemaFor(name: string) {
  const schema = ADGUARD_INPUT_SCHEMAS[name];
  if (!schema) {
    throw new Error('Missing tool schema ' + name);
  }
  return schema;
}

describe('AdGuard tool schemas', () => {
  it('ADGUARD_TOOLS exposes the fifteen exact tool names with object input schemas', () => {
    expect(ADGUARD_TOOL_NAMES).toEqual(EXPECTED_TOOL_NAMES);
    expect(ADGUARD_TOOLS.map((tool) => tool.name)).toEqual(EXPECTED_TOOL_NAMES);
    for (const tool of ADGUARD_TOOLS) {
      expect(tool.inputSchema).toMatchObject({
        type: 'object',
        additionalProperties: false,
      });
      expect((tool.description ?? '').length).toBeGreaterThan(0);
    }
  });

  it('user rules mutation tool descriptions link filter rule syntax and scriptlet references', () => {
    for (const name of ['adguard_add_user_rules', 'adguard_set_user_rules']) {
      const description = ADGUARD_TOOLS.find((tool) => tool.name === name)?.description ?? '';
      expect(description).toContain(
        'https://raw.githubusercontent.com/AdguardTeam/KnowledgeBase/refs/heads/master/docs/general/ad-filtering/create-own-filters.md',
      );
      expect(description).toContain(
        'https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-scriptlets.md',
      );
      expect(description).toContain(
        'https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-trusted-scriptlets.md',
      );
      expect(description).toContain(
        'https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/compatibility-table.md',
      );
    }
  });

  it('settings tool descriptions explain the whitelist and list allowed keys and values', () => {
    const getDescription =
      ADGUARD_TOOLS.find((tool) => tool.name === 'adguard_get_settings')?.description ?? '';
    const setDescription =
      ADGUARD_TOOLS.find((tool) => tool.name === 'adguard_set_setting')?.description ?? '';
    for (const description of [getDescription, setDescription]) {
      expect(description).toContain('explicit allowlist of user-facing AdGuard settings');
      expect(description).toContain(
        'internal extension storage keys and unknown keys are rejected',
      );
    }
    for (const key of SETTING_KEYS) {
      expect(getDescription).toContain(key);
      expect(setDescription).toContain(key);
    }
    expect(getDescription).toContain('Omit "keys" to read all whitelisted settings');
    expect(setDescription).toContain('appearance-theme (system, light, dark)');
    expect(setDescription).toContain('stealth-block-third-party-cookies-time');
    expect(setDescription).toContain('Use adguard_get_settings to read current values');
  });

  it('all tool schemas are strict and reject unexpected properties, missing required fields, and wrong types', () => {
    for (const name of EXPECTED_TOOL_NAMES) {
      const valid = VALID_ARGS[name]!;
      expect(schemaFor(name).safeParse(valid).success).toBe(true);
      expect(schemaFor(name).safeParse({ ...valid, unexpected: true }).success).toBe(false);
      for (const field of REQUIRED_FIELDS[name]!) {
        const missing = { ...valid };
        delete missing[field];
        expect(schemaFor(name).safeParse(missing).success).toBe(false);
      }
      if (REQUIRED_FIELDS[name]!.length > 0) {
        const field = REQUIRED_FIELDS[name]![0]!;
        const wrong = { ...valid, [field]: { wrong: true } };
        expect(schemaFor(name).safeParse(wrong).success).toBe(false);
      }
    }
  });

  it('optional defaults match the contract', () => {
    expect(schemaFor('adguard_get_filters').parse({})).toEqual({ includeDisabled: true });
    expect(
      schemaFor('adguard_add_custom_filter').parse({ url: 'https://example.com/filter.txt' }),
    ).toEqual({
      url: 'https://example.com/filter.txt',
      name: '',
      trusted: false,
    });
    expect(
      ADGUARD_TOOLS.find((tool) => tool.name === 'adguard_get_filters')?.inputSchema,
    ).toMatchObject({
      properties: { includeDisabled: { type: 'boolean', default: true } },
    });
    expect(
      ADGUARD_TOOLS.find((tool) => tool.name === 'adguard_add_custom_filter')?.inputSchema,
    ).toMatchObject({
      properties: {
        name: { type: 'string', default: '' },
        trusted: { type: 'boolean', default: false },
      },
    });
  });

  it('schema limits reject empty entries, newline rule entries, invalid URLs, and every size limit with indexed zod issues', () => {
    const issuePaths = (name: string, value: unknown): Array<PropertyKey[]> => {
      const result = schemaFor(name).safeParse(value);
      expect(result.success).toBe(false);
      return result.success ? [] : result.error.issues.map((issue) => issue.path);
    };

    expect(issuePaths('adguard_add_user_rules', { rules: [''] })).toContainEqual(['rules', 0]);
    expect(issuePaths('adguard_add_user_rules', { rules: ['   '] })).toContainEqual(['rules', 0]);
    expect(issuePaths('adguard_add_user_rules', { rules: ['a\nb'] })).toContainEqual(['rules', 0]);
    expect(
      issuePaths('adguard_add_user_rules', { rules: ['x'.repeat(MAX_RULE_LINE_LENGTH + 1)] }),
    ).toContainEqual(['rules', 0]);
    expect(
      issuePaths('adguard_add_user_rules', {
        rules: Array.from({ length: MAX_RULE_ENTRIES + 1 }, (_, index) => 'rule-' + index),
      }),
    ).toContainEqual(['rules']);
    expect(
      schemaFor('adguard_add_user_rules').safeParse({ rules: ['x'.repeat(MAX_RULE_LINE_LENGTH)] })
        .success,
    ).toBe(true);
    expect(
      schemaFor('adguard_add_user_rules').safeParse({
        rules: Array.from({ length: MAX_RULE_ENTRIES }, (_, index) => 'rule-' + index),
      }).success,
    ).toBe(true);

    expect(issuePaths('adguard_remove_user_rules', { rules: ['a\rb'] })).toContainEqual([
      'rules',
      0,
    ]);
    expect(
      issuePaths('adguard_set_user_rules', { rules: 'x'.repeat(MAX_USER_RULES_TEXT_LENGTH + 1) }),
    ).toContainEqual(['rules']);
    expect(
      issuePaths('adguard_set_user_rules', {
        rules: Array.from({ length: MAX_USER_RULES_LINES + 1 }, () => 'x').join('\n'),
      }),
    ).toContainEqual(['rules']);
    expect(
      schemaFor('adguard_set_user_rules').safeParse({
        rules: Array.from({ length: MAX_USER_RULES_LINES }, () => 'x').join('\n'),
      }).success,
    ).toBe(true);

    expect(
      issuePaths('adguard_add_custom_filter', { url: 'ftp://example.com/filter.txt' }),
    ).toContainEqual(['url']);
    expect(issuePaths('adguard_add_custom_filter', { url: '' })).toContainEqual(['url']);
    expect(
      issuePaths('adguard_add_custom_filter', {
        url: 'https://example.com/' + 'a'.repeat(MAX_FILTER_URL_LENGTH),
      }),
    ).toContainEqual(['url']);
    expect(
      issuePaths('adguard_add_custom_filter', {
        url: 'https://example.com/filter.txt',
        name: 'x'.repeat(MAX_FILTER_NAME_LENGTH + 1),
      }),
    ).toContainEqual(['name']);

    expect(issuePaths('adguard_set_allowlist', { domains: [''] })).toContainEqual(['domains', 0]);
    expect(issuePaths('adguard_set_allowlist', { domains: ['   '] })).toContainEqual([
      'domains',
      0,
    ]);
    expect(issuePaths('adguard_set_allowlist', { domains: ['x'.repeat(254)] })).toContainEqual([
      'domains',
      0,
    ]);
    for (const malformed of [
      'example.com\nads.example',
      'example.com\rads.example',
      'example.com\r\n',
    ]) {
      expect(issuePaths('adguard_set_allowlist', { domains: [malformed] })).toContainEqual([
        'domains',
        0,
      ]);
    }
    expect(
      issuePaths('adguard_set_allowlist', {
        domains: Array.from({ length: 5001 }, (_, index) => 'd' + index + '.example'),
      }),
    ).toContainEqual(['domains']);
    const longDomain = 'a'.repeat(250) + '.example';
    expect(longDomain.length).toBe(258);
    expect(issuePaths('adguard_set_allowlist', { domains: [longDomain] })).toContainEqual([
      'domains',
      0,
    ]);
    const denseDomain = 'a'.repeat(245) + '.example';
    expect(denseDomain.length).toBe(253);
    const manyLongDomains = Array.from({ length: 4000 }, () => denseDomain);
    expect(
      issuePaths('adguard_set_allowlist', { domains: manyLongDomains }).length,
    ).toBeGreaterThan(0);
    expect(
      schemaFor('adguard_set_allowlist').safeParse({
        domains: Array.from({ length: 5000 }, (_, index) => 'd' + index + '.example'),
      }).success,
    ).toBe(true);
    expect(
      schemaFor('adguard_set_allowlist').safeParse({
        domains: Array.from({ length: 5000 }, (_, index) => ' d' + index + '.example '),
      }).success,
    ).toBe(true);
    expect(
      issuePaths('adguard_set_allowlist', {
        domains: Array.from({ length: 5001 }, (_, index) => ' d' + index + '.example '),
      }),
    ).toContainEqual(['domains']);
  });

  it('settings schemas reject unknown keys, refused keys, and mismatched value types', () => {
    expect(schemaFor('adguard_get_settings').safeParse({ keys: ['hide-rate-block'] }).success).toBe(
      true,
    );
    expect(schemaFor('adguard_get_settings').safeParse({ keys: ['unknown-key'] }).success).toBe(
      false,
    );
    expect(schemaFor('adguard_get_settings').safeParse({ keys: ['filters-state'] }).success).toBe(
      false,
    );
    expect(
      schemaFor('adguard_get_settings').safeParse({ keys: ['adguard-disabled'] }).success,
    ).toBe(false);
    expect(schemaFor('adguard_get_settings').safeParse({ keys: [1] }).success).toBe(false);
    expect(schemaFor('adguard_get_settings').safeParse({ extra: true }).success).toBe(false);

    expect(
      schemaFor('adguard_set_setting').safeParse({ key: 'hide-rate-block', value: true }).success,
    ).toBe(true);
    for (const candidate of [
      { key: 'unknown-key', value: true },
      { key: 'filters-state', value: true },
      { key: 'allowlist-domains', value: 'x' },
      { key: 'preserve-log-enabled', value: true },
      { key: 'hide-rate-block', value: 'true' },
      { key: 'appearance-theme', value: 'blue' },
      { key: 'stealth-block-webrtc', value: 1 },
      { key: 'stealth-block-webrtc-time', value: 1 },
      { key: 'stealth-block-third-party-cookies-time', value: -1 },
      { key: 'filters-update-period', value: 5 },
      { key: 'hide-rate-block', value: true, extra: 1 },
    ]) {
      expect(schemaFor('adguard_set_setting').safeParse(candidate).success).toBe(false);
    }
  });
});
