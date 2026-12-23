# Gherkin runs

The manual test plans live as Gherkin feature files in `qa/features/`
— one file per area. They assume the running QA stack (see
[Running the stack](running-the-stack.md)): the built host CLI, the
worker image, and the fixture server at `http://host.docker.internal:8099`.

## Scope

The plans cover observable end-to-end behavior of the AdGuard Agent
server and its real worker container: the real Chromium browser, the
real bundled AdGuard Browser Extension, the real Docker lifecycle and
persistent profile volumes, the stdio MCP host boundary, and the CLI
session commands. They are integration plans, not a second unit-test
suite. Add a scenario only when the check needs the real stack.

Examples of behavior worth a manual plan:

- the extension blocks or allows a real fixture request after a rule,
  filter, protection, or allowlist change;
- persistence is observed across a `browser_close` and restart, and on
  a persistent profile volume;
- the host leaves the container running on exit and a second host
  attaches to the same container and state;
- Docker validation errors, session configuration mismatches, and
  workspace file boundaries;
- a real CLI invocation against live containers and volumes.

Do not add a scenario when automated tests in `test/unit/` or
`test/integration/` already assert the same behavior. If an automated
test covers the logic but the scenario checks the assembled behavior a
manual tester can observe, keep the scenario focused on that check.

Changes that only touch the QA tooling or fixtures (the runner, fixture
server, docs) do not need new scenarios unless they change what a
scenario observes (e.g. a fixture URL or tool output shape); update the
affected steps in the same change.

| Feature file                    | Group        | Covers                                                                                                                                    |
| ------------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `browser-tools.feature`         | `BROWSER`    | Lazy container start, tool catalog, hidden tool rejection, navigation/evaluation/screenshots, workspace file upload and containment       |
| `adguard-control.feature`       | `ADGUARD`    | Extension status, user rules, protection pause/resume, settings, custom and built-in filters, allowlist, invalid input, full reset        |
| `session-lifecycle.feature`     | `SESSION`    | Host exit and container reuse, `browser_close`, temporary vs persistent state, CLI list/close/close-all/delete-data, persistence mismatch |
| `validation-and-errors.feature` | `VALIDATION` | Missing image, tool discovery before image build, remote Docker endpoint rejection, invalid CLI options and workspace paths               |

## Test IDs

Every `Scenario` and `Scenario Outline` carries exactly one ID tag of
the form `@TC-<GROUP>-<case>`, where GROUP is a semantic uppercase
name for the test area (e.g. `@TC-ADGUARD-1`, `@TC-SESSION-3`). All
scenarios in one file share the same group, and IDs are unique across
the whole suite. `qa/scripts/bdd/check-gherkin-ids.ts` enforces
exactly-one-ID, per-file group consistency, and uniqueness; it is part
of `pnpm lint:gherkin`.

## Linting

From the repository root:

```bash
pnpm lint:gherkin
```

This runs the ID check plus `gherkin-lint` over `qa/features/` using
`qa/.gherkin-lintrc`. `pnpm check` also runs it through `pnpm lint`.

The same scripts are available inside the QA workspace as
`pnpm --filter @adguard-agent/qa lint:gherkin` and
`pnpm --filter @adguard-agent/qa bdd:run`.

## Running

From the repository root:

```bash
pnpm qa:run                         # interactive: walk every scenario
pnpm qa:run --list                  # print all scenario IDs and titles
pnpm qa:run --feature adguard       # only files matching that name
pnpm qa:run --id @TC-ADGUARD-2      # only that scenario ID
pnpm qa:run --auto-pass             # non-interactive: mark everything as passed
pnpm qa:run --run-id <id>           # fixed run id instead of a timestamp
```

The runner prints each scenario and its steps, then accepts
`p`/`f`/`s` for pass / fail / skip. `q` or `quit` quits; pressing Enter
also quits without recording a verdict. Other unrecognized non-empty
answers count as pass. After the verdict it asks for a **description** of
what was done or observed; the description is stored in the report
together with the verdict. `--auto-pass` skips both prompts and records
empty descriptions.

Each run gets a unique run id: a local timestamp
(`2026-12-22T12-34-56`, with a numeric suffix when the directory
already exists) or `--run-id <id>`. Reports are written to
`qa/output/<run-id>/report.json` and `qa/output/<run-id>/report.md`
progressively, so an interrupted run keeps its results. The markdown
report contains the run id, a summary table, and per-scenario details
with status and notes.

## Running scenarios safely

- Use a fresh session name for each scenario (the plans name them
  `qa-browser-N`, `qa-adguard-N`, `qa-session-N`,
  `qa-validation-N`). Start from no managed container for that session.
- Give the helper the same workspace the scenario expects; scenarios
  use `qa/output/workspace`, and `TC-SESSION-5`/`TC-SESSION-6` also
  use `qa/output/workspace-other`. Create alternate workspaces with
  `mkdir -p`.
- Use `--persistent` only for scenarios that ask for a persistent
  session; remove its data with CLI `delete-data` after closing.
- Clean up all sessions after a run with `browser_close`, CLI
  `close`/`close-all`, and `delete-data`, then remove workspace
  scratch files as described in
  [Running the stack](running-the-stack.md#cleaning-up).
- If a scenario's steps do not match the current implementation, fail
  or skip it with a note explaining the drift; do not record a pass
  without verifying. Updating stale plans belongs to
  `qa-test-planning`.
