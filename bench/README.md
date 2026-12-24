# Benchmarks

Small, reproducible local measurements of `pi-zvec-grep` retrieval mechanics, per-request overhead, and direct vs. warm server behavior. These are synthetic measurements — **not** live-model quality benchmarks and **not** latency guarantees.

## Latest measured `ensureIndex` + `query` results

In an isolated Linux/WSL test setup (pinned `@zvec/zvec-grep@0.3.1`, seeded local model cache), full `ensureIndex` + `query` medians across **5 steady repeats after the first run** were:

| Fixture corpus | Direct median | Warm median | Notes |
| --- | ---: | ---: | --- |
| TypeScript | 2,102.64 ms | 190.82 ms | Same hits, zero direct fallback |
| Markdown | 1,989.13 ms | 189.73 ms | Same hits, zero direct fallback |

**Scope:** These timings cover `ensureIndex` plus `query` on synthetic fixtures only. They are **not** full Pi prompt latency (they exclude model provider round-trips and session rendering) and are **not** a performance guarantee on larger repositories or different hardware.

## Commands

```bash
# Aggregation unit contract
node --test test/metrics.test.ts

# Full synthetic paired comparison (baseline Pi grep/read vs zg tool)
npm run bench

# Isolated engine-only direct vs warm server comparison (offline exact, no model cache needed)
node bench/warm.ts --trials 10 --json

# Full seeded engine-only comparison (--rg, --hybrid, --fts, --callers, --status)
node bench/warm.ts --trials 10 --model-cache-seed /path/to/private-model-seed --json
```

`npm run bench` runs in disposable temporary workspaces, agent directories, homes, and state directories. It copies a seeded local model cache into a private temporary directory, never modifies live caches or Pi profiles, never downloads tools or models, and never calls an external model provider. `rg` must be on `PATH` for the baseline Pi `grep` arm.

### Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PI_ZG_BENCH_TRIALS` | `5` | Warm-task paired trials (`>=5` required for `p95`; reported as `n/a` below 5) |
| `PI_ZG_BENCH_STARTUP_TRIALS` | `3` | Idle session startup trials (capped by warm trials) |
| `PI_ZG_BENCH_FIRST_INDEX_TRIALS` | `3` | Cold first-index paired trials (capped by warm trials) |
| `PI_ZG_BENCH_RAW_DIR` | `pi-zg-bench-raw/` under the system temporary directory | Output directory for raw JSON runs. Set an explicit private path to retain results across sandbox sessions. |
| `PI_ZG_BENCH_MODEL_CACHE_SRC` | `/dev-cache/zvec-grep/models` | Seeded local model cache source for `bench/compare.ts` |
| `PI_ZG_WARM_TRIALS` | `5` | Trial count for `bench/warm.ts` (same as `--trials`) |
| `PI_ZG_WARM_MODEL_CACHE_SRC` | unset | Private model cache seed for `bench/warm.ts` (same as `--model-cache-seed`) |

## What is measured

### `bench/compare.ts` (`npm run bench`)

- **Paired tasks:** baseline Pi `grep`/`read` vs. bound `zg` tool through real Pi sessions with a deterministic scripted local provider (faux). Uses the same synthetic workspace revision, prompt string, and permissions per pair: `exact`, `conceptual`, `graph`, `edit` (incremental refresh included in `zg` edit time), `concurrent` (two independent sessions querying concurrently), `first-index` (cold graph-enabled index build), and `startup` (session create/load only, asserting zero shell launches and no `.zvec-grep/`).
- **Correctness and calls:** validates expected synthetic evidence paths/markers and ignored-canary absence, and counts tool calls and failures.
- **Separated phases:** `startup`, `indexBuild`, and `query` are recorded separately so cold builds are never hidden inside query time. Total is `startup + indexBuild + query`.
- **Idle vs. result size:** prompt chars and active tool-schema chars are measured separately from tool-result chars. Token figures are `chars/4` estimates only; actual provider token counts are unavailable (`null`).
- **Resources:** orchestrator process CPU/RSS plus best-effort Linux `/proc` sampling of descendant shell/`zg`/`rg` processes (25 ms polling; short-lived peaks can be missed). Workspace `.zvec-grep/` size is reported separately from the copied model cache.
- **Micro-measurements:**
  - bounded broad exact output (240 synthetic files, ~1.5 MiB raw) vs. a one-line control, verifying separate stdout/stderr streaming and truncation at the 1 MiB cap without buffering full output in the shell;
  - native scope setup (`compileScope` canonical root and scan identity without tree traversal);
  - exact shell launch counts per warm search, exact, status, and cold first-index through a transparent `shellPath` wrapper;
  - isolated global `zg` config absent vs. present (local-only probe cost with launch count unchanged).

### `bench/warm.ts`

Measures individual pinned `0.3.1` CLI wall times in direct mode vs. an isolated temporary `zg --server` bound to an ephemeral `127.0.0.1` port with a `0600` Bearer token file and private `0700` `HOME`, `ZVEC_GREP_HOME`, and `ZVEC_GREP_MODEL_CACHE` directories. It checks HTTP `401` on unauthenticated `/mcp`, compares direct/server output equivalence per trial, reads daemon `/proc/<pid>/status` RSS/HWM, and tears down the daemon, port, and temporary directory in `finally`.

> On pinned `0.3.1`, CLI `--mode server` authenticates via `ZVEC_GREP_HOME/daemon/instance.lock` (`instanceToken`), so CLI isolation depends on the private `0700` `ZVEC_GREP_HOME` directory in addition to `--token-file` for HTTP `/mcp`.

Check the equivalence and teardown fields in the JSON report (`equivalent`, `daemonStopped`, `portClosed`, `tempDirRemoved`), not just the script exit code.

## Earlier synthetic measurements (WSL2, engine `0.3.1`)

- **Full Pi tool-call smoke test (Pi `1.11.0`, dev-shell, small offline WSL2 fixture):** one direct hybrid lookup took 2,181 ms; the first warm lookup took 2,090 ms; steady warm repeats took 231, 238, and 225 ms. Both readiness and retrieval used the warm server with zero direct fallback on repeats, and results matched aside from elapsed time. An edit still required a direct refresh (~7.2 s).
- **Direct paired Pi comparison (scripted provider, 5 repeats):** median exact query time was 19.6 ms with `grep`/`read` vs. 40.0 ms with `zg`. Median direct `zg` conceptual and graph queries took 2.21 s and 1.63 s including readiness checks. Both arms returned the expected results in all repeats.
- **Per-request overhead profile (one sandbox, 20 repeats each across status, exact, hybrid, callers under three local configs):** subtracting timed native work per request, 235/240 routine requests added under 50 ms; the slowest configuration had hybrid and callers overhead p95 of 50.27 ms and 55.73 ms. Does not measure launching `dev-shell` from host Pi per call.
- **Engine-only warm CLI comparison (43-file fixture, copied model cache, 1 warm-up + 10 pairs per op):**

  | Operation | Direct median | Server median |
  | --- | ---: | ---: |
  | Exact | 14.77 ms | 14.43 ms |
  | Hybrid | 1,384.61 ms | 21.72 ms |
  | Full-text | 1,220.64 ms | 19.41 ms |
  | Callers | 918.72 ms | 19.38 ms |
  | Readiness | 863.87 ms | 19.21 ms |

  All 50 pairs matched on captured output and exit code. Server RSS grew from 33.4 MiB to 377.0 MiB, unauthenticated `/mcp` returned `401`, and teardown removed the daemon, port, and fixture.

## Limitations

- **Scripted provider, not a live model:** timings reflect extension/tool/engine mechanics, not live-model reasoning quality, tool choice, or token savings.
- **Estimated tokens only:** actual provider token counts are unavailable in the offline scripted harness; token fields are `chars/4` estimates.
- **Seeded model cache:** network-cold first model downloads are not attempted or measured (`firstModelDownloadMs: null`). If no seed cache exists, `bench/compare.ts` fails closed instead of downloading.
- **Wrapper overhead:** shell-count measurements include one extra wrapper invocation per shell launch and are reported separately from unwrapped task timings.
- **Synthetic fixtures on Linux/WSL2:** not a large-repository stress test, and not tested on native Linux outside WSL2, macOS, or Windows.
