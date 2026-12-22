import type { SettingValue } from './messages.js';

export type { SettingValue };

export const SETTING_KEYS = [
  'appearance-theme',
  'disable-show-page-statistic',
  'detect-filters-disabled',
  'safebrowsing-disabled',
  'filters-update-period',
  'use-optimized-filters',
  'hits-count-disabled',
  'allow-anonymized-usage-data',
  'context-menu-disabled',
  'show-info-about-adguard-disabled',
  'show-app-updated-disabled',
  'hide-rate-block',
  'user-rules-editor-wrap',
  'user-filter-enabled',
  'allowlist-enabled',
  'default-allowlist-mode',
  'stealth-disable-stealth-mode',
  'stealth-hide-referrer',
  'stealth-hide-search-queries',
  'stealth-send-do-not-track',
  'stealth-remove-x-client',
  'stealth-block-fingerprinting',
  'stealth-block-webrtc',
  'stealth-block-third-party-cookies',
  'stealth-block-third-party-cookies-time',
  'stealth-block-first-party-cookies',
  'stealth-block-first-party-cookies-time',
] as const;

export type SettingKey = (typeof SETTING_KEYS)[number];

export const SETTING_DEFAULTS: Record<SettingKey, SettingValue> = {
  'appearance-theme': 'system',
  'disable-show-page-statistic': false,
  'detect-filters-disabled': false,
  'safebrowsing-disabled': true,
  'filters-update-period': -1,
  'use-optimized-filters': false,
  'hits-count-disabled': true,
  'allow-anonymized-usage-data': false,
  'context-menu-disabled': false,
  'show-info-about-adguard-disabled': true,
  'show-app-updated-disabled': false,
  'hide-rate-block': false,
  'user-rules-editor-wrap': false,
  'user-filter-enabled': true,
  'allowlist-enabled': true,
  'default-allowlist-mode': true,
  'stealth-disable-stealth-mode': true,
  'stealth-hide-referrer': true,
  'stealth-hide-search-queries': true,
  'stealth-send-do-not-track': true,
  'stealth-remove-x-client': true,
  'stealth-block-fingerprinting': false,
  'stealth-block-webrtc': false,
  'stealth-block-third-party-cookies': true,
  'stealth-block-third-party-cookies-time': 2880,
  'stealth-block-first-party-cookies': false,
  'stealth-block-first-party-cookies-time': 4320,
};

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const REFUSED_SETTING_KEYS = [
  'filters-state',
  'filters-version',
  'groups-state',
  'filters-metadata',
  'filters-i18n-metadata',
  'custom-filters',
  'adguard-disabled',
  'allowlist-domains',
  'block-list-domains',
  'preserve-log-enabled',
] as const;

const settingKeySet = new Set<string>(SETTING_KEYS);
const refusedSettingKeySet = new Set<string>(REFUSED_SETTING_KEYS);

export function isSettingKey(key: string): key is SettingKey {
  return settingKeySet.has(key);
}

/**
 * @internal Exported for tests only; not part of the public module API.
 */
export function isRefusedSettingKey(key: string): boolean {
  return refusedSettingKeySet.has(key);
}

interface BooleanSettingRule {
  kind: 'boolean';
}

interface EnumSettingRule {
  kind: 'enum';
  values: readonly SettingValue[];
}

interface NonNegativeNumberSettingRule {
  kind: 'nonNegativeFiniteNumber';
}

type SettingRule = BooleanSettingRule | EnumSettingRule | NonNegativeNumberSettingRule;

const SETTING_RULES: Record<SettingKey, SettingRule> = {
  'appearance-theme': { kind: 'enum', values: ['system', 'light', 'dark'] },
  'disable-show-page-statistic': { kind: 'boolean' },
  'detect-filters-disabled': { kind: 'boolean' },
  'safebrowsing-disabled': { kind: 'boolean' },
  'filters-update-period': {
    kind: 'enum',
    values: [-1, 0, 3600000, 21600000, 43200000, 86400000, 172800000],
  },
  'use-optimized-filters': { kind: 'boolean' },
  'hits-count-disabled': { kind: 'boolean' },
  'allow-anonymized-usage-data': { kind: 'boolean' },
  'context-menu-disabled': { kind: 'boolean' },
  'show-info-about-adguard-disabled': { kind: 'boolean' },
  'show-app-updated-disabled': { kind: 'boolean' },
  'hide-rate-block': { kind: 'boolean' },
  'user-rules-editor-wrap': { kind: 'boolean' },
  'user-filter-enabled': { kind: 'boolean' },
  'allowlist-enabled': { kind: 'boolean' },
  'default-allowlist-mode': { kind: 'boolean' },
  'stealth-disable-stealth-mode': { kind: 'boolean' },
  'stealth-hide-referrer': { kind: 'boolean' },
  'stealth-hide-search-queries': { kind: 'boolean' },
  'stealth-send-do-not-track': { kind: 'boolean' },
  'stealth-remove-x-client': { kind: 'boolean' },
  'stealth-block-fingerprinting': { kind: 'boolean' },
  'stealth-block-webrtc': { kind: 'boolean' },
  'stealth-block-third-party-cookies': { kind: 'boolean' },
  'stealth-block-third-party-cookies-time': { kind: 'nonNegativeFiniteNumber' },
  'stealth-block-first-party-cookies': { kind: 'boolean' },
  'stealth-block-first-party-cookies-time': { kind: 'nonNegativeFiniteNumber' },
};

export function describeWhitelistedSettingRules(): string {
  const enumParts: string[] = [];
  const numberKeys: string[] = [];
  const booleanKeys: string[] = [];
  for (const key of SETTING_KEYS) {
    const rule = SETTING_RULES[key];
    if (rule.kind === 'boolean') {
      booleanKeys.push(key);
    } else if (rule.kind === 'nonNegativeFiniteNumber') {
      numberKeys.push(key);
    } else {
      enumParts.push(key + ' (' + rule.values.map((value) => String(value)).join(', ') + ')');
    }
  }
  return (
    'Enum: ' +
    enumParts.join('; ') +
    '. Non-negative finite numbers: ' +
    numberKeys.join(', ') +
    '. Booleans: ' +
    booleanKeys.join(', ')
  );
}

export function validateSetting(
  key: string,
  value: unknown,
): { ok: true; value: SettingValue } | { ok: false; message: string } {
  if (!isSettingKey(key)) {
    if (isRefusedSettingKey(key)) {
      return {
        ok: false,
        message:
          'Setting "' +
          key +
          '" is a refused setting key; use the dedicated tool or internal state instead.',
      };
    }
    return {
      ok: false,
      message: 'Setting "' + key + '" is not a whitelisted setting key.',
    };
  }
  const rule = SETTING_RULES[key];
  if (rule.kind === 'boolean') {
    if (typeof value !== 'boolean') {
      return {
        ok: false,
        message: 'Setting "' + key + '" must be a boolean.',
      };
    }
    return { ok: true, value };
  }
  if (rule.kind === 'enum') {
    if (!rule.values.includes(value as SettingValue)) {
      return {
        ok: false,
        message:
          'Setting "' +
          key +
          '" must be one of: ' +
          rule.values.map((entry) => String(entry)).join(', ') +
          '.',
      };
    }
    return { ok: true, value: value as SettingValue };
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return {
      ok: false,
      message:
        'Setting "' + key + '" must be a finite number greater than or equal to 0 (minutes).',
    };
  }
  return { ok: true, value };
}
