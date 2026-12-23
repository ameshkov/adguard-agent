# AdGuard tools reference

The server returns the Playwright browser tools from `@playwright/mcp` and
fifteen `adguard_*` tools. Each tool result is an MCP content result whose
text payload is JSON or a concise message. Errors set `isError: true` and
start with a prefix from the [error reference](errors.md).

## Tool visibility

`browser_run_code_unsafe` and every `webmcp_*` tool are hidden from tool
listing and rejected with `[invalid_input]` when called directly. If Docker
or the worker image is unavailable, tool listing still succeeds from the
packaged catalog; tool calls fail with `[docker_unavailable]` until Docker is
available and the image is built. The
worker runs the Playwright MCP connection in-process with a shared
browser context, `isolated: false`, workspace root `/work`, and WebMCP
disabled. The bridge configures `/work/.adguard-agent-mcp` as the
automatic output directory. Playwright MCP creates it on the first
automatic output, and the bridge adds `.gitignore`. Explicit file names
resolve from `/work`.

`browser_close` is handled by the host. It sends the close call to the
worker, stops the attached container by its pinned ID, waits for removal,
and returns `[outcome_unknown]` when the outcome cannot be verified. See
[session lifecycle](../explanation/session-lifecycle.md).

## Browser evaluation context

The worker runs `browser_evaluate` in an isolated JavaScript world. The
isolated world shares the DOM with the page or element, but not the page
JavaScript environment. Page-defined globals, functions, and framework
state are not visible. Assignments to globals do not affect page scripts.
DOM APIs and standard browser APIs such as `fetch` and timers work. The tool
description states this behavior.

The AdGuard extension bridge runs in the extension page main world because
`chrome.runtime`, `chrome.storage`, and `chrome.i18n` are available only
there.

## AdGuard tools

All AdGuard tools reject unknown input fields. Limits are enforced before
the extension state changes.

| Tool                           | Input                                                     | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `adguard_status`               | `{}`                                                      | Returns `ready`, extension `version`, `protectionEnabled`, `enabledFilters`, `customFilters`, `userRulesCount`, `allowlistCount`, and `rulesCount`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `adguard_get_settings`         | `{ "keys"?: string[] }`                                   | Reads user-facing settings from the explicit allowlist ([whitelisted settings](#whitelisted-settings)). Omitting `keys` returns all whitelisted settings. Unknown or refused keys are invalid input.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `adguard_set_setting`          | `{ "key": string, "value": boolean \| number \| string }` | Changes one user-facing setting from the same allowlist. Value type and allowed values depend on the key.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `adguard_set_protection`       | `{ "enabled": boolean }`                                  | Enables or pauses AdGuard protection. AdGuard reloads the active tab.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `adguard_reset_extension`      | `{}`                                                      | Resets extension settings, rules, filters, allowlist, and related state to defaults.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `adguard_get_filters`          | `{ "includeDisabled"?: boolean }`                         | Lists filters and groups. `includeDisabled` defaults to `true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `adguard_set_filter_enabled`   | `{ "filterId": number, "enabled": boolean }`              | Enables or disables one built-in or custom filter. `filterId` is a positive integer.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `adguard_add_custom_filter`    | `{ "url": string, "name"?: string, "trusted"?: boolean }` | Subscribes to and enables a custom filter. `url` must be `http` or `https` and at most 2048 characters. `name` defaults to `""` and is at most 256 characters. `trusted` defaults to `false`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `adguard_remove_custom_filter` | `{ "filterId": number }`                                  | Removes a custom filter. `filterId` must be an integer of at least 1000.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `adguard_get_user_rules`       | `{}`                                                      | Reads the user rules text and metadata.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `adguard_add_user_rules`       | `{ "rules": string[] }`                                   | Appends rules without duplicates. Each rule is a non-empty single line without CR or LF and at most 8192 characters. At most 200 rules per call. Uses [AdGuard filter rule syntax](https://raw.githubusercontent.com/AdguardTeam/KnowledgeBase/refs/heads/master/docs/general/ad-filtering/create-own-filters.md), [scriptlets reference](https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-scriptlets.md), [trusted scriptlets](https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-trusted-scriptlets.md), and the [scriptlets compatibility table](https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/compatibility-table.md). |
| `adguard_remove_user_rules`    | `{ "rules": string[] }`                                   | Removes exact matching rules. The same per-line and entry limits apply.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `adguard_set_user_rules`       | `{ "rules": string }`                                     | Replaces all user rules. Limit: 1,000,000 characters and 20,000 lines after newline normalization. Uses [AdGuard filter rule syntax](https://raw.githubusercontent.com/AdguardTeam/KnowledgeBase/refs/heads/master/docs/general/ad-filtering/create-own-filters.md), [scriptlets reference](https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-scriptlets.md), [trusted scriptlets](https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/about-trusted-scriptlets.md), and the [scriptlets compatibility table](https://raw.githubusercontent.com/AdguardTeam/Scriptlets/refs/heads/master/wiki/compatibility-table.md).                                               |
| `adguard_get_allowlist`        | `{}`                                                      | Reads the active allowlist or blocklist domains, depending on the extension mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `adguard_set_allowlist`        | `{ "domains": string[] }`                                 | Replaces the active allowlist or blocklist. At most 5000 domains, each at most 253 characters, non-empty, and without CR or LF. Normalized content must be at most 1,000,000 characters.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Mutation tools wait until the persisted extension storage matches the
requested change before they report success. If a mutation fails after
it was sent, the result is `[outcome_unknown]` and names the matching
read tool for reconciliation.

## Whitelisted settings

Whitelisted settings are the explicit allowlist of user-facing AdGuard
settings accepted by `adguard_get_settings` and `adguard_set_setting`.
Internal extension storage keys and unknown keys are rejected. Setting keys
are validated by type and allowed values:

- **Enum values**:
  - `appearance-theme`: `system`, `light`, `dark`
  - `filters-update-period`: `-1`, `0`, `3600000`, `21600000`,
    `43200000`, `86400000`, `172800000`
- **Non-negative finite numbers**:
  - `stealth-block-third-party-cookies-time`
  - `stealth-block-first-party-cookies-time`
- **Boolean values**:
  - `disable-show-page-statistic`, `detect-filters-disabled`,
    `safebrowsing-disabled`, `use-optimized-filters`,
    `hits-count-disabled`, `allow-anonymized-usage-data`,
    `context-menu-disabled`, `show-info-about-adguard-disabled`,
    `show-app-updated-disabled`, `hide-rate-block`,
    `user-rules-editor-wrap`, `user-filter-enabled`,
    `allowlist-enabled`, `default-allowlist-mode`,
    `stealth-disable-stealth-mode`, `stealth-hide-referrer`,
    `stealth-hide-search-queries`, `stealth-send-do-not-track`,
    `stealth-remove-x-client`, `stealth-block-fingerprinting`,
    `stealth-block-webrtc`, `stealth-block-third-party-cookies`,
    `stealth-block-first-party-cookies`

Refused setting keys are not accepted through `adguard_set_setting`:
`filters-state`, `filters-version`, `groups-state`, `filters-metadata`,
`filters-i18n-metadata`, `custom-filters`, `adguard-disabled`,
`allowlist-domains`, `block-list-domains`, and `preserve-log-enabled`.
Use the dedicated tools or internal state instead.

## Related documents

- [Error reference](errors.md)
- [README quick start](../../README.md#try-it-out)
- [QA fixtures](fixtures.md)
