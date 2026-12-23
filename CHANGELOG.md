# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [v0.3.0] - 2026-12-23

### Added

- Added `-v` and `--version` CLI options to print the package version.
- Added the package version to the CLI usage output.

## [v0.2.0] - 2026-12-23

### Added

- Added the shareable `writing-adguard-filter-rules` agent skill under
  `skills/` for composing, testing, and categorizing AdGuard filter rules,
  and documented installing it alongside the MCP server in the README.

### Changed

- Switched the worker from Playwright to Patchright 1.66.1. Patchright
  removes Playwright automation flags and CDP leaks while the worker keeps
  the Playwright MCP tools and the AdGuard extension bridge. The worker
  image now installs Patchright Chromium. `browser_evaluate` now runs in an
  isolated JavaScript world that shares the DOM but not page JavaScript
  globals. The tool description documents this behavior.

## [v0.1.4] - 2026-12-23

### Fixed

- Fixed `browser_close` Docker recovery failures to return `[outcome_unknown]`,
  clear the stale session, and close the worker client.
- Prevented Playwright output `.gitignore` handling from following workspace
  symlinks or failing successful tool calls on unusable output paths.
- Corrected documentation for CLI option syntax, prepared image versions,
  Gherkin runner prompts, worker shutdown, and third-party notices.
- Added a short CLI command summary and instructions for rerunning
  `npx adguard-agent prepare` to update the worker image to the README.

## [v0.1.3] - 2026-12-22

### Changed

- Added a README illustration and updated the README title to AdGuard Agent MCP.
- Expanded the settings tool descriptions to explain the whitelisted settings
  allowlist and list the supported keys and value rules, and linked the filter
  rule syntax and scriptlet references from the user-rule tools.
- Reworked the README installation and quick start around default session and
  workspace behavior, natural-language prompt examples, and setup instructions
  for MCP Compress Router, OpenCode, Claude Code, Codex, GitHub Copilot
  (VS Code), and other stdio MCP clients.

### Removed

- Removed the redundant first-session tutorial; the README quick start now covers
  the first-run workflow.

### Fixed

- Fixed `tools/list` to succeed before the worker image is built or when
  Docker is unavailable by returning the packaged tool catalog; tool calls
  still fail with `[docker_unavailable]` and build guidance until
  `npx adguard-agent prepare` builds the image.

## [v0.1.2] - 2026-12-22

### Added

- Added `npx adguard-agent prepare` to build the worker image from the package
  or source checkout. It resolves the latest AdGuard Browser Extension release
  and latest stable Chrome for Testing version by default and supports
  `--image`, `--adguard-version`, `--adguard-sha256`, and
  `--chrome-version` overrides.
- Added architecture-aware Chrome for Testing installation and custom AdGuard
  version and checksum build arguments to the worker image.
- Updated missing-image errors to name the `npx adguard-agent prepare`
  command and any custom image reference.

### Changed

- Changed automatically named Playwright output files to use
  `.adguard-agent-mcp` in the workspace; explicit filenames continue to
  resolve from the workspace root.
- Updated the README, CLI, configuration, tools, error, QA, and release
  documentation for `prepare` and workspace output behavior.

[unreleased]: https://github.com/ameshkov/adguard-agent/compare/v0.3.0...HEAD
[v0.3.0]: https://github.com/ameshkov/adguard-agent/releases/tag/v0.3.0
[v0.2.0]: https://github.com/ameshkov/adguard-agent/releases/tag/v0.2.0
[v0.1.4]: https://github.com/ameshkov/adguard-agent/releases/tag/v0.1.4
[v0.1.3]: https://github.com/ameshkov/adguard-agent/releases/tag/v0.1.3
[v0.1.2]: https://github.com/ameshkov/adguard-agent/releases/tag/v0.1.2
