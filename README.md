# AdGuard Agent

Stdio MCP server that gives AI coding clients Playwright browser tools and
AdGuard Browser Extension controls in a Docker-hosted Chromium session.

## Description

AdGuard Agent is for developers and QA engineers who need a real
Chromium browser with the AdGuard Browser Extension inside an MCP client.
It starts or reuses one Docker worker per workspace and session, exposes
Playwright browser tools and fifteen `adguard_*` tools over stdio, and
serializes calls from every attached host. Use it to test pages, inspect
ad blocking, manage AdGuard settings, filters, user rules, and allowlists,
and keep browser and extension state with persistent profiles.

## Features

- Control a real Chromium session through the Playwright browser tools.
- Read and change AdGuard protection, settings, filters, user rules, and
  allowlists through `adguard_*` tools.
- Reuse one worker session from multiple MCP clients with serialized tool
  calls.
- Keep extension and browser state across restarts with persistent
  profiles.
- Run each session in a Docker container under the non-root host UID and
  GID with a read-write workspace mount.

## Installation

Requires Node.js 26 and Docker CLI with a local Unix-socket daemon.

Build the worker image with `npx` before you start a session:

```bash
npx -y adguard-agent prepare
```

The command builds `adguard-agent-browser:latest` with the latest
AdGuard Browser Extension release and the latest stable Chrome for
Testing version. To select versions or a different image reference, use:

```bash
npx -y adguard-agent prepare --image adguard-agent-browser:latest \
  --chrome-version 159.0.8154.112 --adguard-version 5.6.3
```

You can also install the CLI globally:

```bash
npm install -g adguard-agent
adguard-agent prepare
```

## Quick Start

Create a workspace directory:

```bash
mkdir -p /tmp/adguard-workspace
```

Add this server to your MCP client configuration:

```json
{
  "mcpServers": {
    "adguard": {
      "command": "npx",
      "args": [
        "-y",
        "adguard-agent",
        "--session",
        "default",
        "--workspace",
        "/tmp/adguard-workspace"
      ]
    }
  }
}
```

If you installed the CLI globally, use `"command": "adguard-agent"` and
keep the same option values in `"args"`.

Start a new client session. The client discovers the Playwright browser
tools and fifteen `adguard_*` tools. Use the server with direct tool calls
or natural-language requests:

- Call `adguard_status` with `{}` to check the extension state. This
  first tool request starts one worker container with Chromium and the
  AdGuard extension.
- Use the Playwright browser tools to open pages, inspect content, run
  interactions, and save screenshots to the workspace. Automatically named
  output files go to `.adguard-agent-mcp` in the workspace.
- Call `adguard_get_settings`, `adguard_get_filters`, or
  `adguard_get_user_rules` to inspect the current AdGuard state.
- Call `adguard_set_protection`, `adguard_set_filter_enabled`,
  `adguard_add_user_rules`, or `adguard_set_allowlist` to change AdGuard
  state. A change applies to the shared Chromium session.
- Add `--persistent` to `"args"` to keep browser and extension state in
  a persistent profile across session restarts.

When you finish, ask the client to call `browser_close` with `{}`. This
flushes the profile and stops the session container. The host process
exits without stopping the container.

You can also manage sessions from a terminal:

```bash
npx -y adguard-agent list --workspace /tmp/adguard-workspace
npx -y adguard-agent close -s default --workspace /tmp/adguard-workspace
npx -y adguard-agent close-all --workspace /tmp/adguard-workspace
```

## Documentation

Project documentation follows [Diátaxis](https://diataxis.fr). Start at
the [documentation index](docs/README.md).

- [Tutorial: run your first AdGuard browser session](docs/tutorials/first-session.md)
- [Develop locally](docs/guides/develop-locally.md)
- [Manage sessions and persistent profiles](docs/guides/manage-sessions.md)
- [Run the manual QA stack](docs/guides/running-the-stack.md)
- [Run Gherkin manual tests](docs/guides/gherkin-runs.md)
- [Release and publish](docs/guides/release.md)
- [CLI reference](docs/reference/cli.md)
- [Configuration reference](docs/reference/configuration.md)
- [AdGuard tools reference](docs/reference/tools.md)
- [Error reference](docs/reference/errors.md)
- [Repository layout](docs/reference/repository-layout.md)
- [QA fixtures](docs/reference/fixtures.md)
- [Licensing and source offer](docs/reference/licensing.md)
- [About the architecture](docs/explanation/architecture.md)
- [About sessions and persistence](docs/explanation/session-lifecycle.md)
- [About the security model](docs/explanation/security-model.md)
- [About the QA stack](docs/explanation/qa-stack.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)
- [GPL-3.0 license](LICENSE)
- [Agent guidelines](AGENTS.md)
