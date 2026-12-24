import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createLocalShell, makeEngine, resolvePackagedBinary, type Engine } from "../src/engine.ts";
import { inspect } from "../src/inspect.ts";
import { compileScope } from "../src/scope.ts";
import { createTestFixture, writeFixtureFile } from "./support.ts";

const sharedModelCache = await mkdtemp(join(tmpdir(), "pi-zvec-grep-inspect-model-cache-"));
after(async () => {
  await rm(sharedModelCache, { recursive: true, force: true });
});

const ENV_KEYS = [
  "HOME",
  "ZVEC_GREP_EMBEDDING",
  "ZVEC_GREP_ENDPOINT",
  "ZVEC_GREP_API_KEY",
  "DASHSCOPE_API_KEY",
  "QWEN_API_KEY",
] as const;

async function withIsolatedEnvironment<T>(
  base: string,
  action: (home: string) => Promise<T>,
): Promise<T> {
  const home = join(base, "home");
  await mkdir(home, { recursive: true });
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env.HOME = home;
  try {
    return await action(home);
  } finally {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withTempDir<T>(prefix: string, action: (base: string) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await action(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function writeShellWrapper(path: string, lines: readonly string[]): Promise<string> {
  await writeFile(path, `#!/bin/bash\n${lines.join("\n")}\nexec /bin/bash "$@"\n`, { mode: 0o755 });
  await chmod(path, 0o755);
  return path;
}
function makeRecordingEngine(): { engine: Engine; calls: { root: string; argv: readonly string[] }[] } {
  const calls: { root: string; argv: readonly string[] }[] = [];
  return {
    calls,
    engine: {
      async run(root, argv) {
        calls.push({ root, argv });
        return { exitCode: 0, output: "", stderr: "", truncated: false };
      },
    },
  };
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

function scanFixture(root: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    globs: [{ pattern: "*.ts", case_insensitive: false }],
    included_formats: [],
    excluded_formats: [],
    include_hidden: false,
    follow_symlinks: false,
    max_depth: null,
    max_file_size_bytes: null,
    use_default_ignores: true,
    ignore_files: [{ location: "external", path: join(root, ".zvec-grep", "pi-zg", "scope-fixture.ignore") }],
    nested_git: false,
    ...overrides,
  };
}

function modelInfo(provider = "local", name = "potion-code-16m-v2"): Record<string, unknown> {
  return {
    provider,
    name,
    contentKinds: ["code", "text"],
    maxBatchSize: 16,
  };
}

function manifestFixture(options: {
  root: string;
  provider?: string;
  modelName?: string;
  graphIndexing?: boolean;
  indexVersion?: number;
  indexState?: "enabled" | "disabled" | "uninitialized";
  scan?: Record<string, unknown>;
  embeddingConfigs?: Record<string, unknown>;
  storageGeneration?: string | null;
  descriptorExtra?: Record<string, unknown>;
}): Record<string, unknown> {
  const provider = options.provider ?? "local";
  const modelName = options.modelName ?? "potion-code-16m-v2";
  const modelRef = `${provider}/${modelName}`;
  const state = options.indexState ?? "enabled";
  const index =
    state === "enabled"
      ? {
          state,
          descriptor: {
            defaultEmbeddingModel: {
              model: modelInfo(provider, modelName),
              dimension: 256,
              metric: "cosine",
              maxInputTokens: 512,
              maxImageBytes: null,
            },
            embeddingRoutes: {},
            embeddingConfigs: options.embeddingConfigs ?? { [modelRef]: {} },
            graphIndexing: options.graphIndexing ?? true,
            ...(options.descriptorExtra ?? {}),
          },
        }
      : { state };
  const manifest: Record<string, unknown> = {
    sourceRoot: { recordedPath: options.root, recordedUsername: "tester" },
    scan: options.scan ?? scanFixture(options.root),
    indexVersion: options.indexVersion ?? 2,
    createdTime: 1,
    updatedTime: 2,
    index,
  };
  if (index !== null && state === "enabled") {
    manifest.storageGeneration =
      options.storageGeneration === undefined ? "11111111-1111-4111-8111-111111111111" : options.storageGeneration;
  }
  return manifest;
}

async function writeManifest(root: string, manifest: Record<string, unknown>): Promise<void> {
  await mkdir(join(root, ".zvec-grep", "index"), { recursive: true });
  await writeFile(join(root, ".zvec-grep", "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
}

async function withRecordingServer<T>(
  action: (endpoint: string, requests: string[]) => Promise<T>,
): Promise<T> {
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

function signal(): AbortSignal {
  return new AbortController().signal;
}

test("compilation and inspection leave an absent workspace untouched", async () => {
  await withTempDir("pi-zv-inspect-absent-", async (base) => {
    await withIsolatedEnvironment(base, async () => {
      const root = join(base, "project");
      await mkdir(join(root, "notes"), { recursive: true });
      await mkdir(join(root, "src"), { recursive: true });
      await writeFile(join(root, ".gitignore"), "notes/\n");
      await writeFile(join(root, "src", "ordinary.ts"), "export const ordinary = 1;\n");
      await writeFile(join(root, "notes", "keep.md"), "marker\n");

      const baseline = await compileScope(root);
      assert.equal(existsSync(join(root, ".zvec-grep")), false);

      const { engine, calls } = makeRecordingEngine();
      assert.deepEqual(await inspect(engine, baseline, signal()), { kind: "absent" });
      assert.equal(calls.length, 0);
      assert.equal(existsSync(join(root, ".zvec-grep")), false);

      await mkdir(join(root, ".zvec-grep", "pi-zg"), { recursive: true });
      const before = snapshotTree(join(root, ".zvec-grep"));
      assert.deepEqual(await inspect(engine, baseline, signal()), { kind: "absent" });
      assert.equal(calls.length, 0);
      assert.deepEqual(snapshotTree(join(root, ".zvec-grep")), before);
    });
  });
});

test("inspection recognizes compatible local metadata and exposes verified model, graph and scan identity", async () => {
  await withTempDir("pi-zv-inspect-local-", async (base) => {
    await withIsolatedEnvironment(base, async () => {
      const root = join(base, "project");
      await mkdir(root, { recursive: true });
      const manifest = manifestFixture({ root, graphIndexing: true });
      await writeManifest(root, manifest);
      const scope = await compileScope(root);
      const before = snapshotTree(join(root, ".zvec-grep"));
      const { engine, calls } = makeRecordingEngine();

      const state = await inspect(engine, scope, signal());
      assert.equal(state.kind, "compatible-local");
      if (state.kind !== "compatible-local") return;
      assert.equal(state.model, "local/potion-code-16m-v2");
      assert.equal(state.graph, true);
      assert.match(state.scanIdentity, /^[a-f0-9]{64}$/);
      assert.equal(state.storageGeneration, "11111111-1111-4111-8111-111111111111");
      assert.deepEqual(state.scan.globs, [{ pattern: "*.ts", caseInsensitive: false }]);
      assert.equal(state.scan.nestedGit, false);
      assert.equal(state.scan.useDefaultIgnores, true);
      assert.deepEqual(state.scan.ignoreFiles, [
        { location: "external", path: join(root, ".zvec-grep", "pi-zg", "scope-fixture.ignore") },
      ]);
      assert.equal(calls.length, 0);
      assert.deepEqual(snapshotTree(join(root, ".zvec-grep")), before);

      const firstIdentity = state.scanIdentity;
      await writeFile(
        join(root, ".zvec-grep", "manifest.json"),
        JSON.stringify(manifestFixture({ root, graphIndexing: false, scan: scanFixture(root, { nested_git: true }) })),
      );
      const changed = await inspect(engine, scope, signal());
      assert.equal(changed.kind, "compatible-local");
      if (changed.kind !== "compatible-local") return;
      assert.equal(changed.graph, false);
      assert.notEqual(changed.scanIdentity, firstIdentity);
      assert.equal(changed.scan.nestedGit, true);
      assert.equal(calls.length, 0);
    });
  });
});

test("inspection distinguishes incompatible and unknown existing index states without mutation", async () => {
  await withTempDir("pi-zv-inspect-states-", async (base) => {
    await withIsolatedEnvironment(base, async () => {
      const scopeFor = async (root: string) => {
        await mkdir(root, { recursive: true });
        return compileScope(root);
      };
      const { engine, calls } = makeRecordingEngine();

      const versionRoot = join(base, "version");
      await writeManifest(versionRoot, manifestFixture({ root: versionRoot, indexVersion: 3 }));
      const versionScope = await scopeFor(versionRoot);
      const versionBefore = snapshotTree(join(versionRoot, ".zvec-grep"));
      const unsupported = await inspect(engine, versionScope, signal());
      assert.equal(unsupported.kind, "incompatible");
      if (unsupported.kind === "incompatible") assert.match(unsupported.reason, /3/);
      assert.deepEqual(snapshotTree(join(versionRoot, ".zvec-grep")), versionBefore);

      const disabledRoot = join(base, "disabled");
      await writeManifest(disabledRoot, manifestFixture({ root: disabledRoot, indexState: "disabled" }));
      const disabled = await inspect(engine, await scopeFor(disabledRoot), signal());
      assert.equal(disabled.kind, "incompatible");

      const duplicateRoot = join(base, "duplicate");
      const duplicateScope = await scopeFor(duplicateRoot);
      await mkdir(join(duplicateRoot, ".zvec-grep", "index"), { recursive: true });
      await writeFile(
        join(duplicateRoot, ".zvec-grep", "manifest.json"),
        '{"indexVersion":2,"indexVersion":2,"scan":{},"sourceRoot":{"recordedPath":"x"},"index":{"state":"disabled"}}',
      );
      assert.equal((await inspect(engine, duplicateScope, signal())).kind, "unknown");

      const orphanRoot = join(base, "orphan");
      await mkdir(join(orphanRoot, ".zvec-grep", "index"), { recursive: true });
      assert.equal((await inspect(engine, await scopeFor(orphanRoot), signal())).kind, "unknown");

      const symlinkRoot = join(base, "symlink");
      await mkdir(symlinkRoot, { recursive: true });
      await mkdir(join(base, "outside"), { recursive: true });
      await symlink(join(base, "outside"), join(symlinkRoot, ".zvec-grep"));
      assert.equal((await inspect(engine, await scopeFor(symlinkRoot), signal())).kind, "unknown");

      const missingStorageRoot = join(base, "missing-storage");
      await mkdir(join(missingStorageRoot, ".zvec-grep"), { recursive: true });
      await writeFile(
        join(missingStorageRoot, ".zvec-grep", "manifest.json"),
        JSON.stringify(manifestFixture({ root: missingStorageRoot })),
      );
      assert.equal((await inspect(engine, await scopeFor(missingStorageRoot), signal())).kind, "unknown");

      const manifestLinkRoot = join(base, "manifest-link");
      await scopeFor(manifestLinkRoot);
      await mkdir(join(manifestLinkRoot, ".zvec-grep"), { recursive: true });
      await writeFile(join(base, "outside-manifest.json"), JSON.stringify(manifestFixture({ root: manifestLinkRoot })));
      await symlink(join(base, "outside-manifest.json"), join(manifestLinkRoot, ".zvec-grep", "manifest.json"));
      assert.equal((await inspect(engine, await scopeFor(manifestLinkRoot), signal())).kind, "unknown");

      assert.equal(calls.length, 0);
    });
  });
});

test("remote indexes, saved grants and hostile defaults are rejected with zero requests and unchanged bytes", async () => {
  await withTempDir("pi-zv-inspect-remote-", async (base) => {
    await withIsolatedEnvironment(base, async (home) => {
      await withRecordingServer(async (endpoint, requests) => {
        const { engine, calls } = makeRecordingEngine();

        const remoteRoot = join(base, "remote-model");
        await mkdir(remoteRoot, { recursive: true });
        await writeManifest(
          remoteRoot,
          manifestFixture({
            root: remoteRoot,
            provider: "qwen",
            modelName: "text-embedding-v4",
            embeddingConfigs: { "qwen/text-embedding-v4": { endpoint } },
          }),
        );
        const remoteScope = await compileScope(remoteRoot);
        const remoteBefore = snapshotTree(join(remoteRoot, ".zvec-grep"));
        const remoteState = await inspect(engine, remoteScope, signal());
        assert.equal(remoteState.kind, "remote");
        assert.deepEqual(snapshotTree(join(remoteRoot, ".zvec-grep")), remoteBefore);
        assert.equal((await inspect(engine, remoteScope, signal())).kind, "remote");
        assert.equal(requests.length, 0);
        assert.equal(calls.length, 0);

        const grantRoot = join(base, "saved-grant");
        await mkdir(grantRoot, { recursive: true });
        await writeManifest(grantRoot, manifestFixture({ root: grantRoot }));
        await writeFile(
          join(grantRoot, ".zvec-grep", "authorization.json"),
          JSON.stringify([
            {
              version: 1,
              root: grantRoot,
              username: "tester",
              capability: "embedding",
              scope: "workspace",
              model: "qwen/text-embedding-v4",
              endpoint,
            },
          ]),
        );
        const grantScope = await compileScope(grantRoot);
        const grantBefore = snapshotTree(join(grantRoot, ".zvec-grep"));
        assert.equal((await inspect(engine, grantScope, signal())).kind, "remote");
        assert.deepEqual(snapshotTree(join(grantRoot, ".zvec-grep")), grantBefore);
        assert.equal(requests.length, 0);
        assert.equal(calls.length, 0);

        const envRoot = join(base, "env-default");
        await mkdir(envRoot, { recursive: true });
        await writeManifest(envRoot, manifestFixture({ root: envRoot }));
        const envScope = await compileScope(envRoot);
        const envBefore = snapshotTree(join(envRoot, ".zvec-grep"));
        const shellEnvHome = join(base, "shell-env-home");
        await mkdir(shellEnvHome, { recursive: true });
        const shellEnvWrapper = await writeShellWrapper(join(base, "shell-env.sh"), [
          `export HOME=${shellQuote(shellEnvHome)}`,
          `export ZVEC_GREP_EMBEDDING='qwen/text-embedding-v4'`,
          `export ZVEC_GREP_ENDPOINT=${shellQuote(endpoint)}`,
          `export ZVEC_GREP_API_KEY='fake-shell-secret'`,
        ]);
        const shellEnvEngine = makeEngine(createLocalShell({ shellPath: shellEnvWrapper }), resolvePackagedBinary());
        const envState = await inspect(shellEnvEngine, envScope, signal());
        assert.equal(envState.kind, "remote");
        assert.doesNotMatch(JSON.stringify(envState), /fake-shell-secret/);
        assert.deepEqual(snapshotTree(join(envRoot, ".zvec-grep")), envBefore);
        assert.equal(requests.length, 0);

        const configRoot = join(base, "global-config");
        await mkdir(configRoot, { recursive: true });
        await writeManifest(configRoot, manifestFixture({ root: configRoot }));
        const shellConfigHome = join(base, "shell-config-home");
        await mkdir(join(shellConfigHome, ".zvec-grep"), { recursive: true });
        await writeFile(
          join(shellConfigHome, ".zvec-grep", "config.json"),
          JSON.stringify({
            version: 1,
            defaults: { embedding: "qwen/text-embedding-v4" },
            providers: { qwen: { apiKey: "synthetic-key" } },
            models: { "qwen/text-embedding-v4": { endpoint } },
          }),
        );
        const shellConfigWrapper = await writeShellWrapper(join(base, "shell-config.sh"), [
          `export HOME=${shellQuote(shellConfigHome)}`,
          `unset ZVEC_GREP_EMBEDDING ZVEC_GREP_ENDPOINT ZVEC_GREP_API_KEY DASHSCOPE_API_KEY QWEN_API_KEY`,
        ]);
        const shellConfigEngine = makeEngine(createLocalShell({ shellPath: shellConfigWrapper }), resolvePackagedBinary());
        const configScope = await compileScope(configRoot);
        const configBefore = snapshotTree(join(configRoot, ".zvec-grep"));
        const configState = await inspect(shellConfigEngine, configScope, signal());
        assert.equal(configState.kind, "remote");
        assert.doesNotMatch(JSON.stringify(configState), /synthetic-key/);
        assert.deepEqual(snapshotTree(join(configRoot, ".zvec-grep")), configBefore);
        assert.equal(requests.length, 0);
        void home;
      });
    });
  });
});

test("configured shell prefix defaults are checked in that shell while host-only remote defaults do not affect a clean shell", async () => {
  await withTempDir("pi-zv-inspect-shell-policy-", async (base) => {
    await withIsolatedEnvironment(base, async (home) => {
      await withRecordingServer(async (endpoint, requests) => {
        const cleanShellHome = join(base, "clean-shell-home");
        await mkdir(cleanShellHome, { recursive: true });

        const prefixedEnvRoot = join(base, "prefixed-env");
        await mkdir(prefixedEnvRoot, { recursive: true });
        const prefixedScope = await compileScope(prefixedEnvRoot);
        assert.equal(existsSync(join(prefixedEnvRoot, ".zvec-grep")), false);
        const prefixedEngine = makeEngine(
          createLocalShell({
            commandPrefix: [
              `export HOME=${shellQuote(cleanShellHome)}`,
              `export ZVEC_GREP_EMBEDDING='qwen/text-embedding-v4'`,
              `export ZVEC_GREP_ENDPOINT=${shellQuote(endpoint)}`,
              `export ZVEC_GREP_API_KEY='fake-prefix-secret'`,
            ].join("\n"),
          }),
          resolvePackagedBinary(),
        );
        const prefixedState = await inspect(prefixedEngine, prefixedScope, signal());
        assert.equal(prefixedState.kind, "remote");
        assert.doesNotMatch(JSON.stringify(prefixedState), /fake-prefix-secret/);
        assert.equal(existsSync(join(prefixedEnvRoot, ".zvec-grep")), false);
        assert.equal(requests.length, 0);

        const prefixedConfigHome = join(base, "prefixed-config-home");
        await mkdir(join(prefixedConfigHome, ".zvec-grep"), { recursive: true });
        await writeFile(
          join(prefixedConfigHome, ".zvec-grep", "config.json"),
          JSON.stringify({
            version: 1,
            defaults: { embedding: "qwen/text-embedding-v4" },
            providers: { qwen: { apiKey: "fake-prefix-config-secret" } },
            models: { "qwen/text-embedding-v4": { endpoint } },
          }),
        );
        const prefixedConfigRoot = join(base, "prefixed-config");
        await writeManifest(prefixedConfigRoot, manifestFixture({ root: prefixedConfigRoot }));
        const prefixedConfigScope = await compileScope(prefixedConfigRoot);
        const prefixedConfigBefore = snapshotTree(join(prefixedConfigRoot, ".zvec-grep"));
        const prefixedConfigEngine = makeEngine(
          createLocalShell({ commandPrefix: `export HOME=${shellQuote(prefixedConfigHome)}` }),
          resolvePackagedBinary(),
        );
        const prefixedConfigState = await inspect(prefixedConfigEngine, prefixedConfigScope, signal());
        assert.equal(prefixedConfigState.kind, "remote");
        assert.doesNotMatch(JSON.stringify(prefixedConfigState), /fake-prefix-config-secret/);
        assert.deepEqual(snapshotTree(join(prefixedConfigRoot, ".zvec-grep")), prefixedConfigBefore);
        assert.equal(requests.length, 0);
        await writeFile(
          join(prefixedConfigHome, ".zvec-grep", "config.json"),
          JSON.stringify({
            version: 1,
            defaults: { embedding: "local/potion-code-16m-v2" },
            models: { "local/potion-code-16m-v2": { device: "cpu" } },
          }),
        );
        const localConfigState = await inspect(prefixedConfigEngine, prefixedConfigScope, signal());
        assert.equal(localConfigState.kind, "compatible-local");
        assert.deepEqual(snapshotTree(join(prefixedConfigRoot, ".zvec-grep")), prefixedConfigBefore);
        assert.equal(requests.length, 0);
        await writeFile(join(prefixedConfigHome, ".zvec-grep", "config.json"), '{"version":1,"defaults":');
        const malformedConfigState = await inspect(prefixedConfigEngine, prefixedConfigScope, signal());
        assert.equal(malformedConfigState.kind, "unknown");
        assert.deepEqual(snapshotTree(join(prefixedConfigRoot, ".zvec-grep")), prefixedConfigBefore);
        assert.equal(requests.length, 0);

        // Inverse: host-only remote defaults are invisible to a clean configured shell.
        process.env.ZVEC_GREP_EMBEDDING = "qwen/text-embedding-v4";
        process.env.ZVEC_GREP_ENDPOINT = endpoint;
        process.env.ZVEC_GREP_API_KEY = "host-only-secret";
        await mkdir(join(home, ".zvec-grep"), { recursive: true });
        await writeFile(
          join(home, ".zvec-grep", "config.json"),
          JSON.stringify({
            version: 1,
            defaults: { embedding: "qwen/text-embedding-v4" },
            providers: { qwen: { apiKey: "host-only-config-secret" } },
            models: { "qwen/text-embedding-v4": { endpoint } },
          }),
        );
        const cleanRoot = join(base, "clean-shell");
        await writeManifest(cleanRoot, manifestFixture({ root: cleanRoot }));
        const cleanScope = await compileScope(cleanRoot);
        const cleanBefore = snapshotTree(join(cleanRoot, ".zvec-grep"));
        const cleanEngine = makeEngine(
          createLocalShell({
            commandPrefix: [
              `unset ZVEC_GREP_EMBEDDING ZVEC_GREP_ENDPOINT ZVEC_GREP_API_KEY DASHSCOPE_API_KEY QWEN_API_KEY`,
              `export HOME=${shellQuote(cleanShellHome)}`,
            ].join("\n"),
          }),
          resolvePackagedBinary(),
        );
        const cleanState = await inspect(cleanEngine, cleanScope, signal());
        assert.equal(cleanState.kind, "compatible-local");
        assert.deepEqual(snapshotTree(join(cleanRoot, ".zvec-grep")), cleanBefore);
        assert.equal(requests.length, 0);
      });
    });
  });
});

test("inspection recognizes a manifest produced by the real pinned engine without mutation", async () => {
  const fixture = await createTestFixture("pi-zv-inspect-real-");
  try {
    const displayPath = join(fixture.workDir, "display.html");
    await writeFixtureFile(fixture.root, "src/example.ts", "export const marker = 'zvrealmanifest';\n");
    await writeFixtureFile(fixture.root, "showcase.txt", `<img src="${displayPath}">\n`);
    const scope = await compileScope(fixture.root);
    const shell = createLocalShell({
      runtimeEnv: {
        ...fixture.runtimeEnv,
        ZVEC_GREP_MODEL_CACHE: sharedModelCache,
      },
    });
    const realEngine = makeEngine(shell, resolvePackagedBinary());
    const indexed = await realEngine.run(
      fixture.root,
      [
        "--index",
        fixture.root,
        ...scope.scanArguments,
        "--graph",
        "--mode",
        "direct",
        "--embedding",
        "local/potion-code-16m-v2",
        "--color",
        "never",
      ],
      signal(),
      "model",
    );
    assert.equal(indexed.exitCode, 0, `${indexed.output}\n${indexed.stderr}`);

    const { engine, calls } = makeRecordingEngine();
    const before = snapshotTree(join(fixture.root, ".zvec-grep"));
    const state = await inspect(engine, scope, signal());
    assert.equal(state.kind, "compatible-local");
    if (state.kind !== "compatible-local") return;
    assert.equal(state.model, "local/potion-code-16m-v2");
    assert.equal(state.graph, true);
    assert.match(state.scanIdentity, /^[a-f0-9]{64}$/);
    assert.match(state.storageGeneration, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(state.scan.useDefaultIgnores, true);
    assert.equal(state.scan.nestedGit, true);
    assert.deepEqual(state.scan.ignoreFiles, []);
    assert.equal(calls.length, 0);
    assert.deepEqual(snapshotTree(join(fixture.root, ".zvec-grep")), before);
    assert.equal(existsSync(join(fixture.root, ".zvec-grep")), true);
  } finally {
    await fixture.cleanup();
  }
});

test("inspection recognizes verified pending native builds without mutation and rejects unverified temp state", async () => {
  await withTempDir("pi-zv-inspect-pending-", async (base) => {
    await withIsolatedEnvironment(base, async () => {
      const { engine, calls } = makeRecordingEngine();
      const pendingBuild = (overrides: Record<string, unknown> = {}): string =>
        JSON.stringify({
          index_version: 2,
          generation: "55555555-5555-4555-8555-555555555555",
          previous_manifest: null,
          had_index: false,
          publishing: false,
          ...overrides,
        });

      const firstRoot = join(base, "first-build");
      await mkdir(join(firstRoot, ".zvec-grep", "locks"), { recursive: true });
      await mkdir(join(firstRoot, ".zvec-grep", "temp", "new"), { recursive: true });
      await writeFile(join(firstRoot, ".zvec-grep", "temp", "build.json"), pendingBuild());
      const firstScope = await compileScope(firstRoot);
      const firstBefore = snapshotTree(join(firstRoot, ".zvec-grep"));
      const first = await inspect(engine, firstScope, signal());
      assert.equal(first.kind, "unknown");
      if (first.kind === "unknown") {
        assert.equal(first.pendingBuild?.manifest, null);
      }
      assert.deepEqual(snapshotTree(join(firstRoot, ".zvec-grep")), firstBefore);

      const rebuildRoot = join(base, "pending-rebuild");
      await mkdir(join(rebuildRoot, ".zvec-grep"), { recursive: true });
      await writeManifest(rebuildRoot, manifestFixture({ root: rebuildRoot, graphIndexing: true }));
      await mkdir(join(rebuildRoot, ".zvec-grep", "temp", "new"), { recursive: true });
      await writeFile(
        join(rebuildRoot, ".zvec-grep", "temp", "build.json"),
        pendingBuild({ previous_manifest: "a".repeat(64), had_index: true }),
      );
      const rebuildScope = await compileScope(rebuildRoot);
      const rebuildBefore = snapshotTree(join(rebuildRoot, ".zvec-grep"));
      const rebuild = await inspect(engine, rebuildScope, signal());
      assert.equal(rebuild.kind, "unknown");
      if (rebuild.kind === "unknown" && rebuild.pendingBuild?.manifest) {
        assert.equal(rebuild.pendingBuild.manifest.model, "local/potion-code-16m-v2");
        assert.equal(rebuild.pendingBuild.manifest.graph, true);
        assert.equal(rebuild.pendingBuild.manifest.storageGeneration, "11111111-1111-4111-8111-111111111111");
        assert.match(rebuild.pendingBuild.manifest.scanIdentity, /^[a-f0-9]{64}$/);
      } else {
        assert.fail("verified pending rebuild must expose its underlying manifest snapshot");
      }
      assert.deepEqual(snapshotTree(join(rebuildRoot, ".zvec-grep")), rebuildBefore);

      const badJsonRoot = join(base, "bad-json");
      await mkdir(join(badJsonRoot, ".zvec-grep", "temp"), { recursive: true });
      await writeFile(join(badJsonRoot, ".zvec-grep", "temp", "build.json"), '{"index_version":2,"generation":');
      const badJson = await inspect(engine, await compileScope(badJsonRoot), signal());
      assert.equal(badJson.kind, "unknown");
      if (badJson.kind === "unknown") assert.equal(badJson.pendingBuild, undefined);

      const extraKeyRoot = join(base, "extra-key");
      await mkdir(join(extraKeyRoot, ".zvec-grep", "temp"), { recursive: true });
      await writeFile(
        join(extraKeyRoot, ".zvec-grep", "temp", "build.json"),
        pendingBuild({ unexpected: true }),
      );
      const extraKey = await inspect(engine, await compileScope(extraKeyRoot), signal());
      assert.equal(extraKey.kind, "unknown");
      if (extraKey.kind === "unknown") assert.equal(extraKey.pendingBuild, undefined);

      const wrongHadIndexRoot = join(base, "wrong-had-index");
      await mkdir(join(wrongHadIndexRoot, ".zvec-grep"), { recursive: true });
      await writeManifest(wrongHadIndexRoot, manifestFixture({ root: wrongHadIndexRoot }));
      await mkdir(join(wrongHadIndexRoot, ".zvec-grep", "temp"), { recursive: true });
      await writeFile(
        join(wrongHadIndexRoot, ".zvec-grep", "temp", "build.json"),
        pendingBuild({ had_index: false, previous_manifest: null }),
      );
      const wrongHadIndex = await inspect(engine, await compileScope(wrongHadIndexRoot), signal());
      assert.equal(wrongHadIndex.kind, "unknown");
      if (wrongHadIndex.kind === "unknown") assert.equal(wrongHadIndex.pendingBuild, undefined);

      const linkedRoot = join(base, "linked-temp");
      await mkdir(join(linkedRoot, ".zvec-grep"), { recursive: true });
      await writeFile(join(base, "outside-build.json"), pendingBuild());
      await symlink(join(base, "outside-build.json"), join(linkedRoot, ".zvec-grep", "temp"));
      const linked = await inspect(engine, await compileScope(linkedRoot), signal());
      assert.equal(linked.kind, "unknown");
      if (linked.kind === "unknown") assert.equal(linked.pendingBuild, undefined);

      assert.equal(calls.length, 0);
    });
  });
});
