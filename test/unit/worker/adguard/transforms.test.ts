import { describe, expect, it } from 'vitest';
import {
  MAX_ALLOWLIST_CONTENT_LENGTH,
  MAX_ALLOWLIST_DOMAIN_LENGTH,
  MAX_ALLOWLIST_DOMAINS,
  MAX_FILTER_NAME_LENGTH,
  MAX_FILTER_URL_LENGTH,
  MAX_RULE_ENTRIES,
  MAX_RULE_LINE_LENGTH,
  MAX_USER_RULES_LINES,
  MAX_USER_RULES_TEXT_LENGTH,
  appendUserRulesText,
  formatAllowlistValue,
  isValidFilterUrl,
  isValidRuleLine,
  normalizeUserRulesText,
  parseAllowlistContent,
  removeUserRulesText,
  splitNonEmptyLines,
  userRulesTextLimitIssues,
} from '../../../../src/worker/adguard/transforms.js';

describe('AdGuard transforms and limits', () => {
  it('normalizeUserRulesText normalizes CRLF and CR to LF and counts non-empty lines', () => {
    expect(normalizeUserRulesText('a\r\n\r\nb\rc\n')).toEqual({
      rules: 'a\n\nb\nc\n',
      count: 3,
    });
    expect(normalizeUserRulesText('  \n\t\n')).toEqual({ rules: '  \n\t\n', count: 0 });
  });

  it('appendUserRulesText trims inputs, appends unique missing lines in input order, preserves existing order, and reports skipped duplicates', () => {
    expect(
      appendUserRulesText('rule-a\nrule-b', [' rule-b ', 'rule-c', 'rule-c', ' rule-d ']),
    ).toEqual({
      added: ['rule-c', 'rule-d'],
      skipped: ['rule-b', 'rule-c'],
      rules: 'rule-a\nrule-b\nrule-c\nrule-d',
    });
    expect(appendUserRulesText('', ['first', 'second'])).toEqual({
      added: ['first', 'second'],
      skipped: [],
      rules: 'first\nsecond',
    });
    expect(appendUserRulesText('only', [' only '])).toEqual({
      added: [],
      skipped: ['only'],
      rules: 'only',
    });
  });

  it('userRulesTextLimitIssues accepts blank lines and a line of exactly 8192 characters and rejects 8193', () => {
    expect(userRulesTextLimitIssues('')).toEqual([]);
    expect(userRulesTextLimitIssues('\n\n')).toEqual([]);
    expect(
      userRulesTextLimitIssues('a' + '\n'.repeat(3) + 'x'.repeat(MAX_RULE_LINE_LENGTH) + '\n\n'),
    ).toEqual([]);
    expect(
      userRulesTextLimitIssues(
        'x'.repeat(MAX_RULE_LINE_LENGTH) + '\r\n' + 'y'.repeat(MAX_RULE_LINE_LENGTH),
      ),
    ).toEqual([]);
    const issues = userRulesTextLimitIssues('a\n' + 'x'.repeat(MAX_RULE_LINE_LENGTH + 1) + '\nb');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain(String(MAX_RULE_LINE_LENGTH));
  });

  it('appendUserRulesText preserves existing trailing blank lines for duplicate-only and new additions', () => {
    expect(appendUserRulesText('rule-a\n\n', [' rule-a '])).toEqual({
      added: [],
      skipped: ['rule-a'],
      rules: 'rule-a\n\n',
    });
    expect(appendUserRulesText('rule-a\r\n\r\n', [' rule-a '])).toEqual({
      added: [],
      skipped: ['rule-a'],
      rules: 'rule-a\n\n',
    });
    expect(appendUserRulesText('rule-a\n', ['rule-a', 'rule-b'])).toEqual({
      added: ['rule-b'],
      skipped: ['rule-a'],
      rules: 'rule-a\nrule-b',
    });
    expect(appendUserRulesText('rule-a\n\n', ['rule-b'])).toEqual({
      added: ['rule-b'],
      skipped: [],
      rules: 'rule-a\n\nrule-b',
    });
    expect(appendUserRulesText('rule-a\n  ', ['rule-b'])).toEqual({
      added: ['rule-b'],
      skipped: [],
      rules: 'rule-a\n  \nrule-b',
    });
  });

  it('removeUserRulesText trims inputs, removes every exact matching line, preserves other lines, and reports unique removed and notFound lists', () => {
    expect(removeUserRulesText('a\nb\na\nc', [' a ', 'missing', 'missing'])).toEqual({
      removed: ['a'],
      notFound: ['missing'],
      rules: 'b\nc',
    });
    expect(removeUserRulesText('x\ny', ['z'])).toEqual({
      removed: [],
      notFound: ['z'],
      rules: 'x\ny',
    });
  });

  it('removeUserRulesText compares trimmed stored lines with trimmed requested lines and preserves unmatched stored whitespace', () => {
    expect(
      removeUserRulesText('  ||example.com^  \n keep-me \n\tkeep-tab', [' ||example.com^ ']),
    ).toEqual({
      removed: ['||example.com^'],
      notFound: [],
      rules: ' keep-me \n\tkeep-tab',
    });
  });

  it('splitNonEmptyLines drops blank lines and handles LF and CRLF', () => {
    expect(splitNonEmptyLines(' a \n\n b\r\n\t\r\nc ')).toEqual(['a', 'b', 'c']);
    expect(splitNonEmptyLines('')).toEqual([]);
  });

  it('rule line, rule count, user rules text, and allowlist limits match the exact size limits', () => {
    expect([
      MAX_FILTER_URL_LENGTH,
      MAX_FILTER_NAME_LENGTH,
      MAX_RULE_LINE_LENGTH,
      MAX_RULE_ENTRIES,
      MAX_USER_RULES_TEXT_LENGTH,
      MAX_USER_RULES_LINES,
      MAX_ALLOWLIST_DOMAINS,
      MAX_ALLOWLIST_DOMAIN_LENGTH,
      MAX_ALLOWLIST_CONTENT_LENGTH,
    ]).toEqual([2048, 256, 8192, 200, 1_000_000, 20_000, 5_000, 253, 1_000_000]);
  });

  it('parseAllowlistContent returns trimmed non-empty domains from LF/CRLF content and formatAllowlistValue joins with newline', () => {
    expect(parseAllowlistContent(' example.com \r\n\nads.example\n')).toEqual({
      content: 'example.com\nads.example',
      domains: ['example.com', 'ads.example'],
    });
    expect(parseAllowlistContent({ content: 'one.example' })).toEqual({
      content: 'one.example',
      domains: ['one.example'],
    });
    expect(parseAllowlistContent(undefined)).toEqual({ content: '', domains: [] });
    expect(formatAllowlistValue(['one.example', ' two.example '])).toBe('one.example\ntwo.example');
    expect(formatAllowlistValue([])).toBe('');
  });

  it('filter URL validation accepts only http and https URLs up to 2048 characters', () => {
    expect(isValidFilterUrl('https://example.com/filter.txt')).toBe(true);
    expect(isValidFilterUrl('http://example.com:8080/filter.txt?a=1')).toBe(true);
    expect(isValidFilterUrl('ftp://example.com/filter.txt')).toBe(false);
    expect(isValidFilterUrl('file:///tmp/filter.txt')).toBe(false);
    expect(isValidFilterUrl('not a url')).toBe(false);
    expect(isValidFilterUrl('')).toBe(false);
    expect(isValidFilterUrl('https://example.com/' + 'a'.repeat(MAX_FILTER_URL_LENGTH))).toBe(
      false,
    );
    expect(isValidFilterUrl('https://example.com/' + 'a'.repeat(MAX_FILTER_URL_LENGTH - 20))).toBe(
      true,
    );
    expect(isValidRuleLine('||example.com^')).toBe(true);
    expect(isValidRuleLine('   ')).toBe(false);
    expect(isValidRuleLine('a\nb')).toBe(false);
    expect(isValidRuleLine('a\rb')).toBe(false);
    expect(isValidRuleLine('x'.repeat(MAX_RULE_LINE_LENGTH))).toBe(true);
    expect(isValidRuleLine('x'.repeat(MAX_RULE_LINE_LENGTH + 1))).toBe(false);
  });
});
