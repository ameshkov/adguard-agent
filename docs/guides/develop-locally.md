# Develop locally

This guide builds, runs, and checks the project from a repository
checkout. For end-user installation, see the
[README](../README.md).

## Prerequisites

- Node.js 26 and pnpm 11.25.0.
- Docker CLI with a reachable local Unix-socket Docker daemon for the
  worker image, integration tests, and manual QA.
- Network access for the worker image build.

## Install and build

From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm build
node dist/cli.js prepare
```

The host CLI is built at `dist/cli.js`. Rebuild after every source
change, because MCP clients start the built CLI and the worker image
runs the compiled worker code. `node dist/cli.js prepare` builds
`adguard-agent-browser:latest` from the checkout with the latest
AdGuard release and latest stable Chrome for Testing. You can also pass
`--image`, `--chrome-version`, or `--adguard-version`.

## Run checks

```bash
pnpm check
pnpm test:integration
```

`pnpm check` runs type checking, oxlint, Knip, Prettier format checking,
Gherkin linting, and unit tests. `pnpm test:integration` rebuilds the
host and worker image and runs serialized Docker/Chromium integration
tests. Run `pnpm test:integration` when a change touches the host,
worker, Dockerfile, extension integration, or CLI session behavior.

To fix local findings:

```bash
pnpm lint:fix
pnpm exec prettier --write .
```

## Run the host CLI

Use the built entry point directly:

```bash
node dist/cli.js --help
node dist/cli.js list --workspace qa/output/workspace
```

Or link it globally:

```bash
pnpm link --global
adguard-agent --help
```

The complete command reference is in the [CLI reference](../reference/cli.md).

## Call a tool without an MCP client

Start the fixture server in one terminal:

```bash
pnpm qa:fixtures
```

In another terminal, create a workspace and call a tool:

```bash
mkdir -p qa/output/workspace
pnpm qa:mcp -- --session dev --workspace qa/output/workspace \
  call adguard_status '{}'
```

The helper starts one stdio MCP host process, sends the call, and exits.
The container stays running for the next call with the same session and
workspace. Close it when you finish:

```bash
pnpm qa:mcp -- --session dev --workspace qa/output/workspace \
  call browser_close '{}'
```

## Run the manual QA stack

Follow the [QA stack guide](running-the-stack.md) to start the fixture
server and run scenarios. The [Gherkin guide](gherkin-runs.md) explains
the runner, test IDs, and report files.

## Troubleshooting

- `[docker_unavailable]`: confirm `docker info` works and
  `node dist/cli.js prepare` succeeded.
- Empty or missing browser tools: check that the worker image and the
  host build came from the current source tree.
- Remote Docker endpoint rejected: the host supports only a local Unix
  socket endpoint. See the [security model](../explanation/security-model.md).
