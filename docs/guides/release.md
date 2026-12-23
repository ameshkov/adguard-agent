# Release and publish

The release workflow publishes the `adguard-agent` host CLI package to
npm. The worker image is built from the source checkout and is not
published by this workflow.

## One-time setup: first publish and npm Trusted Publishing

Publishing after the first release authenticates through npm Trusted
Publishers (OIDC); there is no `NPM_TOKEN` secret to manage.

1. Publish the first version manually from a source checkout:

   ```bash
   npm login
   npm publish --access public
   ```

   The `prepublishOnly` script runs `pnpm check`, and `prepack` builds
   `dist/`.

2. Open the package access settings on npmjs.com:
   `https://www.npmjs.com/package/adguard-agent/access`.
3. Under **Trusted publishing**, choose GitHub Actions and configure:
   - Organization or user: `ameshkov`
   - Repository: `adguard-agent`
   - Workflow filename: `publish.yml`
   - Environment: leave empty
   - Allowed actions: enable direct `npm publish` publishing
4. Save. A new trusted publisher configuration must complete its first
   publish within two days.
5. Optionally restrict token publishing under **Publishing access** to
   **Require two-factor authentication and disallow tokens**.

The workflow uses Node.js 26, which includes npm 11.19.0 and meets the
npm CLI requirement for Trusted Publishing.

## Prepare the release

1. Update `CHANGELOG.md`: move the `[Unreleased]` entries under a new
   `## [vX.Y.Z] - YYYY-MM-DD` section, leave a fresh `[Unreleased]` section,
   and update the link references.
2. Set the target version in `package.json`.
3. Update `docs/reference/licensing.md`, `THIRD_PARTY_NOTICES.md`, and
   release-contract tests if the bundled AdGuard extension changes. Update
   `README.md` only if landing-page text changes.
4. Run the full local check:

   ```bash
   pnpm check
   pnpm test:integration
   ```

5. Commit the release change, including `package.json` and `CHANGELOG.md`.

## Publish a version tag

Create and push a tag that starts with `v`:

```bash
git tag v0.1.0
git push origin v0.1.0
```

The tag push starts `.github/workflows/publish.yml`. The workflow runs
`pnpm install --frozen-lockfile`, `pnpm check`, and then
`npm publish --provenance --access public`. npm authenticates through
GitHub Actions OIDC and attaches provenance automatically.

## Publish manually

Run the **Publish to npm** workflow from GitHub Actions with
`workflow_dispatch`. It runs the same checks and publishes the current
package version through the same Trusted Publisher entry.

## Verify the package

```bash
npm view adguard-agent version
npx -y adguard-agent@latest --help
```

The published package contains the host CLI, build context files,
`README.md`, `LICENSE`, and `THIRD_PARTY_NOTICES.md`. Users install the
host CLI from npm, then build the worker image with:

```bash
npx -y adguard-agent prepare
```

The command selects the latest AdGuard Browser Extension release and the
latest stable Chrome for Testing version. Users can pin versions with
`--chrome-version` and `--adguard-version`.
