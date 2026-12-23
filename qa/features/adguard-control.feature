@adguard-control
Feature: AdGuard extension control
  The AdGuard tools read and change the live browser extension inside the
  session container and verify durable persistence before returning.

Background:
  Given the QA stack is running
  And the QA workspace is empty
  And the QA fixture server is running at http://host.docker.internal:8099

@TC-ADGUARD-1
Scenario: Fresh session reports ready extension status
  Given a fresh temporary session
  When I call `adguard_status` with `{}`
  Then the result is not an error
  And the JSON reports `ready: true`, a non-empty `version`, `protectionEnabled: true`
  And `enabledFilters` is positive, `customFilters` is 0, `userRulesCount` is 0, `allowlistCount` is 0, and `rulesCount` is positive

@TC-ADGUARD-2
Scenario: User rule blocks the fixture script and removal restores it
  Given a fresh temporary session
  When I navigate to `http://host.docker.internal:8099/ad-fixture.html?run=before`
  And I evaluate `() => Boolean(document.documentElement.dataset.fixtureAdLoaded)`
  Then the evaluation returns `true`
  When I call `adguard_add_user_rules` with `{"rules":["||host.docker.internal^$script"]}`
  Then the result reports `added` containing `||host.docker.internal^$script`, an empty `skipped`, `persisted: true`, and `applied: "confirmed"`
  When I navigate to `http://host.docker.internal:8099/ad-fixture.html?run=blocked`
  And I evaluate `() => Boolean(document.documentElement.dataset.fixtureAdLoaded)`
  Then the evaluation returns `false`
  When I call `adguard_remove_user_rules` with `{"rules":["||host.docker.internal^$script"]}`
  Then the result reports `removed` containing the rule, an empty `notFound`, `persisted: true`, and `applied: "confirmed"`
  When I navigate to `http://host.docker.internal:8099/ad-fixture.html?run=removed`
  And I evaluate `() => Boolean(document.documentElement.dataset.fixtureAdLoaded)`
  Then the evaluation returns `true`

@TC-ADGUARD-3
Scenario: Protection pause and resume change blocking behavior
  Given a fresh temporary session with the user rule `||host.docker.internal^$script` blocking the fixture script
  When I call `adguard_set_protection` with `{"enabled":false}`
  Then the result reports `protectionEnabled: false`, `persisted: true`, `applied: "unverified"`, and a note that AdGuard reloads the active tab
  When I navigate to `http://host.docker.internal:8099/ad-fixture.html?run=paused`
  And I evaluate `() => Boolean(document.documentElement.dataset.fixtureAdLoaded)`
  Then the evaluation returns `true`
  When I call `adguard_set_protection` with `{"enabled":true}`
  Then the result reports `protectionEnabled: true`, `persisted: true`, and `applied: "unverified"`
  When I navigate to `http://host.docker.internal:8099/ad-fixture.html?run=resumed`
  And I evaluate `() => Boolean(document.documentElement.dataset.fixtureAdLoaded)`
  Then the evaluation returns `false`

@TC-ADGUARD-4
Scenario: Settings accept whitelisted keys and reject refused keys and wrong values
  Given a fresh temporary session
  When I call `adguard_set_setting` with `{"key":"appearance-theme","value":"dark"}`
  Then the result reports `persisted: true` and `applied: "unverified"`
  When I call `adguard_get_settings` with `{"keys":["appearance-theme"]}`
  Then the result contains only `appearance-theme` with value `dark`
  When I call `adguard_set_setting` with `{"key":"filters-state","value":"[]"}`
  Then the result is an error with text starting `[invalid_input]`
  When I call `adguard_set_setting` with `{"key":"appearance-theme","value":"blue"}`
  Then the result is an error with text starting `[invalid_input]`
  When I call `adguard_get_settings` with `{"keys":["appearance-theme"]}`
  Then `appearance-theme` is still `dark`
  When I call `adguard_set_setting` with `{"key":"appearance-theme","value":"system"}`
  Then `adguard_get_settings` reports `appearance-theme` as `system`

@TC-ADGUARD-5
Scenario: Custom filter add, duplicate refusal, blocking, and removal
  Given a fresh temporary session
  When I call `adguard_add_custom_filter` with `{"url":"http://host.docker.internal:8099/filters/block-ad.txt","name":"QA block script","trusted":false}`
  Then the result reports a `filterId` of at least 1000, `name: "QA block script"`, the submitted URL, `trusted: false`, `enabled: true`, `persisted: true`, and `applied: "confirmed"`
  When I call `adguard_get_filters` with `{"includeDisabled":true}`
  Then the result contains a custom filter with that id and URL
  When I navigate to `http://host.docker.internal:8099/ad-fixture.html?run=custom-filter`
  And I evaluate `() => Boolean(document.documentElement.dataset.fixtureAdLoaded)`
  Then the evaluation returns `false`
  When I call `adguard_add_custom_filter` with the same URL again
  Then the result is an error with text starting `[conflict]` and mentions the existing filter id
  When I call `adguard_remove_custom_filter` with `{"filterId":<filterId>}`
  Then the result reports `removed: true`, `persisted: true`, and `applied: "confirmed"`
  When I call `adguard_get_filters` with `{"includeDisabled":true}`
  Then the custom filter is absent
  When I navigate to `http://host.docker.internal:8099/ad-fixture.html?run=removed-filter`
  And I evaluate `() => Boolean(document.documentElement.dataset.fixtureAdLoaded)`
  Then the evaluation returns `true`

@TC-ADGUARD-6
Scenario: Built-in filter disable and enable change real blocking
  Given a fresh temporary session started with `--add-host doubleclick.net:host-gateway`
  When I navigate to `http://host.docker.internal:8099/builtin-ad-fixture.html?run=before`
  And I evaluate `() => Boolean(document.documentElement.dataset.builtinAdLoaded)`
  Then the evaluation returns `false`
  When I call `adguard_set_filter_enabled` with `{"filterId":2,"enabled":false}`
  Then the result reports `filterId: 2`, `enabled: false`, and `persisted: true`
  When I navigate to `http://host.docker.internal:8099/builtin-ad-fixture.html?run=disabled`
  And I evaluate `() => Boolean(document.documentElement.dataset.builtinAdLoaded)`
  Then the evaluation returns `true`
  When I call `adguard_set_filter_enabled` with `{"filterId":2,"enabled":true}`
  Then the result reports `filterId: 2`, `enabled: true`, `persisted: true`, and `applied: "confirmed"`
  When I navigate to `http://host.docker.internal:8099/builtin-ad-fixture.html?run=enabled`
  And I evaluate `() => Boolean(document.documentElement.dataset.builtinAdLoaded)`
  Then the evaluation returns `false`

@TC-ADGUARD-7
Scenario: Allowlist overrides blocking and replacement restores it
  Given a fresh temporary session with the user rule `||host.docker.internal^$script` blocking the fixture script
  When I call `adguard_set_allowlist` with `{"domains":["host.docker.internal"]}`
  Then the result reports `mode: "allowlist"`, a normalized domain `host.docker.internal`, `persisted: true`, and `applied: "confirmed"`
  When I navigate to `http://host.docker.internal:8099/ad-fixture.html?run=allowed`
  And I evaluate `() => Boolean(document.documentElement.dataset.fixtureAdLoaded)`
  Then the evaluation returns `true`
  When I call `adguard_set_allowlist` with `{"domains":["example.com"]}`
  Then the result reports `mode: "allowlist"` and a normalized domain `example.com`
  When I navigate to `http://host.docker.internal:8099/ad-fixture.html?run=not-allowed`
  And I evaluate `() => Boolean(document.documentElement.dataset.fixtureAdLoaded)`
  Then the evaluation returns `false`
  When I call `adguard_get_allowlist` with `{}`
  Then the result reports `mode: "allowlist"` and domains containing only `example.com`

@TC-ADGUARD-8
Scenario: Invalid AdGuard inputs are rejected without changing state
  Given a fresh temporary session
  When I call `adguard_add_custom_filter` with `{"url":"ftp://example.com/filter.txt"}`
  Then the result is an error with text starting `[invalid_input]`
  When I call `adguard_add_user_rules` with `{"rules":["||example.com^","||example.org^\n||example.net^"]}`
  Then the result is an error with text starting `[invalid_input]`
  When I call `adguard_set_allowlist` with `{"domains":["   "]}`
  Then the result is an error with text starting `[invalid_input]`
  When I call `adguard_get_settings` with `{"keys":["unknown-setting"]}`
  Then the result is an error with text starting `[invalid_input]`
  And `adguard_status` still reports `customFilters: 0`, `userRulesCount: 0`, and `allowlistCount: 0`

@TC-ADGUARD-9
Scenario: Full reset restores the extension to defaults
  Given a fresh temporary session with `appearance-theme` set to `dark`, `disable-show-page-statistic` set to `true`, one user rule, one allowlist domain, one custom filter, and protection paused
  When I call `adguard_reset_extension` with `{}`
  Then the result reports `reset: true`, `persisted: true`, and `applied: "confirmed"`
  When I call `adguard_status` with `{}`
  Then the JSON reports `protectionEnabled: true`, `customFilters: 0`, `userRulesCount: 0`, and `allowlistCount: 0`
  When I call `adguard_get_settings` with `{"keys":["appearance-theme"]}`
  Then `appearance-theme` is `system`
  When I call `adguard_get_user_rules` with `{}`
  Then `rules` is empty and `lines` is empty
  When I call `adguard_get_allowlist` with `{}`
  Then `mode` is `allowlist` and `domains` is empty
  When I call `adguard_get_filters` with `{"includeDisabled":true}`
  Then no custom filter remains
  When I navigate to `http://host.docker.internal:8099/ad-fixture.html?run=reset`
  And I evaluate `() => Boolean(document.documentElement.dataset.fixtureAdLoaded)`
  Then the evaluation returns `true`
