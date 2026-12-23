# Repository layout

This reference describes the modules and top-level files in the
repository.

## Top-level layout

```text
adguard-agent/
├── src/                  # Host CLI, host MCP runtime, shared contract,
│                         #   and worker implementation
├── test/                 # Vitest unit and integration tests plus fixtures
├── qa/                   # Manual Gherkin QA suite, runner, and tooling
├── scripts/              # Maintenance scripts
├── docs/                 # Diátaxis documentation
├── CHANGELOG.md          # Release history and unreleased changes
├── .agents/skills/       # Project skills for manual QA workflows
├── skills/               # Shareable agent skills
├── .github/workflows/    # CI and npm publish workflows
├── Dockerfile            # Multi-stage worker image
├── oxlint.config.ts      # Oxlint correctness rules
├── knip.config.ts        # Unused dependency/export configuration
└── package.json          # Scripts, dependencies, and package metadata
```

## Shareable agent skills

| Path                                   | Responsibility                                                                                                   |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `skills/writing-adguard-filter-rules/` | Agent skill for composing, testing, and categorizing AdGuard filter rules, with scenario and quality references. |

## Source modules

| Path                               | Responsibility                                                                                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------ |
| `src/cli.ts`                       | Host CLI entry point, argument parsing, validation, session commands, and serve startup.         |
| `src/shared/types.ts`              | Shared protocol constants, tool result types, error prefixes, and the reconciliation map.        |
| `src/shared/tool-catalog.json`     | Packaged tool definitions used when Docker or the worker image is unavailable.                   |
| `src/host/server.ts`               | Stdio MCP server, hidden tool filtering, cancellation, `browser_close` recovery, and shutdown.   |
| `src/host/attach.ts`               | Container reuse, creation, identity checks, worker health checks, and startup cleanup.           |
| `src/host/docker.ts`               | Docker CLI adapter, endpoint and image validation, image builds, token redaction.                |
| `src/host/prepare.ts`              | Worker image preparation, AdGuard checksum resolution, and package build context resolution.     |
| `src/host/worker-client.ts`        | Worker HTTP MCP client, health polling, protocol checks, and error mapping.                      |
| `src/host/session.ts`              | Deterministic container and volume names, labels, and inspect parsing.                           |
| `src/worker/main.ts`               | Worker HTTP server, bearer authentication, HTTP MCP sessions, runtime directories, and shutdown. |
| `src/worker/browser.ts`            | Shared Chromium context, extension loading, readiness checks, and profile shutdown.              |
| `src/worker/playwright.ts`         | In-process Playwright MCP bridge and hidden tool filtering.                                      |
| `src/worker/profile.ts`            | Persistent profile metadata, compatibility checks, migrations, and atomic writes.                |
| `src/worker/queue.ts`              | Serialized worker call queue, deadlines, and cancellation.                                       |
| `src/worker/adguard/bridge.ts`     | Extension message transport, readiness, and error classification.                                |
| `src/worker/adguard/messages.ts`   | Extension message types and payload shapes.                                                      |
| `src/worker/adguard/tools.ts`      | Fifteen AdGuard tool definitions, schemas, handlers, and result mapping.                         |
| `src/worker/adguard/durability.ts` | Storage reads, durability polling, locale resolution, and reset verification.                    |
| `src/worker/adguard/settings.ts`   | Whitelisted setting keys, defaults, refused keys, and validation.                                |
| `src/worker/adguard/transforms.ts` | Limits, user-rule and allowlist transforms, and input validators.                                |

## Test and QA areas

| Path                | Content                                                     |
| ------------------- | ----------------------------------------------------------- |
| `test/unit/`        | Vitest unit tests mirroring `src/` modules.                 |
| `test/integration/` | Real Docker/Chromium/extension tests and helper harnesses.  |
| `test/fixtures/`    | Local page server for integration tests.                    |
| `qa/features/`      | Gherkin manual QA plans grouped by `@TC-*` IDs.             |
| `qa/fixtures/`      | Deterministic fixture pages, scripts, and filter lists.     |
| `qa/scripts/`       | Gherkin runner, ID checker, MCP helper, and fixture server. |

Root configuration files (`tsconfig.json`, `tsconfig.build.json`,
`vitest.config.ts`, `vitest.integration.config.ts`, `.prettierrc.json`,
`.prettierignore`, `pnpm-workspace.yaml`) configure build, tests,
formatting, and the QA workspace. Generated `dist/`, `qa/output/`, and
`.sdd/` paths are ignored by Git.

## Related documents

- [About the architecture](../explanation/architecture.md)
- [Develop locally](../guides/develop-locally.md)
- [About the QA stack](../explanation/qa-stack.md)
