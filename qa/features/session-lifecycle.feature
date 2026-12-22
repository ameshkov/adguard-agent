@session-lifecycle
Feature: Session lifecycle, reuse, persistence, and CLI management
  The host starts session containers lazily and leaves them running when an MCP
  client exits. CLI commands list, close, and clean up containers and persistent
  profile volumes in the QA workspace.

Background:
  Given the QA stack is running
  And the QA workspace is `qa/output/workspace`

@TC-SESSION-1
Scenario: Host exit leaves the container running and a new host attaches to the same state
  Given no managed container exists for session "qa-session-1"
  When I run the QA MCP helper for session "qa-session-1" with `adguard_add_user_rules` and `{"rules":["||preserved.example^"]}`
  Then the result reports `added` containing `||preserved.example^` and `persisted: true`
  When I run the QA MCP helper for session "qa-session-1" with `browser_navigate` and `{"url":"http://host.docker.internal:8099/index.html"}`
  Then the navigation result is not an error
  And I record the running managed container ID for session "qa-session-1"
  When the helper has exited and I run a new helper for session "qa-session-1" with `adguard_get_user_rules` and `{}`
  Then the result contains `||preserved.example^`
  When I run the QA MCP helper for session "qa-session-1" with `browser_evaluate` and `{"function":"() => window.location.href","format":"json"}`
  Then the evaluation output contains `http://host.docker.internal:8099/index.html`
  And the running managed container ID for session "qa-session-1" is unchanged

@TC-SESSION-2
Scenario: browser_close stops the container and the next host starts a new one
  Given no managed container exists for session "qa-session-2"
  When I run the QA MCP helper for session "qa-session-2" with `browser_navigate` and `{"url":"http://host.docker.internal:8099/index.html"}`
  Then a managed container is running for session "qa-session-2"
  And I record the running managed container ID for session "qa-session-2"
  When I run the QA MCP helper for session "qa-session-2" with `browser_close` and `{}`
  Then the result is not an error
  And no managed container exists for session "qa-session-2" within 30 seconds
  When I run the QA MCP helper for session "qa-session-2" with `adguard_status` and `{}`
  Then a new managed container is running for session "qa-session-2" with a different container ID

@TC-SESSION-3
Scenario: A temporary session starts clean after close and restart
  Given no managed container exists for session "qa-session-3"
  When I run the QA MCP helper for session "qa-session-3" with `adguard_add_user_rules` and `{"rules":["||temporary.example^"]}`
  Then the result reports `persisted: true`
  When I run the QA MCP helper for session "qa-session-3" with `adguard_set_setting` and `{"key":"disable-show-page-statistic","value":true}`
  Then the result reports `persisted: true`
  When I run the QA MCP helper for session "qa-session-3" with `browser_close` and `{}`
  Then no managed container exists for session "qa-session-3" within 30 seconds
  When I run the QA MCP helper for session "qa-session-3" with `adguard_get_user_rules` and `{}`
  Then the result reports an empty `rules` string and an empty `lines` array
  When I run the QA MCP helper for session "qa-session-3" with `adguard_get_settings` and `{"keys":["disable-show-page-statistic"]}`
  Then `disable-show-page-statistic` is `false`

@TC-SESSION-4
Scenario: A persistent session restores AdGuard state after close and restart
  Given no managed container exists for session "qa-session-4"
  When I run the QA MCP helper for persistent session "qa-session-4" with `adguard_add_user_rules` and `{"rules":["||persistent.example^"]}`
  Then the result reports `persisted: true`
  When I run the QA MCP helper for persistent session "qa-session-4" with `adguard_set_setting` and `{"key":"disable-show-page-statistic","value":true}`
  Then the result reports `persisted: true`
  When I run the QA MCP helper for persistent session "qa-session-4" with `browser_close` and `{}`
  Then no managed container exists for session "qa-session-4" within 30 seconds
  When I run the QA MCP helper for persistent session "qa-session-4" with `adguard_get_user_rules` and `{}`
  Then the result contains `||persistent.example^`
  When I run the QA MCP helper for persistent session "qa-session-4" with `adguard_get_settings` and `{"keys":["disable-show-page-statistic"]}`
  Then `disable-show-page-statistic` is `true`
  When I run the QA MCP helper for persistent session "qa-session-4" with `browser_close` and `{}`
  Then no managed container exists for session "qa-session-4" within 30 seconds
  When I run CLI `delete-data -s qa-session-4` for the QA workspace
  Then the CLI exits with code 0 and stdout reports `Removed data volume adguard-agent-data-`

@TC-SESSION-5
Scenario: CLI list scopes to the workspace and list --all includes other workspaces
  Given no managed container exists for sessions "qa-session-5a", "qa-session-5b", and "qa-session-5-other"
  When I run the QA MCP helper for session "qa-session-5a" with `adguard_status` and `{}`
  And I run the QA MCP helper for persistent session "qa-session-5b" with `adguard_status` and `{}`
  And I run the QA MCP helper in workspace `qa/output/workspace-other` for session "qa-session-5-other" with `adguard_status` and `{}`
  Then I run CLI `list` for the QA workspace
  And the CLI exits with code 0 with empty stderr
  And the output contains a tab-separated row for `qa-session-5a` with state `running`, image `adguard-agent-browser:latest`, and persistence `temporary`
  And the output contains a tab-separated row for `qa-session-5b` with state `running`, image `adguard-agent-browser:latest`, and persistence `persistent`
  And the output does not contain `qa-session-5-other`
  When I run CLI `list --all` for the QA workspace
  Then the output contains a tab-separated row for `qa-session-5-other` with state `running`, image `adguard-agent-browser:latest`, and persistence `temporary`
  And the session names in the output are sorted alphabetically

@TC-SESSION-6
Scenario: CLI close, close-all, and a missing-session close error
  Given no managed container exists for sessions "qa-session-6a", "qa-session-6b", and "qa-session-6-other"
  When I run the QA MCP helper for session "qa-session-6a" with `adguard_status` and `{}`
  And I run the QA MCP helper for session "qa-session-6b" with `adguard_status` and `{}`
  And I run the QA MCP helper in workspace `qa/output/workspace-other` for session "qa-session-6-other" with `adguard_status` and `{}`
  Then I run CLI `close -s qa-session-6a` for the QA workspace
  And the CLI exits with code 0
  And no managed container exists for session "qa-session-6a" within 30 seconds
  When I run CLI `close -s qa-session-6a` for the QA workspace again
  Then the CLI exits with a non-zero code and stderr mentions `qa-session-6a` and `not running`
  When I run CLI `close-all` for the QA workspace
  Then the CLI exits with code 0
  And no managed container exists for session "qa-session-6b" within 30 seconds
  And the container for session "qa-session-6-other" is still running

@TC-SESSION-7
Scenario: delete-data refuses a running persistent session and removes the volume after close
  Given no managed container exists for session "qa-session-7"
  When I run the QA MCP helper for persistent session "qa-session-7" with `adguard_status` and `{}`
  Then a managed container is running for session "qa-session-7"
  When I run CLI `delete-data -s qa-session-7` for the QA workspace
  Then the CLI exits with a non-zero code and stderr says the session is running and mentions `close`
  And the container for session "qa-session-7" is still running
  When I run CLI `close -s qa-session-7` for the QA workspace
  Then the CLI exits with code 0
  When I run CLI `delete-data -s qa-session-7` for the QA workspace
  Then the CLI exits with code 0 and stdout reports `Removed data volume adguard-agent-data-`
  When I run CLI `delete-data -s qa-session-7` for the QA workspace again
  Then the CLI exits with code 0 and stdout reports `No data volume exists`

@TC-SESSION-8
Scenario: A persistence mode mismatch is rejected without touching the running session
  Given no managed container exists for session "qa-session-8"
  When I run the QA MCP helper for persistent session "qa-session-8" with `adguard_status` and `{}`
  Then a managed container is running for session "qa-session-8"
  And I record its container ID
  When I run the QA MCP helper for non-persistent session "qa-session-8" with `adguard_status` and `{}`
  Then the result is an error with text starting `[session_config_mismatch]`
  And the text names `adguard-agent close -s qa-session-8`
  And the running managed container ID for session "qa-session-8" is unchanged
