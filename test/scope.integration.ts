import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createLocalShell, makeEngine, resolvePackagedBinary, type Engine } from "../src/engine.ts";
import { ensureIndex } from "../src/indexer.ts";
import { query } from "../src/query.ts";
import { compileScope } from "../src/scope.ts";
import { loadSettings } from "../src/settings.ts";
import { createScopeScenario, createTestFixture, type TestFixture } from "./support.ts";

const sharedModelCache = await mkdtemp(join(tmpdir(), "pi-zvec-grep-model-cache-"));
after(async () => {
  await rm(sharedModelCache, { recursive: true, force: true });
});

function makeTestEngine(fixture: TestFixture): Engine {
  const shell = createLocalShell({
    runtimeEnv: {
      ...fixture.runtimeEnv,
      ZVEC_GREP_MODEL_CACHE: sharedModelCache,
    },
  });
  return makeEngine(shell, resolvePackagedBinary());
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

function parseNativeRgPaths(output: string): string[] {
  const paths = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, "");
    if (line.length === 0 || line === "No matches." || line === "No searchable files.") continue;
    if (line.startsWith("  ")) continue;
    paths.add(line.startsWith("./") ? line.slice(2) : line);
  }
  return [...paths].sort();
}

function parseNativeSearchPaths(output: string): string[] {
  const paths = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    const match = /^#\d+ (.*):(?:\d+(?:-\d+)?|bytes:\d+-\d+|file)$/.exec(rawLine.trim());
    if (match) paths.add(match[1]!);
  }
  return [...paths].sort();
}

test("real engine native file selection matches native zg across exact, indexed search and graph while enforcing containment", async () => {
  const fixture = await createTestFixture("pi-zg-scope-native-int-");
  try {
    const scenario = await createScopeScenario(fixture);
    const root = realpathSync(fixture.root);
    const project = { root, cwd: root, isGitCheckout: true };
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    const engine = makeTestEngine(fixture);

    // 1. Exact search matches native `zg --rg` identically and creates no index or scope artifacts.
    const nativeExact = await engine.run(
      root,
      ["--rg", "-F", "-e", "9182", "--mode", "direct", "--color", "never"],
      signal(),
      "non-model",
    );
    assert.equal(nativeExact.exitCode, 0, nativeExact.stderr);
    const expectedExactPaths = parseNativeRgPaths(nativeExact.output);
    assert.ok(expectedExactPaths.includes("src/ordinary.ts"));
    assert.ok(expectedExactPaths.includes("nested/inside.md"));

    const actualExact = await query(
      engine,
      scope,
      undefined,
      { kind: "exact", pattern: "9182", mode: "literal", limit: 50 },
      signal(),
    );
    const actualExactPaths = [...new Set(actualExact.hits.map((hit) => hit.path))].sort();
    assert.deepEqual(actualExactPaths, expectedExactPaths);
    assert.equal(actualExactPaths.includes("escape-link.md"), false);
    assert.equal(actualExactPaths.includes("escape-dir/inside.txt"), false);
    assert.equal(actualExactPaths.includes("notes/keep.md"), false);
    assert.equal(existsSync(join(root, ".zvec-grep")), false);

    // Positive narrowing glob never brings ignored files into exact search.
    const narrowed = await query(
      engine,
      scope,
      undefined,
      { kind: "exact", pattern: "9182", mode: "literal", globs: ["*.md"], limit: 50 },
      signal(),
    );
    assert.deepEqual(
      [...new Set(narrowed.hits.map((hit) => hit.path))].sort(),
      expectedExactPaths.filter((path) => path.endsWith(".md")),
    );

    // 2. Indexed search and graph follow native default scan rules and match raw native `zg` results.
    const generation = await ensureIndex(engine, project, settings, scope, "auto", signal(), () => {});
    const nativeFts = await engine.run(
      root,
      ["--fts", scenario.markers["src/ordinary.ts"]!, "--mode", "direct", "--refresh", "off", "--preview", "none", "--limit", "50", "--color", "never"],
      signal(),
      "non-model",
    );
    assert.equal(nativeFts.exitCode, 0, nativeFts.stderr);
    const actualFts = await query(
      engine,
      scope,
      generation,
      { kind: "search", lexical: scenario.markers["src/ordinary.ts"]!, limit: 50 },
      signal(),
    );
    assert.ok(actualFts.hits.some((hit) => hit.path === "src/ordinary.ts"));
    assert.deepEqual(
      [...new Set(actualFts.hits.map((hit) => hit.path))].sort(),
      parseNativeSearchPaths(nativeFts.output),
    );

    const callersEvidence = await query(
      engine,
      scope,
      generation,
      { kind: "callers", symbol: "calleeFn", limit: 50 },
      signal(),
    );
    assert.ok(callersEvidence.hits.some((hit) => hit.path === "src/calls.ts"));
    assert.equal(callersEvidence.hits.some((hit) => hit.path === "notes/ignored-caller.ts"), false);
  } finally {
    await fixture.cleanup();
  }
});
