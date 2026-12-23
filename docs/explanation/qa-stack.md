# About the QA stack

The QA stack exercises the AdGuard Agent end-to-end with real
Docker containers, Chromium, and the bundled AdGuard Browser Extension.
It consists of:

- the host CLI built to `dist/cli.js`, which speaks stdio MCP and
  manages session containers;
- one worker container per named session, running Chromium with the
  AdGuard extension and exposing the worker HTTP MCP endpoint on
  loopback only;
- a deterministic fixture HTTP server in `qa/scripts/fixture-server.ts`
  serving pages and filter lists from `qa/fixtures/`;
- a host workspace mounted at `/work` in the worker, used for
  screenshots, evaluation output, and file uploads.

The manual plans live as Gherkin feature files in `qa/features/` (see
[Gherkin runs](../guides/gherkin-runs.md)). They check behavior that is
most meaningful against the real stack: live extension persistence,
real page blocking, browser tool boundaries, container reuse and
cleanup, persistent profile volumes, and CLI session management.

The QA tooling is TypeScript executed directly by Node.js type stripping
there is no build step for the runner or helper scripts, and it requires
Node.js 26 (`qa/package.json`). The host server and worker image are
still built from the repository before a manual run.

The fixture server uses port 8099 so the plans can refer to
`http://host.docker.internal:8099`. Inside the macOS sandbox VM the
Docker engine runs on the host, so the fixture server starts a small
proxy container that publishes the port on the host and forwards to the
VM, mirroring the automated integration fixture setup. Every scenario
is deterministic and does not depend on external sites.

The worker container reaches the fixture server through
`host.docker.internal`. Built-in AdGuard filter scenarios also map
`doubleclick.net` to `host-gateway` with `--add-host`. The scenario
loads `builtin-ad-fixture.html` through `host.docker.internal:8099`, and
the page requests `gpt.js` through `doubleclick.net:8099`, so the
blocked request resolves to the local fixture instead of a real site.
See [Fixtures](../reference/fixtures.md) for the pages and filter lists.
