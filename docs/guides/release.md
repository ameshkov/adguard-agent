# Release and publish

The release workflow publishes the host CLI package to npm. The worker
image is built from the source checkout and is not published by this
workflow.

## Prepare the release

1. Set the target version in `package.json`.
2. Update `README.md`, `THIRD_PARTY_NOTICES.md`, and release-contract
   tests if the bundled AdGuard extension changes.
3. Run the full local check:

   ```bash
   pnpm check
   pnpm test:integration
   ```

4. Commit the release change.

## Publish a version tag

Create and push a tag that starts with `v`:

```bash
git tag v0.1.0
git push origin v0.1.0
```

The tag push starts `.github/workflows/publish.yml`. The workflow runs
`pnpm install --frozen-lockfile`, `pnpm check`, and then
`pnpm publish --no-git-checks` with `NODE_AUTH_TOKEN` from the
`NPM_TOKEN` repository secret. The package uses npm provenance through
the workflow `id-token: write` permission.

## Publish manually

Run the **Publish to npm** workflow from GitHub Actions with
`workflow_dispatch`. It runs the same checks and publishes the current
package version.

## Verify the package

```bash
npm view adguard-mcp version
```

The published package contains the host CLI, `README.md`, `LICENSE`, and
`THIRD_PARTY_NOTICES.md`. Users install the host CLI from npm, then
build the worker image from a source checkout:

```bash
docker build -t adguard-mcp-browser:latest .
```
