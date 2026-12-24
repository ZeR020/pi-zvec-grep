import { realpathSync } from "node:fs";
import { Type } from "typebox";
import type { AgentToolResult, ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import {
  createLocalShell,
  EngineCancelledError,
  EngineError,
  EngineProtocolError,
  EngineWorkingDirectoryError,
  EngineModelCacheLockError,
  LocalOnlyPolicyError,
  EnginePackageError,
  makeEngine,
  probeShellPolicy,
  type ShellPolicyProbe,
  resolvePackagedBinary,
  type Engine,
} from "./engine.ts";
import {
  ensureIndex,
  IndexBlockedError,
  IndexBuildError,
  IndexStaleError,
  trustedIndexNotice,
  type Generation,
} from "./indexer.ts";
import { inspect, type IndexState } from "./inspect.ts";
import { ProjectAccessError, resolveProject, type Project, type TrustEvidence } from "./project.ts";
import {
  query,
  QueryError,
  QueryParseError,
  QueryStaleError,
  QueryValidationError,
  validateQueryRequest,
  type Query,
  type QueryGuard,
} from "./query.ts";
import { renderEvidenceText, sanitizeText, truncateText, type Evidence } from "./results.ts";
import { compileScope, ScopeError, type Scope } from "./scope.ts";
import { loadSettings, SettingsError, type Settings } from "./settings.ts";
import { defaultWarmManager, WarmAuthError } from "./warm.ts";

export type QueryOperationKind = Query["kind"];
export type OperationKind = QueryOperationKind | "help" | "status" | "index" | "refresh" | "rebuild" | "manage";

export type Operation =
  | Query
  | { readonly kind: "help"; readonly topic?: string }
  | { readonly kind: "status" }
  | { readonly kind: "index" }
  | { readonly kind: "refresh" }
  | { readonly kind: "rebuild" }
  | { readonly kind: "manage"; readonly action: "preview" | "cleanup"; readonly target?: string };

export interface Capabilities {
  /** Affirmative project trust and configured shell coverage for the chosen root. */
  readonly trusted: boolean;
  /** Proven human control; never inferred from UI availability, tool names, role strings or model args. */
  readonly humanControl?: boolean;
  /** Explicit confirmation gathered by the settings UI; never supplied by an agent argument. */
  readonly userConfirmed?: boolean;
}

export type Decision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly code: "ZG_INVALID" | "ZG_UNTRUSTED" | "ZG_FORBIDDEN" | "ZG_CONFIRMATION_REQUIRED";
      readonly message: string;
    };

export interface ShellSettings {
  readonly shellPath?: string;
  readonly commandPrefix?: string;
}

export interface ZgToolDependencies {
  createEngine(shell: ShellSettings, options?: { readonly warmMode?: boolean }): Engine;
  probeShellCoverage: typeof probeShellCoverage;
  resolveProject(cwd: string, trust: TrustEvidence): Promise<Project>;
  loadSettings(project: Project): Promise<Settings>;
  compileScope(root: string): Promise<Scope>;
  inspect: typeof inspect;
  ensureIndex: typeof ensureIndex;
  query(
    engine: Engine,
    scope: Scope,
    generation: Generation | undefined,
    request: Query,
    signal: AbortSignal,
    guard?: QueryGuard,
  ): Promise<Evidence>;
}

export interface ZgToolDetails {
  readonly operation?: string;
  readonly phase?: "indexing";
  readonly count?: number;
  readonly elapsedMs?: number;
  readonly truncated?: boolean;
  readonly truncation?: Evidence["truncation"];
  readonly expansion?: Evidence["expansion"];
  readonly warnings?: readonly string[];
  readonly inconclusive?: boolean;
  readonly preview?: Evidence["preview"];
  readonly root?: string;
  readonly state?: IndexState["kind"];
  readonly model?: string;
  readonly graph?: boolean;
  readonly error?: string;
}

const MAX_TOOL_ERROR_CHARS = 600;

const OPERATION_KINDS: readonly OperationKind[] = [
  "search",
  "exact",
  "callers",
  "callees",
  "help",
  "status",
  "index",
  "refresh",
  "rebuild",
  "manage",
];

const ALLOWED_KEYS: Readonly<Record<OperationKind, ReadonlySet<string>>> = {
  search: new Set([
    "kind",
    "hybrid",
    "lexical",
    "vector",
    "fuse",
    "globs",
    "types",
    "symbolTypes",
    "preferSymbol",
    "limit",
    "preview",
  ]),
  exact: new Set(["kind", "pattern", "mode", "globs", "types", "limit"]),
  callers: new Set(["kind", "symbol", "globs", "limit"]),
  callees: new Set(["kind", "symbol", "globs", "limit"]),
  help: new Set(["kind", "topic"]),
  status: new Set(["kind"]),
  index: new Set(["kind"]),
  refresh: new Set(["kind"]),
  rebuild: new Set(["kind"]),
  manage: new Set(["kind", "action", "target"]),
};

const TOOL_OPERATION_KEYS: Readonly<Record<Exclude<OperationKind, "manage">, ReadonlySet<string>>> = {
  search: new Set([
    "hybrid",
    "lexical",
    "vector",
    "fuse",
    "globs",
    "types",
    "symbolTypes",
    "preferSymbol",
    "limit",
    "preview",
  ]),
  exact: new Set(["pattern", "mode", "globs", "types", "limit"]),
  callers: new Set(["symbol", "globs", "limit"]),
  callees: new Set(["symbol", "globs", "limit"]),
  help: new Set(["topic"]),
  status: new Set(),
  index: new Set(),
  refresh: new Set(),
  rebuild: new Set(),
};

export const HELP_TEXT = [
  "zg provides on-demand local code discovery and call relationships. No manual zg setup is required.",
  "",
  "Operations:",
  "- search: conceptual or cross-file discovery. Supply one or more of hybrid, lexical, vector; optional fuse, globs, types, symbolTypes, preferSymbol, limit (default 5, max 50), preview none|short|full.",
  "- exact: known literal or regex lookup (mode literal|regex). Does not require or build an index; uses native zg file selection within the trusted project root.",
  "- callers / callees: resolved call relationships for an exact symbol name. Graph misses are inconclusive, not proof of absence.",
  "- status: read-only inspection of the workspace index; never builds or mutates an index.",
  "- help: this focused help. Optional topic: search, exact, callers, callees, status, maintenance, safety.",
  "- index / refresh / rebuild / manage: require trusted human control and are not available through this agent tool; retrieval triggers automatic maintenance when needed.",
  "",
  "Defaults and safety:",
  "- Results are compact (3-5 ranked locations with a matching line), sanitized and bounded; request preview full or a higher limit to expand.",
  "- Use ordinary grep/read for known exact targets when simpler, and verify all zg evidence against source before editing.",
  "- Native zg 0.3.1 file selection, root/symlink containment and local-only embeddings apply; nested repos and local .git/info/exclude may be indexed, with no extra secret exclusion guarantee.",
  "- Cancellation comes from the tool abort signal; errors are actionable and never fall back to another host or executable.",
].join("\n");

const HELP_TOPICS: Readonly<Record<string, string>> = {
  search:
    "search: conceptual or cross-file discovery. Supply hybrid, lexical, or vector (string or string[]); optional fuse (single ranked list), globs, types, symbolTypes, preferSymbol, limit (default 5, max 50), preview none|short|full. Requested preview detail and multi-group boundaries are retained in output; truncated payloads disclose omissions.",
  exact:
    "exact: known literal or regex lookup (pattern required; mode literal default or regex), optional globs, types, limit. Does not require or build an index; uses native zg file selection and narrowing filters within the trusted project root.",
  callers:
    "callers: resolved call relationships for an exact symbol name (optional globs, limit). Output includes verified definitions and call sites; unresolved, unverified or filtered edges make results inconclusive, not proof of absence.",
  callees:
    "callees: resolved call relationships for an exact symbol name (optional globs, limit). Output includes verified definitions and call sites; unresolved, unverified or filtered edges make results inconclusive, not proof of absence.",
  status:
    "status: read-only inspection of the workspace index; never builds or mutates an index. Reports compatible local state or a blocked state.",
  maintenance:
    "maintenance: manual index, refresh, rebuild and manage operations require trusted human control in the settings UI and are denied to the agent tool. Retrieval performs automatic authorized maintenance and reports actionable notices such as read-only local Git info/exclude or native scan coverage changes.",
  safety:
    "safety: trusted project containment, no symlink escape, native zg 0.3.1 default file selection and local-only embeddings apply to every operation. Nested repos and local .git/info/exclude may be indexed, there is no extra secret exclusion guarantee, and results may reach the Pi model provider. Evidence is sanitized and bounded; use ordinary grep/read for known exact targets and verify evidence against source.",
};
const HELP_TOPIC_ALIASES: Readonly<Record<string, string>> = {
  index: "maintenance",
  refresh: "maintenance",
  rebuild: "maintenance",
  manage: "maintenance",
};

function helpForTopic(topic: string | undefined): { readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string } {
  if (topic === undefined) return { ok: true, text: HELP_TEXT };
  const normalized = topic.trim().toLowerCase();
  if (normalized.length === 0) {
    return { ok: false, message: `Help topic must not be blank. Available topics: ${Object.keys(HELP_TOPICS).join(", ")}` };
  }
  if (normalized === "overview" || normalized === "all" || normalized === "help") {
    return { ok: true, text: HELP_TEXT };
  }
  const key = HELP_TOPIC_ALIASES[normalized] ?? normalized;
  const text = HELP_TOPICS[key];
  if (text === undefined) {
    return { ok: false, message: `Unknown help topic. Available topics: ${Object.keys(HELP_TOPICS).join(", ")}` };
  }
  return { ok: true, text };
}

const zgParameters = Type.Object({
  operation: Type.Union(OPERATION_KINDS.map((kind) => Type.Literal(kind))),
  hybrid: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
  lexical: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
  vector: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
  fuse: Type.Optional(Type.Boolean()),
  globs: Type.Optional(Type.Array(Type.String())),
  types: Type.Optional(Type.Array(Type.String())),
  symbolTypes: Type.Optional(Type.Array(Type.String())),
  preferSymbol: Type.Optional(Type.Boolean()),
  limit: Type.Optional(Type.Number()),
  preview: Type.Optional(Type.Union([Type.Literal("none"), Type.Literal("short"), Type.Literal("full")])),
  pattern: Type.Optional(Type.String()),
  mode: Type.Optional(Type.Union([Type.Literal("literal"), Type.Literal("regex")])),
  symbol: Type.Optional(Type.String()),
  topic: Type.Optional(Type.String()),
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidDecision(message: string): Decision {
  return { allowed: false, code: "ZG_INVALID", message };
}

function validateOperationShape(operation: unknown): string | undefined {
  if (!isPlainObject(operation)) return "Operation must be an object";
  const kind = operation.kind;
  if (typeof kind !== "string" || !(OPERATION_KINDS as readonly string[]).includes(kind)) {
    return "Unsupported operation kind";
  }
  const allowed = ALLOWED_KEYS[kind as OperationKind];
  for (const key of Object.keys(operation)) {
    if (!allowed.has(key)) return `Unsupported operation field: ${key}`;
  }
  if (kind === "manage") {
    const action = operation.action;
    if (action !== "preview" && action !== "cleanup") {
      return "Management action must be 'preview' or 'cleanup'";
    }
    if (operation.target !== undefined && typeof operation.target !== "string") {
      return "Management target must be a string";
    }
  }
  if (kind === "help" && operation.topic !== undefined && typeof operation.topic !== "string") {
    return "Help topic must be a string";
  }
  return undefined;
}

/** Pure authorization decision for a typed operation and proven capabilities. */
export function authorize(operation: Operation, capabilities: Capabilities): Decision {
  const invalid = validateOperationShape(operation);
  if (invalid) return invalidDecision(invalid);
  const kind = operation.kind;
  if (kind === "help") return { allowed: true };
  if (!isPlainObject(capabilities) || capabilities.trusted !== true) {
    return {
      allowed: false,
      code: "ZG_UNTRUSTED",
      message: "Project trust and configured shell coverage are required before using zg",
    };
  }
  if (kind === "search" || kind === "exact" || kind === "callers" || kind === "callees" || kind === "status") {
    return { allowed: true };
  }
  if (kind === "index" || kind === "refresh" || kind === "rebuild") {
    if (capabilities.humanControl !== true) {
      return {
        allowed: false,
        code: "ZG_FORBIDDEN",
        message: `Manual ${kind} requires trusted human control; zg retrieval performs automatic maintenance when allowed`,
      };
    }
    return { allowed: true };
  }
  if (kind === "manage") {
    if (capabilities.humanControl !== true) {
      return {
        allowed: false,
        code: "ZG_FORBIDDEN",
        message: "Index management requires trusted human control from the interactive settings UI",
      };
    }
    if (operation.action === "cleanup" && capabilities.userConfirmed !== true) {
      return {
        allowed: false,
        code: "ZG_CONFIRMATION_REQUIRED",
        message: "Cleanup requires explicit human confirmation in the settings UI",
      };
    }
    return { allowed: true };
  }
  return invalidDecision("Unsupported operation");
}

function parseToolOperation(params: unknown): Operation {
  if (!isPlainObject(params)) throw new ToolInputError("zg arguments must be an object");
  const rawKind = params.operation;
  if (typeof rawKind !== "string" || !(OPERATION_KINDS as readonly string[]).includes(rawKind)) {
    throw new ToolInputError("operation must be a supported zg operation");
  }
  const kind = rawKind as OperationKind;
  if (kind === "manage") {
    for (const key of Object.keys(params)) {
      if (key !== "operation" && key !== "action" && key !== "target") {
        throw new ToolInputError(`Unsupported field for ${kind}: ${key}`);
      }
    }
    const action = params.action;
    if (action !== "preview" && action !== "cleanup") {
      throw new ToolInputError("manage action must be 'preview' or 'cleanup'");
    }
    return {
      kind: "manage",
      action,
      ...(typeof params.target === "string" ? { target: params.target } : {}),
    };
  }
  const allowed = TOOL_OPERATION_KEYS[kind];
  for (const key of Object.keys(params)) {
    if (key === "operation") continue;
    if (!allowed.has(key)) throw new ToolInputError(`Unsupported field for ${kind}: ${key}`);
  }
  const fields: Record<string, unknown> = { kind };
  for (const key of Object.keys(params)) {
    if (key === "operation") continue;
    fields[key] = params[key];
  }
  const candidate = fields as unknown as Operation;
  const shapeError = validateOperationShape(candidate);
  if (shapeError) throw new ToolInputError(shapeError);
  return candidate;
}

class ToolInputError extends Error {}

export class ShellSettingsError extends Error {
  readonly code = "ZG_SHELL_SETTINGS" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ShellSettingsError";
  }
}

export function shellSettingsFor(pi: ExtensionAPI): ShellSettings {
  let settings: unknown;
  try {
    settings = pi.getSettings();
  } catch (error) {
    throw new ShellSettingsError(
      "Pi shell settings are unavailable; refusing to assume a default shell or fall back to the host shell",
      { cause: error },
    );
  }
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
    throw new ShellSettingsError(
      "Pi shell settings are unavailable; refusing to assume a default shell or fall back to the host shell",
    );
  }
  const shell = settings as { shellPath?: unknown; shellCommandPrefix?: unknown };
  let shellPath: string | undefined;
  if (shell.shellPath !== undefined) {
    if (typeof shell.shellPath !== "string") {
      throw new ShellSettingsError("Pi shellPath setting must be a string; refusing to fall back to the default shell");
    }
    if (shell.shellPath.trim().length === 0) {
      throw new ShellSettingsError("Pi shellPath setting is empty; refusing to fall back to the default shell");
    }
    try {
      const manager = SettingsManager.inMemory({ shellPath: shell.shellPath });
      const normalized = manager.getShellPath();
      if (typeof normalized !== "string" || normalized.length === 0) {
        throw new Error("shellPath normalization returned an empty path");
      }
      shellPath = normalized;
    } catch (error) {
      throw new ShellSettingsError(
        "Pi shellPath setting could not be normalized; refusing to fall back to the default shell",
        { cause: error },
      );
    }
  }
  let commandPrefix: string | undefined;
  if (shell.shellCommandPrefix !== undefined) {
    if (typeof shell.shellCommandPrefix !== "string") {
      throw new ShellSettingsError("Pi shellCommandPrefix setting must be a string; refusing to fall back to the default shell");
    }
    commandPrefix = shell.shellCommandPrefix;
  }
  return {
    ...(shellPath !== undefined ? { shellPath } : {}),
    ...(commandPrefix !== undefined ? { commandPrefix } : {}),
  };
}

function inspectOnlyEngine(shellSettings: ShellSettings): Engine {
  const shell = createLocalShell({
    ...(shellSettings.shellPath !== undefined ? { shellPath: shellSettings.shellPath } : {}),
    ...(shellSettings.commandPrefix !== undefined ? { commandPrefix: shellSettings.commandPrefix } : {}),
  });
  return {
    shell,
    async run() {
      throw new EngineError("Read-only inspection must not execute zvec-grep");
    },
  };
}


export async function probeShellCoverage(
  shellSettings: ShellSettings,
  root: string,
  signal: AbortSignal,
  onPolicy?: (probe: ShellPolicyProbe) => void,
): Promise<boolean> {
  const shell = createLocalShell(shellSettings);
  if (onPolicy) {
    const probe = await probeShellPolicy(shell, root, signal, true);
    if (!probe.covered) return false;
    onPolicy(probe);
    return true;
  }
  const marker = "__PI_ZG_PWD__=";
  const command = `cd -P . 2>/dev/null && printf '${marker}%s\\n' "$PWD"`;
  let output = "";
  try {
    const result = await shell.exec(command, root, {
      onData: (data) => {
        if (output.length < 4096) output += data.toString("utf8");
      },
      signal,
      timeout: 5,
    });
    if (signal.aborted || result.exitCode !== 0) return false;
    const line = output
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter((entry) => entry.startsWith(marker))
      .pop();
    return line !== undefined && line.slice(marker.length) === root;
  } catch {
    return false;
  }
}

function defaultDependencies(pi: ExtensionAPI): ZgToolDependencies {
  void pi;
  return {
    createEngine(shellSettings, options) {
      const shell = createLocalShell({
        ...(shellSettings.shellPath !== undefined ? { shellPath: shellSettings.shellPath } : {}),
        ...(shellSettings.commandPrefix !== undefined ? { commandPrefix: shellSettings.commandPrefix } : {}),
      });
      return makeEngine(shell, resolvePackagedBinary(), {
        warmManager: defaultWarmManager,
        warmMode: options?.warmMode === true,
      });
    },
    probeShellCoverage,
    resolveProject,
    loadSettings,
    compileScope,
    inspect,
    ensureIndex,
    query,
  };
}

async function createTrustEvidence(
  ctx: ExtensionContext,
  deps: ZgToolDependencies,
  shellSettings: ShellSettings,
  signal: AbortSignal,
  onPolicy?: (probe: ShellPolicyProbe) => void,
): Promise<TrustEvidence> {
  let physicalCwd: string | undefined;
  try {
    physicalCwd = realpathSync(ctx.cwd);
  } catch {
    physicalCwd = undefined;
  }
  const trusted = ctx.isProjectTrusted() === true && physicalCwd !== undefined;
  const coverage = new Map<string, Promise<boolean>>();
  return {
    isTrusted(path) {
      return trusted && path === physicalCwd;
    },
    coversPath(path) {
      let pending = coverage.get(path);
      if (!pending) {
        pending = deps.probeShellCoverage(shellSettings, path, signal, onPolicy).catch(() => false);
        coverage.set(path, pending);
      }
      return pending;
    },
  };
}

interface AuthorizedContext {
  readonly project: Project;
  readonly settings: Settings;
  readonly scope: Scope;
  readonly shellProbe?: ShellPolicyProbe;
}

async function loadAuthorizedContext(
  ctx: ExtensionContext,
  deps: ZgToolDependencies,
  shellSettings: ShellSettings,
  signal: AbortSignal,
  withPolicy: boolean,
): Promise<AuthorizedContext> {
  // Evidence belongs to this authorization only. Never carry it past a
  // status/build or query; the invocation itself also guards its own shell.
  let shellProbe: ShellPolicyProbe | undefined;
  const trust = await createTrustEvidence(ctx, deps, shellSettings, signal,
    withPolicy ? (probe) => { shellProbe = probe; } : undefined);
  const project = await deps.resolveProject(ctx.cwd, trust);
  const settings = await deps.loadSettings(project);
  const scope = await deps.compileScope(project.root);
  return { project, settings, scope, shellProbe };
}

function makeQueryGuard(
  ctx: ExtensionContext,
  deps: ZgToolDependencies,
  pi: ExtensionAPI,
  expectedScope: Scope,
  expectedShell: ShellSettings,
  signal: AbortSignal,
  preflight?: AuthorizedContext,
): QueryGuard {
  return {
    ...(preflight !== undefined
      ? {
          preflight: {
            trusted: ctx.isProjectTrusted() === true,
            scope: preflight.scope,
            settings: preflight.settings,
            ...(preflight.shellProbe !== undefined ? { shellProbe: preflight.shellProbe } : {}),
          },
        }
      : {}),
    async resolve(withPolicy = false) {
      const shellSettings = shellSettingsFor(pi);
      if (shellSettings.shellPath !== expectedShell.shellPath || shellSettings.commandPrefix !== expectedShell.commandPrefix) {
        return { trusted: false, scope: expectedScope };
      }
      try {
        const loaded = await loadAuthorizedContext(ctx, deps, shellSettings, signal, withPolicy);
        return { trusted: ctx.isProjectTrusted() === true, ...loaded };
      } catch (error) {
        if (error instanceof ProjectAccessError) return { trusted: false, scope: expectedScope };
        throw error;
      }
    },
  };
}

function truncateError(message: string): string {
  return truncateText(sanitizeText(message), MAX_TOOL_ERROR_CHARS).text;
}

function errorResult(operation: string | undefined, message: string, code: string): AgentToolResult<ZgToolDetails> {
  return {
    content: [{ type: "text", text: truncateError(message) }],
    details: {
      ...(operation !== undefined ? { operation } : {}),
      error: code,
    },
    isError: true,
  };
}

function errorFromUnknown(operation: string, error: unknown): AgentToolResult<ZgToolDetails> {
  if (error instanceof EngineCancelledError) {
    return errorResult(operation, "zg request cancelled; no partial evidence was returned", error.code);
  }
  if (error instanceof ToolInputError) {
    return errorResult(operation, error.message, "ZG_INVALID");
  }
  if (error instanceof ProjectAccessError) {
    return errorResult(operation, error.message, error.code);
  }
  if (error instanceof EnginePackageError) {
    return errorResult(operation, error.message, error.code);
  }
  if (error instanceof IndexBlockedError) {
    return errorResult(operation, `${error.message}. Resolve the blocked index state before retrying; no mutation was attempted.`, error.code);
  }
  if (error instanceof QueryStaleError || error instanceof IndexStaleError) {
    return errorResult(
      operation,
      "Evidence discarded because project trust, approved scope, or the index generation changed during the request. Retry after revalidating the project.",
      error.code,
    );
  }
  if (error instanceof QueryValidationError) {
    return errorResult(operation, error.message, error.code);
  }
  if (error instanceof QueryParseError) {
    return errorResult(operation, "zvec-grep returned an unexpected result format; no evidence was returned. Check the query and retry.", error.code);
  }
  if (error instanceof QueryError) {
    return errorResult(operation, "zvec-grep query failed without returning evidence; check the request and workspace index state, then retry.", error.code);
  }
  if (error instanceof IndexBuildError) {
    return errorResult(operation, "Workspace index update failed without returning stale results; check the project index state or retry after resolving the issue.", error.code);
  }
  if (error instanceof LocalOnlyPolicyError) {
    return errorResult(operation, "Local-only policy blocked zvec-grep in the configured shell; remove remote embedding configuration or repair the configured shell, then retry.", error.code);
  }
  if (error instanceof EngineProtocolError) {
    return errorResult(operation, "zvec-grep returned an unexpected or incomplete response; no evidence was returned. Check the pinned installation and retry.", error.code);
  }
  if (error instanceof EngineWorkingDirectoryError) {
    return errorResult(operation, "zg refused to run because the configured shell was not in the authorized project directory; nothing was executed and no host fallback was attempted. Check the configured shell path and command prefix, then retry.", error.code);
  }
  if (error instanceof EngineModelCacheLockError) {
    return errorResult(operation, "zg refused to run model work because the configured shell could not take the shared model-cache lock; nothing was executed and no unlocked fallback was attempted. Install util-linux flock (Linux/WSL) in the configured shell, or unset the configured model cache to use an implicit cache, then retry.", error.code);
  }
  if (error instanceof WarmAuthError) {
    return errorResult(operation, "zg warm server authentication failed; no unauthenticated fallback was attempted. Retry or disable warm mode in /zg.", error.code);
  }
  if (error instanceof EngineError) {
    return errorResult(operation, "zg could not execute in the configured shell; no host fallback was attempted. Check the configured shell and pinned engine installation.", "ZG_ERROR");
  }
  if (error instanceof ShellSettingsError || error instanceof SettingsError || error instanceof ScopeError) {
    const code = typeof (error as { code?: unknown }).code === "string" ? (error as { code: string }).code : "ZG_ERROR";
    return errorResult(operation, error.message, code);
  }
  return errorResult(operation, "zg failed without returning evidence; check the configured shell and retry.", "ZG_ERROR");
}

function formatEvidenceContent(
  kind: string,
  evidence: Evidence,
  elapsedMs: number,
  notices: readonly string[] = [],
): string {
  const lines: string[] = [];
  const noun = evidence.count === 1 ? "result" : "results";
  const body = renderEvidenceText(evidence);
  const truncated = evidence.truncated || body.truncated;
  lines.push(`zg ${kind}: ${evidence.count} ${noun} in ${elapsedMs}ms${truncated ? " (truncated)" : ""}`);
  if (body.text.length > 0) lines.push(body.text);
  for (const notice of notices) lines.push(notice);
  const warnings = [...evidence.warnings];
  if (body.truncated && !evidence.truncation.payload) {
    warnings.push("Query output was truncated for size; narrow the query.");
  }
  for (const warning of warnings) lines.push(`Warning: ${warning}`);
  if (evidence.inconclusive) {
    lines.push("Graph results are inconclusive; unresolved, unverified, or filtered edges are not proof that no relationship exists.");
  }
  if (evidence.expansion.available) lines.push(`Expand: ${evidence.expansion.hint}`);
  lines.push("Verify evidence against source; use ordinary grep/read for known exact targets.");
  return lines.join("\n");
}

function formatStatusContent(loaded: AuthorizedContext, state: IndexState): string {
  const lines = [`Project: ${loaded.project.root}`, `Index: ${state.kind}`];
  if (state.kind === "compatible-local") {
    lines.push(`Model: ${state.model}`);
    lines.push(`Graph indexing: ${state.graph ? "on" : "off"}`);
  } else if (state.kind === "remote" || state.kind === "incompatible" || state.kind === "unknown") {
    lines.push(`Reason: ${sanitizeText(state.reason)}`);
    lines.push("This state is blocked read-only; no mutation or indexing was attempted.");
  }
  lines.push("File selection: native zg 0.3.1 defaults (nested repos and local .git/info/exclude may be indexed; no extra secret exclusion guarantee).");
  lines.push("Read-only status; search/callers/callees trigger automatic indexing when permitted.");
  return lines.join("\n");
}

function applyQueryDefaults(operation: Operation, settings: Settings): Operation {
  if (operation.kind === "search") {
    return {
      ...operation,
      limit: operation.limit ?? settings.defaultLimit,
      preview: operation.preview ?? settings.defaultPreview,
    };
  }
  if (operation.kind === "exact" || operation.kind === "callers" || operation.kind === "callees") {
    return { ...operation, limit: operation.limit ?? settings.defaultLimit };
  }
  return operation;
}

function createTool(pi: ExtensionAPI, deps: ZgToolDependencies): ToolDefinition {
  return {
    name: "zg",
    label: "zg",
    description:
      "Search a trusted project with the pinned local zvec-grep engine: conceptual/hybrid search, exact literal/regex, and resolved callers/callees. Automatic on-demand indexing with no manual setup; use ordinary grep/read for known exact targets and verify results against source. Optional skill guidance is not required.",
    promptSnippet: "zg: local semantic/lexical search and call graph on demand",
    promptGuidelines: [
      "Use zg for unfamiliar concepts, cross-file discovery and call relationships; use grep/read for known exact lookups and verify zg evidence against source.",
    ],
    parameters: zgParameters,
    renderResult(result, options, theme, context) {
      const details = result.details as ZgToolDetails | undefined;
      const text = result.content
        .map((part) => ("text" in part ? part.text : ""))
        .join("");
      let lines: string[];
      if (options.isPartial) {
        lines = [theme.fg("dim", text.length > 0 ? text : "zg working…")];
      } else if (options.expanded) {
        const header = theme.fg("accent", `zg ${details?.operation ?? "result"}`);
        lines = [header, ...text.split("\n")];
      } else {
        const operation = details?.operation ?? "result";
        const elapsed = details?.elapsedMs ?? context.durationMs ?? 0;
        const summary = result.isError
          ? `zg ${operation} failed`
          : `zg ${operation}${details?.count !== undefined ? ` · ${details.count} result${details.count === 1 ? "" : "s"}` : ""} · ${elapsed}ms${details?.truncated ? " · truncated" : ""}`;
        lines = [theme.fg(result.isError ? "error" : "accent", summary), theme.fg("dim", "expand for evidence")];
      }
      return {
        render(width: number): string[] {
          return lines.map((line) => truncateToWidth(line, width));
        },
        invalidate(): void {},
      };
    },
    async execute(_toolCallId, params, signalArg, onUpdate, ctx): Promise<AgentToolResult<ZgToolDetails>> {
      const started = performance.now();
      const signal = signalArg ?? new AbortController().signal;
      let operation: Operation;
      try {
        operation = parseToolOperation(params);
      } catch (error) {
        return errorFromUnknown("invalid", error);
      }
      if (operation.kind === "help") {
        const help = helpForTopic(operation.topic);
        if (!help.ok) return errorResult("help", help.message, "ZG_INVALID");
        return {
          content: [{ type: "text", text: help.text }],
          details: { operation: "help", elapsedMs: Math.max(0, Math.round(performance.now() - started)) },
        };
      }
      if (signal.aborted) {
        return errorResult(operation.kind, "zg request cancelled; no partial evidence was returned", "ZG_CANCELLED");
      }
      const notices: string[] = [];
      try {
        const shellSettings = shellSettingsFor(pi);
        const loaded = await loadAuthorizedContext(ctx, deps, shellSettings, signal, true);
        const capabilities: Capabilities = { trusted: true, humanControl: false, userConfirmed: false };
        const decision = authorize(operation, capabilities);
        if (!decision.allowed) {
          return errorResult(operation.kind, decision.message, decision.code);
        }
        if (operation.kind === "status") {
          const state = await deps.inspect(inspectOnlyEngine(shellSettings), loaded.scope, signal,
            loaded.shellProbe && Promise.resolve(loaded.shellProbe.policy));
          if (signal.aborted) throw new EngineCancelledError();
          const elapsedMs = Math.max(0, Math.round(performance.now() - started));
          return {
            content: [{ type: "text", text: formatStatusContent(loaded, state) }],
            details: {
              operation: "status",
              root: loaded.project.root,
              state: state.kind,
              elapsedMs,
              ...(state.kind === "compatible-local" ? { model: state.model, graph: state.graph } : {}),
            },
          };
        }
        if (operation.kind === "search" || operation.kind === "exact" || operation.kind === "callers" || operation.kind === "callees") {
          const effectiveOperation = applyQueryDefaults(operation, loaded.settings);
          validateQueryRequest(effectiveOperation);
          const warmRequested = operation.kind !== "exact" && loaded.settings.warmMode === true;
          if (!loaded.settings.warmMode) {
            await defaultWarmManager.disable(loaded.project.root);
          }
          const engine = deps.createEngine(shellSettings, { warmMode: warmRequested });
          let generation: Generation | undefined;
          if (operation.kind !== "exact") {
            const reportProgress = (line: string): void => {
              const notice = trustedIndexNotice(line);
              if (notice !== undefined && !notices.includes(notice)) notices.push(notice);
              if (!onUpdate) return;
              const elapsed = Math.max(0, Math.round(performance.now() - started));
              onUpdate({
                content: [{ type: "text", text: `zg preparing workspace index (${elapsed}ms)…` }],
                details: { operation: operation.kind, phase: "indexing", elapsedMs: elapsed },
              });
            };
            generation = await deps.ensureIndex(
              engine,
              loaded.project,
              loaded.settings,
              loaded.scope,
              "auto",
              signal,
              (line) => reportProgress(line),
              loaded.shellProbe,
            );
            if (signal.aborted) throw new EngineCancelledError();
          }
          const guard = makeQueryGuard(
            ctx,
            deps,
            pi,
            loaded.scope,
            shellSettings,
            signal,
            operation.kind === "exact" ? loaded : undefined,
          );
          const evidence = await deps.query(engine, loaded.scope, generation, effectiveOperation as Query, signal, guard);
          if (signal.aborted) throw new EngineCancelledError();
          const elapsedMs = Math.max(0, Math.round(performance.now() - started));
          return {
            content: [{ type: "text", text: formatEvidenceContent(operation.kind, evidence, elapsedMs, notices) }],
            details: {
              operation: operation.kind,
              count: evidence.count,
              elapsedMs,
              truncated: evidence.truncated,
              truncation: evidence.truncation,
              expansion: evidence.expansion,
              warnings: [...notices, ...evidence.warnings],
              ...(evidence.inconclusive !== undefined ? { inconclusive: evidence.inconclusive } : {}),
              ...(evidence.preview !== undefined ? { preview: evidence.preview } : {}),
            },
          };
        }
        return errorResult(operation.kind, "Unsupported zg operation", "ZG_INVALID");
      } catch (error) {
        // Trust probes fail closed on shell errors, including an interrupted
        // probe. Preserve the caller's cancellation instead of reporting denial.
        const result = errorFromUnknown(operation.kind, signal.aborted ? new EngineCancelledError() : error);
        if (notices.length === 0) return result;
        const content = result.content.map((part) =>
          part.type === "text" ? { ...part, text: `${part.text}\n${notices.join("\n")}` } : part,
        );
        return {
          ...result,
          content,
          details: { ...result.details, warnings: [...(result.details.warnings ?? []), ...notices] },
        };
      }
    },
  };
}

export function registerZg(pi: ExtensionAPI, overrides: Partial<ZgToolDependencies> = {}): void {
  const deps: ZgToolDependencies = { ...defaultDependencies(pi), ...overrides };
  pi.registerTool(createTool(pi, deps));
}

export function createZgTool(pi: ExtensionAPI, overrides: Partial<ZgToolDependencies> = {}): ToolDefinition {
  const deps: ZgToolDependencies = { ...defaultDependencies(pi), ...overrides };
  return createTool(pi, deps);
}
