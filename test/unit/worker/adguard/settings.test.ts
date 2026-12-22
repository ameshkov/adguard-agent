import { describe, expect, it } from 'vitest';
import {
  REFUSED_SETTING_KEYS,
  SETTING_DEFAULTS,
  SETTING_KEYS,
  isRefusedSettingKey,
  isSettingKey,
  validateSetting,
} from '../../../../src/worker/adguard/settings.js';

describe('AdGuard settings whitelist', () => {
  it('SETTING_KEYS lists the twenty-seven whitelisted setting keys and defaults', () => {
    expect(SETTING_KEYS).toEqual([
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
    ]);
    expect(SETTING_KEYS).toHaveLength(27);
    expect(SETTING_KEYS.map((key) => SETTING_DEFAULTS[key])).toEqual([
      'system',
      false,
      false,
      true,
      -1,
      false,
      true,
      false,
      false,
      true,
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      false,
      false,
      true,
      2880,
      false,
      4320,
    ]);
  });

  it('REFUSED_SETTING_KEYS lists internal, dedicated-tool, and unsupported keys', () => {
    expect(REFUSED_SETTING_KEYS).toEqual([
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
    ]);
    for (const key of REFUSED_SETTING_KEYS) {
      expect(isRefusedSettingKey(key)).toBe(true);
      expect(isSettingKey(key)).toBe(false);
    }
    expect(isSettingKey('hide-rate-block')).toBe(true);
  });

  it('validateSetting accepts every whitelisted key type and constraint', () => {
    for (const key of SETTING_KEYS) {
      const value = SETTING_DEFAULTS[key];
      expect(validateSetting(key, value)).toEqual({ ok: true, value });
    }
    for (const theme of ['system', 'light', 'dark']) {
      expect(validateSetting('appearance-theme', theme).ok).toBe(true);
    }
    for (const period of [-1, 0, 3600000, 21600000, 43200000, 86400000, 172800000]) {
      expect(validateSetting('filters-update-period', period).ok).toBe(true);
    }
    expect(validateSetting('stealth-block-webrtc', false).ok).toBe(true);
    expect(validateSetting('stealth-block-third-party-cookies-time', 0).ok).toBe(true);
    expect(validateSetting('stealth-block-third-party-cookies-time', 12.5).ok).toBe(true);
  });

  it('validateSetting rejects wrong types, non-finite or negative times, and invalid enums with the key rule in the message', () => {
    const cases: Array<[string, unknown, string]> = [
      ['hide-rate-block', 'true', 'boolean'],
      ['appearance-theme', 'blue', 'system'],
      ['filters-update-period', 123, 'filters-update-period'],
      ['stealth-block-webrtc', 1, 'boolean'],
      ['stealth-block-third-party-cookies-time', Number.NaN, 'number'],
      ['stealth-block-third-party-cookies-time', Number.POSITIVE_INFINITY, 'number'],
      ['stealth-block-third-party-cookies-time', -1, '0'],
      ['stealth-block-third-party-cookies-time', '10', 'number'],
      ['stealth-block-first-party-cookies-time', -0.5, '0'],
    ];
    for (const [key, value, expected] of cases) {
      const result = validateSetting(key, value);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toContain(key);
        expect(result.message).toContain(expected);
      }
    }
  });

  it('validateSetting rejects unknown, refused, and dedicated-tool keys before extension work', () => {
    for (const key of [...REFUSED_SETTING_KEYS, 'unknown-setting', 'default-allowlist']) {
      const result = validateSetting(key, true);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.message).toContain(key);
      }
    }
  });
});
