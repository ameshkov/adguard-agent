export const MAX_FILTER_URL_LENGTH = 2048;
export const MAX_FILTER_NAME_LENGTH = 256;
export const MAX_RULE_LINE_LENGTH = 8192;
export const MAX_RULE_ENTRIES = 200;
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const MAX_USER_RULES_TEXT_LENGTH = 1_000_000;
/**
 * @internal Exported for tests only; not part of the public module API.
 */
export const MAX_USER_RULES_LINES = 20_000;
export const MAX_ALLOWLIST_DOMAINS = 5_000;
export const MAX_ALLOWLIST_DOMAIN_LENGTH = 253;
export const MAX_ALLOWLIST_CONTENT_LENGTH = 1_000_000;

export function isValidFilterUrl(url: string): boolean {
  if (
    typeof url !== 'string' ||
    url.length === 0 ||
    url.length > MAX_FILTER_URL_LENGTH ||
    url !== url.trim() ||
    /\s/.test(url)
  ) {
    return false;
  }
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
    );
  } catch {
    return false;
  }
}

export function isValidRuleLine(line: string): boolean {
  return (
    typeof line === 'string' &&
    line.trim().length > 0 &&
    line.length <= MAX_RULE_LINE_LENGTH &&
    !line.includes('\r') &&
    !line.includes('\n')
  );
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

export function splitNonEmptyLines(content: string): string[] {
  if (typeof content !== 'string' || content.length === 0) {
    return [];
  }
  return normalizeNewlines(content)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function normalizeUserRulesText(text: string): { rules: string; count: number } {
  const rules = normalizeNewlines(text);
  return { rules, count: splitNonEmptyLines(rules).length };
}

export function userRulesTextLimitIssues(rules: string): string[] {
  const issues: string[] = [];
  if (rules.length > MAX_USER_RULES_TEXT_LENGTH) {
    issues.push('must be at most ' + MAX_USER_RULES_TEXT_LENGTH + ' characters');
  }
  const normalized = normalizeNewlines(rules);
  const lines = normalized.length === 0 ? [] : normalized.split('\n');
  if (lines.length > MAX_USER_RULES_LINES) {
    issues.push('must contain at most ' + MAX_USER_RULES_LINES + ' lines');
  }
  if (lines.some((line) => line.length > MAX_RULE_LINE_LENGTH)) {
    issues.push('must contain lines of at most ' + MAX_RULE_LINE_LENGTH + ' characters');
  }
  return issues;
}

export function appendUserRulesText(
  existing: string,
  additions: string[],
): { added: string[]; skipped: string[]; rules: string } {
  const normalizedExisting = normalizeNewlines(existing);
  const existingLines = normalizedExisting.length === 0 ? [] : normalizedExisting.split('\n');
  const seen = new Set<string>();
  for (const line of existingLines) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      seen.add(trimmed);
    }
  }
  const added: string[] = [];
  const skipped: string[] = [];
  for (const raw of additions) {
    const line = raw.trim();
    if (seen.has(line)) {
      if (!skipped.includes(line)) {
        skipped.push(line);
      }
      continue;
    }
    seen.add(line);
    added.push(line);
  }
  let rules = normalizedExisting;
  if (added.length > 0) {
    const additionText = added.join('\n');
    if (normalizedExisting.length === 0) {
      rules = additionText;
    } else if (normalizedExisting.endsWith('\n')) {
      rules = normalizedExisting + additionText;
    } else {
      rules = normalizedExisting + '\n' + additionText;
    }
  }
  return {
    added,
    skipped,
    rules,
  };
}

export function removeUserRulesText(
  existing: string,
  removals: string[],
): { removed: string[]; notFound: string[]; rules: string } {
  const requested: string[] = [];
  for (const raw of removals) {
    const line = raw.trim();
    if (!requested.includes(line)) {
      requested.push(line);
    }
  }
  const requestedSet = new Set(requested);
  const existingLines = existing.length === 0 ? [] : normalizeNewlines(existing).split('\n');
  const removed: string[] = [];
  const remaining: string[] = [];
  for (const line of existingLines) {
    const normalized = line.trim();
    if (requestedSet.has(normalized)) {
      if (!removed.includes(normalized)) {
        removed.push(normalized);
      }
    } else {
      remaining.push(line);
    }
  }
  const notFound = requested.filter((line) => !removed.includes(line));
  return {
    removed,
    notFound,
    rules: remaining.join('\n'),
  };
}

export function parseAllowlistContent(content: unknown): { content: string; domains: string[] } {
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (
    typeof content === 'object' &&
    content !== null &&
    typeof (content as { content?: unknown }).content === 'string'
  ) {
    text = (content as { content: string }).content;
  }
  const domains = splitNonEmptyLines(text);
  return { content: domains.join('\n'), domains };
}

export function formatAllowlistValue(domains: string[]): string {
  return domains
    .map((domain) => domain.trim())
    .filter((domain) => domain.length > 0)
    .join('\n');
}
