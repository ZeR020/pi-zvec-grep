import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { hasIndexLockDatabase, withIndexLock, withIndexReadLock } from "./coordination.ts";
import {
  EngineCancelledError,
  EngineProtocolError,
  probeShellPolicy,
  type Engine,
  type LocalOnlyPolicy,
  type ShellPolicyProbe,
  type RunResult,
} from "./engine.ts";
import { inspect, type CompatibleLocalSnapshot, type IndexState } from "./inspect.ts";
import type { Project } from "./project.ts";
import {
  compileScope,
  gitExcludeHasManagedEntry,
  type Scope,
} from "./scope.ts";
import { loadSettings, type Settings } from "./settings.ts";
import { withModelCacheReadLock } from "./storage.ts";

export interface Generation {
  /** Canonical physical root the ready index belongs to. */
  readonly root: string;
  /** Verified local embedding model reference stored in the index. */
  readonly model: string;
  /** Verified graph indexing setting of the ready generation. */
  readonly graph: boolean;
  /** Approved scope revision this generation was validated against. */
  readonly scopeFingerprint: string;
  /** Manifest scan identity of the ready generation. */
  readonly scanIdentity: string;
  /** Native storage generation UUID of the ready index bytes. */
  readonly storageGeneration: string;
  /** Hash of the verified manifest bytes this generation was validated against. */
  readonly manifestRevision: string;
}

export class IndexBlockedError extends Error {
  readonly code = "ZG_INDEX_BLOCKED" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IndexBlockedError";
  }
}

export class IndexStaleError extends Error {
  readonly code = "ZG_INDEX_STALE" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IndexStaleError";
  }
}

export class IndexBuildError extends Error {
  readonly code = "ZG_INDEX_FAILED" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "IndexBuildError";
  }
}

export type IndexMode = "auto" | "refresh" | "rebuild";

const GIT_EXCLUDE_BODY = String.raw`root=$(pwd -P) || exit 20
[ -d "$root" ] || exit 20
git_entry="$root/.git"
[ -L "$git_entry" ] && exit 11
if [ -d "$git_entry" ]; then
  common="$git_entry"
elif [ -f "$git_entry" ]; then
  line=$(sed -n '1p' "$git_entry" 2>/dev/null) || exit 11
  line=$(printf '%s' "$line" | tr -d '\r')
  [ -n "$line" ] || exit 11
  [ "$(sed -n '2,$p' "$git_entry" 2>/dev/null | grep -cve '^[[:space:]]*$')" = "0" ] || exit 11
  case "$line" in
    gitdir:*) ;;
    *) exit 11 ;;
  esac
  redirect=$(printf '%s' "$line" | sed -e 's/^gitdir:[[:space:]]*//' -e 's/[[:space:]]*$//')
  [ -n "$redirect" ] || exit 11
  case "$redirect" in
    *$'\r'*) exit 11 ;;
    /*) target="$redirect" ;;
    *) target="$root/$redirect" ;;
  esac
  [ -L "$target" ] && exit 11
  [ -d "$target" ] || exit 11
  phys=$(cd "$target" 2>/dev/null && pwd -P) || exit 11
  lex=$(cd -L "$target" 2>/dev/null && pwd -L) || exit 11
  [ -n "$phys" ] && [ "$phys" = "$lex" ] || exit 11
  parent_phys=$(dirname "$phys")
  [ "$(basename "$parent_phys")" = "worktrees" ] || exit 11
  [ -L "$phys/gitdir" ] && exit 11
  [ -f "$phys/gitdir" ] || exit 11
  backlink=$(sed -n '1p' "$phys/gitdir" 2>/dev/null) || exit 11
  backlink=$(printf '%s' "$backlink" | tr -d '\r')
  [ -n "$backlink" ] || exit 11
  [ "$(sed -n '2,$p' "$phys/gitdir" 2>/dev/null | grep -cve '^[[:space:]]*$')" = "0" ] || exit 11
  case "$backlink" in
    /*) ;;
    *) backlink="$target/$backlink" ;;
  esac
  bdir=$(dirname "$backlink")
  bbase=$(basename "$backlink")
  bphys=$(cd "$bdir" 2>/dev/null && pwd -P) || exit 11
  [ "$bphys/$bbase" = "$root/.git" ] || exit 11
  [ -L "$phys/commondir" ] && exit 11
  [ -f "$phys/commondir" ] || exit 11
  common_rel=$(sed -n '1p' "$phys/commondir" 2>/dev/null) || exit 11
  common_rel=$(printf '%s' "$common_rel" | tr -d '\r')
  [ -n "$common_rel" ] || exit 11
  [ "$(sed -n '2,$p' "$phys/commondir" 2>/dev/null | grep -cve '^[[:space:]]*$')" = "0" ] || exit 11
  case "$common_rel" in
    /*) common_target="$common_rel" ;;
    *) common_target="$phys/$common_rel" ;;
  esac
  [ -L "$common_target" ] && exit 11
  [ -d "$common_target" ] || exit 11
  cphys=$(cd "$common_target" 2>/dev/null && pwd -P) || exit 11
  clex=$(cd -L "$common_target" 2>/dev/null && pwd -L) || exit 11
  [ -n "$cphys" ] && [ "$cphys" = "$clex" ] || exit 11
  [ "$parent_phys" = "$cphys/worktrees" ] || exit 11
  common="$cphys"
else
  [ -e "$git_entry" ] && exit 11
  exit 20
fi
info="$common/info"
[ -L "$info" ] && exit 11
[ -e "$info" ] && [ ! -d "$info" ] && exit 11
exclude="$info/exclude"
[ -L "$exclude" ] && exit 11
[ -e "$exclude" ] && [ ! -f "$exclude" ] && exit 11
if [ -f "$exclude" ] && grep -qxE '[[:space:]]*/\.zvec-grep/[[:space:]]*' "$exclude" 2>/dev/null; then exit 0; fi
mkdir -p "$info" 2>/dev/null || exit 13
[ -L "$info" ] && exit 11
[ -e "$info" ] && [ ! -d "$info" ] && exit 11
[ -L "$exclude" ] && exit 11
[ -e "$exclude" ] && [ ! -f "$exclude" ] && exit 11
if [ -f "$exclude" ] && [ -s "$exclude" ]; then
  if [ -n "$(tail -c 1 "$exclude")" ]; then
    printf '\n' >> "$exclude" 2>/dev/null || exit 10
  fi
fi
printf '/.zvec-grep/\n' >> "$exclude" 2>/dev/null || exit 10
exit 0`;

/** Exit status used when the configured shell is not executing in the authorized physical root. */
export const GIT_EXCLUDE_UNAUTHORIZED_ROOT_EXIT = 21;

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Fixed Git `info/exclude` update script that first proves it runs in the authorized physical root.
 *
 * A configured shell wrapper or command prefix can move the actual invocation into another checkout
 * while earlier probes still succeed, so the script itself verifies the physical working directory
 * before it inspects or writes any Git metadata.
 */
export function gitExcludeScript(root: string): string {
  const header = "# pi-zg local git info/exclude update";
  if (!isAbsolute(root) || /[\u0000-\u001f\u007f]/.test(root)) {
    // Fail closed: a malformed authorized root can never be verified inside the shell.
    return `${header}\nexit ${GIT_EXCLUDE_UNAUTHORIZED_ROOT_EXIT}`;
  }
  return [
    header,
    `__pi_zg_root=$(pwd -P) || exit 20`,
    `[ "$__pi_zg_root" = ${shellQuote(root)} ] || exit ${GIT_EXCLUDE_UNAUTHORIZED_ROOT_EXIT}`,
    GIT_EXCLUDE_BODY,
  ].join("\n");
}
const NOTICE_SHELL_UNAVAILABLE =
  "Notice: configured shell is unavailable for local Git info/exclude; add /.zvec-grep/ locally if needed (tracked files were not changed).";
const NOTICE_EXCLUDE_READ_ONLY =
  "Notice: local Git info/exclude is read-only; add /.zvec-grep/ locally to keep the index out of git status (tracked files were not changed).";
const NOTICE_EXCLUDE_UNSAFE =
  "Notice: local Git info/exclude is not a safe regular file; add /.zvec-grep/ locally if needed (tracked files were not changed).";
const NOTICE_EXCLUDE_UNRESOLVED =
  "Notice: configured shell could not resolve local Git info/exclude; add /.zvec-grep/ locally if needed (tracked files were not changed).";
const NOTICE_EXCLUDE_WRONG_DIRECTORY =
  "Notice: configured shell did not run in the authorized project directory; local Git info/exclude was not changed (tracked files were not changed).";
const NOTICE_REBUILD_COVERAGE =
  "Rebuilding workspace index to apply native scan/model/graph settings; coverage will change";
const NOTICE_SCAN_COVERAGE =
  "Updating workspace index scan rules to native default file selection; coverage will change";
const GIT_EXCLUDE_FAILED_NOTICE =
  /^Notice: could not update local Git info\/exclude via configured shell \(exit \d+\); tracked files were not changed\.$/;
const TRUSTED_INDEX_NOTICES: ReadonlySet<string> = new Set([
  NOTICE_SHELL_UNAVAILABLE,
  NOTICE_EXCLUDE_READ_ONLY,
  NOTICE_EXCLUDE_UNSAFE,
  NOTICE_EXCLUDE_UNRESOLVED,
  NOTICE_EXCLUDE_WRONG_DIRECTORY,
  NOTICE_REBUILD_COVERAGE,
  NOTICE_SCAN_COVERAGE,
]);

/** Returns only fixed, extension-generated actionable notices safe to show to the model/UI. */
export function trustedIndexNotice(line: string): string | undefined {
  if (TRUSTED_INDEX_NOTICES.has(line) || GIT_EXCLUDE_FAILED_NOTICE.test(line)) return line;
  return undefined;
}

interface ExpectedScan {
  readonly globs: readonly { readonly pattern: string; readonly caseInsensitive: boolean }[];
  readonly includedFormats: readonly string[];
  readonly excludedFormats: readonly string[];
  readonly includeHidden: boolean;
  readonly followSymlinks: boolean;
  readonly maxDepth: number | null;
  readonly maxFileSizeBytes: number | null;
  readonly useDefaultIgnores: boolean;
  readonly ignoreFiles: readonly { readonly location: "workspace" | "external"; readonly path: string }[];
  readonly nestedGit: boolean;
}

interface StatusDiagnostics {
  readonly state: string;
}

type CompatibleLocalState = Extract<IndexState, { kind: "compatible-local" }>;

function sameSettings(left: Settings, right: Settings): boolean {
  return left.graph === right.graph && left.embeddingModel === right.embeddingModel;
}

const NATIVE_DEFAULT_SCAN: ExpectedScan = Object.freeze({
  globs: Object.freeze([]),
  includedFormats: Object.freeze([]),
  excludedFormats: Object.freeze([]),
  includeHidden: false,
  followSymlinks: false,
  maxDepth: null,
  maxFileSizeBytes: null,
  useDefaultIgnores: true,
  ignoreFiles: Object.freeze([]),
  nestedGit: true,
});

function expectedScanForScope(_scope: Scope): ExpectedScan {
  return NATIVE_DEFAULT_SCAN;
}

function scanIdentity(scan: ExpectedScan): string {
  return createHash("sha256").update(JSON.stringify(scan)).digest("hex");
}

function blockedMessage(state: IndexState): string | undefined {
  if (state.kind === "remote" || state.kind === "incompatible" || state.kind === "unknown") {
    return `Workspace index is ${state.kind}: ${state.reason}`;
  }
  return undefined;
}

function assertNotBlocked(state: IndexState): void {
  const message = blockedMessage(state);
  if (message) throw new IndexBlockedError(message);
}

function assertSignal(signal: AbortSignal): void {
  if (signal.aborted) throw new EngineCancelledError();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStatusDiagnostics(result: RunResult): StatusDiagnostics {
  const line = result.stderr
    .split(/\r?\n/)
    .find((candidate) => candidate.startsWith("Status diagnostics: "));
  if (!line) throw new EngineProtocolError("zvec-grep status did not return diagnostics");
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice("Status diagnostics: ".length));
  } catch (error) {
    throw new EngineProtocolError("zvec-grep status diagnostics were not valid JSON", { cause: error });
  }
  if (
    !isPlainObject(parsed) ||
    typeof parsed.state !== "string" ||
    !isPlainObject(parsed.info) ||
    !isPlainObject(parsed.info.status)
  ) {
    throw new EngineProtocolError("zvec-grep status diagnostics had an unexpected shape");
  }
  if (parsed.state === "ready" && result.exitCode !== 0) {
    throw new EngineProtocolError("zvec-grep reported a ready index with a failing exit status");
  }
  if (parsed.state !== "ready" && result.exitCode === 0) {
    throw new EngineProtocolError("zvec-grep reported a non-ready index with a zero exit status");
  }
  return { state: parsed.state };
}

async function statusCheck(
  engine: Engine,
  root: string,
  signal: AbortSignal,
  warmContext?: {
    readonly state: CompatibleLocalState;
    readonly modelCachePath: string | undefined;
    readonly warmMode: boolean;
  },
): Promise<StatusDiagnostics> {
  const baseArgv = ["--status", root, "--debug", "--check-ready", "--color", "never"];
  const direct = () =>
    engine.run(
      root,
      ["--status", root, "--debug", "--check-ready", "--mode", "direct", "--color", "never"],
      signal,
      "non-model",
    );
  // Readiness may only reuse an already-running compatible warm worker (warmReadiness). The warm
  // manager never cold-starts for readiness, and policy, lock and freshness failures stay fail-closed.
  const result =
    warmContext !== undefined && engine.warm !== undefined && engine.warm.warmReadiness === true
      ? (
          await engine.warm.manager.run({
            warmMode: warmContext.warmMode && engine.warm.warmMode,
            operation: "indexed-readiness",
            config: {
              root,
              binary: engine.warm.binary,
              ...(engine.shell?.shellPath !== undefined ? { shellPath: engine.shell.shellPath } : {}),
              ...(engine.shell?.commandPrefix !== undefined ? { commandPrefix: engine.shell.commandPrefix } : {}),
              ...(engine.shell?.runtimeEnv !== undefined ? { runtimeEnv: engine.shell.runtimeEnv } : {}),
              ...(warmContext.modelCachePath !== undefined ? { modelCachePath: warmContext.modelCachePath } : {}),
              model: warmContext.state.model,
              graph: warmContext.state.graph,
              scanIdentity: warmContext.state.scanIdentity,
              storageGeneration: warmContext.state.storageGeneration,
              manifestRevision: warmContext.state.manifestRevision,
            },
            argv: baseArgv,
            signal,
            intent: "non-model",
            direct,
          })
        ).result
      : await direct();
  assertSignal(signal);
  if (result.truncated) throw new EngineProtocolError("zvec-grep status output was truncated");
  return parseStatusDiagnostics(result);
}

async function runIndexCommand(
  engine: Engine,
  root: string,
  argv: readonly string[],
  signal: AbortSignal,
): Promise<RunResult> {
  // Raw engine progress/stderr can contain source text, excluded paths or secrets;
  // only fixed extension notices are exposed through the progress callback.
  const result = await engine.run(root, argv, signal, "model");
  assertSignal(signal);
  if (result.truncated) throw new EngineProtocolError("zvec-grep index output was truncated");
  if (result.exitCode !== 0) {
    const action = argv.includes("--rebuild") ? "rebuild" : "update";
    throw new IndexBuildError(`Workspace index ${action} failed (exit ${result.exitCode}); no stale results were returned.`);
  }
  return result;
}

/**
 * Ensures the managed `/.zvec-grep/` entry exists in local Git `info/exclude`, through the configured
 * shell only.
 *
 * Runs before a persistent scope artifact is written when no index maintenance already covered it.
 * Reads stay local and read-only; the fixed script verifies the authorized physical root and never
 * touches tracked ignores. Any non-zero status becomes one fixed notice.
 */
export async function ensureScopeGitExclude(
  engine: Engine,
  root: string,
  isGitCheckout: boolean,
  signal: AbortSignal,
  onNotice: (notice: string) => void,
): Promise<void> {
  if (!isGitCheckout) return;
  if (gitExcludeHasManagedEntry(root)) return;
  const shell = engine.shell;
  if (!shell) {
    onNotice(NOTICE_SHELL_UNAVAILABLE);
    return;
  }
  let exitCode: number | null;
  try {
    const result = await shell.exec(gitExcludeScript(root), root, {
      onData: () => {},
      signal,
      timeout: 10,
    });
    assertSignal(signal);
    exitCode = result.exitCode;
  } catch {
    assertSignal(signal);
    onNotice(NOTICE_SHELL_UNAVAILABLE);
    return;
  }
  if (exitCode === 0) return;
  if (exitCode === GIT_EXCLUDE_UNAUTHORIZED_ROOT_EXIT) {
    onNotice(NOTICE_EXCLUDE_WRONG_DIRECTORY);
    return;
  }
  if (exitCode === 10 || exitCode === 13) {
    onNotice(NOTICE_EXCLUDE_READ_ONLY);
    return;
  }
  if (exitCode === 11) {
    onNotice(NOTICE_EXCLUDE_UNSAFE);
    return;
  }
  if (exitCode === 20) {
    onNotice(NOTICE_EXCLUDE_UNRESOLVED);
    return;
  }
  onNotice(
    `Notice: could not update local Git info/exclude via configured shell (exit ${String(exitCode)}); tracked files were not changed.`,
  );
}

async function ensureGitExclude(
  engine: Engine,
  project: Project,
  signal: AbortSignal,
  progress: (line: string) => void,
): Promise<void> {
  await ensureScopeGitExclude(engine, project.root, project.isGitCheckout, signal, progress);
}
async function validateFreshScope(
  project: Project,
  settings: Settings,
  scope: Scope,
): Promise<void> {
  const currentSettings = await loadSettings(project);
  if (!sameSettings(currentSettings, settings)) {
    throw new IndexStaleError("Project settings changed while waiting for the index; retry with current settings");
  }
  const currentScope = await compileScope(project.root);
  if (currentScope.fingerprint !== scope.fingerprint) {
    throw new IndexStaleError("Approved project scope changed while waiting for the index; retry with the current scope");
  }
}

function assertGenerationReady(
  state: IndexState,
  expectedScanIdentity: string,
  expectedGraph: boolean,
  expectedModel: string | undefined,
): CompatibleLocalState {
  assertNotBlocked(state);
  if (state.kind !== "compatible-local") {
    throw new IndexStaleError("Workspace index is not ready after indexing");
  }
  if (state.scanIdentity !== expectedScanIdentity) {
    throw new IndexStaleError("Workspace index scan rules do not match the approved project scope");
  }
  if (state.graph !== expectedGraph) {
    throw new IndexStaleError("Workspace index graph setting does not match approved settings");
  }
  if (expectedModel !== undefined && state.model !== expectedModel) {
    throw new IndexStaleError(`Workspace index model ${state.model} does not match approved model ${expectedModel}`);
  }
  if (!state.model.startsWith("local/")) {
    throw new IndexBlockedError(`Workspace index model is not local: ${state.model}`);
  }
  return state;
}

function matchesApprovedIndex(
  state: Pick<CompatibleLocalSnapshot, "scanIdentity" | "scan" | "graph" | "model">,
  expectedScan: ExpectedScan,
  expectedScanIdentity: string,
  desiredGraph: boolean,
  desiredModel: string | undefined,
): boolean {
  return (
    state.scanIdentity === expectedScanIdentity &&
    JSON.stringify(state.scan) === JSON.stringify(expectedScan) &&
    state.graph === desiredGraph &&
    (desiredModel === undefined || desiredModel === state.model)
  );
}

/** Summarizes saved model/graph/scope changes that a ready or pending index has not applied yet. */
export function pendingIndexChanges(state: IndexState, settings: Settings, scope: Scope): string[] {
  const manifest =
    state.kind === "compatible-local"
      ? state
      : state.kind === "unknown" && state.pendingBuild?.manifest
        ? state.pendingBuild.manifest
        : undefined;
  if (!manifest) {
    return state.kind === "unknown" && state.pendingBuild ? ["incomplete build"] : [];
  }
  const expectedScan = expectedScanForScope(scope);
  const expectedScanIdentity = scanIdentity(expectedScan);
  const changes: string[] = [];
  if (manifest.graph !== settings.graph) changes.push(`graph ${settings.graph ? "on" : "off"}`);
  if (settings.embeddingModel !== undefined && manifest.model !== settings.embeddingModel) {
    changes.push(`model ${settings.embeddingModel}`);
  }
  if (
    manifest.scanIdentity !== expectedScanIdentity ||
    JSON.stringify(manifest.scan) !== JSON.stringify(expectedScan)
  ) {
    changes.push("native scan rules");
  }
  return changes;
}

function makeGeneration(
  project: Project,
  scope: Scope,
  ready: CompatibleLocalState,
  model: string,
): Generation {
  return Object.freeze({
    root: project.root,
    model,
    graph: ready.graph,
    scopeFingerprint: scope.fingerprint,
    scanIdentity: ready.scanIdentity,
    storageGeneration: ready.storageGeneration,
    manifestRevision: ready.manifestRevision,
  });
}

export async function ensureIndex(
  engine: Engine,
  project: Project,
  settings: Settings,
  scope: Scope,
  mode: IndexMode,
  signal: AbortSignal,
  progress: (line: string) => void,
  authorizedProbe?: ShellPolicyProbe,
): Promise<Generation> {
  if (mode !== "auto" && mode !== "refresh" && mode !== "rebuild") {
    throw new IndexStaleError(`Unsupported index mode: ${String(mode)}`);
  }
  assertSignal(signal);
  let physicalRoot: string;
  try {
    physicalRoot = realpathSync(project.root);
  } catch (error) {
    throw new IndexStaleError(`Unable to resolve project root: ${(error as Error).message}`, { cause: error });
  }
  if (physicalRoot !== scope.root) {
    throw new IndexStaleError("Approved scope root does not match the project root");
  }

  const expectedScan = expectedScanForScope(scope);
  const expectedScanIdentity = scanIdentity(expectedScan);
  const desiredGraph = settings.graph;
  const desiredModel = settings.embeddingModel;

  // Read-only inspection happens before locking: withIndexLock creates the
  // private lock directory/database, which blocked states must never trigger.
  const shellProbe = authorizedProbe ? Promise.resolve(authorizedProbe)
    : engine.shell ? probeShellPolicy(engine.shell, scope.root, signal) : undefined;
  const localOnlyPolicy: Promise<LocalOnlyPolicy> | undefined = shellProbe?.then((probe) => probe.policy);
  const initialState = await inspect(engine, scope, signal, localOnlyPolicy);
  if (initialState.kind === "unknown" && initialState.pendingBuild) {
    if (!hasIndexLockDatabase(project)) assertNotBlocked(initialState);
  } else {
    assertNotBlocked(initialState);
  }
  const modelCachePath = shellProbe ? (await shellProbe).modelCachePath : undefined;

  let staleStatus: "stale" | "failed" | undefined;
  let staleRevision: string | undefined;
  const readyCandidate =
    initialState.kind === "compatible-local" &&
    mode === "auto" &&
    matchesApprovedIndex(initialState, expectedScan, expectedScanIdentity, desiredGraph, desiredModel);
  if (readyCandidate) {
    const sharedGeneration = await withIndexReadLock(project, signal, async () => {
      assertSignal(signal);
      const lockedState = await inspect(engine, scope, signal, localOnlyPolicy);
      if (lockedState.kind === "remote" || lockedState.kind === "incompatible") assertNotBlocked(lockedState);
      if (lockedState.kind === "unknown" && !lockedState.pendingBuild) assertNotBlocked(lockedState);
      if (lockedState.kind !== "compatible-local") return undefined;
      if (!matchesApprovedIndex(lockedState, expectedScan, expectedScanIdentity, desiredGraph, desiredModel)) {
        return undefined;
      }
      await validateFreshScope(project, settings, scope);
      assertSignal(signal);
      const status = await statusCheck(engine, project.root, signal, {
        state: lockedState,
        modelCachePath,
        warmMode: settings.warmMode,
      });
      if (status.state !== "ready") {
        if (status.state !== "stale" && status.state !== "failed") {
          throw new IndexStaleError(`Workspace index status is ${status.state}; retry the request`);
        }
        staleStatus = status.state;
        staleRevision = lockedState.manifestRevision;
        return undefined;
      }
      const finalState = await inspect(engine, scope, signal, localOnlyPolicy);
      const ready = assertGenerationReady(finalState, expectedScanIdentity, desiredGraph, desiredModel);
      await validateFreshScope(project, settings, scope);
      // statusCheck verified lockedState only: a revision or storage generation that appeared while that
      // verdict was in flight was never checked and must not be returned as ready from this shared read.
      if (
        ready.manifestRevision !== lockedState.manifestRevision ||
        ready.storageGeneration !== lockedState.storageGeneration
      ) {
        return undefined;
      }
      assertSignal(signal);
      await ensureGitExclude(engine, project, signal, progress);
      return makeGeneration(project, scope, ready, desiredModel ?? ready.model);
    });
    if (sharedGeneration) return sharedGeneration;
  }

  return withIndexLock(project, signal, async () => {
    assertSignal(signal);
    // Recheck state inside the lock before materializing scope artifacts or building.
    const lockedState = await inspect(engine, scope, signal, localOnlyPolicy);
    const lockedPending = lockedState.kind === "unknown" ? lockedState.pendingBuild : undefined;
    if (!lockedPending) assertNotBlocked(lockedState);
    await validateFreshScope(project, settings, scope);
    assertSignal(signal);

    let desiredModelForAction: string | undefined;
    let action: "none" | "build" | "scan" | "refresh" | "rebuild";

    if (lockedState.kind === "absent") {
      desiredModelForAction = desiredModel;
      action = "build";
    } else if (lockedState.kind === "compatible-local") {
      const scanMatches =
        lockedState.scanIdentity === expectedScanIdentity &&
        JSON.stringify(lockedState.scan) === JSON.stringify(expectedScan);
      const graphMatches = lockedState.graph === desiredGraph;
      const modelMismatch = desiredModel !== undefined && desiredModel !== lockedState.model;
      if (mode === "rebuild") {
        desiredModelForAction = desiredModel ?? lockedState.model;
        action = "rebuild";
      } else if (modelMismatch || !graphMatches) {
        desiredModelForAction = desiredModel ?? lockedState.model;
        action = "rebuild";
      } else if (!scanMatches) {
        desiredModelForAction = lockedState.model;
        action = "scan";
      } else if (mode === "refresh") {
        desiredModelForAction = lockedState.model;
        action = "refresh";
      } else if (staleStatus !== undefined && lockedState.manifestRevision === staleRevision) {
        // The ready-path status check already proved this state stale before the
        // exclusive lock was acquired; refresh conservatively under the lock.
        desiredModelForAction = lockedState.model;
        action = "refresh";
      } else {
        const status = await statusCheck(engine, project.root, signal);
        if (status.state === "ready") {
          desiredModelForAction = lockedState.model;
          action = "none";
        } else if (status.state === "stale" || status.state === "failed") {
          desiredModelForAction = lockedState.model;
          action = "refresh";
        } else {
          throw new IndexStaleError(`Workspace index status is ${status.state}; retry the request`);
        }
      }
    } else if (lockedPending) {
      const pendingManifest = lockedPending.manifest;
      if (!pendingManifest) {
        desiredModelForAction = desiredModel;
        action = "build";
      } else {
        const scanMatches =
          pendingManifest.scanIdentity === expectedScanIdentity &&
          JSON.stringify(pendingManifest.scan) === JSON.stringify(expectedScan);
        const graphMatches = pendingManifest.graph === desiredGraph;
        const modelMismatch = desiredModel !== undefined && desiredModel !== pendingManifest.model;
        if (mode === "rebuild") {
          desiredModelForAction = desiredModel ?? pendingManifest.model;
          action = "rebuild";
        } else if (modelMismatch || !graphMatches) {
          desiredModelForAction = desiredModel ?? pendingManifest.model;
          action = "rebuild";
        } else if (!scanMatches) {
          desiredModelForAction = pendingManifest.model;
          action = "scan";
        } else {
          desiredModelForAction = pendingManifest.model;
          action = "refresh";
        }
      }
    } else {
      assertNotBlocked(lockedState);
      throw new IndexStaleError("Workspace index state is not indexable");
    }

    const argv: string[] = ["--index", project.root, ...scope.scanArguments];
    if (action === "rebuild") {
      argv.push("--rebuild", "--reset-paths");
    } else if (action === "scan") {
      argv.push("--reset-paths");
    }
    if (action === "build" || action === "rebuild") {
      argv.push(desiredGraph ? "--graph" : "--graph=false");
      if (desiredModel !== undefined) {
        argv.push("--embedding", desiredModel);
      }
    }
    argv.push("--mode", "direct", "--color", "never");

    // Every native `--index` variant can embed newly included or changed files with the index model,
    // so a scope-only rescan consumes the shared model cache exactly like a build, rebuild or refresh
    // and must hold the same shared model-use lock against a concurrent confirmed cleanup.
    const runIndex = async () => {
      // Mutations always stay direct and invalidate any owned warm server for this root before writing.
      await engine.warm?.manager.invalidateRoot(project.root);
      const invoke = () => runIndexCommand(engine, project.root, argv, signal);
      return modelCachePath !== undefined ? withModelCacheReadLock(modelCachePath, signal, invoke) : invoke();
    };
    if (action === "build") {
      progress(`Building workspace index for first use (graph ${desiredGraph ? "enabled" : "disabled"})`);
      await runIndex();
    } else if (action === "rebuild") {
      progress(NOTICE_REBUILD_COVERAGE);
      await runIndex();
    } else if (action === "scan") {
      progress(NOTICE_SCAN_COVERAGE);
      await runIndex();
    } else if (action === "refresh") {
      await runIndex();
    }

    assertSignal(signal);
    const finalState = await inspect(engine, scope, signal, localOnlyPolicy);
    const ready = assertGenerationReady(finalState, expectedScanIdentity, desiredGraph, desiredModelForAction);
    const model = desiredModelForAction ?? ready.model;

    await validateFreshScope(project, settings, scope);
    assertSignal(signal);
    await ensureGitExclude(engine, project, signal, progress);
    return makeGeneration(project, scope, ready, model);
  });
}
