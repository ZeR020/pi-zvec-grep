# Usage Guide

`pi-zvec-grep` registers one typed agent tool (`zg`) and ships lightweight skill guidance (`skills/pi-zvec-grep/SKILL.md`). Ordinary Pi `grep`, `find`, and `read` remain the fastest path for known exact targets.

## When to use `zg` vs. `grep`/`read`

| Goal | Recommended tool | Builds index? |
| --- | --- | --- |
| Known literal text, file path, or symbol location | `grep` / `read` (or `zg` `exact`) | No |
| Unfamiliar concept, cross-file behavior, or unknown naming | `zg` `search` | Yes (first use) |
| Resolved callers or callees of a symbol | `zg` `callers` / `callees` | Yes (first use) |
| Inspect index state without mutating anything | `zg` `status` | No |
| Read tool reference topics | `zg` `help` | No |

## Realistic prompt examples

Ask Pi naturally — you do not need to mention `zg` parameters:

- **Discovery:** *"Where do we enforce project trust before running shell commands?"*
- **Cross-file + graph:** *"Where do we validate session expiration, and which functions call that helper?"*
- **Scoped exact lookup:** *"Find literal occurrences of `ZG_QUERY_STALE` under `src/`."*

## Operations and parameters

| Operation | Required fields | Optional fields | Indexing |
| --- | --- | --- | --- |
| `search` | At least one of `hybrid`, `lexical`, `vector` (`string` or `string[]`, max 8 groups, max 2,000 chars each) | `fuse` (`boolean`), `globs` (max 32), `types` (max 20), `symbolTypes`, `preferSymbol` (`boolean`), `limit` (`1..50`, default `5`), `preview` (`"none"` \| `"short"` \| `"full"`, default `"none"`) | Automatic on demand |
| `exact` | `pattern` (`string`) | `mode` (`"literal"` default \| `"regex"`), `globs`, `types`, `limit` (`1..50`, default `5`) | Never |
| `callers` | `symbol` (`string`, max 500 chars) | `globs`, `limit` (`1..50`, default `5`) | Automatic on demand |
| `callees` | `symbol` (`string`, max 500 chars) | `globs`, `limit` (`1..50`, default `5`) | Automatic on demand |
| `status` | — | — | Never (read-only) |
| `help` | — | `topic`: `search`, `exact`, `callers`, `callees`, `status`, `maintenance`, `safety` (aliases: `index`/`refresh`/`rebuild`/`manage` → `maintenance`; `overview`/`all`/`help` → full help) | Never |

Manual maintenance operations (`index`, `refresh`, `rebuild`, `manage`) are denied to the agent tool (`ZG_FORBIDDEN`). Use `/zg` in the Pi TUI for manual refresh, rebuild, or storage cleanup.

### Tool call examples

Conceptual hybrid search with fused ranking and short previews:

```json
{
  "operation": "search",
  "hybrid": ["session expiration check", "token ttl validation"],
  "fuse": true,
  "types": ["typescript"],
  "symbolTypes": ["function"],
  "limit": 5,
  "preview": "short"
}
```

Exact regex lookup without building or touching an index:

```json
{
  "operation": "exact",
  "pattern": "ZG_[A-Z_]+",
  "mode": "regex",
  "globs": ["src/**/*.ts"],
  "limit": 10
}
```

Call graph lookup:

```json
{
  "operation": "callers",
  "symbol": "validateSession",
  "globs": ["src/**/*.ts"]
}
```

Read-only index inspection:

```json
{
  "operation": "status"
}
```

## Working with results

- **Compact defaults:** default `limit` is `5` and default `preview` is `"none"` (one matching line per hit). Saved `/zg` defaults apply only when a tool call omits `limit` or `preview`; explicit arguments on the call always win.
- **Fusion and groups:** set `fuse: true` to combine multiple query groups into one ranked list. Without `fuse`, each group is returned with separate group boundaries.
- **Narrowing filters:** `globs` and `types` only narrow native `@zvec/zvec-grep@0.3.1` file selection. Positive exact globs are post-filtered rather than passed straight to `--rg`, so they cannot pull ignored files into results.
  - Supported `symbolTypes`: `alias`, `class`, `enum`, `function`, `interface`, `module`, `value`.
  - Supported `types`: `bash`, `c`, `cpp`, `csharp`, `css`, `csv`, `dockerfile`, `go`, `html`, `java`, `javascript`, `json`, `jsonc`, `jsx`, `kotlin`, `less`, `makefile`, `markdown`, `mdx`, `php`, `python`, `rst`, `ruby`, `rust`, `scala`, `scss`, `sql`, `svelte`, `swift`, `text`, `toml`, `tsx`, `typescript`, `vue`, `xml`, `yaml`.
- **Bounds and sanitization:** terminal control characters are sanitized, line lengths and detail lines are bounded (up to 500 chars per hit text, 60 detail lines, 5,000 chars of rendered evidence text), and truncation warnings disclose omissions.
- **Graph limits:** `callers` and `callees` include only resolved edges. Empty, ambiguous, unresolved, unverified, or filtered graph results are marked **inconclusive** — not proof that no relationship exists. Cross-check with `exact` or `grep`.
- **Verify against source:** treat `zg` output as ranked hints and read the source lines before editing or drawing conclusions.

## Optional skill guidance

`skills/pi-zvec-grep/SKILL.md` provides brief guidance on when to pick `zg` vs. `grep`/`read`, fusion, graph caveats, and source verification. Agents do not need to load the skill before calling `zg`.

## Using with read-only subagents

Allowlisting `zg` gives a subagent access to search, not manual maintenance or configuration. **Indexed searches can still write to disk**, including building or refreshing the index and downloading a local model. If your profile requires strictly read-only filesystem access, do not allowlist `zg`.

`pi-subagents` matches the short package name even for scoped packages. Do not install another extension with the same short name alongside this one if you rely on name-based allowlisting.

Access is opt-in. For `@tintinweb/pi-subagents@0.27.0`, a read-only profile must explicitly allowlist `pi-zvec-grep`:

```yaml
extensions: pi-zvec-grep
tools: read, grep, find, ls, ext:pi-zvec-grep/zg
skills: false
```

`pi-zvec-grep` never modifies subagent profiles or skill lists on its own. Other subagent frameworks and versions are not verified.
