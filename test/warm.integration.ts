import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import http from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLocalShell, EngineError, makeEngine, resolvePackagedBinary, type Engine, type RunResult } from "../src/engine.ts";
import { ensureIndex, IndexBlockedError, IndexBuildError, IndexStaleError } from "../src/indexer.ts";
import { query, QueryStaleError } from "../src/query.ts";
import { compileScope } from "../src/scope.ts";
import { loadSettings, saveSettings } from "../src/settings.ts";
import { spawnConfiguredShellWarmWorker, WarmManager, type WarmConfigKey } from "../src/warm.ts";

test("an idle warm worker does not keep its owner alive or leave credentials on exit", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-owner-")));
  try {
    const child = `
      import { spawnConfiguredShellWarmWorker } from ${JSON.stringify(new URL("../src/warm.ts", import.meta.url).href)};
      const worker = await spawnConfiguredShellWarmWorker({
        root: process.cwd(), binary: process.argv[1],
        runtimeEnv: { ZVEC_GREP_MODEL_CACHE: process.cwd() + '/models' },
      }, new AbortController().signal);
      console.log(worker.pid);
      if (process.argv[2] === 'explicit') process.exit(0);
    `;
    for (const mode of ["explicit", "natural"]) {
      const pid = Number(execFileSync(process.execPath, ["--input-type=module", "-e", child, resolvePackagedBinary(), mode], {
        cwd: base, env: { ...process.env, HOME: base, TMPDIR: base, PI_CODING_AGENT_DIR: base }, timeout: 15_000,
      }));
      assert.ok(pid > 0);
      const deadline = Date.now() + 4_000;
      while (readdirSync(base).some((file) => file.startsWith("pi-zg-warm-")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.deepEqual(readdirSync(base).filter((file) => file.startsWith("pi-zg-warm-")), [], mode);
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("real pinned engine warm lifecycle reuses authenticated server, reflects edits, and tears down cleanly", async () => {
  const manager = new WarmManager();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-real-")));
  const prevHome = process.env.HOME;
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = join(base, "home");
  process.env.PI_CODING_AGENT_DIR = join(base, "agent");
  try {
    mkdirSync(join(base, "home"), { mode: 0o700, recursive: true });
    mkdirSync(join(base, "agent"), { mode: 0o700, recursive: true });
    mkdirSync(join(base, "state"), { mode: 0o700, recursive: true });
    const models = await mkdtemp(join(base, "model-cache-"));
    mkdirSync(join(base, "project", "src"), { recursive: true });

    const root = join(base, "project");
    writeFileSync(
      join(root, "src", "auth.ts"),
      'export function verifyToken(t: string): boolean { return t === "ZQWARM_REAL_V1"; }\nexport function caller(): boolean { return verifyToken("x"); }\n',
    );
    const project = { root, cwd: root, isGitCheckout: false };
    await saveSettings(project, "project", { warmMode: true });
    const settings = await loadSettings(project);
    assert.equal(settings.warmMode, true);
    const scope = await compileScope(root);

    const shell = createLocalShell({
      runtimeEnv: {
        DEV_SANDBOX: "0",
        ZVEC_GREP_HOME: join(base, "state"),
        ZVEC_GREP_MODEL_CACHE: models,
      },
    });
    const binary = resolvePackagedBinary();
    const engine: Engine = makeEngine(shell, binary, { warmManager: manager, warmMode: true });
    const sig = new AbortController().signal;

    // 1. First indexed use builds index (direct write), then concurrent warm search & callers reuse one owned server.
    const gen1 = await ensureIndex(engine, project, settings, scope, "auto", sig, () => {});
    assert.equal(manager.stats().activeWorkers, 0, "cold readiness must never start a warm server");
    const [r1, r2] = await Promise.all([
      query(engine, scope, gen1, { kind: "search", hybrid: "verifyToken" }, sig),
      query(engine, scope, gen1, { kind: "callers", symbol: "verifyToken" }, sig),
    ]);
    assert.ok(r1.hits.some((h) => h.path === "src/auth.ts"));
    assert.ok(r2.hits.some((h) => h.path === "src/auth.ts"));
    const statsAfter = manager.stats();
    assert.equal(statsAfter.activeWorkers, 1, "one owned warm server must serve repeated indexed reads");
    assert.ok(statsAfter.warmHits >= 2, `expected >=2 warm hits, got ${statsAfter.warmHits}`);
    assert.equal(statsAfter.directFallbacks, 0, "true warm runs must not silently fall back to direct");

    // 2. Affirmative readiness reuses the already-running owned worker; a repeated hybrid query hits the same server.
    const hitsBeforeRepeat = manager.stats().warmHits;
    const gen1Repeat = await ensureIndex(engine, project, settings, scope, "auto", sig, () => {});
    assert.equal(gen1Repeat.manifestRevision, gen1.manifestRevision);
    assert.equal(
      manager.stats().warmHits,
      hitsBeforeRepeat + 1,
      "affirmative readiness on an already-running compatible worker must reuse the owned warm server",
    );
    assert.equal(manager.stats().activeWorkers, 1, "readiness must reuse the running worker instead of starting another one");
    const rRepeat = await query(engine, scope, gen1Repeat, { kind: "search", hybrid: "verifyToken" }, sig);
    assert.ok(rRepeat.hits.some((h) => h.path === "src/auth.ts"));
    assert.equal(
      manager.stats().warmHits,
      hitsBeforeRepeat + 2,
      "the repeated hybrid query must hit the same owned warm server without direct fallback",
    );
    assert.equal(manager.stats().directFallbacks, 0);

    // 3. Edit file -> ensureIndex detects staleness via warm readiness, refreshes directly, invalidates old warm server, and returns fresh content.
    writeFileSync(
      join(root, "src", "auth.ts"),
      'export function verifyToken(t: string): boolean { return t === "ZQWARM_REAL_V2_EDITED"; }\nexport function caller(): boolean { return verifyToken("x"); }\n',
    );
    const gen2 = await ensureIndex(engine, project, settings, scope, "auto", sig, () => {});
    assert.notEqual(gen2.manifestRevision, gen1.manifestRevision);
    const r3 = await query(engine, scope, gen2, { kind: "search", lexical: "ZQWARM_REAL_V2_EDITED" }, sig);
    assert.ok(r3.hits.some((h) => h.path === "src/auth.ts"));

    // 4. External process index refresh changes manifestRevision -> stale warm server cannot survive reuse.
    writeFileSync(
      join(root, "src", "auth.ts"),
      'export function verifyToken(t: string): boolean { return t === "ZQWARM_REAL_V3_EXTERNAL"; }\nexport function caller(): boolean { return verifyToken("x"); }\n',
    );
    execFileSync(binary, ["--index", root, "--mode", "direct", "--color", "never"], {
      cwd: root,
      env: {
        ...process.env,
        NO_COLOR: "1",
        ZVEC_GREP_HOME: join(base, "state"),
        ZVEC_GREP_MODEL_CACHE: models,
      },
      stdio: "ignore",
    });
    const gen3 = await ensureIndex(engine, project, settings, scope, "auto", sig, () => {});
    assert.notEqual(gen3.manifestRevision, gen2.manifestRevision);
    const r4 = await query(engine, scope, gen3, { kind: "search", lexical: "ZQWARM_REAL_V3_EXTERNAL" }, sig);
    assert.ok(r4.hits.some((h) => h.path === "src/auth.ts"));

    // 5. Stale generation is refused even with warmMode on.
    await assert.rejects(
      () => query(engine, scope, gen1, { kind: "search", lexical: "ZQWARM_REAL_V1" }, sig),
      QueryStaleError,
    );

    // 6. Clean teardown leaves zero active workers.
    await manager.disposeAll();
    assert.equal(manager.stats().activeWorkers, 0);

    // 7. Direct loopback server check: owned worker binds 127.0.0.1 only, rejects unauthenticated HTTP, and closes listener on stop.
    const directWorker = await spawnConfiguredShellWarmWorker(
      {
        root,
        binary,
        // Record actual termination attempts, without changing signal delivery.
        commandPrefix: `kill() { if [ "$1" = -TERM ]; then echo "$2" >> ../term-targets; fi; builtin kill "$@"; }`,
        runtimeEnv: {
          ZVEC_GREP_MODEL_CACHE: models,
        },
        modelCachePath: models,
        model: gen3.model,
        graph: gen3.graph,
        scanIdentity: gen3.scanIdentity,
        storageGeneration: gen3.storageGeneration,
        manifestRevision: gen3.manifestRevision,
      },
      sig,
    );
    try {
      const listen = directWorker.listen;
      assert.ok(listen !== undefined && listen.startsWith("127.0.0.1:"), `expected loopback listen address, got ${listen}`);
      const [host, portStr] = listen.split(":");
      const port = Number(portStr);
      const unauthStatus = await new Promise<number>((resolveStatus, rejectStatus) => {
        const req = http.request(
          {
            host,
            port,
            path: "/mcp",
            method: "POST",
            headers: { "content-type": "application/json" },
          },
          (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          },
        );
        req.on("error", rejectStatus);
        req.end("{}");
      });
      assert.equal(unauthStatus, 401, "unauthenticated loopback HTTP request must be rejected with 401");
      const status = await directWorker.run(["--status", root, "--check-ready"], sig, "non-model");
      assert.equal(status.exitCode, 0, status.stderr);
      await directWorker.stop();
      const termTargets = readFileSync(join(base, "term-targets"), "utf8").trim().split("\n");
      assert.deepEqual(termTargets, [String(directWorker.pid)], "never signal a completed request's reusable PID");
      const closed = await new Promise<boolean>((resolveClosed) => {
        const sock = connect({ host, port });
        sock.once("error", () => resolveClosed(true));
        sock.once("connect", () => {
          sock.destroy();
          resolveClosed(false);
        });
      });
      assert.equal(closed, true, "loopback listener must be closed after worker.stop()");
    } finally {
      await directWorker.stop();
    }
  } finally {
    await manager.disposeAll();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    rmSync(base, { recursive: true, force: true });
  }
});

function parseStatusState(result: RunResult): { readonly state: string; readonly exitCode: number } {
  const line = result.stderr
    .split(/\r?\n/)
    .find((candidate) => candidate.startsWith("Status diagnostics: "));
  assert.ok(line, `expected Status diagnostics JSON in stderr, got: ${result.stderr}`);
  const parsed = JSON.parse(line.slice("Status diagnostics: ".length)) as { state?: unknown };
  assert.equal(typeof parsed.state, "string", `expected string state in diagnostics: ${line}`);
  return { state: parsed.state as string, exitCode: result.exitCode };
}

test("direct vs warm readiness parity covers all required mutations without cold status starts", async () => {
  const manager = new WarmManager();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-parity-")));
  const prevHome = process.env.HOME;
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = join(base, "home");
  process.env.PI_CODING_AGENT_DIR = join(base, "agent");
  try {
    mkdirSync(join(base, "home"), { mode: 0o700, recursive: true });
    mkdirSync(join(base, "agent"), { mode: 0o700, recursive: true });
    mkdirSync(join(base, "state"), { mode: 0o700, recursive: true });
    const models = await mkdtemp(join(base, "model-cache-"));
    const root = join(base, "repo");
    mkdirSync(join(root, "src"), { recursive: true });

    const git = (args: readonly string[]): void => {
      execFileSync("git", ["-c", "user.name=Warm Parity", "-c", "user.email=parity@example.test", ...args], {
        cwd: root,
        stdio: "ignore",
      });
    };
    git(["init", "-q", "-b", "main"]);
    writeFileSync(
      join(root, "src", "auth.ts"),
      'export function verifyToken(t: string): boolean { return t === "ZQPARITY_LEN_A"; }\nexport function caller(): boolean { return verifyToken("x"); }\n',
    );
    writeFileSync(join(root, ".gitignore"), "");
    git(["add", "."]);
    git(["commit", "-qm", "initial"]);

    git(["checkout", "-qb", "feature"]);
    writeFileSync(
      join(root, "src", "auth.ts"),
      'export function verifyToken(t: string): boolean { return t === "ZQPARITY_BRANCH_FEAT"; }\nexport function caller(): boolean { return verifyToken("x"); }\n',
    );
    writeFileSync(join(root, "src", "feature-only.ts"), 'export const featFlag = "ZQPARITY_FEAT_FILE";\n');
    git(["add", "."]);
    git(["commit", "-qm", "feature"]);
    git(["checkout", "-q", "main"]);

    const project = { root, cwd: root, isGitCheckout: true };
    await saveSettings(project, "project", { warmMode: true });
    const settings = await loadSettings(project);
    const scope = await compileScope(root);

    const runtimeEnv = {
      DEV_SANDBOX: "0",
      ZVEC_GREP_HOME: join(base, "state"),
      ZVEC_GREP_MODEL_CACHE: models,
    };
    const shell = createLocalShell({ runtimeEnv });
    const binary = resolvePackagedBinary();
    const directEngine: Engine = makeEngine(shell, binary, { warmMode: false });
    const warmReadinessEngine: Engine = makeEngine(shell, binary, {
      warmManager: manager,
      warmMode: true,
      warmReadiness: true,
    });
    const sig = new AbortController().signal;

    const configFor = (gen: Awaited<ReturnType<typeof ensureIndex>>): WarmConfigKey => ({
      root,
      binary,
      runtimeEnv,
      modelCachePath: models,
      model: gen.model,
      graph: gen.graph,
      scanIdentity: gen.scanIdentity,
      storageGeneration: gen.storageGeneration,
      manifestRevision: gen.manifestRevision,
    });

    const compareStatus = async (
      gen: Awaited<ReturnType<typeof ensureIndex>>,
      label: string,
      expectedState: string,
    ): Promise<void> => {
      const directRes = await directEngine.run(
        root,
        ["--status", root, "--debug", "--check-ready", "--mode", "direct", "--color", "never"],
        sig,
        "non-model",
      );
      const warmOutcome = await manager.run({
        warmMode: true,
        operation: "indexed-readiness",
        config: configFor(gen),
        argv: ["--status", root, "--debug", "--check-ready", "--color", "never"],
        signal: sig,
        intent: "non-model",
        direct: () => assert.fail(`${label}: warm readiness must hit the already-running warm worker, not direct`),
      });
      assert.equal(warmOutcome.transport, "warm", `${label}: expected real warm transport`);
      assert.equal(manager.stats().directFallbacks, 0, `${label}: unexpected direct fallback`);

      const directDiag = parseStatusState(directRes);
      const warmDiag = parseStatusState(warmOutcome.result);
      assert.equal(directDiag.state, expectedState, `${label}: direct state mismatch`);
      assert.equal(warmDiag.state, directDiag.state, `${label}: warm state diverged from direct`);
      assert.equal(warmDiag.exitCode === 0, directDiag.exitCode === 0, `${label}: exit code readiness diverged`);
    };

    const startWarmFor = async (gen: Awaited<ReturnType<typeof ensureIndex>>): Promise<void> => {
      const res = await query(warmReadinessEngine, scope, gen, { kind: "search", hybrid: "verifyToken" }, sig);
      assert.ok(res.hits.length > 0);
      assert.equal(manager.stats().activeWorkers, 1);
      assert.equal(manager.stats().directFallbacks, 0);
    };

    // 1. Build initial index, then verify cold stale workspace does NOT cold-start a warm server just for statusCheck.
    const gen0 = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    assert.equal(manager.stats().activeWorkers, 0);
    assert.equal(manager.stats().warmHits, 0);

    writeFileSync(
      join(root, "src", "auth.ts"),
      'export function verifyToken(t: string): boolean { return t === "ZQPARITY_COLD_STALE"; }\nexport function caller(): boolean { return verifyToken("x"); }\n',
    );
    const genColdRefresh = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    assert.notEqual(genColdRefresh.manifestRevision, gen0.manifestRevision);
    assert.equal(manager.stats().activeWorkers, 0, "cold stale ensureIndex must not spawn a throwaway warm server");
    assert.equal(manager.stats().warmHits, 0);

    // 2. Start warm worker via query, then check ready parity + hybrid/graph parity against direct.
    await startWarmFor(genColdRefresh);
    await compareStatus(genColdRefresh, "unchanged ready", "ready");
    const [directHybrid, warmHybrid, directCallers, warmCallers] = await Promise.all([
      query(directEngine, scope, genColdRefresh, { kind: "search", hybrid: "verifyToken" }, sig),
      query(warmReadinessEngine, scope, genColdRefresh, { kind: "search", hybrid: "verifyToken" }, sig),
      query(directEngine, scope, genColdRefresh, { kind: "callers", symbol: "verifyToken" }, sig),
      query(warmReadinessEngine, scope, genColdRefresh, { kind: "callers", symbol: "verifyToken" }, sig),
    ]);
    assert.deepEqual(warmHybrid.hits.map((h) => h.path), directHybrid.hits.map((h) => h.path));
    assert.deepEqual(warmCallers.hits.map((h) => h.path), directCallers.hits.map((h) => h.path));

    // 3. Length-changing edit -> direct and warm both detect stale on the running warm server.
    writeFileSync(
      join(root, "src", "auth.ts"),
      'export function verifyToken(t: string): boolean { return t === "ZQPARITY_LEN_A"; }\nexport function caller(): boolean { return verifyToken("x"); }\n',
    );
    await compareStatus(genColdRefresh, "length-changing edit", "stale");
    const genLenEdit = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    await startWarmFor(genLenEdit);

    // 4. Same-length edit (identical byte size, bumped mtime) -> direct and warm both detect stale.
    const authPath = join(root, "src", "auth.ts");
    const beforeSameLen = readFileSync(authPath, "utf8");
    const afterSameLen = beforeSameLen.replace("ZQPARITY_LEN_A", "ZQPARITY_LEN_B");
    assert.equal(Buffer.byteLength(afterSameLen), Buffer.byteLength(beforeSameLen));
    const prevMtimeMs = statSync(authPath).mtimeMs;
    writeFileSync(authPath, afterSameLen);
    const bumped = new Date(Math.max(Date.now(), prevMtimeMs) + 2_000);
    utimesSync(authPath, bumped, bumped);
    await compareStatus(genLenEdit, "same-length edit", "stale");
    const genSameLen = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    await startWarmFor(genSameLen);
    const sameLenHits = await query(warmReadinessEngine, scope, genSameLen, { kind: "search", lexical: "ZQPARITY_LEN_B" }, sig);
    assert.ok(sameLenHits.hits.some((h) => h.path === "src/auth.ts"));

    // 5. New file added -> direct and warm both detect stale.
    const addedPath = join(root, "src", "added.ts");
    writeFileSync(addedPath, 'export const addedToken = "ZQPARITY_ADDED_FILE";\n');
    await compareStatus(genSameLen, "new file", "stale");
    const genAdded = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    await startWarmFor(genAdded);
    const addedHits = await query(warmReadinessEngine, scope, genAdded, { kind: "search", lexical: "ZQPARITY_ADDED_FILE" }, sig);
    assert.ok(addedHits.hits.some((h) => h.path === "src/added.ts"));

    // 6. Deleted file -> direct and warm both detect stale.
    rmSync(addedPath);
    await compareStatus(genAdded, "deleted file", "stale");
    const genDeleted = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    await startWarmFor(genDeleted);

    // 7. Git branch checkout -> direct and warm both detect stale.
    git(["checkout", "-f", "-q", "feature"]);
    await compareStatus(genDeleted, "git checkout", "stale");
    const genBranch = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    await startWarmFor(genBranch);
    const [directFeat, warmFeat] = await Promise.all([
      query(directEngine, scope, genBranch, { kind: "search", lexical: "ZQPARITY_FEAT_FILE" }, sig),
      query(warmReadinessEngine, scope, genBranch, { kind: "search", lexical: "ZQPARITY_FEAT_FILE" }, sig),
    ]);
    assert.deepEqual(warmFeat.hits.map((h) => h.path), directFeat.hits.map((h) => h.path));
    assert.ok(warmFeat.hits.some((h) => h.path === "src/feature-only.ts"));

    // 8. .gitignore change (ignore an indexed file, then unignore it) -> direct and warm both detect stale.
    writeFileSync(join(root, "src", "ignorable.ts"), 'export const ign = "ZQPARITY_IGNORABLE";\n');
    const genWithIgnorable = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    await startWarmFor(genWithIgnorable);
    writeFileSync(join(root, ".gitignore"), "src/ignorable.ts\n");
    await compareStatus(genWithIgnorable, ".gitignore add", "stale");
    const genIgnored = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    await startWarmFor(genIgnored);
    writeFileSync(join(root, ".gitignore"), "");
    await compareStatus(genIgnored, ".gitignore remove", "stale");
    const genUnignored = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    await startWarmFor(genUnignored);

    // 9. Rebuild -> invalidates prior warm server, ready parity holds, hybrid & graph results match direct.
    const genRebuilt = await ensureIndex(warmReadinessEngine, project, settings, scope, "rebuild", sig, () => {});
    assert.notEqual(genRebuilt.storageGeneration, genUnignored.storageGeneration);
    await startWarmFor(genRebuilt);
    await compareStatus(genRebuilt, "post-rebuild ready", "ready");
    const [directRebuiltCallers, warmRebuiltCallers] = await Promise.all([
      query(directEngine, scope, genRebuilt, { kind: "callers", symbol: "verifyToken" }, sig),
      query(warmReadinessEngine, scope, genRebuilt, { kind: "callers", symbol: "verifyToken" }, sig),
    ]);
    assert.deepEqual(warmRebuiltCallers.hits.map((h) => h.path), directRebuiltCallers.hits.map((h) => h.path));

    // 10. External process refresh -> compare pre-refresh warm status vs direct, then verify manifestRevision retires old warm server and returns fresh results.
    writeFileSync(
      join(root, "src", "auth.ts"),
      'export function verifyToken(t: string): boolean { return t === "ZQPARITY_EXT_REFRESH"; }\nexport function caller(): boolean { return verifyToken("x"); }\n',
    );
    execFileSync(binary, ["--index", root, "--mode", "direct", "--color", "never"], {
      cwd: root,
      env: { ...process.env, NO_COLOR: "1", ZVEC_GREP_HOME: join(base, "state"), ZVEC_GREP_MODEL_CACHE: models },
      stdio: "ignore",
    });
    await compareStatus(genRebuilt, "post-external-refresh on pre-refresh worker", "ready");
    await assert.rejects(
      () => query(warmReadinessEngine, scope, genRebuilt, { kind: "search", lexical: "ZQPARITY_EXT_REFRESH" }, sig),
      QueryStaleError,
    );
    const genExternal = await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", sig, () => {});
    assert.notEqual(genExternal.manifestRevision, genRebuilt.manifestRevision);
    await startWarmFor(genExternal);
    const extHits = await query(warmReadinessEngine, scope, genExternal, { kind: "search", lexical: "ZQPARITY_EXT_REFRESH" }, sig);
    assert.ok(extHits.hits.some((h) => h.path === "src/auth.ts"));

    // 11. Missing index -> direct and warm both report identical non-ready state.
    rmSync(join(root, ".zvec-grep"), { recursive: true, force: true });
    const directMissing = parseStatusState(
      await directEngine.run(
        root,
        ["--status", root, "--debug", "--check-ready", "--mode", "direct", "--color", "never"],
        sig,
        "non-model",
      ),
    );
    assert.notEqual(directMissing.exitCode, 0);
    await compareStatus(genExternal, "missing index", directMissing.state);

    await manager.disposeAll();
    assert.equal(manager.stats().activeWorkers, 0);
    assert.equal(manager.stats().directFallbacks, 0);
  } finally {
    await manager.disposeAll();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    rmSync(base, { recursive: true, force: true });
  }
});


test("real pinned markdown metadata parses over the owned warm server and matches direct results", async () => {
  const manager = new WarmManager();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-markdown-")));
  const prevHome = process.env.HOME;
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = join(base, "home");
  process.env.PI_CODING_AGENT_DIR = join(base, "agent");
  try {
    mkdirSync(join(base, "home"), { mode: 0o700, recursive: true });
    mkdirSync(join(base, "agent"), { mode: 0o700, recursive: true });
    mkdirSync(join(base, "state"), { mode: 0o700, recursive: true });
    const models = await mkdtemp(join(base, "model-cache-"));
    const root = join(base, "project");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(
      join(root, "docs", "guide.md"),
      [
        "# zqwarmmarkdown guide",
        "",
        "Rolling quota lease renewal window overview paragraph.",
        "",
        "## Section: with colon",
        "",
        "Rolling quota lease renewal window details zqwarmnested.",
        "",
        "### Deep heading",
        "",
        "Rolling quota lease renewal window details for the deep heading.",
        "",
        "## Tab\theading inside text",
        "",
        "Rolling quota lease renewal window details for the padded heading.",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(root, "docs", "notes.txt"),
      ["zqwarmmarkdown plain text file", "heading: this line looks like metadata", "heading_level: 3", ""].join("\n"),
    );
    writeFileSync(
      join(root, "src", "quota.ts"),
      [
        "export interface Lease { readonly id: string; readonly expiresAt: number; }",
        "export function renewLease(lease: Lease, windowMs: number): Lease {",
        "  // zqwarmmarkdown rolling quota lease renewal window",
        "  return { id: lease.id, expiresAt: lease.expiresAt + windowMs };",
        "}",
        "export function caller(): Lease { return renewLease({ id: 'a', expiresAt: 0 }, 60_000); }",
        "",
      ].join("\n"),
    );
    const project = { root, cwd: root, isGitCheckout: false };
    // Pin the seeded local model so a markdown-heavy workspace stays reproducible and offline.
    await saveSettings(project, "project", { warmMode: true, embeddingModel: "local/potion-code-16m-v2" });
    const settings = await loadSettings(project);
    const scope = await compileScope(root);

    const shell = createLocalShell({
      runtimeEnv: {
        DEV_SANDBOX: "0",
        ZVEC_GREP_HOME: join(base, "state"),
        ZVEC_GREP_MODEL_CACHE: models,
      },
    });
    const binary = resolvePackagedBinary();
    const directEngine: Engine = makeEngine(shell, binary, { warmMode: false });
    // Production-shaped warm engine: only { warmManager, warmMode }, no test-only readiness override.
    const warmEngine: Engine = makeEngine(shell, binary, { warmManager: manager, warmMode: true });
    const sig = new AbortController().signal;
    const generation = await ensureIndex(warmEngine, project, settings, scope, "auto", sig, () => {});

    for (const preview of ["none", "short", "full"] as const) {
      const request = { kind: "search", hybrid: "rolling quota lease renewal window", limit: 12, preview } as const;
      const warm = await query(warmEngine, scope, generation, request, sig);
      const direct = await query(directEngine, scope, generation, request, sig);
      assert.ok(
        warm.hits.some((hit) => hit.path === "docs/guide.md"),
        `warm markdown hits must parse with preview ${preview}`,
      );
      assert.ok(
        warm.hits.some((hit) => hit.path === "src/quota.ts"),
        `warm code hits must parse next to markdown hits with preview ${preview}`,
      );
      assert.deepEqual(
        warm.hits.map((hit) => `${hit.path}:${hit.line}:${hit.text}`),
        direct.hits.map((hit) => `${hit.path}:${hit.line}:${hit.text}`),
        `warm and direct evidence must match with preview ${preview}`,
      );
      assert.ok(
        warm.hits.every((hit) => !/^(?:heading|heading_level|scope):/.test(hit.text)),
        "metadata lines must never leak into evidence text",
      );
    }

    const nested = await query(warmEngine, scope, generation, { kind: "search", lexical: "zqwarmnested", limit: 5 }, sig);
    const nestedHit = nested.hits.find((hit) => hit.path === "docs/guide.md");
    assert.ok(nestedHit, "nested heading chunk with scope metadata must parse over warm transport");
    assert.equal(nestedHit.text, "## Section: with colon");
    assert.equal(nestedHit.symbol, undefined);

    const stats = manager.stats();
    assert.equal(stats.activeWorkers, 1, "one owned warm server must serve the markdown queries");
    assert.ok(stats.warmHits >= 4, `expected warm transport for every markdown query, got ${stats.warmHits}`);
    assert.equal(stats.directFallbacks, 0, "true warm runs must not silently fall back to direct");

    await manager.disposeAll();
    assert.equal(manager.stats().activeWorkers, 0);
  } finally {
    await manager.disposeAll();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    rmSync(base, { recursive: true, force: true });
  }
});


interface OverlapProcEntry {
  readonly pid: number;
  readonly state: string;
  readonly cwd: string | null;
  readonly exe: string | null;
  readonly cmdline: string;
}

function readOverlapProcEntries(): OverlapProcEntry[] {
  const entries: OverlapProcEntry[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] ?? "?";
      const cmdline = readFileSync(`/proc/${name}/cmdline`, "utf8").replace(/\0/g, " ");
      let cwd: string | null = null;
      try {
        cwd = readlinkSync(`/proc/${name}/cwd`);
      } catch {
        cwd = null;
      }
      let exe: string | null = null;
      try {
        exe = readlinkSync(`/proc/${name}/exe`);
      } catch {
        exe = null;
      }
      entries.push({ pid: Number(name), state, cwd, exe, cmdline });
    } catch {
      // The process exited while /proc was being scanned.
    }
  }
  return entries;
}

/** Waits for a proven condition with a deadline; the retry cadence never decides correctness. */
async function waitForOverlapCondition<T>(probe: () => T | undefined, timeoutMs: number, description: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`);
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
}

type SettledOutcome<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown };

test("overlapping external index refresh cannot leak stale evidence through the owned warm server", async () => {
  const manager = new WarmManager();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-overlap-")));
  const prevHome = process.env.HOME;
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = join(base, "home");
  process.env.PI_CODING_AGENT_DIR = join(base, "agent");
  const frozenPids: number[] = [];
  try {
    mkdirSync(join(base, "home"), { mode: 0o700, recursive: true });
    mkdirSync(join(base, "agent"), { mode: 0o700, recursive: true });
    const state = join(base, "state");
    mkdirSync(state, { mode: 0o700, recursive: true });
    const models = await mkdtemp(join(base, "model-cache-"));
    const root = join(base, "project");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });

    const writeSources = (version: string): void => {
      writeFileSync(
        join(root, "src", "auth.ts"),
        [
          `export function zqOverlapToken(): string { return "ZQOVERLAP_${version}"; }`,
          "export function zqOverlapCaller(): string { return zqOverlapToken(); }",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "docs", "overlap.md"),
        [
          `# zqOverlap notes ${version}`,
          "",
          `Rolling quota lease renewal window notes for ${version}.`,
          "",
          `## Nested section: ${version}`,
          "",
          `Rolling quota lease renewal window details for ${version}.`,
          "",
        ].join("\n"),
      );
    };
    writeSources("V1");

    const project = { root, cwd: root, isGitCheckout: false };
    // Pin the seeded local model so a markdown-heavy workspace stays reproducible and offline.
    await saveSettings(project, "project", { warmMode: true, embeddingModel: "local/potion-code-16m-v2" });
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    const shell = createLocalShell({
      runtimeEnv: { DEV_SANDBOX: "0", ZVEC_GREP_HOME: state, ZVEC_GREP_MODEL_CACHE: models },
    });
    const binary = resolvePackagedBinary();
    const binaryRealPath = realpathSync(binary);
    // Only the native binary counts as a warm request client; the owning shell carries the same
    // `--mode server` text inside its inline host script.
    const isNativeClient = (entry: OverlapProcEntry): boolean => {
      if (entry.exe === null) return false;
      try {
        return realpathSync(entry.exe) === binaryRealPath;
      } catch {
        return false;
      }
    };

    const engineCalls: string[][] = [];
    const recordEngine = (engine: Engine): Engine => ({
      ...engine,
      async run(workRoot, argv, signal, intent, progress): Promise<RunResult> {
        engineCalls.push([...argv]);
        return engine.run(workRoot, argv, signal, intent, progress);
      },
    });
    const directEngine = recordEngine(makeEngine(shell, binary, { warmMode: false }));
    // Production-shaped warm engine: only { warmManager, warmMode }, no test-only readiness override.
    const warmEngine = recordEngine(makeEngine(shell, binary, { warmManager: manager, warmMode: true }));
    const sig = new AbortController().signal;

    const countIndexWrites = (): number => engineCalls.filter((argv) => argv.includes("--index")).length;

    const externalRefresh = async (): Promise<void> => {
      const child = spawn(binary, ["--index", root, "--mode", "direct", "--color", "never"], {
        cwd: root,
        env: { ...process.env, NO_COLOR: "1", ZVEC_GREP_HOME: state, ZVEC_GREP_MODEL_CACHE: models },
        stdio: "ignore",
      });
      const exited = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => resolve(code));
      });
      const code = await Promise.race([
        exited,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("the external index refresh did not finish within 60s")), 60_000);
        }),
      ]);
      assert.equal(code, 0, "the external index refresh must succeed");
    };

    const findWarmClient = (token: string): OverlapProcEntry | undefined =>
      readOverlapProcEntries().find(
        (entry) => entry.state !== "Z" && entry.cwd === root && isNativeClient(entry) && entry.cmdline.includes("--mode server") && entry.cmdline.includes(token),
      );

    /**
     * Stops the per-request warm client so the host cannot deliver its reply frame. A live
     * (non-zombie) client proves the reply has not been emitted, so the production read provably
     * stays in flight until the client is resumed.
     */
    const freezeWarmClient = async (token: string): Promise<number> => {
      const client = await waitForOverlapCondition(() => findWarmClient(token), 30_000, `a running warm request client for ${token}`);
      process.kill(client.pid, "SIGSTOP");
      frozenPids.push(client.pid);
      await waitForOverlapCondition(
        () => readOverlapProcEntries().find((entry) => entry.pid === client.pid && entry.state === "T"),
        10_000,
        "the warm request client to stop",
      );
      return client.pid;
    };

    const resumeWarmClient = async (pid: number): Promise<void> => {
      try {
        process.kill(pid, "SIGCONT");
      } catch {
        // The client already exited after resuming.
      }
      await waitForOverlapCondition(
        () => {
          const entry = readOverlapProcEntries().find((candidate) => candidate.pid === pid);
          return entry === undefined || entry.state !== "T" ? true : undefined;
        },
        10_000,
        "the warm request client to resume",
      );
    };

    const track = <T>(promise: Promise<T>): { readonly flight: { settled: boolean }; readonly outcome: Promise<SettledOutcome<T>> } => {
      const flight = { settled: false };
      const outcome = promise.then(
        (value): SettledOutcome<T> => {
          flight.settled = true;
          return { ok: true, value };
        },
        (error: unknown): SettledOutcome<T> => {
          flight.settled = true;
          return { ok: false, error };
        },
      );
      return { flight, outcome };
    };

    const expectStaleRefusal = (outcome: SettledOutcome<unknown>, message: string): void => {
      assert.equal(outcome.ok, false, message);
      if (outcome.ok) throw new Error(message);
      assert.ok(outcome.error instanceof QueryStaleError, `${message}: expected QueryStaleError, received ${String(outcome.error)}`);
    };

    const describeHits = (hits: readonly { readonly path: string; readonly line: number; readonly text: string }[]): string[] =>
      hits.map((hit) => `${hit.path}:${hit.line}:${hit.text}`);

    // Phase 0: one owned server, warm and direct agree before any overlap.
    const gen1 = await ensureIndex(warmEngine, project, settings, scope, "auto", sig, () => {});
    const hybridRequest = { kind: "search", hybrid: "zqOverlapHybridA rolling quota lease renewal window", limit: 12, preview: "none" } as const;
    const warmBaseline = await query(warmEngine, scope, gen1, hybridRequest, sig);
    const directBaseline = await query(directEngine, scope, gen1, hybridRequest, sig);
    assert.deepEqual(describeHits(warmBaseline.hits), describeHits(directBaseline.hits), "warm and direct evidence must match before any overlap");
    assert.ok(
      warmBaseline.hits.some((hit) => hit.path === "docs/overlap.md"),
      "markdown hits must parse through the warm transport",
    );
    assert.equal(manager.stats().activeWorkers, 1);

    // Phase A: a hybrid read overlaps an external refresh that lands while the read is in flight.
    const warmHitsBeforeA = manager.stats().warmHits;
    const writesBeforeA = countIndexWrites();
    const pendingA = track(query(warmEngine, scope, gen1, hybridRequest, sig));
    const frozenA = await freezeWarmClient("zqOverlapHybridA");
    assert.equal(pendingA.flight.settled, false, "a live warm client proves the reply frame has not been delivered");
    writeSources("V2");
    await externalRefresh();
    assert.equal(pendingA.flight.settled, false, "the external refresh must complete while the warm read is still in flight");
    assert.equal(countIndexWrites(), writesBeforeA, "an overlapping refresh must never be replayed as an owned write");
    await resumeWarmClient(frozenA);
    expectStaleRefusal(await pendingA.outcome, "evidence from a generation superseded during the read must be refused");
    const statsAfterA = manager.stats();
    assert.equal(statsAfterA.warmHits - warmHitsBeforeA, 1, "the overlapped read must have used the owned warm server");
    assert.equal(statsAfterA.directFallbacks, 0, "an overlapping refresh must not degrade a warm read to direct");
    await assert.rejects(() => query(warmEngine, scope, gen1, hybridRequest, sig), QueryStaleError);
    await assert.rejects(() => query(directEngine, scope, gen1, hybridRequest, sig), QueryStaleError);

    // Phase A': sequential control — a read that settles before the next refresh keeps valid evidence.
    const gen2 = await ensureIndex(warmEngine, project, settings, scope, "auto", sig, () => {});
    assert.notEqual(gen2.manifestRevision, gen1.manifestRevision, "the external refresh must have advanced the manifest revision");
    const control = await query(warmEngine, scope, gen2, { kind: "search", lexical: "ZQOVERLAP_V2", limit: 5, preview: "none" }, sig);
    assert.ok(
      control.hits.some((hit) => hit.path === "src/auth.ts" && hit.text.includes("ZQOVERLAP_V2")),
      "a read that settles before the next refresh keeps valid evidence for that generation",
    );
    writeSources("V3");
    await externalRefresh();
    await assert.rejects(() => query(warmEngine, scope, gen2, hybridRequest, sig), QueryStaleError);
    await assert.rejects(() => query(directEngine, scope, gen2, hybridRequest, sig), QueryStaleError);

    // Phase B: a graph read overlaps an external refresh.
    const gen3 = await ensureIndex(warmEngine, project, settings, scope, "auto", sig, () => {});
    const graphRequest = { kind: "callers", symbol: "zqOverlapToken", limit: 10 } as const;
    const warmGraph = await query(warmEngine, scope, gen3, graphRequest, sig);
    const directGraph = await query(directEngine, scope, gen3, graphRequest, sig);
    assert.deepEqual(describeHits(warmGraph.hits), describeHits(directGraph.hits), "graph evidence must match before the overlap");
    assert.ok(warmGraph.hits.length > 0, "the callers query must return evidence");
    const warmHitsBeforeB = manager.stats().warmHits;
    const writesBeforeB = countIndexWrites();
    const pendingB = track(query(warmEngine, scope, gen3, graphRequest, sig));
    const frozenB = await freezeWarmClient("zqOverlapToken");
    assert.equal(pendingB.flight.settled, false, "a live warm client proves the graph reply frame has not been delivered");
    writeSources("V4");
    await externalRefresh();
    assert.equal(pendingB.flight.settled, false, "the external refresh must complete while the graph read is still in flight");
    assert.equal(countIndexWrites(), writesBeforeB, "an overlapping refresh must never be replayed as an owned write");
    await resumeWarmClient(frozenB);
    expectStaleRefusal(await pendingB.outcome, "graph evidence from a generation superseded during the read must be refused");
    const statsAfterB = manager.stats();
    assert.equal(statsAfterB.warmHits - warmHitsBeforeB, 1, "the overlapped graph read must have used the owned warm server");
    assert.equal(statsAfterB.directFallbacks, 0, "an overlapping refresh must not degrade a warm graph read to direct");
    await assert.rejects(() => query(warmEngine, scope, gen3, graphRequest, sig), QueryStaleError);
    await assert.rejects(() => query(directEngine, scope, gen3, graphRequest, sig), QueryStaleError);

    // Phase C: the fresh generation serves matching evidence on both transports.
    const gen4 = await ensureIndex(warmEngine, project, settings, scope, "auto", sig, () => {});
    assert.notEqual(gen4.manifestRevision, gen3.manifestRevision, "the second external refresh must have advanced the manifest revision");
    const freshRequest = { kind: "search", lexical: "ZQOVERLAP_V4", limit: 5, preview: "none" } as const;
    const warmFresh = await query(warmEngine, scope, gen4, freshRequest, sig);
    const directFresh = await query(directEngine, scope, gen4, freshRequest, sig);
    assert.deepEqual(describeHits(warmFresh.hits), describeHits(directFresh.hits), "warm and direct evidence must match on the fresh generation");
    assert.ok(
      warmFresh.hits.some((hit) => hit.path === "src/auth.ts" && hit.text.includes("ZQOVERLAP_V4")),
      "the fresh generation must expose the latest externally refreshed content",
    );
    const warmGraphFresh = await query(warmEngine, scope, gen4, graphRequest, sig);
    const directGraphFresh = await query(directEngine, scope, gen4, graphRequest, sig);
    assert.deepEqual(describeHits(warmGraphFresh.hits), describeHits(directGraphFresh.hits), "graph evidence must match on the fresh generation");

    const finalStats = manager.stats();
    assert.equal(finalStats.activeWorkers, 1, "only the fresh generation may keep an owned warm server");
    assert.equal(finalStats.directFallbacks, 0, "true warm runs must never silently fall back to direct");
    for (const argv of engineCalls) {
      const modeAt = argv.indexOf("--mode");
      assert.ok(modeAt < 0 || argv[modeAt + 1] === "direct", `native calls must stay direct: ${argv.join(" ")}`);
      assert.ok(!argv.includes("--server"), `the engine must never start a daemon itself: ${argv.join(" ")}`);
    }
    await waitForOverlapCondition(
      () =>
        readOverlapProcEntries().some(
          (entry) => entry.state !== "Z" && entry.cwd === root && isNativeClient(entry) && entry.cmdline.includes("--mode server"),
        )
          ? undefined
          : true,
      10_000,
      "all warm request clients to exit",
    );

    await manager.disposeAll();
    assert.equal(manager.stats().activeWorkers, 0);
  } finally {
    for (const pid of frozenPids) {
      try {
        process.kill(pid, "SIGCONT");
      } catch {
        // The client already exited.
      }
    }
    await manager.disposeAll();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    rmSync(base, { recursive: true, force: true });
  }
});


function isNativeWarmProcess(entry: OverlapProcEntry, binaryRealPath: string): boolean {
  if (entry.exe === null) return false;
  try {
    return realpathSync(entry.exe) === binaryRealPath;
  } catch {
    return false;
  }
}

test("production-aligned readiness reuses an owned warm worker and survives an overlapping external refresh", async () => {
  const manager = new WarmManager();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-readiness-")));
  const prevHome = process.env.HOME;
  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.HOME = join(base, "home");
  process.env.PI_CODING_AGENT_DIR = join(base, "agent");
  const frozenPids: number[] = [];
  try {
    mkdirSync(join(base, "home"), { mode: 0o700, recursive: true });
    mkdirSync(join(base, "agent"), { mode: 0o700, recursive: true });
    const state = join(base, "state");
    mkdirSync(state, { mode: 0o700, recursive: true });
    const models = await mkdtemp(join(base, "model-cache-"));
    const root = join(base, "project");
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "docs"), { recursive: true });

    const writeSources = (version: string): void => {
      writeFileSync(
        join(root, "src", "auth.ts"),
        [
          `export function zqReadinessToken(): string { return "ZQREADINESS_${version}"; }`,
          "export function zqReadinessCaller(): string { return zqReadinessToken(); }",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(root, "docs", "readiness.md"),
        [
          `# zqReadiness notes ${version}`,
          "",
          `Rolling quota lease renewal window notes for ${version}.`,
          "",
          `## Nested section: ${version}`,
          "",
          `Rolling quota lease renewal window details for ${version}.`,
          "",
        ].join("\n"),
      );
    };
    writeSources("V1");

    const project = { root, cwd: root, isGitCheckout: false };
    // Pin the seeded local model so a markdown-heavy workspace stays reproducible and offline.
    await saveSettings(project, "project", { warmMode: true, embeddingModel: "local/potion-code-16m-v2" });
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    const shell = createLocalShell({
      runtimeEnv: { DEV_SANDBOX: "0", ZVEC_GREP_HOME: state, ZVEC_GREP_MODEL_CACHE: models },
    });
    const binary = resolvePackagedBinary();
    const binaryRealPath = realpathSync(binary);

    const engineCalls: string[][] = [];
    // Duplicate of production wiring (src/tool.ts defaultDependencies.createEngine): only
    // { warmManager, warmMode } is passed, never an explicit warmReadiness override.
    const baseEngine = makeEngine(shell, binary, { warmManager: manager, warmMode: true });
    const engine: Engine = {
      ...baseEngine,
      async run(workRoot, argv, signal, intent, progress): Promise<RunResult> {
        engineCalls.push([...argv]);
        return baseEngine.run(workRoot, argv, signal, intent, progress);
      },
    };
    const sig = new AbortController().signal;

    const countIndexWrites = (): number => engineCalls.filter((argv) => argv.includes("--index")).length;

    const externalRefresh = async (): Promise<void> => {
      const child = spawn(binary, ["--index", root, "--mode", "direct", "--color", "never"], {
        cwd: root,
        env: { ...process.env, NO_COLOR: "1", ZVEC_GREP_HOME: state, ZVEC_GREP_MODEL_CACHE: models },
        stdio: "ignore",
      });
      const exited = new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", (code) => resolve(code));
      });
      const code = await Promise.race([
        exited,
        new Promise<never>((_, reject) => {
          setTimeout(() => reject(new Error("the external index refresh did not finish within 60s")), 60_000);
        }),
      ]);
      assert.equal(code, 0, "the external index refresh must succeed");
    };

    const findReadinessClient = (): OverlapProcEntry | undefined =>
      readOverlapProcEntries().find(
        (entry) =>
          entry.state !== "Z" &&
          entry.cwd === root &&
          isNativeWarmProcess(entry, binaryRealPath) &&
          entry.cmdline.includes("--status") &&
          entry.cmdline.includes("--check-ready") &&
          entry.cmdline.includes("--mode server"),
      );

    const freezeReadinessClient = async (): Promise<number> => {
      const client = await waitForOverlapCondition(findReadinessClient, 30_000, "a running warm readiness client");
      process.kill(client.pid, "SIGSTOP");
      frozenPids.push(client.pid);
      await waitForOverlapCondition(
        () => readOverlapProcEntries().find((entry) => entry.pid === client.pid && entry.state === "T"),
        10_000,
        "the warm readiness client to stop",
      );
      return client.pid;
    };

    const resumeClient = async (pid: number): Promise<void> => {
      try {
        process.kill(pid, "SIGCONT");
      } catch {
        // The client already exited after resuming.
      }
      await waitForOverlapCondition(
        () => {
          const entry = readOverlapProcEntries().find((candidate) => candidate.pid === pid);
          return entry === undefined || entry.state !== "T" ? true : undefined;
        },
        10_000,
        "the warm readiness client to resume",
      );
    };

    const track = <T>(
      promise: Promise<T>,
    ): { readonly flight: { settled: boolean }; readonly outcome: Promise<SettledOutcome<T>> } => {
      const flight = { settled: false };
      const outcome = promise.then(
        (value): SettledOutcome<T> => {
          flight.settled = true;
          return { ok: true, value };
        },
        (error: unknown): SettledOutcome<T> => {
          flight.settled = true;
          return { ok: false, error };
        },
      );
      return { flight, outcome };
    };

    const exposesRefreshedContent = (hits: readonly { readonly path: string; readonly text: string }[]): boolean =>
      hits.some((hit) => hit.path === "src/auth.ts" && hit.text.includes("ZQREADINESS_V2"));
    const refreshedRequest = { kind: "search", lexical: "ZQREADINESS_V2", limit: 5, preview: "none" } as const;

    // Phase 1: cold readiness must never start a warm server.
    const gen1 = await ensureIndex(engine, project, settings, scope, "auto", sig, () => {});
    assert.equal(manager.stats().activeWorkers, 0, "readiness must never cold-start a warm server");
    assert.equal(manager.stats().warmHits, 0, "cold readiness and the initial build must stay direct");

    // Phase 2: an indexed read starts the owned worker, and repeated readiness reuses it.
    const read = await query(
      engine,
      scope,
      gen1,
      { kind: "search", hybrid: "zqReadiness rolling quota lease renewal window", limit: 12, preview: "none" },
      sig,
    );
    assert.ok(
      read.hits.some((hit) => hit.path === "docs/readiness.md"),
      "markdown hits must parse over warm transport",
    );
    assert.equal(manager.stats().activeWorkers, 1);
    const callsBeforeRepeat = engineCalls.length;
    const warmHitsBeforeRepeat = manager.stats().warmHits;
    const gen1Repeat = await ensureIndex(engine, project, settings, scope, "auto", sig, () => {});
    assert.equal(gen1Repeat.manifestRevision, gen1.manifestRevision);
    assert.deepEqual(
      engineCalls.slice(callsBeforeRepeat),
      [],
      "readiness through an already-running compatible worker must not spawn any direct native call",
    );
    assert.equal(manager.stats().warmHits - warmHitsBeforeRepeat, 1, "readiness must reuse the owned warm worker");
    assert.equal(manager.stats().directFallbacks, 0);
    assert.equal(manager.stats().activeWorkers, 1, "readiness must reuse the running worker instead of starting another one");

    // Phase 3: an external refresh commits while the warm readiness verdict is still in flight.
    const callsBeforeOverlap = engineCalls.length;
    const writesBeforeOverlap = countIndexWrites();
    const pending = track(ensureIndex(engine, project, settings, scope, "auto", sig, () => {}));
    const frozen = await freezeReadinessClient();
    assert.equal(pending.flight.settled, false, "a live readiness client proves the reply frame has not been delivered");
    assert.deepEqual(
      engineCalls.slice(callsBeforeOverlap).filter((argv) => argv[0] === "--status"),
      [],
      "the readiness verdict must come from the owned warm worker, not from a direct status",
    );
    writeSources("V2");
    await externalRefresh();
    assert.equal(pending.flight.settled, false, "the external refresh must complete while warm readiness is still in flight");
    assert.equal(countIndexWrites(), writesBeforeOverlap, "an overlapping external refresh must never be replayed as an owned write");
    await resumeClient(frozen);
    const outcome = await pending.outcome;
    if (outcome.ok) {
      const settledGeneration = await ensureIndex(engine, project, settings, scope, "auto", sig, () => {});
      assert.equal(
        outcome.value.manifestRevision,
        settledGeneration.manifestRevision,
        "readiness overlapped by an external refresh must never bind a superseded manifest revision",
      );
      const attempted = await query(engine, scope, outcome.value, refreshedRequest, sig).then(
        (value) => ({ ok: true as const, value }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      if (attempted.ok) {
        assert.ok(
          exposesRefreshedContent(attempted.value.hits),
          "an overlapped generation must expose the externally refreshed content",
        );
      } else {
        assert.ok(
          attempted.error instanceof QueryStaleError,
          `an overlapped generation may only be refused as stale, got ${String(attempted.error)}`,
        );
      }
    } else {
      assert.ok(
        outcome.error instanceof IndexStaleError ||
          outcome.error instanceof IndexBlockedError ||
          outcome.error instanceof IndexBuildError ||
          outcome.error instanceof EngineError,
        `readiness overlapped by an external refresh may only fail with a typed index or engine error, got ${String(outcome.error)}`,
      );
      const recovered = await ensureIndex(engine, project, settings, scope, "auto", sig, () => {});
      const evidence = await query(engine, scope, recovered, refreshedRequest, sig);
      assert.ok(exposesRefreshedContent(evidence.hits), "a later readiness must recover onto the externally refreshed content");
    }

    await assert.rejects(
      () => query(engine, scope, gen1, refreshedRequest, sig),
      QueryStaleError,
      "the pre-refresh generation must be refused after the overlap",
    );
    for (const argv of engineCalls.filter((candidate) => candidate.includes("--index"))) {
      assert.equal(argv[argv.indexOf("--mode") + 1], "direct", `every index write must stay direct: ${argv.join(" ")}`);
    }
    assert.equal(manager.stats().directFallbacks, 0, "warm readiness must not degrade into a silent direct fallback");
    await waitForOverlapCondition(
      () =>
        readOverlapProcEntries().some(
          (entry) =>
            entry.state !== "Z" &&
            entry.cwd === root &&
            isNativeWarmProcess(entry, binaryRealPath) &&
            entry.cmdline.includes("--mode server"),
        )
          ? undefined
          : true,
      10_000,
      "all warm request clients to exit",
    );

    await manager.disposeAll();
    assert.equal(manager.stats().activeWorkers, 0);
  } finally {
    for (const pid of frozenPids) {
      try {
        process.kill(pid, "SIGCONT");
      } catch {
        // The client already exited.
      }
    }
    await manager.disposeAll();
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    rmSync(base, { recursive: true, force: true });
  }
});
