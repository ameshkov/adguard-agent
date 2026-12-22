---
name: qa-test-planning
description: Analyze a changeset (commit, branch, or feature) against the AdGuard MCP server's manual Gherkin QA plans, map its behaviors to existing test cases, add or update scenarios for missing coverage, and select a curated list of test cases to run in a manual QA session. Use when asked to check QA coverage for a commit or branch, update feature files, add scenarios, or pick which test cases to run to validate a change.
---

# QA Test Planning for Changesets

Workflow for a project with manual QA plans: take a code change,
figure out what the existing feature files already cover, close the
important gaps, and hand back a prioritized list of test cases for
the manual run.

## Assumed layout

The only artifacts this workflow relies on:

- `qa/features/` — Gherkin test plans (one file per area)
- `qa/scripts/bdd/` — the manual test runner and test-ID checker
- `qa/scripts/mcp-call.ts` — the MCP helper the scenarios use
- `qa/scripts/fixture-server.ts` — the deterministic fixture server
- `qa/package.json` — exposes the `bdd:run`, `lint:gherkin`, and
  `mcp` scripts
- `docs/qa/` — instructions: the QA stack, how to start it, and the
  inputs the plans assume (listed under "QA Stack" in the root
  `README.md`; runner commands are in
  `docs/qa/guides/gherkin-runs.md`; fixtures are in
  `docs/qa/reference/fixtures.md`)

Everything else is project specific and documented in `docs/qa/`.
Do not assume this is a server, a specific runtime, or the host package
manager. The root scripts `pnpm qa:run`, `pnpm lint:gherkin`, and
`pnpm qa:mcp` are normally run from the repository root; the
`qa/package.json` scripts are also available through
`pnpm --filter @adguard-mcp/qa`.

## When this applies

- "Check QA coverage for a commit / branch / feature"
- "Update or add test cases"
- "Select test cases to run to validate this change"
- "What could this change have broken?"

## Scope — when coverage is needed

Plans exist to validate the project's shipped functionality. A
changeset needs new or updated scenarios only when it changes behavior
users or operators observe — MCP tools and their output, browser
behavior, the extension state, session lifecycle, CLI commands,
persistent profiles, and validation/error messages.

Changes to supporting tooling do not need Gherkin coverage:

- test infrastructure itself (the Gherkin runner, MCP helper, fixture
  server, fixtures, integration harness, CI setup)
- unit tests, mocks, or build scripts
- internal refactors with no observable behavior change

Still keep existing plans honest: if a tooling change alters what a
scenario observes (different fixture paths, changed output fields,
changed cleanup behavior), update the affected steps in the same change.

## Step 1 — Understand the changeset

Do not trust the commit message alone; read the actual diff.

```bash
git show --stat <commit>
git show <commit> -- <path>         # per-file
git log <base>..<branch> --oneline   # a branch's commits
git diff <base>...<branch> --stat    # full branch diff
```

For each touched file, note what behavior it changes and which
consumers it feeds. Pay special attention to edits in shared or
chained code paths — a small change in a widely used module affects
every caller, not just the feature it was made for. Relevant areas in
this repository include `src/host/` (session discovery, Docker,
server boundary), `src/worker/` (browser, extension bridge, AdGuard
tool handlers, durability), `src/cli.ts` and `src/shared/types.ts`,
and `Dockerfile`/extension packaging. Those are the regression
candidates.

## Step 2 — Build the coverage matrix

Map every behavior from the changeset to an existing test case:

- Read the relevant feature files in `qa/features/` and the baseline
  inputs the plans assume (both described in the QA docs). The current
  plans cover `browser-tools.feature` (`BROWSER`),
  `adguard-control.feature` (`ADGUARD`),
  `session-lifecycle.feature` (`SESSION`), and
  `validation-and-errors.feature` (`VALIDATION`).
- Bullet per behavior: "Behavior — covered by / not covered".
- Check what automated tests in `test/unit/` and
  `test/integration/` already assert; only add a manual scenario when
  the end-to-end check needs the real Docker/Chromium/extension stack or
  adds a distinct observable combination.
- Plans are often written right after the feature, so coverage may
  already be close to complete. Verify rather than assume.

Common gap classes, in order of likelihood:

- **Combination gaps**: each path is tested alone but the interaction is
  not (e.g. a new mutation combined with buggy state, protection pause,
  persistence across close/restart, two hosts, or a CLI close).
- **Entry-point gaps**: the feature is tested through MCP tools but not
  the CLI (or vice versa), or only in a temporary session and not in a
  persistent one. Only add these when the entry points differ.
- **Stale wording**: a scenario title or step that no longer matches
  the behavior it exercises (changed JSON fields, fixture path, error
  prefix, or command name). Fix the wording, don't leave drift.
- **Config/validation edge cases**: missing validation branches
  (invalid input, refused settings, missing image, remote Docker
  endpoint, invalid CLI flags, workspace confinement). Check what
  existing scenarios already cover before adding.

## Step 3 — Add / update scenarios

Follow the file's existing style; steps are written as instructions
a human tester carries out against the test stack.

- One ID tag per scenario, following the suite's ID convention
  (enforced by `qa/scripts/bdd/check-gherkin-ids.ts`; group prefix
  per file, case number in sequence, unique across the suite). Current
  groups: `BROWSER`, `ADGUARD`, `SESSION`, `VALIDATION`.
- Verify effects the way the plans already do — MCP tool result JSON
  and stable failure prefixes, real page flags and blocking,
  container IDs and counts, CLI exit codes and output, persistent
  volumes, workspace files.
- Use concrete command options where the helper behavior matters:
  `--session`, `--workspace`, `--persistent`, `--image`,
  `--add-host`, and environment `DOCKER_HOST`.
- Use `Scenario Outline` + `Examples:` for table-driven variants
  (each examples row is executed as a separate case by the runner,
  sharing the ID).
- Before adding a scenario, confirm the behavior is real in the
  implementation and, where possible, against the running stack, so the
  manual tester is not asked to verify something the system does not do.
- If the fixture needs a new page, script, or filter list, add it under
  `qa/fixtures/`, serve it through `qa/scripts/fixture-server.ts`, and
  document it in `docs/qa/reference/fixtures.md`.

## Step 4 — Verify

The ID convention and Gherkin syntax are enforced automatically by the
QA package's `lint:gherkin` script (which runs the check script in
`qa/scripts/bdd/` plus `gherkin-lint`). Invoke it as
`docs/qa/guides/gherkin-runs.md` documents — normally from the
repository root with `pnpm lint:gherkin`. It is also part of
`pnpm check`.

Do not weaken existing scenarios to make a new one fit — keep the plan
honest. If the environment itself changed (new helper option, fixture
path, script, build step), update the QA docs (`docs/qa/`) in the same
change and keep the root README's QA Stack link/handoff in sync.

## Step 5 — Select cases for the manual run

Return two groups, each a flat list of case IDs with a one-line
rationale per entry:

- **A — new functionality**: every case that exercises the feature
  itself (its behavior, validation, persistence, CLI/container effects,
  and any newly added combination cases). These must all pass.
- **B — potentially broken**: cases covering shared code paths the
  changeset touched — mainline happy paths of each entry point,
  error/retry paths, persistence, container lifecycle, and workspace
  confinement. Pick representative cases; no need to run the whole
  suite, but cover each changed layer at least once.

Order Phase A first, then Phase B. Mention the runner usage:

```bash
pnpm qa:run --list                    # enumerate cases
pnpm qa:run --feature adguard-control # one feature file
pnpm qa:run --id @TC-ADGUARD-2        # one case
pnpm qa:run --auto-pass --run-id <id> # record-only run
```

The runner is interactive — the tester marks each case pass/fail/skip
and records a free-text description; reports land in
`qa/output/<run-id>/` (`report.json` and `report.md`). Before running
selected cases, build the current code and worker image and start the
fixture server as described in `docs/qa/guides/running-the-stack.md`.

## Reference files

- `qa/features/` — Gherkin plans, one file per area
- `qa/scripts/bdd/` — the manual test runner and ID check script
- `qa/scripts/mcp-call.ts` — MCP helper for manual scenarios
- `qa/scripts/fixture-server.ts` — deterministic fixture server
- `qa/package.json` — exposes `bdd:run`, `lint:gherkin`, and `mcp`
- `docs/qa/` — instructions, must stay in sync with the environment
