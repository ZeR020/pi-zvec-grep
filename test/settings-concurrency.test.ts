import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { loadSettings } from "../src/settings.ts";
import type { Project } from "../src/project.ts";
import { waitForFile } from "./support.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SETTINGS_CHILD = join(TEST_DIR, "fixtures", "settings-child.ts");

interface ChildConfig {
  root: string;
  mode: "unrelated-save" | "revoke";
  resultFile: string;
  atRenameFile?: string;
  continueFile?: string;
  startFile?: string;
  maxWaitMs?: number;
  defaultLimit?: number;
}

interface ChildResult {
  status: "done" | "error";
  pid: number;
  name?: string;
  code?: string;
  message?: string;
}

interface LaunchedChild {
  child: ChildProcess;
  result: Promise<ChildResult>;
  hasExited(): boolean;
  stderr(): string;
}

interface SavedState {
  version: number;
  unrelated?: { keep: boolean };
  global?: Record<string, unknown>;
  projects: Record<string, Record<string, unknown>>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function projectFor(root: string): Project {
  return { root, cwd: root, isGitCheckout: false };
}

function launch(configPath: string, resultFile: string, agentDir: string): LaunchedChild {
  const child = spawn(process.execPath, [SETTINGS_CHILD, configPath], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, PI_CODING_AGENT_DIR: agentDir },
  });
  if (child.pid === undefined) throw new Error("child did not start");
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
    let guardTimer: NodeJS.Timeout | undefined;
    const guard = new Promise<"timeout">((resolve) => {
      guardTimer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve("timeout");
      }, 20_000);
      guardTimer.unref();
    });
    const outcome = await Promise.race([exited.then(() => "exited" as const), guard]);
    if (guardTimer !== undefined) clearTimeout(guardTimer);
    if (outcome === "timeout") throw new Error(`timed out waiting for settings child: stderr=${stderrText}`);
    try {
      return JSON.parse(await readFile(resultFile, "utf8")) as ChildResult;
    } catch (error) {
      throw new Error(`settings child wrote no result (${(error as Error).message}): stderr=${stderrText}`);
    }
  })();
  void result.catch(() => {});
  return { child, result, hasExited: () => exitedFlag, stderr: () => stderrText };
}

test("sessions sharing one settings store keep both an unrelated save and an overlapping revocation", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-settings-concurrent-"));
  const agentDir = join(base, "agent");
  const stateDir = join(agentDir, "pi-zvec-grep");
  const statePath = join(stateDir, "settings.json");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const children: LaunchedChild[] = [];
  try {
    const root = join(base, "project");
    const otherRoot = join(base, "other");
    await mkdir(stateDir, { recursive: true });
    await mkdir(join(root, "notes"), { recursive: true });
    await mkdir(otherRoot, { recursive: true });
    await writeFile(join(root, "notes", "keep.md"), "keep\n");
    const project = projectFor(await realpath(root));
    const otherProject = projectFor(await realpath(otherRoot));
    await writeFile(
      statePath,
      `${JSON.stringify(
        {
          version: 1,
          unrelated: { keep: true },
          global: { defaultLimit: 3, graph: false },
          projects: {
            [project.root]: { includeList: ["notes/keep.md"], includeKinds: ["file"], defaultLimit: 3 },
            [otherProject.root]: { graph: true, defaultLimit: 5 },
          },
        },
        null,
        2,
      )}\n`,
    );

    const atRenameFile = join(base, "at-rename");
    const continueFile = join(base, "revoked");
    const writerConfig = join(base, "writer.json");
    const revokerConfig = join(base, "revoker.json");
    const writerResult = join(base, "writer-result.json");
    const revokerResult = join(base, "revoker-result.json");
    await writeFile(
      writerConfig,
      JSON.stringify({
        root: project.root,
        mode: "unrelated-save",
        resultFile: writerResult,
        atRenameFile,
        continueFile,
        maxWaitMs: 1_500,
        defaultLimit: 4,
      } satisfies ChildConfig),
    );
    await writeFile(
      revokerConfig,
      JSON.stringify({
        root: project.root,
        mode: "revoke",
        resultFile: revokerResult,
        startFile: atRenameFile,
        continueFile,
      } satisfies ChildConfig),
    );
    const writer = launch(writerConfig, writerResult, agentDir);
    children.push(writer);
    const revoker = launch(revokerConfig, revokerResult, agentDir);
    children.push(revoker);

    // The unrelated save has read the state and is paused before its commit; a routine read must not wait for it.
    await waitForFile(atRenameFile, 10_000);
    const readStarted = Date.now();
    const observed = await loadSettings(project);
    const readMs = Date.now() - readStarted;
    assert.ok(readMs < 500, `routine settings read must not wait for the write lock (${readMs}ms)`);
    assert.ok(observed.defaultLimit === 3 || observed.defaultLimit === 4);

    const [writerOutcome, revokerOutcome] = await Promise.all([writer.result, revoker.result]);
    assert.equal(writerOutcome.status, "done", `${JSON.stringify(writerOutcome)} ${writer.stderr()}`);
    assert.equal(revokerOutcome.status, "done", `${JSON.stringify(revokerOutcome)} ${revoker.stderr()}`);

    const saved = JSON.parse(await readFile(statePath, "utf8")) as SavedState;
    const savedProject = saved.projects[project.root]!;
    assert.equal(savedProject.graph, false, "the concurrent graph update was lost");
    assert.deepEqual(savedProject.includeList, ["notes/keep.md"], "legacy includeList must remain preserved on disk");
    assert.deepEqual(savedProject.includeKinds, ["file"], "legacy includeKinds must remain preserved on disk");
    assert.equal(savedProject.defaultLimit, 4, "the unrelated save was lost");
    assert.deepEqual(saved.global, { defaultLimit: 3, graph: false });
    assert.deepEqual(saved.projects[otherProject.root], { graph: true, defaultLimit: 5 });
    assert.deepEqual(saved.unrelated, { keep: true });
  } finally {
    for (const child of children) {
      if (!child.hasExited()) child.child.kill("SIGKILL");
    }
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(base, { recursive: true, force: true });
  }
});
