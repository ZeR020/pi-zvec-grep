# Testing Guide

`pi-zvec-grep` separates fast, lockfile-based CI checks from real-engine integration tests and disposable Git-install acceptance tests.

## Suites

| Command | Scope | Requires model cache / network? | Runs in GitHub CI? |
| --- | --- | --- | --- |
| `npm run check` | `tsc --noEmit` + `node --test test/*.test.ts` | No model cache, no external network (one case probes an isolated local loopback `zg --server` via the packaged binary) | Yes (required check) |
| `npm run integration` | `node --test test/*.integration.ts` | Uses real pinned `@zvec/zvec-grep@0.3.1` fixtures in disposable state/model dirs (indexed tests need cached or downloadable local models) | No (separate) |
| `npm run acceptance` | `node --test test/*.acceptance.ts` | Needs `git`, project-local Pi `1.10.0`, npm registry or offline npm cache for the pinned engine, and `@tintinweb/pi-subagents@0.27.0` | No (separate) |
| `npm run bench` | `node bench/compare.ts` | Needs seeded local model cache (`PI_ZG_BENCH_MODEL_CACHE_SRC`) and `rg` on `PATH` | No (manual) |

## Required check (`npm run check`)

`npm run check` runs strict TypeScript typechecking plus all `test/*.test.ts` files.

The suite needs no downloaded embedding model. Some tests execute the packaged binary: for example, `test/warm-bench.test.ts` starts a local `zg` server on an ephemeral `127.0.0.1` port and checks that the process stops, the port closes and the temporary directory is removed. Allow loopback connections in the test environment.

## Integration suite (`npm run integration`)

Runs `test/*.integration.ts` against the pinned `@zvec/zvec-grep@0.3.1` engine using disposable workspaces, homes, state directories, and model caches. Covers indexing, migration, native file selection, query parsing/revalidation, inspection, storage cleanup safety, and warm server lifecycle/equivalence.

Keep integration testing separate from the required CI check because indexed engine cases require local embedding model artifacts and take significantly longer than unit checks.

## Acceptance suite (`npm run acceptance`)

`npm run acceptance` creates temporary homes, agent directories, local Git remotes (via temporary `insteadOf` config), and disposable fixtures. It never touches live Pi profiles, settings, or the user's home.

Prerequisites:

- Project-local `@earendil-works/pi-coding-agent@1.10.0` (installed via `npm ci`)
- `git`
- npm registry access or an offline npm cache containing `@zvec/zvec-grep@0.3.1`
- `@tintinweb/pi-subagents@0.27.0` resolved from project/global Pi package paths or `PI_SUBAGENTS_ROOT` (missing dependency fails loudly instead of skipping)

Covers:

- Damaged vs. clean disposable local Git install (no host/PATH fallback, unchanged binary fingerprints)
- Configured-shell wrapper isolation fixtures (simulated configured shell, not actual `dev-shell`)
- Linked worktree index independence and model-cache reuse across runs (read-only seed from `/dev-cache/zvec-grep/models` when present, or cold cache if absent)
- Compatible Git package upgrade and teardown
- Bound child-session agent case using real Pi APIs, `pi-subagents` `0.27.0` allowlist code, skills disabled, and a deterministic local faux provider (no external model calls), proving `search`/`callers`/`callees` work and manual management calls are denied

## GitHub Actions CI

[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) runs on `pull_request` and `push` to `main`:

- Ubuntu Linux (`ubuntu-latest`) and Node.js `24`
- Minimal read-only permissions (`contents: read`)
- Pinned action commit SHAs (`actions/checkout` and `actions/setup-node`)
- `npm ci` followed by `npm run check`
- No secrets, no publish/release actions, no `pi install`, no acceptance tests, and no dependency on private files or warm model caches

The [npm publishing workflow](../../.github/workflows/release.yml) is separate from CI. It runs only for published stable GitHub Releases in the upstream repository. See [Releasing](releasing.md) for the required checks and approval.

## Platform coverage

Installation and upgrade acceptance remain unexecuted. Windows, macOS, and native Linux outside WSL2 have not been validated. Test GitHub installation and upgrades against new releases before making additional compatibility claims.
