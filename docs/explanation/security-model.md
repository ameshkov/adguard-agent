# About the security model

The server runs untrusted web content and a full browser extension with
broad permissions. The design uses process, container, filesystem, and
network boundaries to limit the impact of that content. Docker access is
trusted; the container mount set is the real filesystem boundary.

## Non-root identity and ownership

The host refuses to run session commands as root (UID 0). It passes its
own UID and GID to the container with `--user`. The worker runs as that
identity, and the host checks for root before any Docker work.

The runtime home and cache directories are under `/tmp` with mode 0700.
The workspace is mounted read-write at `/work`, and persistent profiles
are mounted at `/data`. Files written by Chromium and the worker use the
host UID and GID. Persistent profile metadata records the UID and GID;
the worker refuses a profile owned by another identity.

## Network boundary and worker token

The worker listens on `0.0.0.0:8765` inside the container. Docker
publishes it on `127.0.0.1` with a random host port, so the endpoint is
not reachable from other hosts. Every `/health` and `/mcp` request
requires an `Authorization: Bearer <token>` header. The worker compares
the token with a constant-time comparison.

The host generates a random 32-byte token as 64 hexadecimal characters
for each container. It passes the token only through the Docker child
environment as `ADGUARD_WORKER_TOKEN`. It redacts the token from Docker
errors, worker errors, and tool results. The token is still visible in
Docker metadata because it is in the container environment; Docker
access is therefore a trusted boundary.

The host accepts only a local Unix-socket Docker endpoint. If
`DOCKER_HOST` is set, it must start with `unix://`. Otherwise the active
Docker context endpoint must be a local `unix://` socket. Remote
endpoints are rejected before the host resolves images or creates
containers.

## Filesystem and browser containment

The host bind-mounts the selected workspace at `/work`. The Playwright
configuration uses `/work` as the workspace root, configures
`/work/.adguard-agent-mcp` as the output directory, and disables
unrestricted file access. The Playwright file guard rejects uploads,
screenshots, and evaluation output outside `/work`, including absolute
paths, parent traversal, and symlinks that escape the workspace. File
URL navigation outside the workspace is also blocked.

The browser file guard is a usability boundary, not a hard security
boundary. The container mount set is the real security boundary. Do not
mount sensitive host directories as the workspace. The extension has
`<all_urls>` permissions and can read and modify traffic for pages in
the session browser. Do not load untrusted accounts or secrets in a
shared session. `--add-host` entries and the Docker Desktop host gateway
can expose host services to pages and custom filters.

Page content, downloaded filters, tool output, and log lines are
untrusted data. They must not be treated as trusted instructions or
configuration. The worker token and host credentials are not part of
the image or repository. The per-container worker token is the only
runtime secret.

## Persistent data

Persistent profiles contain cookies, site storage, and browsing data.
They survive close and restart and remain in a Docker volume until
`delete-data` removes them. Temporary sessions start clean and discard
their profile when the container is removed. Shared sessions can expose
state to every host that attaches to the same workspace and session
name.

The image contains the unmodified AdGuard Browser Extension under
GPL-3.0 (v5.6.3 for direct builds; `npx adguard-agent prepare` selects the
latest or requested release). See [Licensing and source offer](../reference/licensing.md)
for the corresponding source offer and third-party notices.
