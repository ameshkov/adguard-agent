import { describe, expect, it, vi } from 'vitest';
import { ADGUARD_TOOL_NAMES } from '../../../../src/worker/adguard/tools.js';
import { createAdguardToolHandlers } from '../../../../src/worker/adguard/tools.js';
import type { ToolResult } from '../../../../src/shared/types.js';
import { createFakeOperationBridge } from './fixtures.js';

function resultText(result: ToolResult): string {
  const first = result.content[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error('expected text result');
  }
  return first.text;
}

describe('AdGuard tool handlers', () => {
  it('createAdguardToolHandlers returns handlers for every ADGUARD_TOOL_NAMES entry', () => {
    const fake = createFakeOperationBridge();
    const handlers = createAdguardToolHandlers(fake.bridge, () => []);
    expect(Object.keys(handlers).sort()).toEqual([...ADGUARD_TOOL_NAMES].sort());
    for (const name of ADGUARD_TOOL_NAMES) {
      expect(typeof handlers[name]).toBe('function');
    }
    expect(ADGUARD_TOOL_NAMES).toHaveLength(15);
  });

  it('every AdGuard handler rejects malformed input with [invalid_input] before bridge work and without calling failure log mapping', async () => {
    for (const name of ADGUARD_TOOL_NAMES) {
      const fake = createFakeOperationBridge();
      const getRecentLogs = vi.fn(() => ['should-not-use']);
      const handlers = createAdguardToolHandlers(fake.bridge, getRecentLogs);
      const handler = handlers[name];
      expect(handler).toBeDefined();
      const result = await handler!({ unexpected: true });
      expect(result.isError).toBe(true);
      expect(resultText(result).startsWith('[invalid_input] ' + name + ' input is invalid:')).toBe(
        true,
      );
      expect(fake.runOperation).not.toHaveBeenCalled();
      expect(getRecentLogs).not.toHaveBeenCalled();
    }
  });
});
