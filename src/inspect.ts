import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EngineCancelledError, probeLocalOnly, type Engine, type LocalOnlyPolicy } from "./engine.ts";
import type { Scope } from "./scope.ts";

const SUPPORTED_INDEX_VERSION = 2;
const MAX_METADATA_BYTES = 2 * 1024 * 1024;
const STORAGE_GENERATION_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PENDING_BUILD_KEYS = ["index_version", "generation", "previous_manifest", "had_index", "publishing"] as const;
export interface ScanRulesSnapshot {
  readonly globs: readonly { readonly pattern: string; readonly caseInsensitive: boolean }[];
  readonly includedFormats: readonly string[];
  readonly excludedFormats: readonly string[];
  readonly includeHidden: boolean;
  readonly followSymlinks: boolean;
  readonly maxDepth: number | null;
  readonly maxFileSizeBytes: number | null;
  readonly useDefaultIgnores: boolean;
  readonly ignoreFiles: readonly (
    | { readonly location: "workspace"; readonly path: string }
    | { readonly location: "external"; readonly path: string }
  )[];
  readonly nestedGit: boolean;
}

export interface CompatibleLocalSnapshot {
  readonly model: string;
  readonly graph: boolean;
  readonly scanIdentity: string;
  readonly scan: ScanRulesSnapshot;
  readonly storageGeneration: string;
  /**
   * Hash of the verified manifest bytes.
   *
   * An incremental refresh can keep `storageGeneration`, model, graph and scan identity while changing the
   * indexed content, so a ready generation binds this exact revision to detect any concurrent refresh.
   */
  readonly manifestRevision: string;
}

export interface PendingBuildState {
  readonly manifest: CompatibleLocalSnapshot | null;
}

export type IndexState =
  | { readonly kind: "absent" }
  | ({ readonly kind: "compatible-local" } & CompatibleLocalSnapshot)
  | { readonly kind: "incompatible"; readonly reason: string }
  | { readonly kind: "remote"; readonly reason: string }
  | { readonly kind: "unknown"; readonly reason: string; readonly pendingBuild?: PendingBuildState };
type JsonObject = Record<string, unknown>;

class IndexIncompatibleError extends Error {}
class IndexUnknownError extends Error {}
class StrictJsonError extends Error {}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function failJson(message: string, offset: number): never {
  throw new StrictJsonError(`${message} at offset ${offset}`);
}

/** Strict JSON parser that rejects duplicate object keys, which JSON.parse would silently collapse. */
export function parseStrictJson(input: string): unknown {
  if (input.length > MAX_METADATA_BYTES) throw new StrictJsonError("JSON metadata is too large");
  let index = 0;
  const whitespace = (char: string): boolean =>
    char === " " || char === "\t" || char === "\n" || char === "\r";
  const skipWhitespace = (): void => {
    while (index < input.length && whitespace(input[index]!)) index += 1;
  };
  const parseString = (): string => {
    if (input[index] !== '"') return failJson("expected string", index);
    const start = index;
    index += 1;
    while (index < input.length) {
      const char = input[index]!;
      if (char === '"') {
        index += 1;
        try {
          return JSON.parse(input.slice(start, index)) as string;
        } catch {
          return failJson("invalid string", start);
        }
      }
      if (char === "\\") {
        index += 1;
        if (index >= input.length) return failJson("unterminated escape", index);
        const escaped = input[index]!;
        if (escaped === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(input.slice(index + 1, index + 5))) {
            return failJson("invalid unicode escape", index);
          }
          index += 5;
        } else if ('"\\/bfnrt'.includes(escaped)) {
          index += 1;
        } else {
          return failJson("invalid escape", index);
        }
      } else if (char < " ") {
        return failJson("control character in string", index);
      } else {
        index += 1;
      }
    }
    return failJson("unterminated string", start);
  };
  const parseNumber = (): number => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(input.slice(index));
    if (!match) return failJson("invalid number", index);
    index += match[0].length;
    const parsed = Number(match[0]);
    if (!Number.isFinite(parsed)) return failJson("number out of range", index);
    return parsed;
  };
  const expectLiteral = (literal: string): void => {
    if (input.slice(index, index + literal.length) !== literal) {
      failJson("unexpected token", index);
    }
    index += literal.length;
  };
  const parseArray = (depth: number): unknown[] => {
    if (depth > 32) failJson("JSON nesting is too deep", index);
    index += 1;
    const values: unknown[] = [];
    skipWhitespace();
    if (input[index] === "]") {
      index += 1;
      return values;
    }
    for (;;) {
      values.push(parseValue(depth));
      skipWhitespace();
      const char = input[index];
      if (char === "]") {
        index += 1;
        return values;
      }
      if (char !== ",") failJson("expected comma", index);
      index += 1;
    }
  };
  const parseObject = (depth: number): JsonObject => {
    if (depth > 32) failJson("JSON nesting is too deep", index);
    index += 1;
    const object: JsonObject = {};
    skipWhitespace();
    if (input[index] === "}") {
      index += 1;
      return object;
    }
    for (;;) {
      skipWhitespace();
      if (input[index] !== '"') failJson("expected object key", index);
      const key = parseString();
      if (Object.prototype.hasOwnProperty.call(object, key)) {
        throw new StrictJsonError(`duplicate key ${JSON.stringify(key)}`);
      }
      skipWhitespace();
      if (input[index] !== ":") failJson("expected colon", index);
      index += 1;
      object[key] = parseValue(depth);
      skipWhitespace();
      const char = input[index];
      if (char === "}") {
        index += 1;
        return object;
      }
      if (char !== ",") failJson("expected comma", index);
      index += 1;
    }
  };
  const parseValue = (depth: number): unknown => {
    skipWhitespace();
    if (index >= input.length) failJson("unexpected end of JSON", index);
    const char = input[index]!;
    if (char === '"') return parseString();
    if (char === "{") return parseObject(depth + 1);
    if (char === "[") return parseArray(depth + 1);
    if (char === "t") {
      expectLiteral("true");
      return true;
    }
    if (char === "f") {
      expectLiteral("false");
      return false;
    }
    if (char === "n") {
      expectLiteral("null");
      return null;
    }
    if (char === "-" || (char >= "0" && char <= "9")) return parseNumber();
    return failJson("unexpected token", index);
  };
  const value = parseValue(0);
  skipWhitespace();
  if (index !== input.length) failJson("trailing data", index);
  return value;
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

function rejectUnknownKeys(object: JsonObject, allowed: ReadonlySet<string>, context: string): void {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) {
      throw new IndexIncompatibleError(`${context} has unsupported field ${JSON.stringify(key)}`);
    }
  }
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function parseScanRules(value: unknown): ScanRulesSnapshot {
  if (!isPlainObject(value)) throw new IndexIncompatibleError("Workspace scan rules are invalid");
  rejectUnknownKeys(
    value,
    new Set([
      "globs",
      "included_formats",
      "excluded_formats",
      "include_hidden",
      "follow_symlinks",
      "max_depth",
      "max_file_size_bytes",
      "use_default_ignores",
      "ignore_files",
      "nested_git",
    ]),
    "Workspace scan rules",
  );

  const globsRaw = value.globs ?? [];
  if (!Array.isArray(globsRaw)) throw new IndexIncompatibleError("Workspace scan globs are invalid");
  const globs = globsRaw.map((item) => {
    if (!isPlainObject(item) || typeof item.pattern !== "string") {
      throw new IndexIncompatibleError("Workspace scan glob is invalid");
    }
    rejectUnknownKeys(item, new Set(["pattern", "case_insensitive"]), "Workspace scan glob");
    if (item.case_insensitive !== undefined && typeof item.case_insensitive !== "boolean") {
      throw new IndexIncompatibleError("Workspace scan glob case sensitivity is invalid");
    }
    return { pattern: item.pattern, caseInsensitive: item.case_insensitive === true };
  });

  const formats = (raw: unknown, label: string): string[] => {
    const list = raw ?? [];
    if (!Array.isArray(list) || list.some((item) => typeof item !== "string")) {
      throw new IndexIncompatibleError(`Workspace scan ${label} are invalid`);
    }
    return [...(list as string[])];
  };

  const boolField = (raw: unknown, fallback: boolean, label: string): boolean => {
    if (raw === undefined) return fallback;
    if (typeof raw !== "boolean") throw new IndexIncompatibleError(`Workspace scan ${label} is invalid`);
    return raw;
  };

  const optionalLimit = (raw: unknown, label: string): number | null => {
    if (raw === undefined || raw === null) return null;
    if (!isNonNegativeInteger(raw)) throw new IndexIncompatibleError(`Workspace scan ${label} is invalid`);
    return raw;
  };

  const ignoreFilesRaw = value.ignore_files ?? [];
  if (!Array.isArray(ignoreFilesRaw)) {
    throw new IndexIncompatibleError("Workspace scan ignore_files are invalid");
  }
  const ignoreFiles = ignoreFilesRaw.map((entry) => {
    if (!isPlainObject(entry)) throw new IndexIncompatibleError("Workspace scan ignore_file is invalid");
    rejectUnknownKeys(entry, new Set(["location", "path"]), "Workspace scan ignore_file");
    if (entry.location !== "workspace" && entry.location !== "external") {
      throw new IndexIncompatibleError("Workspace scan ignore_file location is invalid");
    }
    if (entry.location === "external") {
      if (typeof entry.path !== "string" || entry.path.length === 0) {
        throw new IndexIncompatibleError("Workspace scan ignore_file path is invalid");
      }
      return { location: "external", path: entry.path } as const;
    }
    if (typeof entry.path === "string") {
      if (entry.path.length === 0) {
        throw new IndexIncompatibleError("Workspace scan ignore_file path is invalid");
      }
      return { location: "workspace", path: entry.path } as const;
    }
    if (!isPlainObject(entry.path)) {
      throw new IndexIncompatibleError("Workspace scan ignore_file path is invalid");
    }
    rejectUnknownKeys(entry.path, new Set(["components"]), "Workspace ignore_file path");
    if (!Array.isArray(entry.path.components) || entry.path.components.length === 0) {
      throw new IndexIncompatibleError("Workspace scan ignore_file components are invalid");
    }
    const components = entry.path.components.map((component) => {
      if (
        typeof component !== "string" ||
        component.length === 0 ||
        component === "." ||
        component === ".." ||
        component.includes("/") ||
        component.includes("\\") ||
        component.includes("\0")
      ) {
        throw new IndexIncompatibleError("Workspace scan ignore_file component is invalid");
      }
      return component;
    });
    return { location: "workspace", path: components.join("/") } as const;
  });

  return {
    globs,
    includedFormats: formats(value.included_formats, "included formats"),
    excludedFormats: formats(value.excluded_formats, "excluded formats"),
    includeHidden: boolField(value.include_hidden, false, "include_hidden"),
    followSymlinks: boolField(value.follow_symlinks, false, "follow_symlinks"),
    maxDepth: optionalLimit(value.max_depth, "max_depth"),
    maxFileSizeBytes: optionalLimit(value.max_file_size_bytes, "max_file_size_bytes"),
    useDefaultIgnores: boolField(value.use_default_ignores, true, "use_default_ignores"),
    ignoreFiles,
    nestedGit: boolField(value.nested_git, true, "nested_git"),
  };
}

function parseEmbeddingModel(value: unknown, context: string): { reference: string; provider: string } {
  if (!isPlainObject(value)) throw new IndexIncompatibleError(`${context} is invalid`);
  rejectUnknownKeys(
    value,
    new Set(["model", "dimension", "metric", "maxInputTokens", "maxImageBytes"]),
    context,
  );
  const model = value.model;
  if (!isPlainObject(model)) throw new IndexIncompatibleError(`${context} model is invalid`);
  rejectUnknownKeys(
    model,
    new Set(["provider", "name", "contentKinds", "maxBatchSize"]),
    `${context} model`,
  );
  if (
    typeof model.provider !== "string" ||
    model.provider.length === 0 ||
    typeof model.name !== "string" ||
    model.name.length === 0
  ) {
    throw new IndexIncompatibleError(`${context} model identity is invalid`);
  }
  if (
    !Array.isArray(model.contentKinds) ||
    model.contentKinds.length === 0 ||
    model.contentKinds.some(
      (kind) => typeof kind !== "string" || !["text", "code", "image"].includes(kind),
    )
  ) {
    throw new IndexIncompatibleError(`${context} model content kinds are invalid`);
  }
  if (!isPositiveInteger(model.maxBatchSize)) {
    throw new IndexIncompatibleError(`${context} model batch size is invalid`);
  }
  if (!isPositiveInteger(value.dimension)) {
    throw new IndexIncompatibleError(`${context} dimension is invalid`);
  }
  if (value.metric !== "cosine" && value.metric !== "dot_product" && value.metric !== "euclidean") {
    throw new IndexIncompatibleError(`${context} metric is invalid`);
  }
  for (const field of ["maxInputTokens", "maxImageBytes"] as const) {
    const raw = value[field];
    if (raw !== undefined && raw !== null && !isPositiveInteger(raw)) {
      throw new IndexIncompatibleError(`${context} ${field} is invalid`);
    }
  }
  return { reference: `${model.provider}/${model.name}`, provider: model.provider };
}

interface ParsedDescriptor {
  model: string;
  graph: boolean;
  remote: string | undefined;
}

function parseDescriptor(value: unknown): ParsedDescriptor {
  if (!isPlainObject(value)) throw new IndexIncompatibleError("Workspace index descriptor is invalid");
  rejectUnknownKeys(
    value,
    new Set(["defaultEmbeddingModel", "embeddingRoutes", "embeddingConfigs", "graphIndexing"]),
    "Workspace index descriptor",
  );
  const defaultModel = parseEmbeddingModel(value.defaultEmbeddingModel, "Default embedding model");
  if (value.graphIndexing !== undefined && typeof value.graphIndexing !== "boolean") {
    throw new IndexIncompatibleError("Workspace graph flag is invalid");
  }
  const routesRaw = value.embeddingRoutes ?? {};
  if (!isPlainObject(routesRaw)) {
    throw new IndexIncompatibleError("Workspace embedding routes are invalid");
  }
  const modelReferences = new Set<string>([defaultModel.reference]);
  let remoteReason: string | undefined;
  if (defaultModel.provider !== "local") {
    remoteReason = "Existing workspace index uses a remote embedding model";
  }
  for (const [kind, route] of Object.entries(routesRaw)) {
    if (!["text", "code", "image"].includes(kind)) {
      throw new IndexIncompatibleError("Workspace embedding route kind is invalid");
    }
    const parsed = parseEmbeddingModel(route, `Embedding route ${kind}`);
    modelReferences.add(parsed.reference);
    if (parsed.provider !== "local") {
      remoteReason = "Existing workspace index uses a remote embedding model";
    }
  }
  const configsRaw = value.embeddingConfigs ?? {};
  if (!isPlainObject(configsRaw)) {
    throw new IndexIncompatibleError("Workspace embedding configurations are invalid");
  }
  for (const [reference, config] of Object.entries(configsRaw)) {
    if (!isPlainObject(config)) {
      throw new IndexIncompatibleError("Workspace embedding configuration is invalid");
    }
    rejectUnknownKeys(
      config,
      new Set(["apiKey", "endpoint", "device", "cacheDir"]),
      "Workspace embedding configuration",
    );
    if (!modelReferences.has(reference)) {
      throw new IndexIncompatibleError("Workspace embedding configuration references an unknown model");
    }
    if (config.apiKey !== undefined && config.apiKey !== null) {
      remoteReason = "Workspace index stores remote embedding credentials";
    }
    if (config.endpoint !== undefined && config.endpoint !== null) {
      if (typeof config.endpoint !== "string") {
        throw new IndexIncompatibleError("Workspace embedding endpoint is invalid");
      }
      if (config.endpoint.length > 0) {
        remoteReason = "Workspace index has a configured remote embedding endpoint";
      }
    }
    if (
      config.device !== undefined &&
      config.device !== null &&
      !["auto", "cpu", "cuda", "metal", "vulkan"].includes(String(config.device))
    ) {
      throw new IndexIncompatibleError("Workspace embedding device is invalid");
    }
    if (config.cacheDir !== undefined && config.cacheDir !== null && typeof config.cacheDir !== "string") {
      throw new IndexIncompatibleError("Workspace embedding cache directory is invalid");
    }
  }
  return {
    model: defaultModel.reference,
    graph: value.graphIndexing === true,
    remote: remoteReason,
  };
}

function readMetadataText(path: string): string {
  const info = lstatOrNull(path);
  if (!info) throw new IndexUnknownError("Workspace metadata file is missing");
  if (info.isSymbolicLink()) throw new IndexUnknownError("Workspace metadata must not be a symbolic link");
  if (!info.isFile()) throw new IndexUnknownError("Workspace metadata path is not a regular file");
  if (info.size > MAX_METADATA_BYTES) throw new IndexUnknownError("Workspace metadata file is too large");
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new IndexUnknownError(`Unable to read workspace metadata: ${(error as Error).message}`);
  }
}

interface VerifiedPendingBuild {
  readonly hadIndex: boolean;
}

/** Verifies the pinned engine's temporary build metadata without mutating it. */
function readPendingBuildState(storage: string): VerifiedPendingBuild | undefined {
  const tempPath = join(storage, "temp");
  const tempInfo = lstatOrNull(tempPath);
  if (!tempInfo || tempInfo.isSymbolicLink() || !tempInfo.isDirectory()) return undefined;
  let entries: string[];
  try {
    entries = readdirSync(tempPath);
  } catch {
    return undefined;
  }
  if (entries.some((entry) => entry !== "build.json" && entry !== "new")) return undefined;
  const newInfo = lstatOrNull(join(tempPath, "new"));
  if (newInfo && (newInfo.isSymbolicLink() || !newInfo.isDirectory())) return undefined;
  const buildPath = join(tempPath, "build.json");
  const buildInfo = lstatOrNull(buildPath);
  if (!buildInfo || buildInfo.isSymbolicLink() || !buildInfo.isFile() || buildInfo.size > MAX_METADATA_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = parseStrictJson(readFileSync(buildPath, "utf8"));
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  const keys = Object.keys(parsed);
  if (
    keys.length !== PENDING_BUILD_KEYS.length ||
    PENDING_BUILD_KEYS.some((key) => !Object.prototype.hasOwnProperty.call(parsed, key))
  ) {
    return undefined;
  }
  if (parsed.index_version !== SUPPORTED_INDEX_VERSION) return undefined;
  if (typeof parsed.generation !== "string" || !STORAGE_GENERATION_PATTERN.test(parsed.generation)) return undefined;
  if (
    parsed.previous_manifest !== null &&
    (typeof parsed.previous_manifest !== "string" || !/^[0-9a-f]{64}$/i.test(parsed.previous_manifest))
  ) {
    return undefined;
  }
  if (typeof parsed.had_index !== "boolean" || typeof parsed.publishing !== "boolean") return undefined;
  if (parsed.had_index !== (parsed.previous_manifest !== null)) return undefined;
  return { hadIndex: parsed.had_index };
}

async function detectRemoteDefaults(
  engine: Engine,
  root: string,
  signal: AbortSignal,
  localOnlyPolicy?: Promise<LocalOnlyPolicy>,
): Promise<IndexState | null> {
  if (!engine.shell) return null;
  const policy = await (localOnlyPolicy ?? probeLocalOnly(engine.shell, root, signal));
  checkSignal(signal);
  if (policy.kind === "remote") return { kind: "remote", reason: policy.reason };
  if (policy.kind === "unknown") return { kind: "unknown", reason: policy.reason };
  return null;
}

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw new EngineCancelledError();
}

/**
 * Reads version-pinned workspace metadata without invoking zg or mutating any
 * workspace file. The engine parameter is retained for the plan interface;
 * read-only metadata inspection deliberately never runs the CLI because
 * `zg --status` acquires lock files inside `.zvec-grep`.
 */
export async function inspect(
  engine: Engine,
  scope: Scope,
  signal: AbortSignal,
  localOnlyPolicy?: Promise<LocalOnlyPolicy>,
): Promise<IndexState> {
  try {
    checkSignal(signal);
    const remoteDefault = await detectRemoteDefaults(engine, scope.root, signal, localOnlyPolicy);
    if (remoteDefault) return remoteDefault;

    const storage = join(scope.root, ".zvec-grep");
    const storageInfo = lstatOrNull(storage);
    if (!storageInfo) return { kind: "absent" };
    if (storageInfo.isSymbolicLink()) {
      return { kind: "unknown", reason: "Workspace index directory must not be a symbolic link" };
    }
    if (!storageInfo.isDirectory()) {
      return { kind: "unknown", reason: "Workspace index path is not a directory" };
    }

    let entries: string[];
    try {
      entries = readdirSync(storage);
    } catch (error) {
      return { kind: "unknown", reason: `Unable to read workspace index directory: ${(error as Error).message}` };
    }
    const entrySet = new Set(entries);

    const artifactInfo = lstatOrNull(join(storage, "pi-zg"));
    if (artifactInfo) {
      if (artifactInfo.isSymbolicLink() || !artifactInfo.isDirectory()) {
        return { kind: "unknown", reason: "Extension scope artifact path is not a safe directory" };
      }
    }

    const allowedEntries = new Set([
      "manifest.json",
      "index",
      "temp",
      "locks",
      "credentials.key",
      "authorization.json",
      "authorization.lock",
      "pi-zg",
    ]);
    if (entries.some((entry) => !allowedEntries.has(entry))) {
      return { kind: "unknown", reason: "Workspace contains unrecognized index state" };
    }

    if (entrySet.has("authorization.json") || entrySet.has("authorization.lock")) {
      const authPath = join(storage, "authorization.json");
      const authInfo = lstatOrNull(authPath);
      if (authInfo) {
        if (authInfo.isSymbolicLink() || !authInfo.isFile()) {
          return { kind: "unknown", reason: "Workspace authorization metadata must be a regular file" };
        }
        try {
          const parsedAuth = parseStrictJson(readFileSync(authPath, "utf8"));
          if (!Array.isArray(parsedAuth)) {
            return { kind: "unknown", reason: "Workspace authorization metadata is invalid" };
          }
        } catch {
          return { kind: "unknown", reason: "Workspace authorization metadata is invalid" };
        }
      }
      return { kind: "remote", reason: "Workspace has saved remote embedding authorization state" };
    }

    if (entrySet.has("credentials.key")) {
      const credentialsInfo = lstatOrNull(join(storage, "credentials.key"));
      if (credentialsInfo && (credentialsInfo.isSymbolicLink() || !credentialsInfo.isFile())) {
        return { kind: "unknown", reason: "Workspace credentials metadata must be a regular file" };
      }
      return { kind: "remote", reason: "Workspace stores embedding credentials" };
    }

    const manifestInfo = lstatOrNull(join(storage, "manifest.json"));
    if (!manifestInfo) {
      const indexRelated = entries.filter((entry) => entry !== "pi-zg");
      if (indexRelated.length > 0) {
        const pending = readPendingBuildState(storage);
        const nativeOnly = indexRelated.every(
          (entry) => entry === "locks" || entry === "temp" || entry === "index",
        );
        if (pending && !pending.hadIndex && nativeOnly) {
          let safe = true;
          for (const name of ["locks", "index"] as const) {
            const info = lstatOrNull(join(storage, name));
            if (info && (info.isSymbolicLink() || !info.isDirectory())) safe = false;
          }
          if (safe) {
            checkSignal(signal);
            return {
              kind: "unknown",
              reason: "Workspace has an incomplete pending index build",
              pendingBuild: { manifest: null },
            };
          }
        }
        return { kind: "unknown", reason: "Workspace contains index data without a manifest" };
      }
      checkSignal(signal);
      return { kind: "absent" };
    }

    checkSignal(signal);
    let manifestText: string;
    try {
      manifestText = readMetadataText(join(storage, "manifest.json"));
    } catch (error) {
      if (error instanceof IndexUnknownError) return { kind: "unknown", reason: error.message };
      throw error;
    }
    let manifestValue: unknown;
    try {
      manifestValue = parseStrictJson(manifestText);
    } catch (error) {
      if (error instanceof StrictJsonError) {
        if (error.message.startsWith("duplicate key")) {
          return { kind: "unknown", reason: "Workspace manifest contains duplicate keys" };
        }
        return { kind: "incompatible", reason: "Workspace manifest is not valid JSON" };
      }
      throw error;
    }
    if (!isPlainObject(manifestValue)) {
      return { kind: "incompatible", reason: "Workspace manifest is not an object" };
    }
    const manifest = manifestValue;
    try {
      rejectUnknownKeys(
        manifest,
        new Set([
          "sourceRoot",
          "scan",
          "indexVersion",
          "storageGeneration",
          "createdTime",
          "updatedTime",
          "index",
        ]),
        "Workspace manifest",
      );
      if (typeof manifest.indexVersion !== "number") {
        return { kind: "incompatible", reason: "Workspace manifest has no valid index version" };
      }
      if (manifest.indexVersion !== SUPPORTED_INDEX_VERSION) {
        return {
          kind: "incompatible",
          reason: `Unsupported workspace index version ${manifest.indexVersion}; expected ${SUPPORTED_INDEX_VERSION}`,
        };
      }
      if (!isPlainObject(manifest.sourceRoot) || typeof manifest.sourceRoot.recordedPath !== "string") {
        return { kind: "incompatible", reason: "Workspace manifest source root is invalid" };
      }
      rejectUnknownKeys(manifest.sourceRoot, new Set(["recordedPath", "recordedUsername"]), "Workspace source root");
      if (
        manifest.sourceRoot.recordedUsername !== undefined &&
        manifest.sourceRoot.recordedUsername !== null &&
        typeof manifest.sourceRoot.recordedUsername !== "string"
      ) {
        return { kind: "incompatible", reason: "Workspace manifest source username is invalid" };
      }
      for (const field of ["createdTime", "updatedTime"] as const) {
        if (manifest[field] !== undefined && !isNonNegativeInteger(manifest[field])) {
          return { kind: "incompatible", reason: "Workspace manifest timestamps are invalid" };
        }
      }

      const scan = parseScanRules(manifest.scan);
      const scanIdentity = createHash("sha256")
        .update(JSON.stringify(scan))
        .digest("hex");
      const manifestRevision = createHash("sha256").update(manifestText).digest("hex");
      if (!isPlainObject(manifest.index) || manifest.index.state !== "enabled") {
        const stateValue = isPlainObject(manifest.index) ? manifest.index.state : undefined;
        if (stateValue === "disabled" || stateValue === "uninitialized") {
          return { kind: "incompatible", reason: `Workspace index is ${stateValue}` };
        }
        return { kind: "incompatible", reason: "Workspace index is not enabled or has an unsupported state" };
      }
      rejectUnknownKeys(manifest.index, new Set(["state", "descriptor"]), "Workspace index state");
      const descriptor = parseDescriptor(manifest.index.descriptor);
      if (descriptor.remote) return { kind: "remote", reason: descriptor.remote };
      if (
        typeof manifest.storageGeneration !== "string" ||
        !STORAGE_GENERATION_PATTERN.test(manifest.storageGeneration)
      ) {
        return { kind: "incompatible", reason: "Workspace manifest storage generation is invalid" };
      }
      const storageGeneration = manifest.storageGeneration;
      if (entrySet.has("temp")) {
        const pending = readPendingBuildState(storage);
        const pendingIndex = lstatOrNull(join(storage, "index"));
        if (
          pending &&
          pending.hadIndex &&
          pendingIndex !== null &&
          !pendingIndex.isSymbolicLink() &&
          pendingIndex.isDirectory()
        ) {
          checkSignal(signal);
          return {
            kind: "unknown",
            reason: "Workspace has an incomplete pending index build",
            pendingBuild: {
              manifest: {
                model: descriptor.model,
                graph: descriptor.graph,
                scanIdentity,
                scan,
                storageGeneration,
                manifestRevision,
              },
            },
          };
        }
        return { kind: "unknown", reason: "Workspace has an incomplete or pending index build" };
      }
      const indexInfo = lstatOrNull(join(storage, "index"));
      if (!indexInfo) {
        return { kind: "unknown", reason: "Workspace index storage is missing" };
      }
      if (indexInfo.isSymbolicLink() || !indexInfo.isDirectory()) {
        return { kind: "unknown", reason: "Workspace index storage must be a regular directory" };
      }
      checkSignal(signal);
      return {
        kind: "compatible-local",
        model: descriptor.model,
        graph: descriptor.graph,
        scanIdentity,
        scan,
        storageGeneration,
        manifestRevision,
      };
    } catch (error) {
      if (error instanceof IndexIncompatibleError) {
        return { kind: "incompatible", reason: error.message };
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof EngineCancelledError) throw error;
    if (error instanceof IndexUnknownError) {
      return { kind: "unknown", reason: error.message };
    }
    if (error instanceof IndexIncompatibleError) {
      return { kind: "incompatible", reason: error.message };
    }
    return { kind: "unknown", reason: `Workspace inspection failed: ${(error as Error).message}` };
  }
}
