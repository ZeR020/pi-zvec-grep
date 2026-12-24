import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  parseProcStatusMemory,
  parseWarmBenchArgs,
  runWarmBenchmark,
  summarizeWarmComparison,
} from "../bench/warm.ts";

test("parseWarmBenchArgs validates trials and optional private model cache seed", async () => {
  const seedDir = await mkdtemp(join(tmpdir(), "pi-zg-warm-seed-test-"));
  try {
    const defaults = parseWarmBenchArgs([], {});
    assert.equal(defaults.trials, 5);
    assert.equal(defaults.modelCacheSeed, undefined);
    assert.equal(defaults.json, false);

    const parsed = parseWarmBenchArgs(["--trials", "7", "--model-cache-seed", seedDir, "--json"], {});
    assert.equal(parsed.trials, 7);
    assert.equal(parsed.modelCacheSeed, seedDir);
    assert.equal(parsed.json, true);

    const fromEnv = parseWarmBenchArgs([], { PI_ZG_WARM_MODEL_CACHE_SRC: seedDir, PI_ZG_WARM_TRIALS: "6" });
    assert.equal(fromEnv.trials, 6);
    assert.equal(fromEnv.modelCacheSeed, seedDir);

    assert.throws(() => parseWarmBenchArgs(["--trials", "0"], {}), /trials/i);
    assert.throws(() => parseWarmBenchArgs(["--trials", "abc"], {}), /trials/i);
    assert.throws(
      () => parseWarmBenchArgs(["--model-cache-seed", join(seedDir, "missing")], {}),
      /seed/i,
    );
  } finally {
    await rm(seedDir, { recursive: true, force: true });
  }
});

test("parseProcStatusMemory extracts VmRSS and VmHWM in bytes", () => {
  const sample = [
    "Name:\tzg.exe",
    "VmPeak:\t  120000 kB",
    "VmHWM:\t   34560 kB",
    "VmRSS:\t   33980 kB",
  ].join("\n");
  assert.deepEqual(parseProcStatusMemory(sample), {
    rssBytes: 33980 * 1024,
    hwmBytes: 34560 * 1024,
  });
  assert.deepEqual(parseProcStatusMemory("Name:\tzg.exe\n"), {
    rssBytes: null,
    hwmBytes: null,
  });
});

test("summarizeWarmComparison reports latency stats, paired deltas and detects output mismatch", () => {
  const ok = summarizeWarmComparison(
    [
      { latencyMs: 50, output: "src/a.ts\n  1: hi\n", exitCode: 0 },
      { latencyMs: 60, output: "src/a.ts\n  1: hi\n", exitCode: 0 },
      { latencyMs: 55, output: "src/a.ts\n  1: hi\n", exitCode: 0 },
      { latencyMs: 52, output: "src/a.ts\n  1: hi\n", exitCode: 0 },
      { latencyMs: 58, output: "src/a.ts\n  1: hi\n", exitCode: 0 },
    ],
    [
      { latencyMs: 20, output: "src/a.ts\n  1: hi\n", exitCode: 0 },
      { latencyMs: 25, output: "src/a.ts\n  1: hi\n", exitCode: 0 },
      { latencyMs: 22, output: "src/a.ts\n  1: hi\n", exitCode: 0 },
      { latencyMs: 21, output: "src/a.ts\n  1: hi\n", exitCode: 0 },
      { latencyMs: 24, output: "src/a.ts\n  1: hi\n", exitCode: 0 },
    ],
  );
  assert.equal(ok.equivalent, true);
  assert.equal(ok.mismatches, 0);
  assert.equal(ok.direct.p50Ms, 55);
  assert.equal(ok.warm.p50Ms, 22);
  assert.equal(ok.deltaP50Ms, -33);
  assert.equal(ok.speedupP50, 2.5);

  const mismatched = summarizeWarmComparison(
    [{ latencyMs: 50, output: "a", exitCode: 0 }],
    [{ latencyMs: 20, output: "b", exitCode: 0 }],
  );
  assert.equal(mismatched.equivalent, false);
  assert.equal(mismatched.mismatches, 1);
  assert.equal(mismatched.direct.p95Ms, null);
});

test("runWarmBenchmark runs isolated offline exact direct vs warm with auth proof and full teardown", async () => {
  const report = await runWarmBenchmark({ trials: 3 });
  assert.equal(report.mode, "offline-exact-only");
  assert.equal(report.isolation.loopbackOnly, true);
  assert.equal(report.isolation.unauthenticatedMcpStatus, 401);
  assert.equal(report.isolation.daemonPidMatchesLock, true);
  assert.equal(report.teardown.daemonStopped, true);
  assert.equal(report.teardown.portClosed, true);
  assert.equal(report.teardown.tempDirRemoved, true);
  assert.equal(existsSync(report.isolation.disposableBaseDir), false, "disposable directory must be deleted in finally");

  // Double-check port is genuinely closed after return.
  const portStillOpen = await new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port: report.isolation.port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
  assert.equal(portStillOpen, false, "warm daemon loopback port must not remain open after teardown");

  assert.ok(report.tasks.exact);
  assert.equal(report.tasks.exact.equivalent, true);
  assert.equal(report.tasks.exact.mismatches, 0);
  assert.equal(report.tasks.exact.trials, 3);
  assert.ok(report.memory.daemonIdleRssBytes !== null && report.memory.daemonIdleRssBytes > 0);
  assert.ok(report.memory.daemonPeakHwmBytes !== null && report.memory.daemonPeakHwmBytes > 0);
  assert.equal(report.indexedSkippedReason !== undefined, true);
  assert.equal(report.tasks.hybrid, undefined, "must not fabricate indexed numbers without a private model seed");
});
