# AdGuard MCP Server

Stdio MCP server that gives AI coding clients Playwright browser tools and
AdGuard Browser Extension controls in a Docker-hosted Chromium session.

## Description

AdGuard MCP Server is for developers and QA engineers who need a real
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

Install the host CLI from npm:

```bash
npm install -g adguard-mcp
```

The npm package contains the host CLI. Build the worker image from a
source checkout before you start a session:

```bash
git clone https://github.com/ameshkov/adguard-agent.git
cd adguard-agent
docker build -t adguard-mcp-browser:latest .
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
      "command": "adguard-mcp",
      "args": ["--session", "default", "--workspace", "/tmp/adguard-workspace"]
    }
  }
}
```

Start a new client session and ask the client to call `adguard_status`
with an empty object. The first tool request starts one worker container
and returns the extension status as JSON.

When you finish, ask the client to call `browser_close` with an empty
object to flush the profile and stop the container.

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
