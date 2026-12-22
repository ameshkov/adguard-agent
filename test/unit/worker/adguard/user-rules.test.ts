import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ExtensionAbortedError,
  ExtensionRejectedError,
  ExtensionTimeoutError,
  ExtensionTransportError,
} from '../../../../src/worker/adguard/bridge.js';
import {
  EXTENSION_MESSAGE_TYPES,
  type ExtensionMessageType,
} from '../../../../src/worker/adguard/messages.js';
import {
  createAdguardToolHandlers,
  type AdguardToolHandler,
} from '../../../../src/worker/adguard/tools.js';
import type { ToolResult } from '../../../../src/shared/types.js';
import {
  MAX_RULE_LINE_LENGTH,
  MAX_USER_RULES_LINES,
  MAX_USER_RULES_TEXT_LENGTH,
} from '../../../../src/worker/adguard/transforms.js';
import { createFakeOperationBridge, type FakeOperationBridge } from './fixtures.js';

function resultText(result: ToolResult): string {
  const first = result.content[0];
  if (!first || first.type !== 'text' || typeof first.text !== 'string') {
    throw new Error('expected text result');
  }
  return first.text;
}

function resultJson<T = Record<string, unknown>>(result: ToolResult): T {
  return JSON.parse(resultText(result)) as T;
}

function handlerFor(
  fake: FakeOperationBridge,
  name: string,
  getRecentLogs: () => string[] = () => [],
): AdguardToolHandler {
  const handler = createAdguardToolHandlers(fake.bridge, getRecentLogs)[name];
  if (!handler) {
    throw new Error('Missing handler ' + name);
  }
  return handler;
}

function makeRulesFake(initial: string) {
  return createFakeOperationBridge({
    send: (type: ExtensionMessageType, data: unknown, _options, storage) => {
      if (type === EXTENSION_MESSAGE_TYPES.getUserRules) {
        return { content: (storage.userRules as string | undefined) ?? initial };
      }
      if (type === EXTENSION_MESSAGE_TYPES.saveUserRules) {
        storage.userRules = (data as { value: string }).value;
        return undefined;
      }
      return {};
    },
  });
}

describe('AdGuard user rules handlers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('adguard_get_user_rules returns stored text and non-empty lines', async () => {
    const fake = createFakeOperationBridge({
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.getUserRules) {
          return { content: 'rule-a\n\n rule-b \r\n' };
        }
        return {};
      },
    });
    const result = await handlerFor(fake, 'adguard_get_user_rules')({});
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      rules: 'rule-a\n\n rule-b \r\n',
      lines: ['rule-a', 'rule-b'],
    });
  });

  it('adguard_add_user_rules trims, appends unique missing lines, reports added and skipped, verifies getUserRules read-back, and returns confirmed', async () => {
    const fake = makeRulesFake('rule-a\nrule-b');
    const controller = new AbortController();
    const result = await handlerFor(fake, 'adguard_add_user_rules')(
      { rules: [' rule-a ', 'rule-c', 'rule-c', ' rule-d '] },
      { signal: controller.signal },
    );
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      added: ['rule-c', 'rule-d'],
      skipped: ['rule-a', 'rule-c'],
      rules: 'rule-a\nrule-b\nrule-c\nrule-d',
      persisted: true,
      applied: 'confirmed',
    });
    expect(fake.sent.map((entry) => entry.type)).toEqual([
      'getUserRules',
      'saveUserRules',
      'getUserRules',
    ]);
    expect(fake.sent[1]!.data).toEqual({ value: 'rule-a\nrule-b\nrule-c\nrule-d' });
    for (const entry of fake.sent) {
      expect(entry.options?.signal).toBe(controller.signal);
    }
  });

  it('adguard_add_user_rules duplicate-only input reports all skipped and still persists confirmed state', async () => {
    const fake = makeRulesFake('only');
    const result = await handlerFor(fake, 'adguard_add_user_rules')({ rules: [' only '] });
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      added: [],
      skipped: ['only'],
      rules: 'only',
      persisted: true,
      applied: 'confirmed',
    });
    expect(fake.sent.some((entry) => entry.type === 'saveUserRules')).toBe(true);
  });

  it('adguard_add_user_rules preserves trailing blank lines for duplicate-only and new additions', async () => {
    const duplicateFake = makeRulesFake('rule-a\n\n');
    const duplicateResult = await handlerFor(
      duplicateFake,
      'adguard_add_user_rules',
    )({ rules: [' rule-a '] });
    expect(duplicateResult.isError).toBeUndefined();
    expect(resultJson(duplicateResult)).toEqual({
      added: [],
      skipped: ['rule-a'],
      rules: 'rule-a\n\n',
      persisted: true,
      applied: 'confirmed',
    });
    expect(duplicateFake.sent.map((entry) => entry.type)).toEqual([
      'getUserRules',
      'saveUserRules',
      'getUserRules',
    ]);
    expect(duplicateFake.sent[1]!.data).toEqual({ value: 'rule-a\n\n' });

    const addFake = makeRulesFake('rule-a\n\n');
    const addResult = await handlerFor(addFake, 'adguard_add_user_rules')({ rules: ['rule-b'] });
    expect(addResult.isError).toBeUndefined();
    expect(resultJson(addResult)).toEqual({
      added: ['rule-b'],
      skipped: [],
      rules: 'rule-a\n\nrule-b',
      persisted: true,
      applied: 'confirmed',
    });
    expect(addFake.sent[1]!.data).toEqual({ value: 'rule-a\n\nrule-b' });
  });

  it('adguard_set_user_rules rejects a line above 8192 characters before bridge work and accepts 8192 with blank lines', async () => {
    const fake = makeRulesFake('');
    const getRecentLogs = vi.fn(() => ['should-not-use']);
    const handler = handlerFor(fake, 'adguard_set_user_rules', getRecentLogs);
    const rejected = await handler({ rules: 'a\n' + 'x'.repeat(MAX_RULE_LINE_LENGTH + 1) });
    expect(rejected.isError).toBe(true);
    expect(
      resultText(rejected).startsWith('[invalid_input] adguard_set_user_rules input is invalid:'),
    ).toBe(true);
    expect(resultText(rejected)).toContain(String(MAX_RULE_LINE_LENGTH));
    expect(fake.runOperation).not.toHaveBeenCalled();
    expect(getRecentLogs).not.toHaveBeenCalled();

    const atLimit = '\n' + 'x'.repeat(MAX_RULE_LINE_LENGTH) + '\n\n';
    const accepted = await handler({ rules: atLimit });
    expect(accepted.isError).toBeUndefined();
    expect(resultJson(accepted)).toEqual({
      rules: atLimit,
      count: 1,
      persisted: true,
      applied: 'confirmed',
    });
  });

  it('adguard_add_user_rules rejects empty, newline-containing, over-length, and over-count input before bridge work', async () => {
    const fake = makeRulesFake('');
    const getRecentLogs = vi.fn(() => ['should-not-use']);
    const handler = handlerFor(fake, 'adguard_add_user_rules', getRecentLogs);
    for (const rules of [
      [''],
      ['   '],
      ['a\nb'],
      ['a\rb'],
      ['x'.repeat(8193)],
      Array.from({ length: 201 }, (_, index) => 'rule-' + index),
    ]) {
      const result = await handler({ rules });
      expect(result.isError).toBe(true);
      expect(
        resultText(result).startsWith('[invalid_input] adguard_add_user_rules input is invalid:'),
      ).toBe(true);
    }
    expect(fake.runOperation).not.toHaveBeenCalled();
    expect(getRecentLogs).not.toHaveBeenCalled();
  });

  it('adguard_add_user_rules rejects appended results over text or line limits before saveUserRules and leaves storage unchanged', async () => {
    const scenarios: Array<{ existing: string; added: string; expectedText: RegExp }> = [
      {
        existing: 'a'.repeat(MAX_USER_RULES_TEXT_LENGTH - 2),
        added: 'abc',
        expectedText: /characters/i,
      },
      {
        existing: Array.from({ length: MAX_USER_RULES_LINES }, (_, index) => 'rule-' + index).join(
          '\n',
        ),
        added: 'new-rule',
        expectedText: /lines/i,
      },
      {
        existing: 'x'.repeat(MAX_RULE_LINE_LENGTH + 1),
        added: 'new-rule',
        expectedText: new RegExp(String(MAX_RULE_LINE_LENGTH)),
      },
    ];
    for (const scenario of scenarios) {
      const fake = createFakeOperationBridge({
        storage: { userRules: scenario.existing },
        send: (type, data, _options, storage) => {
          if (type === EXTENSION_MESSAGE_TYPES.getUserRules) {
            return { content: storage.userRules as string };
          }
          if (type === EXTENSION_MESSAGE_TYPES.saveUserRules) {
            storage.userRules = (data as { value: string }).value;
            return undefined;
          }
          return {};
        },
      });
      const result = await handlerFor(
        fake,
        'adguard_add_user_rules',
      )({
        rules: [scenario.added],
      });
      expect(result.isError).toBe(true);
      const text = resultText(result);
      expect(text.startsWith('[invalid_input] adguard_add_user_rules input is invalid:')).toBe(
        true,
      );
      expect(text).toMatch(scenario.expectedText);
      expect(fake.sent.map((entry) => entry.type)).toEqual(['getUserRules']);
      expect(fake.storage.userRules).toBe(scenario.existing);
    }
  });

  it('adguard_remove_user_rules removes exact matching lines in order and reports removed and notFound', async () => {
    const fake = makeRulesFake('a\nb\na\nc');
    const result = await handlerFor(
      fake,
      'adguard_remove_user_rules',
    )({
      rules: [' a ', 'missing', ' missing '],
    });
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      removed: ['a'],
      notFound: ['missing'],
      rules: 'b\nc',
      persisted: true,
      applied: 'confirmed',
    });
    expect(fake.sent.map((entry) => entry.type)).toEqual([
      'getUserRules',
      'saveUserRules',
      'getUserRules',
    ]);
    expect(fake.sent[1]!.data).toEqual({ value: 'b\nc' });
  });

  it('adguard_remove_user_rules removes a stored rule with surrounding whitespace using a trimmed line from adguard_get_user_rules and keeps unrelated whitespace', async () => {
    const fake = makeRulesFake('  ||example.com^  \n  unrelated-rule  ');
    const getResult = await handlerFor(fake, 'adguard_get_user_rules')({});
    expect(getResult.isError).toBeUndefined();
    expect(resultJson<{ lines: string[] }>(getResult).lines).toEqual([
      '||example.com^',
      'unrelated-rule',
    ]);
    const removeResult = await handlerFor(
      fake,
      'adguard_remove_user_rules',
    )({
      rules: ['||example.com^'],
    });
    expect(removeResult.isError).toBeUndefined();
    expect(resultJson(removeResult)).toEqual({
      removed: ['||example.com^'],
      notFound: [],
      rules: '  unrelated-rule  ',
      persisted: true,
      applied: 'confirmed',
    });
    expect(fake.storage.userRules).toBe('  unrelated-rule  ');
  });

  it('adguard_set_user_rules normalizes line endings, counts non-empty lines, persists normalized text, and returns confirmed', async () => {
    const fake = makeRulesFake('');
    const result = await handlerFor(
      fake,
      'adguard_set_user_rules',
    )({
      rules: 'a\r\n\r\nb\rc\n',
    });
    expect(result.isError).toBeUndefined();
    expect(resultJson(result)).toEqual({
      rules: 'a\n\nb\nc\n',
      count: 3,
      persisted: true,
      applied: 'confirmed',
    });
    expect(fake.sent.map((entry) => entry.type)).toEqual(['saveUserRules', 'getUserRules']);
    expect(fake.sent[0]!.data).toEqual({ value: 'a\n\nb\nc\n' });
    expect(fake.storage.userRules).toBe('a\n\nb\nc\n');
  });

  it('user rule mutations distinguish pre-send extension rejection from post-send read-back rejection', async () => {
    const patterns = [
      { name: 'adguard_add_user_rules', input: { rules: ['rule-b'] } },
      { name: 'adguard_remove_user_rules', input: { rules: ['rule-a'] } },
      { name: 'adguard_set_user_rules', input: { rules: 'rule-b' } },
    ] as const;
    for (const pattern of patterns) {
      const makePhaseFake = (rejectAt: 'send' | 'read-back') => {
        let saved = false;
        return createFakeOperationBridge({
          storage: { userRules: 'rule-a' },
          send: (type, data, _options, storage) => {
            if (type === EXTENSION_MESSAGE_TYPES.saveUserRules) {
              if (rejectAt === 'send') {
                throw new ExtensionRejectedError('extension rejected save');
              }
              saved = true;
              storage.userRules = (data as { value: string }).value;
              return undefined;
            }
            if (type === EXTENSION_MESSAGE_TYPES.getUserRules) {
              if (rejectAt === 'read-back' && saved) {
                throw new ExtensionRejectedError('read-back rejected');
              }
              return { content: storage.userRules as string };
            }
            return {};
          },
        });
      };
      const preSendResult = await handlerFor(makePhaseFake('send'), pattern.name)(pattern.input);
      expect(preSendResult.isError).toBe(true);
      expect(resultText(preSendResult).startsWith('[extension_rejected]')).toBe(true);
      expect(resultText(preSendResult)).toContain('extension rejected save');
      expect(resultText(preSendResult)).not.toContain('[outcome_unknown]');

      const postSendResult = await handlerFor(
        makePhaseFake('read-back'),
        pattern.name,
      )(pattern.input);
      expect(postSendResult.isError).toBe(true);
      expect(resultText(postSendResult).startsWith('[outcome_unknown]')).toBe(true);
      expect(resultText(postSendResult)).toContain('adguard_get_user_rules');
      expect(resultText(postSendResult)).toContain('read-back rejected');
    }
  });

  it('user rule mutations map timeout, transport loss, and durability timeout to outcome_unknown naming adguard_get_user_rules', async () => {
    const timeoutFake = makeRulesFake('rule');
    timeoutFake.send.mockImplementation(async (type: ExtensionMessageType) => {
      if (type === EXTENSION_MESSAGE_TYPES.saveUserRules) {
        throw new ExtensionTimeoutError('timed out');
      }
      return type === EXTENSION_MESSAGE_TYPES.getUserRules ? { content: 'rule' } : {};
    });
    const timeoutResult = await handlerFor(
      timeoutFake,
      'adguard_add_user_rules',
    )({
      rules: ['new-rule'],
    });
    expect(timeoutResult.isError).toBe(true);
    expect(resultText(timeoutResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(timeoutResult)).toContain('adguard_get_user_rules');

    const transportFake = makeRulesFake('rule');
    transportFake.send.mockImplementation(async (type: ExtensionMessageType) => {
      if (type === EXTENSION_MESSAGE_TYPES.saveUserRules) {
        throw new ExtensionTransportError('transport lost');
      }
      return type === EXTENSION_MESSAGE_TYPES.getUserRules ? { content: 'rule' } : {};
    });
    const transportResult = await handlerFor(
      transportFake,
      'adguard_remove_user_rules',
    )({
      rules: ['rule'],
    });
    expect(transportResult.isError).toBe(true);
    expect(resultText(transportResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(transportResult)).toContain('adguard_get_user_rules');

    vi.useFakeTimers();
    const durabilityFake = createFakeOperationBridge({
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.getUserRules) {
          return { content: 'old' };
        }
        return undefined;
      },
    });
    const durabilityHandler = handlerFor(durabilityFake, 'adguard_set_user_rules');
    const pending = durabilityHandler({ rules: 'new' });
    await vi.advanceTimersByTimeAsync(5_000);
    const durabilityResult = await pending;
    expect(durabilityResult.isError).toBe(true);
    expect(resultText(durabilityResult).startsWith('[outcome_unknown]')).toBe(true);
    expect(resultText(durabilityResult)).toContain('adguard_get_user_rules');
  });

  it('user rule mutations reject aborted pre-send reads by rethrowing ExtensionAbortedError', async () => {
    const fake = createFakeOperationBridge({
      send: (type) => {
        if (type === EXTENSION_MESSAGE_TYPES.getUserRules) {
          throw new ExtensionAbortedError('aborted read');
        }
        return {};
      },
    });
    await expect(
      handlerFor(fake, 'adguard_add_user_rules')({ rules: ['rule'] }),
    ).rejects.toBeInstanceOf(ExtensionAbortedError);
  });
});
