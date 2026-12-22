@validation-and-errors
Feature: Host validation and Docker error handling
  The host CLI validates its options and workspace before touching Docker,
  and Docker or worker configuration failures return stable error prefixes
  without starting or removing containers.

Background:
  Given the QA stack is running
  And the QA workspace is `qa/output/workspace`

@TC-VALIDATION-1
Scenario: A missing worker image fails with docker_unavailable and build guidance
  Given no managed container exists for session "qa-validation-1"
  When I run the QA MCP helper for session "qa-validation-1" with image `adguard-agent-missing-image:qa-manual` and `adguard_status` with `{}`
  Then the result is an error with `isError: true`
  And the text starts with `[docker_unavailable]`
  And the text names `adguard-agent-missing-image:qa-manual`
  And the text contains `npx adguard-agent prepare --image adguard-agent-missing-image:qa-manual`
  And no managed container was started for session "qa-validation-1"

@TC-VALIDATION-4
Scenario: Tool discovery works before the worker image is built and the first tool call fails with build guidance
  Given no managed container exists for session "qa-validation-4"
  When I run the QA MCP helper for session "qa-validation-4" with image `adguard-agent-missing-image:qa-manual` and `tools`
  Then the output contains `browser_navigate`, `browser_evaluate`, and `browser_take_screenshot`
  And the output contains all fifteen `adguard_*` tool names
  And the output does not contain `browser_run_code_unsafe` or any name starting with `webmcp_`
  And no managed container was started for session "qa-validation-4"
  When I run the QA MCP helper for session "qa-validation-4" with image `adguard-agent-missing-image:qa-manual` and `adguard_status` with `{}`
  Then the result is an error with `isError: true`
  And the text starts with `[docker_unavailable]`
  And the text names `adguard-agent-missing-image:qa-manual`
  And the text contains `npx adguard-agent prepare --image adguard-agent-missing-image:qa-manual`
  And no managed container was started for session "qa-validation-4"

@TC-VALIDATION-2
Scenario: A remote Docker endpoint is rejected before any Docker work
  Given no managed container exists for session "qa-validation-2"
  When I run the QA MCP helper for session "qa-validation-2" with environment `DOCKER_HOST=tcp://127.0.0.1:2375` and `adguard_status` with `{}`
  Then the result is an error with text starting `[docker_unavailable]`
  And the text contains `Unsupported Docker endpoint "tcp://127.0.0.1:2375"`
  And the text contains `local Unix socket Docker endpoint`
  And no managed container was started for session "qa-validation-2"

@TC-VALIDATION-3
Scenario: Invalid CLI options and workspace paths fail with actionable messages
  Given no managed container exists for session "qa-validation-3"
  When I run CLI `--help`
  Then the CLI exits with code 0 and stdout lists `adguard-agent [options]`, `list`, `close`, `close-all`, and `delete-data`
  When I run CLI with `--session` set to `bad/name`
  Then the CLI exits with a non-zero code and stderr contains `Invalid session name`
  When I run CLI `list --workspace qa/output/no-such-workspace`
  Then the CLI exits with a non-zero code and stderr contains `Workspace directory does not exist or is not accessible`
  When I run CLI `list --persistent` for the QA workspace
  Then the CLI exits with a non-zero code and stderr contains `Option --persistent is not applicable to list`
  When I run CLI `close --add-host example.com:127.0.0.1` for the QA workspace
  Then the CLI exits with a non-zero code and stderr contains `Option --add-host is not applicable to close`
  When I run CLI with `--add-host` set to `bad host:127.0.0.1`
  Then the CLI exits with a non-zero code and stderr contains `Invalid --add-host entry`
  And no managed container was started for session "qa-validation-3"
