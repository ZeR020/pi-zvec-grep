import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import test from "node:test";
import { createLocalShell, makeEngine, resolvePackagedBinary } from "../src/engine.ts";
import { query } from "../src/query.ts";
import {
  compileScope,
  gitExcludeHasManagedEntry,
  hasGitMetadataEntry,
  isSafeRelativePath,
  ScopeError,
} from "../src/scope.ts";
import { createTestFixture, initGitRepo, writeFixtureFile } from "./support.ts";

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

test("native membership and narrowing filters", async () => {
  const fixture = await createTestFixture("pi-zg-native-ref-");
  try {
    const root = realpathSync(fixture.root);
    initGitRepo(root);
    await writeFixtureFile(root, ".gitignore", "ignored.ts\nnotes/\n");
    await writeFixtureFile(root, ".git/info/exclude", "local-only.ts\n");
    await writeFixtureFile(root, "src/ordinary.ts", 'export const a = "ZQNATIVE ordinary";\n');
    await writeFixtureFile(root, "docs/public.md", "ZQNATIVE public\n");
    await writeFixtureFile(root, "ignored.ts", 'export const i = "ZQNATIVE ignored";\n');
    await writeFixtureFile(root, "notes/hidden-by-gitignore.md", "ZQNATIVE gitignored\n");
    await writeFixtureFile(root, "local-only.ts", 'export const l = "ZQNATIVE local";\n');
    await writeFixtureFile(root, ".hidden/secret.ts", 'export const h = "ZQNATIVE hidden";\n');
    await writeFixtureFile(root, "nested/.git/HEAD", "ref: refs/heads/main\n");
    await writeFixtureFile(root, "nested/inside.ts", 'export const n = "ZQNATIVE nested";\n');
    await writeFixtureFile(root, ".env", "TOKEN=ZQNATIVE env\n");

    const shell = createLocalShell({ runtimeEnv: fixture.runtimeEnv });
    const engine = makeEngine(shell, resolvePackagedBinary());
    const scope = await compileScope(root);

    assert.deepEqual([...scope.scanArguments], []);
    assert.equal(existsSync(join(root, ".zvec-grep")), false);

    // Baseline exact search matches native `zg --rg` identically for nested Git, local excludes, ordinary ignores and hidden paths.
    const nativeBaseline = await engine.run(
      root,
      ["--rg", "-F", "-e", "ZQNATIVE", "--mode", "direct", "--color", "never"],
      signal(),
      "non-model",
    );
    assert.equal(nativeBaseline.exitCode, 0, nativeBaseline.stderr);
    const nativePaths = parseNativeRgPaths(nativeBaseline.output);

    const actualBaseline = await query(
      engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQNATIVE", mode: "literal", limit: 50 },
      signal(),
    );
    const actualPaths = [...new Set(actualBaseline.hits.map((hit) => hit.path))].sort();
    assert.deepEqual(actualPaths, nativePaths);
    assert(!actualPaths.includes("ignored.ts"));
    assert(!actualPaths.includes("notes/hidden-by-gitignore.md"));
    assert(!actualPaths.includes(".hidden/secret.ts"));

    // Positive narrowing glob must narrow native paths and NEVER bring ignored.ts into results.
    const narrowedTs = await query(
      engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQNATIVE", mode: "literal", globs: ["*.ts"], limit: 50 },
      signal(),
    );
    const actualTsPaths = [...new Set(narrowedTs.hits.map((hit) => hit.path))].sort();
    const expectedNativeTs = nativePaths.filter((path) => path.endsWith(".ts"));
    assert.deepEqual(actualTsPaths, expectedNativeTs);
    assert(!actualTsPaths.includes("ignored.ts"));

    // Negative glob and type filters also narrow native selection without widening.
    const narrowedNoDocs = await query(
      engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQNATIVE", mode: "literal", globs: ["!docs/**"], limit: 50 },
      signal(),
    );
    assert.deepEqual(
      [...new Set(narrowedNoDocs.hits.map((hit) => hit.path))].sort(),
      nativePaths.filter((path) => !path.startsWith("docs/")),
    );

    const narrowedMd = await query(
      engine,
      scope,
      undefined,
      { kind: "exact", pattern: "ZQNATIVE", mode: "literal", types: ["markdown"], limit: 50 },
      signal(),
    );
    assert.deepEqual(
      [...new Set(narrowedMd.hits.map((hit) => hit.path))].sort(),
      nativePaths.filter((path) => path.endsWith(".md")),
    );

    // Exact search must not create any scope artifacts under .zvec-grep.
    assert.equal(existsSync(join(root, ".zvec-grep")), false);
  } finally {
    await fixture.cleanup();
  }
});

test("compileScope preserves physical root containment, metadata exclusion and symlink guards without custom file rules", async () => {
  const fixture = await createTestFixture("pi-zg-scope-guards-");
  try {
    const root = realpathSync(fixture.root);
    await writeFixtureFile(root, "src/ordinary.ts", "export const ok = 1;\n");
    await writeFixtureFile(root, "nested/.git/HEAD", "ref: refs/heads/main\n");
    await writeFixtureFile(root, "nested/inside.ts", "export const nested = 1;\n");
    await writeFixtureFile(fixture.workDir, "outside.ts", "export const outside = 1;\n");
    await symlink(join(fixture.workDir, "outside.ts"), join(root, "escape-link.ts"));
    await mkdir(join(fixture.workDir, "outside-dir"), { recursive: true });
    await writeFixtureFile(fixture.workDir, "outside-dir/leak.ts", "export const leak = 1;\n");
    await symlink(join(fixture.workDir, "outside-dir"), join(root, "escape-dir"));

    const scope = await compileScope(fixture.root);
    assert.equal(scope.root, root);
    assert.match(scope.fingerprint, /^[a-f0-9]{64}$/);
    assert.deepEqual([...scope.scanArguments], []);
    assert.equal(existsSync(`${root}${sep}.zvec-grep`), false);

    assert.equal(scope.includes("src/ordinary.ts"), true);
    assert.equal(scope.includes("nested/inside.ts"), true);
    assert.equal(scope.includes(join(root, "src/ordinary.ts")), true);

    for (const denied of [
      "",
      ".",
      "../outside.ts",
      join(fixture.workDir, "outside.ts"),
      "/etc/passwd",
      "src/../outside.ts",
      "escape-link.ts",
      "escape-dir/leak.ts",
      ".git/config",
      "nested/.git/HEAD",
      ".zvec-grep/manifest.json",
      "src/bad\x00file.ts",
    ]) {
      assert.equal(scope.includes(denied), false, `expected denied path: ${JSON.stringify(denied)}`);
    }

    await assert.rejects(() => compileScope(join(fixture.workDir, "nonexistent")), ScopeError);
    await assert.rejects(() => compileScope(join(fixture.workDir, "outside.ts")), ScopeError);
  } finally {
    await fixture.cleanup();
  }
});

test("Git metadata helpers reject symlinks and unsafe gitdir redirects while supporting linked worktrees", async () => {
  const fixture = await createTestFixture("pi-zg-scope-git-");
  try {
    const root = realpathSync(fixture.root);
    assert.equal(hasGitMetadataEntry(root), false);
    assert.equal(gitExcludeHasManagedEntry(root), false);
    assert.equal(isSafeRelativePath("src/a.ts"), true);
    assert.equal(isSafeRelativePath("../a.ts"), false);
    assert.equal(isSafeRelativePath(".git/config"), false);
    assert.equal(isSafeRelativePath(".zvec-grep/manifest.json"), false);

    initGitRepo(root);
    assert.equal(hasGitMetadataEntry(root), true);
    assert.equal(gitExcludeHasManagedEntry(root), false);
    await writeFile(join(root, ".git", "info", "exclude"), "local.ts\n/.zvec-grep/\n");
    assert.equal(gitExcludeHasManagedEntry(root), true);

    // Symlinked exclude metadata fails safely (returns false so shell guard handles it).
    const outsideExclude = join(fixture.workDir, "outside-exclude");
    await writeFile(outsideExclude, "/.zvec-grep/\n");
    await rm(join(root, ".git", "info", "exclude"));
    await symlink(outsideExclude, join(root, ".git", "info", "exclude"));
    assert.equal(gitExcludeHasManagedEntry(root), false);

    // Linked worktree resolves common exclude safely.
    const main = join(fixture.workDir, "main");
    const worktree = join(fixture.workDir, "wt");
    await mkdir(join(main, "src"), { recursive: true });
    await writeFile(join(main, "src", "a.ts"), "export const a = 1;\n");
    const git = (cwd: string, args: readonly string[]): void => {
      execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.test", ...args], {
        cwd,
        stdio: "ignore",
      });
    };
    git(main, ["init", "-q"]);
    git(main, ["add", "."]);
    git(main, ["commit", "-qm", "init"]);
    git(main, ["worktree", "add", "-q", "--detach", worktree, "HEAD"]);
    assert.equal(gitExcludeHasManagedEntry(realpathSync(worktree)), false);
    await writeFile(join(main, ".git", "info", "exclude"), "/.zvec-grep/\n");
    assert.equal(gitExcludeHasManagedEntry(realpathSync(worktree)), true);
  } finally {
    await fixture.cleanup();
  }
});
