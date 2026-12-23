---
name: writing-adguard-filter-rules
description: Use when writing, fixing, testing, or categorizing AdGuard filter rules or user rules — network blocking, element hiding, CSS, extended CSS, HTML filtering, scriptlets, JavaScript rules, cookie notices, popups, anti-adblock, trackers, social widgets, or allowlists — including rule suggestions from adguard-agent browser sessions and requests to explain how an AdGuard rule is composed.
---

# Writing AdGuard Filter Rules

## Overview

Compose high-quality AdGuard filter rules for real pages, verify them in a real browser through the adguard-agent MCP server, and report them grouped by AdGuard filter category. A good rule fixes the observed problem with the smallest, most stable rule that does not break the page.

## Prerequisites

The adguard-agent MCP server MUST be available before composing or reporting a rule.

1. Verify the adguard-agent MCP server is connected: request the AdGuard extension status and check that the extension is ready with protection enabled.
2. If the AdGuard or browser capabilities are missing, or the status check fails with a setup error (for example, Docker or the worker image is unavailable), STOP. Tell the user to connect the `adguard-agent` MCP server (`npx -y adguard-agent`), start Docker, and build or update the worker image with `npx -y adguard-agent prepare` as needed. Wait for them to fix it. Do not compose, guess, or report an untested rule in the meantime, and do not substitute another browser or filtering tool.

## Workflow

1. Inspect the problem in the real browser session. Open the page, inspect its network requests, snapshot the page, evaluate JavaScript in the page, check the browser console messages, and take a screenshot when visual state matters. Use these observations to find the exact request, element, or script. Record concrete evidence: request URL, selector, script text, or console message. Check other page types, mobile view, and another language version when the page has one.
2. Read the references that match the situation and the rule type you are about to write:
   - [references/rule-quality.md](references/rule-quality.md) — quality requirements, preferred shapes, and avoid lists for every rule type.
   - [references/ad-blocking.md](references/ad-blocking.md) — ads, direct-sold ads, ad reinsertion, anti-adblock walls, and click popups.
   - [references/annoyances.md](references/annoyances.md) — cookie notices, popups, subscriptions, push notifications, mobile app banners, widgets, self-promotion, and page tweaks.
   - [references/privacy-and-social.md](references/privacy-and-social.md) — trackers, tracking cookies, URL tracking parameters, mail tracking, and social widgets.
   - [references/allowlist-and-exceptions.md](references/allowlist-and-exceptions.md) — fixing broken pages, narrowing blocking rules, exceptions, and allowlists.
   - [references/scriptlets-and-javascript.md](references/scriptlets-and-javascript.md) — choosing and debugging scriptlets, trusted scriptlets, and last-resort JavaScript rules.
   - [references/testing-with-adguard-agent.md](references/testing-with-adguard-agent.md) — test loop with the adguard-agent server, limits, and cleanup.
   - [assets/rule-report-template.md](assets/rule-report-template.md) — required categorized output format.
3. Compose the rule using rule-type priority. Solve the problem with a network rule whenever possible; when the domain is clearly an ad-serving or tracker domain, a domain-level rule is appropriate because DNS filters can reuse it, otherwise scope the rule to the request path and site. If a request cannot be blocked safely, use a plain element hiding rule, then CSS and extended CSS, then scriptlets, and JavaScript rules last. Use HTML filtering only when the response HTML must change and the target product supports it. Follow the quality requirements for that rule type. Read the external docs below for exact syntax; do not write syntax from memory or copy the full syntax reference into the answer.
4. Test with adguard-agent. Add the candidate rule to AdGuard user rules through the MCP server, reload or navigate again, verify the original problem is gone, and verify the page still works: content, login, video, forms, and links as applicable. After hiding banners, toplines, sticky bars, or overlays, check the layout for blank reserved space, leftover offsets, shifted or covered content on desktop and mobile, and explicitly test that scroll locks are released. Check other page types and mobile when relevant. Refine or change the rule type until it passes. Remove every test rule from user rules through the MCP server before finishing.
5. Categorize and report. Put each verified rule under exactly one AdGuard category: Ad blocking, Privacy, Social widgets, Annoyances, Security, Other, or Language-specific. Keep one rule covering related domains with the same expression as a single rule, and within each category group related rules by site, banner or CMP, or component. Do not include filter-list names or file placement. Follow the [report template](assets/rule-report-template.md).
6. Suggest final cleanup after reporting. Tell the user that the adguard-agent browser session container and Docker images may still exist, and ask whether to clean them up. Only after the user agrees, close the session and remove the Docker images built or used for testing, then verify that no AdGuard Agent containers, volumes, or `adguard-agent*` images remain. If the user declines, report what remains and finish without deleting it.

## External references

Read these upstream documents when you need exact syntax, arguments, or compatibility. Do not reproduce their full contents in the skill or the answer.

- Filter rule syntax: <https://raw.githubusercontent.com/AdguardTeam/KnowledgeBase/refs/heads/master/docs/general/ad-filtering/create-own-filters.md>
- Scriptlets: <https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-scriptlets.md>
- Trusted scriptlets: <https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-trusted-scriptlets.md>
- Redirects: <https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-redirects.md>
- Scriptlets and redirects compatibility table: <https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/compatibility-table.md>

## Hard rules

- Never report an untested rule while the prerequisite is unmet. Stop and wait for adguard-agent instead.
- Solve the problem with a network rule whenever possible. Use a domain-level network rule when the whole domain is clearly ad-serving or a tracker (DNS filters can reuse it); otherwise scope the rule to the affected request, path, site, or element.
- Prefer plain element hiding over CSS because it works with more AdGuard versions; use CSS when a style or layout change is needed or when plain hiding fails because of site CSS or specificity. Use HTML filtering only where supported (it does not work in the Chrome extension used by adguard-agent, so it cannot be tested there), and remember scriptlets do not work in iOS Safari without advanced protection enabled.
- Use JavaScript rules only as a last resort, after network, cosmetic, and scriptlet rules fail.
- A rule is verified only when the intended effect is observed and the page's normal functionality still works.
- Clean up test rules from user rules through the MCP server; do not reset the whole extension unless the user asks.
- Do not silently remove the browser session container or Docker images: suggest cleanup when the work is done, perform it only after the user agrees, and then verify that AdGuard Agent containers and `adguard-agent*` images are gone.
- Every reported rule belongs to exactly one AdGuard category. Never return a flat list of uncategorized rules.
- Do not write rule syntax from memory. Use the linked syntax and scriptlet references.

## Common mistakes

- Hiding a large container that also holds real content instead of the smallest offending element.
- Reaching for a cosmetic, scriptlet, or JavaScript rule when blocking the request with a network rule would solve the problem.
- Blocking a whole shared or mixed-use domain when only a path or request is unwanted.
- Hiding a banner or topline without checking for leftover reserved space, offsets, covered content, or a remaining scroll lock.
- Reporting a rule without reloading the page or verifying that nothing broke.
- Leaving test rules in user rules after finishing.
- Grouping rules by filter-list name or file path instead of the AdGuard category.
