import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test, { after } from "node:test";
import type { AgentToolResult, ExtensionAPI, ExtensionToolContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import extension from "../index.ts";
import { waitForFile } from "./support.ts";
import { compileScope, type Scope } from "../src/scope.ts";
import {
  EngineError,
  EnginePackageError,
  EngineProtocolError,
  EngineWorkingDirectoryError,
  LocalOnlyPolicyError,
  type Engine,
} from "../src/engine.ts";
import type { IndexState } from "../src/inspect.ts";
import { IndexBlockedError, IndexBuildError, type Generation } from "../src/indexer.ts";
import { resolveProject } from "../src/project.ts";
import { QueryError, QueryStaleError, type Query, type QueryGuard } from "../src/query.ts";
import { buildEvidence, type Evidence } from "../src/results.ts";
import { loadSettings, saveSettings, type Settings } from "../src/settings.ts";
import {
  authorize,
  createZgTool,
  registerZg,
  type Capabilities,
  type Operation,
  type ZgToolDependencies,
  type ZgToolDetails,
  type ShellSettings,
} from "../src/tool.ts";

const agentDir = await mkdtemp(join(tmpdir(), "pi-zg-tool-agent-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;
after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

function signal(): AbortSignal {
  return new AbortController().signal;
}

function evidence(overrides: Partial<Evidence> = {}): Evidence {
  const hits = overrides.hits ?? [
    {
      path: "src/allowed.ts",
      line: 1,
      rank: 1,
      text: "allowedZQ marker",
    },
  ];
  const defaultText = hits.map((hit) => `${hit.path}:${hit.line}: ${hit.text}`).join("\n");
  return {
    kind: "search",
    locations: hits.map((hit) => ({ path: hit.path, line: hit.line, role: "match" as const })),
    hits,
    groups: [],
    text: defaultText,
    count: hits.length,
    warnings: [],
    elapsedMs: 12,
    truncated: false,
    truncation: { hits: false, lines: false, groups: false, payload: false, detail: false },
    expansion: { available: false, hint: "No further expansion is available." },
    preview: "none",
    ...overrides,
  };
}

interface HarnessOptions {
  trusted?: boolean;
  shellCovered?: boolean;
  hasUI?: boolean;
  mode?: "tui" | "rpc" | "json" | "print";
  shellPath?: unknown;
  shellCommandPrefix?: unknown;
  settings?: unknown;
  settingsError?: Error;
  inspectState?: IndexState;
  ensureIndex?: (progress: (line: string) => void, scope: Scope) => Promise<Generation>;
  query?: (
    engine: Engine,
    scope: Scope,
    generation: Generation | undefined,
    request: Query,
    signal: AbortSignal,
    guard?: QueryGuard,
  ) => Promise<Evidence>;
  createEngineError?: Error;
  flipTrustDuringQuery?: boolean;
}

async function withToolHarness<T>(
  options: HarnessOptions,
  action: (harness: {
    call: (
      params: Record<string, unknown>,
      signal?: AbortSignal,
      onUpdate?: (update: AgentToolResult<ZgToolDetails>) => void,
    ) => Promise<AgentToolResult<ZgToolDetails>>;
    setTrusted: (value: boolean) => void;
    setShellCovered: (value: boolean) => void;
    calls: {
      engineFactory: number;
      engineRuns: number;
      ensureIndex: { mode: string; scope: Scope }[];
      query: { request: Query; generation: Generation | undefined; guard: boolean }[];
      inspect: number;
      shellOptions: { shellPath?: string; commandPrefix?: string }[];
      probeShellSettings: ShellSettings[];
    };
    root: string;
    tool: ToolDefinition;
  }) => Promise<T>,
): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-tool-root-"));
  try {
    const rawRoot = join(base, "project");
    await import("node:fs/promises").then((fs) => fs.mkdir(rawRoot, { recursive: true }));
    const root = await realpath(rawRoot);
    let trusted = options.trusted ?? true;
    let shellCovered = options.shellCovered ?? true;
    const calls = {
      engineFactory: 0,
      engineRuns: 0,
      ensureIndex: [] as { mode: string; scope: Scope }[],
      query: [] as { request: Query; generation: Generation | undefined; guard: boolean }[],
      inspect: 0,
      shellOptions: [] as { shellPath?: string; commandPrefix?: string }[],
      probeShellSettings: [] as ShellSettings[],
    };
    const stubEngine: Engine = {
      async run() {
        calls.engineRuns += 1;
        return { exitCode: 0, output: "", stderr: "", truncated: false };
      },
    };
    const deps: ZgToolDependencies = {
      createEngine(shell) {
        calls.engineFactory += 1;
        calls.shellOptions.push(shell);
        if (options.createEngineError) throw options.createEngineError;
        return stubEngine;
      },
      async probeShellCoverage(shell) {
        calls.probeShellSettings.push({ ...shell });
        return shellCovered;
      },
      resolveProject,
      loadSettings,
      compileScope,
      async inspect() {
        calls.inspect += 1;
        return options.inspectState ?? { kind: "absent" };
      },
      async ensureIndex(_engine, project, settings, scope, mode, _signal, progress) {
        calls.ensureIndex.push({ mode, scope });
        progress("Building index for /secret/private-canary.ts");
        if (options.ensureIndex) return await options.ensureIndex(progress, scope);
        return {
          root: project.root,
          model: "local/potion-code-16m-v2",
          graph: settings.graph,
          scopeFingerprint: scope.fingerprint,
          scanIdentity: "a".repeat(64),
          storageGeneration: "77777777-7777-4777-8777-777777777777",
          manifestRevision: "7".repeat(64),
        };
      },
      async query(engine, scope, generation, request, signalArg, guard) {
        calls.query.push({ request, generation, guard: guard !== undefined });
        if (options.flipTrustDuringQuery && guard) {
          const first = await guard.resolve();
          if (!first.trusted) throw new QueryStaleError("trust revoked before query");
          trusted = false;
          const second = await guard.resolve();
          if (!second.trusted) throw new QueryStaleError("Project trust was revoked mid-flight");
        }
        if (options.query) return await options.query(engine, scope, generation, request, signalArg, guard);
        if (guard) {
          const resolved = await guard.resolve();
          if (!resolved.trusted) throw new QueryStaleError("trust revoked");
        }
        return evidence();
      },
    };

    const tools = new Map<string, ToolDefinition>();
    const fakePi = {
      getSettings: () => {
        if (options.settingsError) throw options.settingsError;
        if (Object.prototype.hasOwnProperty.call(options, "settings")) return options.settings;
        return {
          shellPath: options.shellPath,
          shellCommandPrefix: options.shellCommandPrefix,
        };
      },
      registerTool(definition: ToolDefinition) {
        tools.set(definition.name, definition);
      },
      on() {
        throw new Error("tool must not install prompt or lifecycle hooks");
      },
    } as unknown as ExtensionAPI;
    registerZg(fakePi, deps);
    const tool = tools.get("zg");
    assert.ok(tool, "zg tool must be registered");
    const ctx = {
      cwd: root,
      hasUI: options.hasUI ?? false,
      mode: options.mode ?? "print",
      isProjectTrusted: () => trusted,
      ui: new Proxy(
        {},
        {
          get() {
            throw new Error("tool must not access UI");
          },
        },
      ),
    } as unknown as ExtensionToolContext;
    const call = async (
      params: Record<string, unknown>,
      abortSignal: AbortSignal = signal(),
      onUpdate?: (update: AgentToolResult<ZgToolDetails>) => void,
    ) =>
      (await tool.execute("call-1", params as never, abortSignal, onUpdate as never, ctx)) as AgentToolResult<ZgToolDetails>;
    return await action({
      call,
      setTrusted(value) {
        trusted = value;
      },
      setShellCovered(value) {
        shellCovered = value;
      },
      calls,
      root,
      tool,
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

test("package manifest discovers one zg tool and a lightweight skill with no prompt hooks", async () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    pi?: { extensions?: string[]; skills?: string[] };
  };
  assert.deepEqual(manifest.pi?.extensions, ["./index.ts"]);
  assert.deepEqual(manifest.pi?.skills, ["./skills"]);
  assert.ok(readFileSync(new URL("../index.ts", import.meta.url), "utf8").length > 0);
  const toolSource = readFileSync(new URL("../src/tool.ts", import.meta.url), "utf8");
  assert.equal(toolSource.endsWith("}\n"), true);
  assert.equal(toolSource.endsWith("}\n\n"), false);

  const tools: ToolDefinition[] = [];
  const commands: string[] = [];
  const fakePi = {
    getSettings: () => ({}),
    registerTool(definition: ToolDefinition) {
      tools.push(definition);
    },
    registerCommand(name: string) {
      commands.push(name);
    },
    on() {
      throw new Error("extension must not intercept prompts or register hooks");
    },
  } as unknown as ExtensionAPI;
  extension(fakePi);
  assert.equal(tools.length, 1);
  assert.equal(tools[0]!.name, "zg");
  assert.deepEqual(commands, ["zg"]);
  assert.match(tools[0]!.description, /search|callers|callees/i);
  assert.equal("additionalProperties" in tools[0]!.parameters, false);

  const skill = readFileSync(new URL("../skills/pi-zvec-grep/SKILL.md", import.meta.url), "utf8");
  assert.match(skill, /^---\nname: pi-zvec-grep\ndescription: Use when /);
  for (const term of [/discovery/i, /exact/i, /graph/i, /fusion/i, /source/i, /inconclusive/i]) {
    assert.match(skill, term);
  }
  assert.match(skill, /topic/i);
  assert.match(skill, /definition|call site/i);
});

test("help and status start no engine and status never triggers a build", async () => {
  await withToolHarness({ shellPath: "/configured/shell", shellCommandPrefix: "cd /project" }, async (harness) => {
    assert.equal(harness.calls.engineFactory, 0);
    const help = await harness.call({ operation: "help" });
    assert.equal(help.isError, undefined);
    assert.match(help.content.map((part) => ("text" in part ? part.text : "")).join(""), /search/i);
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);

    const status = await harness.call({ operation: "status" });
    assert.equal(status.isError, undefined);
    assert.equal(harness.calls.inspect, 1);
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);
    assert.equal(harness.calls.query.length, 0);
  });
});

test("authorize permits trusted retrieval and denies privileged, untrusted and unattended actions", () => {
  const allowed = authorize({ kind: "search", hybrid: "concept" }, { trusted: true, humanControl: false });
  assert.equal(allowed.allowed, true);
  const allowedExact = authorize({ kind: "exact", pattern: "needle" }, { trusted: true, humanControl: false });
  assert.equal(allowedExact.allowed, true);
  const help = authorize({ kind: "help" }, { trusted: false, humanControl: false });
  assert.equal(help.allowed, true);

  const untrusted = authorize({ kind: "search", lexical: "x" }, { trusted: false, humanControl: false });
  assert.equal(untrusted.allowed, false);
  const untrustedStatus = authorize({ kind: "status" }, { trusted: false, humanControl: false });
  assert.equal(untrustedStatus.allowed, false);

  for (const kind of ["index", "refresh", "rebuild"] as const) {
    const readOnly = authorize({ kind }, { trusted: true, humanControl: false });
    assert.equal(readOnly.allowed, false);
    const forgedRole = authorize({ kind }, {
      trusted: true,
      humanControl: false,
      hasUI: true,
      role: "main",
    } as unknown as Capabilities);
    assert.equal(forgedRole.allowed, false);
    const human = authorize({ kind }, { trusted: true, humanControl: true });
    assert.equal(human.allowed, true);
  }

  const unattended = authorize(
    { kind: "manage", action: "cleanup", target: "index" },
    { trusted: true, humanControl: true, userConfirmed: false },
  );
  assert.equal(unattended.allowed, false);
  const confirmed = authorize(
    { kind: "manage", action: "cleanup", target: "index" },
    { trusted: true, humanControl: true, userConfirmed: true },
  );
  assert.equal(confirmed.allowed, true);
  const forged = authorize(
    { kind: "search", lexical: "x", flags: ["--allow-remote"] } as unknown as Operation,
    { trusted: true, humanControl: true },
  );
  assert.equal(forged.allowed, false);
});

test("read-only subagent retrieval runs automatic maintenance without UI or skill loading", async () => {
  await withToolHarness(
    {
      trusted: true,
      hasUI: false,
      mode: "json",
      shellPath: "/fake/shell",
      shellCommandPrefix: "export TEST=1",
    },
    async (harness) => {
      const updates: AgentToolResult<ZgToolDetails>[] = [];
      const result = await harness.call({ operation: "search", lexical: "calleeFn" }, signal(), (update) =>
        updates.push(update),
      );
      assert.equal(result.isError, undefined);
      assert.deepEqual(harness.calls.shellOptions, [{ shellPath: "/fake/shell", commandPrefix: "export TEST=1" }]);
      assert.equal(harness.calls.ensureIndex.length, 1);
      assert.equal(harness.calls.ensureIndex[0]!.mode, "auto");
      assert.equal(harness.calls.query.length, 1);
      assert.equal(harness.calls.query[0]!.request.kind, "search");
      assert.ok(harness.calls.query[0]!.generation);
      assert.equal(harness.calls.query[0]!.guard, true);
      assert.ok(updates.length >= 1);
      const updateText = updates.map((update) => update.content.map((part) => ("text" in part ? part.text : "")).join("")).join("\n");
      assert.doesNotMatch(updateText, /private-canary|\/secret\//);
      assert.match(updateText, /index|search|zg/i);
      const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
      assert.match(text, /src\/allowed\.ts/);
      assert.match(text, /grep|read/i);
      assert.equal(result.details.count, 1);
      assert.equal(typeof result.details.elapsedMs, "number");
      assert.ok(result.details.elapsedMs! >= 0);
      assert.equal(result.details.truncation?.hits, false);
      assert.equal(result.details.expansion?.available, false);
    },
  );
});

test("exact retrieval skips indexing and explicit maintenance operations are denied", async () => {
  await withToolHarness({ trusted: true }, async (harness) => {
    const exact = await harness.call({ operation: "exact", pattern: "needle:colon", mode: "literal" });
    assert.equal(exact.isError, undefined);
    assert.equal(harness.calls.ensureIndex.length, 0);
    assert.equal(harness.calls.query.length, 1);
    assert.equal(harness.calls.query[0]!.generation, undefined);
    assert.equal(harness.calls.query[0]!.guard, true);

    for (const operation of ["index", "refresh", "rebuild", "manage"]) {
      const before: number = harness.calls.ensureIndex.length;
      const denied = await harness.call({
        operation,
        action: "cleanup",
        target: "index",
        confirmed: true,
      });
      assert.equal(denied.isError, true, operation);
      assert.equal(harness.calls.ensureIndex.length, before);
      const deniedText = denied.content.map((part) => ("text" in part ? part.text : "")).join("");
      assert.match(deniedText, /human|confirm|privileg|unsupported|control/i);
      assert.doesNotMatch(deniedText, /ZG_PACKAGE|private|secret/i);
    }
  });
});

test("untrusted sessions, missing shell coverage, forged fields and unknown roles cannot reach retrieval", async () => {
  await withToolHarness({ trusted: false }, async (harness) => {
    const result = await harness.call({ operation: "search", lexical: "x" });
    assert.equal(result.isError, true);
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);
    assert.equal(harness.calls.query.length, 0);
    const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
    assert.match(text, /trust|denied/i);
  });

  await withToolHarness({ trusted: true, shellCovered: false }, async (harness) => {
    const result = await harness.call({ operation: "search", lexical: "x" });
    assert.equal(result.isError, true);
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);
    assert.equal(harness.calls.query.length, 0);
  });

  await withToolHarness({ trusted: true }, async (harness) => {
    for (const forged of [
      { operation: "search", lexical: "x", flags: ["--allow-remote"] },
      { operation: "search", lexical: "x", root: "/etc" },
      { operation: "search", lexical: "x", role: "main", authority: "human" },
      { operation: "help", topic: "x", confirmed: true },
      { operation: "delete", target: "/" },
    ]) {
      const result = await harness.call(forged);
      assert.equal(result.isError, true, JSON.stringify(forged));
    }
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);
    assert.equal(harness.calls.query.length, 0);
  });
});

test("mid-flight trust revocation discards evidence and cancellation stops without fallback", async () => {
  await withToolHarness({ trusted: true, flipTrustDuringQuery: true }, async (harness) => {
    const result = await harness.call({ operation: "search", lexical: "x" });
    assert.equal(result.isError, true);
    const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
    assert.match(text, /discard|revoked|trust/i);
    assert.doesNotMatch(text, /allowedZQ/);
    assert.equal(harness.calls.ensureIndex.length, 1);
    assert.equal(harness.calls.query.length, 1);
  });

  await withToolHarness({ trusted: true }, async (harness) => {
    const controller = new AbortController();
    controller.abort();
    const result = await harness.call({ operation: "search", lexical: "x" }, controller.signal);
    assert.equal(result.isError, true);
    assert.match(result.content.map((part) => ("text" in part ? part.text : "")).join(""), /cancel/i);
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);
    assert.equal(harness.calls.query.length, 0);
  });
});

test("blocked index and package errors are actionable and never expose raw host fallback", async () => {
  await withToolHarness(
    {
      trusted: true,
      createEngineError: new EnginePackageError("Pinned @zvec/zvec-grep@0.3.1 executable is unavailable at /pkg/zg. Reinstall without omitting optional packages; PATH is never used."),
    },
    async (harness) => {
      const result = await harness.call({ operation: "search", lexical: "x" });
      assert.equal(result.isError, true);
      const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
      assert.match(text, /reinstall|unavailable/i);
      assert.equal(harness.calls.ensureIndex.length, 0);
    },
  );

  await withToolHarness(
    {
      trusted: true,
      ensureIndex: async () => {
        throw new IndexBlockedError("Workspace index is remote: saved authorization");
      },
    },
    async (harness) => {
      const result = await harness.call({ operation: "search", lexical: "x" });
      assert.equal(result.isError, true);
      assert.match(result.content.map((part) => ("text" in part ? part.text : "")).join(""), /remote|blocked/i);
      assert.equal(harness.calls.query.length, 0);
    },
  );
});

test("shell settings read failure fails closed without defaulting to a host shell", async () => {
  await withToolHarness({ trusted: true, settingsError: new Error("settings unavailable") }, async (harness) => {
    for (const operation of [
      { operation: "search", lexical: "x" },
      { operation: "status" },
      { operation: "exact", pattern: "needle", mode: "literal" },
    ]) {
      const result = await harness.call(operation);
      assert.equal(result.isError, true, JSON.stringify(operation));
      const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
      assert.match(text, /settings|shell context/i);
    }
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);
    assert.equal(harness.calls.query.length, 0);
    assert.equal(harness.calls.shellOptions.length, 0);
  });
});

test("malformed present shell settings fail closed without defaulting to a host shell", async () => {
  for (const settings of [
    { shellPath: 42 },
    { shellPath: null },
    { shellPath: {} },
    { shellPath: ["/bin/bash"] },
    { shellCommandPrefix: 7 },
    { shellPath: "" },
  ]) {
    await withToolHarness({ trusted: true, settings }, async (harness) => {
      for (const operation of [
        { operation: "status" },
        { operation: "search", lexical: "x" },
        { operation: "exact", pattern: "needle", mode: "literal" },
      ]) {
        const result = await harness.call(operation);
        assert.equal(result.isError, true, JSON.stringify(settings));
        const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
        assert.match(text, /shell settings|shellPath|shellCommandPrefix|default shell/i);
      }
      assert.equal(harness.calls.engineFactory, 0);
      assert.equal(harness.calls.ensureIndex.length, 0);
      assert.equal(harness.calls.query.length, 0);
      assert.equal(harness.calls.shellOptions.length, 0);
      assert.equal(harness.calls.probeShellSettings.length, 0);
    });
  }
});

test("present shell settings normalize home-relative and file URLs like Pi 1.10", async () => {
  const home = await mkdtemp(join(tmpdir(), "pi-zg-shell-home-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    await withToolHarness({ trusted: true, shellPath: "~/bin/custom-shell", shellCommandPrefix: "export X=1" }, async (harness) => {
      const status = await harness.call({ operation: "status" });
      assert.equal(status.isError, undefined);
      assert.deepEqual(harness.calls.probeShellSettings, [
        { shellPath: join(home, "bin/custom-shell"), commandPrefix: "export X=1" },
      ]);
    });
    const filePath = join(home, "custom shell.sh");
    await withToolHarness({ trusted: true, settings: { shellPath: pathToFileURL(filePath).href } }, async (harness) => {
      const status = await harness.call({ operation: "status" });
      assert.equal(status.isError, undefined);
      assert.deepEqual(harness.calls.probeShellSettings, [{ shellPath: filePath }]);
    });
    await withToolHarness({ trusted: true, settings: {} }, async (harness) => {
      const status = await harness.call({ operation: "status" });
      assert.equal(status.isError, undefined);
      assert.deepEqual(harness.calls.probeShellSettings, [{}]);
    });
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("cancelling active shell authorization returns cancellation rather than an access denial", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-zg-cancel-"));
  const controller = new AbortController();
  try {
    const started = join(root, "started");
    const tool = createZgTool({
      getSettings: () => ({ shellPath: "/bin/bash", shellCommandPrefix: `printf x > '${started}'; sleep 5` }),
    } as unknown as ExtensionAPI);
    const ctx = { cwd: root, isProjectTrusted: () => true } as unknown as ExtensionToolContext;
    const pending = tool.execute("cancel", { operation: "status" } as never, controller.signal, undefined, ctx);
    await waitForFile(started);
    controller.abort();
    assert.equal(((await pending).details as ZgToolDetails).error, "ZG_CANCELLED");
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
});

test("configured shell combines coverage and policy without reusing them across execution boundaries", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-probe-"));
  try {
    const root = join(base, "project");
    const log = join(base, "launches");
    await mkdir(root);
    await writeFile(join(root, "a.ts"), 'export const localNeedle = true;\n');
    let prefix = `export HOME='${base}' DEV_SANDBOX=0\nprintf x >> '${log}'`;
    const tool = createZgTool({ getSettings: () => ({ shellPath: "/bin/bash", shellCommandPrefix: prefix }) } as unknown as ExtensionAPI);
    const ctx = { cwd: root, isProjectTrusted: () => true } as unknown as ExtensionToolContext;
    const call = (params: unknown) => tool.execute("probe", params as never, signal(), undefined, ctx);
    const status = await call({ operation: "status" });
    assert.match(JSON.stringify(status.content), /Index: absent/);
    assert.equal(readFileSync(log, "utf8"), "x");
    const exact = { operation: "exact", pattern: "localNeedle", mode: "literal" };
    assert.match(JSON.stringify((await call(exact)).content), /a\.ts/);
    // Combined pre-query authorization + policy, engine, post-query coverage (3 launches after status's 1).
    assert.equal(readFileSync(log, "utf8"), "xxxx");
    prefix += `\nif [ "$(cat '${log}')" = xxxxxxx ]; then cd ..; fi`;
    const revoked = await call(exact);
    assert.doesNotMatch(JSON.stringify(revoked.content), /a\.ts/);
    assert.equal((revoked.details as ZgToolDetails).error, "ZG_QUERY_STALE");
    prefix += "\nexport ZVEC_GREP_ENDPOINT=https://example.invalid";
    assert.match(JSON.stringify((await call({ operation: "status" })).content), /Index: remote/);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("unavailable configured shell path fails closed through the tool without host retry", async () => {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-tool-unavailable-shell-"));
  try {
    const root = join(base, "project");
    await mkdir(root, { recursive: true });
    const missing = join(base, "missing-shell");
    let tool: ToolDefinition | undefined;
    const fakePi = {
      getSettings: () => ({ shellPath: missing }),
      registerTool(definition: ToolDefinition) {
        tool = definition;
      },
      on() {
        throw new Error("tool must not install prompt or lifecycle hooks");
      },
    } as unknown as ExtensionAPI;
    registerZg(fakePi);
    assert.ok(tool);
    const ctx = {
      cwd: root,
      hasUI: false,
      mode: "print",
      isProjectTrusted: () => true,
      ui: new Proxy(
        {},
        {
          get() {
            throw new Error("tool must not access UI");
          },
        },
      ),
    } as unknown as ExtensionToolContext;
    const result = (await tool.execute("call-1", { operation: "status" } as never, undefined as never, undefined as never, ctx)) as AgentToolResult<ZgToolDetails>;
    assert.equal(result.isError, true);
    const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
    assert.match(text, /denied|trust|coverage|shell/i);
    assert.equal(text.includes(missing), false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("query guard exposes reloaded settings so pending graph and model changes are observable", async () => {
  const options: HarnessOptions = { trusted: true };
  await withToolHarness(options, async (harness) => {
    const project = { root: harness.root, cwd: harness.root, isGitCheckout: false };
    await saveSettings(project, "project", { graph: true });
    options.query = async (_engine, _scope, _generation, _request, _signal, guard) => {
      assert.ok(guard);
      const first = await guard.resolve();
      assert.equal(first.trusted, true);
      assert.equal(first.settings?.graph, true);
      assert.equal(first.settings?.embeddingModel, undefined);
      await saveSettings(project, "project", { graph: false, embeddingModel: "local/alternate-model" });
      const second = await guard.resolve();
      assert.equal(second.trusted, true);
      assert.equal(second.settings?.graph, false);
      assert.equal(second.settings?.embeddingModel, "local/alternate-model");
      return evidence();
    };
    const result = await harness.call({ operation: "search", lexical: "x" });
    assert.equal(result.isError, undefined);
  });
});

test("invalid query semantics fail before engine creation, indexing, or artifacts for all query kinds", async () => {
  await withToolHarness({ trusted: true }, async (harness) => {
    const invalidRequests: Record<string, unknown>[] = [
      { operation: "search" },
      { operation: "search", hybrid: "" },
      { operation: "search", hybrid: "   " },
      { operation: "search", lexical: ["ok", "   "] },
      { operation: "search", lexical: "x", limit: 0 },
      { operation: "search", lexical: "x", limit: 51 },
      { operation: "search", lexical: "x", limit: 1.5 },
      { operation: "search", lexical: "x", preview: "detail" },
      { operation: "search", lexical: "x", types: ["bogus"] },
      { operation: "search", lexical: "x", fuse: "yes" },
      { operation: "exact" },
      { operation: "exact", pattern: "" },
      { operation: "exact", pattern: "   " },
      { operation: "exact", pattern: "x", mode: "other" },
      { operation: "exact", pattern: "x", limit: 0 },
      { operation: "callers" },
      { operation: "callers", symbol: "   " },
      { operation: "callers", symbol: "--help" },
      { operation: "callees", symbol: "" },
      { operation: "callees", symbol: "   " },
      { operation: "callees", symbol: "x", globs: ["bad\n"] },
    ];
    for (const request of invalidRequests) {
      const result = await harness.call(request);
      assert.equal(result.isError, true, JSON.stringify(request));
      assert.equal(result.details.error, "ZG_QUERY_INVALID", JSON.stringify(request));
      const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
      assert.match(text, /must|unsupported|blank|limit|query|pattern|symbol|type/i, JSON.stringify(request));
      assert.equal(harness.calls.engineFactory, 0, JSON.stringify(request));
      assert.equal(harness.calls.engineRuns, 0, JSON.stringify(request));
      assert.equal(harness.calls.ensureIndex.length, 0, JSON.stringify(request));
      assert.equal(harness.calls.query.length, 0, JSON.stringify(request));
      assert.equal(existsSync(join(harness.root, ".zvec-grep")), false, JSON.stringify(request));
    }
  });
});

test("invalid query semantics still honor trust, shell coverage and explicit maintenance denials", async () => {
  await withToolHarness({ trusted: false }, async (harness) => {
    const result = await harness.call({ operation: "search" });
    assert.equal(result.isError, true);
    assert.equal(result.details.error, "ZG_PROJECT_DENIED");
    assert.match(result.content.map((part) => ("text" in part ? part.text : "")).join(""), /trust|denied/i);
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);
  });
  await withToolHarness({ trusted: true, shellCovered: false }, async (harness) => {
    const result = await harness.call({ operation: "callers", symbol: "   " });
    assert.equal(result.isError, true);
    assert.match(result.content.map((part) => ("text" in part ? part.text : "")).join(""), /trust|coverage|shell|denied/i);
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);
  });
  await withToolHarness({ trusted: true }, async (harness) => {
    const denied = await harness.call({ operation: "index" });
    assert.equal(denied.isError, true);
    assert.equal(denied.details.error, "ZG_FORBIDDEN");
    assert.equal(harness.calls.ensureIndex.length, 0);
  });
});

test("registered tool content keeps preview detail and group boundaries with sanitization and disclosure", async () => {
  const options: HarnessOptions = { trusted: true };
  options.query = async () => {
    const alphaHit = {
      path: "src/allowed.ts",
      line: 2,
      rank: 1,
      text: "alphaLine",
      group: "alpha",
      queryIndex: 1,
      queryTotal: 2,
      details: ["2: alpha line one", "3: alpha \u001b[31mred\u001b[0m detail"],
    };
    const betaHit = { path: "src/allowed.ts", line: 8, rank: 1, text: "betaLine", group: "beta", queryIndex: 2, queryTotal: 2 };
    return buildEvidence({
      kind: "search",
      hits: [alphaHit, betaHit],
      locations: [alphaHit, betaHit].map((hit) => ({ path: hit.path, line: hit.line, role: "match" as const })),
      groups: [
        { query: "alpha", hits: [alphaHit], truncated: true },
        { query: "beta", hits: [betaHit], truncated: false },
      ],
      warnings: [],
      elapsedMs: 7,
      preview: "full",
      truncation: { detail: true },
    });
  };
  await withToolHarness(options, async (harness) => {
    const result = await harness.call({ operation: "search", hybrid: "alpha", lexical: "beta", preview: "full" });
    assert.equal(result.isError, undefined);
    const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
    assert.match(text, /-- query 1\/2: alpha \(truncated\) --/);
    assert.match(text, /-- query 2\/2: beta --/);
    assert.match(text, /2: alpha line one/);
    assert.match(text, /3: alpha .*red.* detail/);
    assert.doesNotMatch(text, /\u001b/);
    assert.match(text, /Preview detail was bounded/i);
  });
});

test("registered tool content shows verified graph definitions and call sites without excluded names", async () => {
  const options: HarnessOptions = { trusted: true };
  options.query = async () =>
    buildEvidence({
      kind: "callers",
      hits: [
        {
          path: "src/calls.ts",
          line: 3,
          column: 45,
          rank: 1,
          text: "callerFn calls calleeFn",
          symbol: "calleeFn",
        },
      ],
      locations: [
        { path: "src/calls.ts", line: 2, role: "definition", symbol: "calleeFn" },
        { path: "src/calls.ts", line: 3, column: 45, role: "call-site", symbol: "callerFn" },
      ],
      warnings: ["Graph relationship results are inconclusive; unresolved references are excluded."],
      inconclusive: true,
      elapsedMs: 9,
    });
  await withToolHarness(options, async (harness) => {
    const result = await harness.call({ operation: "callers", symbol: "calleeFn" });
    assert.equal(result.isError, undefined);
    const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
    assert.match(text, /src\/calls\.ts:2: definition calleeFn/);
    assert.match(text, /src\/calls\.ts:3:45: call site callerFn calls calleeFn/);
    assert.match(text, /inconclusive/i);
    assert.doesNotMatch(text, /ignoredCaller|notes\/ignored/);
  });
});

test("registered tool content bounds large preview payloads and discloses truncation", async () => {
  const options: HarnessOptions = { trusted: true };
  options.query = async () => {
    const hits = Array.from({ length: 50 }, (_, index) => ({
      path: `src/file${index}.ts`,
      line: index + 1,
      rank: index + 1,
      text: `marker${index} ${"x".repeat(480)}`,
      details: Array.from({ length: 60 }, (_, line) => `${line + 1}: ${"y".repeat(480)}`),
      group: "g",
      queryIndex: 1,
      queryTotal: 1,
    }));
    return buildEvidence({
      kind: "search",
      hits,
      locations: hits.map((hit) => ({ path: hit.path, line: hit.line, role: "match" as const })),
      groups: [{ query: "g", hits, truncated: true }],
      warnings: [],
      elapsedMs: 1,
      preview: "full",
    });
  };
  await withToolHarness(options, async (harness) => {
    const result = await harness.call({ operation: "search", lexical: "g", limit: 50, preview: "full" });
    assert.equal(result.isError, undefined);
    const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
    assert.match(text, /1: yyyyy/);
    assert.match(text, /truncated for size/i);
    assert.match(text, /\(truncated\)/);
    assert.ok(text.length <= 6000, `content length ${text.length}`);
    assert.equal(result.details.truncated, true);
  });
});

test("trusted index notices survive absent progress callbacks while raw progress and canaries never reach output", async () => {
  const options: HarnessOptions = { trusted: true };
  const gitNotice =
    "Notice: local Git info/exclude is read-only; add /.zvec-grep/ locally to keep the index out of git status (tracked files were not changed).";
  const rebuildNotice =
    "Rebuilding workspace index to apply native scan/model/graph settings; coverage will change";
  const scanNotice = "Updating workspace index scan rules to native default file selection; coverage will change";
  options.ensureIndex = async (progress, scope) => {
    progress(gitNotice);
    progress(rebuildNotice);
    progress(scanNotice);
    progress("raw engine line /secret/private-canary.ts source zqsecret");
    progress("error: stderr /secret/private-canary.ts zqsecret");
    return {
      root: scope.root,
      model: "local/potion-code-16m-v2",
      graph: true,
      scopeFingerprint: scope.fingerprint,
      scanIdentity: "a".repeat(64),
      storageGeneration: "77777777-7777-4777-8777-777777777777",
      manifestRevision: "7".repeat(64),
    };
  };
  await withToolHarness(options, async (harness) => {
    const updates: AgentToolResult<ZgToolDetails>[] = [];
    const result = await harness.call({ operation: "search", lexical: "x" }, signal(), (update) => updates.push(update));
    assert.equal(result.isError, undefined);
    const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
    assert.ok(text.includes(gitNotice), text);
    assert.ok(text.includes(rebuildNotice), text);
    assert.ok(text.includes(scanNotice), text);
    assert.doesNotMatch(text, /private-canary|zqsecret|raw engine line|error: stderr/i);
    assert.ok(updates.length >= 1);
    for (const update of updates) {
      const updateText = update.content.map((part) => ("text" in part ? part.text : "")).join("");
      assert.match(updateText, /index|zg/i);
      assert.ok(updateText.length < 100, `progress update too long: ${updateText.length}`);
      assert.doesNotMatch(updateText, /private-canary|zqsecret|raw engine line|error: stderr/i);
    }

    const headless = await harness.call({ operation: "search", lexical: "x" });
    assert.equal(headless.isError, undefined);
    const headlessText = headless.content.map((part) => ("text" in part ? part.text : "")).join("");
    assert.ok(headlessText.includes(gitNotice), headlessText);
    assert.ok(headlessText.includes(rebuildNotice), headlessText);
    assert.ok(headlessText.includes(scanNotice), headlessText);
    assert.doesNotMatch(headlessText, /private-canary|zqsecret|raw engine line|error: stderr/i);
  });
});

test("tool errors expose actionable safe codes without raw engine diagnostics, stderr or canaries", async () => {
  const cases: { readonly error: Error; readonly code: string; readonly expected: RegExp }[] = [
    {
      error: new IndexBuildError(
        "Workspace index update failed (exit 1): files 1 failed error: failed to embed /secret/private-canary.ts zqsecret",
      ),
      code: "ZG_INDEX_FAILED",
      expected: /index|update|failed|retry/i,
    },
    {
      error: new QueryError("zvec-grep query failed (exit 1): /secret/private-canary.ts zqsecret"),
      code: "ZG_QUERY_ERROR",
      expected: /query|failed|retry/i,
    },
    {
      error: new EngineProtocolError(
        "zvec-grep did not return a framed result (exit 1). Diagnostics: /secret/private-canary.ts zqsecret",
      ),
      code: "ZG_PROTOCOL_ERROR",
      expected: /unexpected|incomplete|response|retry/i,
    },
    {
      error: new LocalOnlyPolicyError("Local-only policy blocked zvec-grep: /secret/private-canary.ts zqsecret"),
      code: "ZG_LOCAL_ONLY",
      expected: /local-only|remote|shell/i,
    },
    {
      error: new EngineWorkingDirectoryError(),
      code: "ZG_WORKING_DIRECTORY",
      expected: /working directory|authorized|configured shell/i,
    },
    {
      error: new EngineError("shell execution failed: /secret/private-canary.ts zqsecret"),
      code: "ZG_ERROR",
      expected: /shell|host fallback|retry/i,
    },
  ];
  for (const testCase of cases) {
    const options: HarnessOptions = { trusted: true };
    options.query = async () => {
      throw testCase.error;
    };
    await withToolHarness(options, async (harness) => {
      const result = await harness.call({ operation: "search", lexical: "x" });
      assert.equal(result.isError, true);
      assert.equal(result.details.error, testCase.code);
      const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
      assert.match(text, testCase.expected);
      assert.doesNotMatch(text, /private-canary|zqsecret|failed to embed|Diagnostics:/i);
    });
  }
});

test("help topics return focused guidance without trust or engine work and reject unknown topics", async () => {
  await withToolHarness({ trusted: false }, async (harness) => {
    const overview = await harness.call({ operation: "help" });
    assert.equal(overview.isError, undefined);
    const overviewText = overview.content.map((part) => ("text" in part ? part.text : "")).join("");
    assert.match(overviewText, /search/i);
    assert.match(overviewText, /topic/i);
    const expectations: Record<string, RegExp> = {
      search: /hybrid|lexical|vector/i,
      exact: /literal|regex/i,
      callers: /symbol|callees/i,
      callees: /symbol|callers/i,
      status: /read-only|never/i,
      maintenance: /human control|manual/i,
      safety: /local-only|scope|sanit/i,
    };
    for (const [topic, pattern] of Object.entries(expectations)) {
      const result = await harness.call({ operation: "help", topic });
      assert.equal(result.isError, undefined, topic);
      const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
      assert.match(text, pattern, topic);
      assert.notEqual(text, overviewText, topic);
    }
    for (const topic of ["index", "refresh", "rebuild", "manage"]) {
      const result = await harness.call({ operation: "help", topic });
      assert.equal(result.isError, undefined, topic);
      const text = result.content.map((part) => ("text" in part ? part.text : "")).join("");
      assert.match(text, /human control|manual|maintenance/i, topic);
    }
    const unknown = await harness.call({ operation: "help", topic: "bogus" });
    assert.equal(unknown.isError, true);
    assert.equal(unknown.details.error, "ZG_INVALID");
    const unknownText = unknown.content.map((part) => ("text" in part ? part.text : "")).join("");
    assert.match(unknownText, /topic/i);
    assert.match(unknownText, /search|exact|callers|maintenance|safety/i);
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);
    assert.equal(harness.calls.inspect, 0);
  });
});

test("tool schema trims unused management fields while retaining retrieval capability and denials", async () => {
  await withToolHarness({ trusted: true }, async (harness) => {
    const schema = harness.tool.parameters as { properties?: Record<string, unknown> };
    assert.ok(schema.properties);
    for (const field of [
      "operation",
      "hybrid",
      "lexical",
      "vector",
      "fuse",
      "globs",
      "types",
      "symbolTypes",
      "preferSymbol",
      "limit",
      "preview",
      "pattern",
      "mode",
      "symbol",
      "topic",
    ]) {
      assert.ok(field in schema.properties, field);
    }
    assert.equal("action" in schema.properties, false);
    assert.equal("target" in schema.properties, false);
    const denied = await harness.call({ operation: "manage", action: "cleanup", target: "index" });
    assert.equal(denied.isError, true);
    assert.equal(denied.details.error, "ZG_FORBIDDEN");
    assert.equal(harness.calls.engineFactory, 0);
    assert.equal(harness.calls.ensureIndex.length, 0);
  });
});

test("configured default result limit and preview apply only when requests omit them", async () => {
  await withToolHarness({ trusted: true }, async (harness) => {
    const project = { root: harness.root, cwd: harness.root, isGitCheckout: false };
    await saveSettings(project, "project", { defaultLimit: 3, defaultPreview: "short" });
    let result = await harness.call({ operation: "search", lexical: "x" });
    assert.equal(result.isError, undefined);
    let request = harness.calls.query.at(-1)!.request as { limit?: number; preview?: string };
    assert.equal(request.limit, 3);
    assert.equal(request.preview, "short");
    result = await harness.call({ operation: "search", lexical: "x", limit: 8, preview: "none" });
    assert.equal(result.isError, undefined);
    request = harness.calls.query.at(-1)!.request as { limit?: number; preview?: string };
    assert.equal(request.limit, 8);
    assert.equal(request.preview, "none");
    result = await harness.call({ operation: "exact", pattern: "x" });
    assert.equal(result.isError, undefined);
    request = harness.calls.query.at(-1)!.request as { limit?: number; preview?: string };
    assert.equal(request.limit, 3);
    assert.equal("preview" in request, false);

    await saveSettings(project, "global", { defaultLimit: 4, defaultPreview: "full" });
    await saveSettings(project, "project", { defaultLimit: null, defaultPreview: null });
    result = await harness.call({ operation: "search", lexical: "x" });
    assert.equal(result.isError, undefined);
    request = harness.calls.query.at(-1)!.request as { limit?: number; preview?: string };
    assert.equal(request.limit, 4);
    assert.equal(request.preview, "full");
  });
});

test("exact tool execution avoids duplicate same-phase preflight probe while keeping postflight revocation", async () => {
  let probeCount = 0;
  let trustRevokedAfterRun = false;
  let trusted = true;
  const base = await mkdtemp(join(tmpdir(), "pi-zg-exact-probe-"));
  try {
    const root = await realpath(base);
    await writeFile(join(root, "app.ts"), 'export const token = "EXACT_ONCE";\n');
    const stubEngine: Engine = {
      async run() {
        if (trustRevokedAfterRun) trusted = false;
        return { exitCode: 0, output: "app.ts\n  1: export const token = \"EXACT_ONCE\";\n", stderr: "", truncated: false };
      },
    };
    const pi = {
      registerTool() {},
      getSettings() {
        return {};
      },
    } as unknown as ExtensionAPI;
    const tool = createZgTool(pi, {
      createEngine() {
        return stubEngine;
      },
      async probeShellCoverage(_shell, _root, _signal, onPolicy) {
        probeCount += 1;
        onPolicy?.({ policy: { kind: "local" }, covered: true });
        return true;
      },
    });
    const ctx = {
      cwd: root,
      isProjectTrusted() {
        return trusted;
      },
    } as unknown as ExtensionToolContext;

    const okRes = await tool.execute("c1", { operation: "exact", pattern: "EXACT_ONCE" }, new AbortController().signal, undefined, ctx);
    assert.equal(okRes.isError, undefined);
    assert.equal(probeCount, 2, "exact search must run one preflight probe and one postflight probe, not three");

    probeCount = 0;
    trustRevokedAfterRun = true;
    const revokedRes = await tool.execute("c2", { operation: "exact", pattern: "EXACT_ONCE" }, new AbortController().signal, undefined, ctx);
    assert.equal(revokedRes.isError, true, "postflight trust revocation must still discard exact evidence");
    assert.equal((revokedRes.details as ZgToolDetails).error, "ZG_QUERY_STALE");
    assert.equal(probeCount, 1, "postflight trust revocation short-circuits before spawning a second shell probe");

    // Also verify postflight shell-coverage revocation runs probe #2 and discards evidence.
    trusted = true;
    trustRevokedAfterRun = false;
    probeCount = 0;
    const toolRevokedCoverage = createZgTool(pi, {
      createEngine() {
        return stubEngine;
      },
      async probeShellCoverage(_shell, _root, _signal, onPolicy) {
        probeCount += 1;
        if (probeCount > 1) return false;
        onPolicy?.({ policy: { kind: "local" }, covered: true });
        return true;
      },
    });
    const covRes = await toolRevokedCoverage.execute("c3", { operation: "exact", pattern: "EXACT_ONCE" }, new AbortController().signal, undefined, ctx);
    assert.equal(covRes.isError, true, "postflight shell-coverage revocation must discard exact evidence");
    assert.equal((covRes.details as ZgToolDetails).error, "ZG_QUERY_STALE");
    assert.equal(probeCount, 2, "shell-coverage revocation must run both preflight and postflight probes");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
