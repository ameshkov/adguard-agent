# AdGuard Agent MCP

[![CI](https://github.com/ameshkov/adguard-agent/actions/workflows/ci.yml/badge.svg)](https://github.com/ameshkov/adguard-agent/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/adguard-agent)](https://www.npmjs.com/package/adguard-agent)
[![GitHub tag](https://img.shields.io/github/v/tag/ameshkov/adguard-agent)](https://github.com/ameshkov/adguard-agent/tags)

<p align="center">
    Stdio MCP server that gives AI coding clients Playwright browser tools
    and AdGuard Browser Extension controls in a Docker-hosted Chromium session.
</p>

<p align="center">
    <img src="docs/assets/adguard-agent-mcp.png"
         alt="AdGuard Agent MCP" width="600"/>
</p>

## Table of Contents

- [Description](#description)
- [Features](#features)
- [Prerequisites](#prerequisites)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [CLI commands](#cli-commands)
- [Documentation](#documentation)

## Description

AdGuard Agent is for developers and QA engineers who need a real Chromium
browser with the AdGuard Browser Extension inside an MCP client. It runs one
Docker worker per workspace and session, exposes Playwright browser tools and
fifteen `adguard_*` tools over stdio, and serializes calls from every attached
client so multiple agents share one browser and extension state.

Use it to test pages, inspect content and ad blocking, manage AdGuard
protection, settings, filters, user rules, and allowlists, and keep browser
and extension state across restarts with persistent profiles.

## Features

- Control a real Chromium session through the Playwright browser tools.
- Read and change AdGuard protection, settings, filters, user rules, and
  allowlists through `adguard_*` tools.
- Reuse one worker session from multiple MCP clients with serialized tool
  calls.
- Keep extension and browser state across restarts with persistent profiles.
- Exchange files through a read-write workspace mount. Explicit file names
  resolve from the workspace root; automatically named output files go to
  `.adguard-agent-mcp`.
- Run each session in a Docker container under the non-root host UID and GID.

## Prerequisites

- **Node.js 26 or later** — the CLI runs on Node.js and is launched via
  `npx`, so no separate install step is needed.
- **Docker** — a running Docker daemon is required to build the worker image
  and run session containers.
- **An MCP client that supports stdio MCP servers** — opencode, Claude Code,
  Codex, GitHub Copilot, Cursor, and most other modern clients.

## Installation

The CLI is published on npm as
[`adguard-agent`](https://www.npmjs.com/package/adguard-agent). You do not
need to install it — run it with `npx`.

Before the first session, build the worker image once:

```bash
npx -y adguard-agent prepare
```

`prepare` builds `adguard-agent-browser:latest` with the latest AdGuard
Browser Extension release and the latest stable Chrome for Testing version.
To pin versions or use a different image reference:

```bash
npx -y adguard-agent prepare --image adguard-agent-browser:latest \
  --chrome-version 159.0.8154.112 --adguard-version 5.6.3
```

If you prefer a global install:

```bash
npm install -g adguard-agent
adguard-agent prepare
```

See the [CLI reference](docs/reference/cli.md#prepare-the-worker-image) for
`--adguard-sha256` and the rest of the `prepare` options.

### Updating the worker image

To update the AdGuard Browser Extension and Chrome for Testing, rerun:

```bash
npx -y adguard-agent prepare
```

## Quick Start

The server is published on npm as
[`adguard-agent`](https://www.npmjs.com/package/adguard-agent). You do not
need to install it — register it with your coding agent via `npx`.

By default, the server uses the `default` session and the host process's
current working directory as the workspace. Pass `--workspace <dir>` only
when you want a different directory; it must already exist and be readable
and writable. Add `--persistent` to keep browser and extension state across
restarts.

### MCP Compress Router

[MCP Compress Router](https://github.com/ameshkov/mcp-compress-router)
compresses all your MCP servers into a single router with just two tools
(`get_tool_schema` and `invoke_tool`), saving up to 99% on token
overhead. It acts as a proxy: instead of every server's full tool
catalog being sent to the LLM on every request, the router exposes a
compact listing and the model fetches schemas on demand.

Register AdGuard Agent as a downstream server:

```bash
npx mcp-compress-router add adguard-agent \
  --description "Playwright browser tools and AdGuard Browser Extension controls for testing pages and ad blocking." \
  -- npx -y adguard-agent
```

### OpenCode

See the [opencode MCP servers docs](https://opencode.ai/docs/mcp-servers/).

```bash
opencode mcp add adguard-agent -- npx -y adguard-agent
```

### Claude Code

See the [Claude Code MCP docs](https://code.claude.com/docs/en/mcp).

```bash
claude mcp add adguard-agent --scope user -- npx -y adguard-agent
```

### Codex

See the [Codex MCP docs](https://developers.openai.com/codex/mcp).

```bash
codex mcp add adguard-agent -- npx -y adguard-agent
```

### GitHub Copilot (VS Code)

See the
[VS Code MCP docs](https://code.visualstudio.com/docs/agent-customization/mcp-servers).
Add the server to your user-level MCP configuration (Command Palette →
`MCP: Open User Configuration`) or to `.vscode/mcp.json` in your workspace:

```json
{
  "servers": {
    "adguard-agent": {
      "command": "npx",
      "args": ["-y", "adguard-agent"]
    }
  }
}
```

If you installed the CLI globally, replace `npx -y adguard-agent` with
`adguard-agent` in the commands above, and use `"command": "adguard-agent"`
with `"args": []` in this JSON.

### Other agents

Configure your agent with a stdio MCP server that runs
`npx -y adguard-agent`. The agent spawns the server as a child process; you
do not run it yourself.

### Install the rule-writing skill (recommended)

Alongside the MCP server, install the
[`writing-adguard-filter-rules`](skills/writing-adguard-filter-rules/SKILL.md)
agent skill so your agent follows a consistent workflow for composing,
testing, and categorizing AdGuard filter rules in the browser session.

Use the [`skills` CLI](https://github.com/vercel-labs/skills) to install it
from this repository for all projects (`~/.agents/skills`, read by OpenCode,
Cursor, Gemini CLI, and other agents):

```bash
npx skills add ameshkov/adguard-agent/skills/writing-adguard-filter-rules -g --agent universal -y
```

Omit `-g` to install into the current project instead. Claude Code does not
read `~/.agents/skills`; to install for it as well, add
`--agent claude-code`:

```bash
npx skills add ameshkov/adguard-agent/skills/writing-adguard-filter-rules -g --agent universal --agent claude-code -y
```

To update the installed skill later, run `npx skills update -g`.

### Try it out

Start a new client session. The client discovers the Playwright browser tools
and fifteen `adguard_*` tools. Describe what you want in natural language;
your first request starts one worker container with Chromium and the AdGuard
Browser Extension.

Example prompts:

- `Block ads on website.com and tell me which filtering rules were required to add.`
- `Open https://example.com, take a screenshot, and save it as example.png.`
- `Check whether AdGuard protection is enabled and report the enabled filters and active rule count.`
- `Allowlist example.com and verify that pages there are not blocked.`

Files you name explicitly are saved relative to the workspace root;
automatically named output files go to `.adguard-agent-mcp` there.

When you finish, ask the agent to close the browser, for example
`Close the browser session.` The agent calls `browser_close` to flush the
profile and stop and remove the session container. The host process exiting
does not stop the container.

You can also manage sessions from a terminal in the workspace directory;
see [CLI commands](#cli-commands).

## CLI commands

```bash
npx -y adguard-agent prepare      # build or update the worker image
npx -y adguard-agent list         # list sessions for the current workspace
npx -y adguard-agent close        # close the default session container
npx -y adguard-agent close-all    # close all sessions in the workspace
npx -y adguard-agent delete-data  # remove a persistent profile volume
```

See the [CLI reference](docs/reference/cli.md) for all commands, options,
and exit codes.

## Documentation

Project documentation follows [Diátaxis](https://diataxis.fr). Start at the
[documentation index](docs/README.md).

### Using AdGuard Agent

- [CLI reference](docs/reference/cli.md) — commands, options, and exit codes
- [Configuration reference](docs/reference/configuration.md) — environment
  variables, workspace, and container settings
- [AdGuard tools reference](docs/reference/tools.md) — every `adguard_*` tool
  and its inputs
- [Error reference](docs/reference/errors.md) — stable error prefixes and
  recovery steps
- [Manage sessions and persistent profiles](docs/guides/manage-sessions.md)

### How it works

- [About the architecture](docs/explanation/architecture.md)
- [About sessions and persistence](docs/explanation/session-lifecycle.md)
- [About the security model](docs/explanation/security-model.md)

### Contributing

- [Develop locally](docs/guides/develop-locally.md) — set up, build, and test
  from a repository clone
- [Run the manual QA stack](docs/guides/running-the-stack.md)
- [Run Gherkin manual tests](docs/guides/gherkin-runs.md)
- [Release and publish](docs/guides/release.md)
- [About the QA stack](docs/explanation/qa-stack.md)
- [QA fixtures](docs/reference/fixtures.md)
- [Repository layout](docs/reference/repository-layout.md)
- [Licensing and source offer](docs/reference/licensing.md)
- [Changelog](CHANGELOG.md)
- [Third-party notices](THIRD_PARTY_NOTICES.md)
- [GPL-3.0 license](LICENSE)
- [LLM agent rules](AGENTS.md)
