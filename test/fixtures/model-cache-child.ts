import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Project } from "../../src/project.ts";

interface ChildConfig {
  /**
   * `hold-read` uses the shared model cache exactly like a consumer; `cleanup` runs the confirmed human cleanup;
   * `invocation` runs a real configured-shell engine invocation through the production command builder.
   */
  readonly mode: "hold-read" | "cleanup" | "invocation";
  readonly cache: string;
  readonly root: string;
  readonly resultFile: string;
  /** Written by the holder once it actually holds the shared model-use lock. */
  readonly readyFile?: string;
  /** The holder keeps the lock until this file exists. */
  readonly releaseFile?: string;
  readonly lockTimeoutMs?: number;
  /** Invocation mode: stand-in executable the production engine invocation runs. */
  readonly binary?: string;
  /** Invocation mode: directory the stand-in copies into the configured cache while the invocation runs. */
  readonly seed?: string;
  /** Invocation mode: mirror the production model-use read lock around the invocation. */
  readonly nodeLock?: boolean;
  /** Invocation mode: complete configured-shell command prefix (overrides the exported cache path). */
  readonly commandPrefix?: string;
  /** Cleanup mode: complete configured-shell command prefix (overrides the exported cache path). */
  readonly cleanupCommandPrefix?: string;
}

interface ChildResult {
  status: "done" | "error";
  pid: number;
  code?: string;
  message?: string;
  /** Invocation mode: the cache path the production shell probe resolved for this session. */
  modelCachePath?: string;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function quoteShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const configPath = process.argv[2];
if (!configPath) throw new Error("missing config path");
const config = JSON.parse(readFileSync(configPath, "utf8")) as ChildConfig;

const { cleanup, withModelCacheReadLock } = await import("../../src/storage.ts");

async function main(): Promise<void> {
  const root = realpathSync(config.root);
  const project: Project = { root, cwd: root, isGitCheckout: false };
  const signal = new AbortController().signal;
  try {
    if (config.mode === "hold-read") {
      if (config.readyFile === undefined || config.releaseFile === undefined) {
        throw new Error("hold-read requires ready and release files");
      }
      await withModelCacheReadLock(config.cache, signal, async () => {
        writeFileSync(config.readyFile!, `${process.pid}\n`);
        await waitForFile(config.releaseFile!);
      });
      writeResult(config.resultFile, { status: "done", pid: process.pid });
    } else if (config.mode === "cleanup") {
      await cleanup(project, "model-cache", true, {
        expectedTargetPath: config.cache,
        context: {
          commandPrefix:
            config.cleanupCommandPrefix ?? `export ZVEC_GREP_MODEL_CACHE=${quoteShellArg(config.cache)}`,
        },
        lockTimeoutMs: config.lockTimeoutMs ?? 200,
      });
      writeResult(config.resultFile, { status: "done", pid: process.pid });
    } else {
      if (config.binary === undefined || config.readyFile === undefined || config.releaseFile === undefined) {
        throw new Error("invocation requires a binary plus ready and release files");
      }
      const { createLocalShell, makeEngine, probeShellPolicy } = await import("../../src/engine.ts");
      const shell = createLocalShell({
        commandPrefix:
          config.commandPrefix ?? `export ZVEC_GREP_MODEL_CACHE=${quoteShellArg(config.cache)}`,
      });
      const engine = makeEngine(shell, config.binary);
      const probe = await probeShellPolicy(shell, root, signal);
      const modelCachePath = probe.modelCachePath;
      // Real model-consuming arguments and typed intent: the production command builder must take the
      // shared model-cache lock before any native work.
      const invoke = () =>
        engine.run(root, ["--index", root, "--mode", "direct", "--color", "never"], signal, "model");
      const result =
        config.nodeLock === true && modelCachePath !== undefined
          ? await withModelCacheReadLock(modelCachePath, signal, invoke)
          : await invoke();
      if (result.exitCode !== 0) {
        throw new Error(`invocation exited ${result.exitCode}: ${result.stderr.trim() || "(no diagnostics)"}`);
      }
      writeResult(config.resultFile, {
        status: "done",
        pid: process.pid,
        ...(modelCachePath !== undefined ? { modelCachePath } : {}),
      });
    }
  } catch (error) {
    const failure = error as { code?: string; message?: string };
    writeResult(config.resultFile, {
      status: "error",
      pid: process.pid,
      ...(failure.code !== undefined ? { code: failure.code } : {}),
      ...(failure.message !== undefined ? { message: failure.message } : {}),
    });
  }
}

await main();
