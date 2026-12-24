import { lstatSync } from "node:fs";
import { join, sep } from "node:path";
import { withIndexReadLock } from "./coordination.ts";
import { EngineCancelledError, probeShellPolicy, type Engine, type LocalOnlyPolicy, type RunResult, type ShellPolicyProbe } from "./engine.ts";
import type { Generation } from "./indexer.ts";
import { inspect } from "./inspect.ts";
import { compileScope, type Scope } from "./scope.ts";
import { withModelCacheReadLock } from "./storage.ts";
import type { Settings } from "./settings.ts";
import {
  buildEvidence,
  DEFAULT_RESULT_LIMIT,
  MAX_DETAIL_LINES,
  MAX_HIT_TEXT_CHARS,
  MAX_RESULT_LIMIT,
  sanitizeText,
  truncateEvidenceText,
  truncateText,
  type Evidence,
  type EvidenceGroup,
  type EvidenceHit,
  type EvidenceLocation,
  type EvidencePreview,
  type EvidenceTruncation,
} from "./results.ts";

export type SearchPreview = EvidencePreview;
export type SymbolType = "alias" | "class" | "enum" | "function" | "interface" | "module" | "value";

export interface SearchRequest {
  readonly kind: "search";
  readonly hybrid?: string | readonly string[];
  readonly lexical?: string | readonly string[];
  readonly vector?: string | readonly string[];
  readonly fuse?: boolean;
  readonly globs?: readonly string[];
  readonly types?: readonly string[];
  readonly symbolTypes?: readonly SymbolType[];
  readonly preferSymbol?: boolean;
  readonly limit?: number;
  readonly preview?: SearchPreview;
}

export interface ExactRequest {
  readonly kind: "exact";
  readonly pattern: string;
  readonly mode?: "literal" | "regex";
  readonly globs?: readonly string[];
  readonly types?: readonly string[];
  readonly limit?: number;
}

export interface CallersRequest {
  readonly kind: "callers";
  readonly symbol: string;
  readonly globs?: readonly string[];
  readonly limit?: number;
}

export interface CalleesRequest {
  readonly kind: "callees";
  readonly symbol: string;
  readonly globs?: readonly string[];
  readonly limit?: number;
}

export type Query = SearchRequest | ExactRequest | CallersRequest | CalleesRequest;

export class QueryError extends Error {
  readonly code: string = "ZG_QUERY_ERROR";
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "QueryError";
  }
}

export class QueryValidationError extends QueryError {
  override readonly code = "ZG_QUERY_INVALID" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "QueryValidationError";
  }
}

export class QueryStaleError extends QueryError {
  override readonly code = "ZG_QUERY_STALE" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "QueryStaleError";
  }
}

export class QueryParseError extends QueryError {
  override readonly code = "ZG_QUERY_PARSE" as const;
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "QueryParseError";
  }
}

const MAX_QUERY_CHARS = 2_000;
const MAX_GLOB_CHARS = 500;
const MAX_SYMBOL_CHARS = 500;
const MAX_QUERY_GROUPS = 8;
const MAX_GLOBS = 32;
const MAX_TYPES = 20;

const SUPPORTED_FILE_TYPES = new Set([
  "c", "cpp", "go", "java", "javascript", "jsx", "php", "python", "rust", "tsx",
  "typescript", "svelte", "vue", "bash", "csharp", "css", "dockerfile", "kotlin",
  "less", "makefile", "ruby", "scala", "scss", "sql", "swift", "csv", "html",
  "json", "jsonc", "markdown", "mdx", "rst", "text", "toml", "xml", "yaml",
]);

const SYMBOL_TYPES: ReadonlySet<string> = new Set([
  "alias", "class", "enum", "function", "interface", "module", "value",
]);

const REQUEST_KEYS: Readonly<Record<Query["kind"], ReadonlySet<string>>> = {
  search: new Set([
    "kind", "hybrid", "lexical", "vector", "fuse", "globs", "types",
    "symbolTypes", "preferSymbol", "limit", "preview",
  ]),
  exact: new Set(["kind", "pattern", "mode", "globs", "types", "limit"]),
  callers: new Set(["kind", "symbol", "globs", "limit"]),
  callees: new Set(["kind", "symbol", "globs", "limit"]),
};

interface NormalizedSearch {
  readonly kind: "search";
  readonly routes: readonly { readonly flag: "--hybrid" | "--fts" | "--vector"; readonly query: string }[];
  readonly fuse: boolean;
  readonly globs: readonly string[];
  readonly types: readonly string[];
  readonly symbolTypes: readonly string[];
  readonly preferSymbol: boolean;
  readonly limit: number;
  readonly preview: SearchPreview;
}

interface NormalizedExact {
  readonly kind: "exact";
  readonly pattern: string;
  readonly mode: "literal" | "regex";
  readonly globs: readonly string[];
  readonly types: readonly string[];
  readonly limit: number;
}

interface NormalizedGraph {
  readonly kind: "callers" | "callees";
  readonly symbol: string;
  readonly globs: readonly string[];
  readonly limit: number;
}

type NormalizedQuery = NormalizedSearch | NormalizedExact | NormalizedGraph;

function validation(message: string): never {
  throw new QueryValidationError(message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControl(value: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function validateText(value: unknown, label: string, maxLength: number, allowControl: boolean): string {
  if (typeof value !== "string") validation(`${label} must be a string`);
  if (value.length === 0) validation(`${label} must not be empty`);
  if (value.length > maxLength) validation(`${label} is too long`);
  if (value.includes("\0")) validation(`${label} must not contain NUL characters`);
  if (!allowControl && hasControl(value)) validation(`${label} must not contain control characters`);
  return value;
}

function validateQueryList(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  const list = typeof value === "string" ? [value] : Array.isArray(value) ? value : validation(`${label} must be a string or array of strings`);
  if (list.length > MAX_QUERY_GROUPS) validation("too many query groups");
  return list.map((entry, index) => validateText(entry, `${label}[${index}]`, MAX_QUERY_CHARS, true));
}

function validateGlobs(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_GLOBS) validation("globs must be an array of bounded strings");
  return value.map((entry, index) => validateText(entry, `globs[${index}]`, MAX_GLOB_CHARS, false));
}

function validateTypes(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_TYPES) validation("types must be an array of bounded strings");
  return value.map((entry, index) => {
    const type = validateText(entry, `types[${index}]`, 64, false);
    if (!SUPPORTED_FILE_TYPES.has(type)) validation(`Unsupported file type: ${type}`);
    return type;
  });
}

function validateSymbolTypes(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 8) validation("symbolTypes must be an array of symbol types");
  return value.map((entry, index) => {
    const type = validateText(entry, `symbolTypes[${index}]`, 32, false);
    if (!SYMBOL_TYPES.has(type)) validation(`Unsupported symbol type: ${type}`);
    return type;
  });
}

function validateBoolean(value: unknown, label: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean") validation(`${label} must be a boolean`);
  return value;
}

function validateLimit(value: unknown): number {
  if (value === undefined) return DEFAULT_RESULT_LIMIT;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_RESULT_LIMIT) {
    validation(`limit must be an integer between 1 and ${MAX_RESULT_LIMIT}`);
  }
  return value;
}

function validatePreview(value: unknown): SearchPreview {
  if (value === undefined) return "none";
  if (value !== "none" && value !== "short" && value !== "full") {
    validation("preview must be 'none', 'short' or 'full'");
  }
  return value;
}

function validateSymbol(value: unknown): string {
  const symbol = validateText(value, "symbol", MAX_SYMBOL_CHARS, false);
  if (symbol.trim().length === 0) validation("symbol must not be blank");
  if (symbol.startsWith("-")) validation("symbol must not start with '-'");
  return symbol;
}

function validateRequest(raw: unknown): NormalizedQuery {
  if (!isPlainObject(raw)) validation("query request must be an object");
  const kind = raw.kind;
  if (kind !== "search" && kind !== "exact" && kind !== "callers" && kind !== "callees") {
    validation("query kind must be search, exact, callers or callees");
  }
  const allowed = REQUEST_KEYS[kind];
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) validation(`Unsupported query field: ${key}`);
  }
  if (kind === "search") {
    const routes: { flag: "--hybrid" | "--fts" | "--vector"; query: string }[] = [];
    for (const [field, flag, rawValue] of [
      ["hybrid", "--hybrid", raw.hybrid],
      ["lexical", "--fts", raw.lexical],
      ["vector", "--vector", raw.vector],
    ] as const) {
      for (const entry of validateQueryList(rawValue, field)) {
        if (entry.trim().length === 0) validation(`search ${field} query must not be blank`);
        routes.push({ flag, query: entry });
      }
    }
    if (routes.length === 0) validation("search requires at least one hybrid, lexical or vector query");
    if (routes.length > MAX_QUERY_GROUPS) validation("too many query groups");
    return {
      kind: "search",
      routes,
      fuse: validateBoolean(raw.fuse, "fuse"),
      globs: validateGlobs(raw.globs),
      types: validateTypes(raw.types),
      symbolTypes: validateSymbolTypes(raw.symbolTypes),
      preferSymbol: validateBoolean(raw.preferSymbol, "preferSymbol"),
      limit: validateLimit(raw.limit),
      preview: validatePreview(raw.preview),
    };
  }
  if (kind === "exact") {
    const pattern = validateText(raw.pattern, "pattern", MAX_QUERY_CHARS, true);
    if (pattern.trim().length === 0) validation("pattern must not be blank");
    const mode = raw.mode === undefined ? "literal" : raw.mode;
    if (mode !== "literal" && mode !== "regex") validation("exact mode must be 'literal' or 'regex'");
    const globs = validateGlobs(raw.globs);
    compileExactGlobs(globs);
    return {
      kind: "exact",
      pattern,
      mode,
      globs,
      types: validateTypes(raw.types),
      limit: validateLimit(raw.limit),
    };
  }
  return {
    kind,
    symbol: validateSymbol(raw.symbol),
    globs: validateGlobs(raw.globs),
    limit: validateLimit(raw.limit),
  };
}

/** Validates a typed query request before any engine or index work is started. */
export function validateQueryRequest(request: unknown): void {
  validateRequest(request);
}

function validateScope(scope: Scope): void {
  if (!isPlainObject(scope)) validation("Unverified project scope");
  if (typeof scope.root !== "string" || !scope.root.startsWith("/")) validation("Unverified project scope root");
  if (typeof scope.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(scope.fingerprint)) {
    validation("Unverified project scope fingerprint");
  }
  if (typeof scope.includes !== "function") validation("Unverified project scope membership");
  if (!Array.isArray(scope.scanArguments) || scope.scanArguments.length !== 0) {
    validation("Unverified project scope scan arguments");
  }
}

function distributeBudgets(limit: number, groups: number): number[] {
  const budgets: number[] = [];
  let remaining = limit;
  for (let index = 0; index < groups; index += 1) {
    const slots = groups - index;
    const budget = Math.min(remaining, Math.ceil(remaining / slots));
    budgets.push(budget);
    remaining -= budget;
  }
  return budgets;
}

interface SearchPlan {
  readonly argv: string[];
  readonly warmArgv: string[];
  readonly budgets: number[];
  readonly groupQueries: string[];
}

function buildSearchPlan(request: NormalizedSearch): SearchPlan {
  const groupQueries = request.routes.map((route) => sanitizeText(route.query));
  const groupCount = request.fuse ? 1 : request.routes.length;
  const budgets = distributeBudgets(request.limit, groupCount);
  const maxBudget = Math.max(1, ...budgets);
  const cliLimit = Math.min(MAX_RESULT_LIMIT, maxBudget < MAX_RESULT_LIMIT ? maxBudget + 1 : MAX_RESULT_LIMIT);
  const baseArgv: string[] = [];
  for (const route of request.routes) baseArgv.push(route.flag, route.query);
  if (request.fuse) baseArgv.push("--fuse");
  for (const glob of request.globs) baseArgv.push("--glob", glob);
  for (const type of request.types) baseArgv.push("--type", type);
  for (const symbolType of request.symbolTypes) baseArgv.push("--symbol-type", symbolType);
  if (request.preferSymbol) baseArgv.push("--prefer-symbol");
  baseArgv.push(
    "--limit", String(cliLimit),
    "--preview", request.preview,
    "--refresh", "off",
    "--color", "never",
  );
  const argv = [...baseArgv.slice(0, -4), "--mode", "direct", ...baseArgv.slice(-4)];
  return { argv, warmArgv: baseArgv, budgets, groupQueries };
}

const EXACT_TYPE_EXTENSIONS: Readonly<Record<string, readonly string[]>> = {
  c: [".c", ".h"],
  cpp: [".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp", ".hxx", ".inl"],
  go: [".go"],
  java: [".java", ".jsp", ".jspx", ".properties"],
  javascript: [".js", ".mjs", ".cjs"],
  jsx: [".jsx"],
  php: [".php", ".php3", ".php4", ".php5", ".phtml"],
  python: [".py", ".pyi", ".pyw"],
  rust: [".rs"],
  tsx: [".tsx"],
  typescript: [".ts", ".tsx", ".mts", ".cts"],
  svelte: [".svelte"],
  vue: [".vue"],
  bash: [".sh", ".bash", ".zsh"],
  csharp: [".cs", ".csx"],
  css: [".css", ".scss"],
  dockerfile: [".dockerfile"],
  kotlin: [".kt", ".kts"],
  less: [".less"],
  makefile: [".mk"],
  ruby: [".rb", ".gemspec", ".rake"],
  scala: [".scala", ".sbt", ".sc"],
  scss: [".scss"],
  sql: [".sql"],
  swift: [".swift"],
  csv: [".csv"],
  html: [".html", ".htm", ".xhtml"],
  json: [".json", ".jsonl", ".geojson"],
  jsonc: [".jsonc"],
  markdown: [".md", ".markdown", ".mdown", ".mdwn", ".mkd", ".mkdn", ".mdx"],
  mdx: [".mdx"],
  rst: [".rst"],
  text: [".txt"],
  toml: [".toml"],
  xml: [".xml", ".xsd", ".xsl", ".xslt", ".svg", ".xhtml", ".plist"],
  yaml: [".yaml", ".yml"],
};

const EXACT_TYPE_BASENAMES: Readonly<Record<string, readonly string[]>> = {
  dockerfile: ["Dockerfile"],
  makefile: ["Makefile", "makefile", "GNUmakefile"],
  ruby: ["Rakefile", "Gemfile"],
};

function matchesExactTypes(relativePath: string, types: readonly string[]): boolean {
  if (types.length === 0) return true;
  const slash = relativePath.lastIndexOf("/");
  const base = slash >= 0 ? relativePath.slice(slash + 1) : relativePath;
  const lowerBase = base.toLowerCase();
  for (const type of types) {
    const basenames = EXACT_TYPE_BASENAMES[type];
    if (basenames?.some((name) => base === name || (type === "dockerfile" && base.startsWith(`${name}.`)))) {
      return true;
    }
    const extensions = EXACT_TYPE_EXTENSIONS[type];
    if (extensions?.some((ext) => lowerBase.endsWith(ext))) {
      return true;
    }
  }
  return false;
}

/**
 * Maps pi-zg supported file types to ripgrep `-t` superset names accepted by pinned `zg --rg`.
 *
 * `undefined` means pinned `zg --rg` has no built-in `-t` superset covering the type (for example
 * `jsonc`), so exact search omits `-t` from `--rg` when that type is requested and filters paths
 * with `matchesExactTypes`. Types mapped to a broader ripgrep `-t` (such as `tsx -> ts`,
 * `jsx -> js`, `scss -> css`, `mdx -> markdown`, `javascript -> js`) are also narrowed via
 * `matchesExactTypes`.
 */
const EXACT_ENGINE_TYPE_MAP: Readonly<Record<string, string | undefined>> = {
  c: "c",
  cpp: "cpp",
  go: "go",
  java: "java",
  javascript: "js",
  jsx: "js",
  php: "php",
  python: "python",
  rust: "rust",
  tsx: "ts",
  typescript: "typescript",
  svelte: "svelte",
  vue: "vue",
  bash: "sh",
  csharp: "csharp",
  css: "css",
  dockerfile: "docker",
  kotlin: "kotlin",
  less: "less",
  makefile: "make",
  ruby: "ruby",
  scala: "scala",
  scss: "css",
  sql: "sql",
  swift: "swift",
  csv: "csv",
  html: "html",
  json: "json",
  jsonc: undefined,
  markdown: "markdown",
  mdx: "markdown",
  rst: "rst",
  text: "txt",
  toml: "toml",
  xml: "xml",
  yaml: "yaml",
};

const EXACT_TYPE_NEEDS_POST_FILTER = new Set([
  "javascript",
  "jsx",
  "tsx",
  "scss",
  "mdx",
  "jsonc",
  "css",
]);

function resolveExactEngineTypes(types: readonly string[]): {
  readonly engineTypes: readonly string[];
  readonly postFilterTypes: readonly string[];
} {
  if (types.length === 0) return { engineTypes: [], postFilterTypes: [] };
  const mapped: string[] = [];
  let allMapped = true;
  let needsPostFilter = false;
  for (const type of types) {
    const engineType = EXACT_ENGINE_TYPE_MAP[type];
    if (engineType === undefined) {
      allMapped = false;
      needsPostFilter = true;
    } else {
      if (!mapped.includes(engineType)) mapped.push(engineType);
      if (EXACT_TYPE_NEEDS_POST_FILTER.has(type)) needsPostFilter = true;
    }
  }
  return {
    engineTypes: allMapped ? mapped : [],
    postFilterTypes: needsPostFilter ? types : [],
  };
}

function createExactRunPrefix(
  request: NormalizedExact,
  compiledGlobs: CompiledExactGlobs,
  engineTypes: readonly string[],
): string[] {
  const argv = ["--rg"];
  if (request.mode === "literal") argv.push("-F");
  argv.push("-e", request.pattern);
  for (const glob of compiledGlobs.safeEngineNegativeGlobs) argv.push("-g", glob);
  for (const type of engineTypes) argv.push("-t", type);
  return argv;
}

const MAX_GLOB_BRACE_ALTERNATIVES = 64;

function escapeExactGlobRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function expandExactGlobBraces(pattern: string): string[] {
  let results = [pattern];
  for (;;) {
    const next: string[] = [];
    let expandedAny = false;
    for (const candidate of results) {
      let open = -1;
      let close = -1;
      let depth = 0;
      for (let index = 0; index < candidate.length; index += 1) {
        const char = candidate[index]!;
        if (char === "\\") {
          index += 1;
          continue;
        }
        if (char === "{") {
          if (depth === 0) open = index;
          depth += 1;
        } else if (char === "}") {
          depth -= 1;
          if (depth < 0) validation(`Invalid exact glob: unmatched '}' in ${pattern}`);
          if (depth === 0) {
            close = index;
            break;
          }
        }
      }
      if (depth !== 0) validation(`Invalid exact glob: unclosed '{' in ${pattern}`);
      if (open < 0 || close < 0) {
        next.push(candidate);
        continue;
      }
      expandedAny = true;
      const prefix = candidate.slice(0, open);
      const suffix = candidate.slice(close + 1);
      const inner = candidate.slice(open + 1, close);
      const parts: string[] = [];
      let current = "";
      let innerDepth = 0;
      for (let index = 0; index < inner.length; index += 1) {
        const char = inner[index]!;
        if (char === "\\") {
          current += char + (inner[index + 1] ?? "");
          index += 1;
          continue;
        }
        if (char === "{") innerDepth += 1;
        else if (char === "}") innerDepth -= 1;
        else if (char === "," && innerDepth === 0) {
          parts.push(current);
          current = "";
          continue;
        }
        current += char;
      }
      parts.push(current);
      for (const part of parts) {
        next.push(`${prefix}${part}${suffix}`);
        if (next.length > MAX_GLOB_BRACE_ALTERNATIVES) {
          validation(`Exact glob brace expansion is too broad: ${pattern}`);
        }
      }
    }
    results = next;
    if (!expandedAny) break;
  }
  return results;
}

function exactGlobPartToRegexSource(pattern: string): string {
  let output = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "\\") {
      index += 1;
      if (index >= pattern.length) validation(`Invalid exact glob: trailing escape in ${pattern}`);
      output += escapeExactGlobRegExp(pattern[index]!);
      continue;
    }
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          output += "(?:.*/)?";
          index += 2;
        } else {
          output += ".*";
          index += 1;
        }
      } else {
        output += "[^/]*";
      }
      continue;
    }
    if (char === "?") {
      output += "[^/]";
      continue;
    }
    if (char === "[") {
      let cursor = index + 1;
      let negatedClass = false;
      if (cursor < pattern.length && (pattern[cursor] === "!" || pattern[cursor] === "^")) {
        negatedClass = true;
        cursor += 1;
      }
      let content = "";
      let closed = false;
      for (; cursor < pattern.length; cursor += 1) {
        const current = pattern[cursor]!;
        if (current === "]" && content.length > 0) {
          closed = true;
          break;
        }
        if (current === "\\") {
          if (cursor + 1 >= pattern.length) {
            validation(`Invalid exact glob: trailing escape in ${pattern}`);
          }
          content += `\\${pattern[cursor + 1]!}`;
          cursor += 1;
          continue;
        }
        if (current === "]") {
          content += "\\]";
          continue;
        }
        content += current;
      }
      if (!closed) validation(`Invalid exact glob: unclosed character class in ${pattern}`);
      if (content.length === 0) validation(`Invalid exact glob: empty character class in ${pattern}`);
      output += `(?!/)[${negatedClass ? "^" : ""}${content}]`;
      index = cursor;
      continue;
    }
    output += escapeExactGlobRegExp(char);
  }
  return output;
}

interface CompiledExactGlobAlt {
  readonly dirOnly: boolean;
  readonly anchored: boolean;
  readonly regex: RegExp;
}

interface CompiledExactGlobRule {
  readonly negated: boolean;
  readonly alternatives: readonly CompiledExactGlobAlt[];
}

interface CompiledExactGlobs {
  readonly rules: readonly CompiledExactGlobRule[];
  readonly hasPositive: boolean;
  /**
   * Negative user globs that are safe to pass to managed `--rg`.
   *
   * Positive user globs are never passed to `--rg` because ripgrep treats positive `-g` overrides
   * above `.gitignore`, `.git/info/exclude`, `--ignore-file` and hidden rules, which would cause
   * the engine to read denied siblings and secrets before post-filtering. Negative globs appearing
   * after the last positive glob (or all globs when none are positive) remain strictly excluding.
   */
  readonly safeEngineNegativeGlobs: readonly string[];
}

function compileExactGlobs(globs: readonly string[]): CompiledExactGlobs {
  const rules: CompiledExactGlobRule[] = [];
  let lastPositiveIndex = -1;
  for (let index = 0; index < globs.length; index += 1) {
    const raw = globs[index]!;
    const negated = raw.startsWith("!");
    const body = negated ? raw.slice(1) : raw;
    if (body.length === 0) validation("globs must not contain an empty pattern");
    const expanded = expandExactGlobBraces(body);
    const alternatives: CompiledExactGlobAlt[] = [];
    for (let alt of expanded) {
      const dirOnly = alt.endsWith("/");
      if (dirOnly) alt = alt.slice(0, -1);
      const hasLeadingSlash = alt.startsWith("/");
      if (hasLeadingSlash) alt = alt.slice(1);
      if (alt.length === 0) validation("globs must not contain an empty pattern");
      const anchored = hasLeadingSlash || alt.includes("/");
      let regex: RegExp;
      try {
        regex = new RegExp(`^${exactGlobPartToRegexSource(alt)}$`);
      } catch {
        validation(`Invalid exact glob: ${raw}`);
      }
      alternatives.push({
        dirOnly,
        anchored,
        regex,
      });
    }
    rules.push({ negated, alternatives });
    if (!negated) lastPositiveIndex = index;
  }
  const hasPositive = lastPositiveIndex >= 0;
  const safeEngineNegativeGlobs = globs.slice(lastPositiveIndex + 1).filter((glob) => glob.startsWith("!"));
  return { rules, hasPositive, safeEngineNegativeGlobs };
}

function exactGlobRuleMatchesPath(rule: CompiledExactGlobRule, relativePath: string): boolean {
  const segments = relativePath.split("/");
  for (const alt of rule.alternatives) {
    if (alt.anchored) {
      if (!alt.dirOnly && alt.regex.test(relativePath)) return true;
      if (rule.negated || alt.dirOnly) {
        for (let index = 1; index < segments.length; index += 1) {
          if (alt.regex.test(segments.slice(0, index).join("/"))) return true;
        }
      }
      continue;
    }
    if (!alt.dirOnly && alt.regex.test(segments[segments.length - 1]!)) return true;
    if (rule.negated || alt.dirOnly) {
      for (let index = 0; index < segments.length - 1; index += 1) {
        if (alt.regex.test(segments[index]!)) return true;
      }
    }
  }
  return false;
}

function matchesExactGlobs(relativePath: string, compiled: CompiledExactGlobs): boolean {
  if (compiled.rules.length === 0) return true;
  let state: boolean | undefined;
  for (const rule of compiled.rules) {
    if (!exactGlobRuleMatchesPath(rule, relativePath)) continue;
    state = !rule.negated;
  }
  if (compiled.hasPositive) return state === true;
  return state !== false;
}

interface ExactSearchPlan {
  readonly argv: string[];
  readonly compiledGlobs: CompiledExactGlobs;
  readonly postFilterTypes: readonly string[];
}

/**
 * Builds the native exact-search command plan for managed `--rg`.
 *
 * Uses the pinned engine's default file selection with no ignore overrides, extra roots or hidden
 * flags. Positive user globs are never passed as `-g` to `--rg` (which would force ignored files
 * into native search) and are applied as narrowing post-filters instead.
 */
function buildExactPlan(request: NormalizedExact): ExactSearchPlan {
  const compiledGlobs = compileExactGlobs(request.globs);
  const { engineTypes, postFilterTypes } = resolveExactEngineTypes(request.types);
  const argv = createExactRunPrefix(request, compiledGlobs, engineTypes);
  argv.push("-m", String(request.limit + 1), "--mode", "direct", "--color", "never");
  return { argv, compiledGlobs, postFilterTypes };
}

function buildGraphArgs(request: NormalizedGraph): { readonly argv: string[]; readonly warmArgv: string[] } {
  const baseArgv = [request.kind === "callers" ? "--callers" : "--callees", request.symbol];
  for (const glob of request.globs) baseArgv.push("--glob", glob);
  baseArgv.push("--limit", String(request.limit), "--color", "never");
  const argv = [...baseArgv.slice(0, -2), "--mode", "direct", "--color", "never"];
  return { argv, warmArgv: baseArgv };
}

function safeAllowedPath(scope: Scope, path: string): boolean {
  if (path.length === 0 || hasControl(path)) return false;
  try {
    return scope.includes(path) === true;
  } catch {
    return false;
  }
}

function boundedLine(raw: string): { readonly text: string; readonly truncated: boolean } {
  return truncateEvidenceText(sanitizeText(raw), MAX_HIT_TEXT_CHARS);
}

interface RawSourceLine {
  readonly line: number;
  readonly text: string;
}

interface RawItem {
  readonly rank: number;
  readonly path: string;
  readonly start: number;
  readonly endLine: number | undefined;
  readonly sourceLines: RawSourceLine[];
  symbol: string | undefined;
  symbolKind: string | undefined;
  stale: boolean;
  more: boolean;
}

interface RawGroup {
  readonly index: number;
  readonly total: number;
  readonly query: string | undefined;
  readonly items: RawItem[];
}

interface ParsedSearch {
  readonly groups: readonly EvidenceGroup[];
  readonly hits: readonly EvidenceHit[];
  readonly locations: readonly EvidenceLocation[];
  readonly hitTruncated: boolean;
  readonly linesTruncated: boolean;
  readonly detailTruncated: boolean;
  readonly warnings: string[];
}

function parseSearchHeader(
  line: string,
): { rank: number; path: string; start: number; endLine: number | undefined } | undefined {
  const ranged = /^#(\d+) (.*):(?:bytes:\d+-\d+|file)$/.exec(line);
  if (ranged) {
    const rank = Number(ranged[1]);
    if (!Number.isSafeInteger(rank)) throw new QueryParseError("Invalid indexed result header");
    return { rank, path: ranged[2]!, start: 1, endLine: undefined };
  }
  const numeric = /^#(\d+) (.*):(\d+)(?:-(\d+))?$/.exec(line);
  if (!numeric) return undefined;
  const rank = Number(numeric[1]);
  const start = Number(numeric[3]);
  const endLine = numeric[4] === undefined ? undefined : Number(numeric[4]);
  if (!Number.isSafeInteger(rank) || !Number.isSafeInteger(start) || (endLine !== undefined && !Number.isSafeInteger(endLine))) {
    throw new QueryParseError("Invalid indexed result header");
  }
  return { rank, path: numeric[2]!, start, endLine };
}

function parseIndexedSearch(
  output: string,
  request: NormalizedSearch,
  plan: SearchPlan,
  scope: Scope,
  engineTruncated: boolean,
): ParsedSearch {
  const lines = output.split(/\r?\n/);
  const rawGroups: RawGroup[] = [];
  let currentGroup: RawGroup | undefined;
  let currentItem: RawItem | undefined;
  let explicitGroups = false;
  let sawNoMatches = false;
  let sawNoSearchable = false;

  const ensureGroup = (): RawGroup => {
    if (!currentGroup) {
      currentGroup = { index: 1, total: 1, query: undefined, items: [] };
      rawGroups.push(currentGroup);
    }
    return currentGroup;
  };
  const finalizeItem = (): void => {
    if (currentItem) {
      ensureGroup().items.push(currentItem);
      currentItem = undefined;
    }
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.length === 0) continue;
    if (line === "No matches.") {
      sawNoMatches = true;
      continue;
    }
    if (line === "No searchable files.") {
      sawNoSearchable = true;
      continue;
    }
    const divider = /^-- query (\d+)\/(\d+): (.*) --$/.exec(line);
    if (divider) {
      finalizeItem();
      const groupIndex = Number(divider[1]);
      const total = Number(divider[2]);
      if (
        !Number.isSafeInteger(groupIndex) ||
        !Number.isSafeInteger(total) ||
        groupIndex < 1 ||
        total < 1 ||
        groupIndex > total
      ) {
        throw new QueryParseError("Invalid query group divider");
      }
      explicitGroups = true;
      currentGroup = { index: groupIndex, total, query: sanitizeText(divider[3]!), items: [] };
      rawGroups.push(currentGroup);
      continue;
    }
    const header = parseSearchHeader(line);
    if (header) {
      finalizeItem();
      currentItem = {
        rank: header.rank,
        path: header.path,
        start: header.start,
        endLine: header.endLine,
        sourceLines: [],
        symbol: undefined,
        symbolKind: undefined,
        stale: false,
        more: false,
      };
      continue;
    }
    if (currentItem) {
      if (line === "status: possibly_stale") {
        currentItem.stale = true;
        continue;
      }
      const symbol = /^symbol:\s*(?:\[([^\]]+)\]\s*)?(.*)$/.exec(line);
      if (symbol && !line.includes("\t")) {
        currentItem.symbolKind = symbol[1];
        currentItem.symbol = sanitizeText(symbol[2]!.trim());
        continue;
      }

      // Real pinned markdown items carry column-0 metadata lines before their preview lines:
      // `heading: <text>` (which may contain tabs or text that looks like other metadata),
      // `heading_level: <positive int>` and, for nested headings, `scope: <parent heading path>`.
      // Preview lines never start at column 0 (`  N: text` or `N\ttext`), so these shapes cannot be
      // confused with source text. Values are validated here and deliberately not exposed as evidence:
      // a hit keeps its path, line and source text only. Any other metadata shape stays unrecognized.
      const headingLevel = /^heading_level: (\d+)$/.exec(line);
      if (headingLevel) {
        const level = Number(headingLevel[1]!);
        if (!Number.isSafeInteger(level) || level < 1) {
          throw new QueryParseError("Invalid heading level in indexed result metadata");
        }
        continue;
      }
      if (/^(?:heading|scope): /.test(line)) continue;
      const fullSource = /^ {2}(\d+): (.*)$/.exec(line);
      if (fullSource) {
        currentItem.sourceLines.push({ line: Number(fullSource[1]), text: fullSource[2]! });
        continue;
      }
      const noneSource = /^(\d+)\t(.*)$/.exec(line);
      if (noneSource) {
        currentItem.sourceLines.push({ line: Number(noneSource[1]), text: noneSource[2]! });
        continue;
      }
      if (line === "  …" || line === "  ...") {
        currentItem.more = true;
        continue;
      }
    }
    if (engineTruncated && index === lines.length - 1) break;
    throw new QueryParseError("Unrecognized zvec-grep search output format");
  }
  finalizeItem();

  if (rawGroups.length === 0) {
    if (engineTruncated) throw new QueryParseError("Search output was truncated before any results");
    if (output.trim().length === 0) throw new QueryParseError("zvec-grep returned no search output");
    if (sawNoMatches || sawNoSearchable) {
      return {
        groups: [],
        hits: [],
        locations: [],
        hitTruncated: false,
        linesTruncated: false,
        detailTruncated: false,
        warnings: sawNoSearchable ? ["No searchable files matched the approved scope."] : [],
      };
    }
    throw new QueryParseError("Unrecognized zvec-grep search output format");
  }

  const warnings: string[] = [];
  const groupHits = new Map<number, { query: string; hits: EvidenceHit[]; truncated: boolean }>();
  let hitsTruncated = false;
  let linesTruncated = false;
  let detailTruncated = false;

  for (const rawGroup of rawGroups) {
    const groupIndex = explicitGroups ? rawGroup.index : 1;
    const query =
      rawGroup.query ??
      (plan.groupQueries.length === 1
        ? plan.groupQueries[0]!
        : request.fuse
          ? plan.groupQueries.join(" | ")
          : plan.groupQueries[0] ?? "query");
    const budget = plan.budgets[groupIndex - 1] ?? 0;
    const storedHits: EvidenceHit[] = [];
    let observedAllowed = 0;
    for (const item of rawGroup.items) {
      if (!safeAllowedPath(scope, item.path)) continue;
      observedAllowed += 1;
      if (item.sourceLines.length === 0) throw new QueryParseError("Indexed result is missing a preview line");
      const sourceForHit = item.sourceLines.find((source) => source.line === item.start) ?? item.sourceLines[0]!;
      const text = boundedLine(sourceForHit.text);
      if (text.truncated) linesTruncated = true;
      let details: string[] | undefined;
      if (request.preview !== "none") {
        const linesToInclude = item.sourceLines.slice(0, MAX_DETAIL_LINES);
        if (item.sourceLines.length > MAX_DETAIL_LINES) detailTruncated = true;
        const boundedDetails = linesToInclude.map((sourceLine) => {
          const detail = boundedLine(`${sourceLine.line}: ${sourceLine.text}`);
          if (detail.truncated) linesTruncated = true;
          return detail.text;
        });
        details = boundedDetails;
      }
      if (item.more) detailTruncated = true;
      if (item.stale) warnings.push("Index results may be stale; refresh the generation before relying on them.");
      const hit: EvidenceHit = {
        path: item.path,
        line: sourceForHit.line,
        ...(item.endLine !== undefined && item.endLine > sourceForHit.line ? { endLine: item.endLine } : {}),
        rank: item.rank,
        text: text.text,
        group: query,
        queryIndex: groupIndex,
        queryTotal: rawGroup.total,
        ...(item.symbol !== undefined ? { symbol: item.symbol } : {}),
        ...(item.symbolKind !== undefined ? { symbolKind: item.symbolKind } : {}),
        ...(details !== undefined ? { details } : {}),
      };
      if (storedHits.length < budget) storedHits.push(hit);
      else hitsTruncated = true;
    }
    const truncated = observedAllowed > budget;
    if (truncated) hitsTruncated = true;
    if (storedHits.length > 0) {
      const existing = groupHits.get(groupIndex);
      if (existing) {
        existing.hits.push(...storedHits);
        existing.truncated ||= truncated;
      } else {
        groupHits.set(groupIndex, { query, hits: storedHits, truncated });
      }
    }
  }

  const orderedGroups = [...groupHits.entries()].sort((left, right) => left[0] - right[0]);
  const groups: EvidenceGroup[] = [];
  const hits: EvidenceHit[] = [];
  let remaining = request.limit;
  for (const [, group] of orderedGroups) {
    const take = Math.min(group.hits.length, remaining);
    if (take < group.hits.length) hitsTruncated = true;
    const taken = group.hits.slice(0, take);
    if (taken.length > 0) {
      groups.push({ query: group.query, hits: taken, truncated: group.truncated || take < group.hits.length });
      hits.push(...taken);
    }
    remaining -= take;
  }
  const locations: EvidenceLocation[] = hits.map((hit) => ({
    path: hit.path,
    line: hit.line,
    ...(hit.endLine !== undefined ? { endLine: hit.endLine } : {}),
    role: "match" as const,
    ...(hit.symbol !== undefined ? { symbol: hit.symbol } : {}),
    ...(hit.symbolKind !== undefined ? { symbolKind: hit.symbolKind } : {}),
  }));
  return {
    groups,
    hits,
    locations,
    hitTruncated: hitsTruncated,
    linesTruncated,
    detailTruncated,
    warnings,
  };
}

interface ParsedExact {
  readonly hits: readonly EvidenceHit[];
  readonly hitTruncated: boolean;
  readonly linesTruncated: boolean;
}

function parseExactOutput(
  output: string,
  scope: Scope,
  limit: number,
  engineTruncated: boolean,
  compiledGlobs?: CompiledExactGlobs,
  postFilterTypes?: readonly string[],
): ParsedExact {
  if (output.trim().length === 0) throw new QueryParseError("zvec-grep returned no exact-search output");
  const lines = output.split(/\r?\n/);
  if (lines.some((line) => line.replace(/\r$/, "") === "No matches.")) {
    return { hits: [], hitTruncated: false, linesTruncated: false };
  }
  const hits: EvidenceHit[] = [];
  const seen = new Set<string>();
  let currentPath: string | undefined;
  let currentAllowed = false;
  let hitsTruncated = false;
  let linesTruncated = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.replace(/\r$/, "");
    if (line.length === 0) continue;
    if (line === "No searchable files.") continue;
    const match = /^ {2}(\d+): (.*)$/.exec(line);
    if (match) {
      if (currentPath === undefined) throw new QueryParseError("Exact result line has no file path");
      if (!currentAllowed) continue;
      const lineNumber = Number(match[1]);
      const dedupeKey = `${currentPath}\0${lineNumber}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      if (hits.length >= limit) {
        hitsTruncated = true;
        break;
      }
      const bounded = boundedLine(match[2]!);
      if (bounded.truncated) linesTruncated = true;
      hits.push({ path: currentPath, line: lineNumber, rank: hits.length + 1, text: bounded.text });
      continue;
    }
    if (line.startsWith("  ")) {
      if (engineTruncated && index === lines.length - 1) break;
      throw new QueryParseError("Unrecognized exact-search output format");
    }
    currentPath = line.startsWith("./") ? line.slice(2) : line;
    const inScope = safeAllowedPath(scope, currentPath);
    if (!inScope) {
      currentAllowed = false;
    } else {
      const globOk = compiledGlobs ? matchesExactGlobs(currentPath, compiledGlobs) : true;
      const typeOk =
        postFilterTypes && postFilterTypes.length > 0 ? matchesExactTypes(currentPath, postFilterTypes) : true;
      currentAllowed = globOk && typeOk;
    }
  }
  return { hits, hitTruncated: hitsTruncated, linesTruncated };
}

interface RawEndpoint {
  readonly name?: string;
  readonly path?: string;
  readonly line?: number;
}

interface RawEdge {
  readonly endpoint: RawEndpoint;
  callPath?: string;
  callLine?: number;
  callColumn?: number;
}

interface RawMatch {
  readonly name: string;
  readonly path: string;
  readonly line: number;
  readonly edges: RawEdge[];
  noResolved: boolean;
  truncated: boolean;
}

interface ParsedGraph {
  readonly hits: readonly EvidenceHit[];
  readonly locations: readonly EvidenceLocation[];
  readonly membershipPaths: readonly string[];
  readonly hitTruncated: boolean;
  readonly linesTruncated: boolean;
  readonly inconclusive: boolean;
  readonly warnings: string[];
}

function parseDefinitionLine(line: string): { name: string; path: string; line: number } | undefined {
  const match = /^(.*?)  (.+):(\d+)$/.exec(line);
  if (!match) return undefined;
  const name = match[1]!;
  const path = match[2]!;
  const lineNumber = Number(match[3]);
  if (name.length === 0 || path.length === 0 || !Number.isSafeInteger(lineNumber)) return undefined;
  return { name, path, line: lineNumber };
}

function parseLocation(raw: string): { path: string; line: number | undefined; column: number | undefined } | undefined {
  if (raw.endsWith(" (position unavailable)")) {
    const path = raw.slice(0, -" (position unavailable)".length);
    return path.length > 0 ? { path, line: undefined, column: undefined } : undefined;
  }
  const withColumn = /^(.*):(\d+):(\d+)$/.exec(raw);
  if (withColumn) return { path: withColumn[1]!, line: Number(withColumn[2]), column: Number(withColumn[3]) };
  const withLine = /^(.*):(\d+)$/.exec(raw);
  if (withLine) return { path: withLine[1]!, line: Number(withLine[2]), column: undefined };
  return undefined;
}

function parseGraphOutput(
  output: string,
  kind: "callers" | "callees",
  scope: Scope,
  limit: number,
  engineTruncated: boolean,
): ParsedGraph {
  if (output.trim().length === 0) throw new QueryParseError("zvec-grep returned no relationship output");
  const lines = output.split(/\r?\n/);
  const matches: RawMatch[] = [];
  let currentMatch: RawMatch | undefined;
  let currentEdge: RawEdge | undefined;
  let inSuggestions = false;
  let suggestions = 0;
  let sawNoMatches = false;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!.replace(/\r$/, "");
    if (line.length === 0) continue;
    if (line === "No matches.") {
      sawNoMatches = true;
      continue;
    }
    if (line === "Suggestions (retry with an exact name):") {
      inSuggestions = true;
      currentEdge = undefined;
      continue;
    }
    if (inSuggestions) {
      if (line.startsWith("  ")) {
        suggestions += 1;
        continue;
      }
      if (engineTruncated && index === lines.length - 1) break;
      throw new QueryParseError("Unrecognized relationship suggestion format");
    }
    if (line.startsWith("  ") && !line.startsWith("    ")) {
      if (!currentMatch) throw new QueryParseError("Relationship heading has no matching definition");
      if (
        line === "  Callers:" ||
        line === "  Callees:" ||
        line === "  Callers and callees:" ||
        line === "  Incoming relationships:" ||
        line === "  Outgoing relationships:" ||
        line === "  Relationships:"
      ) {
        currentEdge = undefined;
        continue;
      }
      throw new QueryParseError("Unrecognized relationship heading");
    }
    if (line.startsWith("    ")) {
      if (!currentMatch) throw new QueryParseError("Relationship entry has no matching definition");
      if (line.startsWith("      ")) {
        if (!currentEdge) throw new QueryParseError("Relationship location has no endpoint");
        const match = /^(?:call at|at) (.+)$/.exec(line.slice(6));
        if (!match) throw new QueryParseError("Unrecognized relationship location");
        const location = parseLocation(match[1]!);
        if (!location) throw new QueryParseError("Invalid relationship location");
        currentEdge.callPath = location.path;
        currentEdge.callLine = location.line;
        currentEdge.callColumn = location.column;
        currentMatch.edges.push(currentEdge);
        currentEdge = undefined;
        continue;
      }
      const content = line.slice(4);
      if (content === "No resolved call sites.") {
        currentMatch.noResolved = true;
        currentEdge = undefined;
        continue;
      }
      if (content.startsWith("... more call sites omitted") || content.startsWith("... more relationships omitted")) {
        currentMatch.truncated = true;
        currentEdge = undefined;
        continue;
      }
      if (content === "(symbol unavailable)") {
        currentEdge = { endpoint: {} };
        continue;
      }
      const oriented = /^(?:calls|imports|extends|implements|references) \((?:in|out|both)\) (.+)$/.exec(content);
      const endpointText = oriented ? oriented[1]! : content;
      const definition = parseDefinitionLine(endpointText);
      if (!definition) {
        if (engineTruncated && index === lines.length - 1) break;
        throw new QueryParseError("Invalid relationship endpoint");
      }
      currentEdge = { endpoint: { name: definition.name, path: definition.path, line: definition.line } };
      continue;
    }
    const definition = parseDefinitionLine(line);
    if (!definition) {
      if (engineTruncated && index === lines.length - 1) break;
      throw new QueryParseError("Unrecognized relationship output format");
    }
    if (currentEdge && !engineTruncated) throw new QueryParseError("Relationship endpoint is missing a call site");
    currentMatch = {
      name: definition.name,
      path: definition.path,
      line: definition.line,
      edges: [],
      noResolved: false,
      truncated: false,
    };
    matches.push(currentMatch);
    currentEdge = undefined;
  }
  if (currentEdge && !engineTruncated) throw new QueryParseError("Relationship endpoint is missing a call site");

  const warnings: string[] = [];
  const hits: EvidenceHit[] = [];
  const locations: EvidenceLocation[] = [];
  const membershipPaths: string[] = [];
  let hitTruncated = false;
  let linesTruncated = false;
  let inconclusive = matches.length === 0 || sawNoMatches || suggestions > 0;
  if (sawNoMatches && matches.length > 0) inconclusive = true;

  let definitionCount = 0;
  for (const match of matches) {
    if (!safeAllowedPath(scope, match.path)) {
      inconclusive = true;
      continue;
    }
    membershipPaths.push(match.path);
    definitionCount += 1;
    if (definitionCount <= MAX_RESULT_LIMIT) {
      locations.push({ path: match.path, line: match.line, role: "definition", symbol: match.name });
    } else {
      hitTruncated = true;
    }
    if (match.truncated) hitTruncated = true;
    if (match.noResolved || match.edges.length === 0) inconclusive = true;
    let visibleEdges = 0;
    for (const edge of match.edges) {
      const callPath = edge.callPath;
      if (callPath === undefined) {
        inconclusive = true;
        continue;
      }
      const endpointPath = edge.endpoint.path;
      const callAllowed = safeAllowedPath(scope, callPath);
      const endpointAllowed = endpointPath !== undefined && safeAllowedPath(scope, endpointPath);
      if (!callAllowed || !endpointAllowed) {
        inconclusive = true;
        continue;
      }
      visibleEdges += 1;
      membershipPaths.push(callPath);
      membershipPaths.push(endpointPath);
      if (hits.length >= limit) {
        hitTruncated = true;
        continue;
      }
      const endpointName = edge.endpoint.name;
      const callLine = edge.callLine ?? 0;
      const text =
        kind === "callers"
          ? `${endpointName ?? "(symbol unavailable)"} calls ${match.name}`
          : `${match.name} calls ${endpointName ?? "(symbol unavailable)"}`;
      const bounded = boundedLine(text);
      if (bounded.truncated) linesTruncated = true;
      hits.push({
        path: callPath,
        line: callLine,
        ...(edge.callColumn !== undefined ? { column: edge.callColumn } : {}),
        rank: hits.length + 1,
        text: bounded.text,
        symbol: match.name,
      });
      locations.push({
        path: callPath,
        line: callLine,
        ...(edge.callColumn !== undefined ? { column: edge.callColumn } : {}),
        role: "call-site",
        ...(endpointName !== undefined ? { symbol: endpointName } : {}),
      });
    }
    if (visibleEdges === 0) inconclusive = true;
  }
  if (inconclusive) warnings.push("Graph relationship results are inconclusive; unresolved, unverified, or filtered references are excluded.");
  if (suggestions > 0) warnings.push("Ambiguous symbol name; retry with an exact symbol name.");
  return { hits, locations, membershipPaths, hitTruncated, linesTruncated, inconclusive, warnings };
}

function resultWarnings(result: RunResult): string[] {
  if (result.stderr.split(/\r?\n/).some((line) => line.trim() === "status: possibly_stale")) {
    return ["Index results may be stale; refresh the generation before relying on them."];
  }
  return [];
}

export interface QueryGuard {
  /** Resolves current effective trust, approved scope and settings; called before execution and before returning evidence. */
  resolve(withPolicy?: boolean): QueryAuthorization | Promise<QueryAuthorization>;
  /**
   * Optional same-phase authorization already resolved immediately before `query()` with zero
   * intervening waits or native calls (for example `exact` directly after tool authorization).
   * Consumed at most once for preflight; postflight and error revalidation always call `resolve()`.
   */
  readonly preflight?: QueryAuthorization;
}

interface QueryAuthorization extends RevalidatedAuthorization {
  readonly trusted: boolean;
}

interface RevalidatedAuthorization {
  readonly scope: Scope;
  readonly settings?: Settings;
  readonly shellProbe?: ShellPolicyProbe;
}

async function revalidateAuthorization(
  scope: Scope,
  guard: QueryGuard | undefined,
  signal: AbortSignal,
  withPolicy = false,
  allowPreflight = false,
): Promise<RevalidatedAuthorization> {
  if (signal.aborted) throw new EngineCancelledError();
  if (guard) {
    let resolved: QueryAuthorization;
    if (allowPreflight && guard.preflight !== undefined) {
      resolved = guard.preflight;
    } else {
      try {
        resolved = await guard.resolve(withPolicy);
      } catch (error) {
        if (signal.aborted) throw new EngineCancelledError();
        if (error instanceof QueryStaleError) throw error;
        throw new QueryStaleError("Project authorization could not be revalidated", { cause: error });
      }
    }
    if (signal.aborted) throw new EngineCancelledError();
    if (!resolved || resolved.trusted !== true) {
      throw new QueryStaleError("Project trust or configured shell coverage was revoked");
    }
    validateScope(resolved.scope);
    if (resolved.scope.root !== scope.root || resolved.scope.fingerprint !== scope.fingerprint) {
      throw new QueryStaleError("Approved project scope was revoked");
    }
    return resolved;
  }
  let current: Scope;
  try {
    current = await compileScope(scope.root);
  } catch (error) {
    if (signal.aborted) throw new EngineCancelledError();
    throw new QueryStaleError("Approved project scope could not be revalidated", { cause: error });
  }
  if (signal.aborted) throw new EngineCancelledError();
  if (current.root !== scope.root || current.fingerprint !== scope.fingerprint) {
    throw new QueryStaleError("Approved project scope changed");
  }
  return { scope: current };
}

function assertGenerationMatchesSettings(
  generation: Generation | undefined,
  settings: Settings | undefined,
): void {
  if (generation === undefined || settings === undefined) return;
  if (settings.graph !== generation.graph) {
    throw new QueryStaleError("Approved graph setting changed since the generation was validated; obtain a fresh generation");
  }
  if (settings.embeddingModel !== undefined && settings.embeddingModel !== generation.model) {
    throw new QueryStaleError("Approved model setting changed since the generation was validated; obtain a fresh generation");
  }
}

async function revalidateIndexState(
  engine: Engine,
  scope: Scope,
  generation: Generation | undefined,
  signal: AbortSignal,
  localOnlyPolicy?: Promise<LocalOnlyPolicy>,
): Promise<void> {
  const state = await inspect(engine, scope, signal, localOnlyPolicy);
  if (signal.aborted) throw new EngineCancelledError();
  if (state.kind === "remote" || state.kind === "incompatible" || state.kind === "unknown") {
    throw new QueryStaleError(`Workspace index is ${state.kind}: ${state.reason}`);
  }
  if (generation !== undefined) {
    if (state.kind !== "compatible-local") {
      throw new QueryStaleError(`Index generation is not ready (${state.kind})`);
    }
    if (
      state.scanIdentity !== generation.scanIdentity ||
      state.model !== generation.model ||
      state.graph !== generation.graph ||
      state.storageGeneration !== generation.storageGeneration ||
      state.manifestRevision !== generation.manifestRevision
    ) {
      throw new QueryStaleError("Index changed since the generation was validated; obtain a fresh generation");
    }
  }
}

/**
 * True only when `path` is an existing regular file reached through real directories inside `root`.
 *
 * `scope.includes` is an eligibility predicate for a path that may not exist yet; it is not proof that an
 * evidence path still exists. A hit, location, grouped hit or graph endpoint that was deleted or replaced
 * by a directory while the query ran must never be returned as a stale snippet, and no ancestor may be a
 * symbolic link. Every failure is a plain `false` so no path or filesystem detail can leak into an error.
 */
function existingRegularFile(root: string, path: string): boolean {
  if (path.length === 0 || hasControl(path)) return false;
  let value = path;
  if (value.startsWith("/")) {
    if (!value.startsWith(`${root}${sep}`)) return false;
    value = value.slice(root.length + 1);
  }
  value = value.replaceAll("\\", "/");
  while (value.startsWith("./")) value = value.slice(2);
  const parts = value.split("/");
  if (parts.some((part) => part.length === 0 || part === "." || part === "..")) return false;
  for (let index = 1; index < parts.length; index += 1) {
    let ancestor;
    try {
      ancestor = lstatSync(join(root, parts.slice(0, index).join("/")));
    } catch {
      return false;
    }
    if (ancestor.isSymbolicLink() || !ancestor.isDirectory()) return false;
  }
  try {
    const info = lstatSync(join(root, parts.join("/")));
    return !info.isSymbolicLink() && info.isFile();
  } catch {
    return false;
  }
}

function assertEvidenceMembership(
  evidence: Evidence,
  scope: Scope,
  extraPaths: readonly string[],
): void {
  const paths = new Set<string>(extraPaths);
  for (const hit of evidence.hits) paths.add(hit.path);
  for (const location of evidence.locations) paths.add(location.path);
  for (const group of evidence.groups) {
    for (const hit of group.hits) paths.add(hit.path);
  }
  for (const path of paths) {
    if (!safeAllowedPath(scope, path)) {
      throw new QueryStaleError("Approved project scope membership changed during query; evidence discarded");
    }
    if (!existingRegularFile(scope.root, path)) {
      throw new QueryStaleError("An evidence path is no longer an existing regular file in the approved project; evidence discarded");
    }
  }
}

export async function query(
  engine: Engine,
  scope: Scope,
  generation: Generation | undefined,
  request: Query,
  signal: AbortSignal,
  guard?: QueryGuard,
): Promise<Evidence> {
  const started = performance.now();
  if (signal.aborted) throw new EngineCancelledError();
  validateScope(scope);
  const normalized = validateRequest(request);
  if (normalized.kind !== "exact" && generation === undefined) {
    throw new QueryStaleError("Indexed search requires a ready index generation");
  }
  if (generation !== undefined) {
    if (generation.root !== scope.root || generation.scopeFingerprint !== scope.fingerprint) {
      throw new QueryStaleError("Index generation does not match the approved scope revision");
    }
  }
  const initialAuth = await revalidateAuthorization(scope, guard, signal, true, true);
  assertGenerationMatchesSettings(generation, initialAuth.settings);
  const shellProbe = initialAuth.shellProbe ? Promise.resolve(initialAuth.shellProbe)
    : engine.shell ? probeShellPolicy(engine.shell, scope.root, signal) : undefined;
  const localOnlyPolicy: Promise<LocalOnlyPolicy> | undefined = shellProbe?.then((probe) => probe.policy);
  await revalidateIndexState(engine, scope, generation, signal, localOnlyPolicy);
  if (signal.aborted) throw new EngineCancelledError();
  const probe = shellProbe ? await shellProbe : undefined;
  const modelCachePath = probe?.modelCachePath;

  const searchPlan = normalized.kind === "search" ? buildSearchPlan(normalized) : undefined;
  const exactPlan = normalized.kind === "exact" ? buildExactPlan(normalized) : undefined;
  const graphPlan = normalized.kind === "callers" || normalized.kind === "callees" ? buildGraphArgs(normalized) : undefined;
  const argv =
    normalized.kind === "search"
      ? searchPlan!.argv
      : normalized.kind === "exact"
        ? exactPlan!.argv
        : graphPlan!.argv;
  const warmArgv =
    normalized.kind === "search"
      ? searchPlan!.warmArgv
      : graphPlan?.warmArgv;
  const usesIndex = normalized.kind !== "exact";
  const usesModel =
    normalized.kind === "search" && normalized.routes.some((route) => route.flag !== "--fts");
  const intent = usesModel ? "model" as const : "non-model" as const;
  const directInvoke = (): Promise<RunResult> => engine.run(scope.root, argv, signal, intent);
  const warmAllowed =
    usesIndex &&
    generation !== undefined &&
    warmArgv !== undefined &&
    engine.warm !== undefined &&
    engine.warm.warmMode &&
    (initialAuth.settings?.warmMode ?? true);
  const invokeEngine = async (): Promise<RunResult> => {
    if (usesIndex && engine.warm !== undefined && !warmAllowed) {
      await engine.warm.manager.disable(scope.root);
    }
    if (!warmAllowed || !engine.warm || !generation || !warmArgv) {
      return directInvoke();
    }
    const outcome = await engine.warm.manager.run({
      warmMode: true,
      operation: "indexed-read",
      config: {
        root: scope.root,
        binary: engine.warm.binary,
        ...(engine.shell?.shellPath !== undefined ? { shellPath: engine.shell.shellPath } : {}),
        ...(engine.shell?.commandPrefix !== undefined ? { commandPrefix: engine.shell.commandPrefix } : {}),
        ...(engine.shell?.runtimeEnv !== undefined ? { runtimeEnv: engine.shell.runtimeEnv } : {}),
        ...(modelCachePath !== undefined ? { modelCachePath } : {}),
        model: generation.model,
        graph: generation.graph,
        scanIdentity: generation.scanIdentity,
        storageGeneration: generation.storageGeneration,
        manifestRevision: generation.manifestRevision,
      },
      argv: warmArgv,
      signal,
      intent,
      direct: directInvoke,
    });
    return outcome.result;
  };
  const runWithModel = (): Promise<RunResult> =>
    usesModel && modelCachePath !== undefined
      ? withModelCacheReadLock(modelCachePath, signal, invokeEngine)
      : invokeEngine();
  let result: RunResult;
  if (usesIndex) {
    const indexProject = { root: scope.root, cwd: scope.root, isGitCheckout: false };
    result = await withIndexReadLock(indexProject, signal, async () => {
      await revalidateIndexState(engine, scope, generation, signal, localOnlyPolicy);
      return runWithModel();
    });
  } else {
    result = await runWithModel();
  }
  if (signal.aborted) throw new EngineCancelledError();
  if (result.exitCode !== 0) {
    await revalidateAuthorization(scope, guard, signal);
    await revalidateIndexState(engine, scope, generation, signal, localOnlyPolicy);
    throw new QueryError(`zvec-grep query failed (exit ${result.exitCode}); no raw diagnostics were returned.`);
  }
  const elapsedMs = Math.max(0, Math.round(performance.now() - started));
  const payloadTruncated = result.truncated;
  const baseWarnings = resultWarnings(result);

  let evidence: Evidence;
  let membershipPaths: readonly string[] = [];
  if (normalized.kind === "search") {
    const parsed = parseIndexedSearch(result.output, normalized, searchPlan!, scope, result.truncated);
    const truncation: Partial<EvidenceTruncation> = {
      hits: parsed.hitTruncated,
      lines: parsed.linesTruncated,
      payload: payloadTruncated,
      detail: parsed.detailTruncated,
    };
    evidence = buildEvidence({
      kind: "search",
      hits: parsed.hits,
      locations: parsed.locations,
      groups: parsed.groups,
      warnings: [...baseWarnings, ...parsed.warnings],
      elapsedMs,
      truncation,
      preview: normalized.preview,
    });
  } else if (normalized.kind === "exact") {
    const parsed = parseExactOutput(
      result.output,
      scope,
      normalized.limit,
      result.truncated,
      exactPlan!.compiledGlobs,
      exactPlan!.postFilterTypes,
    );
    const locations: EvidenceLocation[] = parsed.hits.map((hit) => ({
      path: hit.path,
      line: hit.line,
      role: "match" as const,
    }));
    evidence = buildEvidence({
      kind: "exact",
      hits: parsed.hits,
      locations,
      warnings: baseWarnings,
      elapsedMs,
      truncation: {
        hits: parsed.hitTruncated,
        lines: parsed.linesTruncated,
        payload: payloadTruncated,
      },
    });
  } else {
    const parsed = parseGraphOutput(result.output, normalized.kind, scope, normalized.limit, result.truncated);
    membershipPaths = parsed.membershipPaths;
    evidence = buildEvidence({
      kind: normalized.kind,
      hits: parsed.hits,
      locations: parsed.locations,
      warnings: [...baseWarnings, ...parsed.warnings],
      elapsedMs,
      truncation: {
        hits: parsed.hitTruncated,
        lines: parsed.linesTruncated,
        payload: payloadTruncated,
      },
      inconclusive: parsed.inconclusive,
    });
  }
  const finalAuth = await revalidateAuthorization(scope, guard, signal);
  assertGenerationMatchesSettings(generation, finalAuth.settings);
  await revalidateIndexState(engine, scope, generation, signal, localOnlyPolicy);
  assertEvidenceMembership(evidence, finalAuth.scope, membershipPaths);
  return evidence;
}
