# CLI reference

The npm package installs the `adguard-agent` command. In a source checkout,
use `node dist/cli.js` or link the package with `pnpm link --global`.

## Synopsis

```text
adguard-agent [options]
adguard-agent list [--all] [--workspace <dir>]
adguard-agent close [-s <name>] [--workspace <dir>]
adguard-agent close-all [--workspace <dir>]
adguard-agent delete-data [-s <name>] [--workspace <dir>]
```

With no command, `adguard-agent` starts the stdio MCP server for a browser
session. In serve mode, stdout carries only MCP JSON-RPC messages and
diagnostics go to stderr.

## Commands

| Command        | Behavior                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------ |
| _(none)_       | Starts the stdio MCP server. The first tools request starts or attaches to the session container.      |
| `list`         | Prints running managed sessions for the workspace. With `--all`, prints sessions from every workspace. |
| `close`        | Stops and removes one managed session container. Returns exit code 1 when the session is not running.  |
| `close-all`    | Stops and removes every managed session container in the workspace. Other workspaces are not touched.  |
| `delete-data`  | Removes the persistent profile volume for a session. Refuses while the session container runs.         |
| `-h`, `--help` | Prints usage and exits with code 0.                                                                    |

`list` prints one line per session with tab-separated fields:

```text
<sessionName>\t<state>\t<imageRef>\t<persistence>
```

`state` is `running` and `persistence` is `persistent` or `temporary`.
Rows are sorted by session name.

If a stop forces termination, the CLI prints a warning that
`profile flush may be incomplete`.

## Options

Long options that take a value accept both `--option value` and
`--option=value`. Short options and `--add-host` accept a separated
value only.

| Option                   | Environment variable                   | Default                        | Applies to                |
| ------------------------ | -------------------------------------- | ------------------------------ | ------------------------- |
| `-s`, `--session <name>` | `ADGUARD_AGENT_SESSION`                | `default`                      | serve, close, delete-data |
| `--workspace <dir>`      | `ADGUARD_AGENT_WORKSPACE`              | current directory              | all commands              |
| `--persistent`           | `ADGUARD_AGENT_PERSISTENT=1` or `true` | temporary                      | serve                     |
| `--image <ref>`          | `ADGUARD_AGENT_IMAGE`                  | `adguard-agent-browser:latest` | serve                     |
| `--add-host <host:ip>`   | none                                   | none; repeatable               | serve                     |
| `--all`                  | none                                   | off                            | list                      |

Explicit flags win over environment variables.

Session names must match `[A-Za-z0-9._-]{1,64}`. The workspace must exist,
be a directory, and be readable and writable. The CLI resolves its real
path before hashing it into container and volume names. The host refuses
to run session commands as root (UID 0).

`--image` accepts a Docker image reference with an optional tag or
`sha256:` digest. `--add-host` accepts a host name and an IPv4/IPv6
address or `host-gateway`.

## Output and errors

- Successful `list`, `close`, `close-all`, and `delete-data` commands
  exit with code 0.
- Invalid options, invalid workspace paths, missing sessions, and Docker
  errors print to stderr and exit with code 1.
- `delete-data` prints either `Removed data volume <name>.` or
  `No data volume exists for session "<name>" (<name>).`
- Tool-facing errors use the prefixes in the [error reference](errors.md).

## Related documents

- [Configuration reference](configuration.md)
- [Manage sessions and persistent profiles](../guides/manage-sessions.md)
- [About sessions and persistence](../explanation/session-lifecycle.md)
