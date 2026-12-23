# Rule report template

Use this structure for the final answer after rules are verified and test rules
are removed. Group rules first by AdGuard category, then group related rules
within each category by site, banner or CMP, or component so rules from the same
fix stay together. Include only categories that have rules. Do not include
filter-list names or file placement. Keep one rule that covers related domains
with the same expression as a single rule.

Categories: Ad blocking, Privacy, Social widgets, Annoyances, Security, Other,
Language-specific.

```markdown
## <Category>

### <Group: site, banner or CMP, or component>

- `<rule>` — <what it does and where it applies>.
  - Evidence: <request URL, selector, or script observed on the page>.
  - Verified: <baseline behavior> → <behavior after the rule>;
    <other checks performed, including layout and scroll checks>.
  - Caveats: <compatibility or scope notes, or None>.
```

Repeat `## <Category>` for each category with rules, and `### <Group>` for
related fixes in that category. Keep every rule in backticks.
