import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import test, { after } from "node:test";
import { withIndexLock } from "../src/coordination.ts";
import {
  createLocalShell,
  EngineCancelledError,
  EngineProtocolError,
  type Engine,
  type RunResult,
  type Shell,
} from "../src/engine.ts";
import {
  ensureIndex,
  gitExcludeScript,
  IndexBlockedError,
  IndexBuildError,
  IndexStaleError,
  trustedIndexNotice,
  type Generation,
} from "../src/indexer.ts";
import { query } from "../src/query.ts";
import type { Project } from "../src/project.ts";
import { cleanup, StorageError } from "../src/storage.ts";
import { compileScope, type Scope } from "../src/scope.ts";
import { loadSettings, saveSettings, type Settings } from "../src/settings.ts";

interface StubCall {
  root: string;
  argv: string[];
}

interface StubOptions {
  statusState?: string;
  onStatus?: (root: string, argv: readonly string[]) => RunResult | Promise<RunResult>;
  onIndex?: (
    root: string,
    argv: readonly string[],
    progress?: (line: string) => void,
    runSignal?: AbortSignal,
  ) => RunResult | Promise<RunResult>;
  shell?: Shell;
}

let generationCounter = 0;

function nextGeneration(): string {
  generationCounter += 1;
  const hex = generationCounter.toString(16).padStart(12, "0");
  return `22222222-2222-4222-8222-${hex}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

async function withAgentDir<T>(action: () => Promise<T>): Promise<T> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-zg-indexer-agent-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await action();
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(agentDir, { recursive: true, force: true });
  }
}

async function withProject<T>(
  action: (project: Project, base: string) => Promise<T>,
  options: { git?: boolean; exclude?: string } = {},
): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-indexer-"));
  try {
    const root = join(base, "project");
    await mkdir(root, { recursive: true });
    if (options.git) {
      spawnSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
      await mkdir(join(root, ".git", "info"), { recursive: true });
      await writeFile(join(root, ".git", "info", "exclude"), options.exclude ?? "");
    }
    const physical = join(await import("node:fs/promises").then((fs) => fs.realpath(root)));
    const project: Project = { root: physical, cwd: physical, isGitCheckout: options.git === true };
    return await action(project, base);
  } finally {
    await makeWritable(base);
    await rm(base, { recursive: true, force: true });
  }
}

async function makeWritable(target: string): Promise<void> {
  try {
    await chmod(target, 0o700);
  } catch {
    return;
  }
  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = join(target, entry.name);
    if (entry.isDirectory()) await makeWritable(child);
    else if (entry.isFile()) {
      try {
        await chmod(child, 0o600);
      } catch {
        // Best effort cleanup only.
      }
    }
  }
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

function modelInfo(provider = "local", name = "potion-code-16m-v2"): Record<string, unknown> {
  return {
    provider,
    name,
    contentKinds: ["code", "text"],
    maxBatchSize: 16,
  };
}

function expectedScanForScope(_scope?: Scope): Record<string, unknown> {
  return {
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
  };
}

function legacyCustomScan(): Record<string, unknown> {
  return {
    globs: [],
    included_formats: [],
    excluded_formats: [],
    include_hidden: false,
    follow_symlinks: false,
    max_depth: null,
    max_file_size_bytes: null,
    use_default_ignores: true,
    ignore_files: [
      {
        location: "workspace",
        path: { components: [".zvec-grep", "pi-zg", "scope-legacy.ignore"] },
      },
    ],
    nested_git: false,
  };
}

function scanIdentity(scan: Record<string, unknown>): string {
  const normalized = {
    globs: scan.globs ?? [],
    includedFormats: scan.included_formats ?? [],
    excludedFormats: scan.excluded_formats ?? [],
    includeHidden: scan.include_hidden ?? false,
    followSymlinks: scan.follow_symlinks ?? false,
    maxDepth: scan.max_depth ?? null,
    maxFileSizeBytes: scan.max_file_size_bytes ?? null,
    useDefaultIgnores: scan.use_default_ignores ?? true,
    ignoreFiles: (scan.ignore_files as { location: string; path: unknown }[]).map((entry) => ({
      location: entry.location,
      path:
        typeof entry.path === "string"
          ? entry.path
          : (entry.path as { components: string[] }).components.join("/"),
    })),
    nestedGit: scan.nested_git ?? true,
  };
  return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function manifestFixture(options: {
  root: string;
  provider?: string;
  modelName?: string;
  graphIndexing?: boolean;
  scan?: Record<string, unknown>;
  storageGeneration?: string;
  updatedTime?: number;
}): Record<string, unknown> {
  const provider = options.provider ?? "local";
  const modelName = options.modelName ?? "potion-code-16m-v2";
  const modelRef = `${provider}/${modelName}`;
  return {
    sourceRoot: { recordedPath: options.root, recordedUsername: "tester" },
    scan:
      options.scan ?? {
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
    storageGeneration: options.storageGeneration ?? "11111111-1111-4111-8111-111111111111",
    createdTime: 1,
    updatedTime: options.updatedTime ?? 2,
    index: {
      state: "enabled",
      descriptor: {
        defaultEmbeddingModel: {
          model: modelInfo(provider, modelName),
          dimension: 256,
          metric: "cosine",
          maxInputTokens: 1024,
          maxImageBytes: null,
        },
        embeddingRoutes: {},
        embeddingConfigs: { [modelRef]: {} },
        graphIndexing: options.graphIndexing ?? true,
      },
    },
  };
}

async function writeManifest(root: string, manifest: Record<string, unknown>): Promise<void> {
  await mkdir(join(root, ".zvec-grep", "index"), { recursive: true });
  await writeFile(join(root, ".zvec-grep", "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

function argvValue(argv: readonly string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 ? argv[index + 1] : undefined;
}

function argvGraph(argv: readonly string[], fallback: boolean): boolean {
  if (argv.includes("--graph")) return true;
  if (argv.includes("--graph=false")) return false;
  return fallback;
}

async function applyIndexRun(root: string, argv: readonly string[], requestedModel?: string): Promise<void> {
  const manifestPath = join(root, ".zvec-grep", "manifest.json");
  let existing: Record<string, unknown> | undefined;
  if (existsSync(manifestPath)) {
    existing = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  }
  const existingIndex = existing?.index as { descriptor?: { graphIndexing?: boolean; defaultEmbeddingModel?: { model?: { name?: string } } } } | undefined;
  const rebuild = argv.includes("--rebuild");
  const resetPaths = argv.includes("--reset-paths");
  const ignoreFile = argvValue(argv, "--ignore-file");
  const configuredModel = requestedModel?.startsWith("local/") ? requestedModel.slice("local/".length) : requestedModel;
  const model =
    configuredModel ?? existingIndex?.descriptor?.defaultEmbeddingModel?.model?.name ?? "potion-code-16m-v2";
  const defaultNativeScan = expectedScanForScope();
  const scan =
    ignoreFile !== undefined
      ? {
          ...defaultNativeScan,
          ignore_files: [
            {
              location: "workspace",
              path: { components: relative(root, ignoreFile).split(sep).join("/").split("/") },
            },
          ],
          nested_git: !argv.includes("--nested-git=false"),
        }
      : resetPaths || !existing
        ? defaultNativeScan
        : (existing.scan as Record<string, unknown>);
  const graph = argvGraph(argv, existingIndex?.descriptor?.graphIndexing ?? false);
  const manifest = manifestFixture({
    root,
    modelName: model,
    graphIndexing: graph,
    scan,
    storageGeneration: rebuild || !existing ? nextGeneration() : ((existing?.storageGeneration as string) ?? nextGeneration()),
    updatedTime: ((existing?.updatedTime as number) ?? 2) + 1,
  });
  await rm(join(root, ".zvec-grep", "temp"), { recursive: true, force: true });
  await writeManifest(root, manifest);
}

function makeStubEngine(options: StubOptions = {}): { engine: Engine; calls: StubCall[] } {
  const calls: StubCall[] = [];
  return {
    calls,
    engine: {
      ...(options.shell ? { shell: options.shell } : {}),
      async run(root, argv, runSignal, intent, progress) {
        calls.push({ root, argv: [...argv] });
        if (runSignal.aborted) throw new EngineCancelledError();
        if (argv[0] === "--status") {
          if (options.onStatus) return await options.onStatus(root, argv);
          const state = options.statusState ?? "ready";
          const diagnostics = {
            state,
            info: {
              root,
              indexed: true,
              compatibility: { status: "compatible", version: 2 },
              index_policy: "enabled",
              home: join(root, ".zvec-grep"),
              index_path: join(root, ".zvec-grep", "index"),
              source: "index",
              workspace_index: null,
              status: {
                files_scanned: 1,
                files_stored: 1,
                files_indexed: 1,
                entities_indexed: 1,
                files_pending: state === "failed" ? 1 : 0,
                files_failed: state === "failed" ? 1 : 0,
                failed_files: [],
                files_added: state === "stale" ? 1 : 0,
                files_modified: 0,
                files_deleted: 0,
                files_unchanged: state === "ready" ? 1 : 0,
              },
              suggestion: null,
            },
          };
          return {
            exitCode: state === "ready" ? 0 : 1,
            output: "  Coverage    files\n",
            stderr: `Status diagnostics: ${JSON.stringify(diagnostics)}\n${state === "ready" ? "" : "Error: workspace index is not ready\n"}`,
            truncated: false,
          };
        }
        if (argv[0] === "--index") {
          if (options.onIndex) return await options.onIndex(root, argv, progress, runSignal);
          await applyIndexRun(root, argv, argvValue(argv, "--embedding"));
          return { exitCode: 0, output: "Workspace index\n", stderr: "", truncated: false };
        }
        throw new Error(`unexpected stub invocation: ${argv.join(" ")}`);
      },
    },
  };
}

const shellCacheBase = await mkdtemp(join(tmpdir(), "pi-zg-indexer-cache-base-"));
const disposableModelCache = join(shellCacheBase, "model-cache");
await mkdir(disposableModelCache, { recursive: true });
after(async () => {
  await rm(shellCacheBase, { recursive: true, force: true });
});

function localBashShell(): Shell {
  return {
    // Bind model-consuming runs to a disposable cache so unit tests never coordinate on a live cache.
    runtimeEnv: { ZVEC_GREP_MODEL_CACHE: disposableModelCache },
    async exec(command, cwd, options) {
      if (options.signal?.aborted) throw new Error("aborted");
      const result = spawnSync("/bin/bash", ["-c", command], { cwd, encoding: "utf8" });
      if (result.stdout) options.onData(Buffer.from(result.stdout));
      if (result.stderr) options.onData(Buffer.from(result.stderr));
      return { exitCode: result.status };
    },
  };
}

function defaultSettings(): Settings {
  return {
    embeddingModel: undefined,
    graph: true,
    defaultLimit: 5,
    defaultPreview: "none",
    warmMode: false,
  };
}

function statusRunResult(root: string, state = "ready"): RunResult {
  const diagnostics = {
    state,
    info: {
      root,
      indexed: true,
      compatibility: { status: "compatible", version: 2 },
      index_policy: "enabled",
      home: join(root, ".zvec-grep"),
      index_path: join(root, ".zvec-grep", "index"),
      source: "index",
      workspace_index: null,
      status: {
        files_scanned: 1,
        files_stored: 1,
        files_indexed: 1,
        entities_indexed: 1,
        files_pending: state === "failed" ? 1 : 0,
        files_failed: state === "failed" ? 1 : 0,
        failed_files: [],
        files_added: state === "stale" ? 1 : 0,
        files_modified: 0,
        files_deleted: 0,
        files_unchanged: state === "ready" ? 1 : 0,
      },
      suggestion: null,
    },
  };
  return {
    exitCode: state === "ready" ? 0 : 1,
    output: "  Coverage    files\n",
    stderr: `Status diagnostics: ${JSON.stringify(diagnostics)}\n${state === "ready" ? "" : "Error: workspace index is not ready\n"}`,
    truncated: false,
  };
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

async function writePendingBuild(
  root: string,
  options: { hadIndex: boolean; previousManifest?: string | null },
): Promise<void> {
  await mkdir(join(root, ".zvec-grep", "locks"), { recursive: true });
  await mkdir(join(root, ".zvec-grep", "temp", "new"), { recursive: true });
  await writeFile(
    join(root, ".zvec-grep", "temp", "build.json"),
    JSON.stringify({
      index_version: 2,
      generation: "66666666-6666-4666-8666-666666666666",
      previous_manifest: options.previousManifest ?? null,
      had_index: options.hadIndex,
      publishing: false,
    }),
  );
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

test("blocked remote, incompatible and unknown states reject before locking with zero writes", async () => {
  await withAgentDir(async () => {
    const cases: { name: string; seed: (root: string) => Promise<void> }[] = [
      {
        name: "remote",
        seed: async (root) => {
          await writeManifest(
            root,
            manifestFixture({ root, provider: "qwen", modelName: "text-embedding-v4" }),
          );
        },
      },
      {
        name: "incompatible",
        seed: async (root) => {
          const manifest = manifestFixture({ root });
          manifest.indexVersion = 3;
          await writeManifest(root, manifest);
        },
      },
      {
        name: "unknown",
        seed: async (root) => {
          await mkdir(join(root, ".zvec-grep", "index"), { recursive: true });
          await writeFile(join(root, ".zvec-grep", "index", "stray"), "not a manifest\n");
        },
      },
      {
        name: "unverified-temp",
        seed: async (root) => {
          await mkdir(join(root, ".zvec-grep", "temp"), { recursive: true });
          await writeFile(join(root, ".zvec-grep", "temp", "build.json"), "{broken\n");
        },
      },
      {
        name: "pending-without-lock",
        seed: async (root) => {
          await writePendingBuild(root, { hadIndex: false });
        },
      },
    ];
    for (const entry of cases) {
      await withProject(async (project) => {
        await entry.seed(project.root);
        const before = snapshotTree(project.root);
        const { engine, calls } = makeStubEngine();
        const scope = await compileScope(project.root);
        await assert.rejects(
          () => ensureIndex(engine, project, defaultSettings(), scope, "auto", signal(), () => {}),
          (error: unknown) => error instanceof IndexBlockedError && error.code === "ZG_INDEX_BLOCKED",
          entry.name,
        );
        assert.equal(calls.length, 0, entry.name);
        assert.deepEqual(snapshotTree(project.root), before, entry.name);
        assert.equal(existsSync(join(project.root, ".zvec-grep", "pi-zg")), false, entry.name);
      });
    }
  });
});

test("state is rechecked inside the lock before materializing scope or building", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      await writeManifest(project.root, manifestFixture({ root: project.root }));
      const scope = await compileScope(project.root);
      assert.equal(snapshotTree(join(project.root, ".zvec-grep", "pi-zg")), null);
      let release!: () => void;
      let entered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const holder = withIndexLock(project, signal(), async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      });
      await enteredPromise;

      const { engine, calls } = makeStubEngine();
      let settled = false;
      const pending = ensureIndex(engine, project, defaultSettings(), scope, "auto", signal(), () => {});
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await delay(40);
      assert.equal(settled, false, "ensureIndex must wait for the held lock");
      await writeManifest(project.root, manifestFixture({ root: project.root, provider: "qwen", modelName: "text-embedding-v4" }));
      const before = snapshotIndexData(project.root);
      release();
      await holder;
      await assert.rejects(pending, (error: unknown) => error instanceof IndexBlockedError);
      assert.equal(calls.length, 0);
      assert.deepEqual(snapshotIndexData(project.root), before);
      assert.deepEqual(scopeArtifacts(project.root), []);
    });
  });
});

test("initial build is graph-enabled, repeats reuse unchanged, and refresh/rebuild behave explicitly", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      const { engine, calls } = makeStubEngine();

      const created = await ensureIndex(engine, project, settings, scope, "auto", signal(), () => {});
      assert.equal(calls.length, 1);
      const buildArgv = calls[0]!.argv;
      assert.equal(buildArgv[0], "--index");
      assert.ok(buildArgv.includes("--graph"));
      assert.ok(!buildArgv.includes("--graph=false"));
      assert.ok(!buildArgv.includes("--rebuild"));
      assert.ok(!buildArgv.includes("--embedding"));
      assert.ok(!buildArgv.includes("--ignore-file"));
      assert.ok(!buildArgv.includes("--nested-git=false"));
      assert.equal(created.root, project.root);
      assert.equal(created.model, "local/potion-code-16m-v2");
      assert.equal(created.graph, true);
      assert.equal(created.scopeFingerprint, scope.fingerprint);
      assert.equal(created.scanIdentity, scanIdentity(expectedScanForScope(scope)));

      const manifestBefore = await readFile(join(project.root, ".zvec-grep", "manifest.json"));
      calls.length = 0;
      const reused = await ensureIndex(engine, project, settings, scope, "auto", signal(), () => {});
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.argv[0], "--status");
      assert.deepEqual(reused, created);
      assert.deepEqual(await readFile(join(project.root, ".zvec-grep", "manifest.json")), manifestBefore);

      calls.length = 0;
      const refreshed = await ensureIndex(engine, project, settings, scope, "refresh", signal(), () => {});
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.argv[0], "--index");
      assert.ok(!calls[0]!.argv.includes("--rebuild"));
      assert.ok(!calls[0]!.argv.includes("--ignore-file"));
      assert.equal(refreshed.scopeFingerprint, scope.fingerprint);
      const manifestAfterRefresh = JSON.parse(manifestBefore.toString("utf8")) as Record<string, unknown>;
      const refreshedManifest = JSON.parse(
        await readFile(join(project.root, ".zvec-grep", "manifest.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(refreshedManifest.storageGeneration, manifestAfterRefresh.storageGeneration);

      calls.length = 0;
      const rebuilt = await ensureIndex(engine, project, settings, scope, "rebuild", signal(), () => {});
      assert.equal(calls.length, 1);
      assert.ok(calls[0]!.argv.includes("--rebuild"));
      assert.ok(calls[0]!.argv.includes("--graph"));
      const rebuiltManifest = JSON.parse(
        await readFile(join(project.root, ".zvec-grep", "manifest.json"), "utf8"),
      ) as Record<string, unknown>;
      assert.notEqual(rebuiltManifest.storageGeneration, manifestAfterRefresh.storageGeneration);
      assert.equal(rebuilt.graph, true);
    });
  });
});

test("graph, model and scan conflicts apply the smallest needed reconciliation with disclosure", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const scope = await compileScope(project.root);
      const approvedScan = expectedScanForScope(scope);

      await writeManifest(project.root, manifestFixture({ root: project.root, graphIndexing: false, scan: approvedScan }));
      let settings = await loadSettings(project);
      let stub = makeStubEngine();
      const progress: string[] = [];
      const migrated = await ensureIndex(stub.engine, project, settings, scope, "auto", signal(), (line) => progress.push(line));
      assert.equal(stub.calls.length, 1);
      const graphRebuild = stub.calls[0]!.argv;
      assert.ok(graphRebuild.includes("--rebuild"));
      assert.ok(graphRebuild.includes("--graph"));
      assert.ok(!graphRebuild.includes("--embedding"));
      assert.ok(!graphRebuild.includes("--ignore-file"));
      assert.ok(graphRebuild.includes("--reset-paths"));
      assert.ok(progress.some((line) => /coverage/i.test(line)));
      assert.equal(migrated.graph, true);

      await saveSettings(project, "project", { embeddingModel: "local/alternate-model" });
      settings = await loadSettings(project);
      await writeManifest(
        project.root,
        manifestFixture({ root: project.root, graphIndexing: true, scan: approvedScan }),
      );
      stub = makeStubEngine();
      const modelProgress: string[] = [];
      const switched = await ensureIndex(stub.engine, project, settings, scope, "auto", signal(), (line) => modelProgress.push(line));
      assert.equal(stub.calls.length, 1);
      const modelRebuild = stub.calls[0]!.argv;
      assert.ok(modelRebuild.includes("--rebuild"));
      assert.equal(argvValue(modelRebuild, "--embedding"), "local/alternate-model");
      assert.ok(modelProgress.some((line) => /coverage/i.test(line)));
      assert.equal(switched.model, "local/alternate-model");

      await saveSettings(project, "project", { embeddingModel: null });
      settings = await loadSettings(project);
      await writeManifest(
        project.root,
        manifestFixture({
          root: project.root,
          graphIndexing: true,
          scan: legacyCustomScan(),
          modelName: "potion-code-16m-v2",
        }),
      );
      const failingMigration = makeStubEngine({
        onIndex: () => ({ exitCode: 1, output: "", stderr: "rescan failed\n", truncated: false }),
      });
      await assert.rejects(
        () => ensureIndex(failingMigration.engine, project, settings, scope, "auto", signal(), () => {}),
        (error: unknown) => error instanceof IndexBuildError && error.code === "ZG_INDEX_FAILED",
      );
      assert.ok(failingMigration.calls[0]!.argv.includes("--reset-paths"));

      stub = makeStubEngine();
      const scopeProgress: string[] = [];
      const reconciled = await ensureIndex(stub.engine, project, settings, scope, "auto", signal(), (line) => scopeProgress.push(line));
      assert.equal(stub.calls.length, 1);
      const scanUpdate = stub.calls[0]!.argv;
      assert.equal(scanUpdate[0], "--index");
      assert.ok(!scanUpdate.includes("--rebuild"));
      assert.ok(!scanUpdate.includes("--graph"));
      assert.ok(scanUpdate.includes("--reset-paths"));
      assert.ok(!scanUpdate.includes("--ignore-file"));
      assert.ok(scopeProgress.some((line) => /coverage/i.test(line)));
      assert.equal(reconciled.scanIdentity, scanIdentity(approvedScan));
    });
  });
});

test("stale status refreshes incrementally and malformed status is a protocol error", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      await writeManifest(
        project.root,
        manifestFixture({ root: project.root, graphIndexing: true, scan: expectedScanForScope(scope) }),
      );
      const stale = makeStubEngine({ statusState: "stale" });
      const refreshed = await ensureIndex(stale.engine, project, settings, scope, "auto", signal(), () => {});
      assert.equal(stale.calls.length, 2);
      assert.equal(stale.calls[0]!.argv[0], "--status");
      assert.ok(stale.calls[0]!.argv.includes("--check-ready"));
      assert.ok(stale.calls[0]!.argv.includes("--debug"));
      assert.equal(stale.calls.filter((call) => call.argv[0] === "--status").length, 1);
      const argv = stale.calls[1]!.argv;
      assert.equal(argv[0], "--index");
      assert.ok(!argv.includes("--rebuild"));
      assert.ok(!argv.includes("--graph"));
      assert.ok(!argv.includes("--ignore-file"));
      assert.equal(refreshed.scanIdentity, scanIdentity(expectedScanForScope(scope)));

      const failed = makeStubEngine({ statusState: "failed" });
      await ensureIndex(failed.engine, project, settings, scope, "auto", signal(), () => {});
      assert.equal(failed.calls.length, 2);
      assert.equal(failed.calls[0]!.argv[0], "--status");
      assert.equal(failed.calls[1]!.argv[0], "--index");

      const malformed = makeStubEngine({
        onStatus: () => ({ exitCode: 0, output: "Coverage\n", stderr: "no diagnostics\n", truncated: false }),
      });
      await assert.rejects(
        () => ensureIndex(malformed.engine, project, settings, scope, "auto", signal(), () => {}),
        EngineProtocolError,
      );
      assert.equal(malformed.calls.length, 1);
    });
  });
});

test("stale status hint still revalidates settings before refreshing under the exclusive lock", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      await writeManifest(
        project.root,
        manifestFixture({ root: project.root, graphIndexing: true, scan: expectedScanForScope(scope) }),
      );
      const { engine, calls } = makeStubEngine({
        onStatus: async (root) => {
          await saveSettings(project, "project", { graph: false });
          return statusRunResult(root, "stale");
        },
      });
      await assert.rejects(
        () => ensureIndex(engine, project, settings, scope, "auto", signal(), () => {}),
        (error: unknown) => error instanceof IndexStaleError && error.code === "ZG_INDEX_STALE",
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.argv[0], "--status");
      assert.deepEqual(scopeArtifacts(project.root), []);
    });
  });
});

test("competing stale readers refresh once and recheck freshness without duplicate refresh", async () => {
  await withAgentDir(async () => {
    const runRace = async (staleAfterRefresh: boolean): Promise<void> => {
      await withProject(async (project) => {
        const settings = defaultSettings();
        const scope = await compileScope(project.root);
        await writeManifest(
          project.root,
          manifestFixture({ root: project.root, graphIndexing: true, scan: expectedScanForScope(scope) }),
        );
        let statusCalls = 0;
        let releaseStatus!: () => void;
        const initialStatusGate = new Promise<void>((resolve) => {
          releaseStatus = resolve;
        });
        let refreshCount = 0;
        const makeReader = () =>
          makeStubEngine({
            onStatus: async (root) => {
              statusCalls += 1;
              if (statusCalls <= 2) {
                if (statusCalls === 2) releaseStatus();
                await initialStatusGate;
                return statusRunResult(root, "stale");
              }
              return statusRunResult(root, staleAfterRefresh ? "stale" : "ready");
            },
            onIndex: async (root, argv) => {
              refreshCount += 1;
              await applyIndexRun(root, argv);
              return { exitCode: 0, output: "Workspace index\n", stderr: "", truncated: false };
            },
          });
        const first = makeReader();
        const second = makeReader();
        const [firstGeneration, secondGeneration] = await Promise.all([
          ensureIndex(first.engine, project, settings, scope, "auto", signal(), () => {}),
          ensureIndex(second.engine, project, settings, scope, "auto", signal(), () => {}),
        ]);
        const allCalls = [...first.calls, ...second.calls];
        assert.equal(allCalls.filter((call) => call.argv[0] === "--status").length, 3);
        assert.equal(allCalls.filter((call) => call.argv[0] === "--index").length, staleAfterRefresh ? 2 : 1);
        assert.equal(refreshCount, staleAfterRefresh ? 2 : 1);
        assert.equal(statusCalls, 3);
        if (staleAfterRefresh) {
          const onDisk = createHash("sha256")
            .update(readFileSync(join(project.root, ".zvec-grep", "manifest.json"), "utf8"))
            .digest("hex");
          assert.notEqual(
            firstGeneration.manifestRevision,
            secondGeneration.manifestRevision,
            "each competing refresh must bind the manifest revision it verified",
          );
          assert.ok(
            [firstGeneration.manifestRevision, secondGeneration.manifestRevision].includes(onDisk),
            "the reader that performed the last refresh binds the manifest on disk",
          );
        } else {
          assert.deepEqual(firstGeneration, secondGeneration);
        }
      });
    };
    await runRace(false);
    await runRace(true);
  });
});

test("cancellation, build failure and changed settings/scope never return a stale generation", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      const controller = new AbortController();
      controller.abort();
      const abortedBefore = makeStubEngine();
      await assert.rejects(
        () => ensureIndex(abortedBefore.engine, project, settings, scope, "auto", controller.signal, () => {}),
        EngineCancelledError,
      );
      assert.equal(abortedBefore.calls.length, 0);
      assert.equal(existsSync(join(project.root, ".zvec-grep")), false);
    });

    await withProject(async (project) => {
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      const midBuild = new AbortController();
      const aborting = makeStubEngine({
        onIndex: async (root, argv) => {
          await applyIndexRun(root, argv);
          midBuild.abort();
          return { exitCode: 0, output: "Workspace index\n", stderr: "", truncated: false };
        },
      });
      await assert.rejects(
        () => ensureIndex(aborting.engine, project, settings, scope, "auto", midBuild.signal, () => {}),
        EngineCancelledError,
      );
    });

    await withProject(async (project) => {
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      const failedBuild = makeStubEngine({
        onIndex: () => ({ exitCode: 1, output: "files 1 failed\n", stderr: "error: failed to embed\n", truncated: false }),
      });
      await assert.rejects(
        () => ensureIndex(failedBuild.engine, project, settings, scope, "auto", signal(), () => {}),
        (error: unknown) => {
          assert.ok(error instanceof IndexBuildError);
          assert.equal(error.code, "ZG_INDEX_FAILED");
          assert.doesNotMatch(error.message, /failed to embed|files 1 failed/);
          return true;
        },
      );
      assert.equal(existsSync(join(project.root, ".zvec-grep", "manifest.json")), false);
    });

    await withProject(async (project) => {
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      await saveSettings(project, "project", { graph: false });
      const mismatch = makeStubEngine();
      await assert.rejects(
        () => ensureIndex(mismatch.engine, project, settings, scope, "auto", signal(), () => {}),
        (error: unknown) => error instanceof IndexStaleError && error.code === "ZG_INDEX_STALE",
      );
      assert.equal(mismatch.calls.length, 0);
      assert.equal(existsSync(join(project.root, ".zvec-grep", "manifest.json")), false);
    });
  });
});

test("concurrent settings change while waiting rejects the stale caller", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      await writeManifest(
        project.root,
        manifestFixture({ root: project.root, graphIndexing: true, scan: legacyCustomScan() }),
      );
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      let release!: () => void;
      let entered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const holder = withIndexLock(project, signal(), async () => {
        entered();
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      });
      await enteredPromise;
      const { engine, calls } = makeStubEngine();
      let settled = false;
      const pending = ensureIndex(engine, project, settings, scope, "auto", signal(), () => {});
      void pending.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await delay(40);
      assert.equal(settled, false);
      const before = snapshotIndexData(project.root);
      await saveSettings(project, "project", { graph: false });
      release();
      await holder;
      await assert.rejects(pending, (error: unknown) => error instanceof IndexStaleError);
      assert.equal(calls.length, 0);
      assert.deepEqual(snapshotIndexData(project.root), before);
      assert.deepEqual(scopeArtifacts(project.root), []);
    });
  });
});

test("git info/exclude is updated once, preserved, stable for scope identity and read-only is a notice", async () => {
  await withAgentDir(async () => {
    await withProject(
      async (project) => {
        await writeFile(join(project.root, ".gitignore"), "notes/\n");
        const gitignoreBefore = await readFile(join(project.root, ".gitignore"), "utf8");
        const scope = await compileScope(project.root);
        const settings = await loadSettings(project);
        const first = makeStubEngine({ shell: localBashShell() });
        await ensureIndex(first.engine, project, settings, scope, "auto", signal(), () => {});
        const exclude = await readFile(join(project.root, ".git", "info", "exclude"), "utf8");
        assert.equal(exclude, "prior-entry.ts\n/.zvec-grep/\n");
        assert.equal((exclude.match(/\/\.zvec-grep\//g) ?? []).length, 1);
        assert.equal(await readFile(join(project.root, ".gitignore"), "utf8"), gitignoreBefore);
        const after = await compileScope(project.root);
        assert.equal(after.fingerprint, scope.fingerprint);

        const second = makeStubEngine({ shell: localBashShell() });
        await ensureIndex(second.engine, project, settings, after, "auto", signal(), () => {});
        assert.equal(await readFile(join(project.root, ".git", "info", "exclude"), "utf8"), exclude);
      },
      { git: true, exclude: "prior-entry.ts\n" },
    );

    await withProject(
      async (project) => {
        await chmod(join(project.root, ".git", "info", "exclude"), 0o444);
        const settings = await loadSettings(project);
        const scope = await compileScope(project.root);
        const { engine } = makeStubEngine({ shell: localBashShell() });
        const progress: string[] = [];
        const generation = await ensureIndex(engine, project, settings, scope, "auto", signal(), (line) => progress.push(line));
        assert.equal(generation.root, project.root);
        assert.ok(progress.some((line) => /info\/exclude|read-only/i.test(line)), progress.join("\n"));
        assert.equal(await readFile(join(project.root, ".git", "info", "exclude"), "utf8"), "");
      },
      { git: true, exclude: "" },
    );
  });
});

test("git info/exclude writes require the configured shell and never fall back to host fs", async () => {
  await withAgentDir(async () => {
    await withProject(
      async (project) => {
        await writeFile(join(project.root, ".gitignore"), "notes/\n");
        const shellCalls: { command: string; cwd: string }[] = [];
        const shell: Shell = {
          async exec(command, cwd, execOptions) {
            if (command.includes("__PI_ZG_LOCAL_ONLY__")) {
              execOptions.onData(Buffer.from("__PI_ZG_LOCAL_ONLY__=local\n"));
              return { exitCode: 0 };
            }
            shellCalls.push({ command, cwd });
            execOptions.onData(Buffer.from(""));
            return { exitCode: 10 };
          },
        };
        const { engine } = makeStubEngine({ shell });
        const settings = await loadSettings(project);
        const scope = await compileScope(project.root);
        const progress: string[] = [];
        await ensureIndex(engine, project, settings, scope, "auto", signal(), (line) => progress.push(line));
        assert.equal(shellCalls.length, 1);
        assert.equal(shellCalls[0]!.cwd, project.root);
        assert.match(shellCalls[0]!.command, /git_entry=/);
        assert.match(shellCalls[0]!.command, /\/\.zvec-grep\//);
        assert.equal(await readFile(join(project.root, ".git", "info", "exclude"), "utf8"), "");
        assert.equal(await readFile(join(project.root, ".gitignore"), "utf8"), "notes/\n");
        assert.ok(progress.some((line) => /info\/exclude|read-only/i.test(line)), progress.join("\n"));
      },
      { git: true, exclude: "" },
    );

    await withProject(
      async (project) => {
        await writeFile(join(project.root, ".gitignore"), "notes/\n");
        const { engine } = makeStubEngine();
        const settings = await loadSettings(project);
        const scope = await compileScope(project.root);
        const progress: string[] = [];
        await ensureIndex(engine, project, settings, scope, "auto", signal(), (line) => progress.push(line));
        assert.equal(await readFile(join(project.root, ".git", "info", "exclude"), "utf8"), "prior-entry.ts\n");
        assert.equal(await readFile(join(project.root, ".gitignore"), "utf8"), "notes/\n");
        assert.ok(progress.some((line) => /info\/exclude|unavailable|configured shell/i.test(line)), progress.join("\n"));
      },
      { git: true, exclude: "prior-entry.ts\n" },
    );

    await withProject(
      async (project) => {
        const shell: Shell = {
          async exec(command, _cwd, execOptions) {
            if (command.includes("__PI_ZG_LOCAL_ONLY__")) {
              execOptions.onData(Buffer.from("__PI_ZG_LOCAL_ONLY__=local\n"));
              return { exitCode: 0 };
            }
            throw new Error("configured shell unavailable");
          },
        };
        const { engine } = makeStubEngine({ shell });
        const settings = await loadSettings(project);
        const scope = await compileScope(project.root);
        const progress: string[] = [];
        await ensureIndex(engine, project, settings, scope, "auto", signal(), (line) => progress.push(line));
        assert.equal(await readFile(join(project.root, ".git", "info", "exclude"), "utf8"), "prior-entry.ts\n");
        assert.ok(progress.some((line) => /info\/exclude|unavailable|configured shell/i.test(line)), progress.join("\n"));
      },
      { git: true, exclude: "prior-entry.ts\n" },
    );
  });
});

test("git info/exclude shell is skipped when local metadata already covers the managed line", async () => {
  await withAgentDir(async () => {
    await withProject(
      async (project) => {
        const settings = await loadSettings(project);
        const scope = await compileScope(project.root);
        await writeManifest(
          project.root,
          manifestFixture({ root: project.root, graphIndexing: true, scan: expectedScanForScope(scope) }),
        );
        const shellCalls: { command: string; cwd: string }[] = [];
        const shell: Shell = {
          async exec(command, cwd, execOptions) {
            if (command.includes("__PI_ZG_LOCAL_ONLY__")) {
              execOptions.onData(Buffer.from("__PI_ZG_LOCAL_ONLY__=local\n"));
              return { exitCode: 0 };
            }
            shellCalls.push({ command, cwd });
            execOptions.onData(Buffer.from(""));
            return { exitCode: 0 };
          },
        };
        const { engine } = makeStubEngine({ shell });
        const progress: string[] = [];
        await ensureIndex(engine, project, settings, scope, "auto", signal(), (line) => progress.push(line));
        assert.equal(shellCalls.length, 0);
        assert.deepEqual(progress, []);
        assert.equal(await readFile(join(project.root, ".git", "info", "exclude"), "utf8"), "  /.zvec-grep/  \n");
      },
      { git: true, exclude: "  /.zvec-grep/  \n" },
    );
  });
});

test("git info/exclude script rejects linked directories and gitdir redirects and updates real worktree common exclude", async () => {
  await withProject(
    async (project, base) => {
      const outside = join(base, "outside-info");
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, "exclude"), "outside-entry.ts\n");
      await rm(join(project.root, ".git", "info"), { recursive: true, force: true });
      await symlink(outside, join(project.root, ".git", "info"));
      const options = { onData: () => {}, timeout: 10 };
      const result = await localBashShell().exec(gitExcludeScript(project.root), project.root, options);
      assert.notEqual(result.exitCode, 0);
      assert.equal(await readFile(join(outside, "exclude"), "utf8"), "outside-entry.ts\n");
    },
    { git: true, exclude: "" },
  );

  await withProject(
    async (project, base) => {
      const outsideGit = join(base, "outside-git");
      await mkdir(join(outsideGit, "info"), { recursive: true });
      await writeFile(join(outsideGit, "info", "exclude"), "outside-entry.ts\n");
      await rm(join(project.root, ".git"), { recursive: true, force: true });
      await writeFile(join(project.root, ".git"), `gitdir: ${outsideGit}\n`);
      const options = { onData: () => {}, timeout: 10 };
      const result = await localBashShell().exec(gitExcludeScript(project.root), project.root, options);
      assert.notEqual(result.exitCode, 0);
      assert.equal(await readFile(join(outsideGit, "info", "exclude"), "utf8"), "outside-entry.ts\n");
    },
    { git: true, exclude: "" },
  );

  const base = await mkdtemp(join(tmpdir(), "pi-zg-indexer-worktree-"));
  try {
    const main = join(base, "main");
    await mkdir(main, { recursive: true });
    const git = (cwd: string, args: readonly string[]): void => {
      const result = spawnSync("git", ["-c", "user.name=Indexer Test", "-c", "user.email=indexer@example.test", ...args], {
        cwd,
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
    };
    git(main, ["init", "-q"]);
    await mkdir(join(main, "src"), { recursive: true });
    await writeFile(join(main, "src", "ordinary.ts"), "export const ordinary = 1;\n");
    git(main, ["add", "."]);
    git(main, ["commit", "-qm", "initial"]);
    const worktree = join(base, "worktree");
    git(main, ["worktree", "add", "-q", "--detach", worktree, "HEAD"]);
    const excludePath = join(main, ".git", "info", "exclude");
    await writeFile(excludePath, "prior-entry.ts\n");
    const options = { onData: () => {}, timeout: 10 };
    const first = await localBashShell().exec(gitExcludeScript(realpathSync(worktree)), worktree, options);
    assert.equal(first.exitCode, 0);
    assert.equal(await readFile(excludePath, "utf8"), "prior-entry.ts\n/.zvec-grep/\n");
    const second = await localBashShell().exec(gitExcludeScript(realpathSync(worktree)), worktree, options);
    assert.equal(second.exitCode, 0);
    assert.equal(await readFile(excludePath, "utf8"), "prior-entry.ts\n/.zvec-grep/\n");
  } finally {
    await makeWritable(base);
    await rm(base, { recursive: true, force: true });
  }
});

test("transitional native builds join waiters, honor independent waiter cancellation and recover safely", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const scope = await compileScope(project.root);
      const settings = defaultSettings();
      let releaseFirst!: () => void;
      const releaseFirstPromise = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let nativeReady!: () => void;
      const nativeReadyPromise = new Promise<void>((resolve) => {
        nativeReady = resolve;
      });
      const first = makeStubEngine({
        onIndex: async (root, argv, _progress, runSignal) => {
          await writePendingBuild(root, { hadIndex: false });
          nativeReady();
          await Promise.race([releaseFirstPromise, waitForAbort(runSignal!)]);
          if (runSignal?.aborted) throw new EngineCancelledError();
          await applyIndexRun(root, argv, argvValue(argv, "--embedding"));
          return { exitCode: 0, output: "Workspace index\n", stderr: "", truncated: false };
        },
      });
      let firstDone = false;
      const firstPending = ensureIndex(first.engine, project, settings, scope, "auto", signal(), () => {}).then(
        (generation) => {
          firstDone = true;
          return generation;
        },
      );
      await nativeReadyPromise;
      assert.equal(existsSync(join(project.root, ".zvec-grep", "temp", "build.json")), true);

      let waiterPending: Promise<Generation> | undefined;
      let cancelledPending: Promise<Generation> | undefined;
      const cancelledController = new AbortController();
      try {
        const waiter = makeStubEngine();
        let waiterDone = false;
        waiterPending = ensureIndex(waiter.engine, project, settings, scope, "auto", signal(), () => {}).then(
          (generation) => {
            waiterDone = true;
            return generation;
          },
        );
        await delay(60);
        assert.equal(waiterDone, false, "delayed agent must wait on the transitional build instead of rejecting unknown");
        assert.equal(firstDone, false);

        const cancelledWaiter = makeStubEngine();
        cancelledPending = ensureIndex(
          cancelledWaiter.engine,
          project,
          settings,
          scope,
          "auto",
          cancelledController.signal,
          () => {},
        );
        await delay(40);
        cancelledController.abort();
        await assert.rejects(
          () => cancelledPending!,
          (error: unknown) => error instanceof EngineCancelledError,
        );
        assert.equal(cancelledWaiter.calls.length, 0);
        assert.equal(firstDone, false);

        releaseFirst();
        const [firstGeneration, waiterGeneration] = await Promise.all([firstPending, waiterPending]);
        assert.deepEqual(waiterGeneration, firstGeneration);
        const manifest = JSON.parse(
          await readFile(join(project.root, ".zvec-grep", "manifest.json"), "utf8"),
        ) as { storageGeneration: string };
        assert.equal(firstGeneration.storageGeneration, manifest.storageGeneration);
        assert.equal(
          [...first.calls, ...waiter.calls].filter((call) => call.argv[0] === "--index").length,
          1,
          "delayed agents must not duplicate the build",
        );
        assert.equal(waiter.calls.filter((call) => call.argv[0] === "--index").length, 0);
        assert.equal(cancelledWaiter.calls.length, 0);
      } finally {
        releaseFirst();
        cancelledController.abort();
        await Promise.allSettled([firstPending, waiterPending, cancelledPending]);
      }
    });

    await withProject(async (project) => {
      const scope = await compileScope(project.root);
      const settings = defaultSettings();
      const controller = new AbortController();
      let nativeReady!: () => void;
      const nativeReadyPromise = new Promise<void>((resolve) => {
        nativeReady = resolve;
      });
      const interrupted = makeStubEngine({
        onIndex: async (root, _argv, _progress, runSignal) => {
          await writePendingBuild(root, { hadIndex: false });
          nativeReady();
          await waitForAbort(runSignal!);
          throw new EngineCancelledError();
        },
      });
      const cancelled = ensureIndex(
        interrupted.engine,
        project,
        settings,
        scope,
        "auto",
        controller.signal,
        () => {},
      );
      await nativeReadyPromise;
      controller.abort();
      await assert.rejects(
        () => cancelled,
        (error: unknown) => error instanceof EngineCancelledError,
      );
      const tempPath = join(project.root, ".zvec-grep", "temp");
      assert.equal(existsSync(join(tempPath, "build.json")), true);
      assert.equal(existsSync(join(project.root, ".zvec-grep", "pi-zg", "index-lock.sqlite")), true);

      const recovery = makeStubEngine();
      const recovered = await ensureIndex(recovery.engine, project, settings, scope, "auto", signal(), () => {});
      assert.equal(recovery.calls.filter((call) => call.argv[0] === "--index").length, 1);
      assert.equal(existsSync(tempPath), false);
      const manifest = JSON.parse(
        await readFile(join(project.root, ".zvec-grep", "manifest.json"), "utf8"),
      ) as { storageGeneration: string };
      assert.equal(recovered.storageGeneration, manifest.storageGeneration);

      await writePendingBuild(project.root, { hadIndex: true, previousManifest: "a".repeat(64) });
      const rebuildRecovery = makeStubEngine();
      const recoveredPendingManifest = await ensureIndex(
        rebuildRecovery.engine,
        project,
        settings,
        scope,
        "auto",
        signal(),
        () => {},
      );
      assert.equal(rebuildRecovery.calls.length, 1);
      assert.equal(rebuildRecovery.calls[0]!.argv[0], "--index");
      assert.ok(!rebuildRecovery.calls[0]!.argv.includes("--rebuild"));
      assert.equal(recoveredPendingManifest.storageGeneration, recovered.storageGeneration);
      assert.equal(existsSync(tempPath), false);
    });
  });
});

test("warm ensureIndex ready path shares read access with active queries and still blocks cleanup", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const scope = await compileScope(project.root);
      await writeManifest(
        project.root,
        manifestFixture({ root: project.root, graphIndexing: true, scan: expectedScanForScope(scope) }),
      );
      const settings = defaultSettings();
      await mkdir(join(project.root, "src"), { recursive: true });
      await writeFile(join(project.root, "src", "allowed.ts"), "export const marker = 1;\n");

      let searchEntered!: () => void;
      const searchEnteredPromise = new Promise<void>((resolve) => {
        searchEntered = resolve;
      });
      let releaseSearch!: () => void;
      const searchGate = new Promise<void>((resolve) => {
        releaseSearch = resolve;
      });
      const makeEngine = (
        onStatus?: () => Promise<void>,
        onSearch?: () => Promise<RunResult>,
      ): { engine: Engine; calls: StubCall[] } => {
        const calls: StubCall[] = [];
        return {
          calls,
          engine: {
            async run(root, argv, runSignal) {
              calls.push({ root, argv: [...argv] });
              if (runSignal.aborted) throw new EngineCancelledError();
              if (argv[0] === "--status") {
                if (onStatus) await onStatus();
                return statusRunResult(root);
              }
              if (argv[0] === "--hybrid" || argv[0] === "--fts" || argv[0] === "--vector") {
                if (onSearch) return await onSearch();
                return { exitCode: 0, output: "No matches.\n", stderr: "", truncated: false };
              }
              throw new Error(`unexpected stub invocation: ${argv.join(" ")}`);
            },
          },
        };
      };

      const first = makeEngine(undefined, async () => {
        searchEntered();
        await searchGate;
        return { exitCode: 0, output: "#1 src/allowed.ts:1\n1\tmarker\n", stderr: "", truncated: false };
      });
      const generation = await ensureIndex(first.engine, project, settings, scope, "auto", signal(), () => {});
      assert.equal(first.calls.length, 1);
      assert.equal(first.calls[0]!.argv[0], "--status");

      let activeQuery: ReturnType<typeof query> | undefined;
      let secondEnsure: Promise<Generation> | undefined;
      let releaseStatus: (() => void) | undefined;
      try {
        activeQuery = query(
          first.engine,
          scope,
          generation,
          { kind: "search", hybrid: "marker" },
          signal(),
        );
        await withTimeout(searchEnteredPromise, 3_000, "first query must reach the engine while holding the read lock");

        let statusEntered!: () => void;
        const statusEnteredPromise = new Promise<void>((resolve) => {
          statusEntered = resolve;
        });
        const statusGate = new Promise<void>((resolve) => {
          releaseStatus = resolve;
        });
        const second = makeEngine(async () => {
          statusEntered();
          await statusGate;
        });
        secondEnsure = ensureIndex(second.engine, project, settings, scope, "auto", signal(), () => {});
        await withTimeout(
          statusEnteredPromise,
          3_000,
          "warm ensureIndex must run under a shared lock while a query is active",
        );

        await assert.rejects(
          () =>
            cleanup(project, "project-index", true, {
              expectedTargetPath: join(project.root, ".zvec-grep"),
              lockTimeoutMs: 25,
            }),
          (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BUSY",
        );
        releaseStatus?.();
        releaseStatus = undefined;
        const secondGeneration = await secondEnsure;
        assert.deepEqual(secondGeneration, generation);
        assert.equal(second.calls.length, 1);
        assert.equal(second.calls[0]!.argv[0], "--status");

        const secondQuery = query(
          second.engine,
          scope,
          secondGeneration,
          { kind: "search", hybrid: "marker" },
          signal(),
        );
        const secondEvidence = await withTimeout(
          secondQuery,
          3_000,
          "second warm query must complete while the first query remains active",
        );
        assert.equal(secondEvidence.count, 0);

        releaseSearch();
        const firstEvidence = await activeQuery;
        assert.equal(firstEvidence.hits[0]?.path, "src/allowed.ts");
        assert.equal(second.calls.filter((call) => call.argv[0] === "--status").length, 1);
      } finally {
        releaseStatus?.();
        releaseSearch();
        await Promise.allSettled([activeQuery, secondEnsure]);
      }
    });
  });
});

test("ensureIndex progress exposes only trusted extension notices and never raw engine diagnostics", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const scope = await compileScope(project.root);
      const settings = defaultSettings();
      const progress: string[] = [];
      const engine: Engine = {
        async run(root, argv, runSignal, intent, engineProgress) {
          if (runSignal.aborted) throw new EngineCancelledError();
          if (argv[0] === "--index") {
            engineProgress?.("raw engine progress /secret/private-canary.ts zqsecret");
            await applyIndexRun(root, argv);
            return {
              exitCode: 0,
              output: "Workspace index\n",
              stderr: "error: /secret/private-canary.ts zqsecret\n",
              truncated: false,
            };
          }
          throw new Error(`unexpected stub invocation: ${argv.join(" ")}`);
        },
      };
      await ensureIndex(engine, project, settings, scope, "auto", signal(), (line) => progress.push(line));
      assert.ok(progress.some((line) => /Building workspace index/.test(line)));
      assert.ok(!progress.some((line) => /private-canary|zqsecret|raw engine/.test(line)), progress.join("\n"));
    });
  });
});

test("git info/exclude update refuses to act when the configured shell is not in the authorized root", async () => {
  await withAgentDir(async () => {
    await withProject(
      async (project, base) => {
        const other = join(base, "other-checkout");
        await mkdir(other, { recursive: true });
        spawnSync("git", ["init", "-q"], { cwd: other, stdio: "ignore" });
        await mkdir(join(other, ".git", "info"), { recursive: true });
        await writeFile(join(other, ".git", "info", "exclude"), "other-entry.ts\n");

        const wrapper = join(base, "cwd-switch-shell.sh");
        await writeFile(
          wrapper,
          [
            "#!/bin/bash",
            `case "$*" in`,
            `  *info/exclude*) cd ${JSON.stringify(other)} || exit 97 ;;`,
            `esac`,
            `exec /bin/bash "$@"`,
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        await chmod(wrapper, 0o755);

        const settings = await loadSettings(project);
        const scope = await compileScope(project.root);
        const baseShell = createLocalShell({
          shellPath: wrapper,
          runtimeEnv: { ZVEC_GREP_MODEL_CACHE: join(base, "model-cache") },
        });
        const shell: Shell = {
          runtimeEnv: baseShell.runtimeEnv,
          async exec(command, cwd, options) {
            return await baseShell.exec(command, cwd, options);
          },
        };
        const { engine } = makeStubEngine({ shell });
        const progress: string[] = [];
        await ensureIndex(engine, project, settings, scope, "auto", signal(), (line) => progress.push(line));

        assert.equal(
          await readFile(join(project.root, ".git", "info", "exclude"), "utf8"),
          "",
          "the authorized checkout's local exclude must stay untouched",
        );
        assert.equal(
          await readFile(join(other, ".git", "info", "exclude"), "utf8"),
          "other-entry.ts\n",
          "another checkout's local exclude must never be written",
        );
        assert.ok(
          progress.some((line) => /did not run in the authorized project directory/i.test(line)),
          progress.join("\n"),
        );
      },
      { git: true, exclude: "" },
    );
  });
});

test("wrong-directory git info/exclude notice is a trusted fixed notice", () => {
  const notice =
    "Notice: configured shell did not run in the authorized project directory; local Git info/exclude was not changed (tracked files were not changed).";
  assert.equal(trustedIndexNotice(notice), notice);
});

test("ready generations bind the exact verified manifest revision", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      const manifestPath = join(project.root, ".zvec-grep", "manifest.json");
      const revisionOf = (): string => createHash("sha256").update(readFileSync(manifestPath, "utf8")).digest("hex");
      const { engine, calls } = makeStubEngine();

      const created = await ensureIndex(engine, project, settings, scope, "auto", signal(), () => {});
      assert.equal(created.manifestRevision, revisionOf(), "a ready generation must bind the verified manifest revision");

      calls.length = 0;
      const refreshed = await ensureIndex(engine, project, settings, scope, "refresh", signal(), () => {});
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.argv[0], "--index");
      assert.ok(!calls[0]!.argv.includes("--rebuild"));
      assert.equal(refreshed.storageGeneration, created.storageGeneration, "an incremental refresh keeps the storage generation");
      assert.notEqual(refreshed.manifestRevision, created.manifestRevision, "an incremental refresh must rebind the manifest revision");
      assert.equal(refreshed.manifestRevision, revisionOf());
    });
  });
});

test("migration scan refuses stale index if post-scan manifest still has non-default scan rules", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      await writeManifest(
        project.root,
        manifestFixture({ root: project.root, graphIndexing: true, scan: legacyCustomScan() }),
      );
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      const { engine, calls } = makeStubEngine({
        onIndex: async () => ({ exitCode: 0, output: "Workspace index\n", stderr: "", truncated: false }),
      });
      await assert.rejects(
        () => ensureIndex(engine, project, settings, scope, "auto", signal(), () => {}),
        (error: unknown) => error instanceof IndexStaleError && error.code === "ZG_INDEX_STALE",
      );
      assert.equal(calls.length, 1);
      assert.ok(calls[0]!.argv.includes("--reset-paths"));
    });
  });
});

test("ensureIndex routes readiness through warm when the binding enables it and keeps opted-out engines direct", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const scope = await compileScope(project.root);
      await saveSettings(project, "project", { warmMode: true });
      const settings = await loadSettings(project);
      await writeManifest(
        project.root,
        manifestFixture({ root: project.root, graphIndexing: true, scan: expectedScanForScope(scope) }),
      );

      const warmOps: string[] = [];
      const baseStub = makeStubEngine();
      const fakeWarmManager = {
        async run(params: {
          readonly operation: string;
          readonly direct: () => Promise<RunResult>;
        }) {
          warmOps.push(params.operation);
          return { result: await params.direct(), transport: "direct" as const };
        },
        async invalidateRoot() {},
        async disable() {},
      };

      // The routing gate is the binding flag; makeEngine enables it for engines that own a warm
      // manager (see test/engine.test.ts), so this binding mirrors production.
      const warmReadinessEngine: Engine = {
        ...baseStub.engine,
        warm: {
          binary: "/opt/zg",
          warmMode: true,
          warmReadiness: true,
          manager: fakeWarmManager,
        } as Engine["warm"],
      };
      const opsBeforeWarm = warmOps.length;
      await ensureIndex(warmReadinessEngine, project, settings, scope, "auto", signal(), () => {});
      assert.deepEqual(
        warmOps.slice(opsBeforeWarm),
        ["indexed-readiness"],
        "an engine with warm readiness enabled must route the readiness check through the warm manager",
      );

      const optOutEngine: Engine = {
        ...baseStub.engine,
        warm: {
          binary: "/opt/zg",
          warmMode: true,
          warmReadiness: false,
          manager: fakeWarmManager,
        } as Engine["warm"],
      };
      const opsBeforeOptOut = warmOps.length;
      const callsBeforeOptOut = baseStub.calls.length;
      await ensureIndex(optOutEngine, project, settings, scope, "auto", signal(), () => {});
      assert.deepEqual(warmOps.slice(opsBeforeOptOut), [], "an explicit warmReadiness opt-out must keep readiness direct");
      assert.ok(
        baseStub.calls
          .slice(callsBeforeOptOut)
          .some((call) => call.argv[0] === "--status" && call.argv.includes("--mode") && call.argv.includes("direct")),
        "an opted-out engine must still run the direct readiness check",
      );

      // A binding that never enables the flag stays direct as well.
      const unsetEngine: Engine = {
        ...baseStub.engine,
        warm: {
          binary: "/opt/zg",
          warmMode: true,
          manager: fakeWarmManager,
        },
      };
      const opsBeforeUnset = warmOps.length;
      const callsBeforeUnset = baseStub.calls.length;
      await ensureIndex(unsetEngine, project, settings, scope, "auto", signal(), () => {});
      assert.deepEqual(warmOps.slice(opsBeforeUnset), [], "a binding without the readiness flag must stay direct");
      assert.ok(
        baseStub.calls
          .slice(callsBeforeUnset)
          .some((call) => call.argv[0] === "--status" && call.argv.includes("--mode") && call.argv.includes("direct")),
        "a binding without the readiness flag must still run the direct readiness check",
      );
    });
  });
});

test("a manifest revision that changes during the shared-read status check is never returned unchecked", async () => {
  await withAgentDir(async () => {
    await withProject(async (project) => {
      const settings = await loadSettings(project);
      const scope = await compileScope(project.root);
      await writeManifest(
        project.root,
        manifestFixture({ root: project.root, graphIndexing: true, scan: expectedScanForScope(scope) }),
      );
      const manifestPath = join(project.root, ".zvec-grep", "manifest.json");
      const revisionOf = (): string => createHash("sha256").update(readFileSync(manifestPath, "utf8")).digest("hex");
      const before = revisionOf();

      let statusCalls = 0;
      const base = makeStubEngine();
      const engine: Engine = {
        ...base.engine,
        async run(root, argv, runSignal, intent, progress) {
          if (argv[0] === "--status") {
            statusCalls += 1;
            if (statusCalls === 1) {
              // An external refresh lands while the readiness verdict for the locked revision is in flight.
              const current = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
              await writeFile(manifestPath, `${JSON.stringify({ ...current, updatedTime: 99 }, null, 2)}\n`);
            }
          }
          return await base.engine.run(root, argv, runSignal, intent, progress);
        },
      };

      const generation = await ensureIndex(engine, project, settings, scope, "auto", signal(), () => {});
      const after = revisionOf();
      assert.notEqual(after, before, "the fixture must change the manifest revision during the first status check");
      assert.equal(generation.manifestRevision, after, "the generation must bind the revision that is on disk");
      assert.ok(
        statusCalls >= 2,
        `a revision that appeared after the verified status check needs its own status check (status calls: ${statusCalls})`,
      );
    });
  });
});
