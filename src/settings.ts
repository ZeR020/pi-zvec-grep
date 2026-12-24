import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { Project } from "./project.ts";
import { DEFAULT_RESULT_LIMIT, MAX_RESULT_LIMIT } from "./results.ts";

export class SettingsError extends Error {
  readonly code = "ZG_SETTINGS_ERROR" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SettingsError";
  }
}

export type DefaultPreview = "none" | "short" | "full";
const DEFAULT_PREVIEW: DefaultPreview = "none";
const DEFAULT_PREVIEWS = new Set<DefaultPreview>(["none", "short", "full"]);

export interface Settings {
  readonly embeddingModel: string | undefined;
  readonly graph: boolean;
  readonly defaultLimit: number;
  readonly defaultPreview: DefaultPreview;
  readonly warmMode: boolean;
}

export interface SettingsPatch {
  embeddingModel?: string | null;
  graph?: boolean | null;
  defaultLimit?: number | null;
  defaultPreview?: DefaultPreview | null;
  warmMode?: boolean | null;
}

export interface SettingsLevelValues {
  readonly embeddingModel?: string;
  readonly graph?: boolean;
  readonly defaultLimit?: number;
  readonly defaultPreview?: DefaultPreview;
  readonly warmMode?: boolean;
}

export interface SettingsLevels {
  readonly project: SettingsLevelValues;
  readonly global: SettingsLevelValues;
}

type JsonObject = Record<string, unknown>;

const SETTINGS_VERSION = 1;
const MAX_SETTINGS_BYTES = 1024 * 1024;
const LOCAL_MODEL_PATTERN = /^local\/[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PATCH_KEYS = new Set([
  "embeddingModel",
  "graph",
  "defaultLimit",
  "defaultPreview",
  "warmMode",
]);

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function settingsDirectory(): string {
  return join(getAgentDir(), "pi-zvec-grep");
}

export function settingsFilePath(): string {
  return join(settingsDirectory(), "settings.json");
}

function validateDefaultLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_RESULT_LIMIT) {
    throw new SettingsError(`Default result limit must be an integer between 1 and ${MAX_RESULT_LIMIT}`);
  }
  return value;
}

function validateDefaultPreview(value: unknown): DefaultPreview {
  if (typeof value !== "string" || !DEFAULT_PREVIEWS.has(value as DefaultPreview)) {
    throw new SettingsError("Default preview must be 'none', 'short' or 'full'");
  }
  return value as DefaultPreview;
}

function validateLocalModel(value: unknown): string {
  if (typeof value !== "string" || !LOCAL_MODEL_PATTERN.test(value)) {
    throw new SettingsError("Only supported local embedding model references may be saved");
  }
  return value;
}

function validateEntry(value: unknown, scope: "global" | "project"): JsonObject {
  if (!isPlainObject(value)) throw new SettingsError(`Invalid ${scope} settings entry`);
  if (Object.prototype.hasOwnProperty.call(value, "embeddingModel")) {
    validateLocalModel(value.embeddingModel);
  }
  if (Object.prototype.hasOwnProperty.call(value, "graph") && typeof value.graph !== "boolean") {
    throw new SettingsError("Settings graph value must be a boolean");
  }
  if (Object.prototype.hasOwnProperty.call(value, "defaultLimit")) {
    validateDefaultLimit(value.defaultLimit);
  }
  if (Object.prototype.hasOwnProperty.call(value, "defaultPreview")) {
    validateDefaultPreview(value.defaultPreview);
  }
  if (Object.prototype.hasOwnProperty.call(value, "warmMode") && typeof value.warmMode !== "boolean") {
    throw new SettingsError("Settings warmMode value must be a boolean");
  }
  // Legacy keys (such as includeList / includeKinds) and unknown fields are preserved inert on disk.
  return { ...value };
}

function readRawState(): JsonObject {
  const path = settingsFilePath();
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: SETTINGS_VERSION };
    throw new SettingsError(`Unable to inspect settings file: ${(error as Error).message}`, { cause: error });
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new SettingsError("Settings file must be a regular file");
  }
  if (info.size > MAX_SETTINGS_BYTES) throw new SettingsError("Settings file is too large");
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new SettingsError(`Invalid settings JSON: ${(error as Error).message}`, { cause: error });
  }
  if (!isPlainObject(parsed) || parsed.version !== SETTINGS_VERSION) {
    throw new SettingsError("Unsupported settings file format");
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "global")) {
    parsed.global = validateEntry(parsed.global, "global");
  }
  if (Object.prototype.hasOwnProperty.call(parsed, "projects")) {
    if (!isPlainObject(parsed.projects)) throw new SettingsError("Invalid settings projects map");
    const projects: JsonObject = {};
    for (const [key, entry] of Object.entries(parsed.projects)) {
      projects[key] = validateEntry(entry, "project");
    }
    parsed.projects = projects;
  }
  return { ...parsed };
}

function ensurePrivateStateDirectory(): string {
  const directory = settingsDirectory();
  let info;
  try {
    info = lstatSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new SettingsError(`Unable to inspect settings directory: ${(error as Error).message}`, {
        cause: error,
      });
    }
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
    } catch (mkdirError) {
      throw new SettingsError(`Unable to create settings directory: ${(mkdirError as Error).message}`, {
        cause: mkdirError,
      });
    }
    info = lstatSync(directory);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new SettingsError("Settings directory must be a regular directory");
  }
  return directory;
}

function writeRawState(state: JsonObject): void {
  const directory = ensurePrivateStateDirectory();
  const path = settingsFilePath();
  try {
    const existing = lstatSync(path);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new SettingsError("Settings file destination is not a regular file");
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const temporaryPath = join(
    directory,
    `.settings-${process.pid}-${randomBytes(6).toString("hex")}.tmp`,
  );
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporaryPath, "wx", 0o600);
    writeSync(descriptor, `${JSON.stringify(state, null, 2)}\n`);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    renameSync(temporaryPath, path);
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // Preserve the original failure.
      }
    }
    try {
      rmSync(temporaryPath, { force: true });
    } catch {
      // Preserve the original failure.
    }
    if (error instanceof SettingsError) throw error;
    throw new SettingsError(`Unable to save settings: ${(error as Error).message}`, { cause: error });
  }
}

function canonicalProjectRoot(project: Project): string {
  try {
    return realpathSync(project.root);
  } catch (error) {
    throw new SettingsError(`Unable to resolve project root for settings: ${(error as Error).message}`, {
      cause: error,
    });
  }
}

const SETTINGS_LOCK_FILE = "settings-lock.sqlite";
const SETTINGS_LOCK_RETRY_MS = 15;
const SETTINGS_LOCK_TIMEOUT_MS = 10_000;

function sqliteBusyError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "errcode" in error) {
    const value = (error as { errcode?: unknown }).errcode;
    if (value === 5 || value === 6) return true;
  }
  return error instanceof Error && /database is locked/i.test(error.message);
}

function settingsLockDatabasePath(): string {
  const directory = ensurePrivateStateDirectory();
  const databasePath = join(directory, SETTINGS_LOCK_FILE);
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(databasePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new SettingsError(`Unable to inspect settings write lock: ${(error as Error).message}`, { cause: error });
    }
  }
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new SettingsError("Settings write lock must be a regular file");
    }
    return databasePath;
  }
  const noFollow = fsConstants.O_NOFOLLOW ?? 0;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(databasePath, fsConstants.O_RDWR | fsConstants.O_CREAT | noFollow, 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw new SettingsError(`Unable to create settings write lock: ${(error as Error).message}`, { cause: error });
    }
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // The database open below surfaces any remaining failure.
      }
    }
  }
  let created: ReturnType<typeof lstatSync>;
  try {
    created = lstatSync(databasePath);
  } catch (error) {
    throw new SettingsError(`Unable to inspect settings write lock: ${(error as Error).message}`, { cause: error });
  }
  if (created.isSymbolicLink() || !created.isFile()) {
    throw new SettingsError("Settings write lock is not a safe regular file");
  }
  return databasePath;
}

/**
 * Serializes settings writes across sessions that share one settings store. Exclusion uses SQLite's file
 * locking in the private settings directory, so the kernel releases it on process exit and no PID or
 * namespace liveness check is involved. The lock file is never unlinked, keeping every waiter on the same
 * inode. Reads never take this lock.
 */
async function withSettingsWriteLock<T>(action: () => T): Promise<T> {
  let database: DatabaseSync;
  try {
    database = new DatabaseSync(settingsLockDatabasePath(), { timeout: 0 });
  } catch (error) {
    if (error instanceof SettingsError) throw error;
    throw new SettingsError(`Settings write lock cannot be opened: ${(error as Error).message}`, { cause: error });
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    try {
      database.exec("ROLLBACK");
    } catch {
      // The transaction may not have started.
    }
    try {
      database.close();
    } catch {
      // Process exit still releases any kernel lock if close fails.
    }
  };
  const deadline = Date.now() + SETTINGS_LOCK_TIMEOUT_MS;
  try {
    for (;;) {
      try {
        database.exec("BEGIN EXCLUSIVE");
        break;
      } catch (error) {
        if (!sqliteBusyError(error)) {
          throw new SettingsError(`Settings write exclusion cannot be assured: ${(error as Error).message}`, {
            cause: error,
          });
        }
        if (Date.now() >= deadline) {
          throw new SettingsError("Another session is saving settings; nothing was saved. Try again.");
        }
        await new Promise<void>((resolve) => setTimeout(resolve, SETTINGS_LOCK_RETRY_MS));
      }
    }
    try {
      return action();
    } finally {
      release();
    }
  } catch (error) {
    release();
    throw error;
  }
}

export async function loadSettings(project: Project): Promise<Settings> {
  const root = canonicalProjectRoot(project);
  const state = readRawState();
  const globalEntry = isPlainObject(state.global) ? state.global : {};
  const projects = isPlainObject(state.projects) ? state.projects : {};
  const projectEntry = isPlainObject(projects[root]) ? projects[root] : {};

  const embeddingModel = Object.prototype.hasOwnProperty.call(projectEntry, "embeddingModel")
    ? (projectEntry.embeddingModel as string)
    : Object.prototype.hasOwnProperty.call(globalEntry, "embeddingModel")
      ? (globalEntry.embeddingModel as string)
      : undefined;
  const graph = Object.prototype.hasOwnProperty.call(projectEntry, "graph")
    ? (projectEntry.graph as boolean)
    : Object.prototype.hasOwnProperty.call(globalEntry, "graph")
      ? (globalEntry.graph as boolean)
      : true;
  const defaultLimit = Object.prototype.hasOwnProperty.call(projectEntry, "defaultLimit")
    ? (projectEntry.defaultLimit as number)
    : Object.prototype.hasOwnProperty.call(globalEntry, "defaultLimit")
      ? (globalEntry.defaultLimit as number)
      : DEFAULT_RESULT_LIMIT;
  const defaultPreview = Object.prototype.hasOwnProperty.call(projectEntry, "defaultPreview")
    ? (projectEntry.defaultPreview as DefaultPreview)
    : Object.prototype.hasOwnProperty.call(globalEntry, "defaultPreview")
      ? (globalEntry.defaultPreview as DefaultPreview)
      : DEFAULT_PREVIEW;
  const warmMode = Object.prototype.hasOwnProperty.call(projectEntry, "warmMode")
    ? (projectEntry.warmMode as boolean)
    : Object.prototype.hasOwnProperty.call(globalEntry, "warmMode")
      ? (globalEntry.warmMode as boolean)
      : false;

  return Object.freeze({
    embeddingModel,
    graph,
    defaultLimit,
    defaultPreview,
    warmMode,
  });
}

function levelValues(entry: JsonObject): SettingsLevelValues {
  const values: {
    embeddingModel?: string;
    graph?: boolean;
    defaultLimit?: number;
    defaultPreview?: DefaultPreview;
    warmMode?: boolean;
  } = {};
  if (Object.prototype.hasOwnProperty.call(entry, "embeddingModel")) {
    values.embeddingModel = entry.embeddingModel as string;
  }
  if (Object.prototype.hasOwnProperty.call(entry, "graph")) {
    values.graph = entry.graph as boolean;
  }
  if (Object.prototype.hasOwnProperty.call(entry, "defaultLimit")) {
    values.defaultLimit = entry.defaultLimit as number;
  }
  if (Object.prototype.hasOwnProperty.call(entry, "defaultPreview")) {
    values.defaultPreview = entry.defaultPreview as DefaultPreview;
  }
  if (Object.prototype.hasOwnProperty.call(entry, "warmMode")) {
    values.warmMode = entry.warmMode as boolean;
  }
  return Object.freeze(values);
}

export async function loadSettingsLevels(project: Project): Promise<SettingsLevels> {
  const root = canonicalProjectRoot(project);
  const state = readRawState();
  const globalEntry = isPlainObject(state.global) ? state.global : {};
  const projects = isPlainObject(state.projects) ? state.projects : {};
  const projectEntry = isPlainObject(projects[root]) ? projects[root] : {};
  return Object.freeze({
    project: levelValues(projectEntry),
    global: levelValues(globalEntry),
  });
}

export async function saveSettings(
  project: Project,
  level: "project" | "global",
  patch: SettingsPatch,
): Promise<void> {
  if (level !== "project" && level !== "global") {
    throw new SettingsError("Settings level must be 'project' or 'global'");
  }
  if (!isPlainObject(patch)) throw new SettingsError("Settings patch must be an object");
  for (const key of Object.keys(patch)) {
    if (!PATCH_KEYS.has(key)) throw new SettingsError(`Unsupported settings patch field: ${key}`);
  }
  const root = canonicalProjectRoot(project);
  await withSettingsWriteLock(() => {
    const state = readRawState();
    const globalEntry: JsonObject = isPlainObject(state.global) ? { ...state.global } : {};
    const projects: JsonObject = isPlainObject(state.projects) ? { ...state.projects } : {};

    if (Object.prototype.hasOwnProperty.call(patch, "embeddingModel")) {
      if (patch.embeddingModel !== null && patch.embeddingModel !== undefined) {
        validateLocalModel(patch.embeddingModel);
      }
    }
    if (
      Object.prototype.hasOwnProperty.call(patch, "graph") &&
      patch.graph !== null &&
      patch.graph !== undefined &&
      typeof patch.graph !== "boolean"
    ) {
      throw new SettingsError("Settings graph value must be a boolean");
    }
    if (Object.prototype.hasOwnProperty.call(patch, "defaultLimit")) {
      if (patch.defaultLimit !== null && patch.defaultLimit !== undefined) {
        validateDefaultLimit(patch.defaultLimit);
      }
    }
    if (Object.prototype.hasOwnProperty.call(patch, "defaultPreview")) {
      if (patch.defaultPreview !== null && patch.defaultPreview !== undefined) {
        validateDefaultPreview(patch.defaultPreview);
      }
    }
    if (
      Object.prototype.hasOwnProperty.call(patch, "warmMode") &&
      patch.warmMode !== null &&
      patch.warmMode !== undefined &&
      typeof patch.warmMode !== "boolean"
    ) {
      throw new SettingsError("Settings warmMode value must be a boolean");
    }

    const target: JsonObject =
      level === "global" ? globalEntry : { ...(isPlainObject(projects[root]) ? (projects[root] as JsonObject) : {}) };
    const apply = (
      key: "embeddingModel" | "graph" | "defaultLimit" | "defaultPreview" | "warmMode",
      value: unknown,
    ): void => {
      if (value === null) delete target[key];
      else if (value !== undefined) target[key] = value;
    };
    if (Object.prototype.hasOwnProperty.call(patch, "embeddingModel")) {
      apply(
        "embeddingModel",
        patch.embeddingModel === undefined
          ? undefined
          : patch.embeddingModel === null
            ? null
            : validateLocalModel(patch.embeddingModel),
      );
    }
    if (Object.prototype.hasOwnProperty.call(patch, "graph")) {
      apply("graph", patch.graph === null ? null : patch.graph);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "defaultLimit")) {
      apply(
        "defaultLimit",
        patch.defaultLimit === undefined
          ? undefined
          : patch.defaultLimit === null
            ? null
            : validateDefaultLimit(patch.defaultLimit),
      );
    }
    if (Object.prototype.hasOwnProperty.call(patch, "defaultPreview")) {
      apply(
        "defaultPreview",
        patch.defaultPreview === undefined
          ? undefined
          : patch.defaultPreview === null
            ? null
            : validateDefaultPreview(patch.defaultPreview),
      );
    }
    if (Object.prototype.hasOwnProperty.call(patch, "warmMode")) {
      apply("warmMode", patch.warmMode === null ? null : patch.warmMode);
    }

    if (level === "global") {
      if (Object.keys(globalEntry).length > 0) state.global = globalEntry;
      else delete state.global;
    } else {
      projects[root] = target;
      state.projects = projects;
    }
    writeRawState(state);
  });
}
