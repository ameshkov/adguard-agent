# Configuration reference

The host is configured through MCP client arguments, CLI flags,
environment variables, and Docker container settings.

## MCP client configuration

Start only `adguard-agent` in the client configuration. Do not add wrapper
commands or container arguments.

```json
{
  "mcpServers": {
    "adguard": {
      "command": "adguard-agent",
      "args": ["--session", "default", "--workspace", "/absolute/path/to/workspace"]
    }
  }
}
```

The `args` array accepts the host options in the [CLI reference](cli.md).
Explicit flags win over environment variables. The default workspace is
the current directory of the host process.

## Host environment variables

| Variable                   | Effect                                                                              |
| -------------------------- | ----------------------------------------------------------------------------------- |
| `ADGUARD_AGENT_SESSION`    | Default session name when `-s` or `--session` is absent.                            |
| `ADGUARD_AGENT_WORKSPACE`  | Default workspace directory when `--workspace` is absent.                           |
| `ADGUARD_AGENT_PERSISTENT` | `1` or `true` enables a persistent profile when `--persistent` is absent.           |
| `ADGUARD_AGENT_IMAGE`      | Default worker image when `--image` is absent.                                      |
| `DOCKER_HOST`              | Optional. Must be a local `unix://` socket endpoint; remote endpoints are rejected. |

When `DOCKER_HOST` is unset, the host inspects the active Docker context
and requires its endpoint to be a local `unix://` socket.

## Worker environment variables

The host sets these variables in the worker container. They are
reference for worker development and diagnostics; do not pass them to
the host CLI.

| Variable                         | Value                                                                                                                             |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `ADGUARD_WORKER_TOKEN`           | Required random bearer token for `/health` and `/mcp`.                                                                            |
| `ADGUARD_PROFILE_DIR`            | Profile directory. Default `/tmp/profile`. Persistent sessions use `/data/profile`.                                               |
| `HOME`                           | Set to `/tmp/adguard-agent-home` by the container. The worker requires runtime directories under `/tmp` with private permissions. |
| `XDG_CACHE_HOME`                 | Set to `/tmp/adguard-agent-cache` by the worker startup.                                                                          |
| `ADGUARD_CHROME_EXECUTABLE_PATH` | Optional Chrome for Testing executable path. The worker uses it when the file exists.                                             |

## Container settings

The host runs one container per workspace and session:

| Setting           | Value                                                                |
| ----------------- | -------------------------------------------------------------------- |
| User              | Host UID and GID. Root is refused.                                   |
| Published port    | `127.0.0.1::8765` to container port `8765`. The host port is random. |
| Workspace mount   | Host workspace to `/work`, read-write.                               |
| Persistent volume | Named volume `adguard-agent-data-<hash>` to `/data`.                 |
| Extension         | `/opt/adguard`, loaded by Chromium.                                  |
| License files     | `/app/LICENSE`, `/app/THIRD_PARTY_NOTICES.md`.                       |
| Worker token      | Passed only through the Docker child environment.                    |

Container names use `adguard-agent-<session-slug>-<hash>`. Managed
containers carry these labels:

| Label                      | Value                    |
| -------------------------- | ------------------------ |
| `adguard-agent.managed`    | `true`                   |
| `adguard-agent.session`    | Session name             |
| `adguard-agent.workspace`  | Canonical workspace path |
| `adguard-agent.persistent` | `true` or `false`        |
| `adguard-agent.image`      | Image reference          |
| `adguard-agent.uid`        | Host UID                 |
| `adguard-agent.gid`        | Host GID                 |

## Paths inside the worker

| Path                          | Purpose                                                                                                             |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `/work`                       | Host workspace, mounted read-write. Explicit file paths and uploads use this root.                                  |
| `/work/.adguard-agent-mcp`    | Automatically named Playwright MCP output files. Created lazily with `.gitignore`.                                  |
| `/data`                       | Persistent volume mount.                                                                                            |
| `/data/profile`               | Persistent Chromium and extension profile.                                                                          |
| `/data/meta.json`             | Persistent profile metadata (version, worker/extension/Chromium versions, UID, GID).                                |
| `/tmp/profile`                | Temporary Chromium and extension profile.                                                                           |
| `/tmp/adguard-agent-home`     | Worker `HOME`, mode 0700.                                                                                           |
| `/tmp/adguard-agent-cache`    | Worker cache directory, mode 0700.                                                                                  |
| `/opt/adguard`                | Unmodified AdGuard Browser Extension (v5.6.3 for direct builds; `prepare` selects the latest or requested release). |
| `/app/LICENSE`                | GNU GPL-3.0 license text.                                                                                           |
| `/app/THIRD_PARTY_NOTICES.md` | Third-party notices and source offer.                                                                               |

## Related documents

- [CLI reference](cli.md)
- [Security model](../explanation/security-model.md)
- [Session lifecycle](../explanation/session-lifecycle.md)
