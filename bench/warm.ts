import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { resolvePackagedBinary } from "../src/engine.ts";

export interface WarmBenchOptions {
  readonly trials: number;
  readonly modelCacheSeed?: string;
  readonly json?: boolean;
}

export interface WarmRunSample {
  readonly latencyMs: number;
  readonly output: string;
  readonly exitCode: number;
}

export interface LatencyStats {
  readonly n: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number | null;
  readonly meanMs: number;
  readonly maxMs: number;
}

export interface TaskComparison {
  readonly trials: number;
  readonly direct: LatencyStats;
  readonly warm: LatencyStats;
  readonly deltaP50Ms: number;
  readonly speedupP50: number | null;
  readonly equivalent: boolean;
  readonly mismatches: number;
}

export interface WarmBenchReport {
  readonly mode: "offline-exact-only" | "seeded-full";
  readonly trials: number;
  readonly coldIndexBuildMs: number | null;
  readonly daemonStartupMs: number;
  readonly daemonTeardownMs: number;
  readonly isolation: {
    readonly disposableBaseDir: string;
    readonly loopbackOnly: boolean;
    readonly port: number;
    readonly daemonPidMatchesLock: boolean;
    readonly unauthenticatedMcpStatus: number | null;
    readonly seededCacheCopied: boolean;
  };
  readonly memory: {
    readonly daemonIdleRssBytes: number | null;
    readonly daemonPostRssBytes: number | null;
    readonly daemonPeakHwmBytes: number | null;
  };
  readonly teardown: {
    readonly daemonStopped: boolean;
    readonly portClosed: boolean;
    readonly tempDirRemoved: boolean;
  };
  readonly indexedSkippedReason?: string;
  readonly tasks: {
    readonly exact: TaskComparison;
    readonly hybrid?: TaskComparison;
    readonly fts?: TaskComparison;
    readonly callers?: TaskComparison;
    readonly status?: TaskComparison;
  };
}

export function parseWarmBenchArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): WarmBenchOptions {
  let trialsRaw = env.PI_ZG_WARM_TRIALS;
  let seedRaw = env.PI_ZG_WARM_MODEL_CACHE_SRC;
  let json = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--trials") {
      trialsRaw = argv[index + 1];
      index += 1;
      continue;
    }
    if (arg === "--model-cache-seed") {
      seedRaw = argv[index + 1];
      index += 1;
      continue;
    }
    throw new Error(`Unsupported warm benchmark argument: ${arg}`);
  }

  let trials = 5;
  if (trialsRaw !== undefined) {
    const parsed = Number(trialsRaw);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 100) {
      throw new Error(`Invalid trials value (${trialsRaw}): expected integer between 1 and 100`);
    }
    trials = parsed;
  }

  let modelCacheSeed: string | undefined;
  if (seedRaw !== undefined && seedRaw.trim().length > 0) {
    const resolved = resolve(seedRaw.trim());
    let info;
    try {
      info = statSync(resolved);
    } catch {
      throw new Error(`Model cache seed directory does not exist: ${resolved}`);
    }
    if (!info.isDirectory()) {
      throw new Error(`Model cache seed path is not a directory: ${resolved}`);
    }
    modelCacheSeed = resolved;
  }

  return {
    trials,
    ...(modelCacheSeed !== undefined ? { modelCacheSeed } : {}),
    json,
  };
}

export function parseProcStatusMemory(statusText: string): {
  readonly rssBytes: number | null;
  readonly hwmBytes: number | null;
} {
  const parseKb = (key: string): number | null => {
    const match = new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, "m").exec(statusText);
    return match ? Number(match[1]) * 1024 : null;
  };
  return {
    rssBytes: parseKb("VmRSS"),
    hwmBytes: parseKb("VmHWM"),
  };
}

function readPidMemory(pid: number | undefined): { readonly rssBytes: number | null; readonly hwmBytes: number | null } {
  if (pid === undefined) return { rssBytes: null, hwmBytes: null };
  try {
    return parseProcStatusMemory(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return { rssBytes: null, hwmBytes: null };
  }
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

function percentile(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round2(sorted[index]!);
}

function latencyStats(values: readonly number[]): LatencyStats {
  if (values.length === 0) {
    throw new Error("Cannot summarize empty latency sample list");
  }
  const sorted = [...values].sort((left, right) => left - right);
  const mean = values.reduce((acc, val) => acc + val, 0) / values.length;
  return {
    n: values.length,
    minMs: round2(sorted[0]!),
    p50Ms: percentile(sorted, 50),
    p95Ms: values.length >= 5 ? percentile(sorted, 95) : null,
    meanMs: round2(mean),
    maxMs: round2(sorted[sorted.length - 1]!),
  };
}

export function summarizeWarmComparison(
  directSamples: readonly WarmRunSample[],
  warmSamples: readonly WarmRunSample[],
): TaskComparison {
  if (directSamples.length === 0 || directSamples.length !== warmSamples.length) {
    throw new Error("Direct and warm sample lists must be non-empty and equal length");
  }
  const direct = latencyStats(directSamples.map((sample) => sample.latencyMs));
  const warm = latencyStats(warmSamples.map((sample) => sample.latencyMs));
  let mismatches = 0;
  for (let index = 0; index < directSamples.length; index += 1) {
    const d = directSamples[index]!;
    const w = warmSamples[index]!;
    if (d.exitCode !== w.exitCode || d.output !== w.output) {
      mismatches += 1;
    }
  }
  const deltaP50Ms = round2(warm.p50Ms - direct.p50Ms);
  const speedupP50 = warm.p50Ms > 0 ? round2(direct.p50Ms / warm.p50Ms) : null;
  return {
    trials: directSamples.length,
    direct,
    warm,
    deltaP50Ms,
    speedupP50,
    equivalent: mismatches === 0,
    mismatches,
  };
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => rejectPort(new Error("Failed to allocate ephemeral loopback port")));
        return;
      }
      const { port } = address;
      server.close((closeErr) => {
        if (closeErr) rejectPort(closeErr);
        else resolvePort(port);
      });
    });
  });
}

async function isLoopbackPortOpen(port: number): Promise<boolean> {
  return new Promise((resolveOpen) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.destroy();
      resolveOpen(true);
    });
    socket.once("error", () => resolveOpen(false));
  });
}

function buildIsolatedEnv(paths: {
  readonly home: string;
  readonly zgHome: string;
  readonly cacheDir: string;
  readonly tokenFile: string;
}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("ZVEC_GREP_") ||
      key === "DASHSCOPE_API_KEY" ||
      key === "QWEN_API_KEY"
    ) {
      delete env[key];
    }
  }
  env.HOME = paths.home;
  env.NO_COLOR = "1";
  env.ZVEC_GREP_HOME = paths.zgHome;
  env.ZVEC_GREP_MODEL_CACHE = paths.cacheDir;
  env.ZVEC_GREP_SERVER_TOKEN_FILE = paths.tokenFile;
  return env;
}

async function runZg(
  binary: string,
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<WarmRunSample> {
  const started = performance.now();
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      binary,
      [...argv],
      { cwd, env, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 60_000 },
      (error, stdout, stderr) => {
        const latencyMs = performance.now() - started;
        if (error) {
          const code = typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : 1;
          if (argv.includes("--status") && code === 1) {
            resolveRun({ latencyMs, output: `${stdout}\n${stderr}`, exitCode: code });
            return;
          }
          rejectRun(new Error(`zg ${argv.join(" ")} failed (exit ${code}): ${stderr.trim() || error.message}`));
          return;
        }
        resolveRun({ latencyMs, output: stdout, exitCode: 0 });
      },
    );
  });
}

function writeSyntheticFixture(projectDir: string): void {
  mkdirSync(join(projectDir, "src", "auth"), { recursive: true });
  mkdirSync(join(projectDir, "src", "http"), { recursive: true });
  mkdirSync(join(projectDir, "docs"), { recursive: true });
  writeFileSync(
    join(projectDir, "src", "auth", "session.ts"),
    [
      "export interface SessionPayload { readonly userId: string; readonly expiresAt: number; }",
      "export function validateSessionToken(token: string): SessionPayload | null {",
      '  if (!token.startsWith("WARM_BENCH_EXACT_TOKEN:")) return null;',
      "  return { userId: token.slice(23), expiresAt: 1800000000 };",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(projectDir, "src", "http", "middleware.ts"),
    [
      'import { validateSessionToken } from "../auth/session.ts";',
      "export function requireAuthHeader(header: string | undefined): string | null {",
      "  if (!header) return null;",
      "  const payload = validateSessionToken(header);",
      "  return payload ? payload.userId : null;",
      "}",
    ].join("\n") + "\n",
  );
  writeFileSync(
    join(projectDir, "docs", "architecture.md"),
    "# Session Validation\nRequests validate bearer session tokens in `src/auth/session.ts` via `requireAuthHeader`.\n",
  );
  for (let index = 0; index < 40; index += 1) {
    writeFileSync(
      join(projectDir, "src", `module-${index}.ts`),
      `export function helper${index}(x: number): number { return x + ${index}; }\n`,
    );
  }
}

async function waitForDaemonReady(
  lockPath: string,
  child: ChildProcess,
  expectedPort: number,
  timeoutMs = 10_000,
): Promise<{ readonly pidMatches: boolean; readonly listen: string }> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Warm daemon exited prematurely with code ${child.exitCode}`);
    }
    if (existsSync(lockPath)) {
      try {
        const parsed = JSON.parse(readFileSync(lockPath, "utf8")) as {
          pid?: unknown;
          listen?: unknown;
          ready?: unknown;
        };
        if (parsed.ready === true && parsed.listen === `127.0.0.1:${expectedPort}`) {
          return {
            pidMatches: parsed.pid === child.pid,
            listen: parsed.listen,
          };
        }
      } catch {
        // Lock file still being written.
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for warm daemon readiness at ${lockPath}`);
}

async function stopDaemon(child: ChildProcess | undefined): Promise<boolean> {
  if (!child) return true;
  if (child.exitCode !== null || child.signalCode !== null) return true;
  const waitExit = (ms: number): Promise<boolean> =>
    new Promise((resolveDone) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolveDone(true);
        return;
      }
      const timer = setTimeout(() => {
        child.removeListener("exit", onExit);
        resolveDone(false);
      }, ms);
      const onExit = (): void => {
        clearTimeout(timer);
        resolveDone(true);
      };
      child.once("exit", onExit);
    });
  try {
    child.kill("SIGTERM");
  } catch {
    return true;
  }
  if (await waitExit(2000)) return true;
  try {
    child.kill("SIGKILL");
  } catch {
    return true;
  }
  return waitExit(1500);
}

async function runPairedTask(
  binary: string,
  baseArgv: readonly string[],
  projectDir: string,
  env: NodeJS.ProcessEnv,
  trials: number,
): Promise<TaskComparison> {
  // Single warmup call per mode before timing repeated steady-state latency.
  await runZg(binary, [...baseArgv, "--mode", "direct"], projectDir, env);
  await runZg(binary, [...baseArgv, "--mode", "server"], projectDir, env);
  const directSamples: WarmRunSample[] = [];
  const warmSamples: WarmRunSample[] = [];
  for (let trial = 0; trial < trials; trial += 1) {
    directSamples.push(await runZg(binary, [...baseArgv, "--mode", "direct"], projectDir, env));
    warmSamples.push(await runZg(binary, [...baseArgv, "--mode", "server"], projectDir, env));
  }
  return summarizeWarmComparison(directSamples, warmSamples);
}

export async function runWarmBenchmark(options: WarmBenchOptions): Promise<WarmBenchReport> {
  const binary = resolvePackagedBinary();
  const baseDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-zg-warm-bench-")));
  chmodSync(baseDir, 0o700);
  const home = join(baseDir, "home");
  const zgHome = join(baseDir, "zg-home");
  const cacheDir = join(baseDir, "model-cache");
  const projectDir = join(baseDir, "project");
  const tokenFile = join(baseDir, "server.token");

  let child: ChildProcess | undefined;
  let port = 0;
  let daemonStopped = false;
  let portClosed = false;
  let tempDirRemoved = false;
  let daemonTeardownMs = 0;

  const onSignal = (): void => {
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Best-effort emergency cleanup.
      }
    }
    try {
      rmSync(baseDir, { recursive: true, force: true });
    } catch {
      // Best-effort emergency cleanup.
    }
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    mkdirSync(home, { mode: 0o700, recursive: true });
    mkdirSync(zgHome, { mode: 0o700, recursive: true });
    mkdirSync(cacheDir, { mode: 0o700, recursive: true });
    mkdirSync(projectDir, { mode: 0o700, recursive: true });
    writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600 });
    writeSyntheticFixture(projectDir);

    const seededCacheCopied = options.modelCacheSeed !== undefined;
    if (options.modelCacheSeed !== undefined) {
      cpSync(options.modelCacheSeed, cacheDir, { recursive: true });
    }

    const env = buildIsolatedEnv({ home, zgHome, cacheDir, tokenFile });
    let coldIndexBuildMs: number | null = null;
    if (seededCacheCopied) {
      const idx = await runZg(
        binary,
        ["--index", projectDir, "--graph", "--mode", "direct", "--color", "never"],
        projectDir,
        env,
      );
      coldIndexBuildMs = round2(idx.latencyMs);
    }

    port = await allocateLoopbackPort();
    const listenAddr = `127.0.0.1:${port}`;
    const daemonStarted = performance.now();
    child = spawn(binary, ["--server", "run", "--listen", listenAddr, "--token-file", tokenFile], {
      cwd: projectDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const lockPath = join(zgHome, "daemon", "instance.lock");
    const ready = await waitForDaemonReady(lockPath, child, port);
    const daemonStartupMs = round2(performance.now() - daemonStarted);

    // Verify public /mcp rejects unauthenticated callers.
    let unauthenticatedMcpStatus: number | null = null;
    try {
      const response = await fetch(`http://${listenAddr}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      unauthenticatedMcpStatus = response.status;
    } catch {
      unauthenticatedMcpStatus = null;
    }

    const idleMem = readPidMemory(child.pid);

    const exact = await runPairedTask(
      binary,
      ["--rg", "-F", "-e", "WARM_BENCH_EXACT_TOKEN", "--color", "never"],
      projectDir,
      env,
      options.trials,
    );

    let hybrid: TaskComparison | undefined;
    let fts: TaskComparison | undefined;
    let callers: TaskComparison | undefined;
    let status: TaskComparison | undefined;
    if (seededCacheCopied) {
      hybrid = await runPairedTask(
        binary,
        ["--hybrid", "validate bearer session token", "--preview", "none", "--limit", "5", "--refresh", "off", "--color", "never"],
        projectDir,
        env,
        options.trials,
      );
      fts = await runPairedTask(
        binary,
        ["--fts", "validateSessionToken", "--preview", "none", "--limit", "5", "--refresh", "off", "--color", "never"],
        projectDir,
        env,
        options.trials,
      );
      callers = await runPairedTask(
        binary,
        ["--callers", "validateSessionToken", "--limit", "5", "--color", "never"],
        projectDir,
        env,
        options.trials,
      );
      status = await runPairedTask(
        binary,
        ["--status", projectDir, "--debug", "--check-ready", "--color", "never"],
        projectDir,
        env,
        options.trials,
      );
    }

    const postMem = readPidMemory(child.pid);

    // Tear down explicitly now and verify inside finally too.
    const teardownStarted = performance.now();
    daemonStopped = await stopDaemon(child);
    child = undefined;
    daemonTeardownMs = round2(performance.now() - teardownStarted);
    portClosed = !(await isLoopbackPortOpen(port));
    rmSync(baseDir, { recursive: true, force: true });
    tempDirRemoved = !existsSync(baseDir);

    return {
      mode: seededCacheCopied ? "seeded-full" : "offline-exact-only",
      trials: options.trials,
      coldIndexBuildMs,
      daemonStartupMs,
      daemonTeardownMs,
      isolation: {
        disposableBaseDir: baseDir,
        loopbackOnly: ready.listen === listenAddr,
        port,
        daemonPidMatchesLock: ready.pidMatches,
        unauthenticatedMcpStatus,
        seededCacheCopied,
      },
      memory: {
        daemonIdleRssBytes: idleMem.rssBytes,
        daemonPostRssBytes: postMem.rssBytes,
        daemonPeakHwmBytes: postMem.hwmBytes ?? idleMem.hwmBytes,
      },
      teardown: {
        daemonStopped,
        portClosed,
        tempDirRemoved,
      },
      ...(!seededCacheCopied
        ? {
            indexedSkippedReason:
              "No private model cache seed supplied (pass --model-cache-seed <path> or PI_ZG_WARM_MODEL_CACHE_SRC=<path>); indexed arms not run or fabricated.",
          }
        : {}),
      tasks: {
        exact,
        ...(hybrid !== undefined ? { hybrid } : {}),
        ...(fts !== undefined ? { fts } : {}),
        ...(callers !== undefined ? { callers } : {}),
        ...(status !== undefined ? { status } : {}),
      },
    };
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (child) {
      await stopDaemon(child);
      child = undefined;
    }
    if (existsSync(baseDir)) {
      rmSync(baseDir, { recursive: true, force: true });
    }
  }
}

function formatMb(bytes: number | null): string {
  return bytes === null ? "n/a" : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatReport(report: WarmBenchReport): string {
  const lines = [
    `pi-zg isolated warm-mode benchmark (${report.mode}, trials=${report.trials})`,
    `isolation: loopback=${report.isolation.loopbackOnly} port=${report.isolation.port} lockPid=${report.isolation.daemonPidMatchesLock} unauthMcp=${report.isolation.unauthenticatedMcpStatus}`,
    `lifecycle: startup=${report.daemonStartupMs}ms teardown=${report.daemonTeardownMs}ms coldIndex=${report.coldIndexBuildMs ?? "skipped"}`,
    `memory: daemonIdleRSS=${formatMb(report.memory.daemonIdleRssBytes)} daemonPostRSS=${formatMb(report.memory.daemonPostRssBytes)} daemonPeakHWM=${formatMb(report.memory.daemonPeakHwmBytes)}`,
    `teardown: stopped=${report.teardown.daemonStopped} portClosed=${report.teardown.portClosed} tempRemoved=${report.teardown.tempDirRemoved}`,
  ];
  for (const [name, task] of Object.entries(report.tasks)) {
    if (!task) continue;
    lines.push(
      `  ${name}: direct p50=${task.direct.p50Ms}ms (p95=${task.direct.p95Ms ?? "n/a"}) vs warm p50=${task.warm.p50Ms}ms (p95=${task.warm.p95Ms ?? "n/a"}), delta=${task.deltaP50Ms}ms, speedup=${task.speedupP50 ?? "n/a"}x, equivalent=${task.equivalent}`,
    );
  }
  if (report.indexedSkippedReason) {
    lines.push(`note: ${report.indexedSkippedReason}`);
  }
  return lines.join("\n");
}

const isMain = process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const options = parseWarmBenchArgs(process.argv.slice(2), process.env);
  const report = await runWarmBenchmark(options);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
}
