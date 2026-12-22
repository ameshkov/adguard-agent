# Running the QA stack

This guide starts and operates the QA environment: prerequisites, build,
startup, the MCP helper, CLI commands, and cleanup. For what the stack
is, see [About the QA stack](../explanation/qa-stack.md).

## Prerequisites

- Node.js 26 and pnpm 11.25.0. Install workspace dependencies with
  `pnpm install` from the repository root.
- Docker CLI with a local Unix socket daemon. In a macOS sandbox VM the
  engine runs on the host and the runner bridges it into the VM; confirm
  with `docker info`.
- The worker image `adguard-agent-browser:latest`, built from the
  repository root. Rebuild it after Dockerfile, worker, or version
  changes.
- A host directory that the Docker engine can bind-mount. Use the QA
  workspace under `qa/output/workspace` (ignored by Git), which is
  created by the MCP helper. The helper and all CLI commands must use
  the same workspace path for a session.

## Build the current code

Run from the repository root before a QA session, and again after any
change under test:

```bash
pnpm install
pnpm build
node dist/cli.js prepare
```

`pnpm qa:mcp` starts the built CLI at `dist/cli.js`; it does not use
`src/` directly. The fixture proxy container in a sandbox VM uses the
same worker image.

## Start the fixture server

Start the fixture server in its own terminal and leave it running while
you execute scenarios:

```bash
pnpm qa:fixtures
```

It binds port 8099 and prints the worker URL and fixture paths. Check it
is answering:

```bash
curl -s http://localhost:8099/index.html | grep 'AdGuard Agent QA Fixture'
```

Inside a sandbox VM the script also starts a proxy container publishing
host port 8099; the worker reaches the fixture at
`http://host.docker.internal:8099`. Stop the server with Ctrl+C to
remove the proxy. If a previous proxy was left behind, find it with:

```bash
docker ps --filter label=adguard-agent.qa-fixture-proxy=true
```

## QA workspace

The helper defaults to the workspace `qa/output/workspace` relative to
the repository root and creates it when missing. Scenarios that need a
second workspace use `qa/output/workspace-other`; create it explicitly:

```bash
mkdir -p qa/output/workspace qa/output/workspace-other
```

The workspace is mounted read-write at `/work` in the worker. Explicit
file names appear directly in the host workspace. Automatically named
output files appear under `.adguard-agent-mcp` in the workspace. Use a fresh
session name per scenario so containers and persistent volumes do not
leak between checks.

> **Sandbox VM note:** the worker bind-mounts the workspace path on the
> **Docker host**, and published worker ports live on the host. When the
> repository is under the guest shared path
> (`/Volumes/My Shared Files/dev/...`), `qa/scripts/mcp-call.ts`
> automatically translates workspace bind mounts to the host path
> (`/Volumes/dev/...`) and starts a temporary proxy container plus a
> local TCP forwarder so the host CLI can reach each worker at
> `127.0.0.1:<published-port>`. The fixture server starts its own
> proxy container for port 8099. Use the helper commands as written;
> the temporary worker proxy is removed when each helper invocation
> exits.

## MCP helper

```bash
pnpm qa:mcp -- tools
pnpm qa:mcp -- call adguard_status '{}'
pnpm qa:mcp -- --session qa-browser --workspace qa/output/workspace call browser_navigate '{"url":"http://host.docker.internal:8099/index.html"}'
pnpm qa:mcp -- --session qa-session-4 --persistent call adguard_status '{}'
```

Options:

| Option                 | Default                        | Purpose                                                                 |
| ---------------------- | ------------------------------ | ----------------------------------------------------------------------- |
| `--workspace <dir>`    | `qa/output/workspace`          | Host directory mounted at `/work`; must match across host and CLI calls |
| `--session <name>`     | `qa`                           | Session name; use a distinct name per scenario                          |
| `--persistent`         | temporary                      | Mount a persistent profile volume at `/data`                            |
| `--image <ref>`        | `adguard-agent-browser:latest` | Worker image reference                                                  |
| `--add-host <host:ip>` | none                           | Repeatable Docker host mapping, e.g. `doubleclick.net:host-gateway`     |

Each invocation starts one stdio MCP host process and exits when the call
finishes. By design the host exit leaves the session container running,
so the next invocation with the same workspace and session name attaches
to the same browser, extension state, and container. The helper inherits
environment variables such as `DOCKER_HOST`.

A tool result looks like the raw MCP response, for example:

```json
{
  "content": [{ "type": "text", "text": "{\"ready\":true,...}" }],
  "isError": false
}
```

Error results have `"isError": true` and a text prefix such as
`[invalid_input]`, `[docker_unavailable]`, `[session_config_mismatch]`,
or `[outcome_unknown]`. Tool arguments are JSON passed as the final
argument; quote them for the shell. Use `{}` for tools with no required
arguments.

## CLI session commands

The built CLI is available as `node dist/cli.js` (or `adguard-agent` if
the package is linked globally). Run commands from the repository root:

```bash
node dist/cli.js list --workspace qa/output/workspace
node dist/cli.js list --all --workspace qa/output/workspace
node dist/cli.js close -s qa-session-1 --workspace qa/output/workspace
node dist/cli.js close-all --workspace qa/output/workspace
node dist/cli.js delete-data -s qa-session-4 --workspace qa/output/workspace
node dist/cli.js --help
```

`list` prints tab-separated rows
`sessionName\tstate\timageRef\tpersistence`, sorted by session name.
`list` is scoped to the workspace unless `--all` is given. `close`
returns a non-zero exit code when the session is not running.
`delete-data` refuses while the session container is running and removes
the persistent profile volume after the session is closed.

To inspect the containers directly:

```bash
docker ps --filter label=adguard-agent.managed=true \
  --format '{{.ID}} {{.Names}} {{.Status}}'
docker ps -q --filter label=adguard-agent.session=qa-session-1
```

Use `browser_close` from the MCP helper to flush the profile and stop the
session container cleanly. Use CLI `close` when a host is gone or to
stop a session without an MCP call. The host exit by itself never stops
the container.

## Cleaning up

Finish a manual run by removing the sessions and scratch files it
created:

```bash
node dist/cli.js close-all --workspace "$PWD/qa/output/workspace"
node dist/cli.js close-all --workspace "$PWD/qa/output/workspace-other"
node dist/cli.js delete-data -s qa-session-4 --workspace "$PWD/qa/output/workspace"
# For each persistent session used in the run:
# node dist/cli.js delete-data -s <name> --workspace "$PWD/qa/output/workspace"
rm -rf qa/output/workspace qa/output/workspace-other
# Remove scratch output but keep the run report if you need it:
find qa/output -mindepth 1 -maxdepth 1 ! -name '<run-id>' -exec rm -rf {} +
```

Stop the fixture server terminal with Ctrl+C. Then remove any stale
managed containers by session name if needed:

```bash
docker ps -q --filter label=adguard-agent.managed=true --filter label=adguard-agent.session=<name> | xargs -r docker rm -f
```

Generated run reports live under `qa/output/<run-id>/`. The whole
`qa/output/` directory is ignored by Git.
