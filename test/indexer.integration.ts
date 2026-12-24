import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { withIndexLock } from "../src/coordination.ts";
import {
  createLocalShell,
  makeEngine,
  resolvePackagedBinary,
  type Engine,
  type RunResult,
} from "../src/engine.ts";
import { ensureIndex, IndexBlockedError, IndexBuildError, IndexStaleError, type Generation } from "../src/indexer.ts";
import { inspect } from "../src/inspect.ts";
import type { Project } from "../src/project.ts";
import { compileScope } from "../src/scope.ts";
import { loadSettings } from "../src/settings.ts";
import { createTestFixture, initGitRepo, writeCallerCalleePair, writeFixtureFile, type TestFixture } from "./support.ts";

const sharedModelCache = await mkdtemp(join(tmpdir(), "pi-zvec-grep-indexer-model-cache-"));
const agentDir = await mkdtemp(join(tmpdir(), "pi-zvec-grep-indexer-agent-"));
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function git(root: string, args: readonly string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Indexer Test", "-c", "user.email=indexer@example.test", ...args],
    { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}

interface RecordingEngine {
  readonly engine: Engine;
  readonly calls: { root: string; argv: readonly string[] }[];
  readonly progress: string[];
}

interface InterceptContext {
  root: string;
  argv: readonly string[];
  signal: AbortSignal;
  progress?: (line: string) => void;
  next: () => Promise<RunResult>;
}

function makeRecordingEngine(
  fixture: TestFixture,
  intercept?: (context: InterceptContext) => Promise<RunResult>,
): RecordingEngine {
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
        const progressSink = (line: string): void => {
          progress.push(line);
          onProgress?.(line);
        };
        const next = () => inner.run(root, argv, runSignal, intent, progressSink);
        if (intercept) {
          return await intercept({ root, argv, signal: runSignal, progress: progressSink, next });
        }
        return await next();
      },
    },
  };
}

async function projectFor(root: string, isGitCheckout: boolean): Promise<Project> {
  const physical = await realpath(root);
  return { root: physical, cwd: physical, isGitCheckout };
}

async function query(engine: Engine, root: string, argv: readonly string[]): Promise<string> {
  const result = await engine.run(root, argv, signal(), "non-model");
  assert.equal(result.exitCode, 0, `${argv.join(" ")} failed: ${result.output}\n${result.stderr}`);
  return result.output;
}

async function fts(engine: Engine, root: string, token: string): Promise<string> {
  return query(engine, root, ["--fts", token, "--mode", "direct", "--refresh", "off", "--preview", "none", "--color", "never"]);
}

async function callers(engine: Engine, root: string, symbol: string): Promise<string> {
  return query(engine, root, ["--callers", symbol, "--mode", "direct", "--color", "never"]);
}

async function callees(engine: Engine, root: string, symbol: string): Promise<string> {
  return query(engine, root, ["--callees", symbol, "--mode", "direct", "--color", "never"]);
}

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
    return {
      type: "file",
      mode: info.mode & 0o777,
      bytes: createHash("sha256").update(readFileSync(path)).digest("hex"),
    };
  }
  return { type: "other" };
}

function snapshotIndexData(root: string): unknown {
  return {
    manifest: snapshotTree(join(root, ".zvec-grep", "manifest.json")),
    index: snapshotTree(join(root, ".zvec-grep", "index")),
  };
}

function scopeArtifacts(root: string): string[] {
  try {
    return readdirSync(join(root, ".zvec-grep", "pi-zg")).filter((name) => name.startsWith("scope-")).sort();
  } catch {
    return [];
  }
}

function manifestOf(root: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(root, ".zvec-grep", "manifest.json"), "utf8")) as Record<string, unknown>;
}

function manifestGraph(manifest: Record<string, unknown>): boolean {
  const index = manifest.index as { descriptor?: { graphIndexing?: boolean } } | undefined;
  return index?.descriptor?.graphIndexing === true;
}

function manifestModel(manifest: Record<string, unknown>): string {
  const index = manifest.index as {
    descriptor?: { defaultEmbeddingModel?: { model?: { provider?: string; name?: string } } };
  };
  const model = index.descriptor?.defaultEmbeddingModel?.model;
  return `${model?.provider ?? ""}/${model?.name ?? ""}`;
}

async function waitFor(Predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (Predicate()) return;
    await delay(20);
  }
  throw new Error("timed out waiting for condition");
}

test("real engine initial build, reuse, edit/rename/delete refresh, forced refresh and concurrent lock", async () => {
  const fixture = await createTestFixture("pi-zv-indexer-flow-");
  try {
    const root = fixture.root;
    initGitRepo(root);
    await writeFixtureFile(root, ".gitignore", "notes/\n");
    await writeCallerCalleePair(root, { marker: "zqindexflowcalls" });
    await writeFixtureFile(root, "notes/ignored-caller.ts", "export const ignored = 1;\n");
    await writeFixtureFile(root, "docs/public.md", "zqindexflowdoc\n");
    await writeFixtureFile(root, "notes/keep.md", "zqindexflowkeep\n");
    const project = await projectFor(root, true);
    const settings = await loadSettings(project);
    const scope = await compileScope(root);

    const first = makeRecordingEngine(fixture);
    const second = makeRecordingEngine(fixture);
    const [created, concurrent] = await Promise.all([
      ensureIndex(first.engine, project, settings, scope, "auto", signal(), () => {}),
      ensureIndex(second.engine, project, settings, scope, "auto", signal(), () => {}),
    ]);
    const indexCalls = [...first.calls, ...second.calls].filter((call) => call.argv[0] === "--index");
    assert.equal(indexCalls.length, 1, "concurrent first use must build once");
    assert.ok(indexCalls[0]!.argv.includes("--graph"));
    assert.ok(!indexCalls[0]!.argv.includes("--rebuild"));
    assert.ok(!indexCalls[0]!.argv.includes("--embedding"));
    assert.ok(!indexCalls[0]!.argv.includes("--ignore-file"));
    assert.deepEqual(created, concurrent);
    assert.equal(created.root, project.root);
    assert.equal(created.model, "local/potion-code-16m-v2");
    assert.equal(created.graph, true);
    assert.equal(created.scopeFingerprint, scope.fingerprint);
    const manifest = manifestOf(root);
    assert.equal(manifestGraph(manifest), true);
    assert.equal(manifestModel(manifest), "local/potion-code-16m-v2");
    const scan = manifest.scan as { ignore_files: unknown[]; nested_git: boolean };
    assert.deepEqual(scan.ignore_files, []);
    assert.equal(scan.nested_git, true);
    const inspected = await inspect(first.engine, scope, signal());
    assert.equal(inspected.kind, "compatible-local");
    if (inspected.kind === "compatible-local") {
      assert.equal(inspected.scanIdentity, created.scanIdentity);
    }

    const reopened = makeRecordingEngine(fixture);
    const callSites = await callers(reopened.engine, root, "calleeFn");
    assert.match(callSites, /src\/calls\.ts/);
    assert.doesNotMatch(callSites, /notes\/ignored-caller\.ts/);
    const outgoing = await callees(reopened.engine, root, "callerFn");
    assert.match(outgoing, /src\/calls\.ts/);

    const manifestBefore = await readFile(join(root, ".zvec-grep", "manifest.json"));
    const indexBefore = snapshotTree(join(root, ".zvec-grep", "index"));
    const exclude = await readFile(join(root, ".git", "info", "exclude"), "utf8");
    assert.equal((exclude.match(/\/\.zvec-grep\//g) ?? []).length, 1);
    const reuse = makeRecordingEngine(fixture);
    const reused = await ensureIndex(reuse.engine, project, settings, scope, "auto", signal(), () => {});
    assert.deepEqual(reused, created);
    assert.equal(reuse.calls.length, 1);
    assert.equal(reuse.calls[0]!.argv[0], "--status");
    assert.deepEqual(await readFile(join(root, ".zvec-grep", "manifest.json")), manifestBefore);
    assert.deepEqual(snapshotTree(join(root, ".zvec-grep", "index")), indexBefore);
    assert.equal(
      await readFile(join(root, ".git", "info", "exclude"), "utf8"),
      exclude,
      "repeat use must not duplicate the exclude entry",
    );
    assert.equal(await readFile(join(root, ".gitignore"), "utf8"), "notes/\n");

    const editedMarker = "zqindexflowedited";
    await writeFixtureFile(root, "docs/public.md", `${editedMarker}\n`);
    const edited = makeRecordingEngine(fixture);
    const editedGeneration = await ensureIndex(edited.engine, project, settings, scope, "auto", signal(), () => {});
    const editIndex = edited.calls.filter((call) => call.argv[0] === "--index");
    assert.equal(editIndex.length, 1);
    assert.ok(!editIndex[0]!.argv.includes("--rebuild"));
    const editedManifest = manifestOf(root);
    assert.equal(editedManifest.storageGeneration, manifest.storageGeneration);
    assert.equal(editedGeneration.scopeFingerprint, scope.fingerprint);
    assert.match(await fts(edited.engine, root, editedMarker), /docs\/public\.md/);

    const renamedMarker = "zqindexflowrenamed";
    await rename(join(root, "docs/public.md"), join(root, "docs/renamed.md"));
    await writeFixtureFile(root, "docs/renamed.md", `${renamedMarker}\n`);
    const renamed = makeRecordingEngine(fixture);
    await ensureIndex(renamed.engine, project, settings, scope, "auto", signal(), () => {});
    assert.match(await fts(renamed.engine, root, renamedMarker), /docs\/renamed\.md/);
    assert.doesNotMatch(await fts(renamed.engine, root, editedMarker), /docs\/public\.md/);

    await rm(join(root, "docs/renamed.md"));
    const deleted = makeRecordingEngine(fixture);
    await ensureIndex(deleted.engine, project, settings, scope, "auto", signal(), () => {});
    assert.doesNotMatch(await fts(deleted.engine, root, renamedMarker), /docs\/renamed\.md/);

    const forced = makeRecordingEngine(fixture);
    const forcedGeneration = await ensureIndex(forced.engine, project, settings, scope, "refresh", signal(), () => {});
    assert.equal(forced.calls.length, 1);
    assert.equal(forced.calls[0]!.argv[0], "--index");
    assert.ok(!forced.calls[0]!.argv.includes("--rebuild"));
    assert.equal(forcedGeneration.scopeFingerprint, scope.fingerprint);
    assert.equal(forcedGeneration.graph, true);
  } finally {
    await fixture.cleanup();
  }
});

test("checkout refresh, git status clean, read-only metadata notice and lock identity across rebuild", async () => {
  const fixture = await createTestFixture("pi-zv-indexer-git-");
  try {
    const root = fixture.root;
    initGitRepo(root);
    await writeFile(join(root, ".git", "info", "exclude"), "custom.ignore\n");
    await writeFixtureFile(root, ".gitignore", "notes/\n");
    await writeFixtureFile(root, "src/state.ts", "export const stateMarker = 'zqbranchmain';\n");
    await writeFixtureFile(root, "notes/keep.md", "ignored\n");
    const mainBranch = git(root, ["symbolic-ref", "--short", "HEAD"]).trim();
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "main baseline"]);
    assert.equal(git(root, ["status", "--short"]).trim(), "");
    const project = await projectFor(root, true);
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    const recorder = makeRecordingEngine(fixture);
    const generation = await ensureIndex(recorder.engine, project, settings, scope, "auto", signal(), () => {});
    assert.equal(git(root, ["status", "--short"]).trim(), "");
    const excludeAfter = await readFile(join(root, ".git", "info", "exclude"), "utf8");
    assert.ok(excludeAfter.startsWith("custom.ignore\n"));
    assert.equal((excludeAfter.match(/\/\.zvec-grep\//g) ?? []).length, 1);
    assert.equal(await readFile(join(root, ".gitignore"), "utf8"), "notes/\n");
    assert.match(await fts(recorder.engine, root, "zqbranchmain"), /src\/state\.ts/);

    const lockPath = join(root, ".zvec-grep", "pi-zg", "index-lock.sqlite");
    const lockBefore = statSync(lockPath);
    recorder.calls.length = 0;
    const rebuilt = await ensureIndex(recorder.engine, project, settings, scope, "rebuild", signal(), () => {});
    assert.equal(recorder.calls.length, 1);
    assert.ok(recorder.calls[0]!.argv.includes("--rebuild"));
    const lockAfter = statSync(lockPath);
    assert.equal(lockAfter.ino, lockBefore.ino);
    assert.equal(lockAfter.dev, lockBefore.dev);
    assert.equal(rebuilt.root, generation.root);

    git(root, ["checkout", "-q", "-b", "other"]);
    await writeFixtureFile(root, "src/state.ts", "export const stateMarker = 'zqbranchother';\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "other branch"]);
    const onOther = makeRecordingEngine(fixture);
    await ensureIndex(onOther.engine, project, settings, scope, "auto", signal(), () => {});
    assert.match(await fts(onOther.engine, root, "zqbranchother"), /src\/state\.ts/);
    assert.doesNotMatch(await fts(onOther.engine, root, "zqbranchmain"), /src\/state\.ts/);

    git(root, ["checkout", "-q", mainBranch]);
    const onMain = makeRecordingEngine(fixture);
    await ensureIndex(onMain.engine, project, settings, scope, "auto", signal(), () => {});
    assert.match(await fts(onMain.engine, root, "zqbranchmain"), /src\/state\.ts/);
    assert.doesNotMatch(await fts(onMain.engine, root, "zqbranchother"), /src\/state\.ts/);
  } finally {
    await fixture.cleanup();
  }

  const readOnlyFixture = await createTestFixture("pi-zv-indexer-readonly-");
  try {
    const root = readOnlyFixture.root;
    initGitRepo(root);
    await writeFixtureFile(root, ".gitignore", "notes/\n");
    await writeFixtureFile(root, "src/main.ts", "export const readOnlyMarker = 'zqreadonlygit';\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-m", "baseline"]);
    const excludePath = join(root, ".git", "info", "exclude");
    const excludeBefore = await readFile(excludePath, "utf8");
    const { chmod } = await import("node:fs/promises");
    await chmod(excludePath, 0o444);
    try {
      const project = await projectFor(root, true);
      const settings = await loadSettings(project);
      const scope = await compileScope(root);
      const recorder = makeRecordingEngine(readOnlyFixture);
      const progress: string[] = [];
      const generation = await ensureIndex(recorder.engine, project, settings, scope, "auto", signal(), (line) => progress.push(line));
      assert.equal(generation.root, project.root);
      assert.ok(progress.some((line) => /info\/exclude|read-only/i.test(line)), progress.join("\n"));
      assert.equal(await readFile(excludePath, "utf8"), excludeBefore);
      assert.equal(await readFile(join(root, ".gitignore"), "utf8"), "notes/\n");
      assert.equal(git(root, ["status", "--short"]).trim(), "?? .zvec-grep/");
    } finally {
      await chmod(excludePath, 0o600);
    }
  } finally {
    await readOnlyFixture.cleanup();
  }
});

test("migration of a legacy custom-scan local index resets scan rules with --reset-paths and enables graph", async () => {
  const fixture = await createTestFixture("pi-zv-indexer-migrate-");
  try {
    const root = fixture.root;
    initGitRepo(root);
    await writeFixtureFile(root, ".gitignore", "notes/\n");
    await writeFixtureFile(root, "src/ordinary.ts", "export const ordinaryMarker = 'zqmigrateordinary';\n");
    await writeFixtureFile(root, "notes/private.md", "zqmigrateprivate\n");
    await writeFixtureFile(root, ".zvec-grep/pi-zg/legacy.ignore", "src/ordinary.ts\n");
    await writeCallerCalleePair(root, { marker: "zqmigratecalls", excludedCallerFile: "notes/ignored-caller.ts" });
    const project = await projectFor(root, true);
    const settings = await loadSettings(project);
    const scope = await compileScope(root);

    const raw = makeRecordingEngine(fixture);
    const rawResult = await raw.engine.run(
      root,
      [
        "--index",
        root,
        "--ignore-file",
        join(root, ".zvec-grep", "pi-zg", "legacy.ignore"),
        "--nested-git=false",
        "--graph",
        "--mode",
        "direct",
        "--color",
        "never",
        "--embedding",
        "local/potion-code-16m-v2",
      ],
      signal(),
      "model",
    );
    assert.equal(rawResult.exitCode, 0, `${rawResult.output}\n${rawResult.stderr}`);
    const legacyManifest = manifestOf(root);
    const legacyScan = legacyManifest.scan as { ignore_files: unknown[]; nested_git: boolean };
    assert.equal(legacyScan.ignore_files.length, 1);
    assert.equal(legacyScan.nested_git, false);
    assert.doesNotMatch(await fts(raw.engine, root, "zqmigrateordinary"), /src\/ordinary\.ts/);

    const migratedRecorder = makeRecordingEngine(fixture);
    const progress: string[] = [];
    const generation = await ensureIndex(
      migratedRecorder.engine,
      project,
      settings,
      scope,
      "auto",
      signal(),
      (line) => progress.push(line),
    );
    const indexCalls = migratedRecorder.calls.filter((call) => call.argv[0] === "--index");
    assert.equal(indexCalls.length, 1);
    assert.ok(!indexCalls[0]!.argv.includes("--rebuild"));
    assert.ok(indexCalls[0]!.argv.includes("--reset-paths"));
    assert.ok(!indexCalls[0]!.argv.includes("--ignore-file"));
    assert.ok(progress.some((line) => /coverage/i.test(line)), progress.join("\n"));
    const migrated = manifestOf(root);
    const migratedScan = migrated.scan as { ignore_files: unknown[]; nested_git: boolean };
    assert.deepEqual(migratedScan.ignore_files, []);
    assert.equal(migratedScan.nested_git, true);
    assert.equal(manifestGraph(migrated), true);
    assert.equal(manifestModel(migrated), "local/potion-code-16m-v2");
    assert.equal(generation.model, "local/potion-code-16m-v2");
    assert.equal(generation.scopeFingerprint, scope.fingerprint);

    assert.match(await fts(migratedRecorder.engine, root, "zqmigrateordinary"), /src\/ordinary\.ts/);
    assert.doesNotMatch(await fts(migratedRecorder.engine, root, "zqmigrateprivate"), /notes\/private\.md/);
    assert.match(await callers(migratedRecorder.engine, root, "calleeFn"), /src\/calls\.ts/);
    assert.doesNotMatch(await callers(migratedRecorder.engine, root, "calleeFn"), /notes\/ignored-caller\.ts/);
  } finally {
    await fixture.cleanup();
  }
});

test("pending changes block stale results on cancellation and failed upgrade; concurrent revocation never returns stale results", async () => {
  const cancelFixture = await createTestFixture("pi-zv-indexer-cancel-");
  try {
    const root = cancelFixture.root;
    await writeFixtureFile(root, "src/a.ts", "export const marker = 'zqcancelfirst';\n");
    const project = await projectFor(root, false);
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    const initial = makeRecordingEngine(cancelFixture);
    await ensureIndex(initial.engine, project, settings, scope, "auto", signal(), () => {});
    await writeFixtureFile(root, "src/a.ts", "export const marker = 'zqcancelsecond';\n");
    const controller = new AbortController();
    const cancelling = makeRecordingEngine(cancelFixture, async ({ argv, next }) => {
      if (argv[0] === "--index") controller.abort();
      return await next();
    });
    await assert.rejects(
      () => ensureIndex(cancelling.engine, project, settings, scope, "auto", controller.signal, () => {}),
      /cancelled/i,
    );
    const retry = makeRecordingEngine(cancelFixture);
    await ensureIndex(retry.engine, project, settings, scope, "auto", signal(), () => {});
    assert.match(await fts(retry.engine, root, "zqcancelsecond"), /src\/a\.ts/);
    assert.doesNotMatch(await fts(retry.engine, root, "zqcancelfirst"), /src\/a\.ts/);
  } finally {
    await cancelFixture.cleanup();
  }

  const upgradeFixture = await createTestFixture("pi-zv-indexer-upgrade-");
  try {
    const root = upgradeFixture.root;
    await writeFixtureFile(root, "src/a.ts", "export const marker = 'zqupgrade';\n");
    const project = await projectFor(root, false);
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    const raw = makeRecordingEngine(upgradeFixture);
    const rawResult = await raw.engine.run(
      root,
      ["--index", root, "--mode", "direct", "--color", "never", "--embedding", "local/potion-code-16m-v2"],
      signal(),
      "model",
    );
    assert.equal(rawResult.exitCode, 0, rawResult.output);
    assert.equal(manifestGraph(manifestOf(root)), false);
    const beforeManifest = await readFile(join(root, ".zvec-grep", "manifest.json"));
    const failing = makeRecordingEngine(upgradeFixture, async ({ argv, next }) => {
      if (argv.includes("--rebuild")) {
        return { exitCode: 1, output: "failed files\n", stderr: "simulated upgrade failure\n", truncated: false };
      }
      return await next();
    });
    await assert.rejects(
      () => ensureIndex(failing.engine, project, settings, scope, "auto", signal(), () => {}),
      (error: unknown) => error instanceof IndexBuildError && error.code === "ZG_INDEX_FAILED",
    );
    assert.deepEqual(await readFile(join(root, ".zvec-grep", "manifest.json")), beforeManifest);
    const recovered = makeRecordingEngine(upgradeFixture);
    const generation = await ensureIndex(recovered.engine, project, settings, scope, "auto", signal(), () => {});
    assert.equal(generation.graph, true);
    assert.equal(manifestGraph(manifestOf(root)), true);
  } finally {
    await upgradeFixture.cleanup();
  }
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function writeShellWrapper(path: string, lines: readonly string[]): Promise<string> {
  await writeFile(path, `#!/bin/bash\n${lines.join("\n")}\nexec /bin/bash "$@"\n`, { mode: 0o755 });
  await chmod(path, 0o755);
  return path;
}

async function writeCompatibleLocalIndex(root: string, graph: boolean): Promise<void> {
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
      nested_git: false,
    },
    indexVersion: 2,
    storageGeneration: "11111111-1111-4111-8111-111111111111",
    createdTime: 1,
    updatedTime: 2,
    index: {
      state: "enabled",
      descriptor: {
        defaultEmbeddingModel: {
          model: { provider: "local", name: "potion-code-16m-v2", contentKinds: ["code", "text"], maxBatchSize: 16 },
          dimension: 256,
          metric: "cosine",
          maxInputTokens: 512,
          maxImageBytes: null,
        },
        embeddingRoutes: {},
        embeddingConfigs: { "local/potion-code-16m-v2": {} },
        graphIndexing: graph,
      },
    },
  };
  await mkdir(join(root, ".zvec-grep", "index"), { recursive: true });
  await writeFile(join(root, ".zvec-grep", "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function withRecordingServer<T>(action: (endpoint: string, requests: string[]) => Promise<T>): Promise<T> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(`${request.method ?? "GET"} ${request.url ?? "/"}`);
    response.statusCode = 200;
    response.setHeader("content-type", "application/json");
    response.end("{}");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  try {
    return await action(`http://127.0.0.1:${address.port}/v1/embeddings`, requests);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

test("configured shell remote defaults block first build, refresh and migration with zero requests and no mutation", async () => {
  const remoteKeys = [
    "HOME",
    "ZVEC_GREP_EMBEDDING",
    "ZVEC_GREP_ENDPOINT",
    "ZVEC_GREP_API_KEY",
    "DASHSCOPE_API_KEY",
    "QWEN_API_KEY",
  ] as const;
  const saved = new Map<string, string | undefined>();
  for (const key of remoteKeys) saved.set(key, process.env[key]);
  const hostBase = await mkdtemp(join(tmpdir(), "pi-zv-localonly-host-"));
  process.env.HOME = hostBase;
  for (const key of remoteKeys.slice(1)) delete process.env[key];

  type ShellVariant = "wrapper-env" | "prefix-config";
  const makeRemoteShell = async (
    variant: ShellVariant,
    endpoint: string,
    fixture: TestFixture,
  ) => {
    const shellHome = join(fixture.workDir, `shell-home-${variant}`);
    if (variant === "prefix-config") {
      await mkdir(join(shellHome, ".zvec-grep"), { recursive: true });
      await writeFile(
        join(shellHome, ".zvec-grep", "config.json"),
        JSON.stringify({
          version: 1,
          defaults: { embedding: "qwen/text-embedding-v4" },
          providers: { qwen: { apiKey: "fake-indexer-config-secret" } },
          models: { "qwen/text-embedding-v4": { endpoint } },
        }),
      );
      return createLocalShell({
        commandPrefix: [
          `unset ZVEC_GREP_EMBEDDING ZVEC_GREP_ENDPOINT ZVEC_GREP_API_KEY DASHSCOPE_API_KEY QWEN_API_KEY`,
          `export HOME=${shellQuote(shellHome)}`,
          `export DEV_SANDBOX=0`,
          `export ZVEC_GREP_HOME=${shellQuote(fixture.stateDir)}`,
          `export ZVEC_GREP_MODEL_CACHE=${shellQuote(fixture.modelCache)}`,
        ].join("\n"),
      });
    }
    await mkdir(shellHome, { recursive: true });
    const wrapper = await writeShellWrapper(join(fixture.workDir, "remote-shell.sh"), [
      `export HOME=${shellQuote(shellHome)}`,
      `export DEV_SANDBOX=0`,
      `export ZVEC_GREP_HOME=${shellQuote(fixture.stateDir)}`,
      `export ZVEC_GREP_MODEL_CACHE=${shellQuote(fixture.modelCache)}`,
      `export ZVEC_GREP_EMBEDDING='qwen/text-embedding-v4'`,
      `export ZVEC_GREP_ENDPOINT=${shellQuote(endpoint)}`,
      `export ZVEC_GREP_API_KEY='fake-indexer-wrapper-secret'`,
    ]);
    return createLocalShell({ shellPath: wrapper });
  };

  try {
    await withRecordingServer(async (endpoint, requests) => {
      for (const variant of ["wrapper-env", "prefix-config"] as const) {
        // First build on an absent workspace.
        {
          const fixture = await createTestFixture(`pi-zv-localonly-first-${variant}-`);
          try {
            initGitRepo(fixture.root);
            await writeFixtureFile(fixture.root, "src/example.ts", "export const marker = 1;\n");
            const project = await projectFor(fixture.root, true);
            const settings = await loadSettings(project);
            const scope = await compileScope(fixture.root);
            const shell = await makeRemoteShell(variant, endpoint, fixture);
            const inner = makeEngine(shell, resolvePackagedBinary());
            const calls: string[][] = [];
            const engine: Engine = {
              shell,
              async run(root, argv, runSignal, intent, progress) {
                calls.push([...argv]);
                return await inner.run(root, argv, runSignal, intent, progress);
              },
            };
            const before = snapshotTree(fixture.root);
            await assert.rejects(
              () => ensureIndex(engine, project, settings, scope, "auto", signal(), () => {}),
              (error: unknown) =>
                error instanceof IndexBlockedError &&
                error.code === "ZG_INDEX_BLOCKED" &&
                /remote|unknown|local-only/i.test(error.message) &&
                !/fake-indexer-(?:wrapper|config)-secret/.test(error.message),
            );
            assert.equal(calls.length, 0, variant);
            assert.equal(requests.length, 0, variant);
            assert.deepEqual(snapshotTree(fixture.root), before, variant);
          } finally {
            await fixture.cleanup();
          }
        }
        // Refresh of an existing compatible local index.
        {
          const fixture = await createTestFixture(`pi-zv-localonly-refresh-${variant}-`);
          try {
            initGitRepo(fixture.root);
            await writeFixtureFile(fixture.root, "src/example.ts", "export const marker = 1;\n");
            await writeCompatibleLocalIndex(fixture.root, true);
            const project = await projectFor(fixture.root, true);
            const settings = await loadSettings(project);
            const scope = await compileScope(fixture.root);
            const shell = await makeRemoteShell(variant, endpoint, fixture);
            const inner = makeEngine(shell, resolvePackagedBinary());
            const calls: string[][] = [];
            const engine: Engine = {
              shell,
              async run(root, argv, runSignal, intent, progress) {
                calls.push([...argv]);
                return await inner.run(root, argv, runSignal, intent, progress);
              },
            };
            const before = snapshotTree(fixture.root);
            await assert.rejects(
              () => ensureIndex(engine, project, settings, scope, "refresh", signal(), () => {}),
              (error: unknown) => error instanceof IndexBlockedError && error.code === "ZG_INDEX_BLOCKED",
            );
            assert.equal(calls.length, 0, variant);
            assert.equal(requests.length, 0, variant);
            assert.deepEqual(snapshotTree(fixture.root), before, variant);
          } finally {
            await fixture.cleanup();
          }
        }
        // Migration/rebuild trigger of a user-created local index.
        {
          const fixture = await createTestFixture(`pi-zv-localonly-migrate-${variant}-`);
          try {
            initGitRepo(fixture.root);
            await writeFixtureFile(fixture.root, "src/example.ts", "export const marker = 1;\n");
            await writeCompatibleLocalIndex(fixture.root, false);
            const project = await projectFor(fixture.root, true);
            const settings = await loadSettings(project);
            const scope = await compileScope(fixture.root);
            const shell = await makeRemoteShell(variant, endpoint, fixture);
            const inner = makeEngine(shell, resolvePackagedBinary());
            const calls: string[][] = [];
            const engine: Engine = {
              shell,
              async run(root, argv, runSignal, intent, progress) {
                calls.push([...argv]);
                return await inner.run(root, argv, runSignal, intent, progress);
              },
            };
            const before = snapshotTree(fixture.root);
            await assert.rejects(
              () => ensureIndex(engine, project, settings, scope, "auto", signal(), () => {}),
              (error: unknown) => error instanceof IndexBlockedError && error.code === "ZG_INDEX_BLOCKED",
            );
            assert.equal(calls.length, 0, variant);
            assert.equal(requests.length, 0, variant);
            assert.deepEqual(snapshotTree(fixture.root), before, variant);
          } finally {
            await fixture.cleanup();
          }
        }
      }
    });
  } finally {
    for (const key of remoteKeys) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(hostBase, { recursive: true, force: true });
  }
});

test("real incremental refresh follows ordinary ignore membership changes and keeps storage generation", async () => {
  const fixture = await createTestFixture("pi-zv-indexer-ignore-refresh-");
  try {
    const root = fixture.root;
    initGitRepo(root);
    await writeFixtureFile(root, ".gitignore", "");
    await writeFixtureFile(root, "src/keep.ts", "export const keepMarker = \"zqignorekeep\";\n");
    await writeFixtureFile(root, "notes/hidden.ts", "export const hiddenMarker = \"zqignorehidden\";\n");
    const project = await projectFor(root, true);
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    const initial = makeRecordingEngine(fixture);
    const generation = await ensureIndex(initial.engine, project, settings, scope, "auto", signal(), () => {});
    const manifestBefore = manifestOf(root);
    assert.equal(generation.storageGeneration, manifestBefore.storageGeneration);
    assert.match(await fts(initial.engine, root, "zqignorehidden"), /notes\/hidden\.ts/);
    assert.match(await fts(initial.engine, root, "zqignorekeep"), /src\/keep\.ts/);

    await writeFixtureFile(root, ".gitignore", "notes/\n");
    const refresh = makeRecordingEngine(fixture);
    const refreshed = await ensureIndex(refresh.engine, project, settings, scope, "auto", signal(), () => {});
    const indexCalls = refresh.calls.filter((call) => call.argv[0] === "--index");
    assert.equal(indexCalls.length, 1);
    assert.ok(!indexCalls[0]!.argv.includes("--rebuild"), "ignore-only membership change must refresh incrementally");
    const manifestAfter = manifestOf(root);
    assert.equal(manifestAfter.storageGeneration, manifestBefore.storageGeneration);
    assert.equal(refreshed.storageGeneration, generation.storageGeneration);
    assert.doesNotMatch(await fts(refresh.engine, root, "zqignorehidden"), /notes\/hidden\.ts/);
    assert.match(await fts(refresh.engine, root, "zqignorekeep"), /src\/keep\.ts/);
  } finally {
    await fixture.cleanup();
  }
});

test("real engine cancellation during native indexing leaves a verified pending build that ensureIndex recovers", async () => {
  const fixture = await createTestFixture("pi-zv-indexer-cancel-native-");
  try {
    const root = fixture.root;
    for (let index = 0; index < 150; index += 1) {
      await writeFixtureFile(
        root,
        `src/file${index}.ts`,
        `export const marker${index} = "zqnativecancel${index}";\nexport function fn${index}(): number { return ${index}; }\n`,
      );
    }
    await writeFixtureFile(root, "src/keep.ts", "export const keepMarker = \"zqnativerecover\";\n");
    const project = await projectFor(root, false);
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    const controller = new AbortController();
    let sawPendingTemp = false;
    const poll = setInterval(() => {
      if (!sawPendingTemp && existsSync(join(root, ".zvec-grep", "temp", "build.json"))) {
        sawPendingTemp = true;
        controller.abort();
      }
    }, 1);
    const interrupting = makeRecordingEngine(fixture);
    try {
      await assert.rejects(
        () => ensureIndex(interrupting.engine, project, settings, scope, "auto", controller.signal, () => {}),
        (error: unknown) => error instanceof Error && /cancelled/i.test(error.message),
      );
    } finally {
      clearInterval(poll);
    }
    assert.equal(sawPendingTemp, true, "cancellation must happen during the native indexing command");
    assert.equal(existsSync(join(root, ".zvec-grep", "temp", "build.json")), true);
    assert.equal(existsSync(join(root, ".zvec-grep", "manifest.json")), false);

    const recovery = makeRecordingEngine(fixture);
    const generation = await ensureIndex(recovery.engine, project, settings, scope, "auto", signal(), () => {});
    assert.equal(recovery.calls.filter((call) => call.argv[0] === "--index").length, 1);
    assert.equal(existsSync(join(root, ".zvec-grep", "temp")), false);
    assert.equal(existsSync(join(root, ".zvec-grep", "manifest.json")), true);
    assert.equal(generation.storageGeneration, manifestOf(root).storageGeneration);
    assert.match(await fts(recovery.engine, root, "zqnativerecover"), /src\/keep\.ts/);
  } finally {
    await fixture.cleanup();
  }
});

test("delayed second agent joins an active real build without duplicate builds", async () => {
  const fixture = await createTestFixture("pi-zv-indexer-delayed-");
  try {
    const root = fixture.root;
    for (let index = 0; index < 120; index += 1) {
      await writeFixtureFile(
        root,
        `src/file${index}.ts`,
        `export const marker${index} = "zqdelayed${index}";\nexport function fn${index}(): number { return ${index}; }\n`,
      );
    }
    await writeFixtureFile(root, "src/keep.ts", "export const keepMarker = \"zqdelayedrecover\";\n");
    const project = await projectFor(root, false);
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    const first = makeRecordingEngine(fixture);
    const firstPending = ensureIndex(first.engine, project, settings, scope, "auto", signal(), () => {});
    await waitFor(() => existsSync(join(root, ".zvec-grep", "temp", "build.json")));
    assert.equal(existsSync(join(root, ".zvec-grep", "manifest.json")), false);
    const second = makeRecordingEngine(fixture);
    const secondPending = ensureIndex(second.engine, project, settings, scope, "auto", signal(), () => {});
    const [firstGeneration, secondGeneration] = await Promise.all([firstPending, secondPending]);
    assert.deepEqual(secondGeneration, firstGeneration);
    assert.equal(
      [...first.calls, ...second.calls].filter((call) => call.argv[0] === "--index").length,
      1,
      "a delayed agent joining the transitional build must not start another build",
    );
    assert.equal(second.calls.filter((call) => call.argv[0] === "--index").length, 0);
    assert.equal(existsSync(join(root, ".zvec-grep", "temp")), false);
    assert.match(await fts(second.engine, root, "zqdelayedrecover"), /src\/keep\.ts/);
  } finally {
    await fixture.cleanup();
  }
});
