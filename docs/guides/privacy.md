# Privacy and Scope

Understand how `pi-zvec-grep` handles project trust, embeddings, file selection, and indexes before indexing sensitive repositories.

## Local embeddings vs. model provider exposure

- **Embeddings are local-only:** local model downloads are allowed, but sending repository source code to a remote embedding endpoint is blocked. Existing remote indexes, grants, credentials, or remote endpoint configurations in the configured shell fail closed without network requests or mutation.
- **Results may reach your Pi model provider:** `zg` returns file paths, line numbers, matching lines, and requested preview snippets to the Pi agent session. Anything returned by the tool can be sent to your configured Pi model provider.

## Project trust and containment

- **Trusted current project only:** `zg` resolves the nearest physical Git checkout/worktree root only when both Pi project trust and configured-shell coverage cover it; otherwise it stays in the trusted current directory (including non-Git folders). Trusting a subdirectory never grants trust to a parent directory.
- **Linked worktrees:** each linked Git worktree maintains its own `.zvec-grep/` index.
- **Path containment:** every returned path must stay inside the physical project root, traverse real directories only (no symlink escape), and never expose `.git` or `.zvec-grep` internals.
- **Local Git ignore hygiene:** `.zvec-grep/` is added to local Git `info/exclude` when writable (never tracked `.gitignore`). If `info/exclude` is read-only, unsafe, or unresolved, `zg` emits a notice instead of modifying tracked files or bypassing the check.
- **No host/PATH fallback:** `zg` runs only the pinned `@zvec/zvec-grep@0.3.1` binary through Pi's configured shell.

## Native `@zvec/zvec-grep@0.3.1` file selection

The pinned engine owns default file selection for new indexes, exact searches, indexed queries, and graph retrieval. Query `globs` and `types` only narrow that native selection (positive exact globs are post-filtered rather than passed to `--rg` so they cannot force ignored files into results). Agents cannot pass raw flags or widen file selection.

**Important differences to understand before indexing:**

- **Nested Git repositories** can be included by the pinned engine.
- **Local `.git/info/exclude`** is not honored during indexing in the same way as Git.
- **No extra secret exclusion guarantee:** there is no extension-level guarantee excluding `.env`, private keys, credentials, or other sensitive files.

Review sensitive workspaces before searching. `exact` avoids building an index, but matching lines can still enter the conversation.

## Migration and existing indexes

On first indexed use, verified compatible local `.zvec-grep/` indexes (including user-created ones and older `pi-zg` indexes with custom scan rules) are updated to native default file selection (`--reset-paths`) and the effective `graph` setting.

- This can change the file coverage seen by other `zg` clients sharing the same checkout's `.zvec-grep/` index and may trigger a rescan or rebuild.
- Compatible local indexes keep their existing local embedding model unless you change it in `/zg`.
- Incompatible, unknown, or remote-configured index states are protected read-only and reported without mutation.
- Legacy project include settings stored in `settings.json` are preserved untouched on disk and are no longer applied.
- `/zg` shows pending rebuilds. The next indexed request applies them. If a check detects changed trust, settings or index state during a request, the extension discards the results. A file can still change after the check, so read the relevant lines before making edits.

## Warm mode and storage boundaries

- **Warm mode (default off):** when enabled by a human in `/zg` → **Performance**, runs an owned temporary `zg --server` bound to an ephemeral `127.0.0.1` loopback port with a private `0700` `ZVEC_GREP_HOME` and `0600` Bearer token file inside the configured shell. Never discovers or stops unrelated daemons.
- **Shared model-cache locking:** model-consuming operations (`--index` variants, hybrid/vector searches) hold a shared kernel lock (`flock`) on the configured cache directory so confirmed cleanup cannot race with active model use.
- **Manual cleanup only:** there is no age-based eviction or background deletion. See [Settings guide — Storage and cleanup](settings.md#storage-and-cleanup) for exact ownership checks.
