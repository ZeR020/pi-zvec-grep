import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { appendFile, chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createLocalShell, makeEngine, probeShellPolicy, resolvePackagedBinary, ZVEC_GREP_VERSION } from "../src/engine.ts";
import { compileScope } from "../src/scope.ts";

export type Arm = "baseline" | "pi-zg";

export interface Sample {
  readonly task: string;
  readonly arm: Arm;
  readonly trial: number;
  readonly correct: boolean;
  readonly calls: number;
  readonly failedCalls: number;
  readonly startupMs: number;
  readonly indexBuildMs: number;
  readonly queryMs: number;
  readonly idlePromptChars: number;
  readonly idleSchemaChars: number;
  readonly resultChars: number;
  readonly actualInputTokens?: number | null;
  readonly actualOutputTokens?: number | null;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
  readonly rssBytes: number;
  readonly diskBytes: number;
  readonly childCpuMs?: number;
  readonly peakTreeRssBytes?: number;
  readonly notes?: string;
}

export interface TimingStats {
  readonly n: number;
  readonly min: number;
  readonly p50: number;
  readonly p95: number | null;
  readonly max: number;
}

export interface ArmTaskSummary {
  readonly trials: number;
  readonly correct: number;
  readonly incorrect: number;
  readonly failedCalls: number;
  readonly calls: TimingStats;
  readonly startupMs: TimingStats;
  readonly indexBuildMs: TimingStats;
  readonly queryMs: TimingStats;
  readonly totalMs: TimingStats;
  readonly cpuMs: TimingStats;
  readonly childCpuMs: TimingStats;
  readonly rssBytes: TimingStats;
  readonly peakTreeRssBytes: TimingStats;
  readonly diskBytes: TimingStats;
  readonly resultChars: TimingStats;
  readonly resultTokensEstimate: TimingStats;
  readonly actualInputTokens: TimingStats | null;
  readonly actualOutputTokens: TimingStats | null;
}

export interface PairedDelta {
  readonly trials: readonly number[];
  readonly indexBuildMs: TimingStats;
  readonly queryMs: TimingStats;
  readonly totalMs: TimingStats;
  readonly calls: TimingStats;
  readonly resultChars: TimingStats;
}

export interface TaskSummary {
  readonly task: string;
  readonly arms: Partial<Record<Arm, ArmTaskSummary>>;
  readonly pairedTrials: readonly number[];
  readonly missing: readonly { readonly arm: Arm; readonly trials: readonly number[] }[];
  readonly pairedDelta?: PairedDelta;
}

export interface IdleTokenSummary {
  readonly promptChars: TimingStats;
  readonly schemaChars: TimingStats;
  readonly promptTokensEstimate: TimingStats;
  readonly schemaTokensEstimate: TimingStats;
}

export interface TokenSummary {
  readonly source: "actual" | "estimated" | "mixed" | "unavailable";
  readonly actualAvailable: boolean;
  readonly actualInputTokens: Record<Arm, TimingStats | null>;
  readonly actualOutputTokens: Record<Arm, TimingStats | null>;
  readonly idle: Record<Arm, IdleTokenSummary>;
  readonly result: Record<Arm, { readonly chars: TimingStats; readonly estimatedTokens: TimingStats }>;
  readonly note: string;
}

export interface Summary {
  readonly tasks: readonly TaskSummary[];
  readonly missing: readonly { readonly task: string; readonly arm: Arm; readonly trials: readonly number[] }[];
  readonly tokens: TokenSummary;
}

const ARMS: readonly Arm[] = ["baseline", "pi-zg"];

export function estimateTokensFromChars(chars: number): number {
  return Math.ceil(Math.max(0, chars) / 4);
}

function percentile(sorted: readonly number[], percentileValue: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((percentileValue / 100) * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index] ?? 0;
}

function stats(values: readonly number[]): TimingStats {
  if (values.length === 0) return { n: 0, min: 0, p50: 0, p95: null, max: 0 };
  const sorted = [...values].sort((left, right) => left - right);
  return {
    n: sorted.length,
    min: sorted[0] ?? 0,
    p50: percentile(sorted, 50),
    p95: sorted.length >= 5 ? percentile(sorted, 95) : null,
    max: sorted[sorted.length - 1] ?? 0,
  };
}

function uniqueSorted(values: readonly number[]): number[] {
  return [...new Set(values)].sort((left, right) => left - right);
}

function armTaskSummary(samples: readonly Sample[]): ArmTaskSummary {
  const totalMs = samples.map((item) => item.startupMs + item.indexBuildMs + item.queryMs);
  const cpuMs = samples.map((item) => item.cpuUserMs + item.cpuSystemMs);
  const actualInputs = samples
    .map((item) => item.actualInputTokens)
    .filter((value): value is number => typeof value === "number");
  const actualOutputs = samples
    .map((item) => item.actualOutputTokens)
    .filter((value): value is number => typeof value === "number");
  return {
    trials: samples.length,
    correct: samples.filter((item) => item.correct).length,
    incorrect: samples.filter((item) => !item.correct).length,
    failedCalls: samples.reduce((sum, item) => sum + item.failedCalls, 0),
    calls: stats(samples.map((item) => item.calls)),
    startupMs: stats(samples.map((item) => item.startupMs)),
    indexBuildMs: stats(samples.map((item) => item.indexBuildMs)),
    queryMs: stats(samples.map((item) => item.queryMs)),
    totalMs: stats(totalMs),
    cpuMs: stats(cpuMs),
    childCpuMs: stats(samples.map((item) => item.childCpuMs ?? 0)),
    rssBytes: stats(samples.map((item) => item.rssBytes)),
    peakTreeRssBytes: stats(samples.map((item) => item.peakTreeRssBytes ?? 0)),
    diskBytes: stats(samples.map((item) => item.diskBytes)),
    resultChars: stats(samples.map((item) => item.resultChars)),
    resultTokensEstimate: stats(samples.map((item) => estimateTokensFromChars(item.resultChars))),
    actualInputTokens: actualInputs.length > 0 ? stats(actualInputs) : null,
    actualOutputTokens: actualOutputs.length > 0 ? stats(actualOutputs) : null,
  };
}

export function summarize(samples: readonly Sample[]): Summary {
  const byTask = new Map<string, Map<Arm, Map<number, Sample>>>();
  for (const item of samples) {
    let byArm = byTask.get(item.task);
    if (!byArm) {
      byArm = new Map();
      byTask.set(item.task, byArm);
    }
    let byTrial = byArm.get(item.arm);
    if (!byTrial) {
      byTrial = new Map();
      byArm.set(item.arm, byTrial);
    }
    if (byTrial.has(item.trial)) {
      throw new Error(`Duplicate sample for task ${item.task}, arm ${item.arm}, trial ${item.trial}`);
    }
    byTrial.set(item.trial, item);
  }

  const taskNames = [...byTask.keys()].sort((left, right) => left.localeCompare(right));
  const tasks: TaskSummary[] = [];
  const allMissing: { task: string; arm: Arm; trials: number[] }[] = [];

  for (const taskName of taskNames) {
    const byArm = byTask.get(taskName)!;
    const expectedTrials = uniqueSorted(
      [...byArm.values()].flatMap((byTrial) => [...byTrial.keys()]),
    );
    const arms: Partial<Record<Arm, ArmTaskSummary>> = {};
    const missingForTask: { arm: Arm; trials: number[] }[] = [];
    for (const arm of ARMS) {
      const byTrial = byArm.get(arm);
      if (byTrial && byTrial.size > 0) {
        arms[arm] = armTaskSummary([...byTrial.values()].sort((left, right) => left.trial - right.trial));
      }
      const have = byTrial ? [...byTrial.keys()] : [];
      const missingTrials = expectedTrials.filter((trial) => !have.includes(trial));
      if (missingTrials.length > 0) {
        missingForTask.push({ arm, trials: missingTrials });
        allMissing.push({ task: taskName, arm, trials: missingTrials });
      }
    }
    const pairedTrials = expectedTrials.filter(
      (trial) => byArm.get("baseline")?.has(trial) === true && byArm.get("pi-zg")?.has(trial) === true,
    );
    let pairedDelta: PairedDelta | undefined;
    if (pairedTrials.length > 0) {
      const baseline = byArm.get("baseline")!;
      const zg = byArm.get("pi-zg")!;
      const deltas = <T>(select: (sample: Sample) => T, combine: (baseline: T, zg: T) => number): number[] =>
        pairedTrials.map((trial) => combine(select(baseline.get(trial)!), select(zg.get(trial)!)));
      pairedDelta = {
        trials: pairedTrials,
        indexBuildMs: stats(deltas((item) => item.indexBuildMs, (left, right) => right - left)),
        queryMs: stats(deltas((item) => item.queryMs, (left, right) => right - left)),
        totalMs: stats(
          deltas(
            (item) => item.startupMs + item.indexBuildMs + item.queryMs,
            (left, right) => right - left,
          ),
        ),
        calls: stats(deltas((item) => item.calls, (left, right) => right - left)),
        resultChars: stats(deltas((item) => item.resultChars, (left, right) => right - left)),
      };
    }
    tasks.push({
      task: taskName,
      arms,
      pairedTrials,
      missing: missingForTask,
      ...(pairedDelta ? { pairedDelta } : {}),
    });
  }

  const idleSamples = (arm: Arm): Sample[] =>
    samples.filter((item) => item.arm === arm && (item.idlePromptChars > 0 || item.idleSchemaChars > 0));
  const resultSamples = (arm: Arm): Sample[] =>
    samples.filter((item) => item.arm === arm && item.task !== "startup");
  const idle = {} as Record<Arm, IdleTokenSummary>;
  const result = {} as Record<Arm, { chars: TimingStats; estimatedTokens: TimingStats }>;
  for (const arm of ARMS) {
    const idleArm = idleSamples(arm);
    idle[arm] = {
      promptChars: stats(idleArm.map((item) => item.idlePromptChars)),
      schemaChars: stats(idleArm.map((item) => item.idleSchemaChars)),
      promptTokensEstimate: stats(idleArm.map((item) => estimateTokensFromChars(item.idlePromptChars))),
      schemaTokensEstimate: stats(idleArm.map((item) => estimateTokensFromChars(item.idleSchemaChars))),
    };
    const resultArm = resultSamples(arm);
    result[arm] = {
      chars: stats(resultArm.map((item) => item.resultChars)),
      estimatedTokens: stats(resultArm.map((item) => estimateTokensFromChars(item.resultChars))),
    };
  }

  const actualInputTokens = {} as Record<Arm, TimingStats | null>;
  const actualOutputTokens = {} as Record<Arm, TimingStats | null>;
  for (const arm of ARMS) {
    const armSamples = samples.filter((item) => item.arm === arm);
    const inputs = armSamples
      .map((item) => item.actualInputTokens)
      .filter((value): value is number => typeof value === "number");
    const outputs = armSamples
      .map((item) => item.actualOutputTokens)
      .filter((value): value is number => typeof value === "number");
    actualInputTokens[arm] = inputs.length > 0 ? stats(inputs) : null;
    actualOutputTokens[arm] = outputs.length > 0 ? stats(outputs) : null;
  }
  const actualSamples = samples.filter(
    (item) => typeof item.actualInputTokens === "number" || typeof item.actualOutputTokens === "number",
  ).length;
  const totalSamples = samples.length;
  let source: TokenSummary["source"];
  let note: string;
  if (totalSamples === 0) {
    source = "unavailable";
    note = "No samples were provided; token counts are unavailable.";
  } else if (actualSamples === 0) {
    source = "estimated";
    note = "Actual provider token counts are unavailable from the scripted local provider; idle and result token values are chars/4 estimates, not tokenizer or provider usage.";
  } else if (actualSamples === totalSamples) {
    source = "actual";
    note = "Actual provider token counts were provided for every sample.";
  } else {
    source = "mixed";
    note = "Actual provider token counts were provided for only some samples; missing counts remain unavailable and are not fabricated.";
  }

  return {
    tasks,
    missing: allMissing,
    tokens: {
      source,
      actualAvailable: actualSamples > 0,
      actualInputTokens,
      actualOutputTokens,
      idle,
      result,
      note,
    },
  };
}

// ---------------------------------------------------------------------------
// Synthetic benchmark harness (scripted local provider; no live model calls)
// ---------------------------------------------------------------------------

const PROJECT_ROOT = resolve(process.cwd());
const EXTENSION_ENTRY = join(PROJECT_ROOT, "index.ts");
const LIVE_MODEL_CACHE = "/dev-cache/zvec-grep/models";
const EXACT_MARKER = "zqbenchneedle7319";
const CONCEPT_QUERY = "rolling quota lease renewal window";
const CONCURRENT_MARKERS = ["zqbenchconcurrenta9182", "zqbenchconcurrentb9182"] as const;
const EDIT_MARKER_PREFIX = "zqbenchedit";

const SYNTHETIC_FILES: Readonly<Record<string, string>> = {
  ".gitignore": "notes/\nbuild/\nnode_modules/\n",
  "src/quota/lease.ts": [
    "export interface Lease { readonly id: string; readonly expiresAt: number; }",
    "export function renewLease(lease: Lease): Lease { return { ...lease, expiresAt: lease.expiresAt + 60_000 }; }",
    "export function releaseLease(lease: Lease): void { void lease; }",
    "",
  ].join("\n"),
  "src/quota/renewal.ts": [
    'import { renewLease, type Lease } from "./lease.ts";',
    "export function scheduleLeaseRenewal(lease: Lease, now: number): boolean {",
    "  // Rolling quota lease renewal window: renew before the quota window expires.",
    "  if (lease.expiresAt - now > 30_000) return false;",
    "  renewLease(lease);",
    "  return true;",
    "}",
    "",
  ].join("\n"),
  "src/quota/client.ts": [
    'import { renewLease, type Lease } from "./lease.ts";',
    `export const benchNeedle = "${EXACT_MARKER}";`,
    "export function refreshQuotaLease(lease: Lease): Lease { return renewLease(lease); }",
    "",
  ].join("\n"),
  "src/quota/worker.ts": [
    'import { renewLease, type Lease } from "./lease.ts";',
    "export function workerTick(lease: Lease): Lease { return renewLease(lease); }",
    "",
  ].join("\n"),
  "src/auth/session.ts": [
    "export function validateSession(token: string): boolean { return token.length > 8; }",
    `export const concurrentMarkerA = "${CONCURRENT_MARKERS[0]}";`,
    "",
  ].join("\n"),
  "src/auth/token.ts": [
    'export function rotateToken(previous: string): string { return previous.slice(1) + "x"; }',
    `export const concurrentMarkerB = "${CONCURRENT_MARKERS[1]}";`,
    "",
  ].join("\n"),
  "src/metrics/retention.ts": "export function retentionWindow(hours: number): number { return hours * 60; }\n",
  "src/cache/eviction.ts": "export function evictExpired(keys: string[]): string[] { return keys.slice(1); }\n",
  "notes/ignored.ts": [
    `export const ignoredNeedle = "${EXACT_MARKER}";`,
    'export function ignoredCaller() { return renewLease({ id: "ignored", expiresAt: 0 }); }',
    "",
  ].join("\n"),
  "notes/keep.md": "# Notes\nRolling quota lease renewal window notes.\n",
};

interface ToolCallSpec {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly id: string;
}

interface ToolResultView {
  readonly toolName: string;
  readonly isError: boolean;
  readonly text: string;
  readonly details: Record<string, unknown> | undefined;
}

interface PromptOutcome {
  readonly wallMs: number;
  readonly toolResults: readonly ToolResultView[];
  readonly calls: number;
  readonly failedCalls: number;
  readonly resultChars: number;
  readonly combinedText: string;
}

interface SessionBundle {
  readonly session: AgentSession;
  readonly faux: ReturnType<typeof fauxProvider>;
  readonly activeTools: readonly string[];
  readonly idlePromptChars: number;
  readonly idleSchemaChars: number;
  readonly dispose: () => Promise<void>;
}

interface OperationMeasurement<T> {
  readonly value: T;
  readonly wallMs: number;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
  readonly rssBytes: number;
  readonly childCpuMs: number;
  readonly peakTreeRssBytes: number;
}

interface EnvSnapshot {
  readonly values: Map<string, string | undefined>;
}

const ENV_KEYS = [
  "HOME",
  "PI_CODING_AGENT_DIR",
  "PI_OFFLINE",
  "ZVEC_GREP_HOME",
  "ZVEC_GREP_MODEL_CACHE",
  "DEV_SANDBOX",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_TERMINAL_PROMPT",
] as const;

function snapshotEnv(): EnvSnapshot {
  const values = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) values.set(key, process.env[key]);
  return { values };
}

function restoreEnv(snapshot: EnvSnapshot): void {
  for (const [key, value] of snapshot.values) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
    : (sorted[middle] ?? 0);
}

async function makeWritable(target: string): Promise<void> {
  try {
    await chmod(target, 0o700);
  } catch {
    return;
  }
  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = join(target, entry.name);
    if (entry.isDirectory()) await makeWritable(child);
    else if (entry.isFile()) {
      try {
        await chmod(child, 0o600);
      } catch {
        // Best-effort cleanup only.
      }
    }
  }
}

function directorySizeBytesSync(root: string): number {
  let total = 0;
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const path = join(root, entry.name);
      if (entry.isDirectory()) total += directorySizeBytesSync(path);
      else if (entry.isFile()) {
        try {
          total += statSync(path).size;
        } catch {
          // Ignore transient files during cleanup.
        }
      }
    }
  } catch {
    return 0;
  }
  return total;
}

async function directorySizeBytes(root: string): Promise<number> {
  return directorySizeBytesSync(root);
}

interface FileStamp {
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

async function snapshotTree(root: string): Promise<Record<string, FileStamp>> {
  const result: Record<string, FileStamp> = {};
  if (!existsSync(root)) return result;
  const visit = async (directory: string, prefix: string): Promise<void> => {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    for (const entry of entries) {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(absolutePath, relativePath);
      } else if (entry.isFile()) {
        const info = statSync(absolutePath);
        result[relativePath] = {
          size: info.size,
          mtimeMs: info.mtimeMs,
          sha256: createHash("sha256").update(await readFile(absolutePath)).digest("hex"),
        };
      }
    }
  };
  await visit(root, "");
  return result;
}

function parseProcStat(pid: number): { readonly ticks: number; readonly rssBytes: number } | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const utime = Number(fields[11]);
    const stime = Number(fields[12]);
    const rssPages = Number(fields[21]);
    if (![utime, stime, rssPages].every((value) => Number.isFinite(value))) return null;
    return { ticks: utime + stime, rssBytes: rssPages * 4096 };
  } catch {
    return null;
  }
}

function descendantPids(): number[] {
  const seen = new Set<number>();
  const queue = [process.pid];
  while (queue.length > 0) {
    const pid = queue.shift();
    if (pid === undefined) break;
    let text: string;
    try {
      text = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8");
    } catch {
      continue;
    }
    for (const token of text.trim().split(/\s+/)) {
      const child = Number(token);
      if (!Number.isInteger(child) || child <= 0 || seen.has(child)) continue;
      seen.add(child);
      queue.push(child);
    }
  }
  return [...seen];
}

function startTreeSampler(): {
  stop(): { readonly childCpuMs: number; readonly peakTreeRssBytes: number };
} {
  const maxTicksByPid = new Map<number, number>();
  let peakTreeRssBytes = process.memoryUsage().rss;
  let stopped = false;
  const sampleOnce = (): void => {
    try {
      let childRss = 0;
      for (const pid of descendantPids()) {
        const stat = parseProcStat(pid);
        if (!stat) continue;
        const previous = maxTicksByPid.get(pid) ?? 0;
        if (stat.ticks > previous) maxTicksByPid.set(pid, stat.ticks);
        childRss += stat.rssBytes;
      }
      const total = process.memoryUsage().rss + childRss;
      if (total > peakTreeRssBytes) peakTreeRssBytes = total;
    } catch {
      // /proc sampling is best-effort and only available on Linux.
    }
  };
  sampleOnce();
  const timer = setInterval(sampleOnce, 25);
  timer.unref?.();
  return {
    stop() {
      if (stopped) return { childCpuMs: 0, peakTreeRssBytes };
      stopped = true;
      clearInterval(timer);
      sampleOnce();
      let ticks = 0;
      for (const value of maxTicksByPid.values()) ticks += value;
      return { childCpuMs: ticks * 10, peakTreeRssBytes };
    },
  };
}

async function measureOperation<T>(action: () => Promise<T>): Promise<OperationMeasurement<T>> {
  const startedCpu = process.cpuUsage();
  const sampler = startTreeSampler();
  const startedAt = performance.now();
  try {
    const value = await action();
    const wallMs = performance.now() - startedAt;
    const cpu = process.cpuUsage(startedCpu);
    const tree = sampler.stop();
    return {
      value,
      wallMs,
      cpuUserMs: cpu.user / 1000,
      cpuSystemMs: cpu.system / 1000,
      rssBytes: process.memoryUsage().rss,
      childCpuMs: tree.childCpuMs,
      peakTreeRssBytes: tree.peakTreeRssBytes,
    };
  } catch (error) {
    sampler.stop();
    throw error;
  }
}

function createSyntheticWorkspace(root: string): void {
  for (const [relativePath, content] of Object.entries(SYNTHETIC_FILES)) {
    const file = join(root, relativePath);
    const parent = dirname(file);
    mkdirSyncRecursive(parent);
    writeFileSyncSafe(file, content);
  }
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
}

// Small synchronous helpers used only during fixture setup.
function mkdirSyncRecursive(path: string): void {
  mkdirSync(path, { recursive: true });
}
function writeFileSyncSafe(path: string, content: string): void {
  writeFileSync(path, content);
}

function createShellWrapper(base: string, name: string, logPath: string): string {
  const wrapperPath = join(base, "wrappers", `${name}.sh`);
  mkdirSyncRecursive(dirname(wrapperPath));
  const script = [
    "#!/bin/bash",
    `log=${shellQuote(logPath)}`,
    "kind=other",
    'case "$2" in',
    "  *'__PI_ZG_PWD__='*) kind=coverage ;;",
    "  *'git_entry='*) kind=git-exclude ;;",
    "  *'zg.exe'*'--index'*) kind=index ;;",
    "  *'zg.exe'*'--status'*) kind=status ;;",
    "  *'zg.exe'*'--rg'*) kind=exact ;;",
    "  *'zg.exe'*) kind=query ;;",
    "  *'__PI_ZG_LOCAL_ONLY__='*) kind=policy ;;",
    "  *) kind=other ;;",
    "esac",
    "start=${EPOCHREALTIME:-0}",
    '/bin/bash "$@"',
    "rc=$?",
    "end=${EPOCHREALTIME:-0}",
    `printf '%s %s %s\\n' "$kind" "$start" "$end" >> "$log"`,
    'exit "$rc"',
    "",
  ].join("\n");
  writeFileSyncSafe(wrapperPath, script);
  chmodSyncExecutable(wrapperPath);
  return wrapperPath;
}

function chmodSyncExecutable(path: string): void {
  chmodSync(path, 0o755);
}

function writeSettingsFile(agentDir: string, settings: Record<string, unknown>): void {
  mkdirSyncRecursive(agentDir);
  writeFileSyncSafe(join(agentDir, "settings.json"), `${JSON.stringify(settings)}\n`);
}

function parseWrapperLog(text: string): {
  readonly entries: readonly { readonly kind: string; readonly durationMs: number }[];
  readonly byKind: Record<string, { readonly count: number; readonly durationMs: number }>;
  readonly total: number;
} {
  const entries: { kind: string; durationMs: number }[] = [];
  const byKind: Record<string, { count: number; durationMs: number }> = {};
  for (const line of text.split("\n")) {
    if (line.trim().length === 0) continue;
    const [kind, startRaw, endRaw] = line.trim().split(/\s+/);
    if (!kind || startRaw === undefined || endRaw === undefined) continue;
    const start = Number(startRaw);
    const end = Number(endRaw);
    const durationMs = Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, (end - start) * 1000) : 0;
    entries.push({ kind, durationMs });
    const current = byKind[kind] ?? { count: 0, durationMs: 0 };
    byKind[kind] = { count: current.count + 1, durationMs: current.durationMs + durationMs };
  }
  return { entries, byKind, total: entries.length };
}

function idleMetrics(session: AgentSession): {
  readonly activeTools: readonly string[];
  readonly promptChars: number;
  readonly schemaChars: number;
} {
  const activeTools = session.getActiveToolNames();
  const active = new Set(activeTools);
  const declarations = session
    .getAllTools()
    .filter((tool) => active.has(tool.name))
    .map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
  return {
    activeTools,
    promptChars: session.systemPrompt.length,
    schemaChars: JSON.stringify(declarations).length,
  };
}

async function openSession(options: {
  readonly workspace: string;
  readonly agentDir: string;
  readonly loadZg: boolean;
}): Promise<SessionBundle> {
  const { workspace, agentDir, loadZg } = options;
  const settingsManager = SettingsManager.create(workspace, agentDir, { projectTrusted: true });
  const loader = new DefaultResourceLoader({
    cwd: workspace,
    agentDir,
    settingsManager,
    additionalExtensionPaths: loadZg ? [EXTENSION_ENTRY] : [],
    extensionsOverride: (base) => ({
      ...base,
      extensions: loadZg
        ? base.extensions.filter((extension) => resolve(extension.path) === resolve(EXTENSION_ENTRY))
        : [],
    }),
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  const extensions = loader.getExtensions();
  if (extensions.errors.length > 0) {
    throw new Error(`Extension load failed: ${JSON.stringify(extensions.errors)}`);
  }
  if (loadZg && extensions.extensions.length !== 1) {
    throw new Error(`Expected one pi-zvec-grep extension, loaded ${extensions.extensions.length}`);
  }
  if (!loadZg && extensions.extensions.length !== 0) {
    throw new Error(`Baseline session must load no extensions, loaded ${extensions.extensions.length}`);
  }
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({
    cwd: workspace,
    agentDir,
    settingsManager,
    sessionManager: SessionManager.inMemory(workspace),
    modelRuntime,
    model: faux.getModel(),
    resourceLoader: loader,
    excludeTools: ["bash", "edit", "write"],
  });
  await session.bindExtensions({});
  session.setActiveToolsByName(loadZg ? ["read", "grep", "find", "ls", "zg"] : ["read", "grep", "find", "ls"]);
  const idle = idleMetrics(session);
  const expected = loadZg ? ["find", "grep", "ls", "read", "zg"] : ["find", "grep", "ls", "read"];
  const actual = [...idle.activeTools].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected active tools for loadZg=${String(loadZg)}: ${actual.join(",")}`);
  }
  return {
    session,
    faux,
    activeTools: idle.activeTools,
    idlePromptChars: idle.promptChars,
    idleSchemaChars: idle.schemaChars,
    async dispose() {
      await session.dispose();
    },
  };
}

function parseToolResults(messages: readonly unknown[]): ToolResultView[] {
  const results: ToolResultView[] = [];
  for (const raw of messages) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as { role?: unknown; toolName?: unknown; content?: unknown; isError?: unknown; details?: unknown };
    if (entry.role !== "toolResult" || typeof entry.toolName !== "string") continue;
    const content = Array.isArray(entry.content) ? entry.content : [];
    const text = content
      .map((part) => {
        const block = part as { type?: unknown; text?: unknown };
        return block.type === "text" && typeof block.text === "string" ? block.text : "";
      })
      .join("");
    results.push({
      toolName: entry.toolName,
      isError: entry.isError === true,
      text,
      details:
        typeof entry.details === "object" && entry.details !== null
          ? (entry.details as Record<string, unknown>)
          : undefined,
    });
  }
  return results;
}

let toolCallSequence = 0;
function nextCallId(prefix: string): string {
  toolCallSequence += 1;
  return `${prefix}-${toolCallSequence}`;
}

async function runScriptedPrompt(
  bundle: SessionBundle,
  promptText: string,
  calls: readonly ToolCallSpec[],
): Promise<PromptOutcome> {
  const responses = [
    ...calls.map((call) =>
      fauxAssistantMessage(fauxToolCall(call.name, call.args as never, { id: call.id }), { stopReason: "toolUse" }),
    ),
    fauxAssistantMessage("done"),
  ];
  bundle.faux.setResponses(responses);
  const before = bundle.session.messages.length;
  const startedAt = performance.now();
  await bundle.session.prompt(promptText);
  const wallMs = performance.now() - startedAt;
  if (bundle.faux.getPendingResponseCount() !== 0) {
    throw new Error("Scripted provider left pending responses after prompt");
  }
  const results = parseToolResults(bundle.session.messages.slice(before));
  return {
    wallMs,
    toolResults: results,
    calls: results.length,
    failedCalls: results.filter((result) => result.isError).length,
    resultChars: results.reduce((sum, result) => sum + result.text.length, 0),
    combinedText: results.map((result) => result.text).join("\n"),
  };
}

function sampleFromOutcome(options: {
  readonly task: string;
  readonly arm: Arm;
  readonly trial: number;
  readonly outcome: PromptOutcome;
  readonly measured: OperationMeasurement<PromptOutcome>;
  readonly diskBytes: number;
  readonly indexBuildMs?: number;
  readonly startupMs?: number;
  readonly correct: boolean;
  readonly notes?: string;
}): Sample {
  const startupMs = options.startupMs ?? 0;
  const indexBuildMs = options.indexBuildMs ?? 0;
  const queryMs = Math.max(0, options.outcome.wallMs - indexBuildMs);
  return {
    task: options.task,
    arm: options.arm,
    trial: options.trial,
    correct: options.correct,
    calls: options.outcome.calls,
    failedCalls: options.outcome.failedCalls,
    startupMs: roundMs(startupMs),
    indexBuildMs: roundMs(indexBuildMs),
    queryMs: roundMs(queryMs),
    idlePromptChars: 0,
    idleSchemaChars: 0,
    resultChars: options.outcome.resultChars,
    cpuUserMs: roundMs(options.measured.cpuUserMs),
    cpuSystemMs: roundMs(options.measured.cpuSystemMs),
    rssBytes: options.measured.rssBytes,
    diskBytes: options.diskBytes,
    childCpuMs: roundMs(options.measured.childCpuMs),
    peakTreeRssBytes: options.measured.peakTreeRssBytes,
    ...(options.notes ? { notes: options.notes } : {}),
  };
}

function conceptCorrect(text: string): boolean {
  return (
    text.includes("src/quota/renewal.ts") &&
    (/scheduleLeaseRenewal|rolling quota lease renewal window/i.test(text)) &&
    !text.includes("notes/ignored")
  );
}

function exactCorrect(text: string): boolean {
  return (
    text.includes("src/quota/client.ts") &&
    text.includes(EXACT_MARKER) &&
    !text.includes("notes/ignored")
  );
}

function graphCorrect(text: string): boolean {
  return (
    text.includes("src/quota/client.ts") &&
    text.includes("renewLease") &&
    !text.includes("notes/ignored")
  );
}

function editCorrect(text: string, marker: string): boolean {
  return text.includes("src/quota/client.ts") && text.includes(marker) && !text.includes("notes/ignored");
}

function concurrentCorrect(text: string, marker: string, expectedPath: string): boolean {
  return text.includes(expectedPath) && text.includes(marker);
}

const PROMPTS = {
  exact: `Locate the exact marker ${EXACT_MARKER} in the project and verify the matching source line.`,
  conceptual: "Find where the rolling quota lease renewal window is implemented and verify the matching source line.",
  graph: "Find the callers of renewLease and verify a call site in src/quota/client.ts.",
  edit: (marker: string) => `Find the newly added marker ${marker} and verify its source line.`,
  concurrent: (index: number) =>
    `Locate the marker ${CONCURRENT_MARKERS[index]} in the project and name its file.`,
};

function baselineExactCalls(): ToolCallSpec[] {
  return [
    { name: "grep", args: { pattern: EXACT_MARKER, literal: true, limit: 5 }, id: nextCallId("grep") },
    { name: "read", args: { path: "src/quota/client.ts", offset: 1, limit: 20 }, id: nextCallId("read") },
  ];
}

function zgExactCalls(): ToolCallSpec[] {
  return [
    { name: "zg", args: { operation: "exact", pattern: EXACT_MARKER, mode: "literal", limit: 5 }, id: nextCallId("zg") },
  ];
}

function baselineConceptCalls(): ToolCallSpec[] {
  return [
    { name: "grep", args: { pattern: "lease|renewal", limit: 10 }, id: nextCallId("grep") },
    { name: "read", args: { path: "src/quota/renewal.ts", offset: 1, limit: 30 }, id: nextCallId("read") },
  ];
}

function zgConceptCalls(): ToolCallSpec[] {
  return [
    { name: "zg", args: { operation: "search", hybrid: CONCEPT_QUERY, limit: 5 }, id: nextCallId("zg") },
  ];
}

function baselineGraphCalls(): ToolCallSpec[] {
  return [
    { name: "grep", args: { pattern: "renewLease", literal: true, limit: 10 }, id: nextCallId("grep") },
    { name: "read", args: { path: "src/quota/client.ts", offset: 1, limit: 30 }, id: nextCallId("read") },
  ];
}

function zgGraphCalls(): ToolCallSpec[] {
  return [{ name: "zg", args: { operation: "callers", symbol: "renewLease", limit: 5 }, id: nextCallId("zg") }];
}

function baselineEditCalls(marker: string): ToolCallSpec[] {
  return [
    { name: "grep", args: { pattern: marker, literal: true, limit: 5 }, id: nextCallId("grep") },
    { name: "read", args: { path: "src/quota/client.ts", offset: 1, limit: 40 }, id: nextCallId("read") },
  ];
}

function zgEditCalls(marker: string): ToolCallSpec[] {
  return [{ name: "zg", args: { operation: "search", lexical: marker, limit: 5 }, id: nextCallId("zg") }];
}

function baselineConcurrentCalls(marker: string): ToolCallSpec[] {
  return [{ name: "grep", args: { pattern: marker, literal: true, limit: 5 }, id: nextCallId("grep") }];
}

function zgConcurrentCalls(marker: string): ToolCallSpec[] {
  return [{ name: "zg", args: { operation: "search", lexical: marker, limit: 5 }, id: nextCallId("zg") }];
}

async function measureTaskSample(options: {
  readonly task: string;
  readonly arm: Arm;
  readonly trial: number;
  readonly bundle: SessionBundle;
  readonly workspace: string;
  readonly prompt: string;
  readonly calls: readonly ToolCallSpec[];
  readonly validate: (text: string) => boolean;
  readonly indexBuildMs?: number;
  readonly notes?: string;
}): Promise<Sample> {
  const measured = await measureOperation(() =>
    runScriptedPrompt(options.bundle, options.prompt, options.calls),
  );
  const outcome = measured.value;
  const correct = options.validate(outcome.combinedText) && outcome.failedCalls === 0;
  const diskBytes = options.arm === "pi-zg" ? await directorySizeBytes(join(options.workspace, ".zvec-grep")) : 0;
  return sampleFromOutcome({
    task: options.task,
    arm: options.arm,
    trial: options.trial,
    outcome,
    measured,
    diskBytes,
    correct,
    ...(options.indexBuildMs !== undefined ? { indexBuildMs: options.indexBuildMs } : {}),
    ...(options.notes ? { notes: options.notes } : {}),
  });
}

// ---------------------------------------------------------------------------
// I10 micro-benchmarks
// ---------------------------------------------------------------------------

async function createBuildSuppressedTree(root: string, count: number): Promise<number> {
  const directories = 50;
  const perDirectory = Math.ceil(count / directories);
  let written = 0;
  for (let directory = 0; directory < directories; directory += 1) {
    const dir = join(root, directory % 2 === 0 ? "build/generated" : "node_modules/generated", `d${directory}`);
    mkdirSyncRecursive(dir);
    const batch: Promise<void>[] = [];
    for (let file = 0; file < perDirectory && written < count; file += 1) {
      batch.push(writeFile(join(dir, `f${file}.txt`), "// ignored generated content\n"));
      written += 1;
    }
    await Promise.all(batch);
  }
  return written;
}

async function measureNativeScope(base: string) {
  const root = join(base, "native-scope");
  mkdirSyncRecursive(join(root, "notes"));
  mkdirSyncRecursive(join(root, "src"));
  writeFileSyncSafe(join(root, ".gitignore"), "build/\nnode_modules/\n");
  writeFileSyncSafe(join(root, "notes/bench.md"), "# Bench note\nkeep marker\n");
  writeFileSyncSafe(join(root, "notes/other.md"), "# Other note\n");
  writeFileSyncSafe(join(root, "src/main.ts"), "export const main = 1;\n");
  const ignoredBuildFiles = await createBuildSuppressedTree(root, 2500);
  const sourceFiles = 3;
  const compile = async (): Promise<number> => {
    const startedAt = performance.now();
    const scope = await compileScope(root);
    const elapsed = performance.now() - startedAt;
    if (!scope.includes("notes/bench.md")) {
      throw new Error("Native scope containment did not allow notes/bench.md");
    }
    return elapsed;
  };
  const runs: number[] = [];
  for (let repeat = 0; repeat < 3; repeat += 1) {
    runs.push(await compile());
  }
  return {
    fixtureFiles: ignoredBuildFiles + sourceFiles,
    ignoredBuildFiles,
    sourceFiles,
    runsMs: runs.map(roundMs),
    p50Ms: roundMs(median(runs)),
    note: "Native file selection removes custom include-list walks; compileScope only canonicalizes the root and hashes native scope identity.",
  };
}

async function measureBroadExactCapture(base: string): Promise<Record<string, unknown>> {
  const root = join(base, "broad-exact");
  mkdirSyncRecursive(join(root, "src/gen"));
  writeFileSyncSafe(join(root, ".gitignore"), "notes/\n");
  const fileCount = 240;
  const padding = "x".repeat(60);
  const linesPerFile = 60;
  for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
    const name = `f${String(fileIndex).padStart(3, "0")}.ts`;
    const relativePath = `src/gen/${name}`;
    const lines: string[] = [];
    for (let lineIndex = 1; lineIndex <= linesPerFile; lineIndex += 1) {
      const id = `${String(fileIndex).padStart(3, "0")}_${String(lineIndex).padStart(2, "0")}`;
      const markerPart = fileIndex === 0 && lineIndex === 1 ? 'export const small = "zqbenchsmallonly"; ' : "";
      lines.push(
        `${markerPart}export const broad${id} = "zqbenchbroad"; // ${padding}`,
      );
    }
    await writeFile(join(root, relativePath), `${lines.join("\n")}\n`);
  }
  const shell = createLocalShell({
    runtimeEnv: {
      DEV_SANDBOX: "0",
      ZVEC_GREP_HOME: join(base, "state"),
      ZVEC_GREP_MODEL_CACHE: join(base, "model-cache"),
    },
  });
  const engine = makeEngine(shell, resolvePackagedBinary());
  const signal = new AbortController().signal;
  const runExact = async (pattern: string): Promise<OperationMeasurement<Awaited<ReturnType<typeof engine.run>>>> =>
    measureOperation(() =>
      engine.run(
        root,
        [
          "--rg",
          "-F",
          "-e",
          pattern,
          "-m",
          "51",
          "--mode",
          "direct",
          "--color",
          "never",
        ],
        signal,
        "non-model",
      ),
    );
  const small = await runExact("zqbenchsmallonly");
  const broad = await runExact("zqbenchbroad");
  const smallOutputBytes = Buffer.byteLength(small.value.output);
  const broadOutputBytes = Buffer.byteLength(broad.value.output);
  const sampleLine = `export const broad000_01 = "zqbenchbroad"; // ${padding}`;
  const rawExpectedApproxBytes =
    fileCount * 51 * (Buffer.byteLength("src/gen/f000.ts:1:") + Buffer.byteLength(sampleLine) + 1);
  if (!broad.value.truncated) {
    throw new Error("Broad exact capture did not exceed the Node capture limit; increase bounded fixture size");
  }
  if (small.value.truncated) throw new Error("Small exact capture was unexpectedly truncated");
  if (!small.value.output.includes("zqbenchsmallonly")) throw new Error("Small exact capture omitted expected marker");
  return {
    method: "Engine.run with exact --rg argv (same path as query exact); no index/model needed",
    fixtureFiles: fileCount,
    expectedRawBytesApprox: rawExpectedApproxBytes,
    nodeCaptureLimitBytes: 1024 * 1024,
    small: {
      wallMs: roundMs(small.wallMs),
      capturedBytes: smallOutputBytes,
      truncated: small.value.truncated,
      cpuUserMs: roundMs(small.cpuUserMs),
      cpuSystemMs: roundMs(small.cpuSystemMs),
      childCpuMs: roundMs(small.childCpuMs),
      peakTreeRssBytes: small.peakTreeRssBytes,
    },
    broad: {
      wallMs: roundMs(broad.wallMs),
      rawExpectedBytesApprox: rawExpectedApproxBytes,
      capturedBytes: broadOutputBytes,
      truncated: broad.value.truncated,
      cpuUserMs: roundMs(broad.cpuUserMs),
      cpuSystemMs: roundMs(broad.cpuSystemMs),
      childCpuMs: roundMs(broad.childCpuMs),
      peakTreeRssBytes: broad.peakTreeRssBytes,
    },
    note: "engine.ts streams stdout and stderr separately and frames stdout directly; the shell buffers no result output and Node's 1 MiB OutputSeparator cap truncates the broad run.",
  };
}

// ---------------------------------------------------------------------------
// Main benchmark run
// ---------------------------------------------------------------------------

interface RunOptions {
  readonly warmTrials: number;
  readonly startupTrials: number;
  readonly firstIndexTrials: number;
  readonly rawDir: string;
  readonly modelCacheSource: string;
}

function parseOptions(): RunOptions {
  const envInt = (name: string, fallback: number): number => {
    const raw = process.env[name];
    if (!raw) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 1 ? parsed : fallback;
  };
  const warmTrials = envInt("PI_ZG_BENCH_TRIALS", 5);
  const startupTrials = Math.min(warmTrials, envInt("PI_ZG_BENCH_STARTUP_TRIALS", 3));
  const firstIndexTrials = Math.min(warmTrials, envInt("PI_ZG_BENCH_FIRST_INDEX_TRIALS", 3));
  const rawDir = process.env.PI_ZG_BENCH_RAW_DIR
    ? resolve(process.env.PI_ZG_BENCH_RAW_DIR)
    : join(tmpdir(), "pi-zg-bench-raw");
  const modelCacheSource = process.env.PI_ZG_BENCH_MODEL_CACHE_SRC
    ? resolve(process.env.PI_ZG_BENCH_MODEL_CACHE_SRC)
    : LIVE_MODEL_CACHE;
  return { warmTrials, startupTrials, firstIndexTrials, rawDir, modelCacheSource };
}

function packageVersion(path: string): string {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { version?: string };
    return parsed.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

function formatNumber(value: number, digits = 1): string {
  return value.toFixed(digits);
}

function printReport(report: {
  readonly summary: Summary;
  readonly i10: Record<string, unknown>;
  readonly startupEvidence: Record<string, unknown>;
  readonly modelCache: Record<string, unknown>;
  readonly warmMode: Record<string, unknown>;
  readonly limitations: readonly string[];
  readonly bottlenecks: readonly string[];
  readonly suggestions: readonly string[];
  readonly rawPath: string;
  readonly failures: readonly string[];
}): void {
  const { summary } = report;
  console.log("pi-zvec-grep benchmark (synthetic local workspace, scripted local provider)");
  console.log("No live model calls, no live-model quality decisions and no token-savings claims.");
  console.log("");
  const startupTask = summary.tasks.find((task) => task.task === "startup");
  for (const arm of ARMS) {
    const idle = summary.tokens.idle[arm];
    const startupP50 = startupTask?.arms[arm]?.startupMs.p50 ?? 0;
    console.log(
      `startup/idle ${arm}: startup p50=${formatNumber(startupP50)}ms, ` +
        `${formatNumber(idle.promptChars.p50)}chars prompt, ${formatNumber(idle.schemaChars.p50)}chars schema ` +
        `(prompt est tokens ${formatNumber(idle.promptTokensEstimate.p50)}, schema est tokens ${formatNumber(idle.schemaTokensEstimate.p50)})`,
    );
  }
  for (const task of summary.tasks) {
    if (task.task === "startup") continue;
    console.log("");
    console.log(`task ${task.task} (trials ${task.pairedTrials.join(",") || "none"}):`);
    for (const arm of ARMS) {
      const data = task.arms[arm];
      if (!data) {
        console.log(`  ${arm}: missing`);
        continue;
      }
      const p95 = data.queryMs.p95 === null ? "n/a" : `${formatNumber(data.queryMs.p95)}ms`;
      console.log(
        `  ${arm}: correct ${data.correct}/${data.trials}, calls p50=${formatNumber(data.calls.p50)}, ` +
          `index build p50=${formatNumber(data.indexBuildMs.p50)}ms, query p50=${formatNumber(data.queryMs.p50)}ms p95=${p95}, ` +
          `total p50=${formatNumber(data.totalMs.p50)}ms, result chars p50=${formatNumber(data.resultChars.p50)}, ` +
          `disk p50=${data.diskBytes.p50}B, cpu p50=${formatNumber(data.cpuMs.p50)}ms, child cpu p50=${formatNumber(data.childCpuMs.p50)}ms, ` +
          `rss p50=${data.rssBytes.p50}B`,
      );
    }
    if (task.pairedDelta) {
      console.log(
        `  paired delta (pi-zg - baseline): query p50=${formatNumber(task.pairedDelta.queryMs.p50)}ms, ` +
          `total p50=${formatNumber(task.pairedDelta.totalMs.p50)}ms, calls p50=${formatNumber(task.pairedDelta.calls.p50)}`,
      );
    }
  }
  if (summary.missing.length > 0) {
    console.log("");
    console.log(`missing trials: ${JSON.stringify(summary.missing)}`);
  }
  console.log("");
  console.log(`tokens: ${summary.tokens.source} — ${summary.tokens.note}`);
  const i10 = report.i10;
  console.log("");
  console.log("I10 measurements:");
  console.log(`  broad exact capture: ${JSON.stringify(i10.broadExactCapture)}`);
  console.log(`  native scope setup: ${JSON.stringify(i10.nativeScope)}`);
  console.log(`  shell launches: ${JSON.stringify(i10.shellLaunchCounts)}`);
  console.log(`  config present/absent: ${JSON.stringify(i10.configPresence)}`);
  console.log("");
  console.log(`startup evidence: ${JSON.stringify(report.startupEvidence)}`);
  console.log(`model cache: ${JSON.stringify(report.modelCache)}`);
  console.log(`warm mode: ${JSON.stringify(report.warmMode)}`);
  console.log("");
  console.log("largest measured bottlenecks:");
  for (const item of report.bottlenecks) console.log(`  - ${item}`);
  console.log("short suggestions for a separate optimization fixer:");
  for (const item of report.suggestions) console.log(`  - ${item}`);
  if (report.failures.length > 0) {
    console.log("");
    console.log(`FAILURES (${report.failures.length}):`);
    for (const failure of report.failures) console.log(`  - ${failure}`);
  }
  console.log("");
  console.log("limitations:");
  for (const limitation of report.limitations) console.log(`  - ${limitation}`);
  console.log("");
  console.log(`raw local report: ${report.rawPath}`);
}

async function main(): Promise<void> {
  const manifestPath = join(PROJECT_ROOT, "package.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: string; version?: string };
  if (manifest.name !== "@zer020/pi-zvec-grep") {
    throw new Error("npm run bench must run from the pi-zvec-grep project root");
  }
  const options = parseOptions();
  if (execFileSync("sh", ["-c", "command -v rg"], { encoding: "utf8" }).trim().length === 0) {
    throw new Error("ripgrep (rg) is required on PATH for baseline Pi grep; benchmark never downloads tools");
  }
  if (!existsSync(options.modelCacheSource)) {
    throw new Error(
      `Seeded local model cache is unavailable at ${options.modelCacheSource}; refusing to force a network model download.`,
    );
  }
  const base = await mkdtemp(join(tmpdir(), "pi-zg-bench-"));
  const envSnapshot = snapshotEnv();
  const liveBefore = await snapshotTree(options.modelCacheSource);
  const samples: Sample[] = [];
  const failures: string[] = [];
  let rawPath = "";
  try {
    const workerDir = join(base, "workers");
    const configHome = join(base, "home");
    const agentDir = join(base, "agent");
    const stateDir = join(base, "state");
    const modelCache = join(base, "model-cache");
    const gitConfig = join(base, "gitconfig");
    await mkdir(workerDir, { recursive: true });
    await mkdir(configHome, { recursive: true });
    await mkdir(agentDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await writeFile(gitConfig, "[user]\n\tname = Bench Fixture\n\temail = bench@example.invalid\n");
    await cp(options.modelCacheSource, modelCache, { recursive: true });
    process.env.HOME = configHome;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    process.env.PI_OFFLINE = "1";
    process.env.ZVEC_GREP_HOME = stateDir;
    process.env.ZVEC_GREP_MODEL_CACHE = modelCache;
    process.env.DEV_SANDBOX = "0";
    process.env.GIT_CONFIG_GLOBAL = gitConfig;
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_TERMINAL_PROMPT = "0";
    const modelCacheBytes = await directorySizeBytes(modelCache);

    const wrapperLogFirstIndex = join(base, "shell-first-index.log");
    const wrapperFirstIndex = createShellWrapper(base, "first-index", wrapperLogFirstIndex);
    const agentFirstIndex = join(base, "agent-first-index");
    writeSettingsFile(agentFirstIndex, { shellPath: wrapperFirstIndex });

    const wrapperLogStartup = join(base, "shell-startup.log");
    const wrapperStartup = createShellWrapper(base, "startup", wrapperLogStartup);
    const agentStartup = join(base, "agent-startup");
    writeSettingsFile(agentStartup, { shellPath: wrapperStartup });

    // --- Startup / idle prompt and schema overhead ---
    const startupWorkspace = join(base, "startup-workspace");
    await mkdir(startupWorkspace, { recursive: true });
    createSyntheticWorkspace(startupWorkspace);
    const previousAgentEnv = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentStartup;
    let startupNoEngine = true;
    try {
      for (let trial = 1; trial <= options.startupTrials; trial += 1) {
        for (const arm of ARMS) {
          await writeFile(wrapperLogStartup, "");
          const measured = await measureOperation(() =>
            openSession({ workspace: startupWorkspace, agentDir: agentStartup, loadZg: arm === "pi-zg" }),
          );
          const bundle = measured.value;
          await bundle.dispose();
          const launches = (await readFile(wrapperLogStartup, "utf8")).split("\n").filter(Boolean).length;
          const zvecCreated = existsSync(join(startupWorkspace, ".zvec-grep"));
          if (launches !== 0 || zvecCreated) startupNoEngine = false;
          const correct = launches === 0 && !zvecCreated;
          if (!correct) failures.push(`startup ${arm} trial ${trial} launched shell or created .zvec-grep`);
          samples.push({
            task: "startup",
            arm,
            trial,
            correct,
            calls: 0,
            failedCalls: 0,
            startupMs: roundMs(measured.wallMs),
            indexBuildMs: 0,
            queryMs: 0,
            idlePromptChars: bundle.idlePromptChars,
            idleSchemaChars: bundle.idleSchemaChars,
            resultChars: 0,
            cpuUserMs: roundMs(measured.cpuUserMs),
            cpuSystemMs: roundMs(measured.cpuSystemMs),
            rssBytes: measured.rssBytes,
            diskBytes: 0,
            childCpuMs: roundMs(measured.childCpuMs),
            peakTreeRssBytes: measured.peakTreeRssBytes,
            notes: "session create/load only; no prompt or engine call",
          });
        }
      }
    } finally {
      process.env.PI_CODING_AGENT_DIR = previousAgentEnv;
    }

    // --- First index (cold build) pairs ---
    let warmWorkspaces: Record<Arm, string> | undefined;
    const firstIndexShellKinds: Record<string, unknown>[] = [];
    let firstIndexBaseSession: SessionBundle | undefined;
    let firstIndexZgSession: SessionBundle | undefined;
    try {
      for (let trial = 1; trial <= options.firstIndexTrials; trial += 1) {
        const baselineRoot = join(base, `first-index-${trial}-baseline`);
        const zgRoot = join(base, `first-index-${trial}-zg`);
        await mkdir(baselineRoot, { recursive: true });
        await mkdir(zgRoot, { recursive: true });
        createSyntheticWorkspace(baselineRoot);
        createSyntheticWorkspace(zgRoot);

        const baselineSession = await openSession({ workspace: baselineRoot, agentDir, loadZg: false });
        try {
          const sample = await measureTaskSample({
            task: "first-index",
            arm: "baseline",
            trial,
            bundle: baselineSession,
            workspace: baselineRoot,
            prompt: PROMPTS.conceptual,
            calls: baselineConceptCalls(),
            validate: conceptCorrect,
            notes: "baseline has no index; equivalent grep+read retrieval",
          });
          samples.push(sample);
          if (!sample.correct) failures.push(`first-index baseline trial ${trial} incorrect`);
        } finally {
          await baselineSession.dispose();
        }

        await writeFile(wrapperLogFirstIndex, "");
        const prevAgent: string | undefined = process.env.PI_CODING_AGENT_DIR;
        process.env.PI_CODING_AGENT_DIR = agentFirstIndex;
        try {
          const zgSession = await openSession({ workspace: zgRoot, agentDir: agentFirstIndex, loadZg: true });
          try {
            const measured = await measureOperation(() =>
              runScriptedPrompt(zgSession, PROMPTS.conceptual, zgConceptCalls()),
            );
            const outcome = measured.value;
            const logText = await readFile(wrapperLogFirstIndex, "utf8");
            const log = parseWrapperLog(logText);
            const indexDuration = log.byKind.index?.durationMs ?? 0;
            const correct = conceptCorrect(outcome.combinedText) && outcome.failedCalls === 0;
            const diskBytes = await directorySizeBytes(join(zgRoot, ".zvec-grep"));
            const sample = sampleFromOutcome({
              task: "first-index",
              arm: "pi-zg",
              trial,
              outcome,
              measured,
              diskBytes,
              indexBuildMs: indexDuration,
              correct,
              notes:
                "cold request split with configured shell wrapper: indexBuildMs is the --index shell duration; queryMs is the remaining request time (probes, status, git-exclude script, query, parse)",
            });
            samples.push(sample);
            if (!sample.correct) failures.push(`first-index pi-zg trial ${trial} incorrect`);
            const launchCounts = Object.fromEntries(
              Object.entries(log.byKind).map(([kind, data]) => [kind, data.count]),
            );
            firstIndexShellKinds.push({
              trial,
              totalLaunches: log.total,
              indexBuildMs: roundMs(indexDuration),
              totalPromptMs: roundMs(outcome.wallMs),
              launchCounts,
            });
            if (trial === options.firstIndexTrials) {
              firstIndexZgSession = zgSession;
              warmWorkspaces = { baseline: baselineRoot, "pi-zg": zgRoot };
            }
          } finally {
            if (trial !== options.firstIndexTrials) await zgSession.dispose();
          }
        } finally {
          process.env.PI_CODING_AGENT_DIR = prevAgent;
        }
        if (trial === options.firstIndexTrials) {
          firstIndexBaseSession = await openSession({ workspace: baselineRoot, agentDir, loadZg: false });
        }
      }
    } finally {
      process.env.PI_CODING_AGENT_DIR = previousAgentEnv;
    }
    if (!warmWorkspaces || !firstIndexBaseSession || !firstIndexZgSession) {
      throw new Error("first-index loop did not produce warm workspaces");
    }
    await firstIndexZgSession.dispose();
    await firstIndexBaseSession.dispose();

    const baselineWarmRoot = warmWorkspaces.baseline;
    const zgWarmRoot = warmWorkspaces["pi-zg"];

    // --- Warm task matrix ---
    const runWarmTask = async (optionsForTask: {
      readonly task: string;
      readonly prompt: string;
      readonly baselineCalls: readonly ToolCallSpec[];
      readonly zgCalls: readonly ToolCallSpec[];
      readonly validate: (text: string) => boolean;
      readonly notes?: string;
    }): Promise<void> => {
      const baselineSession = await openSession({ workspace: baselineWarmRoot, agentDir, loadZg: false });
      const zgSession = await openSession({ workspace: zgWarmRoot, agentDir, loadZg: true });
      try {
        for (let trial = 1; trial <= options.warmTrials; trial += 1) {
          for (const arm of ARMS) {
            const sample = await measureTaskSample({
              task: optionsForTask.task,
              arm,
              trial,
              bundle: arm === "baseline" ? baselineSession : zgSession,
              workspace: arm === "baseline" ? baselineWarmRoot : zgWarmRoot,
              prompt: optionsForTask.prompt,
              calls: arm === "baseline" ? optionsForTask.baselineCalls : optionsForTask.zgCalls,
              validate: optionsForTask.validate,
              ...(optionsForTask.notes ? { notes: optionsForTask.notes } : {}),
            });
            samples.push(sample);
            if (!sample.correct) failures.push(`${optionsForTask.task} ${arm} trial ${trial} incorrect`);
          }
        }
      } finally {
        await baselineSession.dispose();
        await zgSession.dispose();
      }
    };

    await runWarmTask({
      task: "exact",
      prompt: PROMPTS.exact,
      baselineCalls: baselineExactCalls(),
      zgCalls: zgExactCalls(),
      validate: exactCorrect,
    });
    await runWarmTask({
      task: "conceptual",
      prompt: PROMPTS.conceptual,
      baselineCalls: baselineConceptCalls(),
      zgCalls: zgConceptCalls(),
      validate: conceptCorrect,
    });
    await runWarmTask({
      task: "graph",
      prompt: PROMPTS.graph,
      baselineCalls: baselineGraphCalls(),
      zgCalls: zgGraphCalls(),
      validate: graphCorrect,
    });

    // --- Edit task (both arms receive identical source changes) ---
    {
      const baselineSession = await openSession({ workspace: baselineWarmRoot, agentDir, loadZg: false });
      const zgSession = await openSession({ workspace: zgWarmRoot, agentDir, loadZg: true });
      try {
        for (let trial = 1; trial <= options.warmTrials; trial += 1) {
          const marker = `${EDIT_MARKER_PREFIX}${trial}9182`;
          const line = `\nexport const editMarker${trial} = "${marker}";\n`;
          await appendFile(join(baselineWarmRoot, "src/quota/client.ts"), line);
          await appendFile(join(zgWarmRoot, "src/quota/client.ts"), line);
          for (const arm of ARMS) {
            const sample = await measureTaskSample({
              task: "edit",
              arm,
              trial,
              bundle: arm === "baseline" ? baselineSession : zgSession,
              workspace: arm === "baseline" ? baselineWarmRoot : zgWarmRoot,
              prompt: PROMPTS.edit(marker),
              calls: arm === "baseline" ? baselineEditCalls(marker) : zgEditCalls(marker),
              validate: (text) => editCorrect(text, marker),
              notes:
                arm === "pi-zg"
                  ? "edit request includes automatic incremental index refresh inside queryMs"
                  : "baseline grep/read sees edited source directly",
            });
            samples.push(sample);
            if (!sample.correct) failures.push(`edit ${arm} trial ${trial} incorrect`);
          }
        }
      } finally {
        await baselineSession.dispose();
        await zgSession.dispose();
      }
    }

    // --- Concurrent two-agent warm task ---
    {
      const baselineA = await openSession({ workspace: baselineWarmRoot, agentDir, loadZg: false });
      const baselineB = await openSession({ workspace: baselineWarmRoot, agentDir, loadZg: false });
      const zgA = await openSession({ workspace: zgWarmRoot, agentDir, loadZg: true });
      const zgB = await openSession({ workspace: zgWarmRoot, agentDir, loadZg: true });
      try {
        for (let trial = 1; trial <= options.warmTrials; trial += 1) {
          for (const arm of ARMS) {
            const sessions = arm === "baseline" ? [baselineA, baselineB] : [zgA, zgB];
            const promptA = PROMPTS.concurrent(0);
            const promptB = PROMPTS.concurrent(1);
            const callsA =
              arm === "baseline"
                ? baselineConcurrentCalls(CONCURRENT_MARKERS[0])
                : zgConcurrentCalls(CONCURRENT_MARKERS[0]);
            const callsB =
              arm === "baseline"
                ? baselineConcurrentCalls(CONCURRENT_MARKERS[1])
                : zgConcurrentCalls(CONCURRENT_MARKERS[1]);
            const measured = await measureOperation(() =>
              Promise.all([
                runScriptedPrompt(sessions[0]!, promptA, callsA),
                runScriptedPrompt(sessions[1]!, promptB, callsB),
              ]),
            );
            const [outcomeA, outcomeB] = measured.value;
            const correctA =
              concurrentCorrect(outcomeA.combinedText, CONCURRENT_MARKERS[0], "src/auth/session.ts") &&
              outcomeA.failedCalls === 0;
            const correctB =
              concurrentCorrect(outcomeB.combinedText, CONCURRENT_MARKERS[1], "src/auth/token.ts") &&
              outcomeB.failedCalls === 0;
            const mergedOutcome: PromptOutcome = {
              wallMs: measured.wallMs,
              toolResults: [...outcomeA.toolResults, ...outcomeB.toolResults],
              calls: outcomeA.calls + outcomeB.calls,
              failedCalls: outcomeA.failedCalls + outcomeB.failedCalls,
              resultChars: outcomeA.resultChars + outcomeB.resultChars,
              combinedText: `${outcomeA.combinedText}\n${outcomeB.combinedText}`,
            };
            const diskBytes = arm === "pi-zg" ? await directorySizeBytes(join(zgWarmRoot, ".zvec-grep")) : 0;
            const sample = sampleFromOutcome({
              task: "concurrent",
              arm,
              trial,
              outcome: mergedOutcome,
              measured: { ...measured, value: mergedOutcome },
              diskBytes,
              correct: correctA && correctB,
              notes: "two independent Pi sessions queried the same workspace simultaneously",
            });
            samples.push(sample);
            if (!sample.correct) failures.push(`concurrent ${arm} trial ${trial} incorrect`);
          }
        }
      } finally {
        await baselineA.dispose();
        await baselineB.dispose();
        await zgA.dispose();
        await zgB.dispose();
      }
    }

    // --- I10: shell launch counts and config present/absent ---
    let shellLaunchCounts: Record<string, unknown> = {};
    let configPresence: Record<string, unknown> = {};
    {
      const wrapperLog = join(base, "shell-count.log");
      const wrapper = createShellWrapper(base, "count", wrapperLog);
      const shellAgentDir = join(base, "agent-shell-count");
      writeSettingsFile(shellAgentDir, { shellPath: wrapper });
      const prevAgent: string | undefined = process.env.PI_CODING_AGENT_DIR;
      process.env.PI_CODING_AGENT_DIR = shellAgentDir;
      const configFile = join(configHome, ".zvec-grep", "config.json");
      await rm(join(configHome, ".zvec-grep"), { recursive: true, force: true });
      const session = await openSession({ workspace: zgWarmRoot, agentDir: shellAgentDir, loadZg: true });
      try {
        const warmSearches: { wallMs: number; totalLaunches: number; launchCounts: Record<string, number> }[] = [];
        for (let repeat = 0; repeat < 3; repeat += 1) {
          await writeFile(wrapperLog, "");
          const measured = await measureOperation(() =>
            runScriptedPrompt(session, "Locate renewLease in the project.", [
              { name: "zg", args: { operation: "search", lexical: "renewLease", limit: 5 }, id: nextCallId("zg") },
            ]),
          );
          const log = parseWrapperLog(await readFile(wrapperLog, "utf8"));
          const launchCounts = Object.fromEntries(
            Object.entries(log.byKind).map(([kind, data]) => [kind, data.count]),
          );
          if (measured.value.failedCalls > 0) failures.push(`shell-count warm search repeat ${repeat} failed`);
          warmSearches.push({ wallMs: roundMs(measured.wallMs), totalLaunches: log.total, launchCounts });
        }
        // Exact and status shell launch counts for comparison.
        await writeFile(wrapperLog, "");
        const exactMeasured = await measureOperation(() =>
          runScriptedPrompt(session, PROMPTS.exact, zgExactCalls()),
        );
        const exactLog = parseWrapperLog(await readFile(wrapperLog, "utf8"));
        await writeFile(wrapperLog, "");
        const statusMeasured = await measureOperation(() =>
          runScriptedPrompt(session, "Check zg status.", [
            { name: "zg", args: { operation: "status" }, id: nextCallId("zg") },
          ]),
        );
        const statusLog = parseWrapperLog(await readFile(wrapperLog, "utf8"));
        if (exactMeasured.value.failedCalls > 0) failures.push("shell-count exact request failed");
        if (statusMeasured.value.failedCalls > 0) failures.push("shell-count status request failed");

        const probeShell = createLocalShell();
        const timeProbe = async (): Promise<number> => {
          const measured = await measureOperation(() =>
            probeShellPolicy(probeShell, zgWarmRoot, new AbortController().signal),
          );
          if (measured.value.policy.kind !== "local") failures.push("policy probe was not local");
          return measured.wallMs;
        };
        const probeAbsentMs: number[] = [];
        for (let repeat = 0; repeat < 3; repeat += 1) probeAbsentMs.push(await timeProbe());
        await mkdir(dirname(configFile), { recursive: true });
        await writeFile(configFile, '{"version":1,"defaults":{"embedding":"local/potion-code-16m-v2"}}\n');
        const probePresentMs: number[] = [];
        for (let repeat = 0; repeat < 3; repeat += 1) probePresentMs.push(await timeProbe());
        const presentSearches: { wallMs: number; totalLaunches: number; launchCounts: Record<string, number> }[] = [];
        for (let repeat = 0; repeat < 3; repeat += 1) {
          await writeFile(wrapperLog, "");
          const measured = await measureOperation(() =>
            runScriptedPrompt(session, "Locate renewLease in the project.", [
              { name: "zg", args: { operation: "search", lexical: "renewLease", limit: 5 }, id: nextCallId("zg") },
            ]),
          );
          const log = parseWrapperLog(await readFile(wrapperLog, "utf8"));
          const launchCounts = Object.fromEntries(
            Object.entries(log.byKind).map(([kind, data]) => [kind, data.count]),
          );
          if (measured.value.failedCalls > 0) failures.push(`config-present warm search repeat ${repeat} failed`);
          presentSearches.push({ wallMs: roundMs(measured.wallMs), totalLaunches: log.total, launchCounts });
        }
        await rm(join(configHome, ".zvec-grep"), { recursive: true, force: true });
        shellLaunchCounts = {
          warmSearchRepeats: warmSearches,
          warmSearchLaunchesP50Ms: roundMs(median(warmSearches.map((item) => item.wallMs))),
          warmSearchLaunchCounts: warmSearches.map((item) => item.totalLaunches),
          exact: {
            totalLaunches: exactLog.total,
            launchCounts: Object.fromEntries(
              Object.entries(exactLog.byKind).map(([kind, data]) => [kind, data.count]),
            ),
            wallMs: roundMs(exactMeasured.wallMs),
          },
          status: {
            totalLaunches: statusLog.total,
            launchCounts: Object.fromEntries(
              Object.entries(statusLog.byKind).map(([kind, data]) => [kind, data.count]),
            ),
            wallMs: roundMs(statusMeasured.wallMs),
          },
          firstIndex: firstIndexShellKinds,
        };
        configPresence = {
          configPath: "isolated disposable HOME/.zvec-grep/config.json",
          probeAbsentMs: probeAbsentMs.map(roundMs),
          probePresentMs: probePresentMs.map(roundMs),
          probeAbsentP50Ms: roundMs(median(probeAbsentMs)),
          probePresentP50Ms: roundMs(median(probePresentMs)),
          warmSearchAbsentP50Ms: roundMs(median(warmSearches.map((item) => item.wallMs))),
          warmSearchPresentP50Ms: roundMs(median(presentSearches.map((item) => item.wallMs))),
          warmSearchAbsentLaunches: warmSearches.map((item) => item.totalLaunches),
          warmSearchPresentLaunches: presentSearches.map((item) => item.totalLaunches),
          launchCountsUnchanged:
            JSON.stringify(warmSearches.map((item) => item.launchCounts)) ===
            JSON.stringify(presentSearches.map((item) => item.launchCounts)),
          note: "Both probes and invocations check local-only policy inside the shell. This fixture measures a simple v1 local default, not the general JSON fallback.",
        };
      } finally {
        await session.dispose();
        await rm(join(configHome, ".zvec-grep"), { recursive: true, force: true });
        process.env.PI_CODING_AGENT_DIR = prevAgent;
      }
    }

    const nativeScope = await measureNativeScope(base);
    const broadExactCapture = await measureBroadExactCapture(base);

    const liveAfter = await snapshotTree(options.modelCacheSource);
    const liveModelCacheUnchanged = JSON.stringify(liveBefore) === JSON.stringify(liveAfter);
    if (!liveModelCacheUnchanged) {
      failures.push("live /dev-cache model cache changed during benchmark");
    }

    const summary = summarize(samples);
    const warmMode = {
      measured: false,
      status: "separate-benchmark",
      reason: "This comparison uses direct mode. Run bench/warm.ts separately for an isolated temporary-server comparison.",
      firstModelDownloadMs: null,
      firstModelDownloadStatus:
        "not-measured: seeded local model cache copy was used; no network cold download was attempted",
    };
    const limitations = [
      "Synthetic workspace and scripted deterministic local provider (faux): measures tool mechanics, calls, payloads and timings; it does not measure live-model reasoning quality, decisions, or token savings.",
      "Actual provider token counts are unavailable; prompt/schema/result tokens are chars/4 estimates only. Idle prompt and tool-schema overhead are measured separately from tool result payloads.",
      `Cold/first-index build was measured with a seeded private copy of ${options.modelCacheSource}; network-cold model download was not attempted. Live model cache unchanged: ${String(liveModelCacheUnchanged)}.`,
      "CPU/RSS fields report the orchestrator process plus best-effort Linux /proc sampling of descendant shell/zg/rg processes (25ms polling; short-lived process CPU/RSS may be missed). Disk is the workspace .zvec-grep footprint; the seeded model cache is shared across arms and reported separately.",
      "p95 is reported only when at least 5 trials exist for that arm/task; startup and first-index defaults use 3 trials so p95 is n/a there.",
      "Shell launch counts are measured through a transparent configured-shell wrapper that adds one wrapper invocation per shell launch; counts are exact, per-request wall times from that wrapper scenario include small wrapper overhead and are labelled separately from unwrapped task timings.",
      "Direct mode only. See bench/README.md for the separate opt-in warm benchmark.",
    ];
    const bottlenecks: string[] = [];
    const suggestions: string[] = [];
    const firstIndexTask = summary.tasks.find((task) => task.task === "first-index");
    const firstIndexZg = firstIndexTask?.arms["pi-zg"];
    if (firstIndexZg) {
      bottlenecks.push(
        `Cold first indexed request p50=${formatNumber(firstIndexZg.totalMs.p50)}ms, of which graph index build p50=${formatNumber(firstIndexZg.indexBuildMs.p50)}ms and non-build part=${formatNumber(firstIndexZg.queryMs.p50)}ms`,
      );
      suggestions.push(
        `Cold first use is dominated by index build; keep progress/cancellation visible and consider only evidence-backed reductions without dropping graph or local embeddings.`,
      );
    }
    const warmSearchKinds = (shellLaunchCounts.warmSearchRepeats as { totalLaunches: number; launchCounts: Record<string, number> }[] | undefined) ?? [];
    if (warmSearchKinds.length > 0) {
      const firstWarm = warmSearchKinds[0]!;
      bottlenecks.push(
        `Warm indexed search launches ${firstWarm.totalLaunches} shell processes per request (${JSON.stringify(firstWarm.launchCounts)})`,
      );
      suggestions.push(
        "Measure native readiness separately: direct graph has no refresh and write-capable search refresh would serialize shared readers.",
      );
    }
    const broad = broadExactCapture.broad as
      | { rawExpectedBytesApprox: number; capturedBytes: number; wallMs: number; truncated: boolean }
      | undefined;
    if (broad) {
      bottlenecks.push(
        `Broad exact output (~${broad.rawExpectedBytesApprox}B raw) takes ${formatNumber(broad.wallMs)}ms and streams stdout separately from stderr before Node's 1 MiB capture cap (captured ${broad.capturedBytes}B, truncated=${String(broad.truncated)})`,
      );
    }
    const configData = configPresence as
      | { probeAbsentP50Ms: number; probePresentP50Ms: number; warmSearchAbsentP50Ms: number; warmSearchPresentP50Ms: number; launchCountsUnchanged: boolean }
      | undefined;
    if (configData) {
      bottlenecks.push(
        `Global zg config present changes policy probe p50 ${formatNumber(configData.probeAbsentP50Ms)}ms→${formatNumber(configData.probePresentP50Ms)}ms and warm search p50 ${formatNumber(configData.warmSearchAbsentP50Ms)}ms→${formatNumber(configData.warmSearchPresentP50Ms)}ms (outer launches unchanged=${String(configData.launchCountsUnchanged)})`,
      );
      suggestions.push(
        "Profile more complex global configs separately; the simple local-default fast path does not generalize to arbitrary JSON.",
      );
    }

    const rawDir = options.rawDir;
    await mkdir(rawDir, { recursive: true });
    rawPath = join(rawDir, `bench-${new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-")}.json`);
    const report = {
      startedAt: new Date().toISOString(),
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      piVersion: packageVersion(join(PROJECT_ROOT, "node_modules/@earendil-works/pi-coding-agent/package.json")),
      engineVersion: ZVEC_GREP_VERSION,
      provider: "deterministic-local-faux",
      synthetic: true,
      trials: {
        warm: options.warmTrials,
        startup: options.startupTrials,
        firstIndex: options.firstIndexTrials,
      },
      summary,
      samples,
      startupEvidence: {
        noEngineLaunches: startupNoEngine,
        zvecGrepCreated: false,
        note: "Captured through wrapper shell launch log and filesystem check during session create only.",
      },
      modelCache: {
        mode: "seeded-private-copy",
        source: options.modelCacheSource,
        cacheBytes: modelCacheBytes,
        liveModelCacheUnchanged,
        networkColdDownload: {
          measured: false,
          reason: "Seeded private copy used; network model download was not attempted or forced.",
        },
      },
      i10: {
        broadExactCapture,
        nativeScope,
        shellLaunchCounts,
        configPresence,
      },
      warmMode,
      limitations,
      bottlenecks,
      suggestions,
      failures,
      rawPath,
    };
    await writeFile(rawPath, `${JSON.stringify(report, null, 2)}\n`);
    printReport({
      summary,
      i10: report.i10,
      startupEvidence: report.startupEvidence,
      modelCache: report.modelCache,
      warmMode,
      limitations,
      bottlenecks,
      suggestions,
      rawPath,
      failures,
    });
    if (failures.length > 0) {
      throw new Error(`benchmark recorded ${failures.length} failure(s); see ${rawPath}`);
    }
  } finally {
    restoreEnv(envSnapshot);
    await makeWritable(base);
    await rm(base, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
