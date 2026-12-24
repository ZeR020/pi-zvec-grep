import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

export interface TestFixture {
  /** Absolute disposable project root. */
  readonly root: string;
  /** Absolute disposable working directory outside the project root. */
  readonly workDir: string;
  /** Absolute disposable model cache. */
  readonly modelCache: string;
  /** Absolute disposable state directory. */
  readonly stateDir: string;
  /** Environment overrides for isolating engine runs from the host. */
  readonly runtimeEnv: Readonly<Record<string, string>>;
  cleanup(): Promise<void>;
}

async function makeWritable(target: string): Promise<void> {
  try {
    await chmod(target, 0o700);
  } catch {
    return;
  }
  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = join(target, entry.name);
    if (entry.isDirectory()) {
      await makeWritable(child);
    } else if (entry.isFile()) {
      try {
        await chmod(child, 0o600);
      } catch {
        // Best-effort restoration for cleanup only.
      }
    }
  }
}

export async function createTestFixture(prefix = "pi-zvec-grep-test-"): Promise<TestFixture> {
  const base = await mkdtemp(join(tmpdir(), prefix));
  const root = join(base, "project");
  const workDir = join(base, "work");
  const modelCache = join(base, "model-cache");
  const stateDir = join(base, "state");
  await Promise.all([
    mkdir(root, { recursive: true }),
    mkdir(workDir, { recursive: true }),
    mkdir(modelCache, { recursive: true }),
    mkdir(stateDir, { recursive: true }),
  ]);
  return {
    root,
    workDir,
    modelCache,
    stateDir,
    runtimeEnv: {
      DEV_SANDBOX: "0",
      ZVEC_GREP_HOME: stateDir,
      ZVEC_GREP_MODEL_CACHE: modelCache,
    },
    async cleanup() {
      await makeWritable(base);
      await rm(base, { recursive: true, force: true });
    },
  };
}

export async function writeExecutable(root: string, relativePath: string, source: string): Promise<string> {
  const file = join(root, relativePath);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `#!/usr/bin/env node\n${source}\n`, { mode: 0o755 });
  await chmod(file, 0o755);
  return file;
}

export async function writeFixtureFile(root: string, relativePath: string, content: string): Promise<string> {
  const file = join(root, relativePath);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

export async function waitForFile(file: string, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (existsSync(file)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for file: ${file}`);
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitForPidGone(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (!isProcessAlive(pid)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`timed out waiting for process ${pid} to exit`);
}

export async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await lstat(file)).isFile();
  } catch {
    return false;
  }
}


export interface ScopeScenario {
  /** Unique single-word marker tok#en stored in each file, keyed by repo-relative path. */
  readonly markers: Readonly<Record<string, string>>;
}

export function initGitRepo(root: string): void {
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
}

export async function writeCallerCalleePair(
  root: string,
  options: { callerFile?: string; excludedCallerFile?: string; marker?: string } = {},
): Promise<void> {
  const callerFile = options.callerFile ?? "src/calls.ts";
  const excludedCallerFile = options.excludedCallerFile ?? "notes/ignored-caller.ts";
  const markerLine = options.marker ? `export const callsMarker = ${JSON.stringify(options.marker)};\n` : "";
  await writeFixtureFile(
    root,
    callerFile,
    `${markerLine}export function calleeFn(): number { return 1; }
export function callerFn(): number { return calleeFn(); }
`,
  );
  const importPath = relative(dirname(join(root, excludedCallerFile)), join(root, callerFile))
    .split("\\")
    .join("/")
    .replace(/\.ts$/, "");
  const specifier = importPath.startsWith(".") ? importPath : `./${importPath}`;
  await writeFixtureFile(
    root,
    excludedCallerFile,
    `import { calleeFn } from ${JSON.stringify(specifier)};
export function ignoredCaller(): number { return calleeFn(); }
`,
  );
}

export async function createScopeScenario(fixture: TestFixture): Promise<ScopeScenario> {
  const { root, workDir } = fixture;
  initGitRepo(root);
  await writeScopeScenarioFiles(root, workDir);
  return {
    markers: {
      "src/ordinary.ts": "zxqordinary9182",
      "src/excluded.ts": "zxqexcluded9182",
      "local-only.ts": "zxqlocalonly9182",
      "src/calls.ts": "zxqcalls9182",
      "notes/keep.md": "zxqkeep9182",
      "notes/private.md": "zxqprivate9182",
      "notes/.env": "zxqnotesenv9182",
      "notes/.env.example": "zxqnotesexample9182",
      "notes/server.pem": "zxqnoteskey9182",
      "docs/public.md": "zxqdocspublic9182",
      "docs/drafts/keep.md": "zxqdraftkeep9182",
      "docs/drafts/private.md": "zxqdraftprivate9182",
      ".hidden/keep.md": "zxqhiddenkeep9182",
      ".hidden/private.md": "zxqhiddenprivate9182",
      "nested/inside.md": "zxqnested9182",
      ".env": "zxqrootenv9182",
      ".env.example": "zxqrootexample9182",
      "server.pem": "zxqrootkey9182",
    },
  };
}

async function writeScopeScenarioFiles(root: string, workDir: string): Promise<void> {
  await writeFixtureFile(root, ".gitignore", "notes/\n");
  await writeFixtureFile(root, ".git/info/exclude", "local-only.ts\nsrc/excluded.ts\n");
  await writeFixtureFile(root, "src/ordinary.ts", `export const ordinaryMarker = "zxqordinary9182";\n`);
  await writeFixtureFile(root, "src/excluded.ts", `export const excludedMarker = "zxqexcluded9182";\n`);
  await writeFixtureFile(root, "local-only.ts", `export const localOnlyMarker = "zxqlocalonly9182";\n`);
  await writeCallerCalleePair(root, { marker: "zxqcalls9182" });
  await writeFixtureFile(root, "notes/keep.md", "zxqkeep9182\n");
  await writeFixtureFile(root, "notes/private.md", "zxqprivate9182\n");
  await writeFixtureFile(root, "notes/.env", "ZXQ_SECRET_ENV_CANARY=zxqnotesenv9182\n");
  await writeFixtureFile(root, "notes/.env.example", "ZXQ_EXAMPLE_CANARY=zxqnotesexample9182\n");
  await writeFixtureFile(root, "notes/server.pem", "-----BEGIN PRIVATE KEY-----\nzxqnoteskey9182\n");
  await writeFixtureFile(root, "docs/public.md", "zxqdocspublic9182\n");
  await writeFixtureFile(root, "docs/.gitignore", "drafts/\n");
  await writeFixtureFile(root, "docs/drafts/keep.md", "zxqdraftkeep9182\n");
  await writeFixtureFile(root, "docs/drafts/private.md", "zxqdraftprivate9182\n");
  await writeFixtureFile(root, ".hidden/keep.md", "zxqhiddenkeep9182\n");
  await writeFixtureFile(root, ".hidden/private.md", "zxqhiddenprivate9182\n");
  await writeFixtureFile(root, "nested/inside.md", "zxqnested9182\n");
  await writeFixtureFile(root, "nested/.git/HEAD", "ref: refs/heads/main\n");
  await writeFixtureFile(root, ".env", "ZXQ_ROOT_ENV_CANARY=zxqrootenv9182\n");
  await writeFixtureFile(root, ".env.example", "ZXQ_ROOT_EXAMPLE_CANARY=zxqrootexample9182\n");
  await writeFixtureFile(root, "server.pem", "-----BEGIN PRIVATE KEY-----\nzxqrootkey9182\n");

  await writeFixtureFile(workDir, "escape-target.md", "zxqescape9182\n");
  await symlink(join(workDir, "escape-target.md"), join(root, "escape-link.md"));
  await mkdir(join(workDir, "escape-dir-target"), { recursive: true });
  await writeFixtureFile(workDir, "escape-dir-target/inside.txt", "zxqescapedir9182\n");
  await symlink(join(workDir, "escape-dir-target"), join(root, "escape-dir"));
}
