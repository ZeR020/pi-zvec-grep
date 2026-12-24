import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { EngineCancelledError, createLocalShell, makeEngine, resolvePackagedBinary, type Engine, type RunResult } from "../src/engine.ts";
import type { Generation } from "../src/indexer.ts";
import { inspect } from "../src/inspect.ts";
import {
  query,
  QueryError,
  QueryParseError,
  QueryStaleError,
  QueryValidationError,
  validateQueryRequest,
  type Query,
} from "../src/query.ts";
import { MAX_EVIDENCE_TEXT_CHARS, MAX_HIT_TEXT_CHARS } from "../src/results.ts";
import { compileScope, type Scope } from "../src/scope.ts";

const CLI_FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "cli");

function fixture(name: string): string {
  return readFileSync(join(CLI_FIXTURES, name), "utf8");
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

async function writeEvidenceFiles(root: string): Promise<void> {
  const files: Record<string, string> = {
    "src/allowed.ts": 'export const allowedMarker = "allowedZQ";\n',
    "src/a.ts": 'export const aMarker = "lineOne";\n',
    "src/calls.ts": "export function calleeFn(): number { return 1; }\nexport function callerFn(): number { return calleeFn(); }\n",
    "src/callsite.ts": "export function callerFn(): number { return endpointFn(); }\n",
    "src/long.ts": 'export const longMarker = "long";\n',
    "src/match.ts": "export function targetFn(): number { return 1; }\n",
    "src/other.ts": "export function helperFn() { return calleeFn(); }\nexport function calleeFn() { return 2; }\n",
    "src/unicode.ts": "// café 中文 needle:colon value\n",
    "src/unicode:colon.ts": "value red\n",
    "notes/ignored-caller.ts": "export function ignoredCaller(): number { return calleeFn(); }\n",
    "notes/private.ts": "forbiddenCanaryZQ\n",
  };
  for (let index = 0; index < 50; index += 1) {
    files[`src/item${index}.ts`] = `export const item${index} = "marker zqitem${index}";\n`;
  }
  for (let index = 0; index < 4; index += 1) {
    files[`src/a${index}.ts`] = `export const a${index} = "marker zqitem${index}";\n`;
    files[`src/b${index}.ts`] = `export const b${index} = "marker zqitem${index}";\n`;
  }
  for (const [relativePath, content] of Object.entries(files)) {
    await writeFile(join(root, relativePath), content);
  }
}

async function withScope<T>(
  action: (root: string, scope: Scope) => Promise<T>,
  options: { gitignore?: string; exclude?: string } = {},
): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-query-"));
  try {
    const root = join(await realpath(base), "project");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "notes"), { recursive: true });
    await writeEvidenceFiles(root);
    if (options.gitignore !== undefined) await writeFile(join(root, ".gitignore"), options.gitignore);
    if (options.exclude !== undefined) {
      await mkdir(join(root, ".git"), { recursive: true });
      const excludePath = options.exclude === "__DEFAULT__" ? undefined : options.exclude;
      if (excludePath !== undefined) {
        await mkdir(join(root, ".git", "info"), { recursive: true });
        await writeFile(join(root, ".git", "info", "exclude"), excludePath);
      }
    }
    const scope = await compileScope(root);
    return await action(root, scope);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}


/**
 * Scope for the captured real pinned `zg 0.3.1` markdown CLI fixtures.
 *
 * The files are exactly the synthetic project the fixture output was produced from (mixed code and
 * markdown hits), kept in a dedicated scope so existing parse expectations stay untouched.
 */
async function withMarkdownScope<T>(action: (root: string, scope: Scope) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-query-markdown-"));
  try {
    const root = join(await realpath(base), "project");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "docs"), { recursive: true });
    const files: Record<string, string> = {
      "docs/guide.md": [
        "# ZQHEADINGPROBE guide",
        "",
        "Rolling quota lease renewal window overview paragraph.",
        "",
        "## Section: with colon",
        "",
        "Rolling quota lease renewal window details for the colon heading.",
        "",
        "### Deep heading",
        "",
        "Rolling quota lease renewal window details for the deep heading.",
        "",
        "#### Heading with trailing spaces   ",
        "",
        "## Tab\theading inside text",
        "",
        "Rolling quota lease renewal window details for the padded heading.",
        "",
        "```ts",
        'const inFence = "ZQHEADINGPROBE fence text";',
        "```",
        "",
      ].join("\n"),
      "docs/notes.txt": [
        "ZQHEADINGPROBE plain text file",
        "heading: this line looks like metadata",
        "heading_level: 3",
        "",
      ].join("\n"),
      "docs/manual.rst": [
        "ZQHEADINGPROBE rst title",
        "===================",
        "",
        "Rolling quota lease renewal window body paragraph.",
        "",
      ].join("\n"),
      "src/quota.ts": [
        "export interface Lease { readonly id: string; readonly expiresAt: number; }",
        "export function renewLease(lease: Lease, windowMs: number): Lease {",
        "  // ZQHEADINGPROBE rolling quota lease renewal window",
        "  return { id: lease.id, expiresAt: lease.expiresAt + windowMs };",
        "}",
        "export function caller(): Lease { return renewLease({ id: 'a', expiresAt: 0 }, 60_000); }",
        "",
      ].join("\n"),
      "src/symbol.ts": [
        "// heading: source comment that looks like metadata",
        "// heading_level: 2",
        "export const ZQHEADINGPROBE = 'rolling quota lease renewal window';",
        "",
      ].join("\n"),
      "edge.md": [
        "ZQEDGE empty heading paragraph follows.",
        "#",
        "",
        "ZQEDGE body after empty heading.",
        "",
        "##    ",
        "",
        "ZQEDGE body after spaces-only heading.",
        "",
        "### ZQEDGE child of empty root",
        "",
        "ZQEDGE body under child of empty root.",
        "",
        "#### heading_level: 9 and scope: not metadata",
        "",
        "ZQEDGE body under metadata-looking heading.",
        "",
        "ZQEDGE setext title",
        "===============",
        "",
        "ZQEDGE body under setext title.",
        "",
        "ZQEDGE setext subtitle",
        "-------------------",
        "",
        "ZQEDGE body under setext subtitle.",
        "",
        "## ZQEDGE trailing colon:",
        "",
        "ZQEDGE body under trailing colon heading.",
        "",
        "## ZQEDGE ünïcode ☃ heading",
        "",
        "ZQEDGE body under unicode heading.",
        "",
      ].join("\n"),
      "code.ts": "export function zqEdge(): string {\n  return 'ZQEDGE code result';\n}\n",
    };
    for (const [relativePath, content] of Object.entries(files)) {
      await writeFile(join(root, relativePath), content);
    }
    const scope = await compileScope(root);
    return await action(root, scope);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}
function modelInfo(): Record<string, unknown> {
  return {
    provider: "local",
    name: "potion-code-16m-v2",
    contentKinds: ["code", "text"],
    maxBatchSize: 256,
  };
}

async function readyGeneration(root: string, scope: Scope, overrides: { graph?: boolean; modelName?: string } = {}): Promise<Generation> {
  const manifest = {
    sourceRoot: { recordedPath: root, recordedUsername: "tester" },
    scan: {
      globs: [],
      included_formats: [],
      excluded_formats: [],
      include_hidden: false,
      follow_symlinks: false,
      max_depth: null,
      max_file_size_bytes: null,
      use_default_ignores: true,
      ignore_files: [],
      nested_git: true,
    },
    indexVersion: 2,
    storageGeneration: "33333333-3333-4333-8333-333333333333",
    createdTime: 1,
    updatedTime: 2,
    index: {
      state: "enabled",
      descriptor: {
        defaultEmbeddingModel: {
          model: modelInfo(),
          dimension: 256,
          metric: "cosine",
          maxInputTokens: 1024,
          maxImageBytes: null,
        },
        embeddingRoutes: {},
        embeddingConfigs: { "local/potion-code-16m-v2": {} },
        graphIndexing: overrides.graph ?? true,
      },
    },
  };
  if (overrides.modelName !== undefined) {
    const descriptor = manifest.index.descriptor.defaultEmbeddingModel;
    descriptor.model = { ...descriptor.model, name: overrides.modelName };
  }
  await mkdir(join(root, ".zvec-grep", "index"), { recursive: true });
  await writeFile(join(root, ".zvec-grep", "manifest.json"), `${JSON.stringify(manifest)}\n`);
  const noEngine: Engine = {
    async run() {
      throw new Error("inspect must not execute the engine");
    },
  };
  const state = await inspect(noEngine, scope, signal());
  assert.equal(state.kind, "compatible-local");
  if (state.kind !== "compatible-local") throw new Error("unreachable");
  return Object.freeze({
    root: scope.root,
    model: state.model,
    graph: state.graph,
    scopeFingerprint: scope.fingerprint,
    scanIdentity: state.scanIdentity,
    storageGeneration: state.storageGeneration,
    manifestRevision: state.manifestRevision,
  });
}

function stubEngine(handler: (root: string, argv: readonly string[], signal: AbortSignal) => RunResult | Promise<RunResult>): {
  engine: Engine;
  calls: { root: string; argv: string[] }[];
} {
  const calls: { root: string; argv: string[] }[] = [];
  return {
    calls,
    engine: {
      async run(root, argv, runSignal) {
        calls.push({ root, argv: [...argv] });
        if (runSignal.aborted) throw new EngineCancelledError();
        return await handler(root, argv, runSignal);
      },
    },
  };
}

function ok(output: string, extra: Partial<RunResult> = {}): RunResult {
  return { exitCode: 0, output, stderr: "", truncated: false, ...extra };
}

function searchItems(count: number, pathPrefix = "src/item"): string {
  return Array.from({ length: count }, (_, index) => `#${index + 1} ${pathPrefix}${index}.ts:${index + 1}\n${index + 1}\tmarker zqitem${index}\n`).join("\n");
}

test("indexed search parses compact results, defaults to five hits, bounds lines and supports preview full", async () => {
  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const stub = stubEngine(() => ok(fixture("search.preview-none.txt")));
    const evidence = await query(stub.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal());
    assert.equal(evidence.kind, "search");
    assert.equal(evidence.count, evidence.hits.length);
    assert.ok(evidence.hits.length <= 5);
    assert.equal(evidence.hits.length, 5);
    assert.equal(evidence.hits[0]!.path, "src/other.ts");
    assert.equal(evidence.hits[0]!.line, 2);
    assert.match(evidence.hits[0]!.text, /calleeFn/);
    assert.equal(evidence.groups.length, 1);
    assert.equal(evidence.groups[0]!.query, "calleeFn");
    assert.equal(evidence.truncated, false);
    assert.equal(evidence.expansion.available, true);
    assert.match(evidence.expansion.hint, /preview/);
    assert.equal(typeof evidence.elapsedMs, "number");
    assert.ok(evidence.elapsedMs >= 0);
    assert.equal(stub.calls.length, 1);
    const argv = stub.calls[0]!.argv;
    assert.equal(argv[0], "--hybrid");
    assert.equal(argv[1], "calleeFn");
    assert.ok(argv.includes("--limit"));
    assert.equal(argv[argv.indexOf("--limit") + 1], "6");
    assert.equal(argv[argv.indexOf("--preview") + 1], "none");
    assert.equal(argv[argv.indexOf("--refresh") + 1], "off");
    assert.equal(argv[argv.indexOf("--mode") + 1], "direct");
    assert.equal(argv[argv.indexOf("--color") + 1], "never");
  });

  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const stub = stubEngine((_root, argv) =>
      ok(fixture("search.preview-full.txt")),
    );
    const evidence = await query(
      stub.engine,
      scope,
      generation,
      { kind: "search", lexical: "calleeFn", limit: 1, preview: "full" },
      signal(),
    );
    assert.equal(stub.calls[0]!.argv[stub.calls[0]!.argv.indexOf("--preview") + 1], "full");
    assert.equal(evidence.preview, "full");
    assert.equal(evidence.hits.length, 1);
    assert.ok(evidence.hits[0]!.details && evidence.hits[0]!.details.length >= 1);
    assert.match(evidence.hits[0]!.details![0]!, /function calleeFn/);
    assert.equal(evidence.expansion.available, false);
  });

  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const longLine = "x".repeat(MAX_HIT_TEXT_CHARS + 120);
    const output = `#1 src/long.ts:1\n1\t${longLine}\n`;
    const stub = stubEngine(() => ok(output, { truncated: true }));
    const evidence = await query(stub.engine, scope, generation, { kind: "search", lexical: "long" }, signal());
    assert.equal(evidence.hits.length, 1);
    assert.ok(evidence.hits[0]!.text.length <= MAX_HIT_TEXT_CHARS + 1);
    assert.equal(evidence.truncation.lines, true);
    assert.equal(evidence.truncation.payload, true);
    assert.equal(evidence.truncated, true);
    assert.ok(evidence.warnings.length >= 2);
  });
});


test("indexed search parses real pinned markdown metadata with mixed code results across previews", async () => {
  // Fixtures are byte-exact output of the pinned zg 0.3.1 on a synthetic project (mixed code and
  // markdown hits): markdown items carry `heading:`, `heading_level:` and, for nested headings,
  // `scope:` metadata lines before their preview lines.
  await withMarkdownScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const request = { kind: "search", hybrid: "rolling quota lease renewal window", limit: 12 } as const;

    const noneStub = stubEngine(() => ok(fixture("search.markdown-mixed.preview-none.txt")));
    const none = await query(noneStub.engine, scope, generation, request, signal());
    assert.equal(none.hits.length, 12, "every real item must parse, including markdown metadata items");
    assert.deepEqual(
      none.hits.map((hit) => `${hit.path}:${hit.line}`),
      [
        "src/quota.ts:2",
        "docs/manual.rst:1",
        "src/symbol.ts:3",
        "docs/guide.md:1",
        "docs/notes.txt:1",
        "src/quota.ts:6",
        "docs/guide.md:5",
        "src/quota.ts:1",
        "docs/guide.md:9",
        "src/quota.ts:1",
        "docs/guide.md:15",
        "src/quota.ts:1",
      ],
    );
    assert.equal(none.hits[3]!.text, "# ZQHEADINGPROBE guide");
    assert.equal(none.hits[3]!.symbol, undefined, "markdown metadata must not become a symbol");
    // The metadata line itself contains a tab in its heading text; it must still parse as metadata.
    const tabHeading = none.hits.find((hit) => hit.path === "docs/guide.md" && hit.line === 15);
    assert.ok(tabHeading, "heading metadata containing a tab must parse");
    // Evidence text keeps the source line (control characters sanitized), never the metadata line.
    assert.equal(tabHeading.text, `## Tab${String.fromCharCode(0xfffd)}heading inside text`);
    assert.ok(
      none.hits.every((hit) => !/^(?:heading|heading_level|scope):/.test(hit.text)),
      "metadata lines must never leak into evidence text",
    );

    const shortStub = stubEngine(() => ok(fixture("search.markdown-mixed.preview-short.txt")));
    const short = await query(shortStub.engine, scope, generation, { ...request, preview: "short" }, signal());
    assert.equal(short.preview, "short");
    assert.equal(short.hits.length, 12);
    const renew = short.hits.find((hit) => hit.path === "src/quota.ts" && hit.line === 2);
    assert.ok(renew, "code item must keep parsing next to markdown items");
    assert.equal(renew.symbol, "renewLease");
    assert.equal(renew.symbolKind, "function");
    assert.ok((renew.details?.length ?? 0) >= 4);
    const colon = short.hits.find((hit) => hit.path === "docs/guide.md" && hit.line === 5);
    assert.ok(colon, "nested heading item with heading, level and scope metadata must parse");
    assert.equal(colon.text, "## Section: with colon");
    assert.equal(colon.symbol, undefined);
    assert.ok(
      colon.details!.every((detail) => !/^(?:heading|heading_level|scope):/.test(detail)),
      "metadata lines must never leak into preview details",
    );
    const notes = short.hits.find((hit) => hit.path === "docs/notes.txt");
    assert.ok(notes, "plain text item without metadata must parse");
    assert.deepEqual(notes.details, [
      "1: ZQHEADINGPROBE plain text file",
      "2: heading: this line looks like metadata",
      "3: heading_level: 3",
    ]);

    const fullStub = stubEngine(() => ok(fixture("search.markdown-mixed.preview-full.txt")));
    const full = await query(fullStub.engine, scope, generation, { ...request, preview: "full" }, signal());
    assert.equal(full.preview, "full");
    assert.deepEqual(
      full.hits.map((hit) => `${hit.path}:${hit.line}`),
      short.hits.map((hit) => `${hit.path}:${hit.line}`),
    );

    const edgeStub = stubEngine(() => ok(fixture("search.markdown-edge.preview-none.txt")));
    const edge = await query(edgeStub.engine, scope, generation, { kind: "search", lexical: "ZQEDGE", limit: 12 }, signal());
    assert.equal(edge.hits.length, 8);
    const metadataLooking = edge.hits.find((hit) => hit.path === "edge.md" && hit.line === 14);
    assert.ok(metadataLooking, "heading text that looks like metadata must stay heading text");
    assert.equal(metadataLooking.text, "#### heading_level: 9 and scope: not metadata");
    const emptyRoot = edge.hits.find((hit) => hit.path === "edge.md" && hit.line === 10);
    assert.ok(emptyRoot, "heading metadata without a scope line must parse");
    const unicode = edge.hits.find((hit) => hit.path === "edge.md" && hit.line === 32);
    assert.ok(unicode, "unicode heading metadata must parse");
    assert.equal(unicode.text, "## ZQEDGE ünïcode ☃ heading");
  });
});

test("malformed or unknown indexed result metadata still fails the search parse", async () => {
  await withMarkdownScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const unsupported = [
      "#1 docs/guide.md:1-3\nheading: Guide\nheading_level: not-a-number\n1\t# Guide\n",
      "#1 docs/guide.md:1-3\nheading: Guide\nheading_level: \n1\t# Guide\n",
      "#1 docs/guide.md:1-3\nheading: Guide\nheading_level: 1x\n1\t# Guide\n",
      "#1 docs/guide.md:1-3\nheading: Guide\nheading_level: 0\n1\t# Guide\n",
      "#1 docs/guide.md:1-3\nheading: Guide\nheading_level: -1\n1\t# Guide\n",
      "#1 src/quota.ts:2-5\nsignature: renewLease\n2\tfunction renewLease() {}\n",
      "#1 src/quota.ts:2-5\ntrace: ranked_sample\n2\tfunction renewLease() {}\n",
      "heading: Guide\n#1 docs/guide.md:1-3\n1\t# Guide\n",
      "#1 docs/guide.md:1-3\nheading: Guide\nheading_level: 1\nlanguage: markdown\n1\t# Guide\n",
    ];
    for (const output of unsupported) {
      const stub = stubEngine(() => ok(output));
      await assert.rejects(
        () => query(stub.engine, scope, generation, { kind: "search", hybrid: "guide" }, signal()),
        (error: unknown) => {
          assert.ok(error instanceof QueryParseError, `expected QueryParseError for output: ${JSON.stringify(output)}`);
          assert.equal(error.code, "ZG_QUERY_PARSE");
          return true;
        },
      );
    }
  });
});
test("search truncates beyond the default limit, preserves grouping and bounds the total payload", async () => {
  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const stub = stubEngine(() => ok(searchItems(7)));
    const evidence = await query(stub.engine, scope, generation, { kind: "search", lexical: "marker" }, signal());
    assert.equal(evidence.hits.length, 5);
    assert.equal(evidence.truncated, true);
    assert.equal(evidence.truncation.hits, true);
    assert.equal(evidence.expansion.available, true);
    assert.match(evidence.warnings.join("\n"), /limit/i);
  });

  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const itemsA = searchItems(4, "src/a");
    const itemsB = searchItems(4, "src/b");
    const grouped = `-- query 1/2: alpha --\n\n${itemsA}\n-- query 2/2: beta --\n\n${itemsB}`;
    const stub = stubEngine(() => ok(grouped));
    const evidence = await query(
      stub.engine,
      scope,
      generation,
      { kind: "search", hybrid: "alpha", lexical: "beta", limit: 3 },
      signal(),
    );
    assert.ok(evidence.hits.length <= 3, `hits ${evidence.hits.length}`);
    assert.equal(evidence.hits.length, 3);
    assert.equal(evidence.groups.length, 2);
    assert.equal(evidence.groups[0]!.query, "alpha");
    assert.equal(evidence.groups[1]!.query, "beta");
    assert.equal(evidence.groups[0]!.hits.length, 2);
    assert.equal(evidence.groups[1]!.hits.length, 1);
    assert.equal(evidence.truncation.hits, true);
    assert.equal(evidence.hits[0]!.queryIndex, 1);
    assert.equal(evidence.hits[0]!.queryTotal, 2);
  });

  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const longText = "z".repeat(300);
    const output = Array.from(
      { length: 50 },
      (_, index) => `#${index + 1} src/item${index}.ts:1\n1\t${longText}${index}\n`,
    ).join("\n");
    const stub = stubEngine(() => ok(output));
    const evidence = await query(stub.engine, scope, generation, { kind: "search", lexical: "marker", limit: 50 }, signal());
    assert.equal(evidence.hits.length, 50);
    assert.ok(evidence.text.length <= MAX_EVIDENCE_TEXT_CHARS + 1);
    assert.equal(evidence.truncation.payload, true);
    assert.equal(evidence.truncated, true);
  });

  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const stub = stubEngine(() => ok(fixture("search.groups.preview-none.txt")));
    const evidence = await query(
      stub.engine,
      scope,
      generation,
      { kind: "search", hybrid: "calleeFn", lexical: "callsMarker", limit: 2 },
      signal(),
    );
    assert.ok(evidence.hits.length <= 2);
    assert.equal(evidence.groups.length, 2);
    assert.equal(evidence.groups[0]!.query, "calleeFn");
    assert.equal(evidence.groups[1]!.query, "callsMarker");
    assert.equal(evidence.groups[1]!.hits[0]!.path, "src/calls.ts");
  });
});

test("exact lookup maps literal/regex safely, filters scope, and may omit generation", async () => {
  await withScope(async (root, scope) => {
    const stub = stubEngine(() => ok(fixture("exact-literal.txt")));
    const evidence = await query(
      stub.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "needle:colon" },
      signal(),
    );
    assert.equal(evidence.kind, "exact");
    assert.equal(evidence.hits.length, 1);
    assert.equal(evidence.hits[0]!.path, "src/unicode.ts");
    assert.equal(evidence.hits[0]!.line, 1);
    assert.match(evidence.hits[0]!.text, /needle:colon/);
    const argv = stub.calls[0]!.argv;
    assert.equal(argv[0], "--rg");
    assert.ok(argv.includes("-F"));
    assert.equal(argv[argv.indexOf("-e") + 1], "needle:colon");
    assert.ok(!argv.includes("--ignore-file"));
    assert.equal(argv[argv.indexOf("-m") + 1], "6");
    assert.ok(!argv.includes("--refresh"));
    assert.ok(!argv.includes("--preview"));
    assert.equal(argv[argv.indexOf("--mode") + 1], "direct");
    assert.equal(existsSync(join(root, ".zvec-grep")), false);
  });

  await withScope(async (root, scope) => {
    const outside = join(dirname(root), "outside-secret.ts");
    await writeFile(outside, "forbiddenMarker\n");
    await symlink(outside, join(root, "escape.ts"));
    const output = "src/a.ts\n  1: allowedMarker\n\nescape.ts\n  1: forbiddenMarker\n\n../outside-secret.ts\n  1: forbiddenMarker\n";
    const stub = stubEngine(() => ok(output));
    const evidence = await query(
      stub.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "allowedMarker|forbiddenMarker", mode: "regex", limit: 2 },
      signal(),
    );
    assert.equal(stub.calls[0]!.argv.includes("-F"), false);
    assert.equal(evidence.hits.length, 1);
    assert.equal(evidence.hits[0]!.path, "src/a.ts");
    const serialized = JSON.stringify(evidence);
    assert.doesNotMatch(serialized, /escape\.ts|outside-secret\.ts|forbiddenMarker/);
  });

  await withScope(async (_root, scope) => {
    const output = "src/a.ts\n  1: lineOne\n  2: lineTwo\n  3: lineThree\n";
    const stub = stubEngine(() => ok(output));
    const evidence = await query(
      stub.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "line", mode: "regex", limit: 2 },
      signal(),
    );
    assert.equal(evidence.hits.length, 2);
    assert.equal(evidence.truncation.hits, true);
    assert.equal(evidence.truncated, true);
    assert.equal(evidence.expansion.available, true);
  });

  await withScope(async (_root, scope) => {
    const stub = stubEngine(() => ok("No matches.\n"));
    const evidence = await query(
      stub.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "--index", mode: "literal" },
      signal(),
    );
    assert.equal(stub.calls[0]!.argv[stub.calls[0]!.argv.indexOf("-e") + 1], "--index");
    assert.equal(evidence.hits.length, 0);
    assert.equal(evidence.count, 0);
    assert.equal(evidence.truncated, false);
  });
});

test("graph retrieval parses callers/callees, filters excluded call sites and reports inconclusive misses", async () => {
  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const stub = stubEngine(() => ok(fixture("callers.txt")));
    const evidence = await query(stub.engine, scope, generation, { kind: "callers", symbol: "calleeFn" }, signal());
    assert.equal(evidence.kind, "callers");
    assert.equal(evidence.hits.length, 2);
    assert.equal(evidence.locations.filter((location) => location.role === "definition").length, 2);
    const callSites = evidence.locations.filter((location) => location.role === "call-site");
    assert.equal(callSites.length, 2);
    assert.deepEqual(
      evidence.hits.map((hit) => [hit.path, hit.line, hit.column]),
      [
        ["src/calls.ts", 3, 45],
        ["src/other.ts", 1, 37],
      ],
    );
    assert.equal(evidence.inconclusive, false);
    assert.equal(stub.calls[0]!.argv[0], "--callers");
    assert.equal(stub.calls[0]!.argv[1], "calleeFn");
    assert.equal(stub.calls[0]!.argv[stub.calls[0]!.argv.indexOf("--limit") + 1], "5");
  });

  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const stub = stubEngine(() => ok(fixture("callees.txt")));
    const evidence = await query(stub.engine, scope, generation, { kind: "callees", symbol: "callerFn" }, signal());
    assert.equal(evidence.kind, "callees");
    assert.equal(evidence.hits.length, 1);
    assert.equal(evidence.hits[0]!.path, "src/calls.ts");
    assert.equal(evidence.hits[0]!.line, 3);
    assert.match(evidence.hits[0]!.text, /callerFn calls calleeFn/);
    assert.equal(evidence.inconclusive, false);
  });

  await withScope(async (root, scope) => {
    const outside = join(dirname(root), "outside-caller.ts");
    await writeFile(outside, "export function ignoredCaller(): number { return calleeFn(); }\n");
    await symlink(outside, join(root, "escape-caller.ts"));
    const generation = await readyGeneration(root, scope);
    const output = [
      "calleeFn  src/calls.ts:2",
      "  Callers:",
      "    callerFn  src/calls.ts:3",
      "      call at src/calls.ts:3:45",
      "    ignoredCaller  escape-caller.ts:2",
      "      call at escape-caller.ts:2:33",
    ].join("\n");
    const stub = stubEngine(() => ok(output));
    const evidence = await query(stub.engine, scope, generation, { kind: "callers", symbol: "calleeFn" }, signal());
    assert.equal(evidence.hits.length, 1);
    assert.equal(evidence.hits[0]!.path, "src/calls.ts");
    const serialized = JSON.stringify(evidence);
    assert.doesNotMatch(serialized, /escape-caller|ignoredCaller/);

    const onlyExcluded = [
      "calleeFn  src/calls.ts:2",
      "  Callers:",
      "    ignoredCaller  escape-caller.ts:2",
      "      call at escape-caller.ts:2:33",
    ].join("\n");
    const excludedStub = stubEngine(() => ok(onlyExcluded));
    const excluded = await query(excludedStub.engine, scope, generation, { kind: "callers", symbol: "calleeFn" }, signal());
    assert.equal(excluded.hits.length, 0);
    assert.equal(excluded.inconclusive, true);
    assert.equal(
      excluded.locations.filter((location) => location.role === "definition").length,
      1,
    );
    assert.doesNotMatch(JSON.stringify(excluded), /escape-caller|ignoredCaller/);
  });

  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const stub = stubEngine(() => ok("No matches.\n"));
    const evidence = await query(stub.engine, scope, generation, { kind: "callers", symbol: "missing" }, signal());
    assert.equal(evidence.hits.length, 0);
    assert.equal(evidence.inconclusive, true);
    assert.ok(evidence.warnings.some((warning) => /inconclusive/i.test(warning)));

    const suggestions = stubEngine(() =>
      ok("No matches.\n\nSuggestions (retry with an exact name):\n  calleeFn  src/calls.ts:2\n"),
    );
    const ambiguous = await query(
      suggestions.engine,
      scope,
      generation,
      { kind: "callers", symbol: "calle" },
      signal(),
    );
    assert.equal(ambiguous.hits.length, 0);
    assert.equal(ambiguous.inconclusive, true);
    assert.ok(ambiguous.warnings.some((warning) => /ambiguous/i.test(warning)));
    assert.doesNotMatch(JSON.stringify(ambiguous), /src\/calls\.ts/);

    const truncatedOutput = [
      "calleeFn  src/calls.ts:2",
      "  Callers:",
      "    callerFn  src/calls.ts:3",
      "      call at src/calls.ts:3:45",
      "    ... more call sites omitted",
    ].join("\n");
    const truncatedStub = stubEngine(() => ok(truncatedOutput));
    const truncated = await query(
      truncatedStub.engine,
      scope,
      generation,
      { kind: "callers", symbol: "calleeFn", limit: 1 },
      signal(),
    );
    assert.equal(truncated.hits.length, 1);
    assert.equal(truncated.truncation.hits, true);
    assert.equal(truncated.truncated, true);
  });
});

test("scope, generation, request and format validation refuse unverified or stale input before execution", async () => {
  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const stub = stubEngine(() => ok(fixture("search.preview-none.txt")));

    await assert.rejects(
      () => query(stub.engine, scope, undefined, { kind: "search", lexical: "x" }, signal()),
      QueryStaleError,
    );
    const wrongScope = { ...scope, fingerprint: "0".repeat(64) };
    await assert.rejects(
      () => query(stub.engine, wrongScope as Scope, generation, { kind: "search", lexical: "x" }, signal()),
      QueryStaleError,
    );
    const forgedArguments = { ...scope, scanArguments: ["--ignore-file", "evil.ignore"] };
    await assert.rejects(
      () => query(stub.engine, forgedArguments as Scope, generation, { kind: "search", lexical: "x" }, signal()),
      QueryValidationError,
    );
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "x", flags: ["--allow-remote"] } as unknown as Query, signal()),
      QueryValidationError,
    );
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "x", types: ["bogus"] }, signal()),
      QueryValidationError,
    );
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "   " }, signal()),
      QueryValidationError,
    );
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "x", preview: "detail" as never }, signal()),
      QueryValidationError,
    );
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "x", limit: 51 }, signal()),
      QueryValidationError,
    );
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "callers", symbol: "--help" }, signal()),
      QueryValidationError,
    );
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "exact", pattern: "" }, signal()),
      QueryValidationError,
    );
    await assert.rejects(
      () => query(stub.engine, scope, undefined, { kind: "exact", pattern: "x", globs: ["[bad"] }, signal()),
      QueryValidationError,
    );
    await assert.rejects(
      () => query(stub.engine, scope, undefined, { kind: "exact", pattern: "x", globs: ["{bad"] }, signal()),
      QueryValidationError,
    );
    assert.equal(stub.calls.length, 0);

    const mismatched: Generation = { ...generation, scopeFingerprint: "f".repeat(64) };
    await assert.rejects(
      () => query(stub.engine, scope, mismatched, { kind: "search", lexical: "x" }, signal()),
      QueryStaleError,
    );
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", lexical: "x", globs: ["bad\n"] }, signal()),
      QueryValidationError,
    );
    assert.equal(stub.calls.length, 0);
  });

  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    await writeFile(
      join(root, ".zvec-grep", "manifest.json"),
      JSON.stringify({
        sourceRoot: { recordedPath: root, recordedUsername: "tester" },
        scan: {
          globs: [],
          included_formats: [],
          excluded_formats: [],
          include_hidden: false,
          follow_symlinks: false,
          max_depth: null,
          max_file_size_bytes: null,
          use_default_ignores: true,
          ignore_files: [],
          nested_git: true,
        },
        indexVersion: 2,
        storageGeneration: "44444444-4444-4444-8444-444444444444",
        createdTime: 1,
        updatedTime: 2,
        index: {
          state: "enabled",
          descriptor: {
            defaultEmbeddingModel: {
              model: modelInfo(),
              dimension: 256,
              metric: "cosine",
              maxInputTokens: 1024,
              maxImageBytes: null,
            },
            embeddingRoutes: {},
            embeddingConfigs: { "local/potion-code-16m-v2": {} },
            graphIndexing: true,
          },
        },
      }),
    );
    const stub = stubEngine(() => ok(""));
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", lexical: "x" }, signal()),
      QueryStaleError,
    );
    assert.equal(stub.calls.length, 0);
  });
});

test("option-like, Unicode, colon, control-character and malformed inputs stay safe", async () => {
  await withScope(
    async (_root, scope) => {
      const generation = await readyGeneration(_root, scope);
      const stub = stubEngine(() => ok("No matches.\n"));
      await query(
        stub.engine,
        scope,
        generation,
        { kind: "search", hybrid: "--help", lexical: "café 中文: needle", vector: "a\u0007b" },
        signal(),
      );
      const argv = stub.calls[0]!.argv;
      assert.deepEqual(argv.slice(0, 6), ["--hybrid", "--help", "--fts", "café 中文: needle", "--vector", "a\u0007b"]);

      const controlOutput = "#1 src/unicode:colon.ts:1\n1\tvalue \u001b[31mred\u001b7\n";
      const controlStub = stubEngine(() => ok(controlOutput));
      const control = await query(
        controlStub.engine,
        scope,
        generation,
        { kind: "search", hybrid: "value" },
        signal(),
      );
      assert.equal(control.hits[0]!.path, "src/unicode:colon.ts");
      assert.equal(control.hits[0]!.line, 1);
      assert.doesNotMatch(JSON.stringify(control), /\\u001b|\\u0007/);
      assert.match(control.hits[0]!.text, /\uFFFD/);

      const malformed = stubEngine(() => ok("this is not a result\n"));
      await assert.rejects(
        () => query(malformed.engine, scope, generation, { kind: "search", lexical: "x" }, signal()),
        QueryParseError,
      );
      const badGraph = stubEngine(() => ok("unexpected relationship data\n"));
      await assert.rejects(
        () => query(badGraph.engine, scope, generation, { kind: "callers", symbol: "x" }, signal()),
        QueryParseError,
      );

      const failing = stubEngine(() => ({
        exitCode: 1,
        output: "",
        stderr: `Error: invalid pattern \u001b[31mboom\u001b[0m ${"y".repeat(1000)}\nsecond line\n`,
        truncated: false,
      }));
      await assert.rejects(
        () => query(failing.engine, scope, generation, { kind: "search", lexical: "x" }, signal()),
        (error: unknown) => {
          assert.ok(error instanceof QueryError);
          assert.ok(error.message.length <= 400);
          assert.doesNotMatch(error.message, /\u001b/);
          assert.equal((error as QueryError).code, "ZG_QUERY_ERROR");
          assert.doesNotMatch(error.message, /boom|invalid pattern/i);
          return true;
        },
      );

      const cancelled = new AbortController();
      cancelled.abort();
      const cancelledStub = stubEngine(() => ok(""));
      await assert.rejects(
        () => query(cancelledStub.engine, scope, generation, { kind: "search", lexical: "x" }, cancelled.signal),
        EngineCancelledError,
      );
      assert.equal(cancelledStub.calls.length, 0);
    },
    { gitignore: "notes/\n" },
  );
});

function snapshotTree(path: string): unknown {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (info.isSymbolicLink()) return { type: "symlink", target: readlinkSync(path) };
  if (info.isDirectory()) {
    const entries = readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    return {
      type: "directory",
      entries: Object.fromEntries(entries.map((entry) => [entry.name, snapshotTree(join(path, entry.name))])),
    };
  }
  if (info.isFile()) {
    return { type: "file", bytes: createHash("sha256").update(readFileSync(path)).digest("hex") };
  }
  return { type: "other" };
}

test("blocked remote and unknown index states reject exact queries without mutation", async () => {
  for (const blocked of ["remote", "unknown"] as const) {
    await withScope(async (root, scope) => {
      const storage = join(root, ".zvec-grep");
      await mkdir(storage, { recursive: true });
      if (blocked === "remote") {
        await writeFile(join(storage, "authorization.json"), "[]\n");
      } else {
        await writeFile(join(storage, "unrecognized.bin"), "index-state\n");
      }
      const before = snapshotTree(storage);
      const stub = stubEngine(() => ok(fixture("exact-literal.txt")));
      await assert.rejects(
        () => query(stub.engine, scope, undefined, { kind: "exact", pattern: "needle:colon" }, signal()),
        QueryStaleError,
      );
      assert.equal(stub.calls.length, 0);
      assert.deepEqual(snapshotTree(storage), before);
      assert.equal(existsSync(join(storage, "pi-zg")), false);
    });
  }
});

test("mid-flight trust and scope revocation discards search, exact and graph evidence", async () => {
  for (const kind of ["search", "exact", "callers"] as const) {
    await withScope(async (root, scope) => {
      const generation = kind === "exact" ? undefined : await readyGeneration(root, scope);
      const output =
        kind === "search"
          ? fixture("search.preview-none.txt")
          : kind === "exact"
            ? fixture("exact-literal.txt")
            : fixture("callers.txt");
      const stub = stubEngine(() => ok(output));
      let checks = 0;
      const guard = {
        resolve() {
          checks += 1;
          return checks === 1
            ? { trusted: true, scope }
            : { trusted: false, scope };
        },
      };
      const request: Query =
        kind === "search"
          ? { kind: "search", hybrid: "calleeFn" }
          : kind === "exact"
            ? { kind: "exact", pattern: "needle:colon" }
            : { kind: "callers", symbol: "calleeFn" };
      await assert.rejects(
        () => query(stub.engine, scope, generation, request, signal(), guard),
        QueryStaleError,
      );
      assert.equal(stub.calls.length, 1);
      assert.equal(checks, 2);
    });
  }

  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const changed = { ...scope, fingerprint: "f".repeat(64) } as Scope;
    const stub = stubEngine(() => ok(fixture("search.preview-none.txt")));
    let checks = 0;
    const guard = {
      resolve() {
        checks += 1;
        return { trusted: true, scope: checks === 1 ? scope : changed };
      },
    };
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal(), guard),
      QueryStaleError,
    );
    assert.equal(stub.calls.length, 1);
    assert.equal(checks, 2);
  });
});

test("mid-flight index generation or remote authorization changes discard returned evidence", async () => {
  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const manifestPath = join(root, ".zvec-grep", "manifest.json");
    const stub = stubEngine(async () => {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        index: { descriptor: { graphIndexing: boolean } };
      };
      manifest.index.descriptor.graphIndexing = false;
      await writeFile(manifestPath, JSON.stringify(manifest));
      return ok(fixture("search.preview-none.txt"));
    });
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal()),
      QueryStaleError,
    );
    assert.equal(stub.calls.length, 1);
  });

  await withScope(async (root, scope) => {
    const stub = stubEngine(async () => {
      await mkdir(join(root, ".zvec-grep"), { recursive: true });
      await writeFile(join(root, ".zvec-grep", "authorization.json"), "[]\n");
      return ok(fixture("exact-literal.txt"));
    });
    await assert.rejects(
      () => query(stub.engine, scope, undefined, { kind: "exact", pattern: "needle:colon" }, signal()),
      QueryStaleError,
    );
    assert.equal(stub.calls.length, 1);
  });
});

test("search results filter outside-root and symlinked paths and never expose forbidden text or paths", async () => {
  await withScope(async (root, scope) => {
    const outside = join(dirname(root), "outside-private.ts");
    await writeFile(outside, "forbiddenCanaryZQ\n");
    await symlink(outside, join(root, "escape-private.ts"));
    const generation = await readyGeneration(root, scope);
    const output = [
      "#1 src/allowed.ts:1",
      "1\tallowedZQ",
      "",
      "#2 escape-private.ts:1",
      "1\tforbiddenCanaryZQ",
      "",
      "#3 .git/config:1",
      "1\tforbiddenCanaryZQ",
    ].join("\n");
    const stub = stubEngine(() => ok(output));
    const evidence = await query(stub.engine, scope, generation, { kind: "search", lexical: "ZQ" }, signal());
    assert.equal(evidence.hits.length, 1);
    assert.equal(evidence.hits[0]!.path, "src/allowed.ts");
    const serialized = JSON.stringify(evidence);
    assert.doesNotMatch(serialized, /escape-private\.ts|\.git\/config|forbiddenCanaryZQ/);
  });
});

test("mid-flight revocation keeps preview details and warnings out of returned evidence", async () => {
  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const output = [
      "#1 src/allowed.ts:1-2",
      "symbol: [function] allowedZQ",
      "  1: allowed line one",
      "  2: forbidden preview detail zqprivate",
    ].join("\n");
    const stub = stubEngine(() => ok(output));
    let checks = 0;
    const guard = {
      resolve() {
        checks += 1;
        return { trusted: checks === 1, scope };
      },
    };
    await assert.rejects(
      () =>
        query(
          stub.engine,
          scope,
          generation,
          { kind: "search", hybrid: "allowedZQ", preview: "full" },
          signal(),
          guard,
        ),
      QueryStaleError,
    );
    assert.equal(stub.calls.length, 1);
  });
});

test("native storage generation changes discard evidence even with identical settings", async () => {
  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const manifestPath = join(root, ".zvec-grep", "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { storageGeneration: string };
    manifest.storageGeneration = "44444444-4444-4444-8444-444444444444";
    await writeFile(manifestPath, JSON.stringify(manifest));
    const stub = stubEngine(() => ok(fixture("search.preview-none.txt")));
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal()),
      QueryStaleError,
    );
    assert.equal(stub.calls.length, 0);
  });

  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const manifestPath = join(root, ".zvec-grep", "manifest.json");
    const stub = stubEngine(async () => {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { storageGeneration: string };
      manifest.storageGeneration = "44444444-4444-4444-8444-444444444444";
      await writeFile(manifestPath, JSON.stringify(manifest));
      return ok(fixture("search.preview-none.txt"));
    });
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal()),
      QueryStaleError,
    );
    assert.equal(stub.calls.length, 1);
  });
});

test("pending desired graph or model changes discard old-generation evidence", async () => {
  const baseSettings = {
    embeddingModel: undefined,
    graph: true,
    defaultLimit: 5,
    defaultPreview: "none" as const,
    warmMode: false,
  };
  for (const change of [{ graph: false }, { embeddingModel: "local/alternate-model" }]) {
    await withScope(async (root, scope) => {
      const generation = await readyGeneration(root, scope);
      const stub = stubEngine(() => ok(fixture("search.preview-none.txt")));
      let checks = 0;
      const guard = {
        resolve() {
          checks += 1;
          return {
            trusted: true,
            scope,
            settings: checks === 1 ? baseSettings : { ...baseSettings, ...change },
          };
        },
      };
      await assert.rejects(
        () => query(stub.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal(), guard),
        QueryStaleError,
      );
      assert.equal(stub.calls.length, 1);
      assert.equal(checks, 2);
    });
  }

  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const stub = stubEngine(() => ok(fixture("search.preview-none.txt")));
    const guard = {
      resolve() {
        return { trusted: true, scope, settings: { ...baseSettings, graph: false } };
      },
    };
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal(), guard),
      QueryStaleError,
    );
    assert.equal(stub.calls.length, 0);
  });
});

test("evidence text retains preview details, group boundaries and graph definitions with call sites", async () => {
  await withScope(async (_root, scope) => {
    const generation = await readyGeneration(_root, scope);
    const detailStub = stubEngine(() => ok(fixture("search.preview-full.txt")));
    const detail = await query(
      detailStub.engine,
      scope,
      generation,
      { kind: "search", lexical: "calleeFn", limit: 1, preview: "full" },
      signal(),
    );
    assert.match(detail.text, /2: function calleeFn/);
    assert.match(detail.text, /src\/other\.ts:2: function calleeFn/);

    const groupedStub = stubEngine(() => ok(fixture("search.groups.preview-none.txt")));
    const grouped = await query(
      groupedStub.engine,
      scope,
      generation,
      { kind: "search", hybrid: "calleeFn", lexical: "callsMarker", limit: 2 },
      signal(),
    );
    assert.match(grouped.text, /-- query 1\/2: calleeFn(?: \(truncated\))? --/);
    assert.match(grouped.text, /-- query 2\/2: callsMarker --/);

    const callersStub = stubEngine(() => ok(fixture("callers.txt")));
    const callers = await query(
      callersStub.engine,
      scope,
      generation,
      { kind: "callers", symbol: "calleeFn" },
      signal(),
    );
    assert.match(callers.text, /src\/calls\.ts:2: definition calleeFn/);
    assert.match(callers.text, /src\/calls\.ts:3:45: call site callerFn calls calleeFn/);
    assert.match(callers.text, /src\/other\.ts:2: definition calleeFn/);
    assert.match(callers.text, /src\/other\.ts:1:37: call site helperFn calls calleeFn/);
  });
});

test("graph edges that fail containment or lack a verified endpoint path are inconclusive without leaking names", async () => {
  await withScope(async (root, scope) => {
    const outside = join(dirname(root), "outside-graph.ts");
    await writeFile(outside, "export function ignoredCaller(): number { return calleeFn(); }\n");
    await symlink(outside, join(root, "escape-graph.ts"));
    const generation = await readyGeneration(root, scope);
    const mixed = [
      "calleeFn  src/calls.ts:2",
      "  Callers:",
      "    callerFn  src/calls.ts:3",
      "      call at src/calls.ts:3:45",
      "    ignoredCaller  escape-graph.ts:2",
      "      call at escape-graph.ts:2:33",
    ].join("\n");
    const mixedEvidence = await query(
      stubEngine(() => ok(mixed)).engine,
      scope,
      generation,
      { kind: "callers", symbol: "calleeFn" },
      signal(),
    );
    assert.equal(mixedEvidence.hits.length, 1);
    assert.equal(mixedEvidence.inconclusive, true);
    assert.match(mixedEvidence.warnings.join("\n"), /inconclusive/i);
    assert.match(mixedEvidence.text, /definition calleeFn/);
    assert.match(mixedEvidence.text, /call site callerFn calls calleeFn/);
    const mixedJson = JSON.stringify(mixedEvidence);
    assert.doesNotMatch(mixedJson, /escape-graph|ignoredCaller/);

    const unverified = [
      "targetFn  src/calls.ts:2",
      "  Callees:",
      "    (symbol unavailable)",
      "      call at src/calls.ts:3:1",
    ].join("\n");
    const unverifiedEvidence = await query(
      stubEngine(() => ok(unverified)).engine,
      scope,
      generation,
      { kind: "callees", symbol: "targetFn" },
      signal(),
    );
    assert.equal(unverifiedEvidence.hits.length, 0);
    assert.equal(unverifiedEvidence.inconclusive, true);
    assert.ok(unverifiedEvidence.locations.some((location) => location.role === "definition"));
    assert.match(unverifiedEvidence.warnings.join("\n"), /inconclusive/i);
    assert.match(unverifiedEvidence.text, /definition targetFn/);
    assert.doesNotMatch(JSON.stringify(unverifiedEvidence), /symbol unavailable/);
    assert.doesNotMatch(unverifiedEvidence.text, /symbol unavailable/);
  });
});


test("manifest revision drift alone discards evidence before native work and after the run", async () => {
  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const manifestPath = join(root, ".zvec-grep", "manifest.json");
    const bumpRevision = async (): Promise<void> => {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { updatedTime: number };
      manifest.updatedTime += 1;
      await writeFile(manifestPath, JSON.stringify(manifest));
    };

    const unchangedStub = stubEngine(() => ok(fixture("search.preview-none.txt")));
    const unchanged = await query(unchangedStub.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal());
    assert.equal(unchanged.hits.length, 5, "an unchanged revision keeps returning evidence");

    await bumpRevision();
    const before = stubEngine(() => ok(fixture("search.preview-none.txt")));
    await assert.rejects(
      () => query(before.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal()),
      QueryStaleError,
    );
    assert.equal(before.calls.length, 0, "revision drift must be refused before any native work");

    const graphBefore = stubEngine(() => ok(fixture("callers.txt")));
    await assert.rejects(
      () => query(graphBefore.engine, scope, generation, { kind: "callers", symbol: "calleeFn" }, signal()),
      QueryStaleError,
    );
    assert.equal(graphBefore.calls.length, 0, "graph revision drift must be refused before any native work");
  });

  for (const kind of ["search", "callers"] as const) {
    await withScope(async (root, scope) => {
      const generation = await readyGeneration(root, scope);
      const manifestPath = join(root, ".zvec-grep", "manifest.json");
      const output = kind === "search" ? fixture("search.preview-none.txt") : fixture("callers.txt");
      const stub = stubEngine(async () => {
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { updatedTime: number };
        manifest.updatedTime += 1;
        await writeFile(manifestPath, JSON.stringify(manifest));
        return ok(output);
      });
      await assert.rejects(
        () =>
          query(
            stub.engine,
            scope,
            generation,
            kind === "search" ? { kind: "search", hybrid: "calleeFn" } : { kind: "callers", symbol: "calleeFn" },
            signal(),
          ),
        (error: unknown) => {
          assert.ok(error instanceof QueryStaleError, `${kind}: expected QueryStaleError, received ${String(error)}`);
          assert.doesNotMatch(error.message, /src\/|\.ts|manifest/i);
          return true;
        },
      );
      assert.equal(stub.calls.length, 1, kind);
    });
  }
});

test("evidence paths must still be existing regular files when evidence is returned", async () => {
  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const stub = stubEngine(async () => {
      await rm(join(root, "src", "other.ts"));
      return ok(fixture("search.preview-none.txt"));
    });
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal()),
      (error: unknown) => {
        assert.ok(error instanceof QueryStaleError, `expected QueryStaleError, received ${String(error)}`);
        assert.doesNotMatch(error.message, /other\.ts|src\//);
        return true;
      },
    );
    assert.equal(stub.calls.length, 1);
  });

  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const stub = stubEngine(async () => {
      await rm(join(root, "src", "calls.ts"));
      await mkdir(join(root, "src", "calls.ts"), { recursive: true });
      return ok(fixture("search.preview-none.txt"));
    });
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "calleeFn" }, signal()),
      QueryStaleError,
      "a hit path replaced by a directory must not be returned",
    );
  });

  await withScope(async (root, scope) => {
    const stub = stubEngine(async () => {
      await rm(join(root, "src", "unicode.ts"));
      return ok(fixture("exact-literal.txt"));
    });
    await assert.rejects(
      () => query(stub.engine, scope, undefined, { kind: "exact", pattern: "needle:colon" }, signal()),
      QueryStaleError,
      "exact evidence for a deleted path must not be returned",
    );
  });

  await withScope(async (root, scope) => {
    await writeFile(join(root, "notes", "endpoint.ts"), "export function endpointFn(): number { return 1; }\n");
    const generation = await readyGeneration(root, scope);
    const output = [
      "targetFn  src/match.ts:1",
      "  Callers:",
      "    endpointFn  notes/endpoint.ts:2",
      "      call at src/callsite.ts:3:1",
    ].join("\n");
    const control = await query(
      stubEngine(() => ok(output)).engine,
      scope,
      generation,
      { kind: "callers", symbol: "targetFn" },
      signal(),
    );
    assert.equal(control.hits.length, 1, "unchanged graph evidence stays available");
    const stub = stubEngine(async () => {
      await rm(join(root, "notes", "endpoint.ts"));
      return ok(output);
    });
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "callers", symbol: "targetFn" }, signal()),
      QueryStaleError,
      "a graph endpoint that is neither a hit nor a location must still exist",
    );
  });

  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const grouped = `-- query 1/2: alpha --\n\n${searchItems(4, "src/a")}\n-- query 2/2: beta --\n\n${searchItems(4, "src/b")}`;
    const stub = stubEngine(async () => {
      await rm(join(root, "src", "b2.ts"));
      return ok(grouped);
    });
    await assert.rejects(
      () => query(stub.engine, scope, generation, { kind: "search", hybrid: "alpha", lexical: "beta", limit: 8 }, signal()),
      QueryStaleError,
      "grouped evidence for a deleted path must not be returned",
    );
  });

  await withScope(async (root, scope) => {
    const generation = await readyGeneration(root, scope);
    const outside = join(dirname(root), "outside.ts");
    await writeFile(outside, 'export const outsideMarker = "calleeFn";\n');
    const stub = stubEngine(async () => {
      await rm(join(root, "src", "other.ts"));
      await symlink(outside, join(root, "src", "other.ts"));
      return ok("#1 src/other.ts:1\n1\tcalleeFn\n");
    });
    const evidence = await query(stub.engine, scope, generation, { kind: "search", lexical: "calleeFn" }, signal());
    assert.equal(evidence.hits.length, 0, "a symlinked evidence path is never returned");
  });
});

function makeRealExactRecorder(base: string): {
  readonly engine: Engine;
  readonly argvs: string[][];
  readonly rawOutputs: string[];
} {
  const shell = createLocalShell({
    runtimeEnv: {
      DEV_SANDBOX: "0",
      HOME: join(base, "home"),
      ZVEC_GREP_HOME: join(base, "state"),
      ZVEC_GREP_MODEL_CACHE: join(base, "models"),
    },
  });
  const inner = makeEngine(shell, resolvePackagedBinary());
  const argvs: string[][] = [];
  const rawOutputs: string[] = [];
  const engine: Engine = {
    shell: inner.shell,
    async run(runRoot, argv, runSignal, intent, progress) {
      assert.equal(intent, "non-model", "exact search must never request model execution");
      argvs.push([...argv]);
      const result = await inner.run(runRoot, argv, runSignal, intent, progress);
      rawOutputs.push(result.output);
      return result;
    },
  };
  return { engine, argvs, rawOutputs };
}

test("positive user globs never bring ignored files into native exact results and preserve type/glob narrowing", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-exact-native-filters-"));
  try {
    const root = join(await realpath(base), "project");
    await mkdir(join(root, ".git", "info"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "docs"), { recursive: true });
    await mkdir(join(root, "notes"), { recursive: true });
    await writeFile(join(root, ".gitignore"), "notes/\nignored.ts\n");
    await writeFile(join(root, "src", ".gitignore"), "src-ignored.ts\n");
    await writeFile(join(root, ".git", "info", "exclude"), "local-only.ts\n");
    await writeFile(join(root, "src", "alpha.ts"), 'export const a = "ZQFILT alphaTs";\n');
    await writeFile(join(root, "src", "beta.ts"), 'export const b = "ZQFILT betaTs";\n');
    await writeFile(join(root, "src", "app.js"), 'export const j = "ZQFILT appJs";\n');
    await writeFile(join(root, "src", "view.tsx"), 'export const v = "ZQFILT viewTsx";\n');
    await writeFile(join(root, "src", "run.sh"), '# ZQFILT runSh\n');
    await writeFile(join(root, "src", "cfg.jsonc"), '{ "v": "ZQFILT cfgJsonc" }\n');
    await writeFile(join(root, "src", "style.scss"), '/* ZQFILT styleScss */\n');
    await writeFile(join(root, "src", "doc.mdx"), 'ZQFILT docMdx\n');
    await writeFile(join(root, "src", "readme.txt"), 'ZQFILT readmeTxt\n');
    await writeFile(join(root, "Dockerfile"), '# ZQFILT rootDockerfile\n');
    await writeFile(join(root, "docs", "public.md"), "ZQFILT publicMd\n");
    await writeFile(join(root, "notes", "hidden.md"), "ZQFILT ignoredNotesMd\n");
    await writeFile(join(root, "ignored.ts"), 'export const i = "ZQFILT ignoredRootTs";\n');
    await writeFile(join(root, "src", "src-ignored.ts"), 'export const si = "ZQFILT ignoredNestedTs";\n');
    await writeFile(join(root, "local-only.ts"), 'export const l = "ZQFILT localExcludedTs";\n');
    const outside = join(base, "outside.ts");
    await writeFile(outside, 'export const o = "ZQFILT outsideSymlink";\n');
    await symlink(outside, join(root, "escape.ts"));

    const scope = await compileScope(root);

    const tsRec = makeRealExactRecorder(base);
    const tsEv = await query(
      tsRec.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQFILT", globs: ["*.ts"], limit: 50 },
      signal(),
    );
    const tsPaths = [...new Set(tsEv.hits.map((hit) => hit.path))].sort();
    assert.deepEqual(tsPaths, ["src/alpha.ts", "src/beta.ts"]);
    assert.doesNotMatch(tsRec.rawOutputs.join("\n"), /ignoredRootTs|ignoredNestedTs|localExcludedTs|outsideSymlink/);

    const negClassRec = makeRealExactRecorder(base);
    const negClass = await query(
      negClassRec.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQFILT", globs: ["[^a]*.ts"], limit: 50 },
      signal(),
    );
    assert.deepEqual([...new Set(negClass.hits.map((hit) => hit.path))].sort(), ["src/beta.ts"]);

    const braceRec = makeRealExactRecorder(base);
    const braceEv = await query(
      braceRec.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQFILT", globs: ["{alpha.ts,docs/public.md}"], limit: 50 },
      signal(),
    );
    assert.deepEqual([...new Set(braceEv.hits.map((hit) => hit.path))].sort(), ["docs/public.md", "src/alpha.ts"]);

    const typeCases: [string, string][] = [
      ["javascript", "src/app.js"],
      ["tsx", "src/view.tsx"],
      ["bash", "src/run.sh"],
      ["jsonc", "src/cfg.jsonc"],
      ["scss", "src/style.scss"],
      ["mdx", "src/doc.mdx"],
      ["text", "src/readme.txt"],
      ["dockerfile", "Dockerfile"],
    ];
    for (const [type, expectedPath] of typeCases) {
      const rec = makeRealExactRecorder(base);
      const ev = await query(
        rec.engine,
        scope,
        undefined,
        { kind: "exact", pattern: "ZQFILT", types: [type], limit: 50 },
        signal(),
      );
      assert.deepEqual([...new Set(ev.hits.map((hit) => hit.path))].sort(), [expectedPath], `type=${type}`);
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("invalid exact glob character ranges throw QueryValidationError", () => {
  assert.throws(
    () => validateQueryRequest({ kind: "exact", pattern: "ZQ", globs: ["[z-a]"] }),
    (error: unknown) => error instanceof QueryValidationError && error.code === "ZG_QUERY_INVALID",
  );
});

test("exact positive directory globs match descendants and respect anchoring and exclusions", async () => {
  await withScope(async (root, scope) => {
    await mkdir(join(root, "src", "auth", "deep"), { recursive: true });
    await mkdir(join(root, "src", "vendor"), { recursive: true });
    await mkdir(join(root, "packages", "src"), { recursive: true });
    await mkdir(join(root, "other", "src", "auth"), { recursive: true });
    await writeFile(join(root, "src", "alpha.ts"), "ZQDIR alpha\n");
    await writeFile(join(root, "src", "auth", "login.ts"), "ZQDIR login\n");
    await writeFile(join(root, "src", "auth", "deep", "token.ts"), "ZQDIR token\n");
    await writeFile(join(root, "src", "vendor", "lib.ts"), "ZQDIR vendor\n");
    await writeFile(join(root, "packages", "src", "nested.ts"), "ZQDIR nested\n");
    await writeFile(join(root, "other", "src", "auth", "other.ts"), "ZQDIR other\n");
    await writeFile(join(root, "other", "src-file"), "ZQDIR other-file\n");

    const recorder = makeRealExactRecorder(dirname(root));
    const unanchored = await query(
      recorder.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQDIR", globs: ["src/"], limit: 20 },
      signal(),
    );
    assert.deepEqual(
      unanchored.hits.map((hit) => hit.path).sort(),
      [
        "other/src/auth/other.ts",
        "packages/src/nested.ts",
        "src/alpha.ts",
        "src/auth/deep/token.ts",
        "src/auth/login.ts",
        "src/vendor/lib.ts",
      ],
    );
    assert.equal(recorder.argvs[0]!.includes("-g"), false, "positive directory glob must stay a post-filter");

    const anchored = await query(
      recorder.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQDIR", globs: ["/src/"], limit: 20 },
      signal(),
    );
    assert.deepEqual(
      anchored.hits.map((hit) => hit.path).sort(),
      ["src/alpha.ts", "src/auth/deep/token.ts", "src/auth/login.ts", "src/vendor/lib.ts"],
    );

    const subdir = await query(
      recorder.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQDIR", globs: ["src/auth/"], limit: 20 },
      signal(),
    );
    assert.deepEqual(
      subdir.hits.map((hit) => hit.path).sort(),
      ["src/auth/deep/token.ts", "src/auth/login.ts"],
    );

    const excluded = await query(
      recorder.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQDIR", globs: ["src/", "!src/vendor/", "!other/", "!packages/"], limit: 20 },
      signal(),
    );
    assert.deepEqual(
      excluded.hits.map((hit) => hit.path).sort(),
      ["src/alpha.ts", "src/auth/deep/token.ts", "src/auth/login.ts"],
    );

    const callsBeforeInvalid = recorder.argvs.length;
    await assert.rejects(
      () => query(recorder.engine, scope, undefined, { kind: "exact", pattern: "ZQDIR", globs: ["[z-a]"] }, signal()),
      (error: unknown) => error instanceof QueryValidationError && error.code === "ZG_QUERY_INVALID",
    );
    assert.equal(recorder.argvs.length, callsBeforeInvalid);
  });
});
