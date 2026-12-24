import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { rm, rmdir } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAgentDir, getShellConfig, SHELL_COMMAND_ENV_VAR } from "@earendil-works/pi-coding-agent";
import { IndexLockBusyError, withIndexLock } from "./coordination.ts";
import {
  createLocalShell,
  DEV_CACHE_ROOT,
  EngineCancelledError,
  modelCacheProbeSingleLine,
  modelCacheValueRoundTrips,
  probeLocalOnly,
  selectShellModelCachePath,
  shellEnvironment,
  type Engine,
  type LocalOnlyPolicy,
} from "./engine.ts";
import { inspect, parseStrictJson, type IndexState } from "./inspect.ts";
import type { Project } from "./project.ts";
import type { Scope } from "./scope.ts";
import { defaultWarmManager } from "./warm.ts";

export type CleanupTarget = "project-index" | "model-cache";

export interface StorageContext {
  readonly shellPath?: string;
  readonly commandPrefix?: string;
}

export interface CleanupOptions {
  readonly expectedTargetPath?: string;
  readonly context?: StorageContext;
  /** Acquisition wait before cleanup reports busy; deletion itself is never timed out. */
  readonly lockTimeoutMs?: number;
}

export interface StorageUsageItem {
  readonly target: CleanupTarget;
  readonly path: string;
  readonly bytes: number;
  readonly files: number;
  readonly ownership: "project" | "shared-local";
  readonly removable: boolean;
  readonly reason?: string;
}

export interface Usage {
  readonly projectRoot: string;
  readonly index: StorageUsageItem;
  readonly modelCache: StorageUsageItem;
  readonly totalBytes: number;
}

export type StorageErrorCode =
  | "ZG_STORAGE_CONFIRMATION"
  | "ZG_STORAGE_DENIED"
  | "ZG_STORAGE_BLOCKED"
  | "ZG_STORAGE_UNSAFE"
  | "ZG_STORAGE_BUSY"
  | "ZG_STORAGE_FAILED";

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  constructor(code: StorageErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "StorageError";
    this.code = code;
  }
}

const PRIVATE_ARTIFACT_DIR = "pi-zg";
const CLEANUP_LOCK_TIMEOUT_MS = 1_000;
const STORAGE_PROBE_MARKER = "__PI_ZG_STORAGE__";
const COMPLETION_MARKER_PATTERN = /^\.zvec-grep-artifacts-([0-9a-f]{16,64})\.complete$/;
const KNOWN_CACHE_BACKENDS = new Set(["bekko", "llama-cpp", "model2vec", "transformers-js"]);
const MAX_COMPLETION_MARKER_BYTES = 1024 * 1024;

const INSPECT_ONLY_ENGINE: Engine = Object.freeze({
  async run() {
    throw new Error("Storage inspection must not execute zvec-grep");
  },
});

function inspectOnlyEngine(context: StorageContext | undefined): Engine {
  if (!context) return INSPECT_ONLY_ENGINE;
  return {
    shell: createLocalShell(shellOptions(context)),
    async run() {
      throw new Error("Storage inspection must not execute zvec-grep");
    },
  };
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertNoControlCharacters(value: string, label: string): void {
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new StorageError("ZG_STORAGE_UNSAFE", `${label} may not contain control characters`);
  }
}

function quoteShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

interface TreeStats {
  readonly bytes: number;
  readonly files: number;
  readonly safe: boolean;
  readonly reason?: string;
}

function treeStats(path: string): TreeStats {
  const info = lstatOrNull(path);
  if (!info) return { bytes: 0, files: 0, safe: true };
  if (info.isSymbolicLink()) {
    return { bytes: 0, files: 0, safe: false, reason: "Path contains a symbolic link" };
  }
  if (info.isFile()) return { bytes: info.size, files: 1, safe: true };
  if (!info.isDirectory()) {
    return { bytes: 0, files: 0, safe: false, reason: "Path contains a non-regular filesystem entry" };
  }
  let bytes = 0;
  let files = 0;
  let safe = true;
  let reason: string | undefined;
  let entries;
  try {
    entries = readdirSync(path, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name));
  } catch (error) {
    return { bytes: 0, files: 0, safe: false, reason: `Unable to read directory: ${(error as Error).message}` };
  }
  for (const entry of entries) {
    const child = treeStats(join(path, entry.name));
    bytes += child.bytes;
    files += child.files;
    if (!child.safe && safe) {
      safe = false;
      reason = child.reason;
    }
  }
  return { bytes, files, safe, ...(reason !== undefined ? { reason } : {}) };
}

function canonicalProjectRoot(project: Project): string {
  let root: string;
  try {
    root = realpathSync(project.root);
    if (!statSync(root).isDirectory()) throw new Error("project root is not a directory");
  } catch (error) {
    throw new StorageError("ZG_STORAGE_DENIED", `Unable to resolve project root: ${(error as Error).message}`, {
      cause: error,
    });
  }
  return root;
}

interface ShellProbeEnvironment {
  readonly devSandbox: boolean;
  readonly devCacheExists: boolean;
  readonly modelCache: string;
  readonly home: string;
  readonly userProfile: string;
}

function shellOptions(context: StorageContext): { shellPath?: string; commandPrefix?: string } {
  return {
    ...(context.shellPath !== undefined ? { shellPath: context.shellPath } : {}),
    ...(context.commandPrefix !== undefined ? { commandPrefix: context.commandPrefix } : {}),
  };
}

async function runConfiguredProbe(
  context: StorageContext,
  cwd: string,
  command: string,
): Promise<string | undefined> {
  const shell = createLocalShell(shellOptions(context));
  let output = "";
  try {
    const result = await shell.exec(command, cwd, {
      onData: (data) => {
        if (output.length < 16 * 1024) output += data.toString("utf8");
      },
      signal: new AbortController().signal,
      timeout: 5,
    });
    if (result.exitCode !== 0) return undefined;
  } catch {
    return undefined;
  }
  return output;
}

function parseProbeLine(output: string, key: string): string | undefined {
  const prefix = `${STORAGE_PROBE_MARKER}${key}=`;
  for (const line of output.split(/\r?\n/)) {
    if (line.startsWith(prefix)) return line.slice(prefix.length);
  }
  return undefined;
}

async function probeShellEnvironment(
  context: StorageContext,
  cwd: string,
): Promise<{ ok: true; env: ShellProbeEnvironment } | { ok: false; reason: string }> {
  const command = [
    `printf '%s%s\\n' ${quoteShellArg(`${STORAGE_PROBE_MARKER}DEV_SANDBOX=`)} "\${DEV_SANDBOX-}"`,
    `printf '%s%s\\n' ${quoteShellArg(`${STORAGE_PROBE_MARKER}MODEL_CACHE=`)} "\${ZVEC_GREP_MODEL_CACHE-}"`,
    modelCacheProbeSingleLine(STORAGE_PROBE_MARKER),
    `printf '%s%s\\n' ${quoteShellArg(`${STORAGE_PROBE_MARKER}HOME=`)} "\${HOME-}"`,
    `printf '%s%s\\n' ${quoteShellArg(`${STORAGE_PROBE_MARKER}USERPROFILE=`)} "\${USERPROFILE-}"`,
    `if [ -d ${quoteShellArg(DEV_CACHE_ROOT)} ]; then printf '%s%s\\n' ${quoteShellArg(`${STORAGE_PROBE_MARKER}DEV_CACHE=`)} 1; else printf '%s%s\\n' ${quoteShellArg(`${STORAGE_PROBE_MARKER}DEV_CACHE=`)} 0; fi`,
  ].join("\n");
  const output = await runConfiguredProbe(context, cwd, command);
  if (output === undefined) {
    return { ok: false, reason: "Configured shell settings unavailable; unable to read the execution context" };
  }
  const devSandbox = parseProbeLine(output, "DEV_SANDBOX");
  const modelCache = parseProbeLine(output, "MODEL_CACHE");
  const home = parseProbeLine(output, "HOME");
  const userProfile = parseProbeLine(output, "USERPROFILE");
  const devCache = parseProbeLine(output, "DEV_CACHE");
  if (devSandbox === undefined || modelCache === undefined || home === undefined || userProfile === undefined || devCache === undefined) {
    return { ok: false, reason: "Configured shell probe returned unexpected output; model cache is unavailable" };
  }
  if (!modelCacheValueRoundTrips(modelCache, parseProbeLine(output, "MODEL_CACHE_MULTILINE"))) {
    return {
      ok: false,
      reason: "Configured model cache value could not be verified in the configured shell; refusing to select another tree",
    };
  }
  return {
    ok: true,
    env: {
      devSandbox: devSandbox === "1",
      devCacheExists: devCache === "1",
      modelCache,
      home,
      userProfile,
    },
  };
}

type ModelCacheTarget =
  | { readonly kind: "configured"; readonly path: string; readonly home: string }
  | { readonly kind: "unconfigured"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

async function resolveModelCacheTarget(
  projectRoot: string,
  context: StorageContext | undefined,
): Promise<ModelCacheTarget> {
  if (!context) {
    return {
      kind: "unconfigured",
      reason:
        "Model cache path is unavailable: the configured shell context is required; set ZVEC_GREP_MODEL_CACHE or use dev-shell /dev-cache",
    };
  }
  const probed = await probeShellEnvironment(context, projectRoot);
  if (!probed.ok) return { kind: "unavailable", reason: probed.reason };
  const { env } = probed;
  const selection = selectShellModelCachePath(env.devSandbox, env.devCacheExists, env.modelCache);
  if (selection.kind === "unsafe") {
    return { kind: "unavailable", reason: "Configured model cache path is not a safe absolute path" };
  }
  if (selection.kind === "unconfigured") {
    return {
      kind: "unconfigured",
      reason:
        "Model cache path is unavailable: set ZVEC_GREP_MODEL_CACHE in the configured shell or use dev-shell /dev-cache",
    };
  }
  const cachePath = selection.path;
  const homeRaw = env.home.trim() || env.userProfile.trim();
  if (!homeRaw || !isAbsolute(homeRaw) || /[\u0000-\u001f\u007f]/.test(homeRaw)) {
    return { kind: "unavailable", reason: "Configured shell did not report a safe home directory" };
  }
  return { kind: "configured", path: cachePath, home: resolve(homeRaw) };
}

function isDangerousCachePath(path: string, projectRoot: string, home: string): string | undefined {
  const normalized = resolve(path);
  if (!isAbsolute(path) || normalized !== path) return "Model cache path must be normalized and absolute";
  const parsed = parse(normalized);
  if (parsed.root === normalized) return "Model cache path may not be the filesystem root";
  if (normalized === home || home.startsWith(`${normalized}${sep}`)) {
    return "Model cache path may not be the home directory or an ancestor";
  }
  if (
    normalized === projectRoot ||
    normalized.startsWith(`${projectRoot}${sep}`) ||
    projectRoot.startsWith(`${normalized}${sep}`)
  ) {
    return "Model cache path overlaps the project root";
  }
  return undefined;
}

function cachePathAncestorIssue(path: string): string | undefined {
  const normalized = resolve(path);
  if (!isAbsolute(path) || normalized !== path) return "Model cache path must be normalized and absolute";
  const parsed = parse(normalized);
  if (parsed.root === normalized) return "Model cache path may not be the filesystem root";
  const segments = normalized.slice(parsed.root.length).split(sep).filter((segment) => segment.length > 0);
  let current = parsed.root;
  for (let index = 0; index < segments.length; index += 1) {
    current = join(current, segments[index]!);
    const info = lstatOrNull(current);
    if (!info) return undefined;
    if (info.isSymbolicLink()) return "Model cache path contains a symbolic link";
    if (index < segments.length - 1 && !info.isDirectory()) {
      return "Model cache path ancestor is not a directory";
    }
  }
  return undefined;
}

type ShellTargetProbe =
  | { readonly kind: "absent" }
  | { readonly kind: "present"; readonly id: string }
  | { readonly kind: "unavailable" };

async function probeShellTargetPresence(
  context: StorageContext,
  cwd: string,
  target: string,
): Promise<ShellTargetProbe> {
  const command = [
    `if [ -L ${quoteShellArg(target)} ] || [ -e ${quoteShellArg(target)} ]; then`,
    `  id=$(stat -c '%d:%i' ${quoteShellArg(target)} 2>/dev/null || stat -f '%d:%i' ${quoteShellArg(target)} 2>/dev/null) || id=""`,
    `  if [ -n "$id" ]; then`,
    `    printf '%s%s\\n' ${quoteShellArg(`${STORAGE_PROBE_MARKER}TARGET=`)} "present:$id"`,
    `  else`,
    `    printf '%s%s\\n' ${quoteShellArg(`${STORAGE_PROBE_MARKER}TARGET=`)} unavailable`,
    `  fi`,
    `else`,
    `  printf '%s%s\\n' ${quoteShellArg(`${STORAGE_PROBE_MARKER}TARGET=`)} absent`,
    `fi`,
  ].join("\n");
  const output = await runConfiguredProbe(context, cwd, command);
  if (output === undefined) return { kind: "unavailable" };
  const value = parseProbeLine(output, "TARGET");
  if (value === "absent") return { kind: "absent" };
  if (value !== undefined && value.startsWith("present:")) {
    const id = value.slice("present:".length);
    if (/^\d+:\d+$/.test(id)) return { kind: "present", id };
  }
  return { kind: "unavailable" };
}

type ModelCachePresence =
  | { readonly kind: "present" }
  | { readonly kind: "absent" }
  | { readonly kind: "inaccessible"; readonly reason: string }
  | { readonly kind: "unavailable"; readonly reason: string };

async function inspectModelCachePresence(
  targetPath: string,
  context: StorageContext,
  projectRoot: string,
): Promise<ModelCachePresence> {
  const shellPresence = await probeShellTargetPresence(context, projectRoot, targetPath);
  if (shellPresence.kind === "unavailable") {
    return { kind: "unavailable", reason: "Configured shell unavailable; unable to verify model cache visibility" };
  }
  const hostInfo = lstatOrNull(targetPath);
  if (shellPresence.kind === "present" && hostInfo === null) {
    return {
      kind: "inaccessible",
      reason: "Model cache exists in the configured execution context but is not visible to the extension host; cleanup refused",
    };
  }
  if (shellPresence.kind === "absent" && hostInfo !== null) {
    return {
      kind: "inaccessible",
      reason: "Model cache path is visible to the extension host but not in the configured execution context; cleanup refused",
    };
  }
  if (shellPresence.kind === "absent") return { kind: "absent" };
  if (hostInfo === null) return { kind: "inaccessible", reason: "Model cache path is inaccessible; cleanup refused" };
  const hostId = `${hostInfo.dev}:${hostInfo.ino}`;
  if (hostId !== shellPresence.id) {
    return {
      kind: "inaccessible",
      reason:
        "Model cache path resolves to different filesystem objects in the extension host and configured shell; cleanup refused",
    };
  }
  return { kind: "present" };
}

interface CompletionFileStamp {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

interface CompletionMarker {
  readonly fingerprint: string;
  readonly files: ReadonlyMap<string, CompletionFileStamp>;
}

interface OwnedFile {
  readonly path: string;
  readonly relativePath: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

interface OwnedDir {
  readonly path: string;
  readonly relativePath: string;
  readonly dev: number;
  readonly ino: number;
}

interface OwnedArtifact {
  readonly root: string;
  readonly marker: OwnedFile;
  readonly files: readonly OwnedFile[];
  readonly dirs: readonly OwnedDir[];
  readonly bytes: number;
  readonly filesCount: number;
}

function hasExactKeys(value: Record<string, unknown>, expected: readonly string[]): boolean {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isSafeMarkerKey(key: string): boolean {
  if (
    key.length === 0 ||
    key.length > 1024 ||
    key.startsWith("/") ||
    key.endsWith("/") ||
    key.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(key)
  ) {
    return false;
  }
  return key.split("/").every((segment) => segment.length > 0 && segment !== "." && segment !== "..");
}

function parseCompletionMarker(
  path: string,
  name: string,
): { readonly ok: true; readonly marker: CompletionMarker } | { readonly ok: false; readonly reason: string } {
  const invalid = (reason: string): { readonly ok: false; readonly reason: string } => ({
    ok: false,
    reason: `Model cache completion marker is invalid: ${reason}`,
  });
  const match = COMPLETION_MARKER_PATTERN.exec(name);
  if (!match) return invalid("unexpected marker name");
  const info = lstatOrNull(path);
  if (!info || info.isSymbolicLink() || !info.isFile() || info.size > MAX_COMPLETION_MARKER_BYTES) {
    return invalid("not a safe regular file");
  }
  let parsedText: string;
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, fsConstants.O_RDONLY | noFollow);
    parsedText = readFileSync(descriptor, "utf8");
  } catch {
    return invalid("not a readable regular file");
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // The surrounding validation already fails closed if the marker is unreadable.
      }
    }
  }
  if (Buffer.byteLength(parsedText, "utf8") > MAX_COMPLETION_MARKER_BYTES) {
    return invalid("marker is too large");
  }
  let parsed: unknown;
  try {
    parsed = parseStrictJson(parsedText);
  } catch {
    return invalid("not valid JSON");
  }
  if (!isPlainObject(parsed) || !hasExactKeys(parsed, ["version", "fingerprint", "files"])) {
    return invalid("unexpected object shape");
  }
  if (parsed.version !== 1 || parsed.fingerprint !== match[1] || !isPlainObject(parsed.files)) {
    return invalid("unsupported version, fingerprint or files inventory");
  }
  const entries = Object.entries(parsed.files);
  if (entries.length === 0 || entries.length > 10_000) {
    return invalid("files inventory is empty or too large");
  }
  const files = new Map<string, CompletionFileStamp>();
  for (const [key, rawStamp] of entries) {
    if (!isSafeMarkerKey(key)) return invalid("unsafe file inventory key");
    if (!isPlainObject(rawStamp) || !hasExactKeys(rawStamp, ["size", "mtimeMs", "ctimeMs"])) {
      return invalid(`unexpected file metadata for ${key}`);
    }
    const { size, mtimeMs, ctimeMs } = rawStamp;
    if (
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      typeof mtimeMs !== "number" ||
      !Number.isFinite(mtimeMs) ||
      mtimeMs < 0 ||
      typeof ctimeMs !== "number" ||
      !Number.isFinite(ctimeMs) ||
      ctimeMs < 0
    ) {
      return invalid(`unsafe file metadata for ${key}`);
    }
    files.set(key, { size, mtimeMs, ctimeMs });
  }
  return { ok: true, marker: { fingerprint: match[1]!, files } };
}

interface RawArtifactFile {
  readonly path: string;
  readonly relativePath: string;
  readonly name: string;
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

function ownedFileOf(file: RawArtifactFile): OwnedFile {
  return {
    path: file.path,
    relativePath: file.relativePath,
    dev: file.dev,
    ino: file.ino,
    size: file.size,
    mtimeMs: file.mtimeMs,
    ctimeMs: file.ctimeMs,
  };
}

type ArtifactScan =
  | { readonly ok: true; readonly artifact: OwnedArtifact }
  | { readonly ok: false; readonly kind: "unsafe" | "ambiguous"; readonly reason: string };

function scanArtifactTree(path: string): ArtifactScan {
  const rootInfo = lstatOrNull(path);
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { ok: false, kind: "unsafe", reason: "Model cache artifact directory is not a safe regular directory" };
  }
  const rawFiles: RawArtifactFile[] = [];
  const markers: RawArtifactFile[] = [];
  const dirs: OwnedDir[] = [{ path, relativePath: "", dev: rootInfo.dev, ino: rootInfo.ino }];
  const pending: { readonly path: string; readonly relativePath: string }[] = [{ path, relativePath: "" }];
  while (pending.length > 0) {
    const directory = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(directory.path, { withFileTypes: true }).sort((left, right) =>
        left.name.localeCompare(right.name),
      );
    } catch (error) {
      return { ok: false, kind: "unsafe", reason: `Unable to read model cache artifact: ${(error as Error).message}` };
    }
    for (const entry of entries) {
      const child = join(directory.path, entry.name);
      const relativePath = directory.relativePath.length > 0 ? `${directory.relativePath}/${entry.name}` : entry.name;
      const info = lstatOrNull(child);
      if (!info) return { ok: false, kind: "unsafe", reason: "Model cache entry disappeared during inspection" };
      if (info.isSymbolicLink()) {
        return { ok: false, kind: "unsafe", reason: "Model cache artifact contains a symbolic link" };
      }
      if (entry.name.endsWith(".lock") || entry.name.endsWith(".partial") || entry.name.endsWith(".tmp")) {
        return { ok: false, kind: "ambiguous", reason: `Model cache artifact appears in use or incomplete (${entry.name})` };
      }
      if (info.isDirectory()) {
        if (entry.name.startsWith(".zvec-grep-artifacts-")) {
          return { ok: false, kind: "ambiguous", reason: "Model cache completion marker has an unexpected form" };
        }
        dirs.push({ path: child, relativePath, dev: info.dev, ino: info.ino });
        pending.push({ path: child, relativePath });
        continue;
      }
      if (!info.isFile()) {
        return { ok: false, kind: "unsafe", reason: "Model cache artifact contains a non-regular filesystem entry" };
      }
      const rawFile: RawArtifactFile = {
        path: child,
        relativePath,
        name: entry.name,
        dev: info.dev,
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
        ctimeMs: info.ctimeMs,
      };
      if (entry.name.startsWith(".zvec-grep-artifacts-")) {
        if (!entry.name.endsWith(".complete")) {
          return { ok: false, kind: "ambiguous", reason: "Model cache completion marker has an unexpected form" };
        }
        markers.push(rawFile);
        continue;
      }
      rawFiles.push(rawFile);
    }
  }
  if (markers.length === 0) {
    return {
      ok: false,
      kind: "ambiguous",
      reason: "Model cache artifact has no zg completion marker; refusing to delete unowned data",
    };
  }
  if (markers.length > 1) {
    return {
      ok: false,
      kind: "ambiguous",
      reason: "Model cache artifact has multiple completion markers; refusing ambiguous ownership",
    };
  }
  const markerFile = markers[0]!;
  const parsedMarker = parseCompletionMarker(markerFile.path, markerFile.name);
  if (!parsedMarker.ok) return { ok: false, kind: "ambiguous", reason: parsedMarker.reason };
  const claimed = new Set<string>();
  const ownedFiles: OwnedFile[] = [];
  for (const [key, stamp] of parsedMarker.marker.files) {
    const matches = rawFiles.filter((file) => file.relativePath === key || file.name === key);
    if (matches.length === 0) {
      return {
        ok: false,
        kind: "ambiguous",
        reason: `Model cache completion marker lists a missing artifact file: ${key}`,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        kind: "ambiguous",
        reason: `Model cache completion marker file is ambiguous: ${key}`,
      };
    }
    const match = matches[0]!;
    if (claimed.has(match.path)) {
      return {
        ok: false,
        kind: "ambiguous",
        reason: `Model cache completion marker claims a file more than once: ${key}`,
      };
    }
    if (match.size !== stamp.size || match.mtimeMs !== stamp.mtimeMs || match.ctimeMs !== stamp.ctimeMs) {
      return {
        ok: false,
        kind: "ambiguous",
        reason: `Model cache artifact file does not match completion marker metadata: ${key}`,
      };
    }
    claimed.add(match.path);
    ownedFiles.push(ownedFileOf(match));
  }
  const marker = ownedFileOf(markerFile);
  ownedFiles.sort((left, right) => left.relativePath.localeCompare(right.relativePath));
  const bytes = marker.size + ownedFiles.reduce((total, file) => total + file.size, 0);
  return {
    ok: true,
    artifact: {
      root: path,
      marker,
      files: ownedFiles,
      dirs,
      bytes,
      filesCount: ownedFiles.length + 1,
    },
  };
}

type ModelCacheAnalysis =
  | { readonly kind: "absent" }
  | { readonly kind: "empty" }
  | {
      readonly kind: "owned";
      readonly bytes: number;
      readonly files: number;
      readonly artifacts: readonly OwnedArtifact[];
      readonly modelDirs: readonly OwnedDir[];
      readonly backendDirs: readonly OwnedDir[];
    }
  | { readonly kind: "unsafe"; readonly reason: string }
  | { readonly kind: "ambiguous"; readonly reason: string };

function readSortedDirectory(path: string): { ok: true; entries: { readonly name: string }[] } | { ok: false; reason: string } {
  try {
    const entries = readdirSync(path, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    );
    return { ok: true, entries };
  } catch (error) {
    return { ok: false, reason: `Unable to read directory: ${(error as Error).message}` };
  }
}

function analyzeModelCacheTree(cachePath: string): ModelCacheAnalysis {
  const rootInfo = lstatOrNull(cachePath);
  if (!rootInfo) return { kind: "absent" };
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    return { kind: "unsafe", reason: "Model cache path is not a safe regular directory" };
  }
  const top = readSortedDirectory(cachePath);
  if (!top.ok) return { kind: "unsafe", reason: top.reason };
  if (top.entries.length === 0) return { kind: "empty" };

  let bytes = 0;
  let files = 0;
  const artifacts: OwnedArtifact[] = [];
  const modelDirs: OwnedDir[] = [];
  const backendDirs: OwnedDir[] = [];
  for (const backend of top.entries) {
    if (!KNOWN_CACHE_BACKENDS.has(backend.name)) {
      return { kind: "ambiguous", reason: `Unexpected entry in model cache root (${backend.name})` };
    }
    const backendPath = join(cachePath, backend.name);
    const backendInfo = lstatOrNull(backendPath);
    if (!backendInfo || backendInfo.isSymbolicLink() || !backendInfo.isDirectory()) {
      return { kind: "unsafe", reason: "Model cache backend entry is not a safe regular directory" };
    }
    const models = readSortedDirectory(backendPath);
    if (!models.ok) return { kind: "unsafe", reason: models.reason };
    if (models.entries.length === 0) {
      return { kind: "ambiguous", reason: `Model cache backend directory is empty (${backend.name})` };
    }
    for (const model of models.entries) {
      if (model.name.startsWith(".")) {
        return { kind: "ambiguous", reason: `Unexpected hidden entry in model cache backend (${model.name})` };
      }
      const modelPath = join(backendPath, model.name);
      const modelInfo = lstatOrNull(modelPath);
      if (!modelInfo || modelInfo.isSymbolicLink() || !modelInfo.isDirectory()) {
        return { kind: "unsafe", reason: "Model cache model entry is not a safe regular directory" };
      }
      const revisions = readSortedDirectory(modelPath);
      if (!revisions.ok) return { kind: "unsafe", reason: revisions.reason };
      if (revisions.entries.length === 0) {
        return { kind: "ambiguous", reason: "Model cache model directory has no completed artifacts" };
      }
      for (const revision of revisions.entries) {
        if (revision.name.startsWith(".")) {
          return { kind: "ambiguous", reason: `Unexpected hidden entry in model cache model directory (${revision.name})` };
        }
        const artifactPath = join(modelPath, revision.name);
        const revisionInfo = lstatOrNull(artifactPath);
        if (!revisionInfo || revisionInfo.isSymbolicLink() || !revisionInfo.isDirectory()) {
          return { kind: "unsafe", reason: "Model cache revision entry is not a safe regular directory" };
        }
        const scanned = scanArtifactTree(artifactPath);
        if (!scanned.ok) return scanned;
        bytes += scanned.artifact.bytes;
        files += scanned.artifact.filesCount;
        artifacts.push(scanned.artifact);
        if (!modelDirs.some((entry) => entry.path === modelPath)) {
          modelDirs.push({
            path: modelPath,
            relativePath: model.name,
            dev: modelInfo.dev,
            ino: modelInfo.ino,
          });
        }
        if (!backendDirs.some((entry) => entry.path === backendPath)) {
          backendDirs.push({
            path: backendPath,
            relativePath: backend.name,
            dev: backendInfo.dev,
            ino: backendInfo.ino,
          });
        }
      }
    }
  }
  return { kind: "owned", bytes, files, artifacts, modelDirs, backendDirs };
}

function indexStats(storage: string): TreeStats {
  const info = lstatOrNull(storage);
  if (!info) return { bytes: 0, files: 0, safe: true };
  if (info.isSymbolicLink() || !info.isDirectory()) {
    return { bytes: 0, files: 0, safe: false, reason: "Workspace index directory is not a safe directory" };
  }
  let entries;
  try {
    entries = readdirSync(storage, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name));
  } catch (error) {
    return { bytes: 0, files: 0, safe: false, reason: `Unable to read workspace index: ${(error as Error).message}` };
  }
  let bytes = 0;
  let files = 0;
  let safe = true;
  let reason: string | undefined;
  for (const entry of entries) {
    if (entry.name === PRIVATE_ARTIFACT_DIR) continue;
    const child = treeStats(join(storage, entry.name));
    bytes += child.bytes;
    files += child.files;
    if (!child.safe && safe) {
      safe = false;
      reason = child.reason;
    }
  }
  return { bytes, files, safe, ...(reason !== undefined ? { reason } : {}) };
}

function blockedReason(state: IndexState): string | undefined {
  if (state.kind === "remote" || state.kind === "incompatible" || state.kind === "unknown") {
    return `Index cleanup is blocked for ${state.kind} state: ${state.reason}`;
  }
  return undefined;
}

export async function storageUsage(project: Project, context?: StorageContext): Promise<Usage> {
  const root = canonicalProjectRoot(project);
  const storage = join(root, ".zvec-grep");
  const state = await inspect(inspectOnlyEngine(context), { root } as Scope, new AbortController().signal);
  const blocked = blockedReason(state);
  const stats = indexStats(storage);
  let index: StorageUsageItem;
  if (blocked) {
    index = {
      target: "project-index",
      path: storage,
      bytes: stats.bytes,
      files: stats.files,
      ownership: "project",
      removable: false,
      reason: blocked,
    };
  } else if (state.kind === "absent") {
    index = {
      target: "project-index",
      path: storage,
      bytes: 0,
      files: 0,
      ownership: "project",
      removable: false,
      reason: "No project index is retained",
    };
  } else if (!stats.safe) {
    index = {
      target: "project-index",
      path: storage,
      bytes: stats.bytes,
      files: stats.files,
      ownership: "project",
      removable: false,
      reason: stats.reason ?? "Unsafe index path",
    };
  } else {
    index = {
      target: "project-index",
      path: storage,
      bytes: stats.bytes,
      files: stats.files,
      ownership: "project",
      removable: true,
    };
  }

  const target = await resolveModelCacheTarget(root, context);
  let modelCache: StorageUsageItem;
  if (target.kind !== "configured") {
    modelCache = {
      target: "model-cache",
      path: "",
      bytes: 0,
      files: 0,
      ownership: "shared-local",
      removable: false,
      reason: target.reason,
    };
  } else {
    const danger = isDangerousCachePath(target.path, root, target.home) ?? cachePathAncestorIssue(target.path);
    if (danger) {
      modelCache = {
        target: "model-cache",
        path: target.path,
        bytes: 0,
        files: 0,
        ownership: "shared-local",
        removable: false,
        reason: danger,
      };
    } else if (!context) {
      modelCache = {
        target: "model-cache",
        path: target.path,
        bytes: 0,
        files: 0,
        ownership: "shared-local",
        removable: false,
        reason: "Configured shell context is unavailable",
      };
    } else {
      const presence = await inspectModelCachePresence(target.path, context, root);
      if (presence.kind === "unavailable" || presence.kind === "inaccessible") {
        modelCache = {
          target: "model-cache",
          path: target.path,
          bytes: 0,
          files: 0,
          ownership: "shared-local",
          removable: false,
          reason: presence.reason,
        };
      } else if (presence.kind === "absent") {
        modelCache = {
          target: "model-cache",
          path: target.path,
          bytes: 0,
          files: 0,
          ownership: "shared-local",
          removable: false,
          reason: "No model cache is retained",
        };
      } else {
        const analysis = analyzeModelCacheTree(target.path);
        if (analysis.kind === "owned") {
          modelCache = {
            target: "model-cache",
            path: target.path,
            bytes: analysis.bytes,
            files: analysis.files,
            ownership: "shared-local",
            removable: true,
          };
        } else if (analysis.kind === "absent" || analysis.kind === "empty") {
          modelCache = {
            target: "model-cache",
            path: target.path,
            bytes: 0,
            files: 0,
            ownership: "shared-local",
            removable: false,
            reason: "No model cache is retained",
          };
        } else {
          modelCache = {
            target: "model-cache",
            path: target.path,
            bytes: 0,
            files: 0,
            ownership: "shared-local",
            removable: false,
            reason: analysis.reason,
          };
        }
      }
    }
  }

  return Object.freeze({
    projectRoot: root,
    index,
    modelCache,
    totalBytes: index.bytes + modelCache.bytes,
  });
}

async function withCleanupLock<T>(
  project: Project,
  lockTimeoutMs: number,
  action: () => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, lockTimeoutMs));
  try {
    return await withIndexLock(project, controller.signal, async () => {
      clearTimeout(timer);
      return action();
    });
  } catch (error) {
    if (error instanceof EngineCancelledError || error instanceof IndexLockBusyError) {
      throw new StorageError(
        "ZG_STORAGE_BUSY",
        "Project index is in use; cleanup was not performed. Try again after active indexing finishes.",
        { cause: error },
      );
    }
    if (error instanceof StorageError) throw error;
    throw new StorageError("ZG_STORAGE_FAILED", `Cleanup failed: ${(error as Error).message}`, { cause: error });
  } finally {
    clearTimeout(timer);
  }
}

function ensurePrivateLockDirectory(path: string): void {
  let info = lstatOrNull(path);
  if (!info) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new IndexLockBusyError(`Unable to create shared cache lock directory: ${(error as Error).message}`, {
          cause: error,
        });
      }
    }
    info = lstatOrNull(path);
  }
  if (!info) throw new IndexLockBusyError("Shared cache lock directory could not be created");
  if (info.isSymbolicLink()) throw new IndexLockBusyError("Shared cache lock directory must not be a symbolic link");
  if (!info.isDirectory()) throw new IndexLockBusyError("Shared cache lock destination is not a directory");
}

function modelCacheLockDatabasePath(cachePath: string): string {
  const agentRoot = getAgentDir();
  ensurePrivateLockDirectory(agentRoot);
  const extensionDir = join(agentRoot, "pi-zvec-grep");
  ensurePrivateLockDirectory(extensionDir);
  const lockDirectory = join(extensionDir, "cache-locks");
  ensurePrivateLockDirectory(lockDirectory);
  const digest = createHash("sha256").update(resolve(cachePath)).digest("hex");
  const databasePath = join(lockDirectory, `${digest}.sqlite`);
  const info = lstatOrNull(databasePath);
  if (info) {
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new IndexLockBusyError("Shared cache lock database must be a regular file");
    }
    return databasePath;
  }
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(databasePath, fsConstants.O_RDWR | fsConstants.O_CREAT | noFollow, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      throw new IndexLockBusyError(`Unable to create shared cache lock database: ${(error as Error).message}`, {
        cause: error,
      });
    }
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Opening the database below will surface any remaining failure.
      }
    }
  }
  const created = lstatOrNull(databasePath);
  if (!created || created.isSymbolicLink() || !created.isFile()) {
    throw new IndexLockBusyError("Shared cache lock database is not a safe regular file");
  }
  return databasePath;
}

const SHARED_CACHE_LOCK_DIRECTORY = ".pi-zg-cache-locks";

/**
 * Shared model-cache coordination cannot be established from this process.
 *
 * Confirmed cleanup must refuse instead of deleting a cache that other sessions may be using.
 */
class SharedCacheLockUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SharedCacheLockUnavailableError";
  }
}

function ensureSharedLockDirectory(path: string, reason: string): void {
  const unavailable = (message: string, cause?: unknown): SharedCacheLockUnavailableError =>
    new SharedCacheLockUnavailableError(`${reason}: ${message}`, cause !== undefined ? { cause } : undefined);
  let info = lstatOrNull(path);
  if (!info) {
    try {
      // Never recursive: a missing ancestor (for example a shell-only /dev-cache) is never created.
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw unavailable(`unable to create the shared lock directory (${(error as Error).message})`, error);
      }
    }
    info = lstatOrNull(path);
  }
  if (!info) throw unavailable("the shared lock directory could not be created");
  if (info.isSymbolicLink()) throw unavailable("the shared lock directory must not be a symbolic link");
  if (!info.isDirectory()) throw unavailable("the shared lock destination is not a directory");
}

function ensureSharedLockDatabaseFile(databasePath: string, reason: string): string {
  const unavailable = (message: string, cause?: unknown): SharedCacheLockUnavailableError =>
    new SharedCacheLockUnavailableError(`${reason}: ${message}`, cause !== undefined ? { cause } : undefined);
  const info = lstatOrNull(databasePath);
  if (info) {
    if (info.isSymbolicLink() || !info.isFile()) {
      throw unavailable("the shared lock database must be a regular file");
    }
    return databasePath;
  }
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(databasePath, fsConstants.O_RDWR | fsConstants.O_CREAT | noFollow, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw unavailable(`unable to create the shared lock database (${(error as Error).message})`, error);
    }
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Opening the database below will surface any remaining failure.
      }
    }
  }
  const created = lstatOrNull(databasePath);
  if (!created || created.isSymbolicLink() || !created.isFile()) {
    throw unavailable("the shared lock database is not a safe regular file");
  }
  return databasePath;
}

/**
 * Lock identity shared by every process that consumes one physical model cache.
 *
 * Sessions with different Pi agent directories still share one cache, so coordination is keyed by the
 * physical cache path and stored next to it instead of inside a process-private agent directory, and
 * the lock file is never unlinked so every waiter shares one inode. Only an already existing safe
 * parent receives the private lock directory, so a shell-only cache is never materialized on a host
 * that cannot see it.
 */
function sharedModelCacheLockDatabasePath(cachePath: string): string {
  const reason = "shared model cache coordination is unavailable";
  const normalized = resolve(cachePath);
  if (!isAbsolute(cachePath) || normalized !== cachePath || /[\u0000-\u001f\u007f]/.test(cachePath)) {
    throw new SharedCacheLockUnavailableError(`${reason}: the cache path is not a safe absolute path`);
  }
  const parsed = parse(normalized);
  if (parsed.root === normalized) {
    throw new SharedCacheLockUnavailableError(`${reason}: the cache path may not be the filesystem root`);
  }
  const parentInfo = lstatOrNull(parsed.dir);
  if (!parentInfo) {
    throw new SharedCacheLockUnavailableError(`${reason}: the cache parent directory is not visible to this process`);
  }
  if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
    throw new SharedCacheLockUnavailableError(`${reason}: the cache parent directory is not a safe directory`);
  }
  let physicalParent: string;
  try {
    physicalParent = realpathSync(parsed.dir);
    if (!statSync(physicalParent).isDirectory()) throw new Error("the resolved cache parent is not a directory");
  } catch (error) {
    throw new SharedCacheLockUnavailableError(
      `${reason}: the cache parent directory could not be resolved (${(error as Error).message})`,
      { cause: error },
    );
  }
  const identity = join(physicalParent, parsed.base);
  const lockDirectory = join(physicalParent, SHARED_CACHE_LOCK_DIRECTORY);
  ensureSharedLockDirectory(lockDirectory, reason);
  const digest = createHash("sha256").update(identity).digest("hex");
  return ensureSharedLockDatabaseFile(join(lockDirectory, `${digest}.sqlite`), reason);
}

function readerModelCacheLockDatabasePath(cachePath: string): string {
  try {
    return sharedModelCacheLockDatabasePath(cachePath);
  } catch (error) {
    if (!(error instanceof SharedCacheLockUnavailableError)) throw error;
    // Ordinary host Pi plus dev-shell execution keeps working when this process cannot reach the shared
    // cache identity; it keeps a private per-agent lock and can never delete a shared cache.
    return modelCacheLockDatabasePath(cachePath);
  }
}

function sqliteBusyError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "errcode" in error) {
    const value = (error as { errcode?: unknown }).errcode;
    if (value === 5 || value === 6) return true;
  }
  return error instanceof Error && /database is locked/i.test(error.message);
}

function waitForCacheLockRetry(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new EngineCancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new EngineCancelledError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, 15);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function withModelCacheLockMode<T>(
  cachePath: string,
  mode: "shared" | "exclusive",
  signal: AbortSignal,
  action: () => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw new EngineCancelledError();
  // Confirmed cleanup only proceeds on the identity shared by every consumer of the physical cache.
  const databasePath =
    mode === "exclusive" ? sharedModelCacheLockDatabasePath(cachePath) : readerModelCacheLockDatabasePath(cachePath);
  let database: DatabaseSync;
  try {
    database = new DatabaseSync(databasePath, { timeout: 0 });
  } catch (error) {
    throw new IndexLockBusyError(`Shared cache lock database cannot be opened: ${(error as Error).message}`, {
      cause: error,
    });
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      database.exec("ROLLBACK");
    } catch {
      // Transaction may not have started or may already be rolled back.
    }
    try {
      database.close();
    } catch {
      // Process exit still releases any kernel lock if close fails.
    }
  };
  try {
    for (;;) {
      if (signal.aborted) throw new EngineCancelledError();
      try {
        if (mode === "exclusive") {
          database.exec("BEGIN EXCLUSIVE");
        } else {
          database.exec("BEGIN DEFERRED");
          try {
            database.prepare("SELECT count(*) AS count FROM sqlite_schema").get();
          } catch (error) {
            try {
              database.exec("ROLLBACK");
            } catch {
              // The transaction may not have acquired a shared lock yet.
            }
            throw error;
          }
        }
        break;
      } catch (error) {
        if (!sqliteBusyError(error)) {
          throw new IndexLockBusyError(`Shared cache exclusion cannot be assured: ${(error as Error).message}`, {
            cause: error,
          });
        }
        await waitForCacheLockRetry(signal);
      }
    }
    if (signal.aborted) throw new EngineCancelledError();
    let outcome: { value: T };
    try {
      const value = await action();
      outcome = { value };
    } finally {
      release();
    }
    if (signal.aborted) throw new EngineCancelledError();
    return outcome.value;
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Serializes shared model-cache cleanup by physical cache identity across projects and processes using
 * an extension-private SQLite lock stored next to the cache, so sessions with different Pi agent
 * directories still exclude each other. The lock file is never unlinked so waiters share one inode.
 * Cleanup refuses when that shared identity cannot be assured.
 */
export async function withModelCacheLock<T>(
  cachePath: string,
  signal: AbortSignal,
  action: () => Promise<T>,
): Promise<T> {
  return withModelCacheLockMode(cachePath, "exclusive", signal, action);
}

/**
 * Holds shared model-cache use across independent searches, rescans and builds without serializing
 * them, while excluding confirmed cache cleanup. A process that cannot reach the shared cache identity
 * keeps working through its private per-agent lock and can never delete a shared cache.
 */
export async function withModelCacheReadLock<T>(
  cachePath: string,
  signal: AbortSignal,
  action: () => Promise<T>,
): Promise<T> {
  return withModelCacheLockMode(cachePath, "shared", signal, action);
}

const CACHE_LOCK_MARKER = `${STORAGE_PROBE_MARKER}CACHE_LOCK=`;

interface ShellCacheLockOutcome {
  readonly outcome: "locked" | "busy" | "absent" | "unavailable";
  readonly id?: string;
}

interface ShellCacheLockHandle extends ShellCacheLockOutcome {
  /** True once the configured-shell holder ended, which releases its kernel lock. */
  lost(): boolean;
  release(): Promise<void>;
}

function parseShellCacheLockOutcome(output: string): ShellCacheLockOutcome | undefined {
  for (const line of output.split(/\r?\n/)) {
    if (!line.startsWith(CACHE_LOCK_MARKER)) continue;
    const value = line.slice(CACHE_LOCK_MARKER.length);
    if (value === "absent" || value === "busy" || value === "unavailable") return { outcome: value };
    if (value.startsWith("locked:")) {
      const id = value.slice("locked:".length);
      return /^\d+:\d+$/.test(id) ? { outcome: "locked", id } : { outcome: "unavailable" };
    }
    return { outcome: "unavailable" };
  }
  return undefined;
}

/**
 * Exclusive kernel coordination on the actual confirmed model cache directory, held in the consuming
 * configured shell for as long as this process deletes.
 *
 * The lock belongs to the cache directory inode, so every invocation that uses the same physical cache
 * through any path spelling, view or namespace is excluded, including invocations this process cannot
 * see. Nothing is created: the holder only opens the directory cleanup is about to delete from and
 * gives the lock back when this process stops deleting or exits.
 *
 * The holder's lifetime is bound to the caller's control pipe (descriptor 3) instead of a process id:
 * a consuming shell that runs in its own process namespace cannot see this host process id, so polling
 * it would end the holder while the caller is still deleting. Closing that pipe — release, normal exit
 * or crash — ends the holder and releases the kernel lock.
 *
 * The reported identity comes from the open descriptor (`/proc/self/fd/9`), never from re-stating the
 * pathname: a pathname that changed after acquiring would let the holder claim a different object.
 * Announcing is gated on a positive control: the holder must first read this process's nonce from that pipe,
 * so a wrapper that drops or replaces descriptor 3 reports that coordination is unavailable instead of a
 * lock it may not actually be holding.
 */
async function acquireShellModelCacheLock(
  context: StorageContext,
  cwd: string,
  targetPath: string,
  timeoutMs: number,
): Promise<ShellCacheLockHandle> {
  const waitSeconds = (Math.max(50, timeoutMs) / 1000).toFixed(2);
  // Fresh per acquisition, so a holder can never be satisfied by a token from an earlier attempt.
  const controlNonce = randomBytes(16).toString("hex");
  const report = (value: string): string => `printf '%s%s\\n' ${quoteShellArg(CACHE_LOCK_MARKER)} ${value}`;
  const command = [
    `__pi_zg_lock_target=${quoteShellArg(targetPath)}`,
    `if [ ! -d "$__pi_zg_lock_target" ]; then ${report("absent")}; exit 0; fi`,
    `if ! command -v flock >/dev/null 2>&1; then ${report("unavailable")}; exit 0; fi`,
    // Positive control before any announcement: the holder may claim nothing until it has answered this
    // process's one-time nonce on its own control descriptor. A configured wrapper that closes, replaces or
    // ignores descriptor 3 then reports "unavailable" instead of announcing a lock whose kernel hold may
    // already have ended, and confirmed cleanup refuses without deleting anything.
    `if IFS= read -r __pi_zg_control <&3 2>/dev/null && [ "$__pi_zg_control" = ${quoteShellArg(controlNonce)} ]; then`,
    `  if ! { exec 9<"$__pi_zg_lock_target"; } 2>/dev/null; then ${report("unavailable")}; exit 0; fi`,
    `  if ! flock -x -w ${waitSeconds} 9 2>/dev/null; then ${report("busy")}; exit 0; fi`,
    `  __pi_zg_lock_id=$(stat -L -c '%d:%i' /proc/self/fd/9 2>/dev/null) || __pi_zg_lock_id=""`,
    `  if [ -z "$__pi_zg_lock_id" ]; then ${report("unavailable")}; exit 0; fi`,
    `  ${report('"locked:$__pi_zg_lock_id"')}`,
    `  while IFS= read -r __pi_zg_control <&3; do :; done`,
    `  exit 0`,
    `fi`,
    `${report("unavailable")}`,
    `exit 0`,
  ].join("\n");
  const shellConfig = getShellConfig(context.shellPath);
  const transport = shellConfig.commandTransport ?? "argv";
  const fullCommand = context.commandPrefix ? `${context.commandPrefix}\n${command}` : command;
  const env = shellEnvironment();
  const child = spawn(
    shellConfig.shell,
    transport === "argv" ? [...shellConfig.args, fullCommand] : shellConfig.args,
    {
      cwd,
      detached: process.platform !== "win32",
      env: transport === "env" ? { ...env, [SHELL_COMMAND_ENV_VAR]: fullCommand } : env,
      stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  if (transport === "stdin") {
    child.stdin?.on("error", () => {});
    child.stdin?.end(fullCommand);
  }
  const control = child.stdio[3] ?? null;
  control?.on("error", () => {});
  // The holder's positive control: it must read this exact nonce from descriptor 3 before it may announce
  // anything. A holder that cannot read it answers "unavailable" and cleanup refuses instead of deleting.
  if (control !== null && "write" in control && typeof control.write === "function") {
    try {
      control.write(`${controlNonce}\n`);
    } catch {
      // A failed write leaves the holder unable to prove the control channel; it reports it as unavailable.
    }
  }
  let output = "";
  let settled = false;
  let announce: ((value: ShellCacheLockOutcome) => void) | undefined;
  const announced = new Promise<ShellCacheLockOutcome>((resolvePromise) => {
    announce = resolvePromise;
  });
  const read = (): ShellCacheLockOutcome | undefined => parseShellCacheLockOutcome(output);
  const onData = (data: Buffer): void => {
    if (output.length < 16 * 1024) output += data.toString("utf8");
    const outcome = read();
    if (outcome !== undefined) announce?.(outcome);
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  const exec = new Promise<void>((resolvePromise) => {
    child.once("exit", () => resolvePromise());
    child.once("error", () => resolvePromise());
  }).then(() => {
    settled = true;
  });
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"timeout">((resolvePromise) => {
    timer = setTimeout(() => resolvePromise("timeout"), Math.max(1, timeoutMs) + 2_000);
    timer.unref();
  });
  const raced = await Promise.race([
    announced,
    exec.then(() => read() ?? { outcome: "unavailable" as const }),
    deadline,
  ]);
  if (timer) clearTimeout(timer);
  const outcome: ShellCacheLockOutcome = raced === "timeout" ? { outcome: "unavailable" } : raced;
  return {
    outcome: outcome.outcome,
    ...(outcome.id !== undefined ? { id: outcome.id } : {}),
    lost: () => settled,
    release: async () => {
      control?.destroy();
      await Promise.race([
        exec,
        new Promise<void>((resolvePromise) => {
          const releaseTimer = setTimeout(resolvePromise, 2_000);
          releaseTimer.unref();
        }),
      ]);
      if (child.exitCode === null && child.signalCode === null && child.pid !== undefined) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // The holder already ended.
        }
      }
      settled = true;
    },
  };
}

const PINNED_WORKSPACE_LOCK_FILES: ReadonlySet<string> = new Set(["home", "read-cache", "write-intent"]);
// Pinned zg 0.3.1 native index storage names per location, verified against synthetic builds with graph enabled
// and disabled. A name that is native somewhere else is not native here, so every other location fails closed.
const PINNED_INDEX_FILES = /^(?:schema\.json|storage\.lock|file-ids\.json)$/;
const PINNED_GRAPH_FILES = /^graph\.sqlite$/;
const PINNED_FAMILY_FILES = /^(?:LOCK|del\.\d+|manifest\.\d+)$/;
const PINNED_SHARD_FILES = /^scalar\.\d+\.ipc$/;
const PINNED_FRAGMENT_SHARD_FILES = /^(?:scalar\.\d+\.ipc|embedding\.index\.\d+\.proxima)$/;
const PINNED_SHARD_DIRECTORIES = /^scalar\.index\.\d+\.rocksdb$/;
const PINNED_FRAGMENT_SHARD_DIRECTORIES = /^(?:scalar\.index\.\d+|fts\.\d+)\.rocksdb$/;
const PINNED_ROCKSDB_FILES = /^(?:CURRENT|IDENTITY|LOCK|LOG|MANIFEST-\d+|OPTIONS-\d+|\d{6}\.(?:log|sst))$/;
const PINNED_FRAGMENTS_DIRECTORY = /^fragments_[0-9a-f]{4}$/;
const MAX_PINNED_WORKSPACE_ENTRIES = 200_000;

type PinnedDirectoryKind =
  | "workspace"
  | "locks"
  | "index"
  | "graph"
  | "family"
  | "fragment-family"
  | "shard"
  | "fragment-shard"
  | "rocksdb";

type PinnedEntryRule =
  | { readonly type: "file" }
  | { readonly type: "directory"; readonly child: PinnedDirectoryKind }
  | { readonly type: "blocked"; readonly reason: string }
  | { readonly type: "unknown" };

function pinnedEntryRule(kind: PinnedDirectoryKind, name: string): PinnedEntryRule {
  switch (kind) {
    case "workspace":
      if (name === "manifest.json") return { type: "file" };
      if (name === "index") return { type: "directory", child: "index" };
      if (name === "locks") return { type: "directory", child: "locks" };
      if (name === "temp") return { type: "blocked", reason: "workspace has native temporary build state" };
      return { type: "unknown" };
    case "locks":
      return PINNED_WORKSPACE_LOCK_FILES.has(name) ? { type: "file" } : { type: "unknown" };
    case "index":
      if (PINNED_INDEX_FILES.test(name)) return { type: "file" };
      if (name === "optimize.pending") {
        return { type: "blocked", reason: "workspace index has a native optimize retry marker" };
      }
      if (name === "directories" || name === "entities" || name === "files") {
        return { type: "directory", child: "family" };
      }
      if (PINNED_FRAGMENTS_DIRECTORY.test(name)) return { type: "directory", child: "fragment-family" };
      if (name === "graph") return { type: "directory", child: "graph" };
      return { type: "unknown" };
    case "graph":
      return PINNED_GRAPH_FILES.test(name) ? { type: "file" } : { type: "unknown" };
    case "family":
    case "fragment-family": {
      if (PINNED_FAMILY_FILES.test(name)) return { type: "file" };
      if (/^\d+$/.test(name)) return { type: "directory", child: kind === "family" ? "shard" : "fragment-shard" };
      if (/^idmap\.\d+$/.test(name)) return { type: "directory", child: "rocksdb" };
      return { type: "unknown" };
    }
    case "shard":
    case "fragment-shard": {
      const fragments = kind === "fragment-shard";
      if ((fragments ? PINNED_FRAGMENT_SHARD_FILES : PINNED_SHARD_FILES).test(name)) return { type: "file" };
      if ((fragments ? PINNED_FRAGMENT_SHARD_DIRECTORIES : PINNED_SHARD_DIRECTORIES).test(name)) {
        return { type: "directory", child: "rocksdb" };
      }
      return { type: "unknown" };
    }
    case "rocksdb":
      return PINNED_ROCKSDB_FILES.test(name) ? { type: "file" } : { type: "unknown" };
  }
}

interface WorkspaceCleanupPlan {
  readonly files: readonly OwnedFile[];
  readonly directories: readonly OwnedDir[];
}

function readWorkspaceDirectory(path: string): { name: string }[] {
  try {
    return readdirSync(path, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name));
  } catch (error) {
    throw new StorageError("ZG_STORAGE_FAILED", `Unable to list workspace index: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

/**
 * Verifies one native workspace directory against the pinned layout for its location and records exactly the
 * verified regular files and directories a cleanup may remove.
 *
 * An unrecognized entry means ownership cannot be proven and is refused; a name used with the wrong type, a
 * symbolic link or any other non-regular entry is a malformed entry and is treated as unsafe. Nothing is deleted
 * while the tree is walked, so a refusal leaves every byte in place.
 */
function collectPinnedDirectory(
  dir: string,
  kind: PinnedDirectoryKind,
  storage: string,
  plan: { files: OwnedFile[]; directories: OwnedDir[] },
  budget: { visited: number },
): void {
  for (const entry of readWorkspaceDirectory(dir)) {
    if (kind === "workspace" && entry.name === PRIVATE_ARTIFACT_DIR) continue;
    budget.visited += 1;
    if (budget.visited > MAX_PINNED_WORKSPACE_ENTRIES) {
      throw new StorageError("ZG_STORAGE_BLOCKED", "Refusing cleanup: workspace index exceeds the pinned layout size");
    }
    const child = join(dir, entry.name);
    const info = lstatOrNull(child);
    if (!info) {
      throw new StorageError("ZG_STORAGE_UNSAFE", "Workspace index entry disappeared before deletion; cleanup refused");
    }
    if (info.isSymbolicLink()) {
      throw new StorageError("ZG_STORAGE_UNSAFE", "Workspace index contains a symbolic link");
    }
    const rule = pinnedEntryRule(kind, entry.name);
    if (rule.type === "blocked") {
      throw new StorageError("ZG_STORAGE_BLOCKED", `Refusing cleanup: ${rule.reason}`);
    }
    if (info.isDirectory()) {
      if (rule.type === "file") {
        throw new StorageError("ZG_STORAGE_UNSAFE", `Workspace index entry ${entry.name} is not a regular file`);
      }
      if (rule.type === "unknown") {
        // The native lock directory holds only files, so a directory there is malformed rather than unrecognized.
        if (kind === "locks") {
          throw new StorageError("ZG_STORAGE_UNSAFE", `Workspace lock entry ${entry.name} is not a regular file`);
        }
        const label = kind === "workspace" ? "ambiguous workspace index entry" : "workspace index directory";
        throw new StorageError("ZG_STORAGE_BLOCKED", `Refusing cleanup: unrecognized ${label} ${entry.name}`);
      }
      plan.directories.push({ path: child, relativePath: relative(storage, child), dev: info.dev, ino: info.ino });
      collectPinnedDirectory(child, rule.child, storage, plan, budget);
      continue;
    }
    if (!info.isFile()) {
      throw new StorageError("ZG_STORAGE_UNSAFE", "Workspace index contains a non-regular filesystem entry");
    }
    if (rule.type === "directory") {
      throw new StorageError("ZG_STORAGE_UNSAFE", `Workspace index entry ${entry.name} is not a directory`);
    }
    if (rule.type === "unknown") {
      const label =
        kind === "workspace"
          ? "ambiguous workspace index entry"
          : kind === "locks"
            ? "workspace lock entry"
            : "workspace index file";
      throw new StorageError("ZG_STORAGE_BLOCKED", `Refusing cleanup: unrecognized ${label} ${entry.name}`);
    }
    plan.files.push({
      path: child,
      relativePath: relative(storage, child),
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
    });
  }
}

/**
 * Returns the verified native files and directories a confirmed cleanup may remove, or refuses without deleting
 * anything. The whole deletable workspace is verified first, so unrecognized nested data, malformed entry types
 * and native temporary or pending state can never be removed by this cleanup.
 */
function planPinnedWorkspaceCleanup(storage: string): WorkspaceCleanupPlan {
  const plan = { files: [] as OwnedFile[], directories: [] as OwnedDir[] };
  collectPinnedDirectory(storage, "workspace", storage, plan, { visited: 0 });
  // Directories are pruned deepest first, so each one is removed only once its verified children are gone.
  const directories = [...plan.directories].sort((left, right) => {
    const depth = right.path.split(sep).length - left.path.split(sep).length;
    return depth !== 0 ? depth : right.path.length - left.path.length;
  });
  return { files: plan.files, directories };
}

function isPathInside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function assertPinnedFile(targetRoot: string, file: OwnedFile, subject = "Model cache artifact"): void {
  if (!isPathInside(targetRoot, file.path)) {
    throw new StorageError("ZG_STORAGE_BLOCKED", "Refusing cleanup outside the confirmed model cache root");
  }
  const info = lstatOrNull(file.path);
  if (
    !info ||
    info.isSymbolicLink() ||
    !info.isFile() ||
    info.dev !== file.dev ||
    info.ino !== file.ino ||
    info.size !== file.size ||
    info.mtimeMs !== file.mtimeMs ||
    info.ctimeMs !== file.ctimeMs
  ) {
    throw new StorageError("ZG_STORAGE_BLOCKED", `${subject} changed before deletion; cleanup refused`);
  }
}

function assertPinnedDirectory(targetRoot: string, dir: OwnedDir, subject = "Model cache directory"): void {
  if (dir.path !== targetRoot && !isPathInside(targetRoot, dir.path)) {
    throw new StorageError("ZG_STORAGE_BLOCKED", "Refusing cleanup outside the confirmed model cache root");
  }
  const info = lstatOrNull(dir.path);
  if (!info || info.isSymbolicLink() || !info.isDirectory() || info.dev !== dir.dev || info.ino !== dir.ino) {
    throw new StorageError("ZG_STORAGE_BLOCKED", `${subject} changed before deletion; cleanup refused`);
  }
}

function deletionError(
  removed: number,
  total: number,
  message: string,
  options?: { readonly cause?: unknown; readonly code?: "ZG_STORAGE_BLOCKED" | "ZG_STORAGE_FAILED" },
  label = "Model cache cleanup",
): StorageError {
  const code = options?.code ?? "ZG_STORAGE_FAILED";
  const errorOptions = options?.cause !== undefined ? { cause: options.cause } : undefined;
  if (removed > 0 && removed < total) {
    return new StorageError(
      "ZG_STORAGE_FAILED",
      `${label} partially completed (removed ${removed} of ${total} owned items): ${message}`,
      errorOptions,
    );
  }
  if (removed > 0 && removed === total) {
    return new StorageError(
      "ZG_STORAGE_FAILED",
      `${label} failed after removing all ${total} owned items: ${message}`,
      errorOptions,
    );
  }
  return new StorageError(
    code,
    code === "ZG_STORAGE_BLOCKED" ? message : `${label} failed before removing any owned items: ${message}`,
    errorOptions,
  );
}

async function cleanupProjectIndex(
  project: Project,
  root: string,
  options: CleanupOptions,
): Promise<void> {
  const storage = join(root, ".zvec-grep");
  const expectedTargetPath = options.expectedTargetPath;
  const context = options.context;
  if (expectedTargetPath !== undefined) {
    let expected: string;
    try {
      assertNoControlCharacters(expectedTargetPath, "Confirmed project index target");
      if (!isAbsolute(expectedTargetPath)) {
        throw new StorageError("ZG_STORAGE_DENIED", "Confirmed project index target must be an absolute path");
      }
      expected = resolve(expectedTargetPath);
    } catch (error) {
      if (error instanceof StorageError) throw error;
      throw new StorageError("ZG_STORAGE_DENIED", "Confirmed project index target is invalid");
    }
    if (expected !== storage) {
      throw new StorageError(
        "ZG_STORAGE_DENIED",
        "Confirmed project index target changed; cleanup refused without deleting anything",
      );
    }
  }
  const storageInfo = lstatOrNull(storage);
  if (!storageInfo) return;
  if (storageInfo.isSymbolicLink() || !storageInfo.isDirectory()) {
    throw new StorageError("ZG_STORAGE_UNSAFE", "Workspace index directory is not a safe regular directory");
  }
  const inspectEngine = inspectOnlyEngine(context);
  const inspectionSignal = new AbortController().signal;
  const localOnlyPolicy: Promise<LocalOnlyPolicy> | undefined = inspectEngine.shell
    ? probeLocalOnly(inspectEngine.shell, root, inspectionSignal)
    : undefined;
  const initialState = await inspect(inspectEngine, { root } as Scope, inspectionSignal, localOnlyPolicy);
  const initialBlocked = blockedReason(initialState);
  if (initialBlocked) throw new StorageError("ZG_STORAGE_BLOCKED", initialBlocked);
  if (initialState.kind === "absent") return;

  // Release any idle owned warm server for this project before acquiring the exclusive cleanup lock;
  // active readers remain protected by withIndexReadLock and cause cleanup to report busy.
  await defaultWarmManager.invalidateRoot(root, { onlyIfIdle: true });

  await withCleanupLock(project, options.lockTimeoutMs ?? CLEANUP_LOCK_TIMEOUT_MS, async () => {
    const lockedInfo = lstatOrNull(storage);
    if (!lockedInfo) return;
    if (lockedInfo.isSymbolicLink() || !lockedInfo.isDirectory()) {
      throw new StorageError("ZG_STORAGE_UNSAFE", "Workspace index directory changed to an unsafe path");
    }
    const lockedState = await inspect(inspectEngine, { root } as Scope, inspectionSignal, localOnlyPolicy);
    const blocked = blockedReason(lockedState);
    if (blocked) throw new StorageError("ZG_STORAGE_BLOCKED", blocked);
    if (lockedState.kind === "absent") return;
    if (lockedState.kind !== "compatible-local") {
      throw new StorageError("ZG_STORAGE_BLOCKED", `Index cleanup is not allowed for ${lockedState.kind} state`);
    }

    // Everything deletable is verified against the pinned native layout for its location before the first deletion.
    const plan = planPinnedWorkspaceCleanup(storage);
    const total = plan.files.length + plan.directories.length;
    let removed = 0;
    // Only the verified files are unlinked and only empty directories are removed, so anything that appears after
    // the verification stays behind instead of being removed recursively together with its parent directory.
    for (const file of plan.files) {
      try {
        assertPinnedFile(storage, file, "Workspace index file");
      } catch (error) {
        throw deletionError(
          removed,
          total,
          (error as Error).message,
          { cause: error, code: "ZG_STORAGE_BLOCKED" },
          "Project index cleanup",
        );
      }
      try {
        await rm(file.path, { force: false });
      } catch (error) {
        throw deletionError(
          removed,
          total,
          `Unable to remove verified workspace file ${file.relativePath}: ${(error as Error).message}`,
          { cause: error },
          "Project index cleanup",
        );
      }
      removed += 1;
    }
    for (const dir of plan.directories) {
      try {
        assertPinnedDirectory(storage, dir, "Workspace index directory");
      } catch (error) {
        throw deletionError(
          removed,
          total,
          (error as Error).message,
          { cause: error, code: "ZG_STORAGE_BLOCKED" },
          "Project index cleanup",
        );
      }
      try {
        await rmdir(dir.path);
      } catch (error) {
        throw deletionError(
          removed,
          total,
          `Unable to remove verified workspace directory ${dir.relativePath}: ${(error as Error).message}`,
          { cause: error },
          "Project index cleanup",
        );
      }
      removed += 1;
    }
  });
}

async function cleanupModelCache(root: string, options: CleanupOptions): Promise<void> {
  const expectedRaw = options.expectedTargetPath;
  if (typeof expectedRaw !== "string" || expectedRaw.trim().length === 0) {
    throw new StorageError(
      "ZG_STORAGE_DENIED",
      "Model cache cleanup requires the exact confirmed target path shown to the user",
    );
  }
  assertNoControlCharacters(expectedRaw, "Confirmed model cache target");
  if (!isAbsolute(expectedRaw)) {
    throw new StorageError("ZG_STORAGE_DENIED", "Confirmed model cache target must be an absolute path");
  }
  const expectedPath = resolve(expectedRaw);

  const target = await resolveModelCacheTarget(root, options.context);
  if (target.kind !== "configured" || !options.context) {
    throw new StorageError(
      "ZG_STORAGE_DENIED",
      target.kind === "configured"
        ? "Configured shell context is unavailable"
        : target.reason,
    );
  }
  if (target.path !== expectedPath) {
    throw new StorageError(
      "ZG_STORAGE_DENIED",
      "Confirmed model cache target changed in the configured execution context; cleanup refused",
    );
  }
  const initialDanger = isDangerousCachePath(target.path, root, target.home) ?? cachePathAncestorIssue(target.path);
  if (initialDanger) throw new StorageError("ZG_STORAGE_UNSAFE", initialDanger);

  const initialPresence = await inspectModelCachePresence(target.path, options.context, root);
  if (initialPresence.kind === "unavailable") {
    throw new StorageError("ZG_STORAGE_BLOCKED", initialPresence.reason);
  }
  if (initialPresence.kind === "inaccessible") {
    throw new StorageError("ZG_STORAGE_BLOCKED", initialPresence.reason);
  }
  if (initialPresence.kind === "absent") return;
  const initialAnalysis = analyzeModelCacheTree(target.path);
  if (initialAnalysis.kind === "unsafe") throw new StorageError("ZG_STORAGE_UNSAFE", initialAnalysis.reason);
  if (initialAnalysis.kind === "ambiguous") throw new StorageError("ZG_STORAGE_BLOCKED", initialAnalysis.reason);
  if (initialAnalysis.kind === "absent" || initialAnalysis.kind === "empty") return;
  const initialRootInfo = lstatOrNull(target.path);
  if (!initialRootInfo || initialRootInfo.isSymbolicLink() || !initialRootInfo.isDirectory()) {
    throw new StorageError("ZG_STORAGE_UNSAFE", "Model cache path changed to an unsafe path");
  }
  const initialIdentity = { dev: initialRootInfo.dev, ino: initialRootInfo.ino };

  // Release any idle owned warm server holding a shared lock on this model cache before cleanup;
  // active model work remains protected by the shared cache locks and causes cleanup to report busy.
  await defaultWarmManager.invalidateModelCache(target.path, { onlyIfIdle: true });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, options.lockTimeoutMs ?? CLEANUP_LOCK_TIMEOUT_MS));
  let shellLock: ShellCacheLockHandle | undefined;
  try {
    await withModelCacheLock(target.path, controller.signal, async () => {
      clearTimeout(timer);
      const lockedTarget = await resolveModelCacheTarget(root, options.context);
      if (lockedTarget.kind !== "configured" || !options.context) {
        throw new StorageError("ZG_STORAGE_BLOCKED", "Configured shell context became unavailable during cleanup");
      }
      if (lockedTarget.path !== expectedPath) {
        throw new StorageError("ZG_STORAGE_BLOCKED", "Confirmed model cache target changed during cleanup");
      }
      const lockedDanger =
        isDangerousCachePath(lockedTarget.path, root, lockedTarget.home) ?? cachePathAncestorIssue(lockedTarget.path);
      if (lockedDanger) throw new StorageError("ZG_STORAGE_UNSAFE", lockedDanger);
      const lockedPresence = await inspectModelCachePresence(lockedTarget.path, options.context, root);
      if (lockedPresence.kind === "unavailable" || lockedPresence.kind === "inaccessible") {
        throw new StorageError("ZG_STORAGE_BLOCKED", lockedPresence.reason);
      }
      if (lockedPresence.kind === "absent") return;
      const lockedInfo = lstatOrNull(lockedTarget.path);
      if (!lockedInfo) return;
      if (lockedInfo.isSymbolicLink() || !lockedInfo.isDirectory()) {
        throw new StorageError("ZG_STORAGE_UNSAFE", "Model cache path changed to an unsafe path");
      }
      if (lockedInfo.dev !== initialIdentity.dev || lockedInfo.ino !== initialIdentity.ino) {
        throw new StorageError("ZG_STORAGE_BLOCKED", "Confirmed model cache directory identity changed; cleanup refused");
      }
      // Deletion is only safe while this session holds exclusive coordination on the actual cache directory
      // in the consuming configured shell, which excludes every invocation using it in any view.
      shellLock = await acquireShellModelCacheLock(
        options.context,
        root,
        lockedTarget.path,
        options.lockTimeoutMs ?? CLEANUP_LOCK_TIMEOUT_MS,
      );
      if (shellLock.outcome === "absent") return;
      if (shellLock.outcome === "busy") {
        throw new IndexLockBusyError("Shared model cache is in use by an invocation in the configured shell");
      }
      if (shellLock.outcome !== "locked" || shellLock.id !== `${lockedInfo.dev}:${lockedInfo.ino}`) {
        throw new SharedCacheLockUnavailableError(
          "shared model cache coordination is unavailable: the consuming shell did not lock the confirmed cache directory",
        );
      }
      // The holder reports the object it locked through its open descriptor, so the pathname must still
      // resolve to that same object now that the lock is held before anything is deleted.
      const heldInfo = lstatOrNull(lockedTarget.path);
      if (
        !heldInfo ||
        heldInfo.isSymbolicLink() ||
        !heldInfo.isDirectory() ||
        `${heldInfo.dev}:${heldInfo.ino}` !== shellLock.id
      ) {
        throw new StorageError("ZG_STORAGE_BLOCKED", "Confirmed model cache directory identity changed; cleanup refused");
      }
      const assertShellLockHeld = (): void => {
        if (shellLock?.lost() === true) {
          throw new StorageError(
            "ZG_STORAGE_FAILED",
            "Exclusive model cache coordination ended during cleanup; deletion stopped",
          );
        }
      };
      const analysis = analyzeModelCacheTree(lockedTarget.path);
      if (analysis.kind === "unsafe") throw new StorageError("ZG_STORAGE_UNSAFE", analysis.reason);
      if (analysis.kind === "ambiguous") throw new StorageError("ZG_STORAGE_BLOCKED", analysis.reason);
      if (analysis.kind === "absent" || analysis.kind === "empty") return;

      const totalItems =
        analysis.artifacts.reduce((total, artifact) => total + artifact.files.length + 1, 0);
      let removedItems = 0;
      for (const artifact of analysis.artifacts) {
        if (!isPathInside(lockedTarget.path, artifact.root)) {
          throw new StorageError("ZG_STORAGE_BLOCKED", "Refusing cleanup outside the confirmed model cache root");
        }
        for (const dir of artifact.dirs) assertPinnedDirectory(lockedTarget.path, dir);
        assertPinnedFile(lockedTarget.path, artifact.marker);
        for (const file of artifact.files) assertPinnedFile(lockedTarget.path, file);
      }
      for (const dir of [...analysis.modelDirs, ...analysis.backendDirs]) {
        assertPinnedDirectory(lockedTarget.path, dir);
      }

      const removeOwnedFile = async (file: OwnedFile): Promise<void> => {
        assertShellLockHeld();
        try {
          assertPinnedFile(lockedTarget.path, file);
        } catch (error) {
          throw deletionError(removedItems, totalItems, (error as Error).message, {
            cause: error,
            code: "ZG_STORAGE_BLOCKED",
          });
        }
        try {
          await rm(file.path, { force: false });
        } catch (error) {
          throw deletionError(
            removedItems,
            totalItems,
            `Unable to remove owned model cache file ${file.relativePath}: ${(error as Error).message}`,
            { cause: error },
          );
        }
        removedItems += 1;
      };

      for (const artifact of analysis.artifacts) {
        for (const file of artifact.files) await removeOwnedFile(file);
        await removeOwnedFile(artifact.marker);
      }

      const allDirs = new Map<string, OwnedDir>();
      for (const artifact of analysis.artifacts) {
        for (const dir of artifact.dirs) allDirs.set(dir.path, dir);
      }
      for (const dir of [...analysis.modelDirs, ...analysis.backendDirs]) allDirs.set(dir.path, dir);
      const pruneDirs = [...allDirs.values()].sort((left, right) => {
        const depth = right.path.split(sep).length - left.path.split(sep).length;
        return depth !== 0 ? depth : right.path.length - left.path.length;
      });
      for (const dir of pruneDirs) {
        assertShellLockHeld();
        try {
          assertPinnedDirectory(lockedTarget.path, dir);
        } catch (error) {
          throw deletionError(removedItems, totalItems, (error as Error).message, { cause: error });
        }
        try {
          await rmdir(dir.path);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ENOENT") continue;
          throw deletionError(
            removedItems,
            totalItems,
            `Unable to prune model cache directory ${dir.path}: ${(error as Error).message}`,
            { cause: error },
          );
        }
      }
    });
  } catch (error) {
    if (error instanceof StorageError) throw error;
    if (error instanceof SharedCacheLockUnavailableError) {
      throw new StorageError(
        "ZG_STORAGE_BLOCKED",
        "Shared model cache coordination cannot be assured from this process; cleanup was refused and nothing was deleted.",
        { cause: error },
      );
    }
    if (error instanceof EngineCancelledError || error instanceof IndexLockBusyError) {
      throw new StorageError(
        "ZG_STORAGE_BUSY",
        "Shared model cache is in use; cleanup was not performed. Try again after active model work finishes.",
        { cause: error },
      );
    }
    throw new StorageError("ZG_STORAGE_FAILED", `Model cache cleanup failed: ${(error as Error).message}`, {
      cause: error,
    });
  } finally {
    clearTimeout(timer);
    await shellLock?.release();
  }
}

export async function cleanup(
  project: Project,
  target: CleanupTarget,
  confirmed: boolean,
  options: CleanupOptions = {},
): Promise<void> {
  if (target !== "project-index" && target !== "model-cache") {
    throw new StorageError("ZG_STORAGE_DENIED", "Unsupported cleanup target");
  }
  if (confirmed !== true) {
    throw new StorageError("ZG_STORAGE_CONFIRMATION", "Cleanup requires explicit human confirmation");
  }
  const root = canonicalProjectRoot(project);
  if (target === "project-index") {
    await cleanupProjectIndex(project, root, options);
    return;
  }
  await cleanupModelCache(root, options);
}
