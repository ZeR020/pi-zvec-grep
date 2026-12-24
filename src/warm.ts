import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants } from "node:fs";
import { createServer, Socket } from "node:net";
import { getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
import {
  DEV_CACHE_MODEL_CACHE_PATH,
  DEV_CACHE_ROOT,
  EngineCancelledError,
  EngineError,
  EngineModelCacheLockError,
  EngineProtocolError,
  EngineWorkingDirectoryError,
  killProcessTree,
  LOCAL_ONLY_BLOCK_EXIT,
  LOCAL_ONLY_BLOCK_PREFIX,
  LocalOnlyPolicyError,
  localOnlyShellCheck,
  MAX_CAPTURE_BYTES,
  MODEL_CACHE_LOCK_BLOCK_EXIT,
  MODEL_CACHE_LOCK_BLOCK_PREFIX,
  parseLocalOnlyProbe,
  quoteShellArg,
  shellEnvironment,
  WORKING_DIRECTORY_BLOCK_EXIT,
  WORKING_DIRECTORY_BLOCK_PREFIX,
  type EngineIntent,
  type RunResult,
} from "./engine.ts";

export const WARM_IDLE_TIMEOUT_MS = 300_000;
const WARM_STARTUP_TIMEOUT_MS = 12_000;
const WARM_STOP_GRACE_MS = 2_500;
const WARM_TERM_GRACE_MS = 1_000;

const startingWarmChildren = new Set<number>();
let warmExitHookInstalled = false;

function signalProcessTree(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    killProcessTree(pid);
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited.
    }
  }
}

function trackStartingWarmChild(pid: number | undefined): void {
  if (pid === undefined) return;
  startingWarmChildren.add(pid);
  if (!warmExitHookInstalled) {
    warmExitHookInstalled = true;
    process.once("exit", () => {
      for (const activePid of startingWarmChildren) signalProcessTree(activePid, "SIGTERM");
    });
  }
}

function untrackStartingWarmChild(pid: number | undefined): void {
  if (pid !== undefined) startingWarmChildren.delete(pid);
}

async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const onExit = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.removeListener("exit", onExit);
      resolve(false);
    }, timeoutMs);
    timer.unref();
    child.once("exit", onExit);
  });
}

async function terminateChildGracefully(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return;
  signalProcessTree(child.pid, "SIGTERM");
  const exitedAfterTerm = await waitForChildExit(child, WARM_TERM_GRACE_MS);
  if (!exitedAfterTerm && child.exitCode === null && child.signalCode === null) {
    killProcessTree(child.pid);
    await waitForChildExit(child, WARM_TERM_GRACE_MS);
  }
}

export type EngineOperation = "indexed-read" | "indexed-readiness" | "exact" | "status" | "index-write";

export interface WarmConfigKey {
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
}

export interface WarmClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface WarmWorker {
  readonly id: string;
  readonly listen?: string;
  readonly pid?: number;
  run(
    argv: readonly string[],
    signal: AbortSignal,
    intent: EngineIntent,
  ): Promise<RunResult>;
  stop(): Promise<void>;
  isAlive(): boolean;
}

export interface WarmRunParams {
  readonly warmMode: boolean;
  readonly operation: EngineOperation;
  readonly config: WarmConfigKey;
  readonly argv: readonly string[];
  readonly signal: AbortSignal;
  readonly intent: EngineIntent;
  readonly direct: () => Promise<RunResult>;
}

export interface WarmRunOutcome {
  readonly result: RunResult;
  readonly transport: "warm" | "direct" | "direct-fallback";
  readonly leaseId?: string;
}

export interface WarmStats {
  readonly activeWorkers: number;
  readonly warmHits: number;
  readonly directFallbacks: number;
}

export class WarmUnavailableError extends EngineError {
  readonly code = "ZG_WARM_UNAVAILABLE" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WarmUnavailableError";
  }
}

export class WarmAuthError extends EngineError {
  readonly code = "ZG_WARM_AUTH" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WarmAuthError";
  }
}

const DEFAULT_CLOCK: WarmClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    if (typeof handle.unref === "function") handle.unref();
    return handle;
  },
  clearTimeout: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

function canonicalRuntimeEnv(env: Readonly<Record<string, string>> | undefined): Record<string, string> {
  if (!env) return {};
  const entries = Object.entries(env)
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  return Object.fromEntries(entries);
}

export function warmCompatibilityKey(config: WarmConfigKey): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        root: config.root,
        binary: config.binary,
        shellPath: config.shellPath ?? null,
        commandPrefix: config.commandPrefix ?? null,
        runtimeEnv: canonicalRuntimeEnv(config.runtimeEnv),
        modelCachePath: config.modelCachePath ?? null,
        model: config.model,
        graph: config.graph,
        scanIdentity: config.scanIdentity,
        storageGeneration: config.storageGeneration,
        manifestRevision: config.manifestRevision,
      }),
    )
    .digest("hex");
}

function isWarmEligibleOperation(operation: EngineOperation): boolean {
  return operation === "indexed-read" || operation === "indexed-readiness";
}

function isFailClosedError(error: unknown): boolean {
  return (
    error instanceof EngineCancelledError ||
    error instanceof LocalOnlyPolicyError ||
    error instanceof EngineWorkingDirectoryError ||
    error instanceof EngineModelCacheLockError ||
    error instanceof WarmAuthError
  );
}

function isPolicyOrAuthTeardownError(error: unknown): boolean {
  return (
    error instanceof LocalOnlyPolicyError ||
    error instanceof EngineWorkingDirectoryError ||
    error instanceof EngineModelCacheLockError ||
    error instanceof WarmAuthError
  );
}

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const server = createServer();
    server.once("error", rejectPort);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => rejectPort(new WarmUnavailableError("Unable to allocate ephemeral loopback port")));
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

// Requires Bash 4+ (`declare -A __job_pids=()`). Non-Bash configured shells (such as dash/zsh)
// fail startup cleanly and fall back to direct mode through the configured shell.
function buildWarmHostScript(
  binary: string,
  root: string,
  port: number,
  nonce: string,
  explicitModelCache: string | undefined,
): string {
  const readyTag = `__PI_ZG_WARM_READY_${nonce}__`;
  const frameTag = `__PI_ZG_WARM_FRAME_${nonce}__`;
  const cacheSelection =
    explicitModelCache !== undefined
      ? `__pi_zg_model_cache=${quoteShellArg(explicitModelCache)}`
      : [
          `if [ "\${DEV_SANDBOX:-}" = "1" ] && [ -d ${quoteShellArg(DEV_CACHE_ROOT)} ]; then`,
          `  __pi_zg_model_cache=${quoteShellArg(DEV_CACHE_MODEL_CACHE_PATH)}`,
          `else`,
          `  __pi_zg_model_cache="\${ZVEC_GREP_MODEL_CACHE-}"`,
          `fi`,
        ].join("\n");

  const startupLocalCheck = localOnlyShellCheck();
  const requestLocalCheck = localOnlyShellCheck();

  return [
    `set +e`,
    `umask 077`,
    `if ! cd -P . 2>/dev/null; then`,
    `  printf '%s%s\\n' ${quoteShellArg(WORKING_DIRECTORY_BLOCK_PREFIX)} "unresolved" >&2`,
    `  exit ${WORKING_DIRECTORY_BLOCK_EXIT}`,
    `fi`,
    `if [ "$PWD" != ${quoteShellArg(root)} ]; then`,
    `  printf '%s%s\\n' ${quoteShellArg(WORKING_DIRECTORY_BLOCK_PREFIX)} "mismatch" >&2`,
    `  exit ${WORKING_DIRECTORY_BLOCK_EXIT}`,
    `fi`,
    startupLocalCheck,
    `if [ -n "$__PI_ZG_LOCAL_STATE" ]; then`,
    `  printf '%s%s:%s\\n' ${quoteShellArg(LOCAL_ONLY_BLOCK_PREFIX)} "$__PI_ZG_LOCAL_STATE" "$__PI_ZG_LOCAL_REASON" >&2`,
    `  exit ${LOCAL_ONLY_BLOCK_EXIT}`,
    `fi`,
    cacheSelection,
    `if [ -n "$__pi_zg_model_cache" ]; then export ZVEC_GREP_MODEL_CACHE="$__pi_zg_model_cache"; else unset ZVEC_GREP_MODEL_CACHE; fi`,
    `__tmp=""`,
    `__server_pid=""`,
    `__model_lock_held=0`,
    `__model_fd_open=0`,
    `declare -A __job_pids=()`,
    `__running_job() {`,
    `  [ -n "$1" ] || return 1`,
    `  local pid`,
    `  for pid in $(jobs -pr); do [ "$pid" != "$1" ] || return 0; done`,
    `  return 1`,
    `}`,
    `__pi_zg_cleanup() {`,
    `  trap '' INT TERM HUP`,
    `  local __jp`,
    `  for __jp in "\${__job_pids[@]}"; do`,
    `    __running_job "$__jp" && kill -TERM "$__jp" 2>/dev/null || true`,
    `  done`,
    `  if __running_job "$__server_pid"; then`,
    `    kill -TERM "$__server_pid" 2>/dev/null || true`,
    `    local __i=0`,
    `    while [ "$__i" -lt 40 ] && __running_job "$__server_pid"; do`,
    `      sleep 0.05`,
    `      __i=$((__i + 1))`,
    `    done`,
    `    if __running_job "$__server_pid"; then`,
    `      kill -KILL "$__server_pid" 2>/dev/null || true`,
    `    fi`,
    `    wait "$__server_pid" 2>/dev/null || true`,
    `  fi`,
    `  wait 2>/dev/null || true`,
    `  if [ -n "$__tmp" ]; then rm -rf "$__tmp" 2>/dev/null || true; fi`,
    `}`,
    `trap '__pi_zg_cleanup' EXIT`,
    `trap 'exit 143' INT TERM HUP`,
    `IFS=' ' read -r __init_cmd __init_token || exit 1`,
    `[ "$__init_cmd" = "INIT" ] && [ -n "$__init_token" ] || exit 1`,
    `__tmp=$(mktemp -d "\${TMPDIR:-/tmp}/pi-zg-warm-XXXXXX") || exit 1`,
    `chmod 700 "$__tmp" 2>/dev/null || true`,
    `mkdir -p "$__tmp/zg-home" || exit 1`,
    `chmod 700 "$__tmp/zg-home" 2>/dev/null || true`,
    `: > "$__tmp/io.lockfile" || exit 1`,
    `chmod 600 "$__tmp/io.lockfile" 2>/dev/null || true`,
    `printf '%s\\n' "$__init_token" > "$__tmp/server.token"`,
    `chmod 600 "$__tmp/server.token" 2>/dev/null || true`,
    `unset __init_token __init_cmd`,
    `export NO_COLOR=1`,
    `export ZVEC_GREP_HOME="$__tmp/zg-home"`,
    `export ZVEC_GREP_SERVER_TOKEN_FILE="$__tmp/server.token"`,
    `__zg_bin=${quoteShellArg(binary)}`,
    `__listen="127.0.0.1:${port}"`,
    `"$__zg_bin" --server run --listen "$__listen" --token-file "$__tmp/server.token" >/dev/null 2>"$__tmp/server.err" &`,
    `__server_pid=$!`,
    `__lock_path="$__tmp/zg-home/daemon/instance.lock"`,
    `__ready=0`,
    `__tries=0`,
    `while [ "$__tries" -lt 250 ]; do`,
    `  if ! kill -0 "$__server_pid" 2>/dev/null; then`,
    `    cat "$__tmp/server.err" >&2 2>/dev/null || true`,
    `    exit 1`,
    `  fi`,
    `  if [ -f "$__lock_path" ]; then`,
    `    __lock_txt=$(cat "$__lock_path" 2>/dev/null || true)`,
    `    if printf '%s' "$__lock_txt" | grep -Eq '"ready"[[:space:]]*:[[:space:]]*true' && printf '%s' "$__lock_txt" | grep -Eq "\\"listen\\"[[:space:]]*:[[:space:]]*\\"$__listen\\"" && printf '%s' "$__lock_txt" | grep -Eq "\\"pid\\"[[:space:]]*:[[:space:]]*$__server_pid([^0-9]|$)"; then`,
    `      if "$__zg_bin" --status "$PWD" --mode server --color never >/dev/null 2>&1; then`,
    `        __ready=1`,
    `        break`,
    `      fi`,
    `    fi`,
    `  fi`,
    `  sleep 0.04`,
    `  __tries=$((__tries + 1))`,
    `done`,
    `if [ "$__ready" -ne 1 ]; then`,
    `  cat "$__tmp/server.err" >&2 2>/dev/null || true`,
    `  exit 1`,
    `fi`,
    `__emit_frame() {`,
    `  local __rid="$1" __kind="$2" __rc="$3" __outf="$4" __errf="$5"`,
    `  local __olen=0 __elen=0`,
    `  if [ -n "$__outf" ] && [ -f "$__outf" ]; then __olen=$(wc -c < "$__outf" | tr -d '[:space:]'); fi`,
    `  if [ -n "$__errf" ] && [ -f "$__errf" ]; then __elen=$(wc -c < "$__errf" | tr -d '[:space:]'); fi`,
    `  (`,
    `    __io_lock_held=0`,
    `    if command -v flock >/dev/null 2>&1; then`,
    `      flock -x 8`,
    `    else`,
    `      trap '[ "$__io_lock_held" -eq 1 ] && rm -f "$__tmp/io.lock" 2>/dev/null || true' EXIT`,
    `      trap 'exit 143' TERM INT`,
    `      while ! ( set -C; : > "$__tmp/io.lock" ) 2>/dev/null; do sleep 0.005; done`,
    `      __io_lock_held=1`,
    `    fi`,
    `    printf '%s %s %s %s %s %s\\n' ${quoteShellArg(frameTag)} "$__rid" "$__kind" "$__rc" "$__olen" "$__elen"`,
    `    if [ "$__olen" -gt 0 ]; then cat "$__outf"; fi`,
    `    if [ "$__elen" -gt 0 ]; then cat "$__errf"; fi`,
    `    printf '\\n'`,
    `    if [ "$__io_lock_held" -eq 1 ]; then`,
    `      rm -f "$__tmp/io.lock" 2>/dev/null || true`,
    `      __io_lock_held=0`,
    `    fi`,
    `  ) 8>>"$__tmp/io.lockfile"`,
    `}`,
    `printf '%s %s %s\\n' ${quoteShellArg(readyTag)} "${port}" "$__server_pid"`,
    `while IFS=' ' read -r __cmd __rid __intent __argc; do`,
    `  if [ "$__cmd" = "SHUTDOWN" ]; then break; fi`,
    `  if [ "$__cmd" = "DONE" ]; then unset '__job_pids[$__rid]'; continue; fi`,
    `  if [ "$__cmd" = "CANCEL" ]; then`,
    `    __jp="\${__job_pids[$__rid]-}"`,
    `    if __running_job "$__jp"; then`,
    `      kill -TERM "$__jp" 2>/dev/null || true`,
    `    fi`,
    `    unset '__job_pids[$__rid]'`,
    `    continue`,
    `  fi`,
    `  if [ "$__cmd" != "RUN" ]; then continue; fi`,
    `  __args=()`,
    `  __ai=0`,
    `  while [ "$__ai" -lt "$__argc" ]; do`,
    `    IFS= read -r __arg_b64 || break 2`,
    `    __arg_val=$(printf '%s' "$__arg_b64" | base64 -d 2>/dev/null; printf x)`,
    `    __args+=("\${__arg_val%x}")`,
    `    __ai=$((__ai + 1))`,
    `  done`,
    `  if ! kill -0 "$__server_pid" 2>/dev/null; then`,
    `    __emit_frame "$__rid" "DEAD" 1 "" ""`,
    `    break`,
    `  fi`,
    `  __need_flock=0`,
    `  if [ "$__intent" = "model" ] && [ "$__model_lock_held" -eq 0 ] && [ -n "$__pi_zg_model_cache" ]; then`,
    `    __lock_ok=1`,
    `    case "$__pi_zg_model_cache" in`,
    `      /*) [ "$__pi_zg_model_cache" != "/" ] || __lock_ok=0 ;;`,
    `      *) __lock_ok=0 ;;`,
    `    esac`,
    `    case "/$__pi_zg_model_cache/" in`,
    `      */../*) __lock_ok=0 ;;`,
    `    esac`,
    `    if [ "$__lock_ok" -eq 1 ]; then command -v flock >/dev/null 2>&1 || __lock_ok=0; fi`,
    `    if [ "$__lock_ok" -eq 1 ] && [ ! -d "$__pi_zg_model_cache" ]; then mkdir -p "$__pi_zg_model_cache" 2>/dev/null || __lock_ok=0; fi`,
    `    if [ "$__lock_ok" -eq 1 ] && [ "$__model_fd_open" -eq 0 ]; then`,
    `      if { exec 9<"$__pi_zg_model_cache"; } 2>/dev/null; then __model_fd_open=1; else __lock_ok=0; fi`,
    `    fi`,
    `    if [ "$__lock_ok" -ne 1 ]; then`,
    `      __emit_frame "$__rid" "MODEL_LOCK" ${MODEL_CACHE_LOCK_BLOCK_EXIT} "" ""`,
    `      continue`,
    `    fi`,
    `    if flock -s -n 9 2>/dev/null; then`,
    `      __model_lock_held=1`,
    `    else`,
    `      __need_flock=1`,
    `    fi`,
    `  fi`,
    `  (`,
    `    __child_zg=""`,
    `    trap '[ -n "$__child_zg" ] && kill -KILL "$__child_zg" 2>/dev/null || true; rm -f "$__tmp/req-$__rid.out" "$__tmp/req-$__rid.err" "$__tmp/req-$__rid.out.raw" "$__tmp/req-$__rid.err.raw" 2>/dev/null || true; exit 143' TERM INT`,
    `    if [ "$__need_flock" -eq 1 ]; then`,
    `      flock -s 9 2>/dev/null &`,
    `      __child_zg=$!`,
    `      wait "$__child_zg"`,
    `      __flock_rc=$?`,
    `      __child_zg=""`,
    `      if [ "$__flock_rc" -ne 0 ]; then`,
    `        __emit_frame "$__rid" "MODEL_LOCK" ${MODEL_CACHE_LOCK_BLOCK_EXIT} "" ""`,
    `        exit 0`,
    `      fi`,
    `    fi`,
    `    if ! cd -P . 2>/dev/null || [ "$PWD" != ${quoteShellArg(root)} ]; then`,
    `      __emit_frame "$__rid" "CWD" ${WORKING_DIRECTORY_BLOCK_EXIT} "" ""`,
    `      exit 0`,
    `    fi`,
    `    ${requestLocalCheck}`,
    `    if [ -n "$__PI_ZG_LOCAL_STATE" ]; then`,
    `      printf '%s%s:%s\\n' ${quoteShellArg(LOCAL_ONLY_BLOCK_PREFIX)} "$__PI_ZG_LOCAL_STATE" "$__PI_ZG_LOCAL_REASON" > "$__tmp/req-$__rid.err"`,
    `      __emit_frame "$__rid" "LOCAL_ONLY" ${LOCAL_ONLY_BLOCK_EXIT} "" "$__tmp/req-$__rid.err"`,
    `      rm -f "$__tmp/req-$__rid.err" 2>/dev/null || true`,
    `      exit 0`,
    `    fi`,
    `    __outf="$__tmp/req-$__rid.out"`,
    `    __errf="$__tmp/req-$__rid.err"`,
    `    "$__zg_bin" "\${__args[@]}" --mode server >"$__outf.raw" 2>"$__errf.raw" &`,
    `    __child_zg=$!`,
    `    wait "$__child_zg"`,
    `    __rc=$?`,
    `    __child_zg=""`,
    `    head -c ${MAX_CAPTURE_BYTES + 1} "$__outf.raw" > "$__outf" 2>/dev/null || true`,
    `    head -c ${MAX_CAPTURE_BYTES + 1} "$__errf.raw" > "$__errf" 2>/dev/null || true`,
    `    rm -f "$__outf.raw" "$__errf.raw" 2>/dev/null || true`,
    `    __emit_frame "$__rid" "OK" "$__rc" "$__outf" "$__errf"`,
    `    rm -f "$__outf" "$__errf" 2>/dev/null || true`,
    `  ) &`,
    `  __job_pids[$__rid]=$!`,
    `done`,
    `exit 0`,
  ].join("\n");
}

interface PendingWarmRequest {
  readonly resolve: (result: RunResult) => void;
  readonly reject: (error: Error) => void;
  readonly cleanupAbort: () => void;
}

class ConfiguredShellWarmWorker implements WarmWorker {
  readonly id: string;
  readonly listen: string;
  readonly pid: number | undefined;
  private readonly child: ChildProcess;
  private readonly framePrefix: Buffer;
  private readonly pending = new Map<string, PendingWarmRequest>();
  private nextRequestId = 1;
  private alive = true;
  private stopping: Promise<void> | undefined;
  private buffer: Buffer = Buffer.alloc(0);

  constructor(
    id: string,
    listen: string,
    pid: number | undefined,
    child: ChildProcess,
    nonce: string,
    initialTail: Buffer,
  ) {
    this.id = id;
    this.listen = listen;
    this.pid = pid;
    this.child = child;
    this.framePrefix = Buffer.from(`__PI_ZG_WARM_FRAME_${nonce}__ `, "utf8");
    this.child.stdout?.on("data", (chunk: Buffer) => this.onStdout(chunk));
    this.child.once("exit", () => this.onClosed());
    this.child.once("error", () => this.onClosed());
    this.setReferenced(false);
    if (initialTail.length > 0) this.onStdout(initialTail);
  }

  // Only active work should keep Pi alive. On owner exit the control pipe
  // closes, so the shell can reap its children and remove its private files.
  private setReferenced(active: boolean): void {
    const method = active ? "ref" : "unref";
    this.child[method]();
    for (const stream of [this.child.stdin, this.child.stdout, this.child.stderr]) {
      if (stream instanceof Socket) stream[method]();
    }
  }

  private finishRequest(reqId: string): void {
    this.pending.delete(reqId);
    if (!this.pending.size && this.alive) this.setReferenced(false);
  }

  isAlive(): boolean {
    return this.alive && this.child.exitCode === null && this.child.signalCode === null;
  }

  async run(
    argv: readonly string[],
    signal: AbortSignal,
    intent: EngineIntent,
  ): Promise<RunResult> {
    if (signal.aborted) throw new EngineCancelledError();
    if (!this.isAlive() || !this.child.stdin || this.child.stdin.destroyed) {
      throw new WarmUnavailableError("Owned warm server is no longer running");
    }
    const reqId = `r${this.nextRequestId++}`;
    return new Promise<RunResult>((resolve, reject) => {
      const onAbort = (): void => {
        const entry = this.pending.get(reqId);
        if (!entry) return;
        this.finishRequest(reqId);
        entry.cleanupAbort();
        try {
          if (this.child.stdin && !this.child.stdin.destroyed) {
            this.child.stdin.write(`CANCEL ${reqId}\n`);
          }
        } catch {
          // Best-effort cancellation frame.
        }
        reject(new EngineCancelledError());
      };
      const cleanupAbort = (): void => {
        signal.removeEventListener("abort", onAbort);
      };
      signal.addEventListener("abort", onAbort, { once: true });
      if (!this.pending.size) this.setReferenced(true);
      this.pending.set(reqId, { resolve, reject, cleanupAbort });
      const lines = [
        `RUN ${reqId} ${intent} ${argv.length}`,
        ...argv.map((arg) => Buffer.from(arg, "utf8").toString("base64")),
      ];
      try {
        this.child.stdin!.write(`${lines.join("\n")}\n`);
      } catch (error) {
        this.finishRequest(reqId);
        cleanupAbort();
        reject(new WarmUnavailableError("Failed to dispatch request to owned warm server", { cause: error }));
      }
    });
  }

  async stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = this.doStop();
    return this.stopping;
  }

  private async doStop(): Promise<void> {
    this.alive = false;
    this.setReferenced(true);
    this.failPending(new WarmUnavailableError("Owned warm server stopped"));
    if (this.child.exitCode !== null || this.child.signalCode !== null) {
      return;
    }
    try {
      if (this.child.stdin && !this.child.stdin.destroyed) {
        this.child.stdin.end("SHUTDOWN\n");
      }
    } catch {
      // Fall through to signal fallback.
    }
    const exited = await waitForChildExit(this.child, WARM_STOP_GRACE_MS);
    if (!exited) {
      await terminateChildGracefully(this.child);
    }
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
  }

  private onClosed(): void {
    this.alive = false;
    this.failPending(new WarmUnavailableError("Owned warm server exited unexpectedly"));
  }

  private failPending(error: Error): void {
    for (const [reqId, entry] of this.pending) {
      this.finishRequest(reqId);
      entry.cleanupAbort();
      entry.reject(error);
    }
  }

  private onStdout(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    for (;;) {
      const start = this.buffer.indexOf(this.framePrefix);
      if (start < 0) {
        const keep = Math.max(0, this.framePrefix.length - 1);
        if (this.buffer.length > keep) {
          this.buffer = this.buffer.subarray(this.buffer.length - keep);
        }
        return;
      }
      if (start > 0) this.buffer = this.buffer.subarray(start);
      const headerEnd = this.buffer.indexOf(0x0a);
      if (headerEnd < 0) return;
      const header = this.buffer.subarray(this.framePrefix.length, headerEnd).toString("utf8").trim();
      const parts = header.split(" ");
      if (parts.length !== 5) {
        this.buffer = this.buffer.subarray(headerEnd + 1);
        continue;
      }
      const [reqId, kind, rcStr, outLenStr, errLenStr] = parts as [string, string, string, string, string];
      const rc = Number(rcStr);
      const outLen = Number(outLenStr);
      const errLen = Number(errLenStr);
      if (!Number.isInteger(outLen) || !Number.isInteger(errLen) || outLen < 0 || errLen < 0) {
        this.buffer = this.buffer.subarray(headerEnd + 1);
        continue;
      }
      const totalNeeded = headerEnd + 1 + outLen + errLen + 1;
      if (this.buffer.length < totalNeeded) return;
      const outBuf = this.buffer.subarray(headerEnd + 1, headerEnd + 1 + outLen);
      const errBuf = this.buffer.subarray(headerEnd + 1 + outLen, headerEnd + 1 + outLen + errLen);
      this.buffer = this.buffer.subarray(totalNeeded);
      this.dispatchFrame(reqId, kind, rc, outBuf, errBuf);
    }
  }

  private dispatchFrame(reqId: string, kind: string, rc: number, outBuf: Buffer, errBuf: Buffer): void {
    const entry = this.pending.get(reqId);
    if (!entry) return;
    this.finishRequest(reqId);
    entry.cleanupAbort();
    // Forget the request PID before the owner can send SHUTDOWN.
    if (this.child.stdin?.writable) this.child.stdin.write(`DONE ${reqId}\n`);

    if (kind === "DEAD") {
      this.alive = false;
      entry.reject(new WarmUnavailableError("Owned warm daemon exited"));
      return;
    }
    if (kind === "CWD") {
      entry.reject(new EngineWorkingDirectoryError());
      return;
    }
    if (kind === "MODEL_LOCK") {
      entry.reject(new EngineModelCacheLockError());
      return;
    }
    if (kind === "LOCAL_ONLY") {
      const errText = errBuf.toString("utf8");
      const policy = parseLocalOnlyProbe(errText);
      const reason = policy.kind === "local" ? "local-only policy blocked execution" : policy.reason;
      const prefix =
        policy.kind === "remote"
          ? "Local-only policy blocked zvec-grep because remote embedding is configured in the configured shell"
          : "Local-only policy could not verify the configured shell";
      entry.reject(new LocalOnlyPolicyError(`${prefix}: ${reason}`));
      return;
    }
    if (kind !== "OK") {
      entry.reject(new WarmUnavailableError(`Unexpected warm frame kind: ${kind}`));
      return;
    }

    const outTruncated = outBuf.length > MAX_CAPTURE_BYTES;
    const errTruncated = errBuf.length > MAX_CAPTURE_BYTES;
    const output = (outTruncated ? outBuf.subarray(0, MAX_CAPTURE_BYTES) : outBuf).toString("utf8");
    const stderr = (errTruncated ? errBuf.subarray(0, MAX_CAPTURE_BYTES) : errBuf).toString("utf8");

    if (rc !== 0 && /HTTP 401 Unauthorized|unauthorized/i.test(stderr)) {
      entry.reject(new WarmAuthError("Owned warm server rejected authentication"));
      return;
    }
    if (
      rc !== 0 &&
      /resident daemon is not ready|connection refused|failed to connect|broken pipe|unexpected eof/i.test(stderr)
    ) {
      entry.reject(new WarmUnavailableError("Owned warm server transport unavailable"));
      return;
    }

    entry.resolve({
      exitCode: Number.isInteger(rc) ? rc : 1,
      output,
      stderr,
      truncated: outTruncated || errTruncated,
    });
  }
}

export async function spawnConfiguredShellWarmWorker(
  config: WarmConfigKey,
  signal: AbortSignal,
): Promise<WarmWorker> {
  if (signal.aborted) throw new EngineCancelledError();
  const shellConfig = getShellConfig(config.shellPath);
  const transport = shellConfig.commandTransport ?? "argv";
  if (transport === "stdin") {
    throw new WarmUnavailableError("Configured shell uses stdin command transport; warm mode falls back to direct");
  }
  try {
    accessSync(config.root, constants.F_OK);
  } catch {
    throw new EngineWorkingDirectoryError();
  }

  let port: number;
  try {
    port = await allocateLoopbackPort();
  } catch (error) {
    throw new WarmUnavailableError("Unable to allocate loopback port for warm server", { cause: error });
  }
  if (signal.aborted) throw new EngineCancelledError();

  const nonce = randomBytes(16).toString("hex");
  const token = randomBytes(32).toString("hex");
  const script = buildWarmHostScript(
    config.binary,
    config.root,
    port,
    nonce,
    config.runtimeEnv?.ZVEC_GREP_MODEL_CACHE,
  );
  const fullCommand = config.commandPrefix ? `${config.commandPrefix}\n${script}` : script;
  const baseEnv = shellEnvironment();
  const env: NodeJS.ProcessEnv =
    transport === "env" ? { ...baseEnv, [SHELL_COMMAND_ENV_VAR]: fullCommand } : { ...baseEnv };
  if (config.runtimeEnv) {
    for (const [key, value] of Object.entries(config.runtimeEnv)) {
      if (key === "ZVEC_GREP_MODEL_CACHE" || key === "NO_COLOR") env[key] = value;
    }
  }

  const child = spawn(
    shellConfig.shell,
    transport === "argv" ? [...shellConfig.args, fullCommand] : shellConfig.args,
    {
      cwd: config.root,
      detached: process.platform !== "win32",
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  trackStartingWarmChild(child.pid);
  child.stdin?.on("error", () => {});

  const readyPrefix = Buffer.from(`__PI_ZG_WARM_READY_${nonce}__ `, "utf8");
  let stdoutBuf: Buffer = Buffer.alloc(0);
  let stderrText = "";

  const killOnFailure = async (): Promise<void> => {
    try {
      child.stdin?.destroy();
    } catch {}
    await terminateChildGracefully(child);
    untrackStartingWarmChild(child.pid);
    child.stdout?.destroy();
    child.stderr?.destroy();
  };

  try {
    child.stdin?.write(`INIT ${token}\n`);
  } catch (error) {
    await killOnFailure();
    throw new WarmUnavailableError("Unable to initialize owned warm server", { cause: error });
  }

  return await new Promise<WarmWorker>((resolveWorker, rejectWorker) => {
    let settled = false;
    const finishError = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      void killOnFailure().finally(() => rejectWorker(error));
    };
    const onStdout = (chunk: Buffer): void => {
      stdoutBuf = stdoutBuf.length === 0 ? chunk : Buffer.concat([stdoutBuf, chunk]);
      const idx = stdoutBuf.indexOf(readyPrefix);
      if (idx < 0) return;
      const lineEnd = stdoutBuf.indexOf(0x0a, idx);
      if (lineEnd < 0) return;
      const info = stdoutBuf.subarray(idx + readyPrefix.length, lineEnd).toString("utf8").trim();
      const [reportedPortStr, serverPidStr] = info.split(" ");
      const reportedPort = Number(reportedPortStr);
      const serverPid = Number(serverPidStr);
      if (reportedPort !== port || !Number.isInteger(serverPid) || serverPid <= 0) {
        finishError(new WarmUnavailableError("Owned warm server reported invalid readiness identity"));
        return;
      }
      const tail = stdoutBuf.subarray(lineEnd + 1);
      settled = true;
      cleanupListeners();
      untrackStartingWarmChild(child.pid);
      const id = `warm-${config.root}-${nonce.slice(0, 12)}`;
      resolveWorker(new ConfiguredShellWarmWorker(id, `127.0.0.1:${port}`, serverPid, child, nonce, tail));
    };
    const onStderr = (chunk: Buffer): void => {
      if (stderrText.length < 16 * 1024) stderrText += chunk.toString("utf8");
    };
    const onExit = (code: number | null): void => {
      if (code === WORKING_DIRECTORY_BLOCK_EXIT && stderrText.includes(WORKING_DIRECTORY_BLOCK_PREFIX)) {
        finishError(new EngineWorkingDirectoryError());
        return;
      }
      if (code === LOCAL_ONLY_BLOCK_EXIT && stderrText.includes(LOCAL_ONLY_BLOCK_PREFIX)) {
        const policy = parseLocalOnlyProbe(stderrText);
        const reason = policy.kind === "local" ? "local-only policy blocked execution" : policy.reason;
        const prefix =
          policy.kind === "remote"
            ? "Local-only policy blocked zvec-grep because remote embedding is configured in the configured shell"
            : "Local-only policy could not verify the configured shell";
        finishError(new LocalOnlyPolicyError(`${prefix}: ${reason}`));
        return;
      }
      if (code === MODEL_CACHE_LOCK_BLOCK_EXIT && stderrText.includes(MODEL_CACHE_LOCK_BLOCK_PREFIX)) {
        finishError(new EngineModelCacheLockError());
        return;
      }
      finishError(new WarmUnavailableError(`Owned warm server exited before becoming ready (exit ${String(code)})`));
    };
    const onError = (error: Error): void => {
      finishError(new WarmUnavailableError(`Owned warm server failed to start: ${error.message}`, { cause: error }));
    };
    const onAbort = (): void => {
      finishError(new EngineCancelledError());
    };
    const timer = setTimeout(() => {
      finishError(new WarmUnavailableError("Timed out waiting for owned warm server readiness"));
    }, WARM_STARTUP_TIMEOUT_MS);
    timer.unref();
    const cleanupListeners = (): void => {
      clearTimeout(timer);
      child.stdout?.removeListener("data", onStdout);
      child.stderr?.removeListener("data", onStderr);
      child.removeListener("exit", onExit);
      child.removeListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("exit", onExit);
    child.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

interface PoolEntry {
  readonly key: string;
  readonly root: string;
  readonly modelCachePath: string | undefined;
  worker?: WarmWorker;
  starting?: Promise<WarmWorker>;
  startController?: AbortController;
  stopPromise?: Promise<void>;
  activeLeases: number;
  idleTimer?: unknown;
  retired: boolean;
  /** Opened as soon as a retired entry can still be running, so teardown stays observable. */
  drainRecord?: DrainingEntry;
}

interface DrainingEntry {
  readonly key: string;
  readonly root: string;
  readonly modelCachePath: string | undefined;
  readonly done: Promise<void>;
  /** The pooled entry whose teardown this record tracks; a retired in-use entry is only visible through it. */
  readonly entry: PoolEntry;
  /** Removes this record and settles `done`; idempotent. */
  readonly finish: () => void;
}

export interface WarmManagerOptions {
  readonly clock?: WarmClock;
  readonly idleTimeoutMs?: number;
  readonly startWorker?: (config: WarmConfigKey, signal: AbortSignal) => Promise<WarmWorker>;
}

export class WarmManager {
  private readonly clock: WarmClock;
  private readonly idleTimeoutMs: number;
  private readonly startWorker: (config: WarmConfigKey, signal: AbortSignal) => Promise<WarmWorker>;
  private readonly entries = new Map<string, PoolEntry>();
  private readonly draining = new Set<DrainingEntry>();
  private warmHits = 0;
  private directFallbacks = 0;

  constructor(options: WarmManagerOptions = {}) {
    this.clock = options.clock ?? DEFAULT_CLOCK;
    this.idleTimeoutMs = options.idleTimeoutMs ?? WARM_IDLE_TIMEOUT_MS;
    this.startWorker = options.startWorker ?? spawnConfiguredShellWarmWorker;
  }

  stats(): WarmStats {
    let activeWorkers = 0;
    for (const entry of this.entries.values()) {
      if (!entry.retired && (entry.worker?.isAlive() || entry.starting)) activeWorkers += 1;
    }
    // Retired entries that still serve requests (or are still starting) left `entries` but are not gone.
    for (const record of this.draining) {
      const entry = record.entry;
      if (entry.retired && (entry.worker?.isAlive() === true || entry.starting !== undefined)) activeWorkers += 1;
    }
    return {
      activeWorkers,
      warmHits: this.warmHits,
      directFallbacks: this.directFallbacks,
    };
  }

  async run(params: WarmRunParams): Promise<WarmRunOutcome> {
    if (params.signal.aborted) throw new EngineCancelledError();

    // Writes never enter warm mode and invalidate any existing warm server for this root.
    if (params.operation === "index-write") {
      await this.invalidateRoot(params.config.root);
      const result = await params.direct();
      return { result, transport: "direct" };
    }

    // Exact, standalone status, or disabled warmMode stay strictly direct with zero server starts.
    if (!params.warmMode || !isWarmEligibleOperation(params.operation)) {
      if (!params.warmMode) {
        await this.disable(params.config.root);
      }
      const result = await params.direct();
      return { result, transport: "direct" };
    }

    const key = warmCompatibilityKey(params.config);
    // Any existing entry for the same root with a different compatibility key (e.g. manifestRevision,
    // storageGeneration, model, graph, scanIdentity, cache, or shell config changed) cannot survive,
    // and replacement callers wait until draining teardown completes before starting a new server.
    await this.retireMismatchedForRoot(params.config.root, key, params.signal);

    // Never cold-start a warm server solely for readiness checks: only reuse an already-running
    // compatible worker; otherwise keep readiness direct.
    const allowStart = params.operation !== "indexed-readiness";

    let entry: PoolEntry | undefined;
    let worker: WarmWorker;
    try {
      const acquired = await this.acquire(key, params.config, params.signal, allowStart);
      if (!acquired) {
        const result = await params.direct();
        return { result, transport: "direct" };
      }
      entry = acquired.entry;
      worker = acquired.worker;
    } catch (error) {
      if (isFailClosedError(error)) {
        if (isPolicyOrAuthTeardownError(error)) await this.invalidateRoot(params.config.root);
        throw error;
      }
      if (error instanceof WarmUnavailableError || error instanceof EngineProtocolError) {
        this.directFallbacks += 1;
        const result = await params.direct();
        return { result, transport: "direct-fallback" };
      }
      throw error;
    }

    let leaseReturned = false;
    try {
      const result = await worker.run(params.argv, params.signal, params.intent);
      this.warmHits += 1;
      return { result, transport: "warm", leaseId: worker.id };
    } catch (error) {
      if (isFailClosedError(error)) {
        if (isPolicyOrAuthTeardownError(error)) {
          this.retireEntry(entry);
        }
        throw error;
      }
      // Genuine mid-flight unavailability (for example server died) retires this worker and falls back
      // once to direct mode for read-only indexed reads / readiness only.
      this.retireEntry(entry);
      this.directFallbacks += 1;
      // Hand the lease back before the direct fallback: the retired server must be free to shut down now
      // instead of lingering for the whole direct run, and a fallback that re-enters this manager must never
      // end up waiting on this call's own lease.
      leaseReturned = true;
      this.release(entry);
      const result = await params.direct();
      return { result, transport: "direct-fallback" };
    } finally {
      if (!leaseReturned) this.release(entry);
    }
  }

  async disable(root?: string): Promise<void> {
    const targets = [...this.entries.values()].filter((entry) => root === undefined || entry.root === root);
    await Promise.all(targets.map((entry) => this.retireAndStopIfIdle(entry)));
    await this.awaitDraining((item) => root === undefined || item.root === root);
  }

  async invalidateRoot(root: string, options: { readonly onlyIfIdle?: boolean } = {}): Promise<void> {
    const targets = [...this.entries.values()].filter((entry) => entry.root === root);
    await Promise.all(
      targets.map((entry) => {
        if (options.onlyIfIdle && entry.activeLeases > 0) return Promise.resolve();
        return this.retireAndStopIfIdle(entry);
      }),
    );
    await this.awaitDraining((item) => item.root === root, undefined, {
      skipLeased: options.onlyIfIdle === true,
    });
  }

  async invalidateModelCache(cachePath: string, options: { readonly onlyIfIdle?: boolean } = {}): Promise<void> {
    const targets = [...this.entries.values()].filter((entry) => entry.modelCachePath === cachePath);
    await Promise.all(
      targets.map((entry) => {
        if (options.onlyIfIdle && entry.activeLeases > 0) return Promise.resolve();
        return this.retireAndStopIfIdle(entry);
      }),
    );
    await this.awaitDraining((item) => item.modelCachePath === cachePath, undefined, {
      skipLeased: options.onlyIfIdle === true,
    });
  }

  async disposeAll(): Promise<void> {
    const targets = [...this.entries.values()];
    this.entries.clear();
    // Retirement deliberately leaves in-use entries alive; disposal ends them now instead of waiting for
    // leases that may never drain, and only then awaits every teardown.
    const retained = [...this.draining].map((record) => record.entry);
    await Promise.all([...targets, ...retained].map((entry) => this.stopEntry(entry)));
    await this.awaitDraining();
  }

  private clearIdleTimer(entry: PoolEntry): void {
    if (entry.idleTimer !== undefined) {
      this.clock.clearTimeout(entry.idleTimer);
      entry.idleTimer = undefined;
    }
  }

  private retireEntry(entry: PoolEntry): void {
    entry.retired = true;
    this.clearIdleTimer(entry);
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key);
    }
    // A retired entry that still has leases, a starting server or a live worker leaves `entries` but must
    // stay observable until its teardown finishes: invalidation, disable, replacement, disposal and stats
    // all judge "no warm server remains" from these records, and nothing else would ever see it.
    if (!entry.stopPromise && (entry.activeLeases > 0 || entry.starting !== undefined || entry.worker !== undefined)) {
      this.beginDrain(entry);
    }
  }

  private beginDrain(entry: PoolEntry): DrainingEntry {
    const existing = entry.drainRecord;
    if (existing) return existing;
    let resolveDone!: () => void;
    let finished = false;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const record: DrainingEntry = {
      key: entry.key,
      root: entry.root,
      modelCachePath: entry.modelCachePath,
      entry,
      done,
      finish: () => {
        if (finished) return;
        finished = true;
        this.draining.delete(record);
        entry.drainRecord = undefined;
        resolveDone();
      },
    };
    entry.drainRecord = record;
    this.draining.add(record);
    return record;
  }

  private stopEntry(entry: PoolEntry): Promise<void> {
    if (entry.stopPromise) return entry.stopPromise;
    this.retireEntry(entry);
    entry.startController?.abort();
    // Retirement may already have opened this record for an in-use entry; reuse it so every waiter observes
    // exactly one teardown.
    const record = this.beginDrain(entry);
    entry.stopPromise = record.done;
    void (async () => {
      try {
        if (entry.starting) {
          try {
            const started = await entry.starting;
            entry.worker = started;
          } catch {
            // Startup aborted or failed.
          }
        }
        if (entry.worker) {
          try {
            await entry.worker.stop();
          } catch {
            // Best-effort worker stop.
          }
        }
      } finally {
        record.finish();
      }
    })();
    return entry.stopPromise;
  }

  private async awaitDraining(
    predicate?: (entry: DrainingEntry) => boolean,
    signal?: AbortSignal,
    options: { readonly skipLeased?: boolean } = {},
  ): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw new EngineCancelledError();
      // Retirement keeps an in-use entry alive by design, so an "only if idle" invalidation must neither
      // stop it nor wait for requests other callers still legitimately run through it.
      const matching = [...this.draining].filter(
        (item) => (!predicate || predicate(item)) && (!options.skipLeased || item.entry.activeLeases === 0),
      );
      if (matching.length === 0) return;
      const allDone = Promise.all(matching.map((item) => item.done)).then(() => {});
      if (!signal) {
        await allDone;
        continue;
      }
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(new EngineCancelledError());
          return;
        }
        const onAbort = (): void => reject(new EngineCancelledError());
        signal.addEventListener("abort", onAbort, { once: true });
        allDone.then(
          () => {
            signal.removeEventListener("abort", onAbort);
            resolve();
          },
          (error) => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
    }
  }

  private async retireAndStopIfIdle(entry: PoolEntry): Promise<void> {
    this.retireEntry(entry);
    if (entry.activeLeases === 0) {
      await this.stopEntry(entry);
    }
  }

  private async retireMismatchedForRoot(root: string, keepKey: string, signal?: AbortSignal): Promise<void> {
    const stale = [...this.entries.values()].filter((entry) => entry.root === root && entry.key !== keepKey);
    const stopPromises = stale.map((entry) => this.retireAndStopIfIdle(entry));
    if (stopPromises.length > 0) {
      void Promise.all(stopPromises);
    }
    await this.awaitDraining((item) => item.root === root, signal);
  }

  private async acquire(
    key: string,
    config: WarmConfigKey,
    signal: AbortSignal,
    allowStart: boolean,
  ): Promise<{ readonly entry: PoolEntry; readonly worker: WarmWorker } | undefined> {
    let entry = this.entries.get(key);
    if (entry && (entry.retired || (entry.worker !== undefined && !entry.worker.isAlive()))) {
      if (entry.activeLeases === 0) void this.stopEntry(entry);
      else this.retireEntry(entry);
      entry = undefined;
    }
    if (!allowStart) {
      if (!entry || !entry.worker || !entry.worker.isAlive()) return undefined;
      this.clearIdleTimer(entry);
      entry.activeLeases += 1;
      return { entry, worker: entry.worker };
    }
    if (!entry) {
      entry = {
        key,
        root: config.root,
        modelCachePath: config.modelCachePath ?? config.runtimeEnv?.ZVEC_GREP_MODEL_CACHE,
        activeLeases: 0,
        retired: false,
      };
      this.entries.set(key, entry);
    }

    this.clearIdleTimer(entry);
    entry.activeLeases += 1;

    try {
      if (entry.worker && entry.worker.isAlive()) {
        return { entry, worker: entry.worker };
      }
      if (!entry.starting) {
        const startController = new AbortController();
        const ownedEntry = entry;
        ownedEntry.startController = startController;
        ownedEntry.starting = this.startWorker(config, startController.signal)
          .then((worker) => {
            ownedEntry.worker = worker;
            ownedEntry.starting = undefined;
            ownedEntry.startController = undefined;
            if (ownedEntry.retired && ownedEntry.activeLeases === 0) {
              void this.stopEntry(ownedEntry);
            }
            return worker;
          })
          .catch((error) => {
            ownedEntry.starting = undefined;
            ownedEntry.startController = undefined;
            this.retireEntry(ownedEntry);
            throw error;
          });
      }

      const worker = await new Promise<WarmWorker>((resolve, reject) => {
        if (signal.aborted) {
          reject(new EngineCancelledError());
          return;
        }
        const onAbort = (): void => reject(new EngineCancelledError());
        signal.addEventListener("abort", onAbort, { once: true });
        entry!.starting!.then(
          (started) => {
            signal.removeEventListener("abort", onAbort);
            resolve(started);
          },
          (error) => {
            signal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });

      if (signal.aborted) throw new EngineCancelledError();
      if (!worker.isAlive()) {
        this.retireEntry(entry);
        throw new WarmUnavailableError("Owned warm server exited immediately after startup");
      }
      return { entry, worker };
    } catch (error) {
      this.release(entry);
      throw error;
    }
  }

  private release(entry: PoolEntry): void {
    entry.activeLeases = Math.max(0, entry.activeLeases - 1);
    if (entry.activeLeases > 0) return;
    if (entry.retired || (entry.worker && !entry.worker.isAlive())) {
      void this.stopEntry(entry);
      return;
    }
    if (!entry.worker) {
      // The last waiter cancelled during startup: abort startup immediately and
      // track the drain so invalidation, cleanup, and replacement wait for teardown.
      void this.stopEntry(entry);
      return;
    }
    this.clearIdleTimer(entry);
    entry.idleTimer = this.clock.setTimeout(() => {
      entry.idleTimer = undefined;
      if (entry.activeLeases > 0) return;
      void this.stopEntry(entry);
    }, this.idleTimeoutMs);
  }
}

export const defaultWarmManager = new WarmManager();
