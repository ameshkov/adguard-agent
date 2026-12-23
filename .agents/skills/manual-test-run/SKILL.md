---
name: manual-test-run
description: Run a set of manual Gherkin QA tests for the AdGuard Agent — build and start the Docker/fixture stack, execute the selected scenarios, verify each observable effect, and record pass/fail/skip verdicts with the manual test runner. Use when asked to run manual tests, execute a QA plan, run the recommended cases for a changeset, or produce a QA run report.
---

# Running Manual QA Tests

Workflow for running one or more Gherkin scenarios from the project's
manual QA plans against the project's QA stack, and recording the
verdicts in a run report.

## Assumed layout

The only artifacts this workflow relies on:

- `qa/features/` — Gherkin test plans (one file per area)
- `qa/scripts/bdd/` — the manual test runner and test-ID checker
- `qa/scripts/mcp-call.ts` — the stdio MCP helper used by scenarios
- `qa/scripts/fixture-server.ts` — the deterministic fixture server
- `qa/package.json` — exposes the `bdd:run`, `lint:gherkin`, and
  `mcp` scripts
- `docs/` — instructions: the test stack and how to start it
  (`guides/running-the-stack.md`), the runner commands
  (`guides/gherkin-runs.md`), and fixtures (`reference/fixtures.md`)

Everything else — what the QA environment is, how it is started, what
inputs the plans assume, how to inspect results — is project specific
and documented in `docs/`. Do not assume this is a server, a
specific runtime, or the host package manager.

## When this applies

- "Run the manual tests for this change"
- "Run the recommended cases" (a list chosen by
  `qa-test-planning`)
- "Execute `<feature>` / `<case-id>`"
- "Produce a QA run report"

## Source of truth: the QA docs

**Read the QA docs first — start at `docs/README.md` and the QA links in
the root `README.md`.**
`docs/explanation/qa-stack.md` describes what the QA stack is;
`docs/guides/running-the-stack.md` builds and starts it; the runner
and lint commands are in `docs/guides/gherkin-runs.md`; fixture
paths are in `docs/reference/fixtures.md`. Anything in this skill
that conflicts with the QA docs loses — the QA docs are updated with the
stack; this skill only describes the run workflow.

Wherever this skill shows a command, the QA docs name the exact
invocation. The root package scripts are `pnpm qa:run`,
`pnpm lint:gherkin`, `pnpm qa:fixtures`, and `pnpm qa:mcp` (the
`qa/package.json` scripts are also available through
`pnpm --filter @adguard-agent/qa`).

## Step 0 — Preflight: the environment is up and current

The plans are worthless against a stale or unprepared environment.
Check before executing anything:

1. **Build the current host and worker.** Run `pnpm build` and
   `node dist/cli.js prepare` from the repository root. The MCP helper
   starts `dist/cli.js`; an image built before the change under test
   tells you nothing about current code.
2. **Is Docker reachable?** Confirm `docker info` works and the worker
   image exists (`docker image inspect adguard-agent-browser:latest`).
   In a macOS sandbox VM the engine runs on the host; the runner bridges
   it, and `qa/scripts/mcp-call.ts` translates guest workspace mounts
   and bridges published worker ports automatically. Do not try to start
   a local engine inside the VM.
3. **Start the fixture server.** Run `pnpm qa:fixtures` in a separate
   terminal and confirm it answers, e.g.
   `curl -s http://localhost:8099/index.html`. Inside a sandbox VM it
   also starts a proxy container publishing host port 8099.
4. **Prepare the QA workspace.** The helper defaults to
   `qa/output/workspace` and creates it. Create
   `qa/output/workspace-other` when a scenario needs another workspace.
5. **Start clean.** Check that no managed container exists for the
   scenario session names you are about to use:
   `docker ps -q --filter label=adguard-agent.managed=true`.
6. **Fail fast on broken tooling.** If the image, Docker endpoint, or
   fixture server cannot be prepared, fix the cause first — do not start
   executing scenarios against an old setup.

## Step 1 — Pick and enumerate the cases

Enumerate the selected cases and the exact order the runner will walk
them:

```bash
pnpm qa:run --list                         # every scenario, every file
pnpm qa:run --feature adguard-control --list  # one feature file
pnpm qa:run --id @TC-ADGUARD-2             # one scenario id
```

Important: when you select a **feature file**, the runner walks
**every** scenario in that file in file order, expanding
`Scenario Outline` examples rows into one case per row (sharing the
ID). Your run must account for all of them — selected or not.

## Step 2 — Execute each scenario before recording

Scenarios are instructions a human tester carries out. Perform them
against the running stack; do not record a verdict you have not
verified.

Typical verification surfaces for this project (the QA docs document
the exact commands):

- **MCP tool results** — call tools with
  `pnpm qa:mcp -- --session <name> call <tool> '<json>'`. Check
  `isError` and the JSON text payload (`content[0].text`) for the
  expected fields and stable failure prefixes (`[invalid_input]`,
  `[docker_unavailable]`, `[session_config_mismatch]`,
  `[outcome_unknown]`, etc.).
- **Real page behavior** — navigate the session browser to the fixture
  server at `http://host.docker.internal:8099` and evaluate DOM markers
  such as `document.documentElement.dataset.fixtureAdLoaded` or
  `document.documentElement.dataset.builtinAdLoaded`. The `browser_evaluate`
  tool runs in an isolated world and cannot read page JavaScript globals.
  Remember each helper invocation exits its host but leaves the container
  and browser state running; the next invocation attaches to it.
- **Browser files and containment** — check screenshots and uploaded
  files in `qa/output/workspace`, and confirm paths outside `/work`
  fail with `File access denied` / `outside allowed roots` or a blocked
  file URL.
- **Container lifecycle** — inspect managed containers with
  `docker ps --filter label=adguard-agent.managed=true` and session
  labels. Verify host exit leaves exactly one container, `browser_close`
  removes it, and a new helper starts a new container ID.
- **CLI and persistence** — run `node dist/cli.js list`, `list --all`,
  `close`, `close-all`, and `delete-data` with the same workspace
  path. Persistent sessions keep state across close/restart via
  `--persistent` and the named data volume; temporary sessions start
  clean.
- **Docker validation errors** — use helper options such as
  `--image adguard-agent-missing-image:qa-manual` or an environment such
  as `DOCKER_HOST=tcp://127.0.0.1:2375` and verify the error prefix and
  that no container started.

If a scenario's steps do not match the current implementation (stale
plan), record it honestly — fail or skip with a note explaining the
drift — and report it, rather than passing it anyway. Fixing stale plans
is the job of the `qa-test-planning` workflow, not this one.

## Step 3 — Record verdicts with the runner

The runner is interactive: for each case it prints the steps, then
asks for a verdict and a description. Feed it one verdict line
(`p`/`f`/`s`, anything else counts as pass) and one description line
per case.

**Alignment is the #1 failure mode.** Because a feature-file run walks
all cases, build the input for **exactly** the cases the runner will
encounter, in file order, and never drop cases:

- Selected cases: real verdict + the verification you performed.
- Cases you did not select or could not run (not in the requested
  set): `s` (skip) with a one-line reason ("not part of the requested
  run").

Pipe the input into the runner, or answer interactively. Example for
one scenario:

```bash
printf 'p\nverified status and UI fixture blocking\n' | \
  pnpm qa:run --id @TC-ADGUARD-1 --run-id qa-2026-12-22-adguard-1
```

Use a stable run id (`--run-id`) so reports are findable and repeat
runs do not collide. Reports land in `qa/output/<run-id>/report.json`
and `report.md`, written progressively so an interrupted run keeps its
results.

## Step 4 — Verify the report

After the run, check the generated report:

- The summary counts the right number of cases for the selection
  (no dropped cases — a count that is short usually means the input
  ended early and the last cases were lost).
- The per-scenario statuses/notes align with the cases you meant to
  record (runner order = file order; check a couple of IDs, not just the
  summary).
- Every `fail`/`skip` carries a note a human can act on.

## Step 5 — Clean up temporary files

The run may create temporary files outside the run report: containers,
persistent volumes, workspace screenshots/uploads, fixture proxy
containers, and scratch directories.

- Close sessions with `browser_close` when possible, otherwise
  `node dist/cli.js close -s <name> --workspace <path>` or
  `close-all --workspace <path>`.
- Remove persistent profile volumes used by the run with
  `delete-data -s <name> --workspace <path>` after the container is
  closed.
- Remove workspace scratch files
  (`qa/output/workspace`, `qa/output/workspace-other`) after verifying
  and recording results, leaving the report under
  `qa/output/<run-id>/`.
- Stop the fixture server terminal with Ctrl+C; remove a stale proxy
  container with `docker rm -f` if one was left behind.
- Do not delete anything that is part of the run report or the
  environment's baseline — only scratch artifacts created by your run.
  Prefer `rm` on the exact scratch paths you created; do not sweep broad
  directories that could contain unrelated files.

## Pitfalls worth remembering

- **Stale environment** — a worker image or `dist/` built before the
  change under test is the most common cause of "everything fails".
  Rebuild both.
- **Session reuse leakage** — reusing a session name from a previous
  scenario carries over extension rules, settings, cookies, and
  protected state. Use a fresh session name per scenario.
- **Wrong persistence mode** — attaching without `--persistent` to a
  session started with it returns `[session_config_mismatch]`; close the
  session instead of forcing it.
- **Different workspace paths** — the host computes the container name
  and CLI scope from the canonical workspace path. Always pass the same
  workspace to the helper and CLI, and use the repo-local
  `qa/output/workspace` so Docker can bind-mount it.
- **Fixture reachability** — scenarios use
  `http://host.docker.internal:8099`, not `localhost:8099`. Keep
  `pnpm qa:fixtures` running; in a sandbox VM it serves via its proxy
  container, and the MCP helper bridges worker ports automatically.
- **Runner input truncation** — an extra or missing line shifts every
  verdict after it. Keep the case list authoritative (`--list`) and
  check alignment afterwards.
- **Built-in filter mapping** — `TC-ADGUARD-6` needs
  `--add-host doubleclick.net:host-gateway` at session start. Load the
  fixture page through `host.docker.internal:8099`. Use `doubleclick.net`
  only for the page's `gpt.js` request; filter 2 blocks it as a top-level
  page.

## Reference files

- `docs/` — the QA docs (overview, guides, reference)
- `docs/guides/gherkin-runs.md` — the runner and lint commands
- `docs/guides/running-the-stack.md` — build, start, CLI, cleanup
- `docs/reference/fixtures.md` — fixture paths and uploads
- `qa/features/` — Gherkin plans, one file per area
- `qa/scripts/bdd/` — the manual test runner and ID checker
- `qa/scripts/mcp-call.ts` — the MCP helper
- `qa/scripts/fixture-server.ts` — the fixture server
- `qa/package.json` — exposes `bdd:run`, `lint:gherkin`, and `mcp`
