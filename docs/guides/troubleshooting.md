# Troubleshooting

When `zg` cannot run safely, it fails closed with an explicit error code and never retries through a host or `PATH` executable. You can always fall back to ordinary Pi `grep`, `find`, and `read`.

## Common error codes

| Code | Cause | What to do |
| --- | --- | --- |
| `ZG_UNTRUSTED` / `ZG_PROJECT_DENIED` | Project is not trusted in Pi, or configured shell does not cover the root | Trust the current project in Pi and confirm your configured shell can enter that physical directory |
| `ZG_FORBIDDEN` | Agent attempted manual `index`, `refresh`, `rebuild`, or `manage` | Use `/zg` in Pi's interactive TUI for manual maintenance or cleanup |
| `ZG_CONFIRMATION_REQUIRED` | Cleanup attempted without interactive UI confirmation | Confirm deletion with `y` inside `/zg` → **Storage** |
| `ZG_INVALID` / `ZG_QUERY_INVALID` | Invalid operation field, unsupported `type`/`symbolType`, or invalid `limit`/`preview` | Check [Usage guide](usage.md) or run `zg` with `operation: "help"` |
| `ZG_PACKAGE_ERROR` | Packaged `@zvec/zvec-grep@0.3.1` files missing or incompatible | Reinstall the package; no system `zg` fallback is used |
| `ZG_SHELL_SETTINGS` | Pi `shellPath` or `shellCommandPrefix` is empty, malformed, or unavailable | Fix Pi's shell configuration; `zg` refuses to assume a default host shell |
| `ZG_WORKING_DIRECTORY` | Configured shell did not run inside the authorized physical project directory | Check `shellPath` and `shellCommandPrefix` (for example wrapper scripts or `cd` commands) |
| `ZG_LOCAL_ONLY` | Remote embedding config, endpoint, or credentials detected in the configured shell | Remove remote embedding configuration from the shell/global `zg` config; local embeddings only |
| `ZG_MODEL_CACHE_LOCK` | Configured shell could not acquire `flock` on the configured model cache (or path is unsafe/relative/`..`) | Install `util-linux` `flock` in the configured shell, or use a valid absolute cache path without `..` |
| `ZG_INDEX_BLOCKED` | Index is remote-configured, incompatible, or unknown | Inspect with `zg` `status`; resolve or clean up manually in `/zg` — no automatic mutation runs |
| `ZG_INDEX_BUSY` | Another process holds the checkout index lock | Wait for the active index operation to finish and retry |
| `ZG_INDEX_FAILED` / `ZG_QUERY_ERROR` | Engine build or query failed | Check index status and shell health, then retry; stale results are not returned |
| `ZG_INDEX_STALE` / `ZG_QUERY_STALE` | Trust, settings, or index manifest revision changed during the request | Retry after the update completes |
| `ZG_QUERY_PARSE` / `ZG_PROTOCOL_ERROR` | Unexpected or incomplete output from `zvec-grep` | Verify the pinned `@zvec/zvec-grep@0.3.1` install and retry |
| `ZG_WARM_AUTH` | Warm server authentication failed | Retry or disable **Warm mode** in `/zg` → **Performance** |
| `ZG_CANCELLED` | Request was aborted before completion | Retry; no partial evidence or detached background build is left running |
| `ZG_SETTINGS_ERROR` | Invalid or oversized `settings.json`, or write lock contention | Check `<agentDir>/pi-zvec-grep/settings.json` (must be a regular file, `version: 1`) or retry save |
| `ZG_STORAGE_*` | Cleanup target is unsafe, unowned, ambiguous, in-use, or missing confirmation | Review the reason in `/zg` → **Storage**; unlisted or symlinked files are intentionally kept |

## Frequent issues

### Local Git `info/exclude` notices

If `zg` prints a notice that local Git `info/exclude` is read-only, unsafe, unresolved, or unavailable, tracked `.gitignore` is never edited. Add `/.zvec-grep/` to your local Git exclude file manually if you want it hidden from `git status`.

### Warm mode falls back to direct mode

Warm mode degrades safely to direct mode when:

- the configured shell is not **Bash 4+** (for example `dash` or `zsh`), or
- the warm transport is genuinely unavailable.

Policy, trust, working-directory, `flock`, authentication, and staleness errors never fall back silently — they fail closed.

### Graph results are marked inconclusive

`callers` and `callees` only report resolved call edges. If edges are unresolved, unverified, or filtered out, the result is marked **inconclusive**. Cross-check with `zg` `exact` or Pi `grep` before assuming a symbol has no callers or callees.

### Storage cleanup refuses to remove files

- **Project index:** cleanup refuses unrecognized layouts or unexpected nested entries rather than deleting unknown data.
- **Shared model cache:** cleanup removes only files listed in valid `.zvec-grep-artifacts-<fingerprint>.complete` markers with matching stamps. Extra generated files (such as a tokenizer config) may remain and be reported rather than deleted.
- If you're using a shell wrapper, check that it can see the same target path as Pi. For shared cache cleanup it must also preserve file descriptor 3. If the extension cannot verify the lock, it refuses to delete files.

### Cancellation and long first index

The first indexed query on a new workspace downloads the local embedding model (if uncached) and builds the graph-enabled index. Cancelling stops the active request cleanly without returning partial evidence or detaching a background build.
