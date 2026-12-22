# Fixtures

`qa/scripts/fixture-server.ts` serves the deterministic files under
`qa/fixtures/` on port 8099. The worker reaches them at
`http://host.docker.internal:8099`. Start it with `pnpm qa:fixtures`.
Inside the macOS sandbox VM the script starts a proxy container that
publishes host port 8099 and forwards to the VM process.

| Path                       | Served content                                                                    |
| -------------------------- | --------------------------------------------------------------------------------- |
| `/index.html` (and `/`)    | Static page with `#fixture-heading` text `AdGuard Agent QA Fixture`               |
| `/ad-fixture.html`         | Page that loads `/ad-script.js`, which sets `window.__fixtureAdLoaded = true`     |
| `/ad-script.js`            | Script setting `window.__fixtureAdLoaded = true`                                  |
| `/upload.html`             | Page with `#file-input` that sets `window.__uploadedFile` to the chosen file name |
| `/filters/block-ad.txt`    | Filter list containing `                                                          |     | host.docker.internal^$script` |
| `/builtin-ad-fixture.html` | Page that loads `http://doubleclick.net:8099/tag/js/gpt.js`                       |
| `/tag/js/gpt.js`           | Script setting `window.__builtinAdLoaded = true`                                  |

The fixture server sets `Cache-Control: no-store` and returns 404 for
missing paths. Paths are resolved only within `qa/fixtures/`.

## Built-in filter scenario

`TC-ADGUARD-6` maps `doubleclick.net` to the Docker host gateway so the
browser resolves it locally instead of contacting the internet:

```bash
pnpm qa:mcp -- --session qa-adguard-6 \
  --add-host doubleclick.net:host-gateway \
  call adguard_status '{}'
```

With the English filter list enabled by default (filter id 2), the
`gpt.js` request is blocked and `window.__builtinAdLoaded` stays
false. Disabling filter 2 lets the request load the local fixture; enabling
it blocks the request again. The mapping must be present when the session
container starts, so start the session with `--add-host` or clean up and
start it fresh if it already exists.

## Workspace and uploads

The files visible at `/work` in the worker are the host directory passed
to the helper (default `qa/output/workspace`). For `TC-BROWSER-4`, create
`upload.txt` there before running the scenario:

```bash
printf 'fixture upload content\n' > qa/output/workspace/upload.txt
```

Screenshots and evaluation output with a `filename` are written into the
same workspace; absolute paths, parent traversal, and symlinks escaping
the workspace are rejected.
