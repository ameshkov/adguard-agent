# Agent Guidelines

These rules apply to coding agents working in this repository. Project
documentation lives in `docs/` and follows Diátaxis. Do NOT add project
documentation to this file.

## Table of Contents

- [Contribution Instructions](#contribution-instructions)
- [Code Guidelines](#code-guidelines)
  - [System Design](#system-design)
  - [Architecture](#architecture)
  - [Code Quality](#code-quality)
  - [Testing](#testing)
  - [Dependency Management](#dependency-management)
  - [Configuration & Documentation](#configuration--documentation)
  - [Other](#other)

## Contribution Instructions

- You MUST verify every change with the linter, formatter, and TypeScript
  compiler.

  Use the following commands:
  - `pnpm typecheck` to check for TypeScript type errors
  - `pnpm lint` to run oxlint, Knip unused-code analysis, and Gherkin lint
  - `pnpm lint:fix` to fix linting issues that can be fixed automatically
  - `pnpm format:check` to check Prettier formatting
  - `pnpm exec prettier --write .` to fix formatting issues

- You MUST update `CHANGELOG.md` under `## [Unreleased]` for every
  observable change — something a user of the project can notice, not just an
  internal edit such as formatting, lint, or tests — as part of the same
  change.

- You MUST update the unit tests for changed code.

- You MUST run `pnpm check` and make all checks pass before you finish.
  Run `pnpm test:integration` when a change touches the host, worker,
  Dockerfile, extension integration, Docker lifecycle, or CLI session
  behavior.

- You MUST update the affected Diátaxis documents in `docs/` when behavior,
  commands, configuration, security guarantees, fixtures, or the QA stack
  changes. Update the matching document type:
  - README quick start for first-run instructions
  - guide for task steps
  - reference for exact facts and options
  - explanation for design and behavior rationale

- You MUST update `docs/reference/repository-layout.md` when directories,
  modules, or entry points change.

- If a prompt asks for a refactoring or improvement, check if the resulting
  rule belongs in the relevant Code Guidelines section of this file, and
  add it there when it does.

- After completing a task, you MUST verify that the code you wrote follows
  the Code Guidelines in this file.

- You MUST keep the manual QA plans in `qa/features/` in sync with
  observable behavior. Read `.agents/skills/qa-test-planning/SKILL.md` when
  a changeset needs QA coverage or test-case selection, and
  `.agents/skills/manual-test-run/SKILL.md` when you execute manual tests.

- Do NOT modify linter, formatter, or TypeScript configuration files to
  hide a finding. Fix the source code instead.

## Code Guidelines

### System Design

- **One worker session per workspace and session name**: deterministic
  container names and `adguard-agent.*` labels identify managed containers.
  Inspect labels and image identity before reuse or removal, and reject
  unrelated or mismatched containers with `[conflict]` or
  `[session_config_mismatch]`.
- **Lazy start and explicit close**: do not create a container before the
  first tools request. Host exit leaves the container running by design.
  Only `browser_close` or CLI `close`/`close-all` stops and removes it.
- **Shared Chromium context**: each worker keeps one Chromium context and
  one loaded AdGuard extension. Browser and AdGuard calls MUST serialize
  through the worker `SerialQueue`. Do not add parallel browser actions
  inside one session.
- **Persistent state is explicit**: temporary sessions use a clean profile.
  Persistent sessions mount the named Docker volume at `/data` and write
  profile metadata atomically. Ownership, version, and corruption checks
  MUST fail before launch with `[profile_incompatible]`. `delete-data`
  MUST refuse while a container runs.
- **Security boundaries**: use a non-root host identity for the container,
  publish the worker port on loopback only, require the per-container bearer
  token, and accept only a local Unix-socket Docker endpoint. Never log or
  print the bearer token. Treat page content, downloaded filters, and tool
  output as untrusted data.
- **Workspace containment**: bind-mount the host workspace at `/work` and
  keep screenshots, evaluation output, and uploads inside it. Treat the
  browser file guard as a usability boundary; the container mount set is
  the real security boundary.
- **Bounded operations**: every wait, polling loop, Docker call, extension
  message, tool call, and shutdown phase MUST honor `AbortSignal` where
  supported and MUST use finite timeouts. Do not change bounded waits into
  unbounded calls.
- **Preserve outcome clarity**: map failures to stable `ToolErrorPrefix`
  values (`[invalid_input]`, `[conflict]`, `[outcome_unknown]`,
  `[session_closing]`, `[docker_unavailable]`, `[worker_unhealthy]`,
  `[session_config_mismatch]`, and related extension/profile prefixes).
  Never automatically replay a mutation after dispatch. Return
  `[outcome_unknown]` with the matching reconciliation read tool.

### Architecture

Universal design principles this codebase follows:

- **Separation of Concerns** — each module owns one aspect: CLI parsing,
  stdio MCP hosting, Docker lifecycle, worker HTTP serving, browser
  lifecycle, extension tools, or QA tooling.
- **Single Responsibility Principle** — every file, class, or function has
  one reason to change. Keep tool schemas, messages, settings, transforms,
  and durability checks in their existing modules.
- **Dependency Direction** — dependencies point inward and downward. Host
  code MUST NOT import worker internals, and worker code MUST NOT import
  host internals.
- **Explicit Boundaries** — host-to-worker communication uses the MCP
  streamable HTTP protocol with a bearer token. Shared contracts live in
  `src/shared/types.ts`.
- **Data Flow Clarity** — calls move from CLI/stdio host to Docker session,
  then worker HTTP MCP, then tool core, then Playwright or the AdGuard
  extension bridge.
- **Minimize Coupling, Maximize Cohesion** — modules interact through
  narrow interfaces and injectable dependencies for tests.
- **Make Invalid States Impossible** — use strict TypeScript, Zod input
  schemas, label validation, and profile metadata checks to reject illegal
  states before side effects.
- **Observability Built-in** — make failures diagnosable through worker
  stderr logs, recent log buffers, and log suffixes without leaking tokens.
- **Keep It Boring** — prefer straightforward Node.js, MCP SDK, Docker CLI,
  and Playwright patterns over clever abstractions.

Layer rules:

- Put CLI and host runtime code under `src/cli.ts` and `src/host/`. Put
  worker code under `src/worker/` and AdGuard domain code under
  `src/worker/adguard/`. Put shared protocol types in `src/shared/types.ts`.
- The host may depend on `src/shared/` but NEVER on `src/worker/`. The
  worker may depend on `src/shared/` but NEVER on `src/host/`.
- Keep the extension protocol isolated behind
  `src/worker/adguard/bridge.ts` and `src/worker/adguard/messages.ts`.
- Do not introduce layering exceptions. Fix dependency direction instead.

### Code Quality

- **Static analysis gates**: every change MUST pass `pnpm typecheck`,
  `pnpm lint`, and `pnpm format:check`. CI runs `pnpm check` and then
  `pnpm test:integration`.
- **Do not edit tooling to hide errors**: do not modify
  `oxlint.config.ts`, `knip.config.ts`, `.prettierrc.json`,
  `.prettierignore`, `tsconfig.json`, or CI scripts to silence a finding.
  Fix the source or configuration use site.
- **oxlint category selection**: the repository enables only the
  `correctness` category, the `typescript` plugin, and `no-unused-vars`
  with `_`-prefixed ignore patterns. Do not enable the `suspicious`,
  `restriction`, `pedantic`, or `style` categories without a
  project-specific reason.
- **Knip unused-code analysis**: resolve every Knip finding by removing the
  unused export or dependency, or by marking a test-only export with
  `@internal Exported for tests only; not part of the public module API.`
  in a JSDoc comment. Do not add `@public`; this is an application, not a
  library. Keep `knip.config.ts` entries aligned with root entry points
  and QA scripts.
- **Error handling**: throw typed errors in domain code and convert them at
  the MCP boundary. Use `ToolFailureError` with a stable prefix and a clear
  action or reconciliation instruction. Tool failures return MCP results
  with `isError: true` and a text prefix. Do not throw raw errors across
  the host/worker boundary.
- **Token and secret redaction**: strip bearer tokens from errors and Docker
  command output. Pass the worker token only through the Docker child
  environment. Never include tokens in CLI output, tool results, logs, or
  labels.
- **Input validation**: validate AdGuard tool inputs with strict Zod schemas
  before changing extension state. Validate CLI flags, session names,
  workspace paths, image references, and `--add-host` entries before any
  Docker work. Settings require whitelisted keys and valid value types;
  refused keys must stay refused.
- **Mutation durability**: AdGuard mutations MUST wait for persisted
  extension storage to reflect the requested change before reporting
  success. Unexpected failures after dispatch MUST return
  `[outcome_unknown]` and name the reconciliation read tool from
  `ADGUARD_RECONCILIATION_TOOLS`.
- **Tool surface**: keep the fifteen `adguard_*` tools listed in
  `ADGUARD_TOOL_NAMES`, each with a strict schema and concise description.
  `browser_run_code_unsafe` and all `webmcp_*` tools MUST stay hidden in
  both worker and host layers and MUST return `[invalid_input]` when called
  directly.
- **Naming and imports**: use kebab-case file names, PascalCase classes and
  types, camelCase functions/variables, and uppercase constants. Use
  NodeNext ESM relative imports with the `.js` extension. Use top-level
  static imports. Avoid inline dynamic `import()`.
- **File size guidelines**: source files SHOULD stay within 300 lines of
  code. Split a file that grows beyond this target into smaller,
  single-responsibility modules. Test files MAY reach 500 lines, and
  multiple focused test files per module are allowed. Files that already
  exceed the target are legacy exceptions; split them when you make
  substantial changes. Do NOT compress code, shorten identifiers, merge
  statements, or remove comments to satisfy a size target.
- **Function size guidelines**: functions SHOULD stay within 50 lines of
  code. Break large functions into smaller, named helpers with single
  responsibilities. Do NOT condense logic into dense one-liners to meet the
  target.
- **Formatting**: Prettier enforces single quotes, trailing commas, and
  print width 100. Keep formatting consistent across TypeScript, QA scripts,
  JSON, and Markdown.

### Testing

- **Unit tests**: live under `test/unit/` and mirror `src/` structure, using
  `.test.ts` files. Keep them deterministic and fast by injecting
  dependencies (`deps`, Docker runner, sleep/now functions, launch
  functions, and fake bridges) instead of waiting on real services.
- **Integration tests**: live under `test/integration/` and exercise the
  real Docker worker image `adguard-agent-browser:latest`, Chromium, and the
  bundled AdGuard extension. Use the shared helpers in
  `test/integration/helpers/` (`worker-harness.ts`, `mcp-host.ts`,
  `docker.ts`) and `test/fixtures/page-server.ts`.
- **Integration execution**: `pnpm test:integration` builds the host and
  worker image before running serialized Vitest tests
  (`fileParallelism: false`, `maxWorkers: 1`, long test/hook timeouts).
  Tests MUST clean up containers, volumes, and workspace files they create.
  Do not assume parallel test execution.
- **Coverage expectations**: every changed module or behavior needs unit
  coverage. Changes to Docker lifecycle, host/worker protocol, browser
  behavior, extension integration, persistence, security boundaries, or CLI
  sessions also need integration coverage where practical.
- **Test data and fixtures**: keep fixtures deterministic and local. Do not
  depend on external websites. The fixture page server and manual QA
  fixtures must remain path-confined, serve `Cache-Control: no-store`, and
  return 404 for missing paths. Built-in AdGuard filter scenarios map
  `doubleclick.net` to the Docker host gateway and use the local
  `/tag/js/gpt.js` fixture.
- **Verification**: never delete or weaken tests to make a change pass.
  `pnpm check` is mandatory. Run `pnpm test:integration` for changes that
  affect the real container or extension stack.

### Dependency Management

- **Pin all dependency versions explicitly**: do not use `^` or `~` in root
  `package.json` or `qa/package.json`. Commit the matching
  `pnpm-lock.yaml` and install with `pnpm install --frozen-lockfile`.
- **Prefer vanilla solutions**: use Node.js built-ins and the standard
  library when they solve the problem. Add a dependency only when it
  provides significant value.
- **Reputable sources only**: use well-established, actively maintained
  packages. Evaluate maintenance activity, adoption, and security before
  adding a dependency.
- **Avoid unpopular libraries**: do not add niche or obscure packages with
  limited adoption or unclear maintenance.
- **Minimize dependency count**: every dependency increases attack surface,
  image size, and maintenance burden. Remove unused dependencies when Knip
  reports them. Do not keep a direct dependency just because a transitive
  package is used.
- **Use the latest stable version**: when adding a dependency, check the
  registry instead of copying versions from memory or another repository.
  Keep runtime dependencies in root `package.json` and QA-only tooling in
  `qa/package.json`.
- **Docker image version defaults**: the `Dockerfile` defaults pin the
  AdGuard Browser Extension `v5.6.3` archive and its SHA-256 checksum for
  direct source builds; `npx adguard-agent prepare` overrides the build args
  with the latest AdGuard release and latest stable Chrome for Testing unless
  versions are specified. When changing the pinned AdGuard baseline, update
  the Dockerfile defaults, archive checksum, source URL, notice files, and
  release-contract tests together.
- **Packaged tool catalog**: whenever you change the Playwright dependency
  version (`playwright` or `@playwright/mcp`) or change any AdGuard tool
  definition, description, or schema, regenerate
  `src/shared/tool-catalog.json` with `pnpm generate:tool-catalog` and commit
  the updated catalog.

### Configuration & Documentation

- **Documentation structure**: maintain project documentation in `docs/`
  using the active Diátaxis types under `docs/guides/`, `docs/reference/`,
  and `docs/explanation/`. Each document MUST serve one type and one reader
  need; first-run instructions live in the `README.md` quick start.
- **Documentation boundaries**:
  - put learning-oriented first-run steps in the `README.md` quick start;
  - put task-oriented procedures in `docs/guides/`;
  - put exact commands, flags, schemas, paths, and error catalogs in
    `docs/reference/`;
  - put architecture, lifecycle, security, and design rationale in
    `docs/explanation/`;
  - keep `README.md` as the project landing page and link to the detailed
    documents;
  - do NOT put project overviews, technical context tables, project
    structure trees, or feature documentation in `AGENTS.md`.
- **Documentation synchronization**: update the affected Diátaxis document
  in the same change as the code. Keep one source of truth and link instead
  of duplicating facts across documents. Update
  `docs/reference/repository-layout.md` when directories, modules, or entry
  points change. Update `qa/features/*.feature` when observable behavior
  changes.
- **Changelog**: record observable changes under `## [Unreleased]` in
  `CHANGELOG.md` using the Keep a Changelog categories. On release, move the
  entries under a new `## [vX.Y.Z] - YYYY-MM-DD` section, leave a fresh
  `[Unreleased]` section, and update the link references.
- **Runtime configuration**: document host options and environment variables
  in `docs/reference/cli.md` and `docs/reference/configuration.md`. Explicit
  CLI flags win over `ADGUARD_AGENT_SESSION`, `ADGUARD_AGENT_WORKSPACE`,
  `ADGUARD_AGENT_IMAGE`, and `ADGUARD_AGENT_PERSISTENT`. The worker requires
  `ADGUARD_WORKER_TOKEN`, uses `ADGUARD_PROFILE_DIR` for persistent
  profiles, and keeps runtime home/cache directories under `/tmp` with
  private permissions.
- **Docker endpoint and workspace**: support only a local Unix-socket Docker
  endpoint. Workspace paths are validated, canonicalized, readable, and
  writable before session commands or container creation. Do not add remote
  Docker endpoint support without updating reference, explanation, and
  tests.
- **Release contract**: `test/unit/release-contract.test.ts` checks the
  README, Dockerfile, `LICENSE`, and `THIRD_PARTY_NOTICES.md`. Keep the
  pinned extension source URL, archive checksum, GPL-3.0 text, written
  source offer, image license paths, and non-root runtime consistent.
- **Secrets and local state**: do not add credentials, tokens, persistent
  profiles, or generated reports to the repository. The per-container worker
  token is the only runtime secret and must not appear in the repository,
  image, client config, or logs. Persistent profiles hold cookies, site
  storage, and browsing data and must be removed with `delete-data`.

### Other

**Manual QA**: the manual suite lives in `qa/`. Its documentation is in
`docs/explanation/qa-stack.md`, `docs/guides/running-the-stack.md`,
`docs/guides/gherkin-runs.md`, and `docs/reference/fixtures.md`.

- **Use the QA skills**: read `.agents/skills/qa-test-planning/SKILL.md` to
  map a changeset to coverage and select cases. Read
  `.agents/skills/manual-test-run/SKILL.md` to execute a manual run and
  record verdicts.
- **Keep plans honest**: scenarios are written as human instructions with
  exact observable evidence. Add scenarios for real
  Docker/Chromium/AdGuard behavior not already covered by automated tests.
  Do not duplicate unit or integration assertions.
- **Test IDs and runner**: every scenario and Scenario Outline carries one
  unique `@TC-<GROUP>-<case>` tag. Groups currently include `ADGUARD`,
  `BROWSER`, `SESSION`, and `VALIDATION`. Run `pnpm lint:gherkin` after
  editing plans.
- **Fresh state and cleanup**: use a fresh session name per scenario, create
  `qa/output/workspace-other` when a scenario needs another workspace, close
  browsers with `browser_close`, stop containers with CLI
  `close`/`close-all`, remove persistent volumes with `delete-data`, and
  remove scratch workspaces. Reports are written progressively under
  `qa/output/<run-id>/` and are ignored by Git.
- **Stale plans**: if a scenario no longer matches the implementation, fail
  or skip it with a note and report the drift. Fix it through the
  `qa-test-planning` workflow rather than recording an unverified pass.
