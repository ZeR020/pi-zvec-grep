import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createJiti } from "jiti";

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

interface FileStamp {
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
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

function resolvePiSubagents(): string {
  const candidates = [
    process.env.PI_SUBAGENTS_ROOT,
    join(projectRoot, "node_modules/@tintinweb/pi-subagents"),
    join(homedir(), ".pi/agent/npm/node_modules/@tintinweb/pi-subagents"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  for (const candidate of candidates) {
    const manifestPath = join(candidate, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: string; version?: string };
    if (manifest.name === "@tintinweb/pi-subagents" && manifest.version === "0.27.0") return candidate;
  }
  throw new Error(
    "pi-subagents 0.27.0 installed package is unavailable; set PI_SUBAGENTS_ROOT or install @tintinweb/pi-subagents@0.27.0 as a Pi package (no skip is reported as support)",
  );
}

const subagentsRoot = resolvePiSubagents();

interface Fixture {
  readonly base: string;
  readonly origin: string;
  readonly workspace: string;
  readonly home: string;
  readonly agentDir: string;
  readonly stateDir: string;
  readonly modelCache: string;
  readonly fakeBin: string;
  readonly sentinel: string;
  readonly gitConfig: string;
  readonly installedPath: string;
  readonly profileDir: string;
  readonly profilePath: string;
  readonly childEnv: NodeJS.ProcessEnv;
  readonly source: string;
}

async function writeExecutable(path: string, source: string): Promise<void> {
  await writeFile(path, source, { mode: 0o755 });
  await chmod(path, 0o755);
}

async function copyPackageTree(sourceRoot: string, targetRoot: string): Promise<void> {
  await mkdir(targetRoot, { recursive: true });
  for (const entry of ["package.json", "package-lock.json", "LICENSE", ".gitignore", "index.ts", "tsconfig.json", "src", "skills"]) {
    const source = join(sourceRoot, entry);
    if (existsSync(source)) await cp(source, join(targetRoot, entry), { recursive: true });
  }
}

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): void {
  const result = spawnSync("git", args, { cwd, env: env ?? process.env, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stdout}\n${result.stderr}`);
}

async function createFixture(): Promise<Fixture> {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-accept-agents-"));
  const origin = join(base, "origin");
  const workspace = join(base, "workspace");
  const home = join(base, "home");
  const agentDir = join(base, "agent");
  const stateDir = join(base, "state");
  const modelCache = join(base, "model-cache");
  const fakeBin = join(base, "fake-bin");
  const sentinel = join(base, "global-zg-invoked");
  const gitConfig = join(base, "gitconfig");
  await Promise.all([origin, workspace, home, agentDir, stateDir, modelCache, fakeBin].map((path) => mkdir(path, { recursive: true })));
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

  const profileDir = join(workspace, ".pi", "agents");
  await mkdir(profileDir, { recursive: true });
  const profilePath = join(profileDir, "explore-zg.md");
  await writeFile(
    profilePath,
    [
      "---",
      "name: explore-zg",
      "description: Read-only exploration with zg",
      "tools: read, grep, find, ls, ext:pi-zvec-grep/zg",
      "extensions: pi-zvec-grep",
      "skills: false",
      "---",
      "Explore the codebase read-only. Use zg search and callers/callees for discovery, verify against source, and never manage indexes.",
      "",
    ].join("\n"),
  );
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(
    join(workspace, "src/callee.ts"),
    ["export function agentCanaryCallee9182(): number { return 1; }", ""].join("\n"),
  );
  await writeFile(
    join(workspace, "src/caller.ts"),
    [
      'import { agentCanaryCallee9182 } from "./callee";',
      'export const agentSearchCanary = "zxqagentsearchcanary9182";',
      "export function agentCanaryCaller9182(): number { return agentCanaryCallee9182(); }",
      "",
    ].join("\n"),
  );
  git(workspace, ["init", "-q", "-b", "main"]);
  git(workspace, ["config", "user.name", "Acceptance Fixture"]);
  git(workspace, ["config", "user.email", "acceptance@example.invalid"]);
  git(workspace, ["add", "-A"]);
  git(workspace, ["commit", "-qm", "agent acceptance fixture"]);

  if (existsSync(liveModelCacheRoot)) {
    await cp(liveModelCacheRoot, modelCache, { recursive: true });
  }
  return {
    base,
    origin,
    workspace,
    home,
    agentDir,
    stateDir,
    modelCache,
    fakeBin,
    sentinel,
    gitConfig,
    installedPath: join(agentDir, "git", "github.com", "ZeR020", "pi-zvec-grep"),
    profileDir,
    profilePath,
    childEnv,
    source,
  };
}

function applyTestEnvironment(fixture: Fixture): void {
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

async function hashFiles(paths: readonly string[]): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const path of paths) {
    result[path] = createHash("sha256").update(await readFile(path)).digest("hex");
  }
  return result;
}

interface TranscriptToolResult {
  readonly toolName: string;
  readonly isError: boolean;
  readonly text: string;
  readonly details: Record<string, unknown> | undefined;
}

function transcriptToolResults(messages: readonly unknown[]): TranscriptToolResult[] {
  const result: TranscriptToolResult[] = [];
  for (const raw of messages) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as { role?: unknown; toolName?: unknown; content?: unknown; isError?: unknown; details?: unknown };
    if (entry.role !== "toolResult" || typeof entry.toolName !== "string") continue;
    const content = Array.isArray(entry.content) ? entry.content : [];
    const text = content
      .map((part) => {
        const block = part as { type?: unknown; text?: unknown };
        return block.type === "text" && typeof block.text === "string" ? block.text : "";
      })
      .join("");
    result.push({
      toolName: entry.toolName,
      isError: entry.isError === true,
      text,
      details: typeof entry.details === "object" && entry.details !== null
        ? (entry.details as Record<string, unknown>)
        : undefined,
    });
  }
  return result;
}

const fixture = await createFixture();
applyTestEnvironment(fixture);

const nm = join(projectRoot, "node_modules");
const jiti = createJiti(import.meta.url, {
  alias: {
    "@earendil-works/pi-coding-agent": join(nm, "@earendil-works/pi-coding-agent/dist/index.js"),
    "@earendil-works/pi-ai": join(nm, "@earendil-works/pi-ai/dist/index.js"),
    "@earendil-works/pi-tui": join(nm, "@earendil-works/pi-tui/dist/index.js"),
    typebox: join(nm, "typebox/build/index.mjs"),
  },
});

interface SubagentsApi {
  parseExtensionsSpec(entries: readonly string[], cwd: string): {
    names: Set<string>;
    paths: string[];
    wildcard: boolean;
  };
  parseExtSelectors(entries: readonly string[]): { extNames: Set<string>; narrowing: Map<string, Set<string>> };
  extensionCanonicalNames(extPath: string): string[];
  installExtensionToolScope(
    session: unknown,
    ctx: {
      loader: DefaultResourceLoader;
      toolNames: string[];
      disallowedSet: Set<string> | undefined;
      extNames: Set<string>;
      narrowing: Map<string, Set<string>>;
      mcpToolPatterns: string[] | undefined;
      readmitToolNames: Set<string>;
      nestedCallGate: Record<string, never>;
    },
  ): void;
}

interface CustomAgentsApi {
  loadCustomAgents(
    cwd: string,
    strict?: boolean,
    opts?: { packageDirs?: string[]; packageFiles?: string[] },
  ): Map<string, {
    name: string;
    builtinToolNames?: string[];
    extSelectors?: string[];
    extensions: true | string[] | false;
    skills: true | string[] | false;
  }>;
}

const subagents = (await jiti.import(join(subagentsRoot, "dist/agent-runner.js"))) as SubagentsApi;
const customAgents = (await jiti.import(join(subagentsRoot, "dist/custom-agents.js"))) as CustomAgentsApi;

after(async () => {
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(fixture.base, { recursive: true, force: true });
  assert.equal(existsSync(fixture.base), false, "disposable agent acceptance fixture must be removed");
});

test("read-only bound child session retrieves zg canaries with opt-in profile, skills off, and denied management", async () => {
  const originalProfile = await hashFiles([fixture.profilePath]);
  const originalListing = await readdir(fixture.profileDir);
  const agents = customAgents.loadCustomAgents(fixture.workspace, true, { packageDirs: [], packageFiles: [] });
  const config = agents.get("explore-zg");
  assert.ok(config, "fixture agent profile must load through pi-subagents 0.27.0");
  assert.deepEqual(config.extensions, ["pi-zvec-grep"]);
  assert.equal(config.skills, false);
  assert.deepEqual(config.builtinToolNames, ["read", "grep", "find", "ls"]);
  assert.deepEqual(config.extSelectors, ["ext:pi-zvec-grep/zg"]);

  const spec = subagents.parseExtensionsSpec(config.extensions as string[], fixture.workspace);
  assert.equal(spec.wildcard, false);
  assert.deepEqual([...spec.names], ["pi-zvec-grep"]);
  assert.deepEqual(spec.paths, []);
  const canonical = subagents.extensionCanonicalNames(join(fixture.installedPath, "index.ts"));
  assert.ok(canonical.includes("pi-zvec-grep"), `installed package must match allowlist name: ${canonical.join(",")}`);

  const physicalWorkspace = await realpath(fixture.workspace);
  const settingsManager = SettingsManager.create(fixture.workspace, fixture.agentDir, { projectTrusted: true });
  const loader = new DefaultResourceLoader({
    settingsManager,
    cwd: fixture.workspace,
    agentDir: fixture.agentDir,
    noExtensions: false,
    additionalExtensionPaths: spec.paths,
    extensionsOverride: (base) => ({
      ...base,
      extensions: base.extensions.filter((extension) =>
        subagents.extensionCanonicalNames(extension.path).some((name) => spec.names.has(name)),
      ),
    }),
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  assert.equal(loader.getExtensions().extensions.length, 1);
  const loadedPath = resolve(loader.getExtensions().extensions[0]!.path);
  assert.ok(loadedPath.startsWith(`${resolve(fixture.installedPath)}`), "child must load the disposable installed package");
  assert.ok(existsSync(join(fixture.installedPath, "skills/pi-zvec-grep/SKILL.md")));
  assert.equal(loader.getSkills().skills.length, 0, "skills must be off in the scoped child");

  const modelRuntime = await ModelRuntime.create({
    authPath: join(fixture.agentDir, "auth.json"),
    modelsPath: join(fixture.agentDir, "models.json"),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const faux = fauxProvider();
  modelRuntime.registerNativeProvider(faux.provider);
  const { session } = await createAgentSession({
    cwd: physicalWorkspace,
    agentDir: fixture.agentDir,
    settingsManager,
    sessionManager: SessionManager.inMemory(physicalWorkspace),
    modelRuntime,
    model: faux.getModel(),
    resourceLoader: loader,
    excludeTools: ["write", "edit", "bash", "Agent", "SubagentWorkflow", "get_subagent_result", "steer_subagent"],
  });
  try {
    await session.bindExtensions({});
    const { extNames, narrowing } = subagents.parseExtSelectors(config.extSelectors ?? []);
    subagents.installExtensionToolScope(session, {
      loader,
      toolNames: config.builtinToolNames ?? [],
      disallowedSet: undefined,
      extNames,
      narrowing,
      mcpToolPatterns: undefined,
      readmitToolNames: new Set<string>(),
      nestedCallGate: {},
    });
    const active = session.getActiveToolNames().sort();
    assert.deepEqual(active, ["find", "grep", "ls", "read", "zg"]);
    assert.equal(session.getAllTools().some((tool) => tool.name === "write"), false);
    assert.equal(session.getAllTools().some((tool) => tool.name === "edit"), false);
    assert.equal(session.getAllTools().some((tool) => tool.name === "bash"), false);

    const retrievalCalls: Record<string, string>[] = [
      { operation: "search", lexical: "zxqagentsearchcanary9182" },
      { operation: "callers", symbol: "agentCanaryCallee9182" },
      { operation: "callees", symbol: "agentCanaryCaller9182" },
    ];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("zg", retrievalCalls[0]!, { id: "retrieval-search" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("zg", retrievalCalls[1]!, { id: "retrieval-callers" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("zg", retrievalCalls[2]!, { id: "retrieval-callees" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("retrieval complete"),
    ]);
    await session.prompt("Use zg to search for the canary and inspect callers and callees; verify against source.");
    assert.equal(faux.getPendingResponseCount(), 0);
    let results = transcriptToolResults(session.messages);
    assert.equal(results.length, 3, JSON.stringify(results, null, 2));
    assert.ok(results.every((result) => result.toolName === "zg"), "retrieval must run through the bound child session's zg tool");
    assert.ok(results.every((result) => !result.isError), JSON.stringify(results, null, 2));
    const [searchResult, callersResult, calleesResult] = results;
    assert.match(searchResult!.text, /src\/caller\.ts/);
    assert.match(searchResult!.text, /zxqagentsearchcanary9182/);
    assert.match(callersResult!.text, /src\/callee\.ts:\d+: definition agentCanaryCallee9182/);
    assert.match(callersResult!.text, /call site agentCanaryCaller9182 calls agentCanaryCallee9182/);
    assert.match(calleesResult!.text, /src\/caller\.ts:\d+: definition agentCanaryCaller9182/);
    assert.match(calleesResult!.text, /call site agentCanaryCaller9182 calls agentCanaryCallee9182/);
    assert.equal(existsSync(join(physicalWorkspace, ".zvec-grep", "manifest.json")), true);
    assert.deepEqual(session.getActiveToolNames().sort(), ["find", "grep", "ls", "read", "zg"]);

    const manifestBeforeManagement = fileTreeSnapshot(join(physicalWorkspace, ".zvec-grep"));
    const managementCalls: Record<string, string>[] = [
      { operation: "index" },
      { operation: "refresh" },
      { operation: "rebuild" },
      { operation: "manage", action: "cleanup", target: "project-index" },
    ];
    faux.setResponses([
      ...managementCalls.map((args, index) =>
        fauxAssistantMessage(fauxToolCall("zg", args, { id: `denied-${index}` }), { stopReason: "toolUse" }),
      ),
      fauxAssistantMessage("denied management complete"),
    ]);
    const retrievalResultCount = results.length;
    await session.prompt("Request manual index management operations that the read-only child must not perform.");
    assert.equal(faux.getPendingResponseCount(), 0);
    results = transcriptToolResults(session.messages);
    const deniedResults = results.slice(retrievalResultCount);
    assert.equal(deniedResults.length, 4, JSON.stringify(deniedResults, null, 2));
    for (const result of deniedResults) {
      assert.equal(result.toolName, "zg");
      assert.equal(result.isError, true, result.text);
      assert.match(result.text, /human|forbid|confirm|control/i);
      assert.equal(result.details?.error, "ZG_FORBIDDEN");
    }
    assert.deepEqual(
      fileTreeSnapshot(join(physicalWorkspace, ".zvec-grep")),
      manifestBeforeManagement,
      "denied management must not mutate index artifacts",
    );
    assert.equal(faux.state.callCount, 9);
  } finally {
    await session.dispose();
  }

  assert.equal(existsSync(fixture.sentinel), false, "installed package must never invoke the PATH zg fallback");
  assert.ok(Object.keys(fileTreeSnapshot(fixture.modelCache)).length > 0, "fixture local model cache must be populated");
  assert.deepEqual(await readdir(fixture.profileDir), originalListing, "agent profile directory must remain unchanged");
  assert.deepEqual(await hashFiles([fixture.profilePath]), originalProfile, "agent profile file must remain unchanged");
  const settings = JSON.parse(await readFile(join(fixture.agentDir, "settings.json"), "utf8")) as {
    packages?: string[];
  };
  assert.deepEqual(settings.packages, [fixture.source]);
  if (liveModelCacheBefore === null) {
    assert.equal(existsSync(liveModelCacheRoot), false, "agent acceptance must not create the live model cache");
  } else {
    assert.deepEqual(
      fileTreeSnapshot(liveModelCacheRoot),
      liveModelCacheBefore,
      "agent acceptance must never modify the live dev-shell model cache",
    );
  }
});
