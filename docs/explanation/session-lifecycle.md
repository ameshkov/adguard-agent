# About sessions and persistence

A session connects a workspace and a session name to one Docker worker.
The host can exit and start again while the worker, browser, and
extension state remain alive. This document explains how the host
identifies, reuses, closes, and persists sessions.

## Session identity

The host computes `workspace + "\0" + sessionName`, hashes it with
SHA-256, and uses the first 12 hexadecimal characters for names. The
container name is `adguard-agent-<session-slug>-<hash>`. The persistent
volume name is `adguard-agent-data-<hash>`. The canonical container labels
include the managed flag, session name, workspace path, persistence
mode, image reference, UID, and GID.

The workspace path is resolved to its real path before hashing. Two
paths that point to the same directory produce the same session
identity. A different session name or workspace produces a different
container and volume.

## Lazy start and reuse

The host starts no container when it loads the stdio server. The first
tools request resolves the session and starts a worker if none exists.
The host generates a random bearer token, runs the container with the
workspace mount and optional persistent volume, waits for worker health,
and opens the worker MCP client.

When a container with the canonical name already exists, the host
inspects its labels and image ID. It rejects an unrelated container with
`[conflict]` and a mismatched configuration with
`[session_config_mismatch]`, leaving the container untouched. A matching
healthy container is reused. A container that is still closing is
polled until it disappears or the closing wait expires.

The host process exit closes its worker MCP client and ends its stdio
session. It does not stop the container. A later host with the same
workspace and session name attaches to the same browser, extension
state, and container.

## Closing a session

`browser_close` is a host-managed close operation. The host sends the
close request to the worker, stops the pinned container ID with Docker,
and waits for removal. If forced termination is required, or if the
worker request fails while the container is stopped, the host reports
`[outcome_unknown]` because the profile flush cannot be verified. Forced
termination prints a warning that `profile flush may be incomplete`.

While a close is in progress, the worker sets its state to `closing`,
rejects new calls with `[session_closing]`, and drains or cancels queued
calls. Other hosts attached to the same worker see the same closing
state. `browser_close` recovery pins the container ID so it does not stop
a replacement container that reuses the canonical name.

CLI `close` stops one session container. CLI `close-all` stops every
managed session container in the workspace and leaves other workspaces
running. Both wait for removal and force-remove a stuck container with
the same warning.

## Temporary and persistent profiles

Temporary sessions use a fresh browser profile at `/tmp/profile` inside
the container. Removing the container discards it.

Persistent sessions mount the named volume at `/data` and set the
profile directory to `/data/profile`. The worker writes profile
metadata to `/data/meta.json` atomically. Metadata contains the profile
version, worker version, extension version, Chromium version, UID, and
GID. On startup, the worker verifies ownership and version compatibility
before launching Chromium. A corrupt or missing metadata file on a
non-empty profile, a newer profile version, a missing migration, or a
UID/GID mismatch returns `[profile_incompatible]`. The message tells the
caller to use the original identity, a newer image, or `delete-data`.

`delete-data` checks that the container is not running, then removes the
session volume. It is safe to run it after a close when the profile is
no longer needed. A session container is removed with `--rm`, but the
persistent volume remains until `delete-data`.

## Worker shutdown

The worker handles `SIGTERM` and `SIGINT`. It closes the queue, waits up
to the shutdown grace period, closes Chromium and the profile, closes
the Playwright bridge, stops accepting new HTTP MCP sessions, and waits
briefly for active responses before closing the HTTP server. The worker
also removes its runtime home and cache directories under `/tmp` with
private mode and reaps idle HTTP MCP sessions.

See [Manage sessions and persistent profiles](../guides/manage-sessions.md)
for the task steps and [CLI reference](../reference/cli.md) for all
commands.
