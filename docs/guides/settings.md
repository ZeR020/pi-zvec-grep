# Settings Guide

Run `/zg` in Pi's interactive TUI to open the settings and storage panel. No configuration is required to start.

## Panel sections

| Section | Controls | Notes |
| --- | --- | --- |
| **Search** | Default limit (`3` / `4` / `5` in UI; `1..50` validated on disk), Default preview (`none` / `short` / `full`) | Applied only when a `zg` call omits `limit` or `preview`; explicit call arguments win |
| **Index** | Graph indexing (`on` default / `off`) | Shows native `zg 0.3.1` file-selection disclosure |
| **Models** | Embedding model (`auto` default, or 12 `local/*` models) | Local embeddings only; shows privacy disclosure |
| **Performance** | Warm mode (`off` default / `on`), Force refresh index, Rebuild index | Human-only actions; rebuild asks for confirmation |
| **Storage** | Project index usage & cleanup, Shared model cache usage & cleanup | Shows bytes, file count, ownership, and removability; no automatic eviction |

### Keybindings

| Mode | Keys |
| --- | --- |
| Sections & rows | `Tab` / `Shift+Tab` or `←` / `→` switch sections · `↑` / `↓` move rows · `Enter` select · `Esc` close |
| Option picker | `↑` / `↓` choose · `Enter` select · `Esc` cancel |
| Confirm rebuild / index | `Enter` confirm · `Esc` cancel |
| Index progress | `Esc` cancel running refresh/rebuild |
| Confirm cleanup | `y` (or `Y`) confirm deletion · `Esc` cancel |

## Storage location and precedence

Settings are stored privately in `<agentDir>/pi-zvec-grep/settings.json` (directory mode `0700`, file mode `0600`, schema `version: 1`), keyed by the canonical physical project root.

- **Precedence:** project override → global override → built-in default.
- **Defaults:** `graph: true`, `defaultLimit: 5`, `defaultPreview: "none"`, `warmMode: false`, `embeddingModel: undefined` (auto).
- **Concurrency:** reads are lock-free; writes are serialized per store via `settings-lock.sqlite` in the same directory so concurrent sessions do not overwrite each other.
- **Legacy keys:** older project include settings (such as `includeList` / `includeKinds`) are preserved untouched on disk and ignored.

Changing `graph` or `embeddingModel` to a different effective value displays a **pending rebuild** warning. Changes apply on the next indexed request, or immediately via `/zg` → **Performance** → **Rebuild index**.

## Supported local embedding models

The `/zg` **Models** menu offers these `local/*` references:

- `local/all-minilm-l6-v2`
- `local/bekko-256-int8`
- `local/bge-small-en-v1.5`
- `local/embeddinggemma-300m`
- `local/gte-modernbert-base`
- `local/jina-embeddings-v2-base-code`
- `local/multilingual-e5-small`
- `local/nomic-embed-text-v1.5`
- `local/potion-code-16m-v2`
- `local/potion-multilingual-128m`
- `local/potion-retrieval-32m`
- `local/qwen3-embedding-0.6b`

Only `local/*` references matching the supported pattern can be saved; remote embedding models are rejected.

## Optional Warm mode

Direct mode is the low-memory default. For repeated indexed lookups (`search`, `callers`, `callees`), a human can enable **Warm mode** in `/zg` → **Performance** (project or global, default `off`).

- **Lazy startup & idle shutdown:** nothing starts at Pi launch, on `help`, standalone `status`, `/zg` open, or `exact` searches. An owned temporary `zg --server run` starts inside your configured shell on the first eligible indexed lookup and shuts down automatically **5 minutes (`300,000 ms`)** after the last active request finishes, when disabled, when the index changes, or when the owning Pi process exits.
- **Memory trade-off:** measured RSS on pinned `0.3.1` is ~33 MiB before indexed use, ~235 MiB after status, and ~360–508 MiB across active indexed runs. Memory is released by stopping rather than degrading search quality.
- **Isolation & sharing:** binds only to an ephemeral `127.0.0.1` loopback port with a private `0700` `ZVEC_GREP_HOME` and `0600` Bearer token file inside the configured shell's runtime directory. Never discovers or stops unrelated/global daemons. Sharing is process-local coalescing only, scoped by physical root, shell configuration, binary, model cache, model/graph/scan identity, and verified manifest revision.
- **Readiness, writes, and fallback:** `exact` searches and all index writes (`--index`, refresh, rebuild) stay direct and are never replayed. Internal readiness checks (`--status --check-ready`) stay direct unless an owned compatible warm server is already running; in that case readiness reuses it without starting a new one. Warm supervision requires **Bash 4+** in the configured shell (non-Bash shells such as `dash` or `zsh` degrade safely to direct mode). Genuine warm transport unavailability falls back to direct mode through the configured shell; trust, local-only policy, working-directory, model-cache lock, auth, and staleness errors fail closed without fallback.

## Storage and cleanup

`/zg` → **Storage** shows retained sizes and ownership for the per-project `.zvec-grep/` index and the shared local model cache. There is **no automatic eviction or unattended deletion** — cleanup always requires pressing `y` on the confirmation screen.

- **Cache selection:** resolves through the configured shell (never host-only environment variables). Inside `dev-shell` (`DEV_SANDBOX=1` with `/dev-cache` present), state and models use `/dev-cache/zvec-grep/state` and `/dev-cache/zvec-grep/models`. Otherwise explicit configured-shell `ZVEC_GREP_HOME` / `ZVEC_GREP_MODEL_CACHE` values apply.
- **Project index cleanup:** verifies the pinned `0.3.1` native layout under the checkout lock before deleting anything, removes only verified files and empty verified directories, and preserves `.zvec-grep/pi-zg` extension/lock artifacts and unrelated entries. Unrecognized layouts fail closed.
- **Shared model cache cleanup:** requires the confirmed path to refer to the same directory inside and outside the configured shell. The shell wrapper must preserve file descriptor 3 for lock coordination. Cleanup takes an exclusive lock and removes only files listed in a valid `.zvec-grep-artifacts-<fingerprint>.complete` marker with matching file metadata. It refuses ambiguous, symlinked or in-use targets and keeps the cache root and unrelated files.
