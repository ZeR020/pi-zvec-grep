import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname } from "node:path";
import type { Project } from "../../src/project.ts";

interface ChildConfig {
  root: string;
  mode: "unrelated-save" | "revoke";
  resultFile: string;
  /** Written by the unrelated save when it reaches the commit rename (after it has read the state). */
  atRenameFile?: string;
  /** Written by the revoking session after its own save completed; the unrelated save waits for it. */
  continueFile?: string;
  /** The revoking session starts only after this file exists. */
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function waitForFileSync(file: string, timeoutMs: number): boolean {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (existsSync(file)) return true;
    sleepSync(10);
  }
  return false;
}

async function waitForFile(file: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (existsSync(file)) return;
    await delay(10);
  }
  throw new Error(`timed out waiting for ${file}`);
}

function writeResult(path: string, value: ChildResult): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value)}\n`);
}

const configPath = process.argv[2];
if (!configPath) throw new Error("missing config path");
const config = JSON.parse(readFileSync(configPath, "utf8")) as ChildConfig;

// Deterministic rendezvous between two real processes: the unrelated save pauses at the commit rename,
// which is after it has read the state and before its write lands, until the other session finished its
// own save. This fixes the interleaving instead of relying on process timing.
const fsModule = createRequire(import.meta.url)("node:fs") as {
  renameSync: (from: string, to: string) => void;
};
const originalRenameSync = fsModule.renameSync;
fsModule.renameSync = function patchedRenameSync(from: string, to: string): void {
  if (
    basename(to) === "settings.json" &&
    config.mode === "unrelated-save" &&
    config.atRenameFile !== undefined &&
    config.continueFile !== undefined
  ) {
    writeFileSync(config.atRenameFile, `${process.pid}\n`);
    waitForFileSync(config.continueFile, config.maxWaitMs ?? 1_500);
  }
  originalRenameSync.call(fsModule, from, to);
};
syncBuiltinESMExports();

const { saveSettings } = await import("../../src/settings.ts");

async function main(): Promise<void> {
  const physicalRoot = realpathSync(config.root);
  const project: Project = { root: physicalRoot, cwd: physicalRoot, isGitCheckout: false };
  try {
    if (config.mode === "unrelated-save") {
      await saveSettings(project, "project", { defaultLimit: config.defaultLimit ?? 4 });
    } else {
      if (config.startFile !== undefined) await waitForFile(config.startFile);
      await saveSettings(project, "project", { graph: false });
      if (config.continueFile !== undefined) writeFileSync(config.continueFile, `${process.pid}\n`);
    }
    writeResult(config.resultFile, { status: "done", pid: process.pid });
  } catch (error) {
    const failure = error as { name?: string; code?: string; message?: string };
    writeResult(config.resultFile, {
      status: "error",
      pid: process.pid,
      ...(failure.name !== undefined ? { name: failure.name } : {}),
      ...(failure.code !== undefined ? { code: failure.code } : {}),
      ...(failure.message !== undefined ? { message: failure.message } : {}),
    });
  }
}

await main();
