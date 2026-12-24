---
name: pi-zvec-grep
description: Use when searching unfamiliar code concepts, cross-file behavior, or call relationships with the native zg tool; use ordinary grep/read for known exact targets and verify returned evidence against source.
---

# pi-zvec-grep

`zg` is an optional discovery tool backed by the pinned local `zvec-grep` engine. It is not mandatory: ordinary `grep`, `find`, and `read` remain the fastest path for known exact targets.

## Choose the operation

- **Discovery:** Use `zg` `search` for unfamiliar concepts, cross-file behavior, or naming you do not know. Combine `hybrid`, `lexical`, or `vector` queries. `fuse` enables fusion of multiple query groups into one ranked list; without `fuse`, each group is reported separately. Narrow with `globs`, `types`, `symbolTypes`, and `preferSymbol`.
- **Known exact text:** Use ordinary `grep`/`read`, or `zg` `exact` for a literal/regex lookup. `exact` does not need or build an index and uses native `zg` file selection with narrowing filters within the trusted project root.
- **Call graph:** Use `callers` or `callees` with an exact symbol name. Results contain only resolved edges. An empty, ambiguous, or unresolved result is **inconclusive**, not proof of absence—cross-check with `exact`/`grep` or a more qualified symbol.
- **Status/help:** `status` is read-only and never triggers indexing; `help` lists typed fields, and `help` with `topic` (`search`, `exact`, `callers`, `callees`, `status`, `maintenance`, `safety`) returns focused guidance. Avoid manual maintenance operations; retrieval performs authorized automatic index setup/refresh when needed and reports actionable notices such as read-only local Git `info/exclude` or native scan coverage changes.

## Working with results

- Default output is compact: a few ranked locations with one matching line. Requested `preview` multiline detail, multi-group boundaries, and verified graph definitions and call sites are retained in tool output. Increase `limit` or request `preview: "full"`/`"short"` only when needed; truncated or incomplete evidence reports warnings/omissions, and graph results with filtered, unverified, or unresolved edges are marked inconclusive.
- File selection is owned by the pinned `zg` 0.3.1 engine's defaults within the trusted project root (no symlink escape or `.git`/`.zvec-grep` leakage). Native behavior can include nested repositories and differs from Git on `.git/info/exclude`, with no extra secret-exclusion guarantee.
- Search results are hints: **verify paths, lines, and behavior against source** before editing or claiming a conclusion.
- If `zg` fails, is blocked by an untrusted/remote/unknown index state, or returns inconclusive graph results, report that and fall back to ordinary Pi tools; never retry with raw shell flags or a wider scope.
