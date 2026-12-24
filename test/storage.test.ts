import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { withIndexLock } from "../src/coordination.ts";
import { createLocalShell, type Engine } from "../src/engine.ts";
import { inspect } from "../src/inspect.ts";
import { ensureIndex, IndexBuildError, type Generation } from "../src/indexer.ts";
import type { Project } from "../src/project.ts";
import { query } from "../src/query.ts";
import { compileScope, type Scope } from "../src/scope.ts";
import { loadSettings } from "../src/settings.ts";
import {
  cleanup,
  storageUsage,
  StorageError,
  withModelCacheLock,
  withModelCacheReadLock,
  type CleanupOptions,
  type StorageContext,
} from "../src/storage.ts";
import { waitForFile } from "./support.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MODEL_CACHE_CHILD = join(TEST_DIR, "fixtures", "model-cache-child.ts");
const agentDir = await mkdtemp(join(tmpdir(), "pi-zg-storage-agent-"));
const homeDir = await mkdtemp(join(tmpdir(), "pi-zg-storage-home-"));
const previousEnv = {
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  ZVEC_GREP_MODEL_CACHE: process.env.ZVEC_GREP_MODEL_CACHE,
  DEV_SANDBOX: process.env.DEV_SANDBOX,
  ZVEC_GREP_EMBEDDING: process.env.ZVEC_GREP_EMBEDDING,
  ZVEC_GREP_ENDPOINT: process.env.ZVEC_GREP_ENDPOINT,
  ZVEC_GREP_API_KEY: process.env.ZVEC_GREP_API_KEY,
  DASHSCOPE_API_KEY: process.env.DASHSCOPE_API_KEY,
  QWEN_API_KEY: process.env.QWEN_API_KEY,
};
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
process.env.DEV_SANDBOX = "0";
delete process.env.ZVEC_GREP_EMBEDDING;
delete process.env.ZVEC_GREP_ENDPOINT;
delete process.env.ZVEC_GREP_API_KEY;
delete process.env.DASHSCOPE_API_KEY;
delete process.env.QWEN_API_KEY;
after(async () => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(agentDir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

function signal(): AbortSignal {
  return new AbortController().signal;
}


async function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function modelInfo(): Record<string, unknown> {
  return { provider: "local", name: "potion-code-16m-v2", contentKinds: ["code", "text"], maxBatchSize: 16 };
}

function compatibleManifest(graph = true): Record<string, unknown> {
  return {
    sourceRoot: { recordedPath: "/synthetic", recordedUsername: "tester" },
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
    storageGeneration: "11111111-1111-4111-8111-111111111111",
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
        graphIndexing: graph,
      },
    },
  };
}

async function seedIndex(root: string, graph = true): Promise<void> {
  // Pinned zg 0.3.1 workspace layout: manifest.json plus native `index` storage with its own file names.
  await mkdir(join(root, ".zvec-grep", "index"), { recursive: true });
  await writeFile(join(root, ".zvec-grep", "manifest.json"), `${JSON.stringify(compatibleManifest(graph))}\n`);
  await writeFile(join(root, ".zvec-grep", "index", "file-ids.json"), "0123456789");
  await mkdir(join(root, ".zvec-grep", "pi-zg"), { recursive: true });
  await writeFile(join(root, ".zvec-grep", "pi-zg", "scope-keep.ignore"), "private");
}
const MODEL_FINGERPRINT = "7db565dd4d3a5969b4c61568";
const MODEL_REVISION = "e9d2a44ca6a05ac6685f3b23709ea57eb7352d5b";

interface MarkerFileStamp {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

async function completionMarkerFor(
  artifact: string,
  entries: readonly { readonly key: string; readonly path: string }[] = [
    { key: "model.safetensors", path: "model.safetensors" },
    { key: "tokenizer.json", path: "tokenizer/tokenizer.json" },
  ],
  fingerprint = MODEL_FINGERPRINT,
): Promise<string> {
  const files: Record<string, MarkerFileStamp> = {};
  for (const entry of entries) {
    const info = await lstat(join(artifact, entry.path));
    if (!info.isFile()) throw new Error(`fixture file missing: ${entry.path}`);
    files[entry.key] = { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs };
  }
  return completionMarker(files, fingerprint);
}

function completionMarker(files: Record<string, MarkerFileStamp>, fingerprint = MODEL_FINGERPRINT): string {
  return JSON.stringify({ version: 1, fingerprint, files });
}

async function writeCompletionMarker(
  artifact: string,
  entries?: readonly { readonly key: string; readonly path: string }[],
  fingerprint = MODEL_FINGERPRINT,
): Promise<string> {
  const markerPath = join(artifact, `.zvec-grep-artifacts-${fingerprint}.complete`);
  await writeFile(markerPath, await completionMarkerFor(artifact, entries, fingerprint));
  return markerPath;
}

async function seedArtifact(
  cache: string,
  backend: string,
  model: string,
  revision: string,
  files: Readonly<Record<string, string>>,
  fingerprint = MODEL_FINGERPRINT,
): Promise<string> {
  const artifact = join(cache, backend, model, revision);
  await mkdir(artifact, { recursive: true });
  for (const [relativePath, content] of Object.entries(files)) {
    const target = join(artifact, relativePath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await writeCompletionMarker(
    artifact,
    Object.keys(files).map((relativePath) => ({ key: basename(relativePath), path: relativePath })),
    fingerprint,
  );
  return artifact;
}

async function seedModelCache(cache: string, fingerprint = MODEL_FINGERPRINT): Promise<void> {
  await seedArtifact(
    cache,
    "model2vec",
    "minishlab--potion-code-16M-v2",
    MODEL_REVISION,
    {
      "model.safetensors": "weights-12345",
      "tokenizer/tokenizer.json": "{}",
    },
    fingerprint,
  );
}

function cacheContext(cache: string): StorageContext {
  const quoted = cache.replaceAll("'", "'\\''");
  return { commandPrefix: `export ZVEC_GREP_MODEL_CACHE='${quoted}'` };
}

async function withFixture<T>(
  action: (fixture: {
    base: string;
    root: string;
    project: Project;
    cache: string;
    context: StorageContext;
  }) => Promise<T>,
  options: { seed?: boolean; modelCache?: boolean } = {},
): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-storage-"));
  try {
    const root = join(base, "project");
    const cache = join(base, "model-cache");
    await mkdir(root, { recursive: true });
    await mkdir(cache, { recursive: true });
    delete process.env.ZVEC_GREP_MODEL_CACHE;
    if (options.seed !== false) await seedIndex(root);
    if (options.modelCache !== false) await seedModelCache(cache);
    const physical = await import("node:fs/promises").then((fs) => fs.realpath(root));
    return await action({
      base,
      root: physical,
      project: { root: physical, cwd: physical, isGitCheckout: false },
      cache,
      context: cacheContext(cache),
    });
  } finally {
    await rm(base, { recursive: true, force: true });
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
    return { type: "file", bytes: createHash("sha256").update(readFileSync(path)).digest("hex") };
  }
  return { type: "other" };
}

test("storageUsage reports retained project index and verified zg-owned shared model-cache sizes without following links", async () => {
  await withFixture(async ({ root, project, cache, context }) => {
    const usage = await storageUsage(project, context);
    assert.equal(usage.projectRoot, root);
    assert.equal(usage.index.target, "project-index");
    assert.equal(usage.index.path, join(root, ".zvec-grep"));
    assert.equal(usage.index.ownership, "project");
    assert.equal(usage.index.removable, true);
    // manifest JSON + 10-byte pinned index file; extension-private pi-zg files are not index data
    const manifestBytes = Buffer.byteLength(`${JSON.stringify(compatibleManifest(true))}\n`);
    assert.equal(usage.index.bytes, manifestBytes + 10);
    assert.equal(usage.index.files, 2);
    assert.equal(usage.modelCache.target, "model-cache");
    assert.equal(usage.modelCache.path, cache);
    assert.equal(usage.modelCache.ownership, "shared-local");
    assert.equal(usage.modelCache.removable, true);
    assert.ok(usage.modelCache.bytes > 0);
    assert.ok(usage.modelCache.files >= 3);
    assert.equal(usage.totalBytes, usage.index.bytes + usage.modelCache.bytes);
  });
});

test("cleanup requires explicit confirmation and removes only verified index data under lock", async () => {
  await withFixture(async ({ root, project, cache, context }) => {
    await assert.rejects(
      () => cleanup(project, "project-index", false),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_CONFIRMATION",
    );
    await assert.rejects(
      () => cleanup(project, "model-cache", false),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_CONFIRMATION",
    );
    assert.ok(existsSync(join(root, ".zvec-grep", "manifest.json")));
    assert.ok(existsSync(join(cache, "model2vec")));

    await withIndexLock(project, signal(), async () => {});
    const lockBefore = lstatSync(join(root, ".zvec-grep", "pi-zg", "index-lock.sqlite"));
    await cleanup(project, "project-index", true, { expectedTargetPath: join(root, ".zvec-grep") });
    assert.equal(existsSync(join(root, ".zvec-grep", "manifest.json")), false);
    assert.equal(existsSync(join(root, ".zvec-grep", "index")), false);
    assert.equal(existsSync(join(root, ".zvec-grep", "pi-zg", "scope-keep.ignore")), true);
    const lockAfter = lstatSync(join(root, ".zvec-grep", "pi-zg", "index-lock.sqlite"));
    assert.equal(lockAfter.ino, lockBefore.ino);
    assert.ok(existsSync(join(cache, "model2vec")));
    const state = await inspect({ async run() { throw new Error("inspect only"); } }, { root } as Scope, signal());
    assert.equal(state.kind, "absent");

    await cleanup(project, "model-cache", true, { expectedTargetPath: cache, context });
    assert.equal(existsSync(cache), true);
    assert.equal(existsSync(join(cache, "model2vec")), false);
    assert.ok(existsSync(join(root, ".zvec-grep", "pi-zg", "scope-keep.ignore")));
  });
});

test("cleanup rejects remote, incompatible, unknown, ambiguous, linked and unsafe targets without deletion", async () => {
  await withFixture(
    async ({ root, project }) => {
      await writeFile(join(root, ".zvec-grep", "authorization.json"), "[]\n");
      const before = snapshotTree(join(root, ".zvec-grep"));
      await assert.rejects(
        () => cleanup(project, "project-index", true),
        (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
      );
      assert.deepEqual(snapshotTree(join(root, ".zvec-grep")), before);
    },
  );

  await withFixture(async ({ root, project }) => {
    await writeFile(join(root, ".zvec-grep", "unexpected-state.bin"), "data");
    const before = snapshotTree(join(root, ".zvec-grep"));
    await assert.rejects(
      () => cleanup(project, "project-index", true),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
    );
    assert.deepEqual(snapshotTree(join(root, ".zvec-grep")), before);
  });

  await withFixture(async ({ root, project, base }) => {
    const target = join(base, "link-target");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "keep.txt"), "keep");
    await rm(join(root, ".zvec-grep"), { recursive: true, force: true });
    await import("node:fs/promises").then((fs) => fs.symlink(target, join(root, ".zvec-grep")));
    const before = snapshotTree(target);
    await assert.rejects(
      () => cleanup(project, "project-index", true),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_UNSAFE",
    );
    assert.deepEqual(snapshotTree(target), before);
    assert.ok(lstatSync(join(root, ".zvec-grep")).isSymbolicLink());
  });

  await withFixture(async ({ root, project, cache, base, context }) => {
    const target = join(base, "cache-target");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "keep.bin"), "keep");
    await rm(cache, { recursive: true, force: true });
    await import("node:fs/promises").then((fs) => fs.symlink(target, cache));
    const before = snapshotTree(target);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_UNSAFE",
    );
    assert.deepEqual(snapshotTree(target), before);
  });

  await withFixture(async ({ project, root, cache }) => {
    const trap = join(root, "host-env-trap");
    await mkdir(trap, { recursive: true });
    await seedModelCache(trap);
    process.env.ZVEC_GREP_MODEL_CACHE = trap;
    const trapBefore = snapshotTree(trap);
    const before = snapshotTree(root);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: trap }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_DENIED",
    );
    assert.deepEqual(snapshotTree(root), before);
    assert.deepEqual(snapshotTree(trap), trapBefore);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: trap, context: cacheContext(cache) }),
      (error: unknown) => error instanceof StorageError && ["ZG_STORAGE_DENIED", "ZG_STORAGE_BLOCKED"].includes(error.code),
    );
    assert.deepEqual(snapshotTree(trap), trapBefore);
  });

  await withFixture(async ({ project }) => {
    await assert.rejects(
      () => cleanup(project, "everything" as never, true),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_DENIED",
    );
  });
});

test("cleanup refuses an in-use index without deleting while the lock is held", async () => {
  await withFixture(async ({ root, project, cache }) => {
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
    const before = {
      manifest: snapshotTree(join(root, ".zvec-grep", "manifest.json")),
      index: snapshotTree(join(root, ".zvec-grep", "index")),
    };
    const cacheBefore = snapshotTree(cache);
    try {
      await assert.rejects(
        () => cleanup(project, "project-index", true),
        (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BUSY",
      );
    } finally {
      release();
      await holder;
    }
    assert.deepEqual(
      {
        manifest: snapshotTree(join(root, ".zvec-grep", "manifest.json")),
        index: snapshotTree(join(root, ".zvec-grep", "index")),
      },
      before,
    );
    assert.deepEqual(snapshotTree(cache), cacheBefore);
  });
});

test("cleanup never deletes when model cache path is unconfigured and reports the gap", async () => {
  await withFixture(async ({ root, project }) => {
    delete process.env.ZVEC_GREP_MODEL_CACHE;
    const usage = await storageUsage(project);
    assert.equal(usage.modelCache.removable, false);
    assert.equal(usage.modelCache.bytes, 0);
    assert.match(usage.modelCache.reason ?? "", /not configured|unavailable/i);
    const before = snapshotTree(root);
    await assert.rejects(
      () => cleanup(project, "model-cache", true),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_DENIED",
    );
    assert.deepEqual(snapshotTree(root), before);
  }, { modelCache: false });
});

test("model cache cleanup fails closed on unowned or ambiguous targets and preserves unrelated files", async () => {
  await withFixture(async ({ project, cache, context }) => {
    await writeFile(join(cache, "unrelated.txt"), "keep");
    const before = snapshotTree(cache);
    const usage = await storageUsage(project, context);
    assert.equal(usage.modelCache.removable, false);
    assert.match(usage.modelCache.reason ?? "", /ambiguous|unexpected|owned/i);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
    );
    assert.deepEqual(snapshotTree(cache), before);

    await rm(join(cache, "unrelated.txt"));
    const staleTarget = join(cache, "stale-target");
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: staleTarget, context }),
      (error: unknown) =>
        error instanceof StorageError && (error.code === "ZG_STORAGE_DENIED" || error.code === "ZG_STORAGE_BLOCKED"),
    );
    assert.ok(existsSync(join(cache, "model2vec")));

    const artifact = join(cache, "model2vec", "minishlab--potion-code-16M-v2", MODEL_REVISION);
    const marker = join(artifact, `.zvec-grep-artifacts-${MODEL_FINGERPRINT}.complete`);
    await rm(marker);
    const unowned = snapshotTree(cache);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
    );
    assert.deepEqual(snapshotTree(cache), unowned);

    await writeCompletionMarker(artifact);
    await cleanup(project, "model-cache", true, { expectedTargetPath: cache, context });
    assert.equal(existsSync(join(cache, "model2vec")), false);
    assert.equal(existsSync(cache), true);
  });
});

test("shared model cache cleanup fails closed while another project holds its lock", async () => {
  await withFixture(async ({ base, project, cache, context }) => {
    const otherRootRaw = join(base, "other-project");
    await mkdir(otherRootRaw, { recursive: true });
    const otherRoot = await import("node:fs/promises").then((fs) => fs.realpath(otherRootRaw));
    const other: Project = { root: otherRoot, cwd: otherRoot, isGitCheckout: false };
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holder = withModelCacheLock(cache, signal(), async () => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await enteredPromise;
    const before = snapshotTree(cache);
    try {
      await assert.rejects(
        () => cleanup(other, "model-cache", true, { expectedTargetPath: cache, context }),
        (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BUSY",
      );
    } finally {
      release();
      await holder;
    }
    assert.deepEqual(snapshotTree(cache), before);
    assert.ok(existsSync(join(project.root, ".zvec-grep")));
  });
});

test("model cache resolution fails closed without a working configured shell context", async () => {
  await withFixture(async ({ base, root, project, cache }) => {
    const before = snapshotTree(cache);
    const unconfigured = await storageUsage(project);
    assert.equal(unconfigured.modelCache.removable, false);
    assert.equal(unconfigured.modelCache.path, "");
    assert.match(unconfigured.modelCache.reason ?? "", /configured|unavailable/i);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: cache }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_DENIED",
    );

    const brokenContext: StorageContext = { shellPath: "/nonexistent/pi-zg-shell" };
    const failed = await storageUsage(project, brokenContext);
    assert.equal(failed.modelCache.removable, false);
    assert.match(failed.modelCache.reason ?? "", /unavailable|failed|shell/i);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context: brokenContext }),
      (error: unknown) =>
        error instanceof StorageError &&
        ["ZG_STORAGE_DENIED", "ZG_STORAGE_BLOCKED", "ZG_STORAGE_FAILED"].includes(error.code),
    );
    assert.deepEqual(snapshotTree(cache), before);

    const trap = join(root, "configured-host-trap");
    await mkdir(trap, { recursive: true });
    await seedModelCache(trap);
    const trapBefore = snapshotTree(trap);
    process.env.ZVEC_GREP_MODEL_CACHE = trap;
    const context = cacheContext(cache);
    const usage = await storageUsage(project, context);
    assert.equal(usage.modelCache.path, cache);
    assert.equal(usage.modelCache.removable, true);
    await cleanup(project, "model-cache", true, { expectedTargetPath: cache, context });
    assert.equal(existsSync(join(cache, "model2vec")), false);
    assert.deepEqual(snapshotTree(trap), trapBefore);
  });
});


test("model cache cleanup requires verified zg completion inventory and preserves unrelated files", async () => {
  await withFixture(async ({ project, cache, context }) => {
    const artifact = join(cache, "model2vec", "minishlab--potion-code-16M-v2", MODEL_REVISION);
    const marker = join(artifact, `.zvec-grep-artifacts-${MODEL_FINGERPRINT}.complete`);

    // The real pinned zg marker always records non-empty file metadata.
    await writeFile(marker, completionMarker({}));
    let before = snapshotTree(cache);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
    );
    assert.deepEqual(snapshotTree(cache), before);

    const forged = JSON.parse(await completionMarkerFor(artifact)) as {
      version: number;
      fingerprint: string;
      files: Record<string, MarkerFileStamp>;
    };
    forged.files["model.safetensors"] = {
      ...forged.files["model.safetensors"]!,
      size: forged.files["model.safetensors"]!.size + 1,
    };
    await writeFile(marker, JSON.stringify(forged));
    before = snapshotTree(cache);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
    );
    assert.deepEqual(snapshotTree(cache), before);

    const missing = JSON.parse(await completionMarkerFor(artifact)) as {
      version: number;
      fingerprint: string;
      files: Record<string, MarkerFileStamp>;
    };
    missing.files["missing-artifact.bin"] = { ...missing.files["model.safetensors"]! };
    await writeFile(marker, JSON.stringify(missing));
    before = snapshotTree(cache);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
    );
    assert.deepEqual(snapshotTree(cache), before);

    await writeCompletionMarker(artifact);
    const generatedConfig = join(artifact, "tokenizer", "tokenizer_config.json");
    const unrelated = join(artifact, "unrelated.bin");
    await writeFile(generatedConfig, '{"tokenizer_class":"PreTrainedTokenizer"}\n');
    await writeFile(unrelated, "unrelated-data");
    await cleanup(project, "model-cache", true, { expectedTargetPath: cache, context });
    assert.equal(existsSync(join(artifact, "model.safetensors")), false);
    assert.equal(existsSync(join(artifact, "tokenizer", "tokenizer.json")), false);
    assert.equal(existsSync(marker), false);
    assert.equal(await readFile(generatedConfig, "utf8"), '{"tokenizer_class":"PreTrainedTokenizer"}\n');
    assert.equal(await readFile(unrelated, "utf8"), "unrelated-data");
    assert.equal(existsSync(cache), true);
  });
});

test("model cache cleanup compares host and shell object identity and rejects unsafe ancestors", async () => {
  await withFixture(async ({ project, cache, context }) => {
    const spoofed: StorageContext = {
      commandPrefix: `${cacheContext(cache).commandPrefix}\nstat() { printf '1:1\\n'; }`,
    };
    const before = snapshotTree(cache);
    const usage = await storageUsage(project, spoofed);
    assert.equal(usage.modelCache.removable, false);
    assert.match(usage.modelCache.reason ?? "", /visible|inaccessible|identity|different|object/i);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context: spoofed }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
    );
    assert.deepEqual(snapshotTree(cache), before);
  });

  await withFixture(async ({ base, project, cache }) => {
    const linkedParent = join(base, "linked-parent");
    await symlink(base, linkedParent);
    const linkedCache = join(linkedParent, "model-cache");
    const linkedContext = cacheContext(linkedCache);
    const before = snapshotTree(cache);
    const usage = await storageUsage(project, linkedContext);
    assert.equal(usage.modelCache.removable, false);
    assert.match(usage.modelCache.reason ?? "", /symbolic|ancestor|unsafe|link/i);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: linkedCache, context: linkedContext }),
      (error: unknown) =>
        error instanceof StorageError && ["ZG_STORAGE_UNSAFE", "ZG_STORAGE_BLOCKED"].includes(error.code),
    );
    assert.deepEqual(snapshotTree(cache), before);
  });
});

test("active index queries and shared model consumers exclude cleanup without serializing searches", async () => {
  await withFixture(async ({ root, project, cache }) => {
    const scope = await compileScope(root);
    const inert: Engine = {
      async run() {
        throw new Error("inspect only");
      },
    };
    const state = await inspect(inert, scope, signal());
    assert.equal(state.kind, "compatible-local");
    if (state.kind !== "compatible-local") throw new Error("fixture index must be compatible");
    const generation: Generation = {
      root: scope.root,
      model: state.model,
      graph: state.graph,
      scopeFingerprint: scope.fingerprint,
      scanIdentity: state.scanIdentity,
      storageGeneration: state.storageGeneration,
      manifestRevision: state.manifestRevision,
    };

    let entered = 0;
    let release!: () => void;
    let bothEntered!: () => void;
    const both = new Promise<void>((resolve) => {
      bothEntered = resolve;
    });
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shell = createLocalShell({ commandPrefix: cacheContext(cache).commandPrefix });
    const engine: Engine = {
      shell,
      async run() {
        entered += 1;
        if (entered === 2) bothEntered();
        await releasePromise;
        return { exitCode: 0, output: "No matches.\n", stderr: "", truncated: false };
      },
    };
    const runQuery = () =>
      query(engine, scope, generation, { kind: "search", hybrid: "marker" }, signal());
    const first = runQuery();
    const second = runQuery();
    await withTimeout(both, 3_000, "independent searches must share read access concurrently");

    const manifestBefore = snapshotTree(join(root, ".zvec-grep", "manifest.json"));
    const indexBefore = snapshotTree(join(root, ".zvec-grep", "index"));
    const cacheBefore = snapshotTree(cache);
    try {
      await assert.rejects(
        () =>
          cleanup(project, "project-index", true, {
            expectedTargetPath: join(root, ".zvec-grep"),
            lockTimeoutMs: 25,
          }),
        (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BUSY",
      );
      await assert.rejects(
        () =>
          cleanup(project, "model-cache", true, {
            expectedTargetPath: cache,
            context: cacheContext(cache),
            lockTimeoutMs: 25,
          }),
        (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BUSY",
      );
    } finally {
      release();
    }
    await Promise.all([first, second]);
    assert.deepEqual(snapshotTree(join(root, ".zvec-grep", "manifest.json")), manifestBefore);
    assert.deepEqual(snapshotTree(join(root, ".zvec-grep", "index")), indexBefore);
    assert.deepEqual(snapshotTree(cache), cacheBefore);

    await cleanup(project, "project-index", true, {
      expectedTargetPath: join(root, ".zvec-grep"),
      lockTimeoutMs: 25,
    });
    assert.equal(existsSync(join(root, ".zvec-grep", "manifest.json")), false);
    assert.equal(existsSync(join(root, ".zvec-grep", "index")), false);
    assert.equal(existsSync(join(root, ".zvec-grep", "pi-zg", "scope-keep.ignore")), true);

    await cleanup(project, "model-cache", true, {
      expectedTargetPath: cache,
      context: cacheContext(cache),
      lockTimeoutMs: 25,
    });
    assert.equal(existsSync(cache), true);
    assert.equal(existsSync(join(cache, "model2vec")), false);
  });
});

test("active index builds hold shared model use against cache cleanup", async () => {
  await withFixture(
    async ({ root, project, cache }) => {
      const settings = await loadSettings(project);
      const scope = await compileScope(root);
      let release!: () => void;
      let entered!: () => void;
      const enteredPromise = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const releasePromise = new Promise<void>((resolve) => {
        release = resolve;
      });
      const shell = createLocalShell({ commandPrefix: cacheContext(cache).commandPrefix });
      const engine: Engine = {
        shell,
        async run() {
          entered();
          await releasePromise;
          return { exitCode: 1, output: "", stderr: "stubbed build failure", truncated: false };
        },
      };
      const build = ensureIndex(engine, project, settings, scope, "auto", signal(), () => {});
      build.catch(() => {});
      await withTimeout(enteredPromise, 3_000, "index build must reach the engine while holding its shared model lock");
      const before = snapshotTree(cache);
      try {
        await assert.rejects(
          () =>
            cleanup(project, "model-cache", true, {
              expectedTargetPath: cache,
              context: cacheContext(cache),
              lockTimeoutMs: 25,
            }),
          (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BUSY",
        );
        assert.deepEqual(snapshotTree(cache), before);
      } finally {
        release();
      }
      await assert.rejects(
        build,
        (error: unknown) => {
          assert.ok(error instanceof IndexBuildError);
          assert.equal(error.code, "ZG_INDEX_FAILED");
          assert.doesNotMatch(error.message, /stubbed build failure|stderr/i);
          return true;
        },
      );
    },
    { seed: false },
  );
});

test("index scope rescans hold shared model use against cache cleanup", async () => {
  await withFixture(async ({ root, project, cache }) => {
    const legacyManifest = compatibleManifest(true);
    legacyManifest.scan = {
      ...(legacyManifest.scan as Record<string, unknown>),
      ignore_files: [{ location: "workspace", path: { components: [".zvec-grep", "pi-zg", "scope-legacy.ignore"] } }],
      nested_git: false,
    };
    await writeFile(join(root, ".zvec-grep", "manifest.json"), `${JSON.stringify(legacyManifest)}\n`);
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const shell = createLocalShell({ commandPrefix: cacheContext(cache).commandPrefix });
    const progressLines: string[] = [];
    const invocations: (readonly string[])[] = [];
    const engine: Engine = {
      shell,
      async run(_runRoot, argv) {
        invocations.push([...argv]);
        entered();
        await releasePromise;
        return { exitCode: 0, output: "", stderr: "", truncated: false };
      },
    };
    const rescan = ensureIndex(engine, project, settings, scope, "auto", signal(), (line) => {
      progressLines.push(line);
    });
    rescan.catch(() => {});
    await withTimeout(enteredPromise, 3_000, "index rescan must reach the engine while holding its shared model lock");
    // The engine call under test is a scope rescan: an incremental --index that can embed newly included files.
    assert.ok(progressLines.some((line) => /scan rules/i.test(line)), `expected a scan action, saw ${JSON.stringify(progressLines)}`);
    const scanArgv = invocations[0]!;
    assert.ok(scanArgv.includes("--index"));
    assert.equal(scanArgv.includes("--rebuild"), false);
    assert.equal(scanArgv.includes("--graph"), false);

    const before = snapshotTree(cache);
    try {
      await assert.rejects(
        () =>
          cleanup(project, "model-cache", true, {
            expectedTargetPath: cache,
            context: cacheContext(cache),
            lockTimeoutMs: 25,
          }),
        (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BUSY",
      );
      assert.deepEqual(snapshotTree(cache), before);
    } finally {
      release();
    }
    await rescan.catch(() => {});
  });
});

test("cleanup acquisition timeout is honored before deletion and does not prevent later cleanup", async () => {
  await withFixture(async ({ project, cache, context }) => {
    let release!: () => void;
    let entered!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const holder = withModelCacheLock(cache, signal(), async () => {
      entered();
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    await enteredPromise;
    const before = snapshotTree(cache);
    try {
      const started = performance.now();
      await assert.rejects(
        () =>
          cleanup(project, "model-cache", true, {
            expectedTargetPath: cache,
            context,
            lockTimeoutMs: 10,
          }),
        (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BUSY",
      );
      assert.ok(performance.now() - started < 500, "cleanup must honor the configured acquisition timeout");
      assert.deepEqual(snapshotTree(cache), before);
    } finally {
      release();
      await holder;
    }

    const options: CleanupOptions = { expectedTargetPath: cache, context, lockTimeoutMs: 10 };
    await cleanup(project, "model-cache", true, options);
    assert.equal(existsSync(join(cache, "model2vec")), false);
  });
});

test("slow model cache cleanup outlives the acquisition timeout and preserves unrelated data", async () => {
  await withFixture(async ({ project, cache, context }) => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 400; index += 1) {
      files[`file-${index}.bin`] = "x";
    }
    const artifact = await seedArtifact(cache, "model2vec", "slow-model", MODEL_REVISION, files);
    const unrelated = join(artifact, "keep-unrelated.txt");
    await writeFile(unrelated, "keep");
    const started = performance.now();
    await cleanup(project, "model-cache", true, {
      expectedTargetPath: cache,
      context,
      lockTimeoutMs: 1,
    });
    const elapsed = performance.now() - started;
    assert.ok(elapsed > 1, `cleanup deletion should exceed the acquisition timeout (${elapsed}ms)`);
    assert.equal(existsSync(join(artifact, "file-0.bin")), false);
    assert.equal(existsSync(join(artifact, `.zvec-grep-artifacts-${MODEL_FINGERPRINT}.complete`)), false);
    assert.equal(await readFile(unrelated, "utf8"), "keep");
  });
});

test("model cache cleanup reports partial deletion accurately when a later owned file cannot be removed", async () => {
  await withFixture(
    async ({ project, cache, context }) => {
      const artifactA = await seedArtifact(cache, "model2vec", "a-model", MODEL_REVISION, {
        "a.bin": "a",
      });
      const artifactB = await seedArtifact(cache, "model2vec", "b-model", MODEL_REVISION, {
        "b.bin": "b",
      });
      await chmod(artifactB, 0o500);
      try {
        await assert.rejects(
          () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context }),
          (error: unknown) =>
            error instanceof StorageError &&
            error.code === "ZG_STORAGE_FAILED" &&
            /partial/i.test(error.message),
        );
        assert.equal(existsSync(join(artifactA, "a.bin")), false);
        assert.equal(existsSync(join(artifactB, "b.bin")), true);
        assert.equal(existsSync(join(cache, "model2vec")), true);
      } finally {
        await chmod(artifactB, 0o700);
      }
    },
    { modelCache: false },
  );
});

interface ModelCacheChildConfig {
  mode: "hold-read" | "cleanup" | "invocation";
  cache: string;
  root: string;
  resultFile: string;
  readyFile?: string;
  releaseFile?: string;
  lockTimeoutMs?: number;
  binary?: string;
  seed?: string;
  nodeLock?: boolean;
  commandPrefix?: string;
  /** Cleanup mode: complete configured-shell command prefix (overrides the exported cache path). */
  cleanupCommandPrefix?: string;
}

interface ModelCacheChildResult {
  status: "done" | "error";
  pid: number;
  code?: string;
  message?: string;
  modelCachePath?: string;
}

interface LaunchedModelCacheChild {
  child: ChildProcess;
  result: Promise<ModelCacheChildResult>;
  stderr: () => string;
}

function launchModelCacheChild(config: ModelCacheChildConfig, agentDir: string): LaunchedModelCacheChild {
  const child = spawn(
    process.execPath,
    [MODEL_CACHE_CHILD, join(dirname(config.resultFile), `${basename(config.resultFile)}.config.json`)],
    { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, PI_CODING_AGENT_DIR: agentDir } },
  );
  if (child.pid === undefined) throw new Error("model cache child did not start");
  let stderrText = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString();
  });
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  const result = (async (): Promise<ModelCacheChildResult> => {
    const guard = new Promise<"timeout">((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve("timeout");
      }, 20_000);
      timer.unref();
    });
    const outcome = await Promise.race([exited.then(() => "exited" as const), guard]);
    if (outcome === "timeout") throw new Error(`timed out waiting for model cache child: stderr=${stderrText}`);
    try {
      return JSON.parse(await readFile(config.resultFile, "utf8")) as ModelCacheChildResult;
    } catch (error) {
      throw new Error(`model cache child wrote no result (${(error as Error).message}): stderr=${stderrText}`);
    }
  })();
  void result.catch(() => {});
  return { child, result, stderr: () => stderrText };
}

async function writeChildConfig(path: string, config: ModelCacheChildConfig): Promise<void> {
  await writeFile(path, `${JSON.stringify(config)}\n`);
}

test("two sessions with different agent directories coordinate one shared model cache", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-storage-cross-agent-"));
  const children: ChildProcess[] = [];
  try {
    const rootRaw = join(base, "project");
    const cache = join(base, "model-cache");
    const agentA = join(base, "agent-a");
    const agentB = join(base, "agent-b");
    await mkdir(rootRaw, { recursive: true });
    await mkdir(cache, { recursive: true });
    await mkdir(agentA, { recursive: true });
    await mkdir(agentB, { recursive: true });
    await seedIndex(rootRaw);
    await seedModelCache(cache);
    const root = await realpath(rootRaw);
    const readyFile = join(base, "reader-ready");
    const releaseFile = join(base, "reader-release");
    const readerResult = join(base, "reader-result.json");
    const cleanupResult = join(base, "cleanup-result.json");

    await writeChildConfig(join(base, "reader-result.json.config.json"), {
      mode: "hold-read",
      cache,
      root,
      resultFile: readerResult,
      readyFile,
      releaseFile,
    });
    const reader = launchModelCacheChild(
      { mode: "hold-read", cache, root, resultFile: readerResult, readyFile, releaseFile },
      agentA,
    );
    children.push(reader.child);
    await waitForFile(readyFile, 10_000);

    const before = snapshotTree(cache);
    await writeChildConfig(join(base, "cleanup-result.json.config.json"), {
      mode: "cleanup",
      cache,
      root,
      resultFile: cleanupResult,
      lockTimeoutMs: 250,
    });
    const cleaner = launchModelCacheChild({ mode: "cleanup", cache, root, resultFile: cleanupResult, lockTimeoutMs: 250 }, agentB);
    children.push(cleaner.child);
    const cleanupOutcome = await cleaner.result;
    assert.equal(
      cleanupOutcome.status,
      "error",
      `a confirmed cleanup in another agent directory deleted a cache that was in use: ${JSON.stringify(cleanupOutcome)} ${cleaner.stderr()}`,
    );
    assert.equal(cleanupOutcome.code, "ZG_STORAGE_BUSY");
    assert.deepEqual(snapshotTree(cache), before);

    await writeFile(releaseFile, "release\n");
    const readerOutcome = await reader.result;
    assert.equal(readerOutcome.status, "done", `${JSON.stringify(readerOutcome)} ${reader.stderr()}`);

    // Coordination must not permanently block a later confirmed cleanup once no session uses the cache.
    const project: Project = { root, cwd: root, isGitCheckout: false };
    await cleanup(project, "model-cache", true, {
      expectedTargetPath: cache,
      context: cacheContext(cache),
      lockTimeoutMs: 2_000,
    });
    assert.equal(existsSync(join(cache, "model2vec")), false);
    assert.equal(existsSync(cache), true);
  } finally {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await rm(base, { recursive: true, force: true });
  }
});

test("model cache cleanup refuses when shared coordination cannot be assured, without deleting or creating host state", async () => {
  await withFixture(async ({ base, project, cache, context }) => {
    const before = snapshotTree(cache);
    await chmod(base, 0o500);
    try {
      await assert.rejects(
        () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context, lockTimeoutMs: 250 }),
        (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
      );
      assert.deepEqual(snapshotTree(cache), before);
      assert.equal(existsSync(join(base, ".pi-zg-cache-locks")), false);

      // Ordinary execution keeps working when the shared lock identity cannot be established.
      const held = await withModelCacheReadLock(cache, signal(), async () => "held");
      assert.equal(held, "held");
    } finally {
      await chmod(base, 0o700);
    }

    // A cache path whose parent is not visible to this process must never create host directories.
    const absentParent = join(base, "absent-parent");
    await withModelCacheReadLock(join(absentParent, "models"), signal(), async () => {});
    assert.equal(existsSync(absentParent), false);
  });
});

async function seedPinnedNativeLayout(root: string): Promise<void> {
  // Mirrors a real pinned zg 0.3.1 workspace (graph on/off) observed from synthetic builds.
  const storage = join(root, ".zvec-grep");
  const rocksdbFiles = ["CURRENT", "IDENTITY", "LOCK", "LOG", "MANIFEST-000005", "OPTIONS-000033", "000004.log", "000018.sst"];
  await mkdir(join(storage, "locks"), { recursive: true });
  for (const name of ["home", "read-cache", "write-intent"]) {
    await writeFile(join(storage, "locks", name), "");
  }
  const directories = join(storage, "index", "directories");
  await mkdir(join(directories, "0", "scalar.index.1.rocksdb"), { recursive: true });
  await mkdir(join(directories, "idmap.0"), { recursive: true });
  await writeFile(join(directories, "LOCK"), "");
  await writeFile(join(directories, "del.0"), "");
  for (const name of rocksdbFiles) {
    await writeFile(join(directories, "idmap.0", name), "idmap");
    await writeFile(join(directories, "0", "scalar.index.1.rocksdb", name), "scalar");
  }
  await writeFile(join(directories, "0", "scalar.0.ipc"), "shard");
  const fragments = join(storage, "index", "fragments_bf8b");
  await mkdir(join(fragments, "3", "fts.3.rocksdb"), { recursive: true });
  await mkdir(join(fragments, "3", "scalar.index.1.rocksdb"), { recursive: true });
  await writeFile(join(fragments, "LOCK"), "");
  await writeFile(join(fragments, "del.0"), "");
  await writeFile(join(fragments, "manifest.6"), "");
  for (const name of rocksdbFiles) {
    await writeFile(join(fragments, "3", "fts.3.rocksdb", name), "fts");
    await writeFile(join(fragments, "3", "scalar.index.1.rocksdb", name), "scalar");
  }
  await writeFile(join(fragments, "3", "embedding.index.2.proxima"), "vector");
  await mkdir(join(storage, "index", "graph"), { recursive: true });
  await writeFile(join(storage, "index", "graph", "graph.sqlite"), "graph");
  await writeFile(join(storage, "index", "schema.json"), "{}");
  await writeFile(join(storage, "index", "storage.lock"), "");
}

interface RefusalScenario {
  readonly label: string;
  readonly mutate: (storage: string) => Promise<void>;
  readonly code: "ZG_STORAGE_BLOCKED" | "ZG_STORAGE_UNSAFE";
}

async function refusesCleanupWithoutDeleting(scenarios: readonly RefusalScenario[]): Promise<void> {
  for (const scenario of scenarios) {
    await withFixture(
      async ({ root, project }) => {
        const storage = join(root, ".zvec-grep");
        await seedPinnedNativeLayout(root);
        await scenario.mutate(storage);
        // The extension's own lock artifact already exists, so the snapshot below only changes on deletion.
        await withIndexLock(project, signal(), async () => {});
        const before = snapshotTree(storage);
        await assert.rejects(
          () => cleanup(project, "project-index", true, { expectedTargetPath: storage }),
          (error: unknown) => {
            assert.ok(error instanceof StorageError, `${scenario.label}: expected a StorageError, got ${String(error)}`);
            assert.equal(error.code, scenario.code, `${scenario.label}: wrong refusal code`);
            return true;
          },
        );
        assert.deepEqual(snapshotTree(storage), before, `${scenario.label}: cleanup must delete nothing`);
      },
      {},
    );
  }
}

test("project index cleanup removes a pinned native layout and keeps extension artifacts", async () => {
  await withFixture(async ({ root, project }) => {
    await seedPinnedNativeLayout(root);
    const storage = join(root, ".zvec-grep");
    await withIndexLock(project, signal(), async () => {});
    const lockBefore = lstatSync(join(root, ".zvec-grep", "pi-zg", "index-lock.sqlite"));

    await cleanup(project, "project-index", true, { expectedTargetPath: storage });

    assert.equal(existsSync(join(storage, "manifest.json")), false);
    assert.equal(existsSync(join(storage, "index")), false);
    assert.equal(existsSync(join(storage, "locks")), false);
    assert.equal(existsSync(join(storage, "pi-zg", "scope-keep.ignore")), true);
    const lockAfter = lstatSync(join(storage, "pi-zg", "index-lock.sqlite"));
    assert.equal(lockAfter.ino, lockBefore.ino);
  });
});

test("project index cleanup reports partial deletion when a verified file cannot be removed", async () => {
  await withFixture(async ({ root, project }) => {
    await seedPinnedNativeLayout(root);
    const storage = join(root, ".zvec-grep");
    const graphDir = join(storage, "index", "graph");
    await chmod(graphDir, 0o555);
    try {
      await assert.rejects(
        () => cleanup(project, "project-index", true, { expectedTargetPath: storage }),
        (error: unknown) =>
          error instanceof StorageError && error.code === "ZG_STORAGE_FAILED" && /partial/i.test(error.message),
      );
      // Verified files removed before the failure are gone; the file that cannot be unlinked and every directory
      // still holding it stay, and extension artifacts are never touched.
      assert.equal(existsSync(join(storage, "index", "directories", "idmap.0", "CURRENT")), false);
      assert.equal(existsSync(join(storage, "index", "graph", "graph.sqlite")), true);
      assert.equal(existsSync(graphDir), true);
      assert.equal(existsSync(join(storage, "manifest.json")), true);
      assert.equal(existsSync(join(storage, "pi-zg", "scope-keep.ignore")), true);
    } finally {
      await chmod(graphDir, 0o755);
    }
  });
});

test("project index cleanup refuses unrecognized nested data and malformed entries before deleting anything", async () => {
  const scenarios: {
    readonly label: string;
    readonly mutate: (storage: string) => Promise<void>;
    readonly code: "ZG_STORAGE_BLOCKED" | "ZG_STORAGE_UNSAFE";
  }[] = [
    {
      label: "unrelated file inside the index directory",
      mutate: async (storage) => writeFile(join(storage, "index", "user-notes.md"), "keep"),
      code: "ZG_STORAGE_BLOCKED",
    },
    {
      label: "unrelated nested directory inside an accepted index family",
      mutate: async (storage) => {
        await mkdir(join(storage, "index", "directories", "keep"), { recursive: true });
        await writeFile(join(storage, "index", "directories", "keep", "user.md"), "keep");
      },
      code: "ZG_STORAGE_BLOCKED",
    },
    {
      label: "unrecognized workspace lock entry",
      mutate: async (storage) => writeFile(join(storage, "locks", "build"), ""),
      code: "ZG_STORAGE_BLOCKED",
    },
    {
      label: "hidden entry inside the index directory",
      mutate: async (storage) => writeFile(join(storage, "index", ".keep"), "keep"),
      code: "ZG_STORAGE_BLOCKED",
    },
    {
      label: "pinned file name used as a directory",
      mutate: async (storage) => {
        await rm(join(storage, "index", "schema.json"), { force: true });
        await mkdir(join(storage, "index", "schema.json"), { recursive: true });
      },
      code: "ZG_STORAGE_UNSAFE",
    },
    {
      label: "symbolic link inside the index directory",
      mutate: async (storage) => {
        await rm(join(storage, "index", "storage.lock"), { force: true });
        await symlink(join(storage, "manifest.json"), join(storage, "index", "storage.lock"));
      },
      code: "ZG_STORAGE_UNSAFE",
    },
    {
      label: "native temporary build state",
      mutate: async (storage) => {
        await mkdir(join(storage, "temp"), { recursive: true });
        await writeFile(join(storage, "temp", "build.json"), "{}");
      },
      code: "ZG_STORAGE_BLOCKED",
    },
    {
      label: "native optimize retry marker",
      mutate: async (storage) => writeFile(join(storage, "index", "optimize.pending"), "{}"),
      code: "ZG_STORAGE_BLOCKED",
    },
  ];

  await refusesCleanupWithoutDeleting(scenarios);
});

test("project index cleanup refuses recognized native names outside their proven locations before deleting anything", async () => {
  // Every entry below is built only from names the pinned native layout recognizes somewhere, placed where no
  // real pinned zg 0.3.1 workspace puts it, so a name-only check accepts and deletes them.
  await refusesCleanupWithoutDeleting([
    {
      label: "RocksDB log name at the index root",
      mutate: async (storage) => writeFile(join(storage, "index", "LOG"), "keep"),
      code: "ZG_STORAGE_BLOCKED",
    },
    {
      label: "RocksDB table name inside the graph directory",
      mutate: async (storage) => writeFile(join(storage, "index", "graph", "000018.sst"), "keep"),
      code: "ZG_STORAGE_BLOCKED",
    },
    {
      label: "fragments directory whose token is not four hex characters",
      mutate: async (storage) => {
        await mkdir(join(storage, "index", "fragments_zzzz", "0"), { recursive: true });
        await writeFile(join(storage, "index", "fragments_zzzz", "0", "scalar.0.ipc"), "keep");
      },
      code: "ZG_STORAGE_BLOCKED",
    },
    {
      label: "fragments directory whose hex token is longer than four characters",
      mutate: async (storage) => {
        await mkdir(join(storage, "index", "fragments_bf8bcafe", "0"), { recursive: true });
        await writeFile(join(storage, "index", "fragments_bf8bcafe", "0", "scalar.0.ipc"), "keep");
      },
      code: "ZG_STORAGE_BLOCKED",
    },
    {
      label: "arbitrary-prefix shard file inside a numeric shard",
      mutate: async (storage) => writeFile(join(storage, "index", "directories", "0", "private.1.ipc"), "keep"),
      code: "ZG_STORAGE_BLOCKED",
    },
    {
      label: "full-text collection outside the fragments family",
      mutate: async (storage) => {
        await mkdir(join(storage, "index", "entities", "0", "fts.1.rocksdb"), { recursive: true });
        await writeFile(join(storage, "index", "entities", "0", "fts.1.rocksdb", "CURRENT"), "keep");
      },
      code: "ZG_STORAGE_BLOCKED",
    },
  ]);
});

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const MODEL_CACHE_SEEDER = join(TEST_DIR, "fixtures", "seed-model-cache.ts");

/**
 * Stand-in for the native binary: it runs inside the real configured-shell invocation the production engine
 * builds, populates the configured cache on first use, and stays in use until the release file appears.
 */
async function writeStandInBinary(
  base: string,
  name: string,
  options: { readonly cache: string; readonly ready: string; readonly release: string },
): Promise<string> {
  const file = join(base, name);
  await writeFile(
    file,
    [
      "#!/bin/bash",
      `CACHE=${shellQuote(options.cache)}`,
      `READY=${shellQuote(options.ready)}`,
      `RELEASE=${shellQuote(options.release)}`,
      `if [ ! -d "$CACHE/model2vec" ]; then ${shellQuote(process.execPath)} ${shellQuote(MODEL_CACHE_SEEDER)} "$CACHE" || exit 1; fi`,
      `: > "$READY"`,
      `while [ ! -e "$RELEASE" ]; do sleep 0.05; done`,
      `printf 'stand-in-ok'`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  await chmod(file, 0o755);
  return file;
}

/** A PATH with every tool a configured-shell probe and invocation needs except kernel cache locking. */
async function binWithoutFlock(base: string): Promise<string> {
  const bin = join(base, "bin-without-flock");
  await mkdir(bin, { recursive: true });
  for (const tool of ["stat", "wc", "sleep", "mkdir", "cp", "head", "cat", "grep", "dirname", "basename"]) {
    const resolved = (process.env.PATH ?? "")
      .split(":")
      .filter((entry) => entry.length > 0)
      .map((entry) => join(entry, tool))
      .find((candidate) => existsSync(candidate));
    if (resolved !== undefined) await symlink(resolved, join(bin, tool));
  }
  return bin;
}

async function launchInvocationChild(
  options: {
    readonly base: string;
    readonly root: string;
    readonly cache: string;
    readonly agentDir: string;
    readonly name: string;
    readonly nodeLock: boolean;
    readonly commandPrefix?: string;
  },
): Promise<LaunchedModelCacheChild & { readonly readyFile: string; readonly releaseFile: string }> {
  const readyFile = join(options.base, `${options.name}-ready`);
  const releaseFile = join(options.base, `${options.name}-release`);
  const resultFile = join(options.base, `${options.name}-result.json`);
  const binary = await writeStandInBinary(options.base, `${options.name}-stand-in.sh`, {
    cache: options.cache,
    ready: readyFile,
    release: releaseFile,
  });
  const config: ModelCacheChildConfig = {
    mode: "invocation",
    cache: options.cache,
    root: options.root,
    resultFile,
    readyFile,
    releaseFile,
    binary,
    nodeLock: options.nodeLock,
    ...(options.commandPrefix !== undefined ? { commandPrefix: options.commandPrefix } : {}),
  };
  await writeChildConfig(join(options.base, `${options.name}-result.json.config.json`), config);
  return { ...launchModelCacheChild(config, options.agentDir), readyFile, releaseFile };
}

async function launchCleanupChild(options: {
  readonly base: string;
  readonly root: string;
  readonly cache: string;
  readonly agentDir: string;
  readonly lockTimeoutMs: number;
  readonly commandPrefix?: string;
}): Promise<LaunchedModelCacheChild> {
  const resultFile = join(options.base, "cleanup-result.json");
  const config: ModelCacheChildConfig = {
    mode: "cleanup",
    cache: options.cache,
    root: options.root,
    resultFile,
    lockTimeoutMs: options.lockTimeoutMs,
    ...(options.commandPrefix !== undefined ? { cleanupCommandPrefix: options.commandPrefix } : {}),
  };
  await writeChildConfig(join(options.base, "cleanup-result.json.config.json"), config);
  return launchModelCacheChild(config, options.agentDir);
}

function killChildren(children: readonly ChildProcess[]): void {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

test("a first-use invocation whose cache parent does not exist yet excludes a confirmed cleanup from another session", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-storage-first-use-"));
  const children: ChildProcess[] = [];
  try {
    const rootRaw = join(base, "project");
    const absentParent = join(base, "first-use");
    const cache = join(absentParent, "models");
    const agentA = join(base, "agent-a");
    const agentB = join(base, "agent-b");
    await mkdir(rootRaw, { recursive: true });
    await mkdir(agentA, { recursive: true });
    await mkdir(agentB, { recursive: true });
    await seedIndex(rootRaw);
    const root = await realpath(rootRaw);
    assert.equal(existsSync(absentParent), false, "the cache parent must not exist when the reader starts");

    const reader = await launchInvocationChild({ base, root, cache, agentDir: agentA, name: "reader", nodeLock: true });
    children.push(reader.child);
    await waitForFile(reader.readyFile, 10_000);
    assert.equal(existsSync(cache), true, "the invocation created and populated its configured cache");

    const before = snapshotTree(cache);
    const cleaner = await launchCleanupChild({ base, root, cache, agentDir: agentB, lockTimeoutMs: 250 });
    children.push(cleaner.child);
    const cleanupOutcome = await cleaner.result;
    assert.equal(
      cleanupOutcome.status,
      "error",
      `a confirmed cleanup deleted a cache an in-flight invocation was using: ${JSON.stringify(cleanupOutcome)} ${cleaner.stderr()}`,
    );
    assert.equal(cleanupOutcome.code, "ZG_STORAGE_BUSY");
    assert.deepEqual(snapshotTree(cache), before);

    await writeFile(reader.releaseFile, "release\n");
    const readerOutcome = await reader.result;
    assert.equal(readerOutcome.status, "done", `${JSON.stringify(readerOutcome)} ${reader.stderr()}`);

    const project: Project = { root, cwd: root, isGitCheckout: false };
    await cleanup(project, "model-cache", true, {
      expectedTargetPath: cache,
      context: cacheContext(cache),
      lockTimeoutMs: 2_000,
    });
    assert.equal(existsSync(join(cache, "model2vec")), false);
    assert.equal(existsSync(cache), true);
  } finally {
    killChildren(children);
    await rm(base, { recursive: true, force: true });
  }
});

test("an invocation alone, without any process-private lock, excludes a confirmed cleanup while it uses the cache", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-storage-invocation-only-"));
  const children: ChildProcess[] = [];
  try {
    const rootRaw = join(base, "project");
    const cache = join(base, "model-cache");
    const agentA = join(base, "agent-a");
    const agentB = join(base, "agent-b");
    await mkdir(rootRaw, { recursive: true });
    await mkdir(cache, { recursive: true });
    await mkdir(agentA, { recursive: true });
    await mkdir(agentB, { recursive: true });
    await seedIndex(rootRaw);
    await seedModelCache(cache);
    const root = await realpath(rootRaw);

    const reader = await launchInvocationChild({ base, root, cache, agentDir: agentA, name: "reader", nodeLock: false });
    children.push(reader.child);
    await waitForFile(reader.readyFile, 10_000);

    const before = snapshotTree(cache);
    const cleaner = await launchCleanupChild({ base, root, cache, agentDir: agentB, lockTimeoutMs: 250 });
    children.push(cleaner.child);
    const cleanupOutcome = await cleaner.result;
    assert.equal(
      cleanupOutcome.status,
      "error",
      `a confirmed cleanup deleted a cache an invocation was using: ${JSON.stringify(cleanupOutcome)} ${cleaner.stderr()}`,
    );
    assert.equal(cleanupOutcome.code, "ZG_STORAGE_BUSY");
    assert.deepEqual(snapshotTree(cache), before);

    await writeFile(reader.releaseFile, "release\n");
    assert.equal((await reader.result).status, "done");
  } finally {
    killChildren(children);
    await rm(base, { recursive: true, force: true });
  }
});

test("two sessions reaching one physical model cache through different absolute paths exclude each other", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-storage-alias-"));
  const children: ChildProcess[] = [];
  try {
    const rootRaw = join(base, "project");
    const realCache = join(base, "real-models");
    const aliasCache = join(base, "alias-models");
    const agentA = join(base, "agent-a");
    const agentB = join(base, "agent-b");
    await mkdir(rootRaw, { recursive: true });
    await mkdir(realCache, { recursive: true });
    await mkdir(agentA, { recursive: true });
    await mkdir(agentB, { recursive: true });
    await seedIndex(rootRaw);
    await seedModelCache(realCache);
    await symlink(realCache, aliasCache);
    const root = await realpath(rootRaw);

    const reader = await launchInvocationChild({
      base,
      root,
      cache: aliasCache,
      agentDir: agentA,
      name: "reader",
      nodeLock: true,
    });
    children.push(reader.child);
    await waitForFile(reader.readyFile, 10_000);

    const before = snapshotTree(realCache);
    const cleaner = await launchCleanupChild({ base, root, cache: realCache, agentDir: agentB, lockTimeoutMs: 250 });
    children.push(cleaner.child);
    const cleanupOutcome = await cleaner.result;
    assert.equal(
      cleanupOutcome.status,
      "error",
      `a confirmed cleanup deleted a cache another path spelling was using: ${JSON.stringify(cleanupOutcome)} ${cleaner.stderr()}`,
    );
    assert.equal(cleanupOutcome.code, "ZG_STORAGE_BUSY");
    assert.deepEqual(snapshotTree(realCache), before);

    await writeFile(reader.releaseFile, "release\n");
    assert.equal((await reader.result).status, "done");

    const project: Project = { root, cwd: root, isGitCheckout: false };
    await cleanup(project, "model-cache", true, {
      expectedTargetPath: realCache,
      context: cacheContext(realCache),
      lockTimeoutMs: 2_000,
    });
    assert.equal(existsSync(join(realCache, "model2vec")), false);
  } finally {
    killChildren(children);
    await rm(base, { recursive: true, force: true });
  }
});

test("concurrent invocations share the cache without serializing each other and still exclude a confirmed cleanup", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-storage-shared-invocations-"));
  const children: ChildProcess[] = [];
  try {
    const rootRaw = join(base, "project");
    const cache = join(base, "model-cache");
    const agentA = join(base, "agent-a");
    const agentB = join(base, "agent-b");
    const agentC = join(base, "agent-c");
    await mkdir(rootRaw, { recursive: true });
    await mkdir(cache, { recursive: true });
    await mkdir(agentA, { recursive: true });
    await mkdir(agentB, { recursive: true });
    await mkdir(agentC, { recursive: true });
    await seedIndex(rootRaw);
    await seedModelCache(cache);
    const root = await realpath(rootRaw);

    const first = await launchInvocationChild({ base, root, cache, agentDir: agentA, name: "first", nodeLock: true });
    children.push(first.child);
    await waitForFile(first.readyFile, 10_000);
    // The second invocation must be able to start and reach its work while the first one is still in use.
    const second = await launchInvocationChild({ base, root, cache, agentDir: agentB, name: "second", nodeLock: true });
    children.push(second.child);
    await waitForFile(second.readyFile, 10_000);

    const before = snapshotTree(cache);
    const cleaner = await launchCleanupChild({ base, root, cache, agentDir: agentC, lockTimeoutMs: 250 });
    children.push(cleaner.child);
    const cleanupOutcome = await cleaner.result;
    assert.equal(
      cleanupOutcome.status,
      "error",
      `a confirmed cleanup deleted a cache shared invocations were using: ${JSON.stringify(cleanupOutcome)} ${cleaner.stderr()}`,
    );
    assert.equal(cleanupOutcome.code, "ZG_STORAGE_BUSY");
    assert.deepEqual(snapshotTree(cache), before);

    await writeFile(first.releaseFile, "release\n");
    await writeFile(second.releaseFile, "release\n");
    assert.equal((await first.result).status, "done");
    assert.equal((await second.result).status, "done");
  } finally {
    killChildren(children);
    await rm(base, { recursive: true, force: true });
  }
});

/** True when another process already holds exclusive kernel coordination on the directory. */
function exclusiveLockHeld(directory: string): boolean {
  const probe = spawnSync(
    "/bin/bash",
    ["-c", 'target=$1; { exec 9<"$target"; } 2>/dev/null || exit 2; flock -n -x 9', "pi-zg-probe", directory],
    { stdio: "ignore" },
  );
  return probe.status !== 0;
}

async function waitForExclusiveLock(directory: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (exclusiveLockHeld(directory)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for exclusive coordination on ${directory}`);
}

async function waitForExclusiveRelease(directory: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (!exclusiveLockHeld(directory)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for the exclusive model cache lock to be released on ${directory}`);
}

test("a configured shell without kernel cache locking refuses model work and still refuses cleanup", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-storage-no-flock-"));
  const children: ChildProcess[] = [];
  try {
    const rootRaw = join(base, "project");
    const cache = join(base, "model-cache");
    const agentA = join(base, "agent-a");
    await mkdir(rootRaw, { recursive: true });
    await mkdir(cache, { recursive: true });
    await mkdir(agentA, { recursive: true });
    await seedIndex(rootRaw);
    await seedModelCache(cache);
    const root = await realpath(rootRaw);
    const bin = await binWithoutFlock(base);
    const prefix = `export PATH=${shellQuote(bin)}\nexport ZVEC_GREP_MODEL_CACHE=${shellQuote(cache)}`;

    // Rationale: a model consumer that cannot take the shared lock used to keep working unlocked, so a
    // confirmed cleanup from a different shell that can lock could delete the cache while it was in use.
    // Model work must now refuse instead of running with only a process-private lock.
    const before = snapshotTree(cache);
    const reader = await launchInvocationChild({
      base,
      root,
      cache,
      agentDir: agentA,
      name: "reader",
      nodeLock: false,
      commandPrefix: prefix,
    });
    children.push(reader.child);
    const nativeWorkStarted = await Promise.race([
      reader.result.then(() => false),
      waitForFile(reader.readyFile, 15_000).then(() => true),
    ]);
    if (nativeWorkStarted) await writeFile(reader.releaseFile, "release\n");
    const readerOutcome = await reader.result;
    assert.equal(
      readerOutcome.status,
      "error",
      `model work ran in a shell that cannot lock the cache: ${JSON.stringify(readerOutcome)} ${reader.stderr()}`,
    );
    assert.equal(readerOutcome.code, "ZG_MODEL_CACHE_LOCK");
    assert.equal(
      existsSync(reader.readyFile),
      false,
      "native model work must never start without shared coordination",
    );
    assert.deepEqual(snapshotTree(cache), before);

    const project: Project = { root, cwd: root, isGitCheckout: false };
    await assert.rejects(
      () =>
        cleanup(project, "model-cache", true, {
          expectedTargetPath: cache,
          context: { commandPrefix: prefix },
          lockTimeoutMs: 250,
        }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
    );
    assert.deepEqual(snapshotTree(cache), before);
  } finally {
    killChildren(children);
    await rm(base, { recursive: true, force: true });
  }
});

test("a configured model cache path is used exactly as configured and never retargets a trimmed different tree", async () => {
  await withFixture(async ({ root, project, cache }) => {
    const raw = `${cache} `;
    await seedModelCache(raw);
    const context: StorageContext = { commandPrefix: `export ZVEC_GREP_MODEL_CACHE=${shellQuote(raw)}` };
    const usage = await storageUsage(project, context);
    assert.equal(
      usage.modelCache.path,
      raw,
      "the extension must target the configured path itself, never a trimmed path pointing at a different tree",
    );
    await cleanup(project, "model-cache", true, { expectedTargetPath: raw, context, lockTimeoutMs: 2_000 });
    assert.equal(existsSync(join(raw, "model2vec")), false, "the configured cache is removed");
    assert.equal(existsSync(join(cache, "model2vec")), true, "the trimmed different tree is never touched");
    assert.equal(root.startsWith(cache), false);
  });
});

test("a configured model cache value that cannot round-trip through the shell probe never retargets another tree", async () => {
  await withFixture(async ({ root, project, cache }) => {
    const raw = `${cache}\nsecond-line`;
    const context: StorageContext = { commandPrefix: `export ZVEC_GREP_MODEL_CACHE=${shellQuote(raw)}` };
    const before = snapshotTree(cache);
    await assert.rejects(
      () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context, lockTimeoutMs: 250 }),
      (error: unknown) =>
        error instanceof StorageError && (error.code === "ZG_STORAGE_DENIED" || error.code === "ZG_STORAGE_BLOCKED"),
      "an unparseable configured value must never select another tree",
    );
    assert.deepEqual(snapshotTree(cache), before);
    assert.equal(root.startsWith(cache), false);
  });
});

test("a configured model cache value with ambiguous .. traversal is refused instead of retargeting a lexically normalized tree", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-storage-dotdot-"));
  try {
    const rootRaw = join(base, "project");
    const deep = join(base, "deep", "dir");
    const physicalTarget = join(base, "deep", "target");
    const lexicalTarget = join(base, "target");
    const alias = join(base, "alias");
    await mkdir(rootRaw, { recursive: true });
    await mkdir(deep, { recursive: true });
    await mkdir(physicalTarget, { recursive: true });
    await mkdir(lexicalTarget, { recursive: true });
    await symlink(deep, alias);
    await seedIndex(rootRaw);
    await seedModelCache(physicalTarget);
    await seedModelCache(lexicalTarget);
    const root = await realpath(rootRaw);
    // The pinned engine reads the raw value and lets the kernel resolve it, so `alias/..` reaches
    // <base>/deep/target while lexical normalization would select the unrelated <base>/target.
    const raw = `${alias}/../target`;
    const before = { physical: snapshotTree(physicalTarget), lexical: snapshotTree(lexicalTarget) };
    const project: Project = { root, cwd: root, isGitCheckout: false };
    await assert.rejects(
      () =>
        cleanup(project, "model-cache", true, {
          expectedTargetPath: lexicalTarget,
          context: { commandPrefix: `export ZVEC_GREP_MODEL_CACHE=${shellQuote(raw)}` },
          lockTimeoutMs: 250,
        }),
      (error: unknown) =>
        error instanceof StorageError &&
        (error.code === "ZG_STORAGE_DENIED" || error.code === "ZG_STORAGE_BLOCKED" || error.code === "ZG_STORAGE_UNSAFE"),
      "an ambiguous .. traversal must never select a lexically normalized unrelated cache",
    );
    assert.deepEqual(snapshotTree(physicalTarget), before.physical);
    assert.deepEqual(snapshotTree(lexicalTarget), before.lexical);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("cleanup verifies the locked cache object through the open descriptor instead of re-stating the pathname", async () => {
  await withFixture(async ({ project, cache }) => {
    const context: StorageContext = {
      commandPrefix: [
        `export ZVEC_GREP_MODEL_CACHE=${shellQuote(cache)}`,
        // Only the coordination holder defines this variable; every other configured-shell command keeps stat.
        "stat() {",
        '  if [ -n "${__pi_zg_lock_target-}" ]; then',
        '    case "$*" in',
        '      *proc/self/fd*) command stat "$@" ;;',
        "      *) return 1 ;;",
        "    esac",
        "  else",
        '    command stat "$@"',
        "  fi",
        "}",
      ].join("\n"),
    };
    await cleanup(project, "model-cache", true, { expectedTargetPath: cache, context, lockTimeoutMs: 2_000 });
    assert.equal(
      existsSync(join(cache, "model2vec")),
      false,
      "the confirmed cleanup must verify the object it locked through its open descriptor",
    );
  });
});

test("cleanup stops before any deletion when the cache pathname no longer resolves to the locked object", async () => {
  await withFixture(async ({ project, cache }) => {
    const moved = `${cache}-moved`;
    const context: StorageContext = {
      commandPrefix: [
        `export ZVEC_GREP_MODEL_CACHE=${shellQuote(cache)}`,
        // A disposable wrapper that replaces the pathname right after the holder took the lock.
        "flock() {",
        '  command flock "$@" || return $?',
        `  mv -- ${shellQuote(cache)} ${shellQuote(moved)} && mkdir -- ${shellQuote(cache)}`,
        "  return 0",
        "}",
      ].join("\n"),
    };
    try {
      await assert.rejects(
        () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context, lockTimeoutMs: 2_000 }),
        (error: unknown) => error instanceof StorageError,
        "deletion must never follow a pathname that no longer resolves to the locked object",
      );
      assert.equal(existsSync(join(cache, "model2vec")), false, "the replacement directory must stay untouched");
      assert.equal(existsSync(join(moved, "model2vec")), true, "the locked cache object must be preserved");
    } finally {
      await rm(moved, { recursive: true, force: true });
    }
  });
});

test("cleanup keeps exclusive coordination for the whole deletion when the caller's process id is invisible in the consuming shell", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-storage-holder-life-"));
  const children: ChildProcess[] = [];
  try {
    const rootRaw = join(base, "project");
    const cache = join(base, "model-cache");
    const agentA = join(base, "agent-a");
    await mkdir(rootRaw, { recursive: true });
    await mkdir(cache, { recursive: true });
    await mkdir(agentA, { recursive: true });
    await seedIndex(rootRaw);
    const files: Record<string, string> = {};
    for (let index = 0; index < 4_000; index += 1) files[`file-${index}.bin`] = "x";
    await seedArtifact(cache, "model2vec", "slow-model", MODEL_REVISION, files);
    const root = await realpath(rootRaw);

    // Disposable configured wrapper: the consuming shell cannot see the caller's host process id.
    const prefix = [`export ZVEC_GREP_MODEL_CACHE=${shellQuote(cache)}`, "kill() { return 1; }"].join("\n");
    const cleaner = await launchCleanupChild({
      base,
      root,
      cache,
      agentDir: agentA,
      lockTimeoutMs: 5_000,
      commandPrefix: prefix,
    });
    children.push(cleaner.child);

    await waitForExclusiveLock(cache, 15_000);
    cleaner.child.kill("SIGSTOP");
    try {
      assert.equal(
        cleaner.child.exitCode === null && cleaner.child.signalCode === null,
        true,
        "the cleanup must still be deleting while the caller is frozen",
      );
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      assert.equal(
        exclusiveLockHeld(cache),
        true,
        "the holder must stay alive for the whole deletion even when the caller process id is invisible in the consuming shell",
      );
    } finally {
      cleaner.child.kill("SIGCONT");
    }

    const outcome = await cleaner.result;
    assert.equal(outcome.status, "done", `${JSON.stringify(outcome)} ${cleaner.stderr()}`);
    assert.equal(existsSync(join(cache, "model2vec")), false, "the confirmed cleanup must finish its deletion");
    await waitForExclusiveRelease(cache, 10_000);
  } finally {
    killChildren(children);
    await rm(base, { recursive: true, force: true });
  }
});

test("confirmed model cache cleanup refuses when the configured shell cannot prove the holder control descriptor", async () => {
  const wrappers = [
    { name: "closes-fd3", directive: "exec 3>&-" },
    { name: "replaces-fd3", directive: "exec 3</dev/null" },
  ];
  for (const wrapper of wrappers) {
    await withFixture(async ({ base, project, cache }) => {
      const shellPath = join(base, `${wrapper.name}.sh`);
      // Delay only the lock-holder invocation so an announced (but unprotected) lock cannot be confused
      // with the holder exiting before the parent observes the announcement.
      await writeFile(
        shellPath,
        [
          "#!/bin/bash",
          wrapper.directive,
          '/bin/bash "$@"',
          'case "$2" in',
          "  *__pi_zg_lock_target*) sleep 2 ;;",
          "esac",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      await chmod(shellPath, 0o755);
      const context: StorageContext = { ...cacheContext(cache), shellPath };
      const before = snapshotTree(cache);
      await assert.rejects(
        () => cleanup(project, "model-cache", true, { expectedTargetPath: cache, context, lockTimeoutMs: 2_000 }),
        (error: unknown) => {
          assert.ok(error instanceof StorageError, `${wrapper.name}: expected a StorageError, received ${String(error)}`);
          assert.equal(error.code, "ZG_STORAGE_BLOCKED", `${wrapper.name}: refusal must be the coordination-unavailable code`);
          assert.match(error.message, /coordination cannot be assured/i);
          return true;
        },
        `${wrapper.name}: a holder that cannot answer the control channel must never announce the shared cache lock`,
      );
      assert.deepEqual(
        snapshotTree(cache),
        before,
        `${wrapper.name}: an unprovable holder must leave every shared cache file untouched`,
      );
    });
  }
});

test("a configured shell wrapper that preserves the holder control descriptor still cleans the model cache", async () => {
  await withFixture(async ({ base, project, cache }) => {
    const shellPath = join(base, "keeps-fd3.sh");
    await writeFile(shellPath, ["#!/bin/bash", 'exec /bin/bash "$@"', ""].join("\n"), { mode: 0o755 });
    await chmod(shellPath, 0o755);
    const context: StorageContext = { ...cacheContext(cache), shellPath };
    await cleanup(project, "model-cache", true, { expectedTargetPath: cache, context, lockTimeoutMs: 10_000 });
    assert.equal(existsSync(join(cache, "model2vec")), false, "a wrapper that carries the control channel must still delete");
    assert.equal(existsSync(cache), true, "the cache root itself is never removed");
  });
});
