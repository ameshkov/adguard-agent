import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  ADGUARD_RECONCILIATION_TOOLS,
  API_PROTOCOL,
  DEFAULT_IMAGE,
  DEFAULT_SESSION_NAME,
  PACKAGE_VERSION,
  SESSION_NAME_PATTERN,
  WORKER_ACTIVE_CALL_TIMEOUT_MS,
  WORKER_PORT,
  WORKER_REQUEST_TIMEOUT_MS,
  loadPackageVersion,
  reconciliationToolForTool,
} from '../../src/shared/types.js';

describe('shared types', () => {
  it('shared constants match pinned values', () => {
    expect(API_PROTOCOL).toBe(1);
    expect(WORKER_PORT).toBe(8765);
    expect(DEFAULT_SESSION_NAME).toBe('default');
    expect(DEFAULT_IMAGE).toBe('adguard-agent-browser:latest');
    expect(SESSION_NAME_PATTERN.test('default')).toBe(true);
    expect(SESSION_NAME_PATTERN.test('A.b_c-1')).toBe(true);
    expect(SESSION_NAME_PATTERN.test('has space')).toBe(false);
    expect(SESSION_NAME_PATTERN.test('a'.repeat(65))).toBe(false);
    const manifest = JSON.parse(
      readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(PACKAGE_VERSION).toBe(manifest.version);
    expect(loadPackageVersion()).toBe(manifest.version);
  });

  it('ADGUARD_RECONCILIATION_TOOLS and reconciliationToolForTool match design values', () => {
    expect(ADGUARD_RECONCILIATION_TOOLS).toEqual({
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
    });
    expect(reconciliationToolForTool('adguard_set_setting')).toBe('adguard_get_settings');
    expect(reconciliationToolForTool('adguard_reset_extension')).toContain('adguard_status');
    expect(reconciliationToolForTool('adguard_status')).toBeUndefined();
    expect(reconciliationToolForTool('adguard_get_filters')).toBeUndefined();
    expect(reconciliationToolForTool('browser_navigate')).toBeUndefined();
  });

  it('shared timeout constants match design values', () => {
    expect(WORKER_ACTIVE_CALL_TIMEOUT_MS).toBe(180_000);
    expect(WORKER_REQUEST_TIMEOUT_MS).toBe(300_000);
  });
});
