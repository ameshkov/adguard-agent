# About the architecture

AdGuard Agent separates an MCP-facing host process from a worker
container that runs Chromium and the AdGuard Browser Extension. The
separation keeps browser processes, extension files, and persistent
profiles out of the host process. It also lets a host process exit
without losing the browser session.

## The two processes

The host process is the stdio MCP server and CLI. It speaks MCP to the
client, resolves the workspace and session identity, manages the Docker
container, and calls the worker over a loopback HTTP MCP endpoint. It
does not launch Chromium or load the extension.

The worker container runs Node.js with one Chromium context and the
unmodified AdGuard Browser Extension. It exposes a bearer-authenticated
HTTP server with `/health` and `/mcp`. It also hosts the Playwright MCP
bridge in-process and the AdGuard tool handlers. The first tool request
starts the container lazily when the worker image is available. If Docker
or the image is unavailable, `tools/list` returns the packaged tool catalog
and tool calls fail with `[docker_unavailable]`.

## Layers and dependency flow

The code is organized by responsibility:

- `src/cli.ts` parses CLI arguments, validates workspace, session, image,
  and host identity, and dispatches serve or session management commands.
- `src/host/` owns the stdio MCP runtime, session attachment, Docker CLI
  calls, worker health and MCP client, and deterministic session names.
- `src/shared/types.ts` holds protocol constants, tool result aliases,
  error prefixes, and the mutation reconciliation map.
- `src/worker/main.ts` serves the worker HTTP MCP endpoint, creates HTTP
  sessions, enforces the bearer token, and coordinates shutdown.
- `src/worker/` owns the browser context, Playwright bridge, profile
  metadata, and serialized call queue.
- `src/worker/adguard/` owns extension messages, settings, transforms,
  durability checks, and the fifteen AdGuard tools.
- `qa/` and `docs/` hold manual QA tooling and documentation.

The dependency direction is:

```text
CLI and stdio MCP client
        |
        v
host runtime, Docker adapter, worker client
        |
        v
worker HTTP MCP server
        |
        v
worker tool core: queue, browser, Playwright, profile
        |
        v
AdGuard bridge, tools, durability, settings
        |
        v
Chromium and AdGuard Browser Extension
```

Host code depends on `src/shared/` and never on worker modules. Worker
code depends on `src/shared/` and never on host modules. The extension
protocol stays behind `src/worker/adguard/bridge.ts` and
`src/worker/adguard/messages.ts`.

## Shared browser context

Each worker session has one Chromium persistent context with the
extension loaded. The worker launches and drives Chromium with Patchright
instead of Playwright. Patchright removes Playwright automation flags and
CDP leaks while keeping the Playwright API. Patchright runs JavaScript
evaluation from the automation API in an isolated world by default. The
worker keeps this default for `browser_evaluate`: the evaluated code
shares the DOM with page scripts but not their JavaScript globals. The
AdGuard extension bridge passes `isolatedContext: false` so it runs in the
extension page main world and can use `chrome.runtime`,
`chrome.storage`, and `chrome.i18n`. Playwright tools and AdGuard tools
use that same context, so a user rule, filter setting, or protection
change affects the pages opened through the Playwright tools. The worker
serializes all tool calls through `SerialQueue`. A second host attached to
the same worker shares the browser and extension state, and its calls
enter the same queue.

The queue supports cancellation before dispatch and deadlines for active
calls. A call cancelled before it starts returns `[cancelled]` without
touching the browser. A mutation that was already sent and then fails
or times out returns `[outcome_unknown]`; the host does not replay it.

## Playwright bridge

The worker creates a `@playwright/mcp` connection in-process with an
in-memory transport. It passes the shared browser context getter and
uses `/work` as the working directory. The bridge configures
`/work/.adguard-agent-mcp` as the output directory for automatically named
files. Playwright MCP creates that directory on the first automatic
output, and the bridge adds `.gitignore` there. Explicit file names
resolve from `/work`. The bridge lists Playwright tools, hides
`browser_run_code_unsafe` and `webmcp_*`, and forwards other tool calls.
The host applies the same hidden-tool filter as a second boundary.

## AdGuard bridge and durability

The AdGuard bridge opens the extension popup page and sends runtime
messages through `chrome.runtime.sendMessage`. It bounds each message
with a timeout and abort signal and classifies transport, readiness, and
rejection errors. The AdGuard tool handlers validate input with strict
Zod schemas, map operations to extension messages, and wait for the
expected change to appear in persisted extension storage before they
report success.

The durability layer reads extension storage keys such as settings,
filter states, groups, custom filters, allowlist domains, and trusted
documents. Reset verification checks that defaults and empty collections
were persisted. The browser profile stores Chromium and extension data.
Temporary sessions use `/tmp/profile`; persistent sessions use a Docker
volume mounted at `/data` with profile metadata at `/data/meta.json`.

## Failure boundaries

The host converts errors into MCP tool results with stable prefixes. The
Docker adapter maps Docker failures to `[docker_unavailable]` and
redacts bearer tokens. The attach layer checks managed labels, image ID,
persistence mode, UID/GID, worker health, protocol, and version before
reuse. The worker maps extension and browser failures to
`[extension_rejected]`, `[extension_timeout]`, `[outcome_unknown]`, or
`[worker_unhealthy]`.

See the [security model](security-model.md) for the trust boundaries and
the [session lifecycle](session-lifecycle.md) for container and profile
state transitions.
