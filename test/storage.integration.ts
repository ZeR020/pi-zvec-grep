import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { createLocalShell, makeEngine, resolvePackagedBinary } from "../src/engine.ts";
import { ensureIndex } from "../src/indexer.ts";
import type { Project } from "../src/project.ts";
import { compileScope } from "../src/scope.ts";
import { loadSettings } from "../src/settings.ts";
import { cleanup, StorageError } from "../src/storage.ts";

// Private seeded model copy (never the live cache): the shared uncommitted preload seeds any
// `mkdtemp` prefix containing "model-cache" from the read-only /dev-cache snapshot.
const modelCache = await mkdtemp(join(tmpdir(), "pi-zg-storage-model-cache-"));
const agentDir = await mkdtemp(join(tmpdir(), "pi-zg-storage-agent-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(modelCache, { recursive: true, force: true });
  await rm(agentDir, { recursive: true, force: true });
});

function signal(): AbortSignal {
  return new AbortController().signal;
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

test("confirmed project index cleanup validates a real pinned native layout and preserves unrelated nested data", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-storage-integration-"));
  try {
    const rootRaw = join(base, "project");
    const stateDir = join(base, "state");
    await mkdir(join(rootRaw, "src"), { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await writeFile(
      join(rootRaw, "src", "calls.ts"),
      "export function calleeFn(): number { return 1; }\nexport function callerFn(): number { return calleeFn(); }\n",
    );
    await writeFile(join(rootRaw, "src", "other.ts"), "export const other = 42;\n");
    const root = await realpath(rootRaw);
    const project: Project = { root, cwd: root, isGitCheckout: false };

    const shell = createLocalShell({
      runtimeEnv: { DEV_SANDBOX: "0", ZVEC_GREP_HOME: stateDir, ZVEC_GREP_MODEL_CACHE: modelCache },
    });
    const engine = makeEngine(shell, resolvePackagedBinary());
    const settings = await loadSettings(project);
    const scope = await compileScope(root);
    await ensureIndex(engine, project, settings, scope, "auto", signal(), () => {});

    const storage = join(root, ".zvec-grep");
    assert.ok(existsSync(join(storage, "manifest.json")), "the real engine must leave a manifest");
    assert.ok(existsSync(join(storage, "index")), "the real engine must leave native index storage");
    // Shared model-cache coordination must stay on the disposable cache, never on a live cache.
    assert.equal(existsSync(join(dirname(modelCache), ".pi-zg-cache-locks")), true);
    assert.equal(existsSync("/dev-cache/zvec-grep/.pi-zg-cache-locks"), false);

    const unrelated = join(storage, "index", "user-notes.md");
    await writeFile(unrelated, "unrelated user data");
    const before = snapshotTree(storage);
    await assert.rejects(
      () => cleanup(project, "project-index", true, { expectedTargetPath: storage }),
      (error: unknown) => error instanceof StorageError && error.code === "ZG_STORAGE_BLOCKED",
    );
    assert.deepEqual(snapshotTree(storage), before, "a refused cleanup must delete nothing");
    assert.equal(await readFileSync(unrelated, "utf8"), "unrelated user data");

    await rm(unrelated, { force: true });
    await cleanup(project, "project-index", true, { expectedTargetPath: storage });
    assert.equal(existsSync(join(storage, "manifest.json")), false);
    assert.equal(existsSync(join(storage, "index")), false);
    assert.equal(existsSync(join(storage, "locks")), false);
    assert.equal(existsSync(join(storage, "pi-zg")), true, "extension artifacts must be preserved");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
