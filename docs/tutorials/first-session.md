# Run your first AdGuard browser session

In this tutorial, we will build the worker image, install the host CLI,
connect an MCP client, and call the first tool in a real Chromium
session with the AdGuard Browser Extension. We will finish by closing
the session.

## Prerequisites

- Node.js 26 and pnpm 11.25.0.
- Docker CLI with a reachable local Unix-socket Docker daemon.
- An MCP client that supports stdio MCP servers.
- Network access to build the worker image.

## Step 1: Build the host CLI and worker image

Run these commands from the repository root:

```bash
pnpm install --frozen-lockfile
pnpm build
docker build -t adguard-agent-browser:latest .
pnpm link --global
```

The first three commands install dependencies, compile the host CLI to
`dist/`, and build the worker image. The last command makes the
`adguard-agent` command available. Verify it with:

```bash
adguard-agent --help
```

The command prints the CLI usage. If it fails, check the
[local development guide](../guides/develop-locally.md).

## Step 2: Create a workspace

Create a directory that the worker can mount at `/work`:

```bash
mkdir -p "$HOME/adguard-workspace"
```

Use the absolute path of this directory in the next step. The host
checks that the path exists and is readable and writable.

## Step 3: Connect the MCP client

Add this server to your MCP client configuration:

```json
{
  "mcpServers": {
    "adguard": {
      "command": "adguard-agent",
      "args": ["--session", "tutorial", "--workspace", "/absolute/path/to/adguard-workspace"]
    }
  }
}
```

Do not add wrapper commands or container arguments to the client
configuration. Option reference is in the
[configuration reference](../reference/configuration.md).

Start a new client session. The client discovers the Playwright browser
tools and fifteen `adguard_*` tools.

## Step 4: Call the first tool

Ask the client to call `adguard_status` with an empty object. This is
the first tool request, so the host starts one worker container with
Chromium and the AdGuard extension.

You will see a JSON result with `ready: true`, the extension version,
filter counts, rule counts, and the protection state. The extension
version is `5.6.3.12` for extension v5.6.3.

If the call fails, the error text starts with a stable prefix such as
`[docker_unavailable]` or `[worker_unhealthy]`. Use the
[error reference](../reference/errors.md) to find the cause. A missing
image error means that step 1 did not build
`adguard-agent-browser:latest`.

## Step 5: Close the session

Ask the client to call `browser_close` with an empty object. This flushes
the browser profile and stops and removes the session container.

Confirm that the session is gone:

```bash
adguard-agent list --workspace "$HOME/adguard-workspace"
```

The command prints no rows. The host process exit alone does not stop a
container. You must call `browser_close` or use the CLI
`close`/`close-all` command to stop it.

## Next steps

- [Manage sessions and persistent profiles](../guides/manage-sessions.md)
- [Review the AdGuard tools reference](../reference/tools.md)
- [Understand the architecture](../explanation/architecture.md)
