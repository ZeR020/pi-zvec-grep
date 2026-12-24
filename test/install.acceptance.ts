import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import test, { after } from "node:test";
import type { AgentToolResult, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";

const projectRoot = resolve(process.cwd());
const projectManifest = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8")) as { name?: string };
assert.equal(projectManifest.name, "@zer020/pi-zvec-grep", "acceptance must run from the pi-zvec-grep project root");
const piCli = join(projectRoot, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");
assert.ok(existsSync(piCli), "project-local Pi 1.10 CLI is required for acceptance");
const liveModelCacheRoot = "/dev-cache/zvec-grep/models";

const previousEnv = new Map<string, string | undefined>();
for (const key of [
  "HOME",
  "PI_CODING_AGENT_DIR",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_TERMINAL_PROMPT",
  "DEV_SANDBOX",
  "ZVEC_GREP_HOME",
  "ZVEC_GREP_MODEL_CACHE",
  "PATH",
]) {
  previousEnv.set(key, process.env[key]);
}
const basePath = previousEnv.get("PATH") ?? "";

interface AcceptanceFixture {
  readonly base: string;
  readonly origin: string;
  readonly workspace: string;
  readonly home: string;
  readonly agentDir: string;
  readonly stateDir: string;
  readonly modelCache: string;
  readonly gitConfig: string;
  readonly fakeBin: string;
  readonly sentinel: string;
  readonly installedPath: string;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly source: string;
}

interface FileStamp {
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

async function writeExecutable(path: string, source: string): Promise<void> {
  await writeFile(path, source, { mode: 0o755 });
  await chmod(path, 0o755);
}

function installedFiles(directory: string, prefix = ""): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...installedFiles(join(directory, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

function installedPackageFingerprint(installedPath: string): Record<string, { ino: number; size: number; mtimeMs: number; sha256: string }> {
  const packageRoot = join(installedPath, "node_modules/@zvec/zvec-grep");
  const result: Record<string, { ino: number; size: number; mtimeMs: number; sha256: string }> = {};
  for (const relative of [
    "package.json",
    ...installedFiles(join(packageRoot, "bin"), "bin"),
    ...installedFiles(join(packageRoot, "lib"), "lib"),
  ]) {
    const path = join(packageRoot, relative);
    const info = lstatSync(path);
    result[relative] = {
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
    };
  }
  return result;
}

function fileTreeSnapshot(root: string): Record<string, FileStamp> {
  if (!existsSync(root)) return {};
  const result: Record<string, FileStamp> = {};
  const visit = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path, relative);
      else if (entry.isFile()) {
        const info = lstatSync(path);
        result[relative] = {
          size: info.size,
          mtimeMs: info.mtimeMs,
          sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
        };
      }
    }
  };
  visit(root, "");
  return result;
}

const liveModelCacheBefore = existsSync(liveModelCacheRoot) ? fileTreeSnapshot(liveModelCacheRoot) : null;

async function copyPackageTree(sourceRoot: string, targetRoot: string): Promise<void> {
  await mkdir(targetRoot, { recursive: true });
  for (const entry of ["package.json", "package-lock.json", "LICENSE", ".gitignore", "index.ts", "tsconfig.json", "src", "skills"]) {
    const source = join(sourceRoot, entry);
    if (existsSync(source)) await cp(source, join(targetRoot, entry), { recursive: true });
  }
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string {
  const result = spawnSync("git", args, { cwd, env: env ?? process.env, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

async function writelnDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
}

async function createInstalledFixture(): Promise<AcceptanceFixture> {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-accept-install-"));
  const origin = join(base, "origin");
  const workspace = join(base, "workspace");
  const home = join(base, "home");
  const agentDir = join(base, "agent");
  const stateDir = join(base, "state");
  const modelCache = join(base, "model-cache");
  const fakeBin = join(base, "fake-bin");
  const sentinel = join(base, "global-zg-invoked");
  const gitConfig = join(base, "gitconfig");
  await Promise.all([
    writelnDir(origin),
    writelnDir(workspace),
    writelnDir(home),
    writelnDir(agentDir),
    writelnDir(stateDir),
    writelnDir(modelCache),
    writelnDir(fakeBin),
  ]);
  await copyPackageTree(projectRoot, origin);
  git(origin, ["init", "-q", "-b", "main"]);
  git(origin, ["config", "user.name", "Acceptance Fixture"]);
  git(origin, ["config", "user.email", "acceptance@example.invalid"]);
  git(origin, ["add", "-A"]);
  git(origin, ["commit", "-qm", "fixture package baseline"]);
  await writeExecutable(
    join(fakeBin, "zg"),
    `#!/bin/sh\nprintf '%s\\n' invoked >> ${JSON.stringify(sentinel)}\nexit 97\n`,
  );
  await writeFile(
    gitConfig,
    [
      "[user]",
      "\tname = Acceptance Fixture",
      "\temail = acceptance@example.invalid",
      `[url "file://${origin}"]`,
      "\tinsteadOf = https://github.com/ZeR020/pi-zvec-grep",
      "\tinsteadOf = https://github.com/ZeR020/pi-zvec-grep.git",
      "",
    ].join("\n"),
  );
  const npmCache = existsSync("/dev-cache/npm") ? "/dev-cache/npm" : process.env.npm_config_cache;
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    PI_CODING_AGENT_DIR: agentDir,
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    PATH: `${fakeBin}:${basePath}`,
    ...(npmCache ? { npm_config_cache: npmCache, npm_config_prefer_offline: "true" } : {}),
  };
  const source = "git:github.com/ZeR020/pi-zvec-grep";
  const install = spawnSync(process.execPath, [piCli, "install", source], {
    cwd: workspace,
    env: childEnv,
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(install.status, 0, `clean Git install failed: ${install.stdout}\n${install.stderr}`);
  const installedPath = join(agentDir, "git", "github.com", "ZeR020", "pi-zvec-grep");
  assert.ok(existsSync(join(installedPath, "package.json")), "git package must be installed under the isolated agent dir");
  return {
    base,
    origin,
    workspace,
    home,
    agentDir,
    stateDir,
    modelCache,
    gitConfig,
    fakeBin,
    sentinel,
    installedPath,
    childEnv,
    source,
  };
}

async function prepareModelCache(target: string): Promise<"seeded" | "cold"> {
  if (existsSync(liveModelCacheRoot)) {
    await cp(liveModelCacheRoot, target, { recursive: true });
    return "seeded";
  }
  return "cold";
}

function applyTestEnvironment(fixture: AcceptanceFixture): void {
  process.env.HOME = fixture.home;
  process.env.PI_CODING_AGENT_DIR = fixture.agentDir;
  process.env.GIT_CONFIG_GLOBAL = fixture.gitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_TERMINAL_PROMPT = "0";
  process.env.DEV_SANDBOX = "0";
  process.env.ZVEC_GREP_HOME = fixture.stateDir;
  process.env.ZVEC_GREP_MODEL_CACHE = fixture.modelCache;
  process.env.PATH = `${fixture.fakeBin}:${basePath}`;
}

interface LoadedInstalledExtension {
  readonly loader: DefaultResourceLoader;
  readonly extensionPath: string;
  readonly tool: ToolDefinition;
  readonly runtime: { getSettings: () => unknown };
}

async function loadInstalledExtension(fixture: AcceptanceFixture, cwd = fixture.workspace): Promise<LoadedInstalledExtension> {
  const settingsManager = SettingsManager.create(cwd, fixture.agentDir, { projectTrusted: true });
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: fixture.agentDir,
    settingsManager,
    noContextFiles: true,
  });
  await loader.reload();
  const result = loader.getExtensions();
  assert.deepEqual(result.errors, []);
  assert.equal(result.extensions.length, 1);
  const extension = result.extensions[0]!;
  assert.ok(
    resolve(extension.path).startsWith(`${resolve(fixture.installedPath)}`),
    `extension must load from the disposable Git install, got ${extension.path}`,
  );
  const registered = extension.tools.get("zg");
  assert.ok(registered, "installed package must register one native zg tool");
  const runtime = result.runtime as unknown as { getSettings: () => unknown };
  runtime.getSettings = () => ({ shellPath: undefined, shellCommandPrefix: undefined });
  return { loader, extensionPath: extension.path, tool: registered.definition, runtime };
}

function toolContext(cwd: string, trusted: boolean): ExtensionToolContext {
  return {
    cwd,
    hasUI: false,
    mode: "json",
    isProjectTrusted: () => trusted,
    ui: new Proxy(
      {},
      {
        get() {
          throw new Error("acceptance tool calls must not require interactive UI");
        },
      },
    ),
  } as unknown as ExtensionToolContext;
}

async function callTool(
  tool: ToolDefinition,
  cwd: string,
  params: Record<string, unknown>,
  trusted = true,
): Promise<AgentToolResult<Record<string, unknown>>> {
  return (await tool.execute(
    "acceptance-call",
    params as never,
    new AbortController().signal,
    undefined,
    toolContext(cwd, trusted),
  )) as AgentToolResult<Record<string, unknown>>;
}

function resultText(result: AgentToolResult<unknown>): string {
  return result.content.map((part) => ("text" in part ? part.text : "")).join("");
}

async function writeAllowShellFixture(
  base: string,
  name: string,
  logPath: string,
  binary: string,
  libDir: string,
): Promise<string> {
  const wrapper = join(base, `${name}.sh`);
  await writeExecutable(
    wrapper,
    [
      "#!/bin/bash",
      "{",
      `  printf 'cmd=%s\\n' "\${2-}"`,
      `  printf 'dev_sandbox=%s\\n' "\${DEV_SANDBOX-}"`,
      `  printf 'model_cache=%s\\n' "\${ZVEC_GREP_MODEL_CACHE-}"`,
      `  if [ -x ${JSON.stringify(binary)} ] && [ -d ${JSON.stringify(libDir)} ]; then printf 'installed=1\\n'; else printf 'installed=0\\n'; fi`,
      `} >> ${JSON.stringify(logPath)}`,
      'exec /bin/bash "$@"',
      "",
    ].join("\n"),
  );
  return wrapper;
}

const damagedFixture = await createInstalledFixture();
const cleanFixture = await createInstalledFixture();
applyTestEnvironment(cleanFixture);
const cleanCacheMode = await prepareModelCache(cleanFixture.modelCache);
const cleanInstalledBaseline = installedPackageFingerprint(cleanFixture.installedPath);
const routedRepo = join(cleanFixture.base, "routed-shell-repo");
const routedLog = join(cleanFixture.base, "routed-shell.log");
const routedBinary = join(cleanFixture.installedPath, "node_modules/@zvec/zvec-grep/bin/zg.exe");
const routedLib = join(cleanFixture.installedPath, "node_modules/@zvec/zvec-grep/lib");

after(async () => {
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(damagedFixture.base, { recursive: true, force: true });
  await rm(cleanFixture.base, { recursive: true, force: true });
  assert.equal(existsSync(damagedFixture.base), false, "disposable damaged acceptance fixture must be removed");
  assert.equal(existsSync(cleanFixture.base), false, "disposable clean acceptance fixture must be removed");
});

test("negative control (damaged Git install): unavailable binary and package fail closed without host or PATH fallback", async () => {
  applyTestEnvironment(damagedFixture);
  const loaded = await loadInstalledExtension(damagedFixture);
  const binary = join(damagedFixture.installedPath, "node_modules/@zvec/zvec-grep/bin/zg.exe");
  assert.ok(existsSync(binary), "host-visible installed binary must exist before damage");
  await rm(binary);
  let result = await callTool(loaded.tool, damagedFixture.workspace, {
    operation: "search",
    lexical: "acceptance-marker",
  });
  assert.equal(result.isError, true);
  assert.equal(result.details.error, "ZG_PACKAGE_ERROR");
  assert.match(resultText(result), /unavailable|incomplete|reinstall/i);
  assert.equal(existsSync(damagedFixture.sentinel), false, "global PATH zg must never be invoked");

  await rm(join(damagedFixture.installedPath, "node_modules/@zvec/zvec-grep"), { recursive: true, force: true });
  result = await callTool(loaded.tool, damagedFixture.workspace, {
    operation: "search",
    lexical: "acceptance-marker",
  });
  assert.equal(result.isError, true);
  assert.equal(result.details.error, "ZG_PACKAGE_ERROR");
  assert.match(resultText(result), /unavailable|incomplete|reinstall/i);
  assert.equal(existsSync(damagedFixture.sentinel), false, "unavailable package must not fall back to PATH zg");
  assert.equal(existsSync(join(damagedFixture.workspace, ".zvec-grep")), false, "package failure must not create index state");
});

test("negative control (clean Git install): simulated configured-shell refusal of the host-visible executable fails without host fallback", async () => {
  applyTestEnvironment(cleanFixture);
  const denyWorkspacePath = join(cleanFixture.base, "deny-shell-workspace");
  await writelnDir(denyWorkspacePath);
  const denyWorkspace = await realpath(denyWorkspacePath);
  const loaded = await loadInstalledExtension(cleanFixture, denyWorkspace);
  const packageRoot = join(cleanFixture.installedPath, "node_modules/@zvec/zvec-grep");
  const binary = join(packageRoot, "bin/zg.exe");
  const libDir = join(packageRoot, "lib");
  assert.ok(existsSync(binary), "host-visible installed executable must exist");
  assert.ok(existsSync(libDir), "native dependencies must exist beside the executable");
  accessSync(binary, constants.X_OK);
  const physicalPackageRoot = await realpath(packageRoot);
  const physicalBinary = await realpath(binary);
  assert.ok(physicalBinary.startsWith(`${physicalPackageRoot}${sep}`), "host-visible executable must resolve inside the clean install");

  const denyLog = join(cleanFixture.base, "deny-shell.log");
  const denyShell = join(cleanFixture.base, "deny-zg-shell.sh");
  await writeExecutable(
    denyShell,
    [
      "#!/bin/bash",
      `printf '%s\\n' "\${2-}" >> ${JSON.stringify(denyLog)}`,
      `case "\${2-}" in`,
      `  *${JSON.stringify(binary)}*)`,
      "    printf 'simulated configured shell refused access to the installed zg executable\\n' >&2",
      "    exit 126",
      "    ;;",
      "esac",
      'exec /bin/bash "$@"',
      "",
    ].join("\n"),
  );
  loaded.runtime.getSettings = () => ({ shellPath: denyShell, shellCommandPrefix: undefined });
  const result = await callTool(loaded.tool, denyWorkspace, {
    operation: "search",
    lexical: "acceptance-marker",
  });
  assert.equal(result.isError, true, "configured-shell refusal must fail even though the executable is host-visible and runnable");
  assert.match(resultText(result), /unexpected|incomplete|configured shell|installed engine|pinned installation/i);
  const commands = await readFile(denyLog, "utf8");
  assert.match(commands, /cd -P \./, "trust coverage probe must verify the physical working directory through the configured shell");
  assert.match(commands, /__PI_ZG_PWD__=/, "trust coverage probe must run through the configured shell");
  assert.ok(commands.includes(binary), "configured shell route must be the one refused access to the installed executable");
  assert.equal(existsSync(cleanFixture.sentinel), false, "configured shell refusal must not fall back to PATH zg");
  assert.equal(existsSync(join(denyWorkspace, ".zvec-grep", "manifest.json")), false, "configured-shell refusal must not build an index");
  assert.deepEqual(
    installedPackageFingerprint(cleanFixture.installedPath),
    cleanInstalledBaseline,
    "configured shell refusal must not modify the clean install",
  );
});

test("clean Git-source install provides peers, avoids global zg and isolates settings and home", async () => {
  applyTestEnvironment(cleanFixture);
  assert.deepEqual(
    installedPackageFingerprint(cleanFixture.installedPath),
    cleanInstalledBaseline,
    "positive runs must use the untouched installed binary and native dependencies",
  );
  const packageRoot = join(cleanFixture.installedPath, "node_modules/@zvec/zvec-grep");
  assert.ok((await realpath(join(packageRoot, "bin/zg.exe"))).startsWith(`${await realpath(packageRoot)}${sep}`));
  const settings = JSON.parse(await readFile(join(cleanFixture.agentDir, "settings.json"), "utf8")) as {
    packages?: string[];
  };
  assert.deepEqual(settings.packages, [cleanFixture.source]);
  const installedNodeModules = join(cleanFixture.installedPath, "node_modules");
  assert.ok(existsSync(join(installedNodeModules, "@zvec/zvec-grep/lib")));
  assert.equal(existsSync(join(installedNodeModules, "@earendil-works")), false, "host-provided peers must not be bundled");
  assert.equal(existsSync(join(cleanFixture.installedPath, ".git")), true, "install must remain a Git checkout");
  assert.equal(git(cleanFixture.installedPath, ["status", "--porcelain"], cleanFixture.childEnv), "");

  const loaded = await loadInstalledExtension(cleanFixture);
  assert.equal(loaded.loader.getSkills().skills.some((skill) => skill.name === "pi-zvec-grep"), true);
  assert.equal(existsSync(join(cleanFixture.agentDir, "pi-zvec-grep", "settings.json")), false);

  const help = await callTool(loaded.tool, cleanFixture.workspace, { operation: "help" });
  assert.equal(help.isError, undefined);
  for (const operation of ["index", "refresh", "rebuild", "manage"]) {
    const denied = await callTool(loaded.tool, cleanFixture.workspace, {
      operation,
      ...(operation === "manage" ? { action: "cleanup", target: "project-index" } : {}),
    });
    assert.equal(denied.isError, true, operation);
    assert.equal(denied.details.error, "ZG_FORBIDDEN", operation);
    assert.match(resultText(denied), /human|forbid|confirm|control/i);
  }
  assert.equal(existsSync(join(cleanFixture.workspace, ".zvec-grep")), false);

  const nonGit = join(cleanFixture.base, "trusted-non-git");
  await writelnDir(nonGit);
  const rooted = await realpath(nonGit);
  const status = await callTool(loaded.tool, rooted, { operation: "status" });
  assert.equal(status.isError, undefined);
  assert.equal(status.details.root, rooted);
  assert.equal(status.details.state, "absent");
  assert.equal(existsSync(join(rooted, ".zvec-grep")), false);
  const untrusted = await callTool(loaded.tool, rooted, { operation: "status" }, false);
  assert.equal(untrusted.isError, true);
  assert.match(resultText(untrusted), /trust|denied/i);
  assert.equal(existsSync(cleanFixture.sentinel), false);
  assert.deepEqual(
    installedPackageFingerprint(cleanFixture.installedPath),
    cleanInstalledBaseline,
    "status/help/denial checks must not modify the installed binary or native dependencies",
  );
});

test("simulated configured-shell fixture (not actual dev-shell) routes installed package execution and keeps fixture isolation", async () => {
  applyTestEnvironment(cleanFixture);
  await writelnDir(routedRepo);
  await mkdir(join(routedRepo, "src"), { recursive: true });
  await writeFile(join(routedRepo, "src/routed.ts"), 'export const routedShellMarker = "zxqroutedacceptcanary";\n');
  git(routedRepo, ["init", "-q", "-b", "main"]);
  git(routedRepo, ["config", "user.name", "Acceptance Fixture"]);
  git(routedRepo, ["config", "user.email", "acceptance@example.invalid"]);
  git(routedRepo, ["add", "-A"]);
  git(routedRepo, ["commit", "-qm", "routed shell fixture"]);
  const physicalRepo = await realpath(routedRepo);
  await writeFile(routedLog, "");
  const allowShell = await writeAllowShellFixture(cleanFixture.base, "allow-shell-fixture", routedLog, routedBinary, routedLib);

  const loaded = await loadInstalledExtension(cleanFixture, physicalRepo);
  loaded.runtime.getSettings = () => ({ shellPath: allowShell, shellCommandPrefix: undefined });
  const exact = await callTool(loaded.tool, physicalRepo, {
    operation: "exact",
    pattern: "zxqroutedacceptcanary",
    mode: "literal",
  });
  assert.equal(exact.isError, undefined, resultText(exact));
  assert.match(resultText(exact), /src\/routed\.ts/);
  const logged = await readFile(routedLog, "utf8");
  assert.match(logged, /installed=1/, "installed executable and sibling native libraries must be visible in the configured shell");
  assert.ok(logged.includes(routedBinary), "simulated configured-shell fixture must execute the installed package binary");
  assert.match(logged, /dev_sandbox=0/, "fixture shell must keep the test environment isolated from actual dev-shell");
  assert.ok(logged.includes(`model_cache=${cleanFixture.modelCache}`), "fixture shell must use the disposable model cache");
  assert.equal(existsSync(cleanFixture.sentinel), false);
  assert.deepEqual(installedPackageFingerprint(cleanFixture.installedPath), cleanInstalledBaseline);
});

test("separate linked worktrees are indexed independently and model files after first use match second use", async () => {
  applyTestEnvironment(cleanFixture);
  const repo = join(cleanFixture.base, "worktree-repo");
  const wtA = join(cleanFixture.base, "worktree-a");
  const wtB = join(cleanFixture.base, "worktree-b");
  await writelnDir(repo);
  await mkdir(join(repo, "src"), { recursive: true });
  await writeFile(
    join(repo, "src/target.ts"),
    [
      "export function acceptanceCallee(): number { return 1; }",
      "export function acceptanceCaller(): number { return acceptanceCallee(); }",
      'export const acceptanceMarker = "acceptance-worktree-marker";',
      "",
    ].join("\n"),
  );
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Acceptance Fixture"]);
  git(repo, ["config", "user.email", "acceptance@example.invalid"]);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "worktree fixture"]);
  git(repo, ["worktree", "add", "-q", "-b", "branch-a", wtA]);
  git(repo, ["worktree", "add", "-q", "-b", "branch-b", wtB]);
  const physicalA = await realpath(wtA);
  const physicalB = await realpath(wtB);

  const worktreeLog = join(cleanFixture.base, "worktree-shell.log");
  await writeFile(worktreeLog, "");
  const allowShell = await writeAllowShellFixture(cleanFixture.base, "worktree-shell", worktreeLog, routedBinary, routedLib);
  const loaded = await loadInstalledExtension(cleanFixture, physicalA);
  loaded.runtime.getSettings = () => ({ shellPath: allowShell, shellCommandPrefix: undefined });

  const searchA = await callTool(loaded.tool, physicalA, {
    operation: "search",
    lexical: "acceptance-worktree-marker",
  });
  assert.equal(searchA.isError, undefined, resultText(searchA));
  assert.ok(Number(searchA.details.count ?? 0) >= 1);
  assert.match(resultText(searchA), /src\/target\.ts/);
  assert.equal(existsSync(join(physicalA, ".zvec-grep", "manifest.json")), true);
  assert.equal(existsSync(join(physicalB, ".zvec-grep")), false, "worktree B must not share worktree A's index");
  const afterFirstUse = fileTreeSnapshot(cleanFixture.modelCache);
  assert.ok(Object.keys(afterFirstUse).length > 0, `model cache must contain model files after first use (${cleanCacheMode} start)`);

  const statusB = await callTool(loaded.tool, physicalB, { operation: "status" });
  assert.equal(statusB.isError, undefined);
  assert.equal(statusB.details.root, physicalB);
  assert.equal(statusB.details.state, "absent");

  const searchB = await callTool(loaded.tool, physicalB, {
    operation: "search",
    lexical: "acceptance-worktree-marker",
  });
  assert.equal(searchB.isError, undefined, resultText(searchB));
  assert.equal(existsSync(join(physicalB, ".zvec-grep", "manifest.json")), true);
  const afterSecondUse = fileTreeSnapshot(cleanFixture.modelCache);
  assert.deepEqual(afterSecondUse, afterFirstUse, "second use must reuse model files without rewriting them");
  assert.ok(existsSync(join(physicalA, ".zvec-grep", "pi-zg", "index-lock.sqlite")));
  assert.ok(existsSync(join(physicalB, ".zvec-grep", "pi-zg", "index-lock.sqlite")));
  const lockA = lstatSync(join(physicalA, ".zvec-grep", "pi-zg", "index-lock.sqlite"));
  const lockB = lstatSync(join(physicalB, ".zvec-grep", "pi-zg", "index-lock.sqlite"));
  assert.notEqual(`${lockA.dev}:${lockA.ino}`, `${lockB.dev}:${lockB.ino}`);
  assert.equal(existsSync(join(cleanFixture.workspace, ".zvec-grep")), false);
  assert.equal(existsSync(cleanFixture.sentinel), false);
  assert.equal(process.env.DEV_SANDBOX, "0");
  const logged = await readFile(worktreeLog, "utf8");
  assert.match(logged, /installed=1/);
  assert.ok(logged.includes(routedBinary), "positive worktree searches must use the installed package binary");
  assert.match(logged, /dev_sandbox=0/);
  assert.ok(logged.includes(`model_cache=${cleanFixture.modelCache}`));
  assert.deepEqual(
    installedPackageFingerprint(cleanFixture.installedPath),
    cleanInstalledBaseline,
    "positive searches must leave installed binary and native dependencies untouched",
  );
});

test("compatible Git package upgrade moves the disposable checkout and keeps the tool usable", async () => {
  applyTestEnvironment(cleanFixture);
  const manifestPath = join(cleanFixture.origin, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { version?: string };
  manifest.version = "0.1.1-upgrade";
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  git(cleanFixture.origin, ["add", "package.json"]);
  git(cleanFixture.origin, ["commit", "-qm", "compatible package upgrade"]);
  const expectedHead = git(cleanFixture.origin, ["rev-parse", "HEAD"]);

  const update = spawnSync(process.execPath, [piCli, "update", "--extensions"], {
    cwd: cleanFixture.workspace,
    env: cleanFixture.childEnv,
    encoding: "utf8",
    timeout: 120_000,
  });
  assert.equal(update.status, 0, `git package update failed: ${update.stdout}\n${update.stderr}`);
  assert.equal(git(cleanFixture.installedPath, ["rev-parse", "HEAD"], cleanFixture.childEnv), expectedHead);
  const installedManifest = JSON.parse(await readFile(join(cleanFixture.installedPath, "package.json"), "utf8")) as {
    version?: string;
  };
  assert.equal(installedManifest.version, "0.1.1-upgrade");
  assert.ok(existsSync(routedBinary));
  assert.equal(existsSync(join(cleanFixture.installedPath, "node_modules/@earendil-works")), false);

  const upgradedBaseline = installedPackageFingerprint(cleanFixture.installedPath);
  const loaded = await loadInstalledExtension(cleanFixture, await realpath(routedRepo));
  const help = await callTool(loaded.tool, await realpath(routedRepo), { operation: "help" });
  assert.equal(help.isError, undefined);
  assert.match(resultText(help), /search/i);
  const exact = await callTool(loaded.tool, await realpath(routedRepo), {
    operation: "exact",
    pattern: "zxqroutedacceptcanary",
    mode: "literal",
  });
  assert.equal(exact.isError, undefined, resultText(exact));
  assert.match(resultText(exact), /src\/routed\.ts/);
  assert.equal(existsSync(cleanFixture.sentinel), false);
  assert.deepEqual(
    installedPackageFingerprint(cleanFixture.installedPath),
    upgradedBaseline,
    "upgraded installed binary and native dependencies must remain untouched by use",
  );
});

test("acceptance fixtures leave the live dev-shell model cache unchanged", () => {

  if (liveModelCacheBefore === null) {
    assert.equal(existsSync(liveModelCacheRoot), false, "acceptance must not create the live model cache");
  } else {
    assert.deepEqual(
      fileTreeSnapshot(liveModelCacheRoot),
      liveModelCacheBefore,
      "acceptance must never modify the live dev-shell model cache",
    );
  }
});
