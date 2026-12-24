import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { IndexLockBusyError, withIndexLock } from "../src/coordination.ts";
import { resolveProject, type TrustEvidence } from "../src/project.ts";
import { isProcessAlive, waitForFile, waitForPidGone } from "./support.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const LOCK_CHILD = join(TEST_DIR, "fixtures", "lock-child.ts");

interface ChildConfig {
  root: string;
  mode: "build" | "hold" | "abort-owner";
  readyFile?: string;
  startFile?: string;
  startedFile?: string;
  releaseFile?: string;
  resultFile: string;
  abortAfterMs?: number;
  holdMs?: number;
  builtMarker?: string;
  buildDir?: string;
}

interface ChildResult {
  status: "done" | "error";
  pid?: number;
  actionRuns?: number;
  builds?: number;
  name?: string;
  code?: string;
  message?: string;
  value?: { built?: boolean } | null;
}

interface LaunchedChild {
  child: ChildProcess;
  pid: number;
  result: Promise<ChildResult>;
  exited: Promise<void>;
  hasExited(): boolean;
  stderr(): string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

function trustFor(root: string): TrustEvidence {
  let physical = root;
  try {
    physical = execFileSync("realpath", [root], { encoding: "utf8" }).trim();
  } catch {
    // Fall back to the provided root when it cannot be resolved yet.
  }
  return {
    isTrusted: async (path) => path === physical,
    coversPath: async (path) => path === physical,
  };
}

async function withBase(action: (base: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-lock-"));
  try {
    await action(realpathSyncPath(base));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function realpathSyncPath(path: string): string {
  try {
    return execFileSync("realpath", [path], { encoding: "utf8" }).trim();
  } catch {
    return path;
  }
}

async function writeConfig(base: string, name: string, config: ChildConfig): Promise<string> {
  const path = join(base, `${name}.json`);
  await writeFile(path, JSON.stringify(config));
  return path;
}

function launch(configPath: string, resultFile: string): LaunchedChild {
  const child = spawn(process.execPath, [LOCK_CHILD, configPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("child did not start");
  let stderrText = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString();
  });
  let exitedFlag = false;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => {
      exitedFlag = true;
      resolve();
    });
  });
  const result = (async (): Promise<ChildResult> => {
    const deadline = Date.now() + 15_000;
    while (Date.now() <= deadline) {
      if (existsSync(resultFile)) {
        const parsed = JSON.parse(await readFile(resultFile, "utf8")) as ChildResult;
        await Promise.race([exited, delay(5_000)]);
        return parsed;
      }
      if (exitedFlag) {
        if (existsSync(resultFile)) continue;
        throw new Error(`child exited before writing result: stderr=${stderrText}`);
      }
      await delay(20);
    }
    child.kill("SIGKILL");
    throw new Error(`timed out waiting for child result: stderr=${stderrText}`);
  })();
  void result.catch(() => {});
  return {
    child,
    pid,
    result,
    exited,
    hasExited: () => exitedFlag,
    stderr: () => stderrText,
  };
}

async function waitForStarted(path: string): Promise<void> {
  await waitForFile(path, 10_000);
}

function countBuilds(buildDir: string): number {
  if (!existsSync(buildDir)) return 0;
  return readdirSync(buildDir).filter((name) => name.endsWith(".json")).length;
}

async function cleanupChildren(children: LaunchedChild[]): Promise<void> {
  for (const child of children) {
    if (!child.hasExited()) {
      child.child.kill("SIGKILL");
      await Promise.race([child.exited, delay(2_000)]);
    }
  }
}

test("two processes serialize one build per checkout after locked state recheck", async () => {
  await withBase(async (base) => {
    const root = join(base, "project");
    await mkdir(root, { recursive: true });
    const builtMarker = join(base, "built.marker");
    const buildDir = join(base, "builds");
    const startFile = join(base, "start");
    const children: LaunchedChild[] = [];
    const results: Promise<ChildResult>[] = [];
    try {
      for (const index of [0, 1]) {
        const resultFile = join(base, `result-${index}.json`);
        const configPath = await writeConfig(base, `config-${index}`, {
          root,
          mode: "build",
          readyFile: join(base, `ready-${index}`),
          startFile,
          startedFile: join(base, `started-${index}`),
          resultFile,
          builtMarker,
          buildDir,
          holdMs: 300,
        });
        const launched = launch(configPath, resultFile);
        children.push(launched);
        results.push(launched.result);
      }
      await Promise.all([waitForFile(join(base, "ready-0"), 10_000), waitForFile(join(base, "ready-1"), 10_000)]);
      await writeFile(startFile, "go\n");
      const outcomes = await Promise.all(results);
      const first = outcomes[0]!;
      const second = outcomes[1]!;
      assert.equal(first.status, "done", JSON.stringify(first));
      assert.equal(second.status, "done", JSON.stringify(second));
      await Promise.all(children.map((child) => child.exited));
      assert.equal(countBuilds(buildDir), 1);
      assert.equal([first, second].filter((result) => result.builds === 1).length, 1);
      assert.equal(first.actionRuns, 1);
      assert.equal(second.actionRuns, 1);
    } finally {
      await cleanupChildren(children);
    }
  });
});

test("aborting a waiter does not stop the owner and releases no lock early", async () => {
  await withBase(async (base) => {
    const root = join(base, "project");
    await mkdir(root, { recursive: true });
    const releaseFile = join(base, "release");
    const startedFile = join(base, "owner-started");
    const ownerResult = join(base, "owner-result.json");
    const waiterResult = join(base, "waiter-result.json");
    const children: LaunchedChild[] = [];
    try {
      const owner = launch(
        await writeConfig(base, "owner", {
          root,
          mode: "hold",
          startedFile,
          releaseFile,
          resultFile: ownerResult,
        }),
        ownerResult,
      );
      children.push(owner);
      await waitForStarted(startedFile);

      const waiter = launch(
        await writeConfig(base, "waiter", {
          root,
          mode: "build",
          resultFile: waiterResult,
          buildDir: join(base, "builds"),
          builtMarker: join(base, "built.marker"),
          holdMs: 300,
          abortAfterMs: 120,
        }),
        waiterResult,
      );
      children.push(waiter);
      const waiterOutcome = await waiter.result;
      assert.equal(waiterOutcome.status, "error", JSON.stringify(waiterOutcome));
      assert.equal(waiterOutcome.code, "ZG_CANCELLED");
      assert.equal(waiterOutcome.actionRuns, 0);
      assert.equal(isProcessAlive(owner.pid), true);
      assert.equal(existsSync(ownerResult), false);
      assert.equal(countBuilds(join(base, "builds")), 0);

      await writeFile(releaseFile, "release\n");
      const ownerOutcome = await owner.result;
      assert.equal(ownerOutcome.status, "done", JSON.stringify(ownerOutcome));
      await Promise.all(children.map((child) => child.exited));
      assert.equal(countBuilds(join(base, "builds")), 0);
    } finally {
      await cleanupChildren(children);
    }
  });
});

test("cancelling the owner releases the lock so a waiter reacquires and rechecks", async () => {
  await withBase(async (base) => {
    const root = join(base, "project");
    await mkdir(root, { recursive: true });
    const ownerStarted = join(base, "owner-started");
    const ownerResult = join(base, "owner-result.json");
    const waiterResult = join(base, "waiter-result.json");
    const buildDir = join(base, "builds");
    const builtMarker = join(base, "built.marker");
    const children: LaunchedChild[] = [];
    try {
      const owner = launch(
        await writeConfig(base, "owner", {
          root,
          mode: "abort-owner",
          startedFile: ownerStarted,
          resultFile: ownerResult,
          abortAfterMs: 250,
        }),
        ownerResult,
      );
      children.push(owner);
      await waitForStarted(ownerStarted);

      const waiter = launch(
        await writeConfig(base, "waiter", {
          root,
          mode: "build",
          resultFile: waiterResult,
          buildDir,
          builtMarker,
          holdMs: 50,
        }),
        waiterResult,
      );
      children.push(waiter);

      const [ownerOutcome, waiterOutcome] = await Promise.all([owner.result, waiter.result]);
      assert.equal(ownerOutcome.status, "error", JSON.stringify(ownerOutcome));
      assert.equal(ownerOutcome.code, "ZG_CANCELLED");
      assert.equal(ownerOutcome.actionRuns, 1);
      assert.equal(waiterOutcome.status, "done", JSON.stringify(waiterOutcome));
      assert.equal(waiterOutcome.actionRuns, 1);
      assert.equal(waiterOutcome.builds, 1);
      assert.equal(countBuilds(buildDir), 1);
      await Promise.all(children.map((child) => child.exited));
      assert.equal(isProcessAlive(owner.pid), false);
      assert.equal(isProcessAlive(waiter.pid), false);
    } finally {
      await cleanupChildren(children);
    }
  });
});

test("a killed owner leaves no stuck lock and the next process recovers", async () => {
  await withBase(async (base) => {
    const root = join(base, "project");
    await mkdir(root, { recursive: true });
    const ownerStarted = join(base, "owner-started");
    const ownerResult = join(base, "owner-result.json");
    const nextResult = join(base, "next-result.json");
    const buildDir = join(base, "builds");
    const builtMarker = join(base, "built.marker");
    const children: LaunchedChild[] = [];
    try {
      const owner = launch(
        await writeConfig(base, "owner", {
          root,
          mode: "hold",
          startedFile: ownerStarted,
          releaseFile: join(base, "never-released"),
          resultFile: ownerResult,
        }),
        ownerResult,
      );
      children.push(owner);
      await waitForStarted(ownerStarted);

      owner.child.kill("SIGKILL");
      await owner.exited;
      await waitForPidGone(owner.pid);

      const next = launch(
        await writeConfig(base, "next", {
          root,
          mode: "build",
          resultFile: nextResult,
          buildDir,
          builtMarker,
          holdMs: 0,
        }),
        nextResult,
      );
      children.push(next);
      const outcome = await next.result;
      assert.equal(outcome.status, "done", JSON.stringify(outcome));
      assert.equal(outcome.actionRuns, 1);
      assert.equal(outcome.builds, 1);
      assert.equal(countBuilds(buildDir), 1);
      await next.exited;
      assert.equal(isProcessAlive(next.pid), false);
      assert.equal(existsSync(ownerResult), false);
    } finally {
      await cleanupChildren(children);
    }
  });
});

test("separate linked worktrees never block each other", async () => {
  await withBase(async (base) => {
    const main = join(base, "main");
    const worktree = join(base, "worktree");
    await mkdir(main, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: main });
    await writeFile(join(main, "tracked.txt"), "one\n");
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "add", "tracked.txt"], {
      cwd: main,
      stdio: "ignore",
    });
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-q", "-m", "initial"],
      { cwd: main, stdio: "ignore" },
    );
    execFileSync("git", ["worktree", "add", "--detach", worktree, "HEAD"], { cwd: main, stdio: "ignore" });

    const mainProject = await resolveProject(main, trustFor(main));
    const worktreeProject = await resolveProject(worktree, trustFor(worktree));
    assert.equal(mainProject.root, realpathSyncPath(main));
    assert.equal(worktreeProject.root, realpathSyncPath(worktree));
    assert.equal(worktreeProject.isGitCheckout, true);
    assert.notEqual(mainProject.root, worktreeProject.root);

    const ownerStarted = join(base, "owner-started");
    const ownerRelease = join(base, "owner-release");
    const ownerResult = join(base, "owner-result.json");
    const worktreeResult = join(base, "worktree-result.json");
    const buildDir = join(base, "worktree-builds");
    const children: LaunchedChild[] = [];
    try {
      const owner = launch(
        await writeConfig(base, "owner", {
          root: main,
          mode: "hold",
          startedFile: ownerStarted,
          releaseFile: ownerRelease,
          resultFile: ownerResult,
        }),
        ownerResult,
      );
      children.push(owner);
      await waitForStarted(ownerStarted);

      const worktreeChild = launch(
        await writeConfig(base, "worktree", {
          root: worktree,
          mode: "build",
          resultFile: worktreeResult,
          buildDir,
          builtMarker: join(base, "worktree-built.marker"),
          holdMs: 0,
        }),
        worktreeResult,
      );
      children.push(worktreeChild);
      const outcome = await worktreeChild.result;
      assert.equal(outcome.status, "done", JSON.stringify(outcome));
      assert.equal(outcome.builds, 1);
      assert.equal(isProcessAlive(owner.pid), true);
      assert.equal(existsSync(ownerResult), false);
      assert.equal(countBuilds(buildDir), 1);

      await writeFile(ownerRelease, "release\n");
      const ownerOutcome = await owner.result;
      assert.equal(ownerOutcome.status, "done", JSON.stringify(ownerOutcome));
      await Promise.all(children.map((child) => child.exited));
    } finally {
      await cleanupChildren(children);
    }
  });
});

test("lock failures return busy without running the action and action errors release the lock", async () => {
  await withBase(async (base) => {
    const root = join(base, "project");
    const outside = join(base, "outside");
    await mkdir(root, { recursive: true });
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(root, ".zvec-grep"));
    const project = await resolveProject(root, trustFor(root));
    let actionCalls = 0;
    await assert.rejects(
      () =>
        withIndexLock(project, signal(), async () => {
          actionCalls += 1;
          return "unexpected";
        }),
      IndexLockBusyError,
    );
    assert.equal(actionCalls, 0);
    assert.deepEqual(await readdirOrEmpty(outside), []);

    const cleanRoot = join(base, "clean-project");
    await mkdir(cleanRoot, { recursive: true });
    const cleanProject = await resolveProject(cleanRoot, trustFor(cleanRoot));
    await assert.rejects(
      () =>
        withIndexLock(cleanProject, signal(), async () => {
          throw new Error("action failed");
        }),
      /action failed/,
    );
    const recovered = await withIndexLock(cleanProject, signal(), async () => "recovered");
    assert.equal(recovered, "recovered");

    const corruptRoot = join(base, "corrupt-project");
    await mkdir(join(corruptRoot, ".zvec-grep", "pi-zg"), { recursive: true });
    await writeFile(join(corruptRoot, ".zvec-grep", "pi-zg", "index-lock.sqlite"), "not a sqlite database\n");
    const corruptProject = await resolveProject(corruptRoot, trustFor(corruptRoot));
    let corruptCalls = 0;
    await assert.rejects(
      () =>
        withIndexLock(corruptProject, signal(), async () => {
          corruptCalls += 1;
          return "unexpected";
        }),
      IndexLockBusyError,
    );
    assert.equal(corruptCalls, 0);
  });
});

test("same-process waiters serialize and abort independently", async () => {
  await withBase(async (base) => {
    const root = join(base, "project");
    await mkdir(root, { recursive: true });
    const project = await resolveProject(root, trustFor(root));
    let release!: () => void;
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ownerEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      ownerEntered = resolve;
    });
    let actionRuns = 0;
    const owner = withIndexLock(project, signal(), async () => {
      actionRuns += 1;
      ownerEntered();
      await releasePromise;
      return "owner";
    });
    await entered;
    const controller = new AbortController();
    const abortedWaiter = withIndexLock(project, controller.signal, async () => {
      actionRuns += 1;
      return "aborted";
    });
    const queuedWaiter = withIndexLock(project, signal(), async () => {
      actionRuns += 1;
      return "queued";
    });
    setTimeout(() => controller.abort(), 80);
    await assert.rejects(
      abortedWaiter,
      (error: unknown) =>
        error instanceof Error && (error as { code?: string }).code === "ZG_CANCELLED",
    );
    release();
    assert.equal(await owner, "owner");
    assert.equal(await queuedWaiter, "queued");
    assert.equal(actionRuns, 2);
  });
});

async function readdirOrEmpty(path: string): Promise<string[]> {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}
