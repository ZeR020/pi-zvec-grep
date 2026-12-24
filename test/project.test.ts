import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProjectAccessError, resolveProject, type Project, type TrustEvidence } from "../src/project.ts";
import { loadSettings, saveSettings, SettingsError } from "../src/settings.ts";

function canonicalSet(paths: readonly string[]): Set<string> {
  return new Set(
    paths.map((path) => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    }),
  );
}

function trustFor(trusted: readonly string[], covered: readonly string[] = trusted): TrustEvidence {
  const trustedPaths = canonicalSet(trusted);
  const coveredPaths = canonicalSet(covered);
  return {
    isTrusted: async (path) => trustedPaths.has(path),
    coversPath: async (path) => coveredPaths.has(path),
  };
}

async function withTempDir<T>(prefix: string, action: (base: string) => Promise<T>): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await action(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function makeGitDir(root: string): Promise<void> {
  await mkdir(join(root, ".git"), { recursive: true });
  await mkdir(join(root, "src"), { recursive: true });
}

function projectFor(root: string): Project {
  const physical = realpathSync(root);
  return { root: physical, cwd: physical, isGitCheckout: false };
}

async function withSettingsEnv<T>(action: (agentDir: string) => Promise<T>): Promise<T> {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-zg-agent-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    return await action(agentDir);
  } finally {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(agentDir, { recursive: true, force: true });
  }
}

test("resolveProject selects a trusted checkout root from a nested working directory", async () => {
  await withTempDir("pi-zg-project-checkout-", async (base) => {
    const root = join(base, "repo");
    await makeGitDir(root);
    const cwd = join(root, "src");
    const resolved = await resolveProject(cwd, trustFor([root]));
    assert.equal(resolved.root, realpathSync(root));
    assert.equal(resolved.cwd, realpathSync(cwd));
    assert.equal(resolved.isGitCheckout, true);
  });
});

test("resolveProject falls back to a trusted subdirectory when parent checkout trust is unproven", async () => {
  await withTempDir("pi-zg-project-subdir-", async (base) => {
    const root = join(base, "repo");
    await makeGitDir(root);
    const subdir = join(root, "packages", "mine");
    await mkdir(subdir, { recursive: true });
    const resolved = await resolveProject(subdir, trustFor([subdir]));
    assert.equal(resolved.root, realpathSync(subdir));
    assert.equal(resolved.isGitCheckout, false);
  });
});

test("resolveProject recognizes a worktree root and never promotes to the main checkout", async () => {
  await withTempDir("pi-zg-project-worktree-", async (base) => {
    const main = join(base, "main");
    const worktree = join(base, "worktree");
    await mkdir(join(main, ".git", "worktrees", "wt"), { recursive: true });
    await mkdir(join(worktree, "src"), { recursive: true });
    await writeFile(join(worktree, ".git"), `gitdir: ${join(main, ".git", "worktrees", "wt")}\n`);
    const resolved = await resolveProject(join(worktree, "src"), trustFor([worktree]));
    assert.equal(resolved.root, realpathSync(worktree));
    assert.equal(resolved.isGitCheckout, true);
  });
});

test("resolveProject stops at a nested repository and does not skip to an outer trusted checkout", async () => {
  await withTempDir("pi-zg-project-nested-", async (base) => {
    const outer = join(base, "outer");
    const nested = join(outer, "nested");
    await makeGitDir(outer);
    await makeGitDir(nested);
    const cwd = join(nested, "src");

    await assert.rejects(() => resolveProject(cwd, trustFor([outer])), ProjectAccessError);

    const resolved = await resolveProject(cwd, trustFor([outer, nested]));
    assert.equal(resolved.root, realpathSync(nested));
    assert.equal(resolved.isGitCheckout, true);
  });
});

test("resolveProject accepts trusted non-Git folders and canonicalizes symlinked cwd", async () => {
  await withTempDir("pi-zg-project-plain-", async (base) => {
    const folder = join(base, "plain");
    const alias = join(base, "alias");
    await mkdir(join(folder, "src"), { recursive: true });
    await symlink(folder, alias);
    const resolved = await resolveProject(join(alias, "src"), trustFor([folder, join(folder, "src")]));
    assert.equal(resolved.root, realpathSync(join(folder, "src")));
    assert.equal(resolved.isGitCheckout, false);
  });
});

test("resolveProject denies missing trust, missing shell coverage and invalid directories", async () => {
  await withTempDir("pi-zg-project-deny-", async (base) => {
    const root = join(base, "repo");
    await makeGitDir(root);
    const cwd = join(root, "src");

    await assert.rejects(() => resolveProject(cwd, trustFor([])), ProjectAccessError);
    await assert.rejects(
      () =>
        resolveProject(cwd, {
          isTrusted: async () => true,
          coversPath: async () => false,
        }),
      ProjectAccessError,
    );
    await assert.rejects(() => resolveProject(cwd, trustFor([root], [])), ProjectAccessError);
    await assert.rejects(() => resolveProject(join(base, "missing"), trustFor([base])), ProjectAccessError);
    await writeFile(join(base, "file"), "x");
    await assert.rejects(() => resolveProject(join(base, "file"), trustFor([base])), ProjectAccessError);
  });
});

test("settings inherit from global over defaults and reset cleanly", async () => {
  await withTempDir("pi-zg-settings-", async (base) => {
    const root = join(base, "project");
    await mkdir(root, { recursive: true });
    const project = projectFor(root);
    await withSettingsEnv(async (agentDir) => {
      assert.deepEqual(await loadSettings(project), {
        embeddingModel: undefined,
        graph: true,
        defaultLimit: 5,
        defaultPreview: "none",
        warmMode: false,
      });

      await saveSettings(project, "global", {
        embeddingModel: "local/potion-code-16m-v2",
        graph: false,
        defaultLimit: 4,
        defaultPreview: "short",
        warmMode: true,
      });
      await saveSettings(project, "project", {
        graph: true,
        defaultLimit: 3,
        defaultPreview: "full",
        warmMode: false,
      });
      assert.deepEqual(await loadSettings(project), {
        embeddingModel: "local/potion-code-16m-v2",
        graph: true,
        defaultLimit: 3,
        defaultPreview: "full",
        warmMode: false,
      });

      await saveSettings(project, "project", {
        graph: null,
        defaultLimit: null,
        defaultPreview: null,
        warmMode: null,
      });
      assert.deepEqual(await loadSettings(project), {
        embeddingModel: "local/potion-code-16m-v2",
        graph: false,
        defaultLimit: 4,
        defaultPreview: "short",
        warmMode: true,
      });

      await saveSettings(project, "global", {
        embeddingModel: null,
        graph: null,
        defaultLimit: null,
        defaultPreview: null,
        warmMode: null,
      });
      assert.deepEqual(await loadSettings(project), {
        embeddingModel: undefined,
        graph: true,
        defaultLimit: 5,
        defaultPreview: "none",
        warmMode: false,
      });

      const before = await readFile(join(agentDir, "pi-zvec-grep", "settings.json"), "utf8");
      await assert.rejects(
        () => saveSettings(project, "project", { includeList: ["notes/keep.md"] } as never),
        SettingsError,
      );
      await assert.rejects(
        () => saveSettings(project, "global", { includeList: ["notes/keep.md"] } as never),
        SettingsError,
      );
      await assert.rejects(
        () => saveSettings(project, "global", { embeddingModel: "qwen/text-embedding-v4" }),
        SettingsError,
      );
      await assert.rejects(() => saveSettings(project, "project", { defaultLimit: 0 }), SettingsError);
      await assert.rejects(() => saveSettings(project, "project", { defaultLimit: 51 }), SettingsError);
      await assert.rejects(() => saveSettings(project, "project", { defaultLimit: 2.5 }), SettingsError);
      await assert.rejects(
        () => saveSettings(project, "global", { defaultPreview: "detail" as never }),
        SettingsError,
      );
      assert.equal(await readFile(join(agentDir, "pi-zvec-grep", "settings.json"), "utf8"), before);
    });
  });
});

test("saveSettings accepts explicit undefined embeddingModel without throwing or clearing saved value", async () => {
  await withTempDir("pi-zg-settings-undef-model-", async (base) => {
    const root = join(base, "project");
    await mkdir(root, { recursive: true });
    const project = projectFor(root);
    await withSettingsEnv(async () => {
      await saveSettings(project, "global", { embeddingModel: "local/potion-code-16m-v2" });
      await saveSettings(project, "project", { embeddingModel: "local/bge-small-en-v1.5" });

      await saveSettings(project, "project", { embeddingModel: undefined });
      await saveSettings(project, "global", { embeddingModel: undefined });

      assert.equal((await loadSettings(project)).embeddingModel, "local/bge-small-en-v1.5");
      await saveSettings(project, "project", { embeddingModel: null });
      assert.equal((await loadSettings(project)).embeddingModel, "local/potion-code-16m-v2");
    });
  });
});

test("settings are keyed by canonical project root and never read project files", async () => {
  await withTempDir("pi-zg-settings-projects-", async (base) => {
    const rootA = join(base, "a");
    const rootB = join(base, "b");
    await mkdir(rootA, { recursive: true });
    await mkdir(rootB, { recursive: true });
    await mkdir(join(rootA, ".pi"), { recursive: true });
    await writeFile(join(rootA, ".pi", "zvec-grep.json"), JSON.stringify({ graph: false }));
    const projectA = projectFor(rootA);
    const projectB = projectFor(rootB);
    await withSettingsEnv(async (agentDir) => {
      await saveSettings(projectA, "project", { graph: false });
      assert.equal((await loadSettings(projectA)).graph, false);
      assert.equal((await loadSettings(projectB)).graph, true);
      const statePath = join(agentDir, "pi-zvec-grep", "settings.json");
      const state = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
      assert.deepEqual(Object.keys((state.projects as Record<string, unknown>) ?? {}), [projectA.root]);
      assert.equal((await stat(statePath)).mode & 0o777, 0o600);
      assert.equal((await stat(join(agentDir, "pi-zvec-grep"))).mode & 0o777, 0o700);
      await assert.rejects(() => stat(join(rootA, ".zvec-grep")), { code: "ENOENT" });
    });
  });
});

test("legacy settings are inert", async () => {
  await withTempDir("pi-zg-settings-state-", async (base) => {
    const root = join(base, "project");
    await mkdir(root, { recursive: true });
    const project = projectFor(root);
    await withSettingsEnv(async (agentDir) => {
      const stateDir = join(agentDir, "pi-zvec-grep");
      const statePath = join(stateDir, "settings.json");
      await mkdir(stateDir, { recursive: true });
      const original = {
        includeList: ["notes/keep.md", "docs/*.md"],
        includeKinds: ["file", "pattern"],
        customField: "keep-me",
      };
      await writeFile(
        statePath,
        JSON.stringify({
          version: 1,
          unrelated: { keep: true },
          projects: { [project.root]: original },
        }),
      );
      const effective = await loadSettings(project);
      assert.equal("includeList" in effective, false);
      assert.equal("includeEntries" in effective, false);
      await saveSettings(project, "project", { graph: false });
      const state = JSON.parse(await readFile(statePath, "utf8")) as {
        unrelated: { keep: boolean };
        projects: Record<string, Record<string, unknown>>;
      };
      const saved = state.projects[project.root]!;
      assert.deepEqual(state.unrelated, { keep: true });
      assert.deepEqual(saved.includeList, original.includeList);
      assert.deepEqual(saved.includeKinds, original.includeKinds);
      assert.equal(saved.customField, "keep-me");
      assert.equal(saved.graph, false);

      await writeFile(statePath, "{not json");
      await assert.rejects(() => loadSettings(project), SettingsError);

      await writeFile(
        statePath,
        JSON.stringify({ version: 1, global: { embeddingModel: "qwen/text-embedding-v4" } }),
      );
      await assert.rejects(() => loadSettings(project), SettingsError);
    });
  });
});
