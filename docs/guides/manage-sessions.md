# Manage sessions and persistent profiles

This guide closes, reuses, lists, and removes session containers and
persistent profile volumes. The full option list is in the
[CLI reference](../reference/cli.md).

## Understand session reuse

A session is identified by a workspace path and a session name. The host
hashes both values into deterministic container and volume names. The
first tools request lazily creates one worker container. A later host
process with the same workspace and session name attaches to that
container instead of starting a second one.

The host exits without stopping the container. Use `browser_close` or a
CLI close command to stop a session.

## List sessions

List the running managed sessions for a workspace:

```bash
adguard-agent list --workspace /absolute/path/to/workspace
```

List sessions from every workspace:

```bash
adguard-agent list --all --workspace /absolute/path/to/workspace
```

Each line has tab-separated fields: session name, state, image
reference, and persistence mode. The container name and labels identify
managed sessions. Direct inspection:

```bash
docker ps --filter label=adguard-agent.managed=true \
  --format '{{.ID}} {{.Names}} {{.Status}}'
```

## Close one session

From an MCP client, call `browser_close`. This flushes the profile and
stops the container. If the host process is gone, use the CLI:

```bash
adguard-agent close -s <session-name> --workspace /absolute/path/to/workspace
```

A missing session returns a non-zero exit code. `browser_close` also
works when another host is attached; later calls from attached hosts get
`[session_closing]`.

## Close all sessions in a workspace

```bash
adguard-agent close-all --workspace /absolute/path/to/workspace
```

This stops managed sessions for that workspace only. Sessions in other
workspaces stay running.

If a container refuses to stop, the host force-removes it and prints a
warning that `profile flush may be incomplete`.

## Use persistent profiles

Pass `--persistent` or set `ADGUARD_AGENT_PERSISTENT=1` (or `true`) when
you start a session. The host mounts a named volume at `/data`:

```bash
pnpm qa:mcp -- --session persistent-demo --persistent \
  --workspace qa/output/workspace call adguard_status '{}'
```

Close with `browser_close`, then start a new host with the same
workspace, session name, persistence mode, image, UID, and GID. The
worker restores the AdGuard settings, rules, filters, and allowlist from
`/data/profile`.

A mismatch in persistence mode, image ID, UID, or GID returns
`[session_config_mismatch]` and leaves the container untouched. Close
that session first if you want a new configuration.

## Delete persistent data

Stop the session before you delete its data volume:

```bash
adguard-agent close -s <session-name> --workspace /absolute/path/to/workspace
adguard-agent delete-data -s <session-name> --workspace /absolute/path/to/workspace
```

`delete-data` refuses while the container runs. It prints whether it
removed a volume or found no volume for that session.

## Clean up stale containers

Find managed containers for one session:

```bash
docker ps -a --filter label=adguard-agent.managed=true \
  --filter label=adguard-agent.session=<session-name> \
  --format '{{.ID}} {{.Names}} {{.Status}}'
```

Remove a stale container when the CLI reports a conflict or the host is
gone:

```bash
docker rm -f <container-id>
```

Do not remove unrelated containers. Managed containers have the
`adguard-agent.managed=true` label and matching session labels.
