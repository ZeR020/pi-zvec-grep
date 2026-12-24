import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  EngineCancelledError,
  EngineModelCacheLockError,
  EngineWorkingDirectoryError,
  LocalOnlyPolicyError,
  type RunResult,
} from "../src/engine.ts";
import { loadSettings, saveSettings } from "../src/settings.ts";
import {
  spawnConfiguredShellWarmWorker,
  WarmAuthError,
  WarmManager,
  WarmUnavailableError,
  type WarmClock,
  type WarmConfigKey,
  type WarmWorker,
} from "../src/warm.ts";

class FakeClock implements WarmClock {
  private current = 1_000;
  private nextId = 1;
  private readonly timers = new Map<number, { due: number; fn: () => void }>();

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.timers.set(id, { due: this.current + ms, fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === "number") this.timers.delete(handle);
  }

  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      let earliestId: number | undefined;
      let earliestDue = Infinity;
      for (const [id, entry] of this.timers) {
        if (entry.due <= target && entry.due < earliestDue) {
          earliestDue = entry.due;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const entry = this.timers.get(earliestId)!;
      this.timers.delete(earliestId);
      this.current = entry.due;
      entry.fn();
    }
    this.current = target;
  }
}

function makeConfig(overrides: Partial<WarmConfigKey> = {}): WarmConfigKey {
  return {
    root: "/tmp/project-a",
    binary: "/opt/zg",
    model: "local/potion-code-16m-v2",
    graph: true,
    scanIdentity: "a".repeat(64),
    storageGeneration: "11111111-1111-4111-8111-111111111111",
    manifestRevision: "1".repeat(64),
    ...overrides,
  };
}

function okResult(output = "No matches.\n"): RunResult {
  return { exitCode: 0, output, stderr: "", truncated: false };
}

test("lazy direct default", async () => {
  const clock = new FakeClock();
  let starts = 0;
  let directCalls = 0;
  const manager = new WarmManager({
    clock,
    startWorker: async () => {
      starts += 1;
      return {
        id: `worker-${starts}`,
        isAlive: () => true,
        async run() {
          return okResult();
        },
        async stop() {},
      };
    },
  });

  // Constructing manager does zero startup work.
  assert.equal(starts, 0);

  const direct = async () => {
    directCalls += 1;
    return okResult("direct-output\n");
  };

  // Disabled warmMode stays direct for indexed reads.
  const disabledRes = await manager.run({
    warmMode: false,
    operation: "indexed-read",
    config: makeConfig(),
    argv: ["--fts", "alpha"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct,
  });
  assert.equal(starts, 0);
  assert.equal(directCalls, 1);
  assert.equal(disabledRes.transport, "direct");

  // Exact, status, and index-write never start a warm server even when warmMode is enabled.
  for (const op of ["exact", "status", "index-write"] as const) {
    const res = await manager.run({
      warmMode: true,
      operation: op,
      config: makeConfig(),
      argv: op === "exact" ? ["--rg", "-F", "-e", "foo"] : ["--status"],
      signal: new AbortController().signal,
      intent: "non-model",
      direct,
    });
    assert.equal(starts, 0, `operation ${op} must never start warm server`);
    assert.equal(res.transport, "direct");
  }

  // Default effective setting warmMode is false.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-default-")));
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(base, "agent");
  try {
    mkdirSync(join(base, "proj"), { recursive: true });
    const proj = { root: join(base, "proj"), cwd: join(base, "proj"), isGitCheckout: false };
    const settings = await loadSettings(proj);
    assert.equal(settings.warmMode, false);
    await saveSettings(proj, "project", { warmMode: true });
    assert.equal((await loadSettings(proj)).warmMode, true);
    await saveSettings(proj, "project", { warmMode: null });
    assert.equal((await loadSettings(proj)).warmMode, false);
  } finally {
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    rmSync(base, { recursive: true, force: true });
  }
});

test("compatible requests coalesce", async () => {
  const clock = new FakeClock();
  let starts = 0;
  let concurrentActive = 0;
  let maxConcurrent = 0;
  let releaseStartup!: () => void;
  const startupGate = new Promise<void>((resolve) => {
    releaseStartup = resolve;
  });
  let releaseWork!: () => void;
  const workGate = new Promise<void>((resolve) => {
    releaseWork = resolve;
  });
  let enteredWork = 0;
  let bothWorking!: () => void;
  const bothWorkingPromise = new Promise<void>((resolve) => {
    bothWorking = resolve;
  });

  const manager = new WarmManager({
    clock,
    startWorker: async (config) => {
      starts += 1;
      const workerId = `lease-${starts}-${config.root}`;
      if (starts === 1) await startupGate;
      return {
        id: workerId,
        isAlive: () => true,
        async run() {
          concurrentActive += 1;
          maxConcurrent = Math.max(maxConcurrent, concurrentActive);
          enteredWork += 1;
          if (enteredWork === 2) bothWorking();
          if (config.root === "/tmp/project-a") await workGate;
          concurrentActive -= 1;
          return okResult("warm-hit\n");
        },
        async stop() {},
      };
    },
  });

  const configA = makeConfig({ root: "/tmp/project-a" });
  const req1 = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: configA,
    argv: ["--hybrid", "auth"],
    signal: new AbortController().signal,
    intent: "model",
    direct: async () => okResult("direct\n"),
  });
  const req2 = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: configA,
    argv: ["--fts", "session"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult("direct\n"),
  });

  releaseStartup();
  await bothWorkingPromise;
  assert.equal(starts, 1, "two compatible overlapping requests must coalesce to one start");
  assert.equal(maxConcurrent, 2, "compatible readers must execute concurrently");
  releaseWork();

  const [res1, res2] = await Promise.all([req1, req2]);
  assert.equal(res1.transport, "warm");
  assert.equal(res2.transport, "warm");
  const leaseA = res1.leaseId;
  assert.equal(leaseA, res2.leaseId);

  // Different root must never share the same warm lease.
  const other = await manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: makeConfig({ root: "/tmp/project-b" }),
    argv: ["--fts", "other"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult("direct\n"),
  });
  const leaseOtherRoot = other.leaseId;
  assert.notEqual(leaseA, leaseOtherRoot);
  assert.equal(starts, 2);

  // Incompatible config (different model cache / shell / manifestRevision) must not reuse.
  const drifted = await manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: makeConfig({ root: "/tmp/project-a", manifestRevision: "2".repeat(64) }),
    argv: ["--fts", "fresh"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult("direct\n"),
  });
  assert.notEqual(drifted.leaseId, leaseA);
  assert.equal(starts, 3);
  await manager.disposeAll();
});

test("expiry after final release", async () => {
  const clock = new FakeClock();
  let starts = 0;
  let stops = 0;
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let enteredFirst!: () => void;
  const firstEntered = new Promise<void>((resolve) => {
    enteredFirst = resolve;
  });

  const manager = new WarmManager({
    clock,
    startWorker: async () => {
      starts += 1;
      let alive = true;
      return {
        id: `worker-${starts}`,
        isAlive: () => alive,
        async run() {
          enteredFirst();
          await firstGate;
          return okResult("busy-done\n");
        },
        async stop() {
          if (alive) {
            alive = false;
            stops += 1;
          }
        },
      };
    },
  });

  const busyPromise = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: makeConfig(),
    argv: ["--hybrid", "slow"],
    signal: new AbortController().signal,
    intent: "model",
    direct: async () => okResult("direct\n"),
  });

  await firstEntered;
  assert.equal(starts, 1);

  // Advance 300,000 ms while busy: MUST NOT stop.
  clock.advance(300_000);
  assert.equal(stops, 0);

  releaseFirst();
  await busyPromise;

  // After final release: 299,999 ms -> 0 stops, +1 ms -> 1 stop.
  clock.advance(299_999);
  assert.equal(stops, 0);
  clock.advance(1);
  assert.equal(stops, 1);
});

test("fail closed on policy drift", async () => {
  const clock = new FakeClock();
  let stops = 0;
  let directFallbacks = 0;
  let failWith: Error | undefined;

  const manager = new WarmManager({
    clock,
    startWorker: async () => {
      let alive = true;
      return {
        id: "worker-policy",
        isAlive: () => alive,
        async run() {
          if (failWith) throw failWith;
          return okResult("ok\n");
        },
        async stop() {
          if (alive) {
            alive = false;
            stops += 1;
          }
        },
      };
    },
  });

  const direct = async () => {
    directFallbacks += 1;
    return okResult("direct\n");
  };

  for (const err of [
    new LocalOnlyPolicyError("remote configured"),
    new EngineWorkingDirectoryError(),
    new EngineModelCacheLockError(),
    new EngineCancelledError(),
    new WarmAuthError("unauthorized"),
  ]) {
    failWith = err;
    await assert.rejects(
      () =>
        manager.run({
          warmMode: true,
          operation: "indexed-read",
          config: makeConfig(),
          argv: ["--hybrid", "secret"],
          signal: new AbortController().signal,
          intent: "model",
          direct,
        }),
      (caught: unknown) => caught === err,
    );
    assert.equal(directFallbacks, 0, `${err.name} must fail closed without direct fallback`);
  }
  assert.ok(stops >= 4, "policy/cwd/auth errors must tear down the owned worker");

  // Genuine transport unavailability falls back to direct mode and labels transport honestly.
  const unavailableManager = new WarmManager({
    clock,
    startWorker: async () => {
      throw new WarmUnavailableError("warm port unavailable");
    },
  });
  let fallbackRuns = 0;
  const fallback = await unavailableManager.run({
    warmMode: true,
    operation: "indexed-read",
    config: makeConfig(),
    argv: ["--fts", "hello"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => {
      fallbackRuns += 1;
      return okResult("direct-fallback-result\n");
    },
  });
  assert.equal(fallbackRuns, 1);
  assert.equal(fallback.transport, "direct-fallback");
  assert.equal(fallback.result.output, "direct-fallback-result\n");
});

test("cancelling the last waiter during startup cannot leave a worker running past idle expiry", async () => {
  const clock = new FakeClock();
  let started!: () => void;
  const starting = new Promise<void>((resolve) => { started = resolve; });
  let finish!: (worker: WarmWorker) => void;
  let stopped = false;
  const manager = new WarmManager({
    clock,
    startWorker: () => new Promise<WarmWorker>((resolve) => {
      finish = resolve;
      started();
    }),
  });
  const controller = new AbortController();
  const request = manager.run({
    config: makeConfig(), operation: "indexed-read", warmMode: true,
    signal: controller.signal, intent: "non-model", argv: ["--fts", "x"],
    direct: async () => assert.fail("cancelled searches must not fall back"),
  });
  await starting;
  controller.abort();
  await assert.rejects(request, EngineCancelledError);
  finish({
    id: "late", isAlive: () => !stopped,
    run: async () => assert.fail("cancelled searches must not run"),
    stop: async () => { stopped = true; },
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  clock.advance(300_000);
  assert.equal(manager.stats().activeWorkers, 0);
  assert.equal(stopped, true);
});

test("abort, disable, owner death, no foreign shutdown and no write replay", async () => {
  const clock = new FakeClock();
  const stoppedWorkers: string[] = [];
  let releaseWork!: () => void;
  const workGate = new Promise<void>((resolve) => {
    releaseWork = resolve;
  });
  let workEntered!: () => void;
  const enteredPromise = new Promise<void>((resolve) => {
    workEntered = resolve;
  });

  const manager = new WarmManager({
    clock,
    startWorker: async (config) => {
      let alive = true;
      const id = `owned-${config.root}`;
      return {
        id,
        isAlive: () => alive,
        async run(_argv, runSignal) {
          workEntered();
          await Promise.race([
            workGate,
            new Promise<void>((_resolve, reject) => {
              runSignal.addEventListener("abort", () => reject(new EngineCancelledError()), { once: true });
            }),
          ]);
          return okResult("done\n");
        },
        async stop() {
          if (alive) {
            alive = false;
            stoppedWorkers.push(id);
          }
        },
      };
    },
  });

  // Disable while active retires the worker and stops it cleanly upon release without orphaning.
  const controller = new AbortController();
  const active = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: makeConfig({ root: "/tmp/project-disable" }),
    argv: ["--fts", "x"],
    signal: controller.signal,
    intent: "non-model",
    direct: async () => okResult("direct\n"),
  });
  await enteredPromise;
  // Disable must never preempt the active request, and it must not resolve while the retired worker is
  // still running: teardown starts when the last lease is gone and disable completes only after the
  // server stopped.
  let disableSettled = false;
  const disabling = manager.disable("/tmp/project-disable").then(() => {
    disableSettled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(disableSettled, false, "disable must not resolve while a retired worker still serves an active request");
  assert.equal(stoppedWorkers.length, 0, "active work finishes or aborts before teardown");
  controller.abort();
  await assert.rejects(active, EngineCancelledError);
  await disabling;
  assert.equal(disableSettled, true, "disable resolves once the retired worker actually stopped");
  assert.deepEqual(stoppedWorkers, ["owned-/tmp/project-disable"]);

  // Writes are never routed to warm and never replayed if direct fails.
  let writeAttempts = 0;
  let warmStartsOnWrite = 0;
  const writeManager = new WarmManager({
    clock,
    startWorker: async () => {
      warmStartsOnWrite += 1;
      throw new Error("writes must not start warm worker");
    },
  });
  await assert.rejects(
    () =>
      writeManager.run({
        warmMode: true,
        operation: "index-write",
        config: makeConfig(),
        argv: ["--index", "/tmp/project-a"],
        signal: new AbortController().signal,
        intent: "model",
        direct: async () => {
          writeAttempts += 1;
          throw new Error("simulated write failure");
        },
      }),
    /simulated write failure/,
  );
  assert.equal(writeAttempts, 1);
  assert.equal(warmStartsOnWrite, 0);
});

test("cancelling the last startup waiter aborts startController and invalidateRoot/disposeAll await draining stops", async () => {
  const clock = new FakeClock();
  let startSignal: AbortSignal | undefined;
  let startupEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    startupEntered = resolve;
  });
  let finishAbortedStartup!: () => void;
  const abortedStartupGate = new Promise<void>((resolve) => {
    finishAbortedStartup = resolve;
  });
  let workerStopDone = false;

  const manager = new WarmManager({
    clock,
    startWorker: (_config, signal) => {
      startSignal = signal;
      startupEntered();
      return new Promise<WarmWorker>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            void abortedStartupGate.then(() => reject(new EngineCancelledError()));
          },
          { once: true },
        );
      });
    },
  });

  const caller = new AbortController();
  const req = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: makeConfig({ root: "/tmp/project-cancel-start", modelCachePath: "/tmp/cache-a" }),
    argv: ["--fts", "x"],
    signal: caller.signal,
    intent: "non-model",
    direct: async () => assert.fail("cancelled caller must not fall back"),
  });

  await entered;
  caller.abort();
  await assert.rejects(req, EngineCancelledError);
  assert.equal(startSignal?.aborted, true, "cancelling last startup waiter must abort startController.signal");

  let invalidateResolved = false;
  const invPromise = manager.invalidateRoot("/tmp/project-cancel-start").then(() => {
    invalidateResolved = true;
  });
  let cacheInvResolved = false;
  const cacheInvPromise = manager.invalidateModelCache("/tmp/cache-a").then(() => {
    cacheInvResolved = true;
  });
  let disposeResolved = false;
  const disposePromise = manager.disposeAll().then(() => {
    disposeResolved = true;
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(invalidateResolved, false, "invalidateRoot must await draining aborted startup");
  assert.equal(cacheInvResolved, false, "invalidateModelCache must await draining aborted startup");
  assert.equal(disposeResolved, false, "disposeAll must await draining aborted startup");

  finishAbortedStartup();
  await Promise.all([invPromise, cacheInvPromise, disposePromise]);
  assert.equal(invalidateResolved, true);
  assert.equal(cacheInvResolved, true);
  assert.equal(disposeResolved, true);

  // Also verify invalidateRoot / invalidateModelCache / disposeAll await an in-flight worker.stop()
  // triggered asynchronously when a retired active lease finishes.
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  let releaseRun!: () => void;
  const runGate = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });
  let runEntered!: () => void;
  const runEnteredPromise = new Promise<void>((resolve) => {
    runEntered = resolve;
  });

  const manager2 = new WarmManager({
    clock,
    startWorker: async () => {
      let alive = true;
      return {
        id: "w-retiring",
        isAlive: () => alive,
        async run() {
          runEntered();
          await runGate;
          return okResult("done\n");
        },
        async stop() {
          alive = false;
          await stopGate;
          workerStopDone = true;
        },
      };
    },
  });

  const activeReq = manager2.run({
    warmMode: true,
    operation: "indexed-read",
    config: makeConfig({ root: "/tmp/project-retire-drain", modelCachePath: "/tmp/cache-b" }),
    argv: ["--fts", "y"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult(),
  });
  await runEnteredPromise;
  // Retire while active: active request continues, worker.stop() begins upon release.
  let disable2Done = false;
  const disabling2 = manager2.disable("/tmp/project-retire-drain").then(() => {
    disable2Done = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(disable2Done, false, "disable must not resolve while a retired worker still serves an active request");
  assert.equal(workerStopDone, false, "the active request must not be preempted");
  releaseRun();
  await activeReq;

  let inv2Done = false;
  const inv2 = manager2.invalidateRoot("/tmp/project-retire-drain").then(() => {
    inv2Done = true;
  });
  let cache2Done = false;
  const cache2 = manager2.invalidateModelCache("/tmp/cache-b", { onlyIfIdle: true }).then(() => {
    cache2Done = true;
  });
  let disp2Done = false;
  const disp2 = manager2.disposeAll().then(() => {
    disp2Done = true;
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(workerStopDone, false);
  assert.equal(disable2Done, false, "disable must wait for in-flight retired worker.stop()");
  assert.equal(inv2Done, false, "invalidateRoot must wait for in-flight retired worker.stop()");
  assert.equal(cache2Done, false, "invalidateModelCache must wait for in-flight retired worker.stop()");
  assert.equal(disp2Done, false, "disposeAll must wait for in-flight retired worker.stop()");

  releaseStop();
  await Promise.all([disabling2, inv2, cache2, disp2]);
  assert.equal(disable2Done, true, "disable resolves once the retired worker stopped");
  assert.equal(workerStopDone, true);
});

test("disposeAll aborts in-flight startup immediately", async () => {
  const clock = new FakeClock();
  let startSignal: AbortSignal | undefined;
  let startupEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    startupEntered = resolve;
  });

  const manager = new WarmManager({
    clock,
    startWorker: (_config, signal) => {
      startSignal = signal;
      startupEntered();
      return new Promise<WarmWorker>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new EngineCancelledError()), { once: true });
      });
    },
  });

  const req = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: makeConfig({ root: "/tmp/project-dispose-start" }),
    argv: ["--fts", "x"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult(),
  });
  await entered;
  await manager.disposeAll();
  assert.equal(startSignal?.aborted, true, "disposeAll must abort startController.signal");
  await assert.rejects(req, EngineCancelledError);
});

test("concurrent incompatible-key replacement waits for old worker stop before starting replacement", async () => {
  const clock = new FakeClock();
  const events: string[] = [];
  let releaseOldStop!: () => void;
  const oldStopGate = new Promise<void>((resolve) => {
    releaseOldStop = resolve;
  });
  let starts = 0;

  const manager = new WarmManager({
    clock,
    startWorker: async (config) => {
      starts += 1;
      const rev = config.manifestRevision.slice(0, 4);
      events.push(`start:${rev}`);
      let alive = true;
      return {
        id: `worker-${starts}-${rev}`,
        isAlive: () => alive,
        async run() {
          return okResult(`ok:${rev}\n`);
        },
        async stop() {
          if (!alive) return;
          alive = false;
          events.push(`stop-begin:${rev}`);
          if (rev === "1111") await oldStopGate;
          events.push(`stop-end:${rev}`);
        },
      };
    },
  });

  const configV1 = makeConfig({ root: "/tmp/project-replace", manifestRevision: "1".repeat(64) });
  const configV2 = makeConfig({ root: "/tmp/project-replace", manifestRevision: "2".repeat(64) });

  const first = await manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: configV1,
    argv: ["--fts", "a"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult(),
  });
  assert.equal(first.transport, "warm");

  // Two callers arrive concurrently with v2 while v1 is idle and its stop() is async.
  const c1 = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: configV2,
    argv: ["--fts", "b"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult(),
  });
  const c2 = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: configV2,
    argv: ["--fts", "c"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult(),
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(starts, 1, "replacement worker must not start until old worker finishes stopping");
  releaseOldStop();

  const [r1, r2] = await Promise.all([c1, c2]);
  assert.equal(r1.transport, "warm");
  assert.equal(r2.transport, "warm");
  assert.equal(r1.leaseId, r2.leaseId, "concurrent replacement callers must coalesce onto one new worker");
  assert.equal(starts, 2);
  assert.deepEqual(events, ["start:1111", "stop-begin:1111", "stop-end:1111", "start:2222"]);
  await manager.disposeAll();
});

test("indexed-readiness never cold-starts a warm worker and reuses an already-running compatible worker", async () => {
  const clock = new FakeClock();
  let starts = 0;
  let directCalls = 0;
  const manager = new WarmManager({
    clock,
    startWorker: async () => {
      starts += 1;
      return {
        id: `worker-${starts}`,
        isAlive: () => true,
        async run() {
          return okResult("warm-status\n");
        },
        async stop() {},
      };
    },
  });

  const config = makeConfig({ root: "/tmp/project-readiness" });
  const coldStatus = await manager.run({
    warmMode: true,
    operation: "indexed-readiness",
    config,
    argv: ["--status", config.root, "--debug", "--check-ready"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => {
      directCalls += 1;
      return okResult("direct-status\n");
    },
  });
  assert.equal(starts, 0, "indexed-readiness must never cold-start a warm server");
  assert.equal(directCalls, 1);
  assert.equal(coldStatus.transport, "direct");

  // Start worker via an indexed read, then verify indexed-readiness reuses it.
  const readRes = await manager.run({
    warmMode: true,
    operation: "indexed-read",
    config,
    argv: ["--fts", "hello"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult("direct-read\n"),
  });
  assert.equal(starts, 1);
  assert.equal(readRes.transport, "warm");

  const warmStatus = await manager.run({
    warmMode: true,
    operation: "indexed-readiness",
    config,
    argv: ["--status", config.root, "--debug", "--check-ready"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => {
      directCalls += 1;
      return okResult("direct-status\n");
    },
  });
  assert.equal(starts, 1);
  assert.equal(directCalls, 1);
  assert.equal(warmStatus.transport, "warm");
  assert.equal(warmStatus.leaseId, readRes.leaseId);
  await manager.disposeAll();
});

function writeFakeZgScript(path: string, mode: "ready" | "slow-start"): void {
  const script =
    mode === "slow-start"
      ? `#!/usr/bin/env bash
set -eu
if [ "\${1:-}" = "--server" ] && [ "\${2:-}" = "run" ]; then
  trap 'exit 0' TERM INT
  if [ -n "\${FAKE_ZG_PID_FILE:-}" ]; then echo "$$" > "$FAKE_ZG_PID_FILE"; fi
  while true; do sleep 0.05; done
fi
exit 1
`
      : `#!/usr/bin/env bash
set -eu
if [ "\${1:-}" = "--server" ] && [ "\${2:-}" = "run" ]; then
  trap 'exit 0' TERM INT
  listen=""
  shift 2
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --listen) listen="$2"; shift 2 ;;
      --token-file) shift 2 ;;
      *) shift ;;
    esac
  done
  mkdir -p "$ZVEC_GREP_HOME/daemon"
  printf '{"ready":true,"listen":"%s","pid":%s}\\n' "$listen" "$$" > "$ZVEC_GREP_HOME/daemon/instance.lock"
  while true; do sleep 0.05; done
fi
if [ "\${1:-}" = "--status" ]; then
  echo "ready"
  exit 0
fi
if [ "\${1:-}" = "--fts" ] && [ "\${2:-}" = "slow-cancel" ]; then
  echo "started-raw"
  sleep 30
  exit 0
fi
echo "ok:$*"
exit 0
`;
  writeFileSync(path, script, { mode: 0o700 });
  chmodSync(path, 0o700);
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

test("startup abort cleans up private warm temp dir and server.token via SIGTERM", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-abort-")));
  const workTmp = join(base, "tmp");
  const root = join(base, "project");
  const fakeZg = join(base, "fake-zg-slow.sh");
  const pidFile = join(base, "server.pid");
  const prevTmp = process.env.TMPDIR;
  const prevPidFile = process.env.FAKE_ZG_PID_FILE;
  try {
    mkdirSync(workTmp, { mode: 0o700, recursive: true });
    mkdirSync(root, { recursive: true });
    writeFakeZgScript(fakeZg, "slow-start");
    process.env.TMPDIR = workTmp;
    process.env.FAKE_ZG_PID_FILE = pidFile;

    const controller = new AbortController();
    const startPromise = spawnConfiguredShellWarmWorker(
      makeConfig({ root, binary: fakeZg }),
      controller.signal,
    );

    const createdToken = await waitUntil(
      () =>
        readdirSync(workTmp).some(
          (entry) => entry.startsWith("pi-zg-warm-") && existsSync(join(workTmp, entry, "server.token")),
        ),
      5_000,
    );
    assert.equal(createdToken, true, "expected warm startup to create private temp dir and server.token");

    controller.abort();
    await assert.rejects(startPromise, EngineCancelledError);

    const cleaned = await waitUntil(
      () => readdirSync(workTmp).filter((entry) => entry.startsWith("pi-zg-warm-")).length === 0,
      2_000,
    );
    assert.equal(cleaned, true, `leaked warm temp dir(s): ${readdirSync(workTmp).join(", ")}`);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    if (prevPidFile === undefined) delete process.env.FAKE_ZG_PID_FILE;
    else process.env.FAKE_ZG_PID_FILE = prevPidFile;
    rmSync(base, { recursive: true, force: true });
  }
});

test("owner process.exit during startup terminates starting server and cleans up private temp dir", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-owner-start-")));
  const workTmp = join(base, "tmp");
  const root = join(base, "project");
  const fakeZg = join(base, "fake-zg-slow.sh");
  const pidFile = join(base, "server.pid");
  try {
    mkdirSync(workTmp, { mode: 0o700, recursive: true });
    mkdirSync(root, { recursive: true });
    writeFakeZgScript(fakeZg, "slow-start");

    const childCode = `
      import { existsSync, readdirSync, readFileSync } from "node:fs";
      import { join } from "node:path";
      import { spawnConfiguredShellWarmWorker } from ${JSON.stringify(new URL("../src/warm.ts", import.meta.url).href)};
      void spawnConfiguredShellWarmWorker({
        root: process.cwd(),
        binary: process.argv[1],
        model: "local/potion-code-16m-v2",
        graph: true,
        scanIdentity: "a".repeat(64),
        storageGeneration: "11111111-1111-4111-8111-111111111111",
        manifestRevision: "1".repeat(64),
      }, new AbortController().signal).catch(() => {});
      const workTmp = process.env.TMPDIR;
      const pidFile = process.env.FAKE_ZG_PID_FILE;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const hasToken = readdirSync(workTmp).some((e) => e.startsWith("pi-zg-warm-") && existsSync(join(workTmp, e, "server.token")));
        if (hasToken && existsSync(pidFile) && readFileSync(pidFile, "utf8").trim().length > 0) {
          console.log(readFileSync(pidFile, "utf8").trim());
          process.exit(0);
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      process.exit(2);
    `;
    const pid = Number(
      execFileSync(process.execPath, ["--input-type=module", "-e", childCode, fakeZg], {
        cwd: root,
        env: {
          ...process.env,
          HOME: base,
          TMPDIR: workTmp,
          PI_CODING_AGENT_DIR: join(base, "agent"),
          FAKE_ZG_PID_FILE: pidFile,
        },
        timeout: 15_000,
      })
        .toString("utf8")
        .trim(),
    );
    assert.ok(pid > 0, `expected fake server pid, got ${pid}`);

    const cleaned = await waitUntil(
      () => readdirSync(workTmp).filter((entry) => entry.startsWith("pi-zg-warm-")).length === 0,
      3_000,
    );
    assert.equal(cleaned, true, `leaked warm temp dir(s): ${readdirSync(workTmp).join(", ")}`);
    const exited = await waitUntil(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 3_000);
    assert.equal(exited, true, `starting server pid ${pid} survived owner exit`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("flock contention keeps non-model requests, CANCEL, and SHUTDOWN responsive and preserves shared lock", async () => {
  const hasFlock = spawnSync("bash", ["-c", "command -v flock >/dev/null 2>&1"]).status === 0;
  if (!hasFlock) return;

  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-flock-")));
  const workTmp = join(base, "tmp");
  const root = join(base, "project");
  const cacheDir = join(base, "models");
  const fakeZg = join(base, "fake-zg-ready.sh");
  const prevTmp = process.env.TMPDIR;
  let holder: ReturnType<typeof spawn> | undefined;
  let worker: WarmWorker | undefined;
  try {
    mkdirSync(workTmp, { mode: 0o700, recursive: true });
    mkdirSync(root, { recursive: true });
    mkdirSync(cacheDir, { mode: 0o700, recursive: true });
    writeFakeZgScript(fakeZg, "ready");
    process.env.TMPDIR = workTmp;

    worker = await spawnConfiguredShellWarmWorker(
      makeConfig({
        root,
        binary: fakeZg,
        modelCachePath: cacheDir,
        runtimeEnv: { ZVEC_GREP_MODEL_CACHE: cacheDir },
      }),
      new AbortController().signal,
    );

    // Hold flock -x on cacheDir from a separate process.
    const lockedFile = join(base, "locked");
    holder = spawn(
      "bash",
      [
        "-c",
        `exec 9<"$1"; flock -x 9; : > "$2"; IFS= read -r _ || true`,
        "_",
        cacheDir,
        lockedFile,
      ],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    assert.equal(await waitUntil(() => existsSync(lockedFile), 3_000), true);

    // Dispatch a model request while flock -x is held; it waits without freezing the warm loop.
    const modelCancel = new AbortController();
    const blockedModel = worker.run(["--hybrid", "alpha"], modelCancel.signal, "model");

    // A concurrent non-model request MUST complete promptly while the model request waits on flock.
    const nonModelStarted = Date.now();
    const nonModel = await worker.run(["--fts", "beta"], new AbortController().signal, "non-model");
    assert.equal(nonModel.exitCode, 0);
    assert.ok(Date.now() - nonModelStarted < 2_000, "non-model request must not block on model flock contention");

    // Cancelling the contended model request must reject promptly.
    const cancelStarted = Date.now();
    modelCancel.abort();
    await assert.rejects(blockedModel, EngineCancelledError);
    assert.ok(Date.now() - cancelStarted < 1_000, "CANCEL must remain responsive under flock contention");

    // Start a second contended model request, then release flock -x and verify it completes AND keeps flock -s held.
    const model2 = worker.run(["--hybrid", "gamma"], new AbortController().signal, "model");
    await new Promise((resolve) => setTimeout(resolve, 60));
    holder.stdin?.end("go\n");
    await new Promise<void>((resolve) => holder!.once("exit", () => resolve()));
    holder = undefined;

    const modelRes = await model2;
    assert.equal(modelRes.exitCode, 0);

    // Exclusive non-blocking flock must fail while warm worker remains alive after model use.
    const probeHeld = spawnSync("bash", ["-c", `exec 9<"$1"; flock -x -n 9`, "_", cacheDir]);
    assert.notEqual(probeHeld.status, 0, "warm worker must keep shared model-cache flock held until stop");

    // Stopping worker releases flock and cleans up temp dir.
    await worker.stop();
    worker = undefined;
    const probeReleased = spawnSync("bash", ["-c", `exec 9<"$1"; flock -x -n 9`, "_", cacheDir]);
    assert.equal(probeReleased.status, 0, "stopping warm worker must release shared model-cache flock");
    assert.deepEqual(readdirSync(workTmp).filter((entry) => entry.startsWith("pi-zg-warm-")), []);

    // Also verify SHUTDOWN during flock contention stops cleanly and removes temp dir without SIGKILL leak.
    const lockedFile2 = join(base, "locked2");
    holder = spawn(
      "bash",
      [
        "-c",
        `exec 9<"$1"; flock -x 9; : > "$2"; IFS= read -r _ || true`,
        "_",
        cacheDir,
        lockedFile2,
      ],
      { stdio: ["pipe", "ignore", "ignore"] },
    );
    assert.equal(await waitUntil(() => existsSync(lockedFile2), 3_000), true);
    worker = await spawnConfiguredShellWarmWorker(
      makeConfig({
        root,
        binary: fakeZg,
        modelCachePath: cacheDir,
        runtimeEnv: { ZVEC_GREP_MODEL_CACHE: cacheDir },
      }),
      new AbortController().signal,
    );
    const stuckModel = worker.run(["--hybrid", "delta"], new AbortController().signal, "model");
    void stuckModel.catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 60));
    const stopStarted = Date.now();
    await worker.stop();
    worker = undefined;
    assert.ok(Date.now() - stopStarted < 2_000, "SHUTDOWN must not stall for stop grace under flock contention");
    assert.deepEqual(readdirSync(workTmp).filter((entry) => entry.startsWith("pi-zg-warm-")), []);
  } finally {
    if (worker) await worker.stop();
    if (holder) {
      try {
        holder.stdin?.end();
        holder.kill("SIGKILL");
      } catch {}
    }
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    rmSync(base, { recursive: true, force: true });
  }
});

test("cancelling an active warm request cleans up .raw temp files while worker stays running", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-raw-")));
  const workTmp = join(base, "tmp");
  const root = join(base, "project");
  const fakeZg = join(base, "fake-zg-ready.sh");
  const prevTmp = process.env.TMPDIR;
  let worker: WarmWorker | undefined;
  try {
    mkdirSync(workTmp, { mode: 0o700, recursive: true });
    mkdirSync(root, { recursive: true });
    writeFakeZgScript(fakeZg, "ready");
    process.env.TMPDIR = workTmp;

    worker = await spawnConfiguredShellWarmWorker(
      makeConfig({ root, binary: fakeZg }),
      new AbortController().signal,
    );
    const warmDirs = readdirSync(workTmp).filter((entry) => entry.startsWith("pi-zg-warm-"));
    assert.equal(warmDirs.length, 1);
    const warmDir = join(workTmp, warmDirs[0]!);

    const controller = new AbortController();
    const slowReq = worker.run(["--fts", "slow-cancel"], controller.signal, "non-model");

    const sawRaw = await waitUntil(
      () => readdirSync(warmDir).some((name) => name.endsWith(".raw")),
      3_000,
    );
    assert.equal(sawRaw, true, "expected active request to create .raw capture files");

    controller.abort();
    await assert.rejects(slowReq, EngineCancelledError);

    const rawCleaned = await waitUntil(
      () => readdirSync(warmDir).filter((name) => name.endsWith(".raw")).length === 0,
      2_000,
    );
    assert.equal(rawCleaned, true, `leftover .raw files after CANCEL: ${readdirSync(warmDir).join(", ")}`);
  } finally {
    if (worker) await worker.stop();
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
    rmSync(base, { recursive: true, force: true });
  }
});

test("a retired worker that still serves an in-flight request stays tracked: no duplicate server for one root", async () => {
  const clock = new FakeClock();
  const events: string[] = [];
  let starts = 0;
  let releaseRun!: () => void;
  const runGate = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });
  let enterRun!: () => void;
  const entered = new Promise<void>((resolve) => {
    enterRun = resolve;
  });
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });

  const manager = new WarmManager({
    clock,
    startWorker: async (config) => {
      starts += 1;
      const rev = config.manifestRevision.slice(0, 4);
      events.push(`start:${rev}`);
      let alive = true;
      return {
        id: `worker-${rev}`,
        isAlive: () => alive,
        async run() {
          if (rev === "1111") {
            enterRun();
            await runGate;
          }
          return okResult(`ok:${rev}\n`);
        },
        async stop() {
          if (!alive) return;
          alive = false;
          events.push(`stop-begin:${rev}`);
          if (rev === "1111") await stopGate;
          events.push(`stop-end:${rev}`);
        },
      };
    },
  });

  const root = "/tmp/project-retired-active";
  const configV1 = makeConfig({ root, manifestRevision: "1".repeat(64) });
  const configV2 = makeConfig({ root, manifestRevision: "2".repeat(64) });

  const first = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: configV1,
    argv: ["--fts", "a"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult(),
  });
  await entered;

  // Version drift for the same root retires the first entry while it still serves a request.
  const second = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: configV2,
    argv: ["--fts", "b"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult(),
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(starts, 1, "replacement must not start a second warm server while the retired one still runs");
  assert.deepEqual(events, ["start:1111"], "an in-flight request keeps its worker until it finishes");
  assert.equal(manager.stats().activeWorkers, 1, "a retired worker that still serves a request must stay visible");

  releaseRun();
  assert.equal((await first).transport, "warm");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(events, ["start:1111", "stop-begin:1111"], "replacement waits for retired teardown to finish");

  releaseStop();
  assert.equal((await second).transport, "warm");
  assert.ok(
    events.indexOf("stop-end:1111") < events.indexOf("start:2222"),
    `the old server must be gone before the replacement starts: ${events.join(", ")}`,
  );
  assert.equal(starts, 2);
});

test("disable and non-idle invalidation wait for a retired worker that still serves an in-flight request", async () => {
  const clock = new FakeClock();
  let releaseRun!: () => void;
  const runGate = new Promise<void>((resolve) => {
    releaseRun = resolve;
  });
  let enterRun!: () => void;
  const entered = new Promise<void>((resolve) => {
    enterRun = resolve;
  });
  let releaseStop!: () => void;
  const stopGate = new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
  let stopCalls = 0;

  const manager = new WarmManager({
    clock,
    startWorker: async () => {
      let alive = true;
      return {
        id: "w1",
        isAlive: () => alive,
        async run() {
          enterRun();
          await runGate;
          return okResult("done\n");
        },
        async stop() {
          stopCalls += 1;
          alive = false;
          await stopGate;
        },
      };
    },
  });

  const root = "/tmp/project-teardown-wait";
  const cache = "/tmp/cache-teardown-wait";
  const active = manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: makeConfig({ root, modelCachePath: cache }),
    argv: ["--fts", "x"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => okResult(),
  });
  await entered;

  let disableDone = false;
  const disabling = manager.disable(root).then(() => {
    disableDone = true;
  });
  let invalidateDone = false;
  const invalidating = manager.invalidateRoot(root).then(() => {
    invalidateDone = true;
  });
  let idleDone = false;
  const idleOnly = manager.invalidateModelCache(cache, { onlyIfIdle: true }).then(() => {
    idleDone = true;
  });

  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(stopCalls, 0, "an active request keeps its worker; teardown must not preempt it");
  assert.equal(disableDone, false, "disable must not resolve while a retired worker is still running");
  assert.equal(invalidateDone, false, "invalidateRoot must not resolve while a retired worker is still running");
  assert.equal(idleDone, true, "onlyIfIdle invalidation leaves an in-use retired worker alone");
  assert.equal(manager.stats().activeWorkers, 1, "the retired worker stays visible while it serves a request");

  releaseRun();
  assert.equal((await active).transport, "warm");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(stopCalls, 1, "the worker stops once its last lease is released");
  assert.equal(disableDone, false, "teardown must finish before disable resolves");
  releaseStop();
  await Promise.all([disabling, invalidating, idleOnly]);
  assert.equal(disableDone, true);
  assert.equal(invalidateDone, true);
  assert.equal(manager.stats().activeWorkers, 0);
});

test("a mid-flight warm failure releases the retired worker before the direct fallback runs", async () => {
  const clock = new FakeClock();
  let stopCalls = 0;
  let stopsBeforeDirect = 0;
  const manager = new WarmManager({
    clock,
    startWorker: async () => ({
      id: "w1",
      isAlive: () => stopCalls === 0,
      async run() {
        throw new WarmUnavailableError("warm server died mid-flight");
      },
      async stop() {
        stopCalls += 1;
      },
    }),
  });

  const outcome = await manager.run({
    warmMode: true,
    operation: "indexed-read",
    config: makeConfig({ root: "/tmp/project-midflight" }),
    argv: ["--fts", "x"],
    signal: new AbortController().signal,
    intent: "non-model",
    direct: async () => {
      stopsBeforeDirect = stopCalls;
      return okResult("direct\n");
    },
  });
  assert.equal(outcome.transport, "direct-fallback");
  assert.equal(stopsBeforeDirect, 1, "the retired worker must be released and stopped before the direct fallback starts");
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(stopCalls, 1);
  assert.equal(manager.stats().activeWorkers, 0);
});
