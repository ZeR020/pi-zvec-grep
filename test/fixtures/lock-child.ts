import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { EngineCancelledError } from "../../src/engine.ts";
import { withIndexLock } from "../../src/coordination.ts";
import { resolveProject } from "../../src/project.ts";

interface LockChildConfig {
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

interface ChildValue {
  built?: boolean;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForFile(file: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (existsSync(file)) return;
    await delay(10);
  }
  throw new Error(`timed out waiting for ${file}`);
}

function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function writeResult(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`);
  renameSync(temporary, path);
}

async function main(): Promise<void> {
  const configPath = process.argv[2];
  if (!configPath) throw new Error("missing config path");
  const config = JSON.parse(readFileSync(configPath, "utf8")) as LockChildConfig;
  const controller = new AbortController();
  let abortTimer: NodeJS.Timeout | undefined;
  if (config.abortAfterMs !== undefined) {
    abortTimer = setTimeout(() => controller.abort(), config.abortAfterMs);
  }
  const physicalRoot = realpathSync(config.root);
  const project = await resolveProject(config.root, {
    isTrusted: async (path) => path === physicalRoot,
    coversPath: async (path) => path === physicalRoot,
  });
  if (config.readyFile) writeFileSync(config.readyFile, `${process.pid}\n`);
  if (config.startFile) await waitForFile(config.startFile);

  let actionRuns = 0;
  let builds = 0;
  try {
    const value = await withIndexLock<ChildValue | null>(project, controller.signal, async () => {
      actionRuns += 1;
      if (config.startedFile) writeFileSync(config.startedFile, `${process.pid}\n`);
      if (config.mode === "hold") {
        if (!config.releaseFile) throw new Error("hold mode needs releaseFile");
        await waitForFile(config.releaseFile);
        return null;
      }
      if (config.mode === "abort-owner") {
        await waitForAbort(controller.signal);
        throw new EngineCancelledError();
      }
      if (config.builtMarker && existsSync(config.builtMarker)) {
        return { built: false };
      }
      if (config.holdMs !== undefined && config.holdMs > 0) await delay(config.holdMs);
      if (config.buildDir) {
        mkdirSync(config.buildDir, { recursive: true });
        const buildFile = join(
          config.buildDir,
          `build-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`,
        );
        writeFileSync(buildFile, "{}\n", { flag: "wx" });
      }
      if (config.builtMarker) writeFileSync(config.builtMarker, "generation-1\n");
      builds += 1;
      return { built: true };
    });
    writeResult(config.resultFile, {
      status: "done",
      pid: process.pid,
      actionRuns,
      builds,
      value,
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { code?: string; name?: string; message?: string };
    writeResult(config.resultFile, {
      status: "error",
      pid: process.pid,
      actionRuns,
      builds,
      name: err.name,
      code: err.code,
      message: err.message,
    });
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
  }
}

await main();
