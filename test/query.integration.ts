import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
  createLocalShell,
  makeEngine,
  resolvePackagedBinary,
  type Engine,
  type RunResult,
  type Shell,
} from "../src/engine.ts";
import { ensureIndex, type Generation } from "../src/indexer.ts";
import { query, QueryError, QueryStaleError } from "../src/query.ts";
import { compileScope, type Scope } from "../src/scope.ts";
import { loadSettings, saveSettings } from "../src/settings.ts";
import { createTestFixture, initGitRepo, writeFixtureFile, type TestFixture } from "./support.ts";
import type { Project } from "../src/project.ts";

const sharedModelCache = await mkdtemp(join(tmpdir(), "pi-zvec-grep-query-model-cache-"));
const agentDir = await mkdtemp(join(tmpdir(), "pi-zvec-grep-query-agent-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(sharedModelCache, { recursive: true, force: true });
  await rm(agentDir, { recursive: true, force: true });
});

function signal(): AbortSignal {
  return new AbortController().signal;
}

interface Recorder {
  readonly engine: Engine;
  readonly calls: { root: string; argv: readonly string[] }[];
  readonly progress: string[];
}

function makeRecorder(fixture: TestFixture): Recorder {
  const shell = createLocalShell({
    runtimeEnv: {
      ...fixture.runtimeEnv,
      ZVEC_GREP_MODEL_CACHE: sharedModelCache,
    },
  });
  const inner = makeEngine(shell, resolvePackagedBinary());
  const calls: { root: string; argv: readonly string[] }[] = [];
  const progress: string[] = [];
  return {
    calls,
    progress,
    engine: {
      shell,
      async run(root, argv, runSignal, intent, onProgress) {
        calls.push({ root, argv: [...argv] });
        const result = await inner.run(
          root,
          argv,
          runSignal,
          intent,
          onProgress
            ? (line) => {
                progress.push(line);
                onProgress(line);
              }
            : undefined,
        );
        return result;
      },
    },
  };
}

async function projectFor(root: string): Promise<Project> {
  const physical = await realpath(root);
  return { root: physical, cwd: physical, isGitCheckout: true };
}

async function readyGeneration(fixture: TestFixture, project: Project): Promise<{
  readonly scope: Scope;
  readonly generation: Generation;
  readonly recorder: Recorder;
}> {
  const settings = await loadSettings(project);
  const scope = await compileScope(project.root);
  const recorder = makeRecorder(fixture);
  const generation = await ensureIndex(recorder.engine, project, settings, scope, "auto", signal(), () => {});
  recorder.calls.length = 0;
  recorder.progress.length = 0;
  return { scope, generation, recorder };
}

async function writeLargeFixture(fixture: TestFixture): Promise<void> {
  const root = fixture.root;
  initGitRepo(root);
  await writeFixtureFile(root, ".gitignore", "notes/\n");
  await writeFixtureFile(root, "src/calls.ts", [
    "export const callsMarker = \"zqquerycallscalls\";",
    "export function targetFn(): number { return 1; }",
    "export function callerFn(): number { return targetFn(); }",
    "",
  ].join("\n"));
  await writeFixtureFile(root, "src/ordinary.ts", "export const ordinaryMarker = \"zqqueryordinary\";\n");
  await writeFixtureFile(root, "src/unicode.ts", [
    "// café 中文 needle:colon value",
    "export const unicodeMarker = \"café 中文: needle zqqueryunicode\";",
    "",
  ].join("\n"));
  await writeFixtureFile(root, "src/options.ts", "export const optionMarker = \"--index --allow-remote\";\n");
  await writeFixtureFile(root, "src/long.ts", `export const longMarker = "zqquerylong";\nexport const longLine = "${"x".repeat(1200)}";\n`);
  await writeFixtureFile(root, "src/duplicate.ts", "export function calleeFn(): number { return 2; }\n");
  await writeFixtureFile(root, "src/other.ts", [
    "export function calleeFn(): number { return 3; }",
    "export function helperFn(): number { return calleeFn(); }",
    "",
  ].join("\n"));
  for (let index = 0; index < 7; index += 1) {
    await writeFixtureFile(root, `src/many${index}.ts`, `export const manyMarker = "zqquerymanymarker";\n`);
  }
  await writeFixtureFile(root, "notes/keep.md", "export const keepMarker = \"zqquerykeep\";\n");
  await writeFixtureFile(root, "notes/private.md", "export const privateMarker = \"zqqueryprivatecanary\";\n");
  await writeFixtureFile(root, "notes/ignored-caller.ts", [
    "import { targetFn } from \"../src/calls\";",
    "export function ignoredCaller(): number { return targetFn(); }",
    "",
  ].join("\n"));
}

test("real engine query delivers hybrid, lexical, vector, fused, grouped, filtered and graph evidence", async () => {
  const fixture = await createTestFixture("pi-zv-query-ops-");
  try {
    await writeLargeFixture(fixture);
    const project = await projectFor(fixture.root);
    const { scope, generation, recorder } = await readyGeneration(fixture, project);
    const checkTrim = async (label: string): Promise<void> => {
      const evidence = await query(
        recorder.engine,
        scope,
        generation,
        { kind: "search", lexical: "zqquerymanymarker" },
        signal(),
      );
      assert.ok(evidence.hits.length <= 5, `${label}: ${evidence.hits.length}`);
      assert.equal(evidence.hits.length, 5);
      assert.equal(evidence.truncated, true);
      assert.equal(evidence.truncation.hits, true);
      assert.equal(evidence.expansion.available, true);
      assert.ok(evidence.warnings.some((warning) => /limit/i.test(warning)));
    };

    const hybrid = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", hybrid: "targetFn" },
      signal(),
    );
    assert.ok(hybrid.hits.length <= 5);
    assert.ok(hybrid.hits.some((hit) => hit.path === "src/calls.ts" && hit.line === 2));
    assert.equal(hybrid.groups.length, 1);
    assert.equal(hybrid.groups[0]!.query, "targetFn");
    assert.ok(hybrid.expansion.available);
    assert.match(hybrid.expansion.hint, /preview|limit/);

    const lexical = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "zqqueryordinary" },
      signal(),
    );
    assert.ok(lexical.hits.some((hit) => hit.path === "src/ordinary.ts" && hit.line === 1));
    assert.match(lexical.expansion.hint, /preview/);

    const vector = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", vector: "café 中文: needle" },
      signal(),
    );
    assert.ok(vector.hits.length > 0);

    const spaced = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", hybrid: "café 中文: needle" },
      signal(),
    );
    assert.ok(spaced.hits.some((hit) => hit.path === "src/unicode.ts" && hit.line === 2));

    const fused = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", hybrid: "zqqueryordinary", lexical: "zqquerycallscalls", fuse: true },
      signal(),
    );
    assert.ok(fused.hits.length > 0);
    assert.ok(fused.hits.length <= 5);
    assert.equal(fused.groups.length, 1);

    const grouped = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", hybrid: "zqqueryordinary", lexical: "zqquerycallscalls", limit: 5 },
      signal(),
    );
    assert.ok(grouped.hits.length <= 5);
    assert.equal(grouped.groups.length, 2);
    assert.deepEqual(
      grouped.groups.map((group) => group.query),
      ["zqqueryordinary", "zqquerycallscalls"],
    );
    assert.ok(grouped.groups.every((group) => group.hits.length > 0));
    assert.match(grouped.text, /-- query 1\/2: zqqueryordinary/);
    assert.match(grouped.text, /-- query 2\/2: zqquerycallscalls --/);

    const globbed = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "zqquerymanymarker", globs: ["src/many0.ts"] },
      signal(),
    );
    assert.equal(globbed.hits.length, 1);
    assert.equal(globbed.hits[0]!.path, "src/many0.ts");

    const typed = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "zqqueryordinary", types: ["typescript"] },
      signal(),
    );
    assert.ok(typed.hits.some((hit) => hit.path === "src/ordinary.ts"));
    const wrongType = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "zqqueryordinary", types: ["markdown"] },
      signal(),
    );
    assert.equal(wrongType.hits.length, 0);

    const symbol = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "targetFn", preferSymbol: true, symbolTypes: ["function"], limit: 1, preview: "full" },
      signal(),
    );
    assert.equal(symbol.hits.length, 1);
    assert.equal(symbol.hits[0]!.path, "src/calls.ts");
    assert.equal(symbol.hits[0]!.symbol, "targetFn");
    assert.equal(symbol.hits[0]!.symbolKind, "function");
    assert.ok(symbol.hits[0]!.details && symbol.hits[0]!.details.length >= 1);
    assert.match(symbol.hits[0]!.details![0]!, /function targetFn/);
    assert.match(symbol.text, /  2: .*function targetFn/);

    await checkTrim("default limit");

    const empty = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "zqquerynomatchxyz" },
      signal(),
    );
    assert.equal(empty.hits.length, 0);
    assert.equal(empty.count, 0);
    assert.equal(empty.truncated, false);

    const long = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "longLine", globs: ["src/long.ts"], preview: "full" },
      signal(),
    );
    assert.ok(long.hits.length >= 1);
    for (const hit of long.hits) {
      assert.ok(hit.text.length <= 501);
      for (const detail of hit.details ?? []) assert.ok(detail.length <= 501);
    }
    assert.equal(long.truncation.lines, true);

    const control = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "zqqueryordinary\u0007" },
      signal(),
    );
    assert.doesNotMatch(JSON.stringify(control), /\\u0007/);

    const optionLike = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "--index" },
      signal(),
    );
    assert.ok(optionLike.hits.some((hit) => hit.path === "src/options.ts" && hit.line === 1));

    const exactLiteral = await query(
      recorder.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "needle:colon" },
      signal(),
    );
    assert.equal(exactLiteral.kind, "exact");
    assert.ok(exactLiteral.hits.some((hit) => hit.path === "src/unicode.ts" && hit.line === 1));
    assert.equal(exactLiteral.hits[0]!.path, "src/unicode.ts");

    const exactRegex = await query(
      recorder.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "zqquery(ordinary|callscalls)", mode: "regex", globs: ["src/ordinary.ts"] },
      signal(),
    );
    assert.equal(exactRegex.hits.length, 1);
    assert.equal(exactRegex.hits[0]!.path, "src/ordinary.ts");
    assert.equal(exactRegex.hits[0]!.line, 1);

    const exactWrongType = await query(
      recorder.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "zqqueryordinary", types: ["markdown"] },
      signal(),
    );
    assert.equal(exactWrongType.hits.length, 0);

    const exactOption = await query(
      recorder.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "--index", mode: "literal" },
      signal(),
    );
    assert.ok(exactOption.hits.some((hit) => hit.path === "src/options.ts" && hit.line === 1));

    const exactTruncated = await query(
      recorder.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "zqquerymanymarker", mode: "literal", limit: 2 },
      signal(),
    );
    assert.equal(exactTruncated.hits.length, 2);
    assert.equal(exactTruncated.truncation.hits, true);
    assert.equal(exactTruncated.truncated, true);

    const forbiddenExact = await query(
      recorder.engine,
      scope,
      undefined,
      { kind: "exact", pattern: "zqqueryprivatecanary" },
      signal(),
    );
    assert.equal(forbiddenExact.hits.length, 0);
    assert.doesNotMatch(JSON.stringify(forbiddenExact), /zqqueryprivatecanary|notes\/private\.md/);

    const forbiddenSearch = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "zqqueryprivatecanary" },
      signal(),
    );
    assert.equal(forbiddenSearch.hits.length, 0);
    assert.doesNotMatch(JSON.stringify(forbiddenSearch), /zqqueryprivatecanary|notes\/private\.md/);

    const callers = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "callers", symbol: "targetFn" },
      signal(),
    );
    assert.equal(callers.kind, "callers");
    assert.ok(callers.locations.some((location) => location.role === "definition" && location.path === "src/calls.ts" && location.line === 2));
    assert.ok(callers.hits.some((hit) => hit.path === "src/calls.ts" && hit.line === 3));
    assert.doesNotMatch(JSON.stringify(callers), /notes\/ignored-caller\.ts|ignoredCaller/);
    assert.equal(callers.inconclusive, false);
    assert.match(callers.text, /src\/calls\.ts:2: definition targetFn/);
    assert.match(callers.text, /src\/calls\.ts:3:\d+: call site callerFn calls targetFn/);

    const callees = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "callees", symbol: "callerFn" },
      signal(),
    );
    assert.equal(callees.kind, "callees");
    assert.ok(callees.hits.some((hit) => hit.path === "src/calls.ts" && hit.line === 3));
    assert.match(callees.hits[0]!.text, /callerFn calls targetFn/);
    assert.match(callees.text, /src\/calls\.ts:3: definition callerFn/);
    assert.match(callees.text, /call site callerFn calls targetFn/);

    const ambiguous = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "callers", symbol: "calleeFn" },
      signal(),
    );
    const definitions = ambiguous.locations.filter((location) => location.role === "definition");
    assert.ok(definitions.length >= 2, JSON.stringify(definitions));
    assert.deepEqual(
      definitions.map((location) => location.path).sort(),
      ["src/duplicate.ts", "src/other.ts"],
    );

    const missing = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "callers", symbol: "zqNoSuchSymbol" },
      signal(),
    );
    assert.equal(missing.hits.length, 0);
    assert.equal(missing.inconclusive, true);
    assert.ok(missing.warnings.some((warning) => /inconclusive/i.test(warning)));

    const callsBefore = recorder.calls.length;
    await assert.rejects(
      () => query(recorder.engine, scope, undefined, { kind: "search", lexical: "zqqueryordinary" }, signal()),
      QueryStaleError,
    );
    assert.equal(recorder.calls.length, callsBefore);

    await assert.rejects(
      () => query(recorder.engine, scope, generation, { kind: "search", lexical: "x", types: ["bogus"] }, signal()),
      /Unsupported file type/,
    );
    await assert.rejects(
      () => query(recorder.engine, scope, undefined, { kind: "exact", pattern: "(", mode: "regex" }, signal()),
      (error: unknown) => {
        assert.ok(error instanceof QueryError);
        assert.doesNotMatch(error.message, /zqqueryprivatecanary|notes\/private\.md/);
        return true;
      },
    );
    assert.deepEqual(recorder.progress, []);

    const evidenceJson = JSON.stringify([
      hybrid,
      lexical,
      vector,
      spaced,
      fused,
      grouped,
      globbed,
      typed,
      symbol,
      empty,
      long,
      control,
      optionLike,
      exactLiteral,
      exactRegex,
      exactOption,
      exactTruncated,
      forbiddenExact,
      forbiddenSearch,
      callers,
      callees,
      ambiguous,
      missing,
    ]);
    assert.doesNotMatch(evidenceJson, /zqqueryprivatecanary|notes\/private\.md|notes\/ignored-caller\.ts/);
  } finally {
    await fixture.cleanup();
  }
});

test("exact-first query keeps the checkout clean, builds no index and writes no .zvec-grep artifacts", async () => {
  const fixture = await createTestFixture("pi-zv-query-exact-git-");
  try {
    const root = fixture.root;
    initGitRepo(root);
    await writeFixtureFile(root, ".gitignore", "notes/\n");
    await writeFixtureFile(root, "src/ordinary.ts", 'export const marker = "zqexactgitordinary";\n');
    await writeFixtureFile(root, "notes/keep.md", "zqexactgitkeep\n");
    const git = (args: readonly string[]): string =>
      execFileSync(
        "git",
        ["-c", "user.name=Query Test", "-c", "user.email=query@example.test", ...args],
        { cwd: root, encoding: "utf8" },
      );
    git(["add", "-A"]);
    git(["commit", "-qm", "baseline"]);
    assert.equal(git(["status", "--short"]).trim(), "", "the baseline must be clean");

    const baseShell = createLocalShell({
      runtimeEnv: { ...fixture.runtimeEnv, ZVEC_GREP_MODEL_CACHE: sharedModelCache },
    });
    const shellCommands: string[] = [];
    const shell: Shell = {
      async exec(command, cwd, options) {
        shellCommands.push(command);
        return await baseShell.exec(command, cwd, options);
      },
    };
    const engine = makeEngine(shell, resolvePackagedBinary());
    const scope = await compileScope(root);
    const engineRuns: string[][] = [];
    const first = await query(
      {
        shell,
        async run(runRoot, argv, runSignal, intent, progress) {
          engineRuns.push([...argv]);
          return await engine.run(runRoot, argv, runSignal, intent, progress);
        },
      },
      scope,
      undefined,
      { kind: "exact", pattern: "zqexactgit", mode: "literal", limit: 50 },
      signal(),
    );

    assert.ok(first.hits.some((hit) => hit.path === "src/ordinary.ts"));
    assert.equal(first.hits.some((hit) => hit.path === "notes/keep.md"), false);
    assert.deepEqual(engineRuns.map((argv) => argv[0]), ["--rg"]);
    assert.equal(existsSync(join(root, ".zvec-grep")), false, "exact search must not create .zvec-grep");
    assert.equal(git(["status", "--short"]).trim(), "", "exact search must keep git status clean");
  } finally {
    await fixture.cleanup();
  }
});

test("real incremental refresh that keeps the storage generation discards evidence from the earlier generation", async () => {
  const fixture = await createTestFixture("pi-zv-query-revision-");
  try {
    const root = fixture.root;
    initGitRepo(root);
    await writeFixtureFile(root, ".gitignore", "");
    await writeFixtureFile(root, "src/keep.ts", 'export const keepMarker = "zqrevisionkeep";\n');
    await writeFixtureFile(
      root,
      "src/calls.ts",
      "export function calleeFn(): number { return 1; }\nexport function callerFn(): number { return calleeFn(); }\n",
    );
    const project = await projectFor(root);
    const { scope, generation, recorder } = await readyGeneration(fixture, project);

    const control = await query(recorder.engine, scope, generation, { kind: "search", lexical: "zqrevisionkeep" }, signal());
    assert.ok(control.hits.some((hit) => hit.path === "src/keep.ts"), "an unchanged generation keeps returning evidence");
    const graphControl = await query(recorder.engine, scope, generation, { kind: "callers", symbol: "calleeFn" }, signal());
    assert.ok(graphControl.hits.length > 0, "an unchanged generation keeps returning graph evidence");

    const manifestPath = join(root, ".zvec-grep", "manifest.json");
    const before = await readFile(manifestPath, "utf8");
    await writeFixtureFile(root, "src/added.ts", 'export const addedMarker = "zqrevisionadded";\n');
    const refresh = await recorder.engine.run(
      root,
      ["--index", root, ...scope.scanArguments, "--mode", "direct", "--color", "never"],
      signal(),
      "model",
    );
    assert.equal(refresh.exitCode, 0, refresh.output);
    const after = await readFile(manifestPath, "utf8");
    assert.notEqual(before, after, "a real incremental refresh must change the manifest");
    const beforeManifest = JSON.parse(before) as { storageGeneration: string };
    const afterManifest = JSON.parse(after) as { storageGeneration: string };
    assert.equal(afterManifest.storageGeneration, beforeManifest.storageGeneration, "pinned incremental refresh keeps the storage generation");
    assert.notEqual(generation.manifestRevision, createHash("sha256").update(after).digest("hex"));

    await assert.rejects(
      () => query(recorder.engine, scope, generation, { kind: "search", lexical: "zqrevisionkeep" }, signal()),
      QueryStaleError,
    );
    await assert.rejects(
      () => query(recorder.engine, scope, generation, { kind: "callers", symbol: "calleeFn" }, signal()),
      QueryStaleError,
    );

    const refreshed = await ensureIndex(recorder.engine, project, await loadSettings(project), scope, "auto", signal(), () => {});
    assert.notEqual(refreshed.manifestRevision, generation.manifestRevision);
    const fresh = await query(recorder.engine, scope, refreshed, { kind: "search", lexical: "zqrevisionadded" }, signal());
    assert.ok(fresh.hits.some((hit) => hit.path === "src/added.ts"), "a fresh generation returns the refreshed evidence");
  } finally {
    await fixture.cleanup();
  }
});

test("real engine evidence for a path deleted or replaced during the query is discarded", async () => {
  const fixture = await createTestFixture("pi-zv-query-existence-");
  try {
    const root = fixture.root;
    initGitRepo(root);
    await writeFixtureFile(root, ".gitignore", "");
    await writeFixtureFile(root, "src/keep.ts", 'export const keepMarker = "zqexistkeep";\n');
    await writeFixtureFile(root, "src/gone.ts", 'export const goneMarker = "zqexistgone";\n');
    await writeFixtureFile(
      root,
      "src/calls.ts",
      "export function calleeFn(): number { return 1; }\nexport function callerFn(): number { return calleeFn(); }\n",
    );
    const project = await projectFor(root);
    const { scope, generation, recorder } = await readyGeneration(fixture, project);

    const control = await query(recorder.engine, scope, generation, { kind: "search", lexical: "zqexistgone" }, signal());
    assert.ok(control.hits.some((hit) => hit.path === "src/gone.ts"), "an existing evidence path is returned");
    const graphControl = await query(recorder.engine, scope, generation, { kind: "callers", symbol: "calleeFn" }, signal());
    assert.ok(graphControl.hits.length > 0, "an existing graph call site is returned");

    const afterRun = (action: () => Promise<void>): Engine => {
      const inner = recorder.engine;
      return {
        shell: inner.shell,
        async run(runRoot, argv, runSignal, intent, onProgress) {
          const result = await inner.run(runRoot, argv, runSignal, intent, onProgress);
          await action();
          return result;
        },
      };
    };

    await assert.rejects(
      () =>
        query(
          afterRun(async () => {
            await rm(join(root, "src", "gone.ts"));
          }),
          scope,
          generation,
          { kind: "search", lexical: "zqexistgone" },
          signal(),
        ),
      QueryStaleError,
    );

    await mkdir(join(root, "src", "gone.ts"), { recursive: true });
    await assert.rejects(
      () => query(recorder.engine, scope, generation, { kind: "search", lexical: "zqexistgone" }, signal()),
      QueryStaleError,
    );
    await rm(join(root, "src", "gone.ts"), { recursive: true, force: true });

    await assert.rejects(
      () =>
        query(
          afterRun(async () => {
            await rm(join(root, "src", "calls.ts"));
          }),
          scope,
          generation,
          { kind: "callers", symbol: "calleeFn" },
          signal(),
        ),
      QueryStaleError,
    );
  } finally {
    await fixture.cleanup();
  }
});


test("real engine indexed search parses pinned markdown metadata next to code results", async () => {
  const fixture = await createTestFixture("pi-zv-query-markdown-");
  try {
    const root = fixture.root;
    initGitRepo(root);
    await writeFixtureFile(
      root,
      "docs/guide.md",
      [
        "# zqmarkdown guide",
        "",
        "Rolling quota lease renewal window overview paragraph.",
        "",
        "## Section: with colon",
        "",
        "Rolling quota lease renewal window details zqmarkdownnested.",
        "",
        "### Deep heading",
        "",
        "Rolling quota lease renewal window details for the deep heading.",
        "",
        "## Tab\theading inside text",
        "",
        "Rolling quota lease renewal window details for the padded heading.",
        "",
      ].join("\n"),
    );
    await writeFixtureFile(
      root,
      "docs/notes.txt",
      [
        "zqmarkdown plain text file",
        "heading: this line looks like metadata",
        "heading_level: 3",
        "",
      ].join("\n"),
    );
    await writeFixtureFile(
      root,
      "src/quota.ts",
      [
        "export interface Lease { readonly id: string; readonly expiresAt: number; }",
        "export function renewLease(lease: Lease, windowMs: number): Lease {",
        "  // zqmarkdown rolling quota lease renewal window",
        "  return { id: lease.id, expiresAt: lease.expiresAt + windowMs };",
        "}",
        "export function caller(): Lease { return renewLease({ id: 'a', expiresAt: 0 }, 60_000); }",
        "",
      ].join("\n"),
    );
    const project = await projectFor(root);
    // Pin the seeded local model so a markdown-heavy workspace stays reproducible and offline.
    await saveSettings(project, "project", { embeddingModel: "local/potion-code-16m-v2" });
    const { scope, generation, recorder } = await readyGeneration(fixture, project);

    for (const preview of ["none", "short", "full"] as const) {
      const evidence = await query(
        recorder.engine,
        scope,
        generation,
        { kind: "search", hybrid: "rolling quota lease renewal window", limit: 12, preview },
        signal(),
      );
      assert.ok(
        evidence.hits.some((hit) => hit.path === "docs/guide.md"),
        `markdown hits must parse with preview ${preview}`,
      );
      assert.ok(
        evidence.hits.some((hit) => hit.path === "src/quota.ts"),
        `code hits must parse next to markdown hits with preview ${preview}`,
      );
      assert.ok(
        evidence.hits.every((hit) => !/^(?:heading|heading_level|scope):/.test(hit.text)),
        "metadata lines must never leak into evidence text",
      );
      const markdown = evidence.hits.find((hit) => hit.path === "docs/guide.md");
      assert.ok(markdown);
      assert.equal(markdown.symbol, undefined, "markdown metadata must not become a symbol");
      if (preview !== "none") {
        const code = evidence.hits.find((hit) => hit.path === "src/quota.ts" && hit.line === 2);
        assert.ok(code, `code symbol evidence must survive with preview ${preview}`);
        assert.equal(code.symbol, "renewLease");
      }
    }

    // The nested-heading chunk is the only place this token exists, so its real output must carry
    // `heading:`, `heading_level:` and `scope:` metadata; parsing it proves all three are handled.
    const nested = await query(
      recorder.engine,
      scope,
      generation,
      { kind: "search", lexical: "zqmarkdownnested", limit: 5 },
      signal(),
    );
    const nestedHit = nested.hits.find((hit) => hit.path === "docs/guide.md");
    assert.ok(nestedHit, "nested heading chunk with scope metadata must be returned");
    assert.equal(nestedHit.text, "## Section: with colon");
    assert.equal(nestedHit.symbol, undefined);
  } finally {
    await fixture.cleanup();
  }
});
