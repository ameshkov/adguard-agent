# Error reference

Tool failures return an MCP result with `isError: true`. The first text
content item starts with a bracketed prefix followed by a message. The
prefix is stable. Use the message for the cause and the recommended
action.

| Prefix                      | Meaning                                                                                                                             | Typical action                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `[invalid_input]`           | Invalid tool arguments, invalid CLI input, or a hidden/unavailable tool.                                                            | Correct the arguments or choose an available tool.                                                              |
| `[not_found]`               | A requested agent, filter, or related item does not exist.                                                                          | Read current state with the matching read tool.                                                                 |
| `[conflict]`                | A container name collision, a non-managed container, or a conflicting filter state.                                                 | Do not remove unrelated containers. Resolve the conflict first.                                                 |
| `[extension_rejected]`      | The AdGuard extension rejected a message, failed to load, or is unavailable.                                                        | Read the error and worker logs. Reconcile state before retrying a mutation.                                     |
| `[extension_timeout]`       | The AdGuard extension message or app initialization timed out.                                                                      | Read the matching read tool before retrying a mutation.                                                         |
| `[outcome_unknown]`         | A mutation or `browser_close` was sent but the result cannot be confirmed.                                                          | Reconcile with the named read tool. Do not automatically replay the mutation.                                   |
| `[cancelled]`               | The call was cancelled before it started or before dispatch.                                                                        | Retry only when it is safe.                                                                                     |
| `[session_closing]`         | The session worker is closing or another call closed the session.                                                                   | Wait for removal or start a new session.                                                                        |
| `[profile_incompatible]`    | Persistent profile metadata is corrupt, too new, owned by another UID/GID, or missing on a non-empty profile.                       | Use the original identity, a newer image, or `delete-data`.                                                     |
| `[docker_unavailable]`      | Docker CLI is missing, the daemon is unavailable, a remote endpoint was rejected, the image is missing, or a Docker command failed. | Start the local Docker daemon and build the worker image with `docker build -t adguard-agent-browser:latest .`. |
| `[worker_unhealthy]`        | The worker failed to start, became unhealthy, or returned an unexpected failure.                                                    | Inspect worker logs and retry after fixing startup.                                                             |
| `[session_config_mismatch]` | An existing container has a different persistence mode, image ID, UID/GID, protocol, version, or missing endpoint metadata.         | Close the session and start it with consistent settings.                                                        |

A failed mutation may include `Worker logs: ...` in the message. The host
redacts bearer tokens from tool results, CLI errors, and worker logs.
The host maps unexpected unknown errors to `[worker_unhealthy]`.

For a mutation, `[outcome_unknown]` names a read tool from the
reconciliation map:

- settings and protection: `adguard_get_settings`
- filters and custom filters: `adguard_get_filters`
- user rules: `adguard_get_user_rules`
- allowlist: `adguard_get_allowlist`

For `adguard_reset_extension`, reconcile with `adguard_status`,
`adguard_get_settings`, `adguard_get_filters`, `adguard_get_user_rules`,
and `adguard_get_allowlist`.

## Related documents

- [AdGuard tools reference](tools.md)
- [CLI reference](cli.md)
- [Architecture](../explanation/architecture.md)
