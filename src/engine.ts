import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { constants as osConstants } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { StringDecoder } from "node:string_decoder";
import {
  createLocalBashOperations,
  getAgentDir,
  getShellConfig,
  SHELL_COMMAND_ENV_VAR,
} from "@earendil-works/pi-coding-agent";

export const ZVEC_GREP_VERSION = "0.3.1";

export const MAX_CAPTURE_BYTES = 1024 * 1024;
const MAX_PROGRESS_LINE_CHARS = 64 * 1024;
const RUNTIME_ENV_KEYS = ["NO_COLOR", "ZVEC_GREP_MODE", "ZVEC_GREP_HOME", "ZVEC_GREP_MODEL_CACHE"] as const;
export const DEV_CACHE_ROOT = "/dev-cache";
export const DEV_CACHE_STATE_PATH = "/dev-cache/zvec-grep/state";
export const DEV_CACHE_MODEL_CACHE_PATH = "/dev-cache/zvec-grep/models";
const SHELL_PROBE_FIELD_PREFIX = "__PI_ZG_SHELL_PROBE__";

export type ShellModelCacheSelection =
  | { readonly kind: "configured"; readonly path: string }
  | { readonly kind: "unconfigured" }
  | { readonly kind: "unsafe" };

/**
 * A raw configured value with a `..` segment is ambiguous: the pinned engine passes it to the kernel,
 * which resolves the segment through symbolic links, while lexical normalization would name a
 * different tree. Such a value is refused instead of choosing one of the two.
 */
function hasParentTraversal(value: string): boolean {
  return value.split("/").includes("..");
}

/**
 * Resolves the model cache a zg invocation actually uses.
 *
 * The generated invocation prefixes supported `runtimeEnv` overrides onto the zg command itself, so an
 * explicit `ZVEC_GREP_MODEL_CACHE` wins over both the inherited shell environment and the dev-shell
 * cache prelude. Reporting that effective path keeps shared model-use locks and confirmed cleanup
 * bound to the cache the consuming invocation really writes to.
 *
 * The configured value is used verbatim: the pinned engine reads the raw environment value as a path,
 * so trimming it here would coordinate and delete a different tree than the one the invocation uses.
 * A value containing a `..` segment is refused because the kernel and lexical normalization can name
 * different trees for it.
 */
export function selectShellModelCachePath(
  devSandbox: boolean,
  devCacheExists: boolean,
  configuredRaw: string,
  explicitRaw?: string,
): ShellModelCacheSelection {
  if (explicitRaw !== undefined) {
    if (explicitRaw.length === 0) return { kind: "unconfigured" };
    if (!isAbsolute(explicitRaw) || hasParentTraversal(explicitRaw) || /[\u0000-\u001f\u007f]/.test(explicitRaw)) {
      return { kind: "unsafe" };
    }
    return { kind: "configured", path: resolve(explicitRaw) };
  }
  if (devSandbox && devCacheExists) {
    return { kind: "configured", path: DEV_CACHE_MODEL_CACHE_PATH };
  }
  if (configuredRaw.length === 0) return { kind: "unconfigured" };
  if (!isAbsolute(configuredRaw) || hasParentTraversal(configuredRaw) || /[\u0000-\u001f\u007f]/.test(configuredRaw)) {
    return { kind: "unsafe" };
  }
  return { kind: "configured", path: resolve(configuredRaw) };
}

export interface ShellPolicyProbe {
  readonly policy: LocalOnlyPolicy;
  /** Only set when the same shell also confirmed its physical working directory. */
  readonly covered?: boolean;
  /** Resolved shared model cache path observed in the configured shell, when safely configured. */
  readonly modelCachePath?: string;
}

export interface ShellExecOptions {
  onData: (data: Buffer) => void;
  signal?: AbortSignal;
  timeout?: number;
}

export interface ShellSplitExecOptions {
  onStdout: (data: Buffer) => void;
  onStderr: (data: Buffer) => void;
  signal?: AbortSignal;
  timeout?: number;
}

export interface Shell {
  exec(command: string, cwd: string, options: ShellExecOptions): Promise<{ exitCode: number | null }>;
  /** Streams stdout and stderr separately; used by engine runs so stderr never mixes into evidence. */
  execSplit?(command: string, cwd: string, options: ShellSplitExecOptions): Promise<{ exitCode: number | null }>;
  readonly runtimeEnv?: Readonly<Record<string, string>>;
  /** Configured shell path and optional command prefix when created by `createLocalShell`. */
  readonly shellPath?: string;
  readonly commandPrefix?: string;
}

export interface RunResult {
  exitCode: number;
  output: string;
  stderr: string;
  truncated: boolean;
}

/**
 * Typed intent of one invocation, derived by the caller from the request it built.
 *
 * Only model-consuming work participates in configured model-cache coordination: every native
 * `--index` run (build, rebuild, refresh and scope-only rescan) and every search with a hybrid or
 * vector route, fused or not. Exact, status, graph and pure full-text work must neither create nor
 * lock a configured model cache directory, so the intent is never derived from argv contents.
 */
export type EngineIntent = "model" | "non-model";

export interface WarmEngineBinding {
  readonly binary: string;
  readonly warmMode: boolean;
  /**
   * Internal `--status --check-ready` through an already-running compatible warm worker. Engines
   * that own a warm manager enable this by default; `false` keeps readiness direct. This never
   * cold-starts a server: without a compatible running worker the readiness check stays direct.
   */
  readonly warmReadiness?: boolean;
  readonly manager: {
    run(params: {
      readonly warmMode: boolean;
      readonly operation: "indexed-read" | "indexed-readiness" | "exact" | "status" | "index-write";
      readonly config: {
        readonly root: string;
        readonly binary: string;
        readonly shellPath?: string;
        readonly commandPrefix?: string;
        readonly runtimeEnv?: Readonly<Record<string, string>>;
        readonly modelCachePath?: string;
        readonly model: string;
        readonly graph: boolean;
        readonly scanIdentity: string;
        readonly storageGeneration: string;
        readonly manifestRevision: string;
      };
      readonly argv: readonly string[];
      readonly signal: AbortSignal;
      readonly intent: EngineIntent;
      readonly direct: () => Promise<RunResult>;
    }): Promise<{
      readonly result: RunResult;
      readonly transport: "warm" | "direct" | "direct-fallback";
      readonly leaseId?: string;
    }>;
    invalidateRoot(root: string, options?: { readonly onlyIfIdle?: boolean }): Promise<void>;
    disable(root?: string): Promise<void>;
  };
}

export interface MakeEngineOptions {
  readonly warmManager?: WarmEngineBinding["manager"];
  readonly warmMode?: boolean;
  /**
   * Overrides the readiness route for engines that own a warm manager: omitted or `true` reuses an
   * already-running compatible worker for internal readiness, `false` keeps readiness direct.
   */
  readonly warmReadiness?: boolean;
}

export interface Engine {
  readonly shell?: Shell;
  readonly warm?: WarmEngineBinding;
  run(
    root: string,
    argv: readonly string[],
    signal: AbortSignal,
    intent: EngineIntent,
    progress?: (line: string) => void,
  ): Promise<RunResult>;
}

export interface LocalShellOptions {
  shellPath?: string;
  commandPrefix?: string;
  runtimeEnv?: Readonly<Record<string, string>>;
}

export class EngineError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EngineError";
  }
}

export class EnginePackageError extends EngineError {
  readonly code = "ZG_PACKAGE_ERROR" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EnginePackageError";
  }
}

export class EngineCancelledError extends EngineError {
  readonly code = "ZG_CANCELLED" as const;
  constructor() {
    super("zvec-grep request cancelled");
    this.name = "EngineCancelledError";
  }
}

export class EngineProtocolError extends EngineError {
  readonly code = "ZG_PROTOCOL_ERROR" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "EngineProtocolError";
  }
}

export const LOCAL_ONLY_BLOCK_PREFIX = "__PI_ZG_LOCAL_ONLY__=";
export const LOCAL_ONLY_BLOCK_EXIT = 77;

export type LocalOnlyPolicy =
  | { readonly kind: "local" }
  | { readonly kind: "remote"; readonly reason: string }
  | { readonly kind: "unknown"; readonly reason: string };

export class LocalOnlyPolicyError extends EngineError {
  readonly code = "ZG_LOCAL_ONLY" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LocalOnlyPolicyError";
  }
}

export const WORKING_DIRECTORY_BLOCK_PREFIX = "__PI_ZG_CWD__=";
export const WORKING_DIRECTORY_BLOCK_EXIT = 78;

/**
 * The configured shell did not execute in the authorized physical project directory.
 *
 * Probes run before the invocation and cannot prove where a wrapper placed the actual command, so the
 * generated invocation itself verifies the physical working directory before any native work.
 */
export class EngineWorkingDirectoryError extends EngineError {
  readonly code = "ZG_WORKING_DIRECTORY" as const;
  constructor() {
    super(
      "zvec-grep refused to run because the configured shell working directory is not the authorized project directory; nothing was executed",
    );
    this.name = "EngineWorkingDirectoryError";
  }
}

export const MODEL_CACHE_LOCK_BLOCK_PREFIX = "__PI_ZG_MODEL_CACHE_LOCK__=";
export const MODEL_CACHE_LOCK_BLOCK_EXIT = 79;

/**
 * The configured shell could not take the shared lock on the configured model cache directory.
 *
 * The message is fixed and carries no path: the refusal must stay actionable without exposing the
 * configured cache location.
 */
export class EngineModelCacheLockError extends EngineError {
  readonly code = "ZG_MODEL_CACHE_LOCK" as const;
  constructor() {
    super(
      "zvec-grep refused to run model work because the configured shell could not take the shared model-cache lock (util-linux flock on Linux or WSL); nothing was executed. Install flock in the configured shell, or unset the configured model cache to use an implicit cache.",
    );
    this.name = "EngineModelCacheLockError";
  }
}

function packageErrorDetail(binary: string, reason: string): string {
  return `Pinned @zvec/zvec-grep@${ZVEC_GREP_VERSION} executable is unavailable or incomplete at ${binary} (${reason}). Reinstall pi-zvec-grep dependencies without omitting optional packages; the system PATH is never used as a fallback.`;
}

function assertExecutableBinary(binary: string): void {
  try {
    const info = statSync(binary);
    if (!info.isFile()) throw new Error("not a regular file");
    accessSync(binary, constants.X_OK);
  } catch (error) {
    const reason = error instanceof Error ? error.message : "cannot execute";
    throw new EnginePackageError(packageErrorDetail(binary, reason), { cause: error });
  }
}

function defaultPackageRoot(): string {
  const require = createRequire(import.meta.url);
  try {
    return dirname(require.resolve("@zvec/zvec-grep/package.json"));
  } catch (error) {
    throw new EnginePackageError(
      `Pinned @zvec/zvec-grep@${ZVEC_GREP_VERSION} package could not be resolved from this extension. Reinstall pi-zvec-grep dependencies without omitting optional packages; the system PATH is never used as a fallback.`,
      { cause: error },
    );
  }
}

interface PackagedManifest {
  name?: unknown;
  version?: unknown;
  bin?: unknown;
}

function readManifest(root: string): PackagedManifest {
  const manifestPath = join(root, "package.json");
  try {
    const parsed: unknown = JSON.parse(readFileSync(manifestPath, "utf8"));
    if (parsed === null || typeof parsed !== "object") throw new Error("manifest is not an object");
    return parsed as PackagedManifest;
  } catch (error) {
    throw new EnginePackageError(packageErrorDetail(manifestPath, "manifest is missing or unreadable"), { cause: error });
  }
}

function manifestBinary(manifest: PackagedManifest): string | undefined {
  if (typeof manifest.bin === "string") return manifest.bin;
  if (manifest.bin !== null && typeof manifest.bin === "object") {
    const entry = (manifest.bin as Record<string, unknown>).zg;
    if (typeof entry === "string") return entry;
  }
  return undefined;
}

export function resolvePackagedBinary(packageRoot: string = defaultPackageRoot()): string {
  const root = resolve(packageRoot);
  const manifest = readManifest(root);
  if (manifest.name !== "@zvec/zvec-grep" || manifest.version !== ZVEC_GREP_VERSION) {
    throw new EnginePackageError(
      packageErrorDetail(root, `expected @zvec/zvec-grep@${ZVEC_GREP_VERSION}, found ${String(manifest.name)}@${String(manifest.version)}`),
    );
  }
  const relativeBinary = manifestBinary(manifest);
  if (!relativeBinary) {
    throw new EnginePackageError(packageErrorDetail(root, "package manifest has no zg executable"));
  }
  const binary = resolve(root, relativeBinary);
  if (!binary.startsWith(`${root}${sep}`)) {
    throw new EnginePackageError(packageErrorDetail(relativeBinary, "executable path escapes the package root"));
  }
  const libDir = join(root, "lib");
  let libIsDirectory = false;
  try {
    libIsDirectory = statSync(libDir).isDirectory();
  } catch {
    libIsDirectory = false;
  }
  if (!libIsDirectory) {
    throw new EnginePackageError(packageErrorDetail(binary, "sibling native lib/ directory is missing"));
  }
  assertExecutableBinary(binary);
  return binary;
}

function explicitRuntimeEnvironment(shell: Shell): Record<string, string> {
  const env: Record<string, string> = {
    NO_COLOR: "1",
    ZVEC_GREP_MODE: "direct",
  };
  if (shell.runtimeEnv) {
    for (const key of RUNTIME_ENV_KEYS) {
      const value = shell.runtimeEnv[key];
      if (value !== undefined) env[key] = value;
    }
  }
  return env;
}

const activeSplitChildren = new Set<number>();
let splitChildExitHookInstalled = false;

function trackSplitChild(pid: number | undefined): void {
  if (pid === undefined) return;
  activeSplitChildren.add(pid);
  if (!splitChildExitHookInstalled) {
    splitChildExitHookInstalled = true;
    process.once("exit", () => {
      for (const activePid of activeSplitChildren) killProcessTree(activePid);
    });
  }
}

function untrackSplitChild(pid: number | undefined): void {
  if (pid !== undefined) activeSplitChildren.delete(pid);
}

export function killProcessTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawnSync(
        join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
        ["/F", "/T", "/PID", String(pid)],
        { stdio: "ignore", windowsHide: true, timeout: 2000 },
      );
    } catch {
      // taskkill is best-effort during cancellation.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Process already exited.
    }
  }
}

export function shellEnvironment(): NodeJS.ProcessEnv {
  const binDir = join(getAgentDir(), "bin");
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const entries = (process.env[pathKey] ?? "").split(delimiter).filter(Boolean);
  if (!entries.includes(binDir)) entries.unshift(binDir);
  return { ...process.env, [pathKey]: entries.join(delimiter) };
}

function waitForChild(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let exited = false;
    let exitCode: number | null = null;
    let grace: NodeJS.Timeout | undefined;
    let stdoutEnded = child.stdout === null;
    let stderrEnded = child.stderr === null;
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      if (grace) clearTimeout(grace);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve(code);
    };
    const maybeFinish = (): void => {
      if (exited && stdoutEnded && stderrEnded) finish(exitCode);
    };
    const armGrace = (): void => {
      if (grace) clearTimeout(grace);
      grace = setTimeout(() => finish(exitCode), 100);
    };
    const onData = (): void => {
      if (exited && !settled) armGrace();
    };
    child.stdout?.once("end", () => {
      stdoutEnded = true;
      maybeFinish();
    });
    child.stderr?.once("end", () => {
      stderrEnded = true;
      maybeFinish();
    });
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      if (grace) clearTimeout(grace);
      reject(error);
    });
    child.once("exit", (code) => {
      exited = true;
      exitCode = code;
      maybeFinish();
      if (!settled) armGrace();
    });
    child.once("close", (code) => finish(code));
  });
}

async function execLocalSplit(
  command: string,
  cwd: string,
  shellPath: string | undefined,
  execOptions: ShellSplitExecOptions,
): Promise<{ exitCode: number | null }> {
  if (execOptions.signal?.aborted) throw new Error("aborted");
  const shellConfig = getShellConfig(shellPath);
  try {
    accessSync(cwd, constants.F_OK);
  } catch {
    throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
  }
  const transport = shellConfig.commandTransport ?? "argv";
  const commandFromStdin = transport === "stdin";
  const env = shellEnvironment();
  const child = spawn(shellConfig.shell, transport === "argv" ? [...shellConfig.args, command] : shellConfig.args, {
    cwd,
    detached: process.platform !== "win32",
    env: transport === "env" ? { ...env, [SHELL_COMMAND_ENV_VAR]: command } : env,
    stdio: [commandFromStdin ? "pipe" : "ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (commandFromStdin) {
    child.stdin?.on("error", () => {});
    child.stdin?.end(command);
  }
  trackSplitChild(child.pid);
  child.stdout?.on("data", (data: Buffer) => execOptions.onStdout(data));
  child.stderr?.on("data", (data: Buffer) => execOptions.onStderr(data));
  let timedOut = false;
  let timeoutHandle: NodeJS.Timeout | undefined;
  const onAbort = (): void => {
    if (child.pid !== undefined) killProcessTree(child.pid);
  };
  if (execOptions.signal) {
    if (execOptions.signal.aborted) onAbort();
    else execOptions.signal.addEventListener("abort", onAbort, { once: true });
  }
  if (execOptions.timeout !== undefined) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      if (child.pid !== undefined) killProcessTree(child.pid);
    }, execOptions.timeout * 1000);
  }
  try {
    const exitCode = await waitForChild(child);
    if (execOptions.signal?.aborted) throw new Error("aborted");
    if (timedOut) throw new Error(`timeout:${execOptions.timeout}`);
    const signalCode = child.signalCode;
    const resolved = exitCode ?? (signalCode ? 128 + (osConstants.signals[signalCode] ?? 0) : 1);
    return { exitCode: resolved };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    execOptions.signal?.removeEventListener("abort", onAbort);
    untrackSplitChild(child.pid);
  }
}

export function createLocalShell(options: LocalShellOptions = {}): Shell {
  const operations = createLocalBashOperations(options.shellPath ? { shellPath: options.shellPath } : undefined);
  return {
    runtimeEnv: options.runtimeEnv,
    ...(options.shellPath !== undefined ? { shellPath: options.shellPath } : {}),
    ...(options.commandPrefix !== undefined ? { commandPrefix: options.commandPrefix } : {}),
    async exec(command, cwd, execOptions) {
      const resolvedCommand = options.commandPrefix ? `${options.commandPrefix}\n${command}` : command;
      return operations.exec(resolvedCommand, cwd, execOptions);
    },
    async execSplit(command, cwd, execOptions) {
      const resolvedCommand = options.commandPrefix ? `${options.commandPrefix}\n${command}` : command;
      return execLocalSplit(resolvedCommand, cwd, options.shellPath, execOptions);
    },
  };
}

export function quoteShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const LOCAL_ONLY_CONFIG_CLASSIFIER = String.raw`
const fs = require("fs");
const file = process.argv[1];
function fail(reason) { process.stdout.write("unknown:" + reason); process.exit(0); }
function remote(reason) { process.stdout.write("remote:" + reason); process.exit(0); }
let text;
try { text = fs.readFileSync(file, "utf8"); } catch { fail("Global zvec-grep configuration is invalid"); }
if (text.length > 2097152) fail("Global zvec-grep configuration is too large");
function parseStrict(input) {
  let i = 0;
  const ws = () => { while (i < input.length && " \t\n\r".includes(input[i])) i++; };
  const err = () => { throw new Error("bad"); };
  const parseString = () => {
    if (input[i] !== '"') err();
    const start = i;
    i++;
    while (i < input.length) {
      const c = input[i];
      if (c === '"') {
        i++;
        try { return JSON.parse(input.slice(start, i)); } catch { err(); }
      }
      if (c === "\\") {
        i++;
        const e = input[i];
        if (e === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(input.slice(i + 1, i + 5))) err();
          i += 5;
        } else if (e && '"\\/bfnrt'.includes(e)) {
          i++;
        } else {
          err();
        }
      } else if (c < " ") {
        err();
      } else {
        i++;
      }
    }
    err();
  };
  const parseNumber = () => {
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(input.slice(i));
    if (!m) err();
    i += m[0].length;
    const n = Number(m[0]);
    if (!Number.isFinite(n)) err();
    return n;
  };
  const parseValue = (depth) => {
    ws();
    if (i >= input.length) err();
    const c = input[i];
    if (c === '"') return parseString();
    if (c === "{") {
      if (depth > 32) err();
      i++;
      const o = {};
      ws();
      if (input[i] === "}") { i++; return o; }
      for (;;) {
        ws();
        const k = parseString();
        if (Object.prototype.hasOwnProperty.call(o, k)) err();
        ws();
        if (input[i] !== ":") err();
        i++;
        o[k] = parseValue(depth + 1);
        ws();
        if (input[i] === "}") { i++; return o; }
        if (input[i] !== ",") err();
        i++;
      }
    }
    if (c === "[") {
      if (depth > 32) err();
      i++;
      const a = [];
      ws();
      if (input[i] === "]") { i++; return a; }
      for (;;) {
        a.push(parseValue(depth + 1));
        ws();
        if (input[i] === "]") { i++; return a; }
        if (input[i] !== ",") err();
        i++;
      }
    }
    if (input.slice(i, i + 4) === "true") { i += 4; return true; }
    if (input.slice(i, i + 5) === "false") { i += 5; return false; }
    if (input.slice(i, i + 4) === "null") { i += 4; return null; }
    if (c === "-" || (c >= "0" && c <= "9")) return parseNumber();
    err();
  };
  const value = parseValue(0);
  ws();
  if (i !== input.length) err();
  return value;
}
let parsed;
try { parsed = parseStrict(text); } catch { fail("Global zvec-grep configuration is invalid"); }
const isObj = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
if (!isObj(parsed) || parsed.version !== 1) fail("Global zvec-grep configuration format is unsupported");
if (parsed.defaults !== undefined) {
  if (!isObj(parsed.defaults)) fail("Global zvec-grep defaults are invalid");
  if (parsed.defaults.embedding !== undefined) {
    if (typeof parsed.defaults.embedding !== "string") fail("Global zvec-grep embedding default is invalid");
    const e = parsed.defaults.embedding.trim();
    if (e.length > 0 && !e.startsWith("local/")) remote("Remote embedding default is configured in global zvec-grep settings");
  }
}
if (parsed.providers !== undefined) {
  if (!isObj(parsed.providers)) fail("Global zvec-grep providers are invalid");
  for (const p of Object.values(parsed.providers)) {
    if (!isObj(p)) fail("Global zvec-grep provider entry is invalid");
    if (typeof p.apiKey === "string" && p.apiKey.trim().length > 0) remote("Remote embedding credentials are stored in global zvec-grep settings");
  }
}
if (parsed.models !== undefined) {
  if (!isObj(parsed.models)) fail("Global zvec-grep model settings are invalid");
  for (const [ref, entry] of Object.entries(parsed.models)) {
    if (!isObj(entry)) fail("Global zvec-grep model entry is invalid");
    if (!ref.startsWith("local/") || (typeof entry.endpoint === "string" && entry.endpoint.length > 0)) remote("Remote embedding model configuration is stored in global zvec-grep settings");
  }
}
process.stdout.write("local");
`;

/**
 * Strict host-side RFC 8259 JSON parser (rejects duplicate keys, trailing data, and excessive depth)
 * and local-only global config classifier, mirroring `LOCAL_ONLY_CONFIG_CLASSIFIER`.
 */
function parseStrictConfigJson(input: string): unknown {
  let i = 0;
  const ws = (): void => {
    while (i < input.length && " \t\n\r".includes(input[i]!)) i += 1;
  };
  function err(): never {
    throw new Error("bad");
  }
  const parseString = (): string => {
    if (input[i] !== '"') err();
    const start = i;
    i += 1;
    while (i < input.length) {
      const c = input[i]!;
      if (c === '"') {
        i += 1;
        try {
          return JSON.parse(input.slice(start, i)) as string;
        } catch {
          err();
        }
      }
      if (c === "\\") {
        i += 1;
        const e = input[i];
        if (e === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(input.slice(i + 1, i + 5))) err();
          i += 5;
        } else if (e && '"\\/bfnrt'.includes(e)) {
          i += 1;
        } else {
          err();
        }
      } else if (c < " ") {
        err();
      } else {
        i += 1;
      }
    }
    return err();
  };
  const parseNumber = (): number => {
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(input.slice(i));
    if (!m) return err();
    i += m[0].length;
    const n = Number(m[0]);
    if (!Number.isFinite(n)) return err();
    return n;
  };
  const parseValue = (depth: number): unknown => {
    ws();
    if (i >= input.length) err();
    const c = input[i]!;
    if (c === '"') return parseString();
    if (c === "{") {
      if (depth > 32) err();
      i += 1;
      const o: Record<string, unknown> = {};
      ws();
      if (input[i] === "}") {
        i += 1;
        return o;
      }
      for (;;) {
        ws();
        const k = parseString();
        if (Object.prototype.hasOwnProperty.call(o, k)) err();
        ws();
        if (input[i] !== ":") err();
        i += 1;
        o[k] = parseValue(depth + 1);
        ws();
        if (input[i] === "}") {
          i += 1;
          return o;
        }
        if (input[i] !== ",") err();
        i += 1;
      }
    }
    if (c === "[") {
      if (depth > 32) err();
      i += 1;
      const a: unknown[] = [];
      ws();
      if (input[i] === "]") {
        i += 1;
        return a;
      }
      for (;;) {
        a.push(parseValue(depth + 1));
        ws();
        if (input[i] === "]") {
          i += 1;
          return a;
        }
        if (input[i] !== ",") err();
        i += 1;
      }
    }
    if (input.slice(i, i + 4) === "true") {
      i += 4;
      return true;
    }
    if (input.slice(i, i + 5) === "false") {
      i += 5;
      return false;
    }
    if (input.slice(i, i + 4) === "null") {
      i += 4;
      return null;
    }
    if (c === "-" || (c >= "0" && c <= "9")) return parseNumber();
    err();
  };
  const value = parseValue(0);
  ws();
  if (i !== input.length) err();
  return value;
}

function classifyLocalOnlyConfigText(text: string): LocalOnlyPolicy {
  if (text.length > 2_097_152) {
    return { kind: "unknown", reason: "Global zvec-grep configuration is too large" };
  }
  let parsed: unknown;
  try {
    parsed = parseStrictConfigJson(text);
  } catch {
    return { kind: "unknown", reason: "Global zvec-grep configuration is invalid" };
  }
  const isObj = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);
  if (!isObj(parsed) || parsed.version !== 1) {
    return { kind: "unknown", reason: "Global zvec-grep configuration format is unsupported" };
  }
  if (parsed.defaults !== undefined) {
    if (!isObj(parsed.defaults)) {
      return { kind: "unknown", reason: "Global zvec-grep defaults are invalid" };
    }
    if (parsed.defaults.embedding !== undefined) {
      if (typeof parsed.defaults.embedding !== "string") {
        return { kind: "unknown", reason: "Global zvec-grep embedding default is invalid" };
      }
      const e = parsed.defaults.embedding.trim();
      if (e.length > 0 && !e.startsWith("local/")) {
        return { kind: "remote", reason: "Remote embedding default is configured in global zvec-grep settings" };
      }
    }
  }
  if (parsed.providers !== undefined) {
    if (!isObj(parsed.providers)) {
      return { kind: "unknown", reason: "Global zvec-grep providers are invalid" };
    }
    for (const p of Object.values(parsed.providers)) {
      if (!isObj(p)) {
        return { kind: "unknown", reason: "Global zvec-grep provider entry is invalid" };
      }
      if (typeof p.apiKey === "string" && p.apiKey.trim().length > 0) {
        return { kind: "remote", reason: "Remote embedding credentials are stored in global zvec-grep settings" };
      }
    }
  }
  if (parsed.models !== undefined) {
    if (!isObj(parsed.models)) {
      return { kind: "unknown", reason: "Global zvec-grep model settings are invalid" };
    }
    for (const [ref, entry] of Object.entries(parsed.models)) {
      if (!isObj(entry)) {
        return { kind: "unknown", reason: "Global zvec-grep model entry is invalid" };
      }
      if (!ref.startsWith("local/") || (typeof entry.endpoint === "string" && entry.endpoint.length > 0)) {
        return { kind: "remote", reason: "Remote embedding model configuration is stored in global zvec-grep settings" };
      }
    }
  }
  return { kind: "local" };
}

// Recognize only a complete, unambiguous v1 local-only document (supporting
// multiple local models, empty providers, and any key order), followed by a
// pure-Bash duplicate-key verifier that rejects repeated top-level or model
// keys so duplicate keys always reach the strict parser.
const jsonSpace = "[ \t\r\n]*";
const localRef = '"local/[a-zA-Z0-9._/-]+"';
const localDefaults = ['"defaults"', ":", "[{]", `(${['"embedding"', ":", localRef].join(jsonSpace)})?`, "[}]"].join(jsonSpace);
const emptyProviders = ['"providers"', ":", "[{]", "[}]"].join(jsonSpace);
const device = ['"device"', ":", '"[a-zA-Z0-9._:-]+"'].join(jsonSpace);
const modelEntry = [localRef, ":", "[{]", `(${device})?`, "[}]"].join(jsonSpace);
const comma = `${jsonSpace},${jsonSpace}`;
const localModels = ['"models"', ":", "[{]", `(${modelEntry}(${comma}${modelEntry})*)?`, "[}]"].join(jsonSpace);
const versionField = ['"version"', ":", "1"].join(jsonSpace);
const topMember = `(${versionField}|${localDefaults}|${emptyProviders}|${localModels})`;
const simpleLocalConfig = [
  "^", "[{]", `${topMember}(${comma}${topMember})*`, "[}]", "$",
].join(jsonSpace);

const HOST_CLASSIFY_MAX_BYTES = 65_536;

export function localOnlyShellCheck(hostConfigNonce?: string): string {
  const classifier = quoteShellArg(LOCAL_ONLY_CONFIG_CLASSIFIER);
  const b64Start = hostConfigNonce ? `__PI_ZG_CFG_B64_${hostConfigNonce}__` : undefined;
  const b64End = hostConfigNonce ? `__PI_ZG_CFG_END_${hostConfigNonce}__` : undefined;
  const hostStreamBranch =
    b64Start && b64End
      ? [
          `      elif [ "$__PI_ZG_CONFIG_SIZE" -le ${HOST_CLASSIFY_MAX_BYTES} ] && command -v base64 >/dev/null 2>&1; then`,
          `        printf '%s\\n' ${quoteShellArg(b64Start)}`,
          `        if base64 < "$__PI_ZG_CONFIG_PATH" 2>/dev/null; then`,
          `          printf '\\n%s\\n' ${quoteShellArg(b64End)}`,
          `        else`,
          `          __PI_ZG_LOCAL_STATE=unknown`,
          `          __PI_ZG_LOCAL_REASON="Global zvec-grep configuration could not be read in the configured shell"`,
          `        fi`,
        ]
      : [];
  return [
    `__PI_ZG_LOCAL_STATE=""`,
    `__PI_ZG_LOCAL_REASON=""`,
    `__pi_zg_nonblank() { case "$1" in *[![:space:]]*) return 0;; *) return 1;; esac; }`,
    `__PI_ZG_EMBEDDING_VALUE="\${ZVEC_GREP_EMBEDDING-}"`,
    `case "$__PI_ZG_EMBEDDING_VALUE" in`,
    `  ""|local/*) ;;`,
    `  *) if __pi_zg_nonblank "$__PI_ZG_EMBEDDING_VALUE"; then`,
    `    __PI_ZG_LOCAL_STATE=remote`,
    `    __PI_ZG_LOCAL_REASON="Remote embedding default is configured in the configured shell environment"`,
    `  fi ;;`,
    `esac`,
    `if [ -z "$__PI_ZG_LOCAL_STATE" ] && __pi_zg_nonblank "\${ZVEC_GREP_ENDPOINT-}"; then`,
    `  __PI_ZG_LOCAL_STATE=remote`,
    `  __PI_ZG_LOCAL_REASON="Remote embedding endpoint is configured in the configured shell environment"`,
    `fi`,
    `if [ -z "$__PI_ZG_LOCAL_STATE" ] && { __pi_zg_nonblank "\${ZVEC_GREP_API_KEY-}" || __pi_zg_nonblank "\${DASHSCOPE_API_KEY-}" || __pi_zg_nonblank "\${QWEN_API_KEY-}"; }; then`,
    `  __PI_ZG_LOCAL_STATE=remote`,
    `  __PI_ZG_LOCAL_REASON="Remote embedding credentials are present in the configured shell environment"`,
    `fi`,
    `if [ -z "$__PI_ZG_LOCAL_STATE" ]; then`,
    `  __PI_ZG_HOME_VALUE="\${HOME-}"`,
    `  if ! __pi_zg_nonblank "$__PI_ZG_HOME_VALUE"; then __PI_ZG_HOME_VALUE="\${USERPROFILE-}"; fi`,
    `  if ! __pi_zg_nonblank "$__PI_ZG_HOME_VALUE"; then`,
    `    __PI_ZG_LOCAL_STATE=unknown`,
    `    __PI_ZG_LOCAL_REASON="Cannot determine user home directory in the configured shell"`,
    `  else`,
    `    __PI_ZG_CONFIG_PATH="$__PI_ZG_HOME_VALUE/.zvec-grep/config.json"`,
    // A bounded Bash read succeeds on NUL or at the limit: neither proves
    // a complete document. Only match a nonempty final record at EOF, then
    // verify zero duplicate top-level or model keys in pure Bash.
    `    __pi_zg_simple_local() {`,
    `      [ -n "\${BASH_VERSION-}" ] || return 1`,
    `      case "$-" in *x*) return 1;; esac`,
    `      if shopt -q nocasematch; then return 1; fi`,
    `      local LC_ALL=C __pi_zg_json='' __pi_zg_pattern=${quoteShellArg(simpleLocalConfig)} || return 1`,
    `      if IFS= read -r -d '' -n 4097 __pi_zg_json < "$1"; then return 1; else [ "$?" -eq 1 ] || return 1; fi`,
    `      [[ "$__pi_zg_json" =~ $__pi_zg_pattern ]] || return 1`,
    `      local __rest="$__pi_zg_json" __seen_top="|" __seen_models="|" __k="" __mk=""`,
    `      local __re_open=${quoteShellArg(`^${jsonSpace}[{]${jsonSpace}`)}`,
    `      local __re_top=${quoteShellArg(`^"(version|defaults|models|providers)"${jsonSpace}:${jsonSpace}`)}`,
    `      local __re_sep=${quoteShellArg(`^${jsonSpace},${jsonSpace}`)}`,
    `      local __re_val_v=${quoteShellArg(`^1${jsonSpace}`)}`,
    `      local __re_val_obj=${quoteShellArg(`^[{][^{}]*[}]${jsonSpace}`)}`,
    `      local __re_mopen=${quoteShellArg(`^[{]${jsonSpace}`)}`,
    `      local __re_mentry=${quoteShellArg(`^"(local/[a-zA-Z0-9._/-]+)"${jsonSpace}:${jsonSpace}[{][^{}]*[}]${jsonSpace}`)}`,
    `      local __re_close=${quoteShellArg(`^[}]${jsonSpace}`)}`,
    `      [[ "$__rest" =~ $__re_open ]] || return 1`,
    `      __rest="\${__rest:\${#BASH_REMATCH[0]}}"`,
    `      while [[ "$__rest" =~ $__re_top ]]; do`,
    `        __k="\${BASH_REMATCH[1]}"`,
    `        case "$__seen_top" in *"|$__k|"*) return 1;; esac`,
    `        __seen_top="$__seen_top$__k|"`,
    `        __rest="\${__rest:\${#BASH_REMATCH[0]}}"`,
    `        if [ "$__k" = "version" ]; then`,
    `          [[ "$__rest" =~ $__re_val_v ]] || return 1`,
    `          __rest="\${__rest:\${#BASH_REMATCH[0]}}"`,
    `        elif [ "$__k" = "models" ]; then`,
    `          [[ "$__rest" =~ $__re_mopen ]] || return 1`,
    `          __rest="\${__rest:\${#BASH_REMATCH[0]}}"`,
    `          while [[ "$__rest" =~ $__re_mentry ]]; do`,
    `            __mk="\${BASH_REMATCH[1]}"`,
    `            case "$__seen_models" in *"|$__mk|"*) return 1;; esac`,
    `            __seen_models="$__seen_models$__mk|"`,
    `            __rest="\${__rest:\${#BASH_REMATCH[0]}}"`,
    `            if [[ "$__rest" =~ $__re_sep ]]; then`,
    `              __rest="\${__rest:\${#BASH_REMATCH[0]}}"`,
    `            else`,
    `              break`,
    `            fi`,
    `          done`,
    `          [[ "$__rest" =~ $__re_close ]] || return 1`,
    `          __rest="\${__rest:\${#BASH_REMATCH[0]}}"`,
    `        else`,
    `          [[ "$__rest" =~ $__re_val_obj ]] || return 1`,
    `          __rest="\${__rest:\${#BASH_REMATCH[0]}}"`,
    `        fi`,
    `        if [[ "$__rest" =~ $__re_sep ]]; then`,
    `          __rest="\${__rest:\${#BASH_REMATCH[0]}}"`,
    `        else`,
    `          break`,
    `        fi`,
    `      done`,
    `      [[ "$__rest" =~ $__re_close ]] || return 1`,
    `      [ -z "\${__rest:\${#BASH_REMATCH[0]}}" ] || return 1`,
    `      case "$__seen_top" in *"|version|"*) return 0;; *) return 1;; esac`,
    `    }`,
    `    if [ -L "$__PI_ZG_CONFIG_PATH" ] || { [ -e "$__PI_ZG_CONFIG_PATH" ] && [ ! -f "$__PI_ZG_CONFIG_PATH" ]; }; then`,
    `      __PI_ZG_LOCAL_STATE=unknown`,
    `      __PI_ZG_LOCAL_REASON="Global zvec-grep configuration is not a regular file in the configured shell"`,
    `    elif [ -f "$__PI_ZG_CONFIG_PATH" ] && __pi_zg_simple_local "$__PI_ZG_CONFIG_PATH" 2>/dev/null; then`,
    `      :`,
    `    elif [ -f "$__PI_ZG_CONFIG_PATH" ]; then`,
    `      __PI_ZG_CONFIG_SIZE=$(wc -c < "$__PI_ZG_CONFIG_PATH" 2>/dev/null) || __PI_ZG_CONFIG_SIZE=""`,
    `      if [ -z "$__PI_ZG_CONFIG_SIZE" ]; then`,
    `        __PI_ZG_LOCAL_STATE=unknown`,
    `        __PI_ZG_LOCAL_REASON="Global zvec-grep configuration could not be read in the configured shell"`,
    `      elif [ "$__PI_ZG_CONFIG_SIZE" -gt 2097152 ]; then`,
    `        __PI_ZG_LOCAL_STATE=unknown`,
    `        __PI_ZG_LOCAL_REASON="Global zvec-grep configuration is too large"`,
    ...hostStreamBranch,
    `      else`,
    `        __PI_ZG_NODE_BIN=""`,
    `        if command -v node >/dev/null 2>&1; then __PI_ZG_NODE_BIN=node`,
    `        elif [ -x ${quoteShellArg(process.execPath)} ]; then __PI_ZG_NODE_BIN=${quoteShellArg(process.execPath)}; fi`,
    `        if [ -n "$__PI_ZG_NODE_BIN" ]; then`,
    `          __PI_ZG_CONFIG_RESULT=$("$__PI_ZG_NODE_BIN" -e ${classifier} "$__PI_ZG_CONFIG_PATH" 2>/dev/null) || __PI_ZG_CONFIG_RESULT=""`,
    `          case "$__PI_ZG_CONFIG_RESULT" in`,
    `            local) ;;`,
    `            remote:*) __PI_ZG_LOCAL_STATE=remote; __PI_ZG_LOCAL_REASON="\${__PI_ZG_CONFIG_RESULT#remote:}" ;;`,
    `            unknown:*) __PI_ZG_LOCAL_STATE=unknown; __PI_ZG_LOCAL_REASON="\${__PI_ZG_CONFIG_RESULT#unknown:}" ;;`,
    `            *) __PI_ZG_LOCAL_STATE=unknown; __PI_ZG_LOCAL_REASON="Global zvec-grep configuration could not be inspected in the configured shell" ;;`,
    `          esac`,
    `        else`,
    `          if grep -Eq '"apiKey"[[:space:]]*:[[:space:]]*"[^"]+' "$__PI_ZG_CONFIG_PATH" 2>/dev/null || grep -Eq '"endpoint"[[:space:]]*:[[:space:]]*"[^"]+' "$__PI_ZG_CONFIG_PATH" 2>/dev/null; then`,
    `            __PI_ZG_LOCAL_STATE=remote`,
    `            __PI_ZG_LOCAL_REASON="Remote embedding configuration is stored in global zvec-grep settings"`,
    `          elif grep -Eq '"embedding"[[:space:]]*:[[:space:]]*"[^"]+' "$__PI_ZG_CONFIG_PATH" 2>/dev/null && ! grep -Eq '"embedding"[[:space:]]*:[[:space:]]*"local/' "$__PI_ZG_CONFIG_PATH" 2>/dev/null; then`,
    `            __PI_ZG_LOCAL_STATE=remote`,
    `            __PI_ZG_LOCAL_REASON="Remote embedding default is configured in global zvec-grep settings"`,
    `          else`,
    `            __PI_ZG_LOCAL_STATE=unknown`,
    `            __PI_ZG_LOCAL_REASON="Global zvec-grep configuration could not be inspected in the configured shell"`,
    `          fi`,
    `        fi`,
    `      fi`,
    `    fi`,
    `  fi`,
    `fi`,
    `unset __PI_ZG_EMBEDDING_VALUE __PI_ZG_HOME_VALUE __PI_ZG_CONFIG_PATH __PI_ZG_CONFIG_SIZE __PI_ZG_CONFIG_RESULT __PI_ZG_NODE_BIN`,
  ].join("\n");
}

export function parseLocalOnlyProbe(output: string): LocalOnlyPolicy {
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith(LOCAL_ONLY_BLOCK_PREFIX));
  if (!line) return { kind: "unknown", reason: "Configured shell local-only policy probe returned unexpected output" };
  const payload = line.slice(LOCAL_ONLY_BLOCK_PREFIX.length);
  if (payload === "local") return { kind: "local" };
  if (payload.startsWith("remote:")) return { kind: "remote", reason: payload.slice("remote:".length) };
  if (payload.startsWith("unknown:")) return { kind: "unknown", reason: payload.slice("unknown:".length) };
  return { kind: "unknown", reason: "Configured shell local-only policy probe returned an unexpected result" };
}

const MODEL_CACHE_MULTILINE_FIELD = "MODEL_CACHE_MULTILINE";

/**
 * Shell-builtin proof (no subprocess) that the configured model cache value is a single line, which is the
 * only way a line-parsed probe value can differ from the value the consuming invocation really uses.
 */
export function modelCacheProbeSingleLine(fieldPrefix: string): string {
  const field = `${fieldPrefix}${MODEL_CACHE_MULTILINE_FIELD}=`;
  return [
    `__pi_zg_nl=${quoteShellArg("\n")}`,
    `case "\${ZVEC_GREP_MODEL_CACHE-}" in *"$__pi_zg_nl"*) printf '%s%s\\n' ${quoteShellArg(field)} 1 ;; *) printf '%s%s\\n' ${quoteShellArg(field)} 0 ;; esac`,
  ].join("\n");
}

/**
 * A value the shell could not report as a single line cannot round-trip through a line-based probe, so it
 * must never select a tree: either the consuming invocation uses that exact value or another tree.
 */
export function modelCacheValueRoundTrips(value: string, singleLineField: string | undefined): boolean {
  if (singleLineField === undefined) return false;
  return singleLineField.trim() === "0" && !value.includes("\n");
}

function parseProbeField(output: string, key: string): string | undefined {
  const prefix = `${SHELL_PROBE_FIELD_PREFIX}${key}=`;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith(prefix)) return line.slice(prefix.length);
  }
  return undefined;
}

export async function probeShellPolicy(
  shell: Shell,
  cwd: string,
  signal: AbortSignal,
  checkCoverage = false,
): Promise<ShellPolicyProbe> {
  if (signal.aborted) throw new EngineCancelledError();
  const coverageMarker = checkCoverage ? `__PI_ZG_PWD__=${randomBytes(16).toString("hex")}` : undefined;
  const hostConfigNonce = randomBytes(16).toString("hex");
  const b64Start = `__PI_ZG_CFG_B64_${hostConfigNonce}__`;
  const b64End = `__PI_ZG_CFG_END_${hostConfigNonce}__`;
  const command = [
    ...(coverageMarker ? [
      `cd -P . 2>/dev/null && [ "$PWD" = ${quoteShellArg(cwd)} ] || exit 1`,
      `printf '%s\\n' ${quoteShellArg(coverageMarker)}`,
    ] : []),
    `printf '%s%s\\n' ${quoteShellArg(`${SHELL_PROBE_FIELD_PREFIX}DEV_SANDBOX=`)} "\${DEV_SANDBOX-}"`,
    `if [ -d ${quoteShellArg(DEV_CACHE_ROOT)} ]; then printf '%s%s\\n' ${quoteShellArg(`${SHELL_PROBE_FIELD_PREFIX}DEV_CACHE=`)} "1"; else printf '%s%s\\n' ${quoteShellArg(`${SHELL_PROBE_FIELD_PREFIX}DEV_CACHE=`)} "0"; fi`,
    `printf '%s%s\\n' ${quoteShellArg(`${SHELL_PROBE_FIELD_PREFIX}MODEL_CACHE=`)} "\${ZVEC_GREP_MODEL_CACHE-}"`,
    modelCacheProbeSingleLine(SHELL_PROBE_FIELD_PREFIX),
    localOnlyShellCheck(hostConfigNonce),
    `if [ -n "$__PI_ZG_LOCAL_STATE" ]; then`,
    `  printf '%s%s:%s\\n' ${quoteShellArg(LOCAL_ONLY_BLOCK_PREFIX)} "$__PI_ZG_LOCAL_STATE" "$__PI_ZG_LOCAL_REASON"`,
    `  exit ${LOCAL_ONLY_BLOCK_EXIT}`,
    `fi`,
    `printf '%s%s\\n' ${quoteShellArg(LOCAL_ONLY_BLOCK_PREFIX)} "local"`,
    `exit 0`,
  ].join("\n");
  let output = "";
  let outputCapped = false;
  const maxProbeOutput = 128 * 1024;
  try {
    const result = await shell.exec(command, cwd, {
      onData: (data) => {
        const text = data.toString("utf8");
        if (output.length + text.length <= maxProbeOutput) {
          output += text;
        } else if (output.length < maxProbeOutput) {
          output += text.slice(0, maxProbeOutput - output.length);
          outputCapped = true;
        } else {
          outputCapped = true;
        }
      },
      signal,
      timeout: 5,
    });
    if (signal.aborted) throw new EngineCancelledError();
    if (result.exitCode !== 0 && result.exitCode !== LOCAL_ONLY_BLOCK_EXIT) {
      return { policy: { kind: "unknown", reason: "Configured shell could not evaluate the local-only policy" } };
    }
    let policy = parseLocalOnlyProbe(output);
    if (result.exitCode !== 0 && policy.kind === "local") {
      return { policy: { kind: "unknown", reason: "Configured shell did not confirm the local-only policy" } };
    }
    const startIdx = output.indexOf(b64Start);
    if (policy.kind === "local" && startIdx >= 0) {
      const endIdx = output.indexOf(b64End, startIdx + b64Start.length);
      if (outputCapped || endIdx < 0) {
        policy = { kind: "unknown", reason: "Global zvec-grep configuration could not be inspected in the configured shell" };
      } else {
        const b64Payload = output.slice(startIdx + b64Start.length, endIdx).replace(/\s+/g, "");
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64Payload) || b64Payload.length % 4 !== 0) {
          policy = { kind: "unknown", reason: "Global zvec-grep configuration is invalid" };
        } else {
          const buf = Buffer.from(b64Payload, "base64");
          if (buf.length > HOST_CLASSIFY_MAX_BYTES || buf.includes(0)) {
            policy = { kind: "unknown", reason: "Global zvec-grep configuration is invalid" };
          } else {
            try {
              const decoded = new TextDecoder("utf-8", { fatal: true }).decode(buf);
              policy = classifyLocalOnlyConfigText(decoded);
            } catch {
              policy = { kind: "unknown", reason: "Global zvec-grep configuration is invalid" };
            }
          }
        }
      }
    }
    const probe = coverageMarker ? { policy, covered: output.split(/\r?\n/).includes(coverageMarker) } : { policy };
    if (policy.kind !== "local") return probe;
    const devSandbox = parseProbeField(output, "DEV_SANDBOX");
    const devCache = parseProbeField(output, "DEV_CACHE");
    const modelCache = parseProbeField(output, "MODEL_CACHE");
    if (devSandbox === undefined || devCache === undefined || modelCache === undefined) {
      return probe;
    }
    // A value the shell cannot report as one line would make this line-parsed probe name another tree. Only
    // the inherited value needs that proof; an explicit override comes from this process and wins anyway.
    if (
      shell.runtimeEnv?.["ZVEC_GREP_MODEL_CACHE"] === undefined &&
      !modelCacheValueRoundTrips(modelCache, parseProbeField(output, MODEL_CACHE_MULTILINE_FIELD))
    ) {
      return probe;
    }
    const selection = selectShellModelCachePath(
      devSandbox === "1",
      devCache === "1",
      modelCache,
      shell.runtimeEnv?.["ZVEC_GREP_MODEL_CACHE"],
    );
    return selection.kind === "configured" ? { ...probe, modelCachePath: selection.path } : probe;
  } catch (error) {
    if (signal.aborted) throw new EngineCancelledError();
    if (error instanceof EngineCancelledError) throw error;
    return { policy: { kind: "unknown", reason: "Configured shell context is unavailable for local-only policy evaluation" } };
  }
}

export async function probeLocalOnly(
  shell: Shell,
  cwd: string,
  signal: AbortSignal,
): Promise<LocalOnlyPolicy> {
  return (await probeShellPolicy(shell, cwd, signal)).policy;
}

/**
 * Shared kernel lock on the actual configured model cache directory, taken inside the consuming invocation.
 *
 * Coordination on the cache object itself is what keeps two views of one physical cache (path aliases,
 * different mount namespaces, a cache this process cannot see from its own filesystem) exclusive: the
 * lock belongs to the directory inode, not to a path spelling or to a private per-process artifact.
 * The configured directory is created when missing so the lock exists before native work can populate
 * it; nothing else is created, and an implicit (unconfigured) cache is never locked.
 *
 * Model work never degrades into unlocked use: when the lock cannot be taken the invocation stops
 * before any native work with the fixed model-cache-lock refusal, because a confirmed cleanup in a
 * different shell that can lock would otherwise delete a cache this invocation is using.
 */
function modelCacheUseLockPrelude(runtimeEnv: Record<string, string>): string {
  const explicit = runtimeEnv.ZVEC_GREP_MODEL_CACHE;
  const selection =
    explicit !== undefined
      ? `__pi_zg_model_cache=${quoteShellArg(explicit)}`
      : [
          `if [ "\${DEV_SANDBOX:-}" = "1" ] && [ -d ${quoteShellArg(DEV_CACHE_ROOT)} ]; then`,
          `  __pi_zg_model_cache=${quoteShellArg(DEV_CACHE_MODEL_CACHE_PATH)}`,
          `else`,
          `  __pi_zg_model_cache="\${ZVEC_GREP_MODEL_CACHE-}"`,
          `fi`,
        ].join("\n");
  const refuse = `{ printf '%s%s\\n' ${quoteShellArg(MODEL_CACHE_LOCK_BLOCK_PREFIX)} unavailable >&2; exit ${MODEL_CACHE_LOCK_BLOCK_EXIT}; }`;
  return [
    selection,
    `if [ -n "$__pi_zg_model_cache" ]; then`,
    `  case "$__pi_zg_model_cache" in`,
    `    /*) [ "$__pi_zg_model_cache" != "/" ] || ${refuse} ;;`,
    `    *) ${refuse} ;;`,
    `  esac`,
    // A configured value that traverses to a parent could name an object the shared lock never covered;
    // warm mode already refuses it, so direct mode must refuse it before creating or locking anything.
    `  case "/$__pi_zg_model_cache/" in */../*) ${refuse} ;; esac`,
    `  command -v flock >/dev/null 2>&1 || ${refuse}`,
    `  if [ ! -d "$__pi_zg_model_cache" ]; then mkdir -p "$__pi_zg_model_cache" 2>/dev/null || ${refuse}; fi`,
    `  { exec 9<"$__pi_zg_model_cache"; } 2>/dev/null || ${refuse}`,
    `  flock -s 9 2>/dev/null || ${refuse}`,
    `fi`,
  ].join("\n");
}
function buildCommand(
  binary: string,
  argv: readonly string[],
  runtimeEnv: Record<string, string>,
  startMarker: string,
  endMarker: string,
  root: string,
  streamStdout = false,
  intent: EngineIntent,
): string {
  const invocation = [quoteShellArg(binary), ...argv.map(quoteShellArg)].join(" ");
  const assignments = Object.entries(runtimeEnv)
    .map(([key, value]) => `${key}=${quoteShellArg(value)}`)
    .join(" ");
  const run = assignments ? `${assignments} ${invocation}` : invocation;
  // Select the dev-shell cache inside the configured shell: host env and /dev-cache
  // can differ from the shell execution context (for example WSL shellPath routing).
  const cachePrelude = [
    `if [ "\${DEV_SANDBOX:-}" = "1" ] && [ -d ${quoteShellArg(DEV_CACHE_ROOT)} ]; then`,
    `  export ZVEC_GREP_HOME=${quoteShellArg(DEV_CACHE_STATE_PATH)}`,
    `  export ZVEC_GREP_MODEL_CACHE=${quoteShellArg(DEV_CACHE_MODEL_CACHE_PATH)}`,
    `fi`,
  ].join("\n");
  const localOnlyGuard = [
    localOnlyShellCheck(),
    `if [ -n "$__PI_ZG_LOCAL_STATE" ]; then`,
    `  printf '%s%s:%s\\n' ${quoteShellArg(LOCAL_ONLY_BLOCK_PREFIX)} "$__PI_ZG_LOCAL_STATE" "$__PI_ZG_LOCAL_REASON" >&2`,
    `  exit ${LOCAL_ONLY_BLOCK_EXIT}`,
    `fi`,
  ].join("\n");
  // Earlier probes cannot prove where a wrapper placed this actual command, so the physical working
  // directory is verified first, before any guard, marker, native work or filesystem effect.
  const workingDirectoryGuard = [
    `if ! cd -P . 2>/dev/null; then`,
    `  printf '%s%s\\n' ${quoteShellArg(WORKING_DIRECTORY_BLOCK_PREFIX)} "unresolved" >&2`,
    `  exit ${WORKING_DIRECTORY_BLOCK_EXIT}`,
    `fi`,
    `if [ "$PWD" != ${quoteShellArg(root)} ]; then`,
    `  printf '%s%s\\n' ${quoteShellArg(WORKING_DIRECTORY_BLOCK_PREFIX)} "mismatch" >&2`,
    `  exit ${WORKING_DIRECTORY_BLOCK_EXIT}`,
    `fi`,
  ].join("\n");
  // Only model-consuming work takes the shared model-cache lock; non-model work must neither create
  // nor lock a configured model cache directory and must not require flock.
  const modelCacheUseLock = intent === "model" ? [modelCacheUseLockPrelude(runtimeEnv)] : [];
  // Every status is captured explicitly, so an inherited `set -e` (or ERR trap) from a configured
  // command prefix cannot abort before the frame is complete and cannot swallow or rewrite a real
  // exit code: an expected non-ready status still returns its framed result and genuine failures
  // still report the real status.
  if (streamStdout) {
    return [
      workingDirectoryGuard,
      localOnlyGuard,
      ...modelCacheUseLock,
      cachePrelude,
      `printf '%s' ${quoteShellArg(startMarker)}`,
      `rc=0`,
      `if ${run}; then rc=0; else rc=$?; fi`,
      `printf '%s' ${quoteShellArg(endMarker)}`,
      `exit "$rc"`,
    ].join("\n");
  }
  return [
    workingDirectoryGuard,
    localOnlyGuard,
    ...modelCacheUseLock,
    `rc=0`,
    `if out=$( set -o pipefail 2>/dev/null || exit 1`,
    cachePrelude,
    `  __pi_zg_rc=0`,
    `  if { ${run} | { __pi_zg_c=0; head -c ${MAX_CAPTURE_BYTES + 1} || __pi_zg_c=$?; cat >/dev/null || __pi_zg_c=$?; exit "$__pi_zg_c"; }; }; then __pi_zg_rc=0; else __pi_zg_rc=$?; fi`,
    `  printf x`,
    `  exit "$__pi_zg_rc" ); then rc=0; else rc=$?; fi`,
    `out=\${out%x}`,
    `printf '%s%s%s' ${quoteShellArg(startMarker)} "$out" ${quoteShellArg(endMarker)}`,
    `exit "$rc"`,
  ].join("\n");
}

class OutputSeparator {
  private readonly start: Buffer;
  private readonly end: Buffer;
  private readonly onLine: (line: string) => void;
  private buffer: Buffer = Buffer.alloc(0);
  private searching = true;
  private collecting = false;
  private complete = false;
  private outputChunks: Buffer[] = [];
  private outputStored = 0;
  private outputTotal = 0;
  private stderrChunks: Buffer[] = [];
  private stderrStored = 0;
  private stderrTotal = 0;
  private truncated = false;
  private readonly progressDecoder = new StringDecoder("utf8");
  private lineBuffer = "";

  constructor(start: Buffer, end: Buffer, onLine: (line: string) => void) {
    this.start = start;
    this.end = end;
    this.onLine = onLine;
  }

  feed(chunk: Buffer): void {
    this.feedStdout(chunk);
  }

  feedStdout(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.drain(false);
  }

  feedStderr(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.emitProgressBytes(chunk);
  }

  finish(): void {
    this.drain(true);
    const tail = this.progressDecoder.end();
    if (tail.length > 0) this.appendProgressText(tail);
    if (this.lineBuffer.length > 0) {
      this.emitLine(this.lineBuffer);
      this.lineBuffer = "";
    }
  }

  isComplete(): boolean {
    return this.complete;
  }

  get truncatedState(): boolean {
    return this.truncated;
  }

  outputText(): string {
    return Buffer.concat(this.outputChunks).toString("utf8");
  }

  stderrText(): string {
    return Buffer.concat(this.stderrChunks).toString("utf8");
  }

  private drain(atEnd: boolean): void {
    while (this.buffer.length > 0) {
      if (this.searching) {
        const index = this.buffer.indexOf(this.start);
        if (index >= 0) {
          if (index > 0) this.emitProgressBytes(this.buffer.subarray(0, index));
          this.buffer = this.buffer.subarray(index + this.start.length);
          this.searching = false;
          this.collecting = true;
          continue;
        }
        if (atEnd) {
          this.emitProgressBytes(this.buffer);
          this.buffer = Buffer.alloc(0);
          return;
        }
        const keep = Math.max(0, this.start.length - 1);
        const emitLength = Math.max(0, this.buffer.length - keep);
        if (emitLength > 0) {
          this.emitProgressBytes(this.buffer.subarray(0, emitLength));
          this.buffer = this.buffer.subarray(emitLength);
        }
        return;
      }

      if (this.collecting) {
        const index = this.buffer.indexOf(this.end);
        if (index >= 0) {
          if (index > 0) this.appendOutput(this.buffer.subarray(0, index));
          this.buffer = this.buffer.subarray(index + this.end.length);
          this.collecting = false;
          this.complete = true;
          continue;
        }
        if (atEnd) {
          if (this.buffer.length > 0) this.appendOutput(this.buffer);
          this.buffer = Buffer.alloc(0);
          return;
        }
        const keep = Math.max(0, this.end.length - 1);
        const emitLength = Math.max(0, this.buffer.length - keep);
        if (emitLength > 0) {
          this.appendOutput(this.buffer.subarray(0, emitLength));
          this.buffer = this.buffer.subarray(emitLength);
        }
        return;
      }

      this.emitProgressBytes(this.buffer);
      this.buffer = Buffer.alloc(0);
    }
  }

  private appendOutput(chunk: Buffer): void {
    this.outputTotal += chunk.length;
    if (this.outputStored < MAX_CAPTURE_BYTES) {
      const take = Math.min(chunk.length, MAX_CAPTURE_BYTES - this.outputStored);
      if (take > 0) {
        this.outputChunks.push(Buffer.from(chunk.subarray(0, take)));
        this.outputStored += take;
      }
    }
    if (this.outputTotal > MAX_CAPTURE_BYTES) this.truncated = true;
  }

  private emitProgressBytes(chunk: Buffer): void {
    this.stderrTotal += chunk.length;
    if (this.stderrStored < MAX_CAPTURE_BYTES) {
      const take = Math.min(chunk.length, MAX_CAPTURE_BYTES - this.stderrStored);
      if (take > 0) {
        this.stderrChunks.push(Buffer.from(chunk.subarray(0, take)));
        this.stderrStored += take;
      }
    }
    if (this.stderrTotal > MAX_CAPTURE_BYTES) this.truncated = true;
    const decoded = this.progressDecoder.write(chunk);
    if (decoded.length > 0) this.appendProgressText(decoded);
  }

  private appendProgressText(text: string): void {
    this.lineBuffer += text;
    let newline = this.lineBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = this.lineBuffer.slice(0, newline).replace(/\r$/, "");
      this.lineBuffer = this.lineBuffer.slice(newline + 1);
      if (line.length > 0) this.emitLine(line);
      newline = this.lineBuffer.indexOf("\n");
    }
    if (this.lineBuffer.length > MAX_PROGRESS_LINE_CHARS) {
      const line = this.lineBuffer.slice(0, MAX_PROGRESS_LINE_CHARS);
      this.lineBuffer = this.lineBuffer.slice(MAX_PROGRESS_LINE_CHARS);
      this.emitLine(line);
    }
  }

  private emitLine(line: string): void {
    this.onLine(line);
  }
}

export function makeEngine(shell: Shell, binary: string, options: MakeEngineOptions = {}): Engine {
  assertExecutableBinary(binary);
  const warm: WarmEngineBinding | undefined = options.warmManager
    ? {
        binary,
        warmMode: options.warmMode === true,
        // Only reachable when a warm manager exists: readiness then reuses an already-running
        // compatible worker (the manager never cold-starts for readiness), unless explicitly disabled.
        warmReadiness: options.warmReadiness ?? true,
        manager: options.warmManager,
      }
    : undefined;
  return {
    shell,
    ...(warm !== undefined ? { warm } : {}),
    async run(root, argv, signal, intent, progress) {
      if (signal.aborted) throw new EngineCancelledError();
      const nonce = randomBytes(16).toString("hex");
      const startMarker = `__PI_ZG_STDOUT_${nonce}__`;
      const endMarker = `__PI_ZG_END_${nonce}__`;
      const runtimeEnv = explicitRuntimeEnvironment(shell);
      const command = buildCommand(
        binary,
        argv,
        runtimeEnv,
        startMarker,
        endMarker,
        root,
        shell.execSplit !== undefined,
        intent,
      );
      const separator = new OutputSeparator(
        Buffer.from(startMarker, "utf8"),
        Buffer.from(endMarker, "utf8"),
        progress ?? (() => {}),
      );

      let shellResult: { exitCode: number | null };
      try {
        shellResult = shell.execSplit
          ? await shell.execSplit(command, root, {
              onStdout: (data) => separator.feedStdout(Buffer.isBuffer(data) ? data : Buffer.from(data)),
              onStderr: (data) => separator.feedStderr(Buffer.isBuffer(data) ? data : Buffer.from(data)),
              signal,
            })
          : await shell.exec(command, root, {
              onData: (data) => separator.feed(Buffer.isBuffer(data) ? data : Buffer.from(data)),
              signal,
            });
      } catch (error) {
        if (signal.aborted) throw new EngineCancelledError();
        throw error;
      }

      separator.finish();
      if (!separator.isComplete()) {
        if (signal.aborted) throw new EngineCancelledError();
        if (
          shellResult.exitCode === MODEL_CACHE_LOCK_BLOCK_EXIT &&
          separator.stderrText().includes(MODEL_CACHE_LOCK_BLOCK_PREFIX)
        ) {
          throw new EngineModelCacheLockError();
        }
        if (
          shellResult.exitCode === WORKING_DIRECTORY_BLOCK_EXIT &&
          separator.stderrText().includes(WORKING_DIRECTORY_BLOCK_PREFIX)
        ) {
          throw new EngineWorkingDirectoryError();
        }
        if (
          shellResult.exitCode === LOCAL_ONLY_BLOCK_EXIT &&
          separator.stderrText().includes(LOCAL_ONLY_BLOCK_PREFIX)
        ) {
          const policy = parseLocalOnlyProbe(separator.stderrText());
          const reason = policy.kind === "local" ? "local-only policy blocked execution" : policy.reason;
          const prefix =
            policy.kind === "remote"
              ? "Local-only policy blocked zvec-grep because remote embedding is configured in the configured shell"
              : "Local-only policy could not verify the configured shell";
          throw new LocalOnlyPolicyError(`${prefix}: ${reason}`);
        }
        throw new EngineProtocolError(
          `zvec-grep did not return a framed result (exit ${String(shellResult.exitCode)}). Diagnostics: ${
            separator.stderrText().trim() || "(none)"
          }`,
        );
      }

      return {
        exitCode: shellResult.exitCode ?? 1,
        output: separator.outputText(),
        stderr: separator.stderrText(),
        truncated: separator.truncatedState,
      };
    },
  };
}
