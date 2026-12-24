import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { join, relative, sep } from "node:path";
import test, { after } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import type { Project } from "../src/project.ts";
import { compileScope, type Scope } from "../src/scope.ts";
import { EngineCancelledError, type Engine } from "../src/engine.ts";
import type { IndexState } from "../src/inspect.ts";
import { IndexBuildError, type Generation } from "../src/indexer.ts";
import { loadSettings, loadSettingsLevels, saveSettings, type Settings, type SettingsPatch } from "../src/settings.ts";
import { StorageError, type Usage } from "../src/storage.ts";
import {
  SettingsPanel,
  registerSettings,
  type SettingsSection,
  type SettingsUiDependencies,
} from "../src/settings-ui.ts";

const agentDir = await mkdtemp(join(tmpdir(), "pi-zg-ui-agent-"));
const homeDir = await mkdtemp(join(tmpdir(), "pi-zg-ui-home-"));
const previousEnv = {
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  DEV_SANDBOX: process.env.DEV_SANDBOX,
};
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;
process.env.DEV_SANDBOX = "0";
after(async () => {
  for (const [key, value] of Object.entries(previousEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await rm(agentDir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

class FakeTheme {
  readonly codes: Record<string, string>;
  constructor(codes: Record<string, string> = {}) {
    this.codes = {
      accent: "\x1b[36m",
      border: "\x1b[34m",
      dim: "\x1b[2m",
      muted: "\x1b[90m",
      success: "\x1b[32m",
      warning: "\x1b[33m",
      error: "\x1b[31m",
      text: "",
      ...codes,
    };
  }
  fg(token: string, text: string): string {
    const code = this.codes[token] ?? "";
    return code.length > 0 ? `${code}${text}\x1b[0m` : text;
  }
  bold(text: string): string {
    return `\x1b[1m${text}\x1b[0m`;
  }
}

function makeTui(rows = 24): { requestRender(): void; terminal: { rows: number } } & { renders: number } {
  return {
    terminal: { rows },
    renders: 0,
    requestRender() {
      this.renders += 1;
    },
  };
}

function formatFakeUsage(overrides: Partial<Usage> = {}): Usage {
  return {
    projectRoot: "/synthetic",
    index: {
      target: "project-index",
      path: "/synthetic/.zvec-grep",
      bytes: 1234,
      files: 2,
      ownership: "project",
      removable: true,
    },
    modelCache: {
      target: "model-cache",
      path: "/synthetic/model-cache",
      bytes: 5678,
      files: 3,
      ownership: "shared-local",
      removable: true,
    },
    totalBytes: 6912,
    ...overrides,
  };
}

async function withFixture<T>(
  action: (fixture: {
    root: string;
    project: Project;
    settings: Settings;
    levels: Awaited<ReturnType<typeof loadSettingsLevels>>;
    deps: Pick<
      SettingsUiDependencies,
      | "saveSettings"
      | "compileScope"
      | "storageUsage"
      | "cleanup"
      | "loadSettings"
      | "loadSettingsLevels"
      | "createEngine"
      | "ensureIndex"
      | "inspectIndex"
    >;
    cleanupCalls: { target: string; confirmed: boolean; expectedTargetPath?: string }[];
    setCleanupError: (error?: Error) => void;
    readonly usage: Usage;
    setUsage: (usage: Usage) => void;
  }) => Promise<T>,
): Promise<T> {
  const base = await mkdtemp(join(tmpdir(), "pi-zg-ui-root-"));
  try {
    const projectDir = join(base, "project");
    await mkdir(projectDir, { recursive: true });
    await writeFile(join(projectDir, ".gitignore"), "notes/\n");
    await mkdir(join(projectDir, "notes"), { recursive: true });
    await writeFile(join(projectDir, "notes", "keep.md"), "keep\n");
    await writeFile(join(projectDir, "notes", "private.md"), "private\n");
    await writeFile(join(projectDir, "src.ts"), "export const source = 1;\n");
    const root = await realpath(projectDir);
    const project: Project = { root, cwd: root, isGitCheckout: false };
    const settings = await loadSettings(project);
    const levels = await loadSettingsLevels(project);
    let usage = formatFakeUsage({ projectRoot: root });
    let usageReads = 0;
    const cleanupCalls: { target: string; confirmed: boolean; expectedTargetPath?: string }[] = [];
    let cleanupError: Error | undefined;
    const deps: Pick<
      SettingsUiDependencies,
      | "saveSettings"
      | "compileScope"
      | "storageUsage"
      | "cleanup"
      | "loadSettings"
      | "loadSettingsLevels"
      | "createEngine"
      | "ensureIndex"
      | "inspectIndex"
    > = {
      saveSettings,
      compileScope,
      loadSettings,
      loadSettingsLevels,
      async storageUsage() {
        usageReads += 1;
        return usage;
      },
      async cleanup(_project: Project, target: string, confirmed: boolean, expectedTargetPath?: string) {
        cleanupCalls.push({
          target,
          confirmed,
          ...(expectedTargetPath !== undefined ? { expectedTargetPath } : {}),
        });
        if (cleanupError) throw cleanupError;
        if (target === "project-index") {
          usage = formatFakeUsage({
            projectRoot: root,
            index: { ...usage.index, bytes: 0, files: 0, removable: false, reason: "No project index is retained" },
          });
        } else {
          usage = formatFakeUsage({
            projectRoot: root,
            modelCache: {
              ...usage.modelCache,
              bytes: 0,
              files: 0,
              removable: true,
              reason: "No model cache is retained",
            },
          });
        }
      },
      async inspectIndex() {
        return { kind: "absent" };
      },
      createEngine() {
        return {
          async run() {
            throw new Error("panel fixture engine must not execute");
          },
        } as Engine;
      },
      async ensureIndex(_engine, _project, currentSettings, scope) {
        return {
          root: project.root,
          model: currentSettings.embeddingModel ?? "local/potion-code-16m-v2",
          graph: currentSettings.graph,
          scopeFingerprint: scope.fingerprint,
          scanIdentity: "a".repeat(64),
          storageGeneration: "55555555-5555-4555-8555-555555555555",
          manifestRevision: "5".repeat(64),
        };
      },
    };
    return await action({
      root,
      project,
      settings,
      levels,
      deps,
      cleanupCalls,
      setUsage(next) {
        usage = next;
      },
      setCleanupError(next?: Error) {
        cleanupError = next;
      },
      get usage() {
        return usage;
      },
    });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const check = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error("timed out waiting for condition"));
        return;
      }
      setTimeout(check, 5);
    };
    check();
  });
}

function textOf(lines: readonly string[]): string {
  return lines.join("\n");
}

test("registerSettings registers /zg via non-overlay custom UI and restores editor state on close", async () => {
  await withFixture(async ({ root, project, settings, levels, deps, cleanupCalls }) => {
    const commands = new Map<string, { description: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
    const fakePi = {
      getSettings: () => ({ shellPath: undefined, shellCommandPrefix: undefined }),
      registerCommand(name: string, definition: { description: string; handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
        commands.set(name, definition);
      },
    } as unknown as ExtensionAPI;
    registerSettings(fakePi, {
      ...deps,
      probeShellCoverage: async () => true,
      resolveProject: async () => project,
    });
    const command = commands.get("zg");
    assert.ok(command);
    assert.match(command.description, /settings|storage/i);

    let customCalls = 0;
    let customOptions: Record<string, unknown> | undefined;
    let component: SettingsPanel | undefined;
    let editorText = "draft prompt";
    const notifications: string[] = [];
    const ctx = {
      mode: "tui",
      hasUI: true,
      cwd: root,
      isProjectTrusted: () => true,
      ui: {
        setEditorText(text: string) {
          editorText = text;
        },
        getEditorText: () => editorText,
        notify(message: string) {
          notifications.push(message);
        },
        custom(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: unknown) => void) => unknown, options?: Record<string, unknown>) {
          customCalls += 1;
          customOptions = options;
          return new Promise((resolve) => {
            component = factory(makeTui(), new FakeTheme(), undefined, (value) => resolve(value)) as SettingsPanel;
          });
        },
      },
    } as unknown as ExtensionCommandContext;
    const handlerPromise = command.handler("", ctx);
    await waitFor(() => component !== undefined);
    assert.equal(customCalls, 1);
    assert.ok(customOptions === undefined || customOptions.overlay !== true);
    component!.handleInput("\x1b");
    await handlerPromise;
    assert.equal(editorText, "draft prompt");
    assert.equal(cleanupCalls.length, 0);
    void settings;
    void levels;

    let headlessNotify = "";
    const headless = {
      mode: "print",
      hasUI: false,
      cwd: root,
      isProjectTrusted: () => true,
      ui: {
        notify(message: string) {
          headlessNotify = message;
        },
        custom() {
          throw new Error("headless mode must not wait for UI");
        },
      },
    } as unknown as ExtensionCommandContext;
    await command.handler("", headless);
    assert.equal(customCalls, 1);
    assert.match(headlessNotify, /interactive|tui/i);
  });
});

test("SettingsPanel handles tabs, focus, arrows, Enter and Escape with visible selection", async () => {
  await withFixture(async ({ root, project, settings, levels, deps }) => {
    let closed = 0;
    const tui = makeTui(24);
    const panel = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps,
      theme: new FakeTheme() as never,
      tui: tui as never,
      done: () => {
        closed += 1;
      },
      initialSection: "Search",
    });
    assert.equal(panel.snapshot.activeSection, "Search");
    assert.equal(panel.snapshot.focus, "tabs");
    let rendered = panel.render(80);
    assert.ok(rendered.some((line) => line.includes("─")));
    assert.match(textOf(rendered), /\[Search\]/);
    assert.match(textOf(rendered), /limit 5|defaults/i);

    panel.handleInput("\t");
    assert.equal(panel.snapshot.activeSection, "Index");
    assert.equal(panel.snapshot.focus, "tabs");
    rendered = panel.render(80);
    assert.match(textOf(rendered), /\[Index\]/);
    assert.match(textOf(rendered), /Graph indexing/i);

    panel.handleInput("\x1b[Z");
    assert.equal(panel.snapshot.activeSection, "Search");
    panel.handleInput("\x1b[C");
    assert.equal(panel.snapshot.activeSection, "Index");
    panel.handleInput("\x1b[D");
    assert.equal(panel.snapshot.activeSection, "Search");

    panel.handleInput("\t");
    panel.handleInput("\x1b[B");
    assert.equal(panel.snapshot.focus, "rows");
    assert.equal(panel.snapshot.rowIndex, 1);
    rendered = panel.render(100);
    assert.doesNotMatch(textOf(rendered), /Included ignored paths/i);
    assert.match(textOf(rendered), /File selection|native/i);
    assert.match(textOf(rendered), /nested|exclude|secret|provider/i);

    panel.handleInput("\x1b[A");
    assert.equal(panel.snapshot.rowIndex, 0);
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "options");
    panel.handleInput("\x1b");
    assert.equal(panel.snapshot.mode, "rows");
    assert.equal(closed, 0);
    panel.handleInput("\x1b");
    assert.equal(closed, 1);
    assert.ok(tui.renders > 0);
  });
});

test("rendering fits 32/60/100 columns, keeps selection visible at short height and follows theme switches", async () => {
  await withFixture(async ({ root, project, settings, levels, deps }) => {
    const tui = makeTui(24);
    const theme = new FakeTheme();
    const panel = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps,
      theme: theme as never,
      tui: tui as never,
      done: () => {},
      initialSection: "Index",
    });
    for (const width of [32, 60, 100]) {
      for (const section of ["Search", "Index", "Models", "Performance", "Storage"] as const) {
        while (panel.snapshot.activeSection !== section) panel.handleInput("\t");
        const lines = panel.render(width);
        assert.ok(lines.length > 0);
        for (const line of lines) {
          assert.ok(visibleWidth(line) <= width, `${section} width ${width}: ${JSON.stringify(line)} (${visibleWidth(line)})`);
        }
        assert.match(textOf(lines), new RegExp(`\\[${section}\\]`));
        assert.ok(lines[0]!.includes("─"));
        assert.ok(lines.at(-1)!.includes("─"));
      }
    }

    tui.terminal.rows = 9;
    panel.handleInput("\t");
    while (panel.snapshot.activeSection !== "Storage") panel.handleInput("\t");
    for (let index = 0; index < 10; index += 1) panel.handleInput("\x1b[B");
    const shortLines = panel.render(60);
    assert.ok(shortLines.length <= 9, `short height lines ${shortLines.length}`);
    const selected = shortLines.find(
      (line) => line.includes("›") && (line.includes("No automatic eviction") || line.includes("Clean up shared")),
    );
    assert.ok(selected, shortLines.join("\n"));
    assert.match(selected!, /›/);

    const switched = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps,
      theme: new FakeTheme({ accent: "\x1b[35m", border: "\x1b[33m" }) as never,
      tui: makeTui(24) as never,
      done: () => {},
    });
    assert.match(textOf(switched.render(80)), /\x1b\[35m/);
    assert.match(textOf(switched.render(80)), /\x1b\[33m/);
    switched.setTheme(new FakeTheme({ accent: "\x1b[96m", border: "\x1b[95m" }) as never);
    const themed = textOf(switched.render(80));
    assert.match(themed, /\x1b\[96m/);
    assert.match(themed, /\x1b\[95m/);
    assert.doesNotMatch(themed, /\x1b\[35m/);
  });
});

test("graph and model controls show rebuild warnings, support cancel, project/global and inherit saves", async () => {
  await withFixture(async ({ root, project, settings, levels, deps }) => {
    const settingsPath = join(agentDir, "pi-zvec-grep", "settings.json");
    const panel = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps,
      theme: new FakeTheme() as never,
      tui: makeTui(24) as never,
      done: () => {},
      initialSection: "Index",
    });
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "options");
    let rendered = textOf(panel.render(100));
    assert.match(rendered, /Inherit/);
    assert.match(rendered, /Project: On/);
    assert.match(rendered, /Project: Off/);
    assert.match(rendered, /Global: Off/);
    panel.handleInput("\x1b[B");
    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "confirm-rebuild");
    assert.match(textOf(panel.render(100)), /rebuild/i);
    const beforeSettings = existsSync(settingsPath) ? await readFile(settingsPath, "utf8") : null;
    panel.handleInput("\x1b");
    assert.equal(panel.snapshot.mode, "rows");
    assert.equal(existsSync(settingsPath) ? await readFile(settingsPath, "utf8") : null, beforeSettings);
    assert.equal(panel.snapshot.pendingRebuild, false);

    panel.handleInput("\r");
    panel.handleInput("\x1b[B");
    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    panel.handleInput("\r");
    await panel.flush();
    assert.equal(panel.snapshot.pendingRebuild, true);
    let saved = JSON.parse(await readFile(settingsPath, "utf8")) as {
      projects: Record<string, { graph?: boolean }>;
    };
    assert.equal(saved.projects[root]!.graph, false);
    assert.match(textOf(panel.render(100)), /off \(project\)/i);

    panel.handleInput("\r");
    panel.handleInput("\x1b[A");
    panel.handleInput("\x1b[A");
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "confirm-rebuild");
    panel.handleInput("\r");
    await panel.flush();
    saved = JSON.parse(await readFile(settingsPath, "utf8")) as {
      projects: Record<string, { graph?: boolean; includeList?: string[] }>;
    };
    assert.equal(Object.prototype.hasOwnProperty.call(saved.projects[root]!, "graph"), false);

    panel.handleInput("\t");
    assert.equal(panel.snapshot.activeSection, "Models");
    rendered = textOf(panel.render(100));
    assert.match(rendered, /local embeddings only|provider|secrecy/i);
    panel.handleInput("\r");
    rendered = textOf(panel.render(100));
    assert.match(rendered, /Inherit/);
    assert.match(rendered, /Project: local\/all-minilm-l6-v2/);
    for (let count = 0; count < 13; count += 1) panel.handleInput("\x1b[B");
    rendered = textOf(panel.render(100));
    assert.match(rendered, /Global: Auto \(default\)/);
    for (let count = 0; count < 9; count += 1) panel.handleInput("\x1b[B");
    rendered = textOf(panel.render(100));
    assert.match(rendered, /Global: local\/potion-code-16m-v2/);
    panel.handleInput("\x1b");
    assert.equal(panel.snapshot.mode, "rows");
    panel.handleInput("\r");
    for (let count = 0; count < 9; count += 1) panel.handleInput("\x1b[B");
    rendered = textOf(panel.render(100));
    assert.match(rendered, /Project: local\/potion-code-16m-v2/);
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "confirm-rebuild");
    panel.handleInput("\x1b");
    assert.equal(panel.snapshot.mode, "rows");
    const beforeModel = await readFile(settingsPath, "utf8");
    panel.handleInput("\r");
    for (let count = 0; count < 9; count += 1) panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    panel.handleInput("\r");
    await panel.flush();
    const modelSaved = JSON.parse(await readFile(settingsPath, "utf8")) as {
      projects: Record<string, { embeddingModel?: string }>;
    };
    assert.equal(modelSaved.projects[root]!.embeddingModel, "local/potion-code-16m-v2");
    assert.notEqual(await readFile(settingsPath, "utf8"), beforeModel);
  });
});

test("storage section shows ownership and sizes, requires deliberate y confirmation and handles denied cleanup", async () => {
  await withFixture(async ({ root, project, settings, levels, deps, cleanupCalls, setCleanupError }) => {
    const panel = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps,
      theme: new FakeTheme() as never,
      tui: makeTui(24) as never,
      done: () => {},
      initialSection: "Storage",
    });
    let rendered = textOf(panel.render(100));
    assert.match(rendered, /1234 B/);
    assert.match(rendered, /5678 B/);
    assert.match(rendered, /project-only|project/i);
    assert.match(rendered, /shared-local|shared/i);
    assert.match(rendered, /No automatic eviction/i);
    assert.equal(cleanupCalls.length, 0);

    for (let count = 0; count < 2; count += 1) panel.handleInput("\x1b[B");
    assert.equal(panel.snapshot.rowIndex, 2);
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "confirm-cleanup");
    rendered = textOf(panel.render(100));
    assert.match(rendered, /Press y to confirm/i);
    assert.match(rendered, /\/synthetic\/\.zvec-grep/);
    panel.handleInput("\x1b");
    assert.equal(panel.snapshot.mode, "rows");
    assert.equal(cleanupCalls.length, 0);

    panel.handleInput("\r");
    panel.handleInput("x");
    assert.equal(panel.snapshot.mode, "confirm-cleanup");
    panel.handleInput("y");
    await panel.flush();
    assert.equal(panel.snapshot.mode, "rows");
    assert.equal(cleanupCalls.length, 1);
    assert.deepEqual(cleanupCalls[0], {
      target: "project-index",
      confirmed: true,
      expectedTargetPath: "/synthetic/.zvec-grep",
    });
    rendered = textOf(panel.render(100));
    assert.match(rendered, /0 B|cleaned/i);

    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "confirm-cleanup");
    rendered = textOf(panel.render(100));
    assert.match(rendered, /shared/i);
    assert.match(rendered, /\/synthetic\/model-cache/);
    setCleanupError(new StorageError("ZG_STORAGE_UNSAFE", "unsafe target"));
    panel.handleInput("y");
    await panel.flush();
    assert.equal(panel.snapshot.mode, "rows");
    assert.match(panel.snapshot.error, /unsafe target/i);
    assert.equal(cleanupCalls.length, 2);
    assert.equal(cleanupCalls[1]!.confirmed, true);
    assert.equal(cleanupCalls[1]!.expectedTargetPath, "/synthetic/model-cache");
  });
});

test("/zg validates and normalizes shell settings through shared shell settings logic", async () => {
  let settings: unknown = { shellPath: 42 };
  let command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> } | undefined;
  const fakePi = {
    getSettings: () => settings,
    registerCommand(name: string, definition: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
      if (name === "zg") command = definition;
    },
  } as unknown as ExtensionAPI;
  registerSettings(fakePi);
  assert.ok(command);
  const notifications: string[] = [];
  let customCalls = 0;
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: "/tmp",
    isProjectTrusted: () => true,
    ui: {
      notify(message: string) {
        notifications.push(message);
      },
      custom() {
        customCalls += 1;
        throw new Error("custom UI must not open when shell settings are invalid");
      },
    },
  } as unknown as ExtensionCommandContext;

  for (const malformed of [{ shellPath: 42 }, { shellPath: "" }, { shellCommandPrefix: [] }]) {
    settings = malformed;
    notifications.length = 0;
    await command.handler("", ctx);
    assert.equal(customCalls, 0, JSON.stringify(malformed));
    assert.match(notifications.at(-1) ?? "", /shell settings|shellPath|shellCommandPrefix|default shell/i);
  }
  settings = { shellPath: join(tmpdir(), `pi-zg-ui-missing-shell-${process.pid}`) };
  notifications.length = 0;
  customCalls = 0;
  await command.handler("", ctx);
  assert.equal(customCalls, 0);
  assert.match(notifications.at(-1) ?? "", /denied|trust|coverage|shell/i);

  const home = await mkdtemp(join(tmpdir(), "pi-zg-ui-shell-home-"));
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  try {
    settings = { shellPath: "~/bin/custom-shell" };
    let captured: { shellPath?: string; commandPrefix?: string } | undefined;
    let normalizedCommand: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> } | undefined;
    const normalizedPi = {
      getSettings: () => settings,
      registerCommand(name: string, definition: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
        if (name === "zg") normalizedCommand = definition;
      },
    } as unknown as ExtensionAPI;
    registerSettings(normalizedPi, {
      async resolveProject(_cwd, trust) {
        await trust.coversPath("/probe");
        throw new Error("probe complete");
      },
      async probeShellCoverage(shell) {
        captured = { ...shell };
        return true;
      },
    });
    assert.ok(normalizedCommand);
    notifications.length = 0;
    customCalls = 0;
    await normalizedCommand.handler("", ctx);
    assert.deepEqual(captured, { shellPath: join(home, "bin/custom-shell") });
    assert.equal(customCalls, 0);
    assert.match(notifications.at(-1) ?? "", /probe complete/i);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(home, { recursive: true, force: true });
  }
});

test("stored project and global preferences save independently of effective change and rebuild cost", async () => {
  await withFixture(async ({ project, deps }) => {
    const settingsPath = join(agentDir, "pi-zvec-grep", "settings.json");
    const makePanel = (initialSection: SettingsSection, settings: Settings, levels: Awaited<ReturnType<typeof loadSettingsLevels>>) =>
      new SettingsPanel({
        project,
        settings,
        levels,
        usage: formatFakeUsage({ projectRoot: project.root }),
        deps,
        theme: new FakeTheme() as never,
        tui: makeTui(24) as never,
        done: () => {},
        initialSection,
        shellSettings: {},
      });

    await saveSettings(project, "project", { graph: true });
    const masked = makePanel("Index", await loadSettings(project), await loadSettingsLevels(project));
    masked.handleInput("\r");
    assert.equal(masked.snapshot.mode, "options");
    for (let count = 0; count < 4; count += 1) masked.handleInput("\x1b[B");
    masked.handleInput("\r");
    await masked.flush();
    assert.equal(masked.snapshot.mode, "rows");
    assert.equal(masked.snapshot.pendingRebuild, false);
    let saved = JSON.parse(await readFile(settingsPath, "utf8")) as {
      global?: { graph?: boolean };
      projects: Record<string, { graph?: boolean }>;
    };
    assert.equal(saved.projects[project.root]!.graph, true);
    assert.equal(saved.global?.graph, false);

    await saveSettings(project, "project", { graph: null });
    await saveSettings(project, "global", { graph: true });
    const pinPanel = makePanel("Index", await loadSettings(project), await loadSettingsLevels(project));
    pinPanel.handleInput("\r");
    for (let count = 0; count < 3; count += 1) pinPanel.handleInput("\x1b[A");
    pinPanel.handleInput("\r");
    await pinPanel.flush();
    assert.equal(pinPanel.snapshot.mode, "rows");
    assert.equal(pinPanel.snapshot.pendingRebuild, false);
    saved = JSON.parse(await readFile(settingsPath, "utf8")) as typeof saved;
    assert.equal(saved.projects[project.root]!.graph, true);
    assert.equal(saved.global?.graph, true);

    const resetPanel = makePanel("Index", await loadSettings(project), await loadSettingsLevels(project));
    resetPanel.handleInput("\r");
    resetPanel.handleInput("\x1b[A");
    resetPanel.handleInput("\r");
    await resetPanel.flush();
    assert.equal(resetPanel.snapshot.mode, "rows");
    assert.equal(resetPanel.snapshot.pendingRebuild, false);
    saved = JSON.parse(await readFile(settingsPath, "utf8")) as typeof saved;
    assert.equal(Object.prototype.hasOwnProperty.call(saved.projects[project.root]!, "graph"), false);

    await saveSettings(project, "project", { graph: true });
    const sameBefore = await readFile(settingsPath, "utf8");
    const samePanel = makePanel("Index", await loadSettings(project), await loadSettingsLevels(project));
    samePanel.handleInput("\r");
    samePanel.handleInput("\r");
    await samePanel.flush();
    assert.equal(samePanel.snapshot.mode, "rows");
    assert.match(samePanel.snapshot.message, /no (effective )?change|unchanged/i);
    assert.equal(await readFile(settingsPath, "utf8"), sameBefore);

    await saveSettings(project, "project", { embeddingModel: "local/all-minilm-l6-v2" });
    const modelPanel = makePanel("Models", await loadSettings(project), await loadSettingsLevels(project));
    modelPanel.handleInput("\r");
    for (let count = 0; count < 13; count += 1) modelPanel.handleInput("\x1b[B");
    modelPanel.handleInput("\r");
    await modelPanel.flush();
    assert.equal(modelPanel.snapshot.mode, "rows");
    assert.equal(modelPanel.snapshot.pendingRebuild, false);
    const savedModel = JSON.parse(await readFile(settingsPath, "utf8")) as {
      global?: { embeddingModel?: string };
      projects: Record<string, { embeddingModel?: string }>;
    };
    assert.equal(savedModel.projects[project.root]!.embeddingModel, "local/all-minilm-l6-v2");
    assert.equal(savedModel.global?.embeddingModel, "local/all-minilm-l6-v2");
  });
});

test("pending model, graph and native scan changes are visible after panel reopen and clear once applied without idle work", async () => {
  await withFixture(async ({ root, project, deps }) => {
    await saveSettings(project, "project", {
      graph: true,
      embeddingModel: "local/all-minilm-l6-v2",
    });
    const expectedScan = {
      globs: [],
      includedFormats: [],
      excludedFormats: [],
      includeHidden: false,
      followSymlinks: false,
      maxDepth: null,
      maxFileSizeBytes: null,
      useDefaultIgnores: true,
      ignoreFiles: [],
      nestedGit: true,
    };
    const expectedScanIdentity = createHash("sha256").update(JSON.stringify(expectedScan)).digest("hex");
    const matchingState: IndexState = {
      kind: "compatible-local",
      model: "local/all-minilm-l6-v2",
      graph: true,
      scanIdentity: expectedScanIdentity,
      scan: expectedScan,
      storageGeneration: "11111111-1111-4111-8111-111111111111",
      manifestRevision: "1".repeat(64),
    };
    const staleState: IndexState = {
      kind: "compatible-local",
      model: "local/other-model",
      graph: false,
      scanIdentity: "stale",
      scan: { ...expectedScan, nestedGit: false },
      storageGeneration: "22222222-2222-4222-8222-222222222222",
      manifestRevision: "2".repeat(64),
    };
    let state: IndexState = staleState;
    let ensureIndexCalls = 0;
    let createEngineCalls = 0;
    let command: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> } | undefined;
    const fakePi = {
      getSettings: () => ({}),
      registerCommand(name: string, definition: { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }) {
        if (name === "zg") command = definition;
      },
    } as unknown as ExtensionAPI;
    registerSettings(fakePi, {
      ...deps,
      resolveProject: async () => project,
      probeShellCoverage: async () => true,
      inspectIndex: async () => state,
      createEngine() {
        createEngineCalls += 1;
        throw new Error("panel open must not create an engine");
      },
      async ensureIndex() {
        ensureIndexCalls += 1;
        throw new Error("panel open must not build an index");
      },
      storageUsage: async () => formatFakeUsage({ projectRoot: root }),
    });
    assert.ok(command);
    let component: SettingsPanel | undefined;
    const makeCtx = (): ExtensionCommandContext =>
      ({
        mode: "tui",
        hasUI: true,
        cwd: root,
        isProjectTrusted: () => true,
        ui: {
          notify() {},
          custom(
            factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: unknown) => void) => unknown,
          ) {
            return new Promise((resolve) => {
              component = factory(makeTui(), new FakeTheme(), undefined, (value) => resolve(value)) as SettingsPanel;
            });
          },
        },
      }) as unknown as ExtensionCommandContext;

    const pendingHandler = command.handler("", makeCtx());
    await waitFor(() => component !== undefined);
    const pendingSnapshot = component!.snapshot as SettingsPanel["snapshot"] & { pendingChanges?: readonly string[] };
    assert.equal(pendingSnapshot.pendingRebuild, true);
    assert.equal(pendingSnapshot.pendingChanges?.length, 3);
    const pendingText = textOf(component!.render(100));
    assert.match(pendingText, /Pending rebuild/i);
    assert.match(pendingText, /graph/i);
    assert.match(pendingText, /model/i);
    assert.match(pendingText, /native scan/i);
    assert.equal(ensureIndexCalls, 0);
    assert.equal(createEngineCalls, 0);
    component!.handleInput("\x1b");
    await pendingHandler;

    state = matchingState;
    component = undefined;
    const clearedHandler = command.handler("", makeCtx());
    await waitFor(() => component !== undefined);
    const clearedSnapshot = component!.snapshot as SettingsPanel["snapshot"] & { pendingChanges?: readonly string[] };
    assert.equal(clearedSnapshot.pendingRebuild, false);
    assert.equal(clearedSnapshot.pendingChanges?.length, 0);
    assert.doesNotMatch(textOf(component!.render(100)), /Pending rebuild/i);
    assert.equal(ensureIndexCalls, 0);
    assert.equal(createEngineCalls, 0);
    component!.handleInput("\x1b");
    await clearedHandler;
  });
});

test("human-only index refresh and rebuild show progress, support cancellation and surface safe errors", async () => {
  await withFixture(async ({ root, project, settings, levels, deps }) => {
    const ensureCalls: {
      mode: string;
      signal: AbortSignal;
      progress: (line: string) => void;
      settings: Settings;
      scope: Scope;
      engine: unknown;
    }[] = [];
    let createEngineCalls = 0;
    let implementation:
      | ((
          engine: Engine,
          settings: Settings,
          scope: Scope,
          mode: string,
          signal: AbortSignal,
          progress: (line: string) => void,
        ) => Promise<Generation>)
      | undefined;
    const actionDeps = {
      ...deps,
      createEngine() {
        createEngineCalls += 1;
        return {
          async run() {
            return { exitCode: 0, output: "", stderr: "", truncated: false };
          },
        } as Engine;
      },
      async ensureIndex(
        engine: Engine,
        _project: Project,
        currentSettings: Settings,
        scope: Scope,
        mode: string,
        signal: AbortSignal,
        progress: (line: string) => void,
      ): Promise<Generation> {
        ensureCalls.push({ mode, signal, progress, settings: currentSettings, scope, engine });
        if (implementation) return await implementation(engine, currentSettings, scope, mode, signal, progress);
        return {
          root: project.root,
          model: currentSettings.embeddingModel ?? "local/potion-code-16m-v2",
          graph: currentSettings.graph,
          scopeFingerprint: scope.fingerprint,
          scanIdentity: "a".repeat(64),
          storageGeneration: "33333333-3333-4333-8333-333333333333",
          manifestRevision: "3".repeat(64),
        };
      },
    };
    const panel = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps: actionDeps as never,
      theme: new FakeTheme() as never,
      tui: makeTui(24) as never,
      done: () => {},
      initialSection: "Performance",
      shellSettings: {},
      initialPendingChanges: ["graph off"],
    });
    assert.equal(panel.snapshot.pendingRebuild, true);
    panel.handleInput("\x1b[B");
    assert.equal(panel.snapshot.rowIndex, 1);
    assert.equal(panel.snapshot.focus, "rows");
    implementation = (_engine, _settings, _scope, _mode, signal, progress) =>
      new Promise((_resolve, reject) => {
        progress("Building workspace index for first use (graph enabled)");
        signal.addEventListener("abort", () => reject(new EngineCancelledError()), { once: true });
      });
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "index-progress");
    await waitFor(() => ensureCalls.length === 1);
    let rendered = textOf(panel.render(100));
    assert.match(rendered, /Refreshing workspace index/i);
    assert.match(rendered, /Building workspace index for first use/i);
    panel.handleInput("\x1b");
    await panel.flush();
    assert.equal(ensureCalls[0]!.mode, "refresh");
    assert.equal(ensureCalls[0]!.signal.aborted, true);
    assert.equal(panel.snapshot.mode, "rows");
    assert.match(panel.snapshot.message, /cancel/i);

    panel.handleInput("\x1b[B");
    assert.equal(panel.snapshot.rowIndex, 2);
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "confirm-index");
    panel.handleInput("\x1b");
    assert.equal(panel.snapshot.mode, "rows");
    assert.equal(ensureCalls.length, 1);
    implementation = async (_engine, currentSettings, scope, _mode, _signal, progress) => {
      progress("Rebuilding workspace index to apply native scan/model/graph settings; coverage will change");
      return {
        root: project.root,
        model: currentSettings.embeddingModel ?? "local/potion-code-16m-v2",
        graph: currentSettings.graph,
        scopeFingerprint: scope.fingerprint,
        scanIdentity: "a".repeat(64),
        storageGeneration: "44444444-4444-4444-8444-444444444444",
        manifestRevision: "4".repeat(64),
      };
    };
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "confirm-index");
    panel.handleInput("\r");
    await panel.flush();
    assert.equal(ensureCalls.length, 2);
    assert.equal(ensureCalls[1]!.mode, "rebuild");
    assert.equal(panel.snapshot.mode, "rows");
    assert.match(panel.snapshot.message, /rebuilt/i);
    assert.equal(panel.snapshot.pendingRebuild, false);

    implementation = async () => {
      throw new IndexBuildError("Workspace index update failed");
    };
    panel.handleInput("\x1b[A");
    panel.handleInput("\r");
    await panel.flush();
    assert.equal(panel.snapshot.mode, "rows");
    assert.match(panel.snapshot.error, /index update failed/i);
    assert.equal(createEngineCalls, 3);
    assert.equal(ensureCalls[2]!.mode, "refresh");
  });
});

test("Performance Warm mode toggle defaults off, discloses memory/idle timeout, and saves without rebuild warning", async () => {
  await withFixture(async ({ root, project, settings, levels, deps }) => {
    const settingsPath = join(agentDir, "pi-zvec-grep", "settings.json");
    const panel = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps,
      theme: new FakeTheme() as never,
      tui: makeTui(24) as never,
      done: () => {},
      initialSection: "Performance",
      shellSettings: {},
    });
    const initialRender = textOf(panel.render(120));
    assert.match(initialRender, /Warm mode/i);
    assert.match(initialRender, /off \(default\)/i);
    assert.match(initialRender, /360–508 MiB|5m idle/i);

    panel.handleInput("\x1b[A");
    assert.equal(panel.snapshot.rowIndex, 0);
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "options");
    panel.handleInput("\x1b[B");
    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    await panel.flush();
    assert.equal(panel.snapshot.mode, "rows");
    assert.equal(panel.snapshot.pendingRebuild, false);
    const savedOn = JSON.parse(await readFile(settingsPath, "utf8")) as {
      projects: Record<string, { warmMode?: boolean }>;
    };
    assert.equal(savedOn.projects[project.root]!.warmMode, true);
    assert.match(textOf(panel.render(120)), /on \(project\)/i);
  });
});

test("search defaults edit project and global values without rebuild warnings and keep explicit requests in control", async () => {
  await withFixture(async ({ root, project, settings, levels, deps }) => {
    const settingsPath = join(agentDir, "pi-zvec-grep", "settings.json");
    const panel = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps,
      theme: new FakeTheme() as never,
      tui: makeTui(24) as never,
      done: () => {},
      initialSection: "Search",
      shellSettings: {},
    });
    panel.handleInput("\x1b[A");
    assert.equal(panel.snapshot.rowIndex, 0);
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "options");
    assert.match(textOf(panel.render(100)), /Global: 3 results/);
    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    await panel.flush();
    assert.equal(panel.snapshot.mode, "rows");
    assert.equal(panel.snapshot.pendingRebuild, false);
    let saved = JSON.parse(await readFile(settingsPath, "utf8")) as {
      projects: Record<string, { defaultLimit?: number; defaultPreview?: string }>;
    };
    assert.equal(saved.projects[project.root]!.defaultLimit, 3);
    assert.match(textOf(panel.render(100)), /limit 3 · project · explicit requests win/i);

    panel.handleInput("\x1b[B");
    assert.equal(panel.snapshot.rowIndex, 1);
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "options");
    assert.match(textOf(panel.render(100)), /Global: short/);
    panel.handleInput("\x1b[B");
    panel.handleInput("\x1b[B");
    panel.handleInput("\r");
    await panel.flush();
    assert.equal(panel.snapshot.mode, "rows");
    assert.equal(panel.snapshot.pendingRebuild, false);
    saved = JSON.parse(await readFile(settingsPath, "utf8")) as typeof saved;
    assert.equal(saved.projects[project.root]!.defaultPreview, "short");
    assert.match(textOf(panel.render(100)), /short · project · explicit requests win/i);
  });
});

test("global warm-mode disable stops all roots even when current project overrides warmMode true", async () => {
  await withFixture(async ({ root, project, deps }) => {
    const { defaultWarmManager } = await import("../src/warm.ts");
    await saveSettings(project, "global", { warmMode: true });
    await saveSettings(project, "project", { warmMode: true });
    const settings = await loadSettings(project);
    const levels = await loadSettingsLevels(project);

    const disableCalls: (string | undefined)[] = [];
    const origDisable = defaultWarmManager.disable.bind(defaultWarmManager);
    defaultWarmManager.disable = async (targetRoot?: string): Promise<void> => {
      disableCalls.push(targetRoot);
    };
    try {
      const panel = new SettingsPanel({
        project,
        settings,
        levels,
        usage: formatFakeUsage({ projectRoot: root }),
        deps,
        theme: new FakeTheme() as never,
        tui: makeTui(24) as never,
        done: () => {},
        initialSection: "Performance",
        shellSettings: {},
      });
      panel.handleInput("\x1b[A");
      assert.equal(panel.snapshot.rowIndex, 0);
      panel.handleInput("\r");
      assert.equal(panel.snapshot.mode, "options");
      // Option 2 is initially selected (Project: On). Option 4 is Global: Off.
      panel.handleInput("\x1b[B");
      panel.handleInput("\x1b[B");
      panel.handleInput("\r");
      await panel.flush();
      assert.equal(panel.snapshot.mode, "rows");
      assert.deepEqual(disableCalls, [undefined], "global warm-mode disable must disable all roots");

      // Also verify Global: Default (off) (option 3) triggers global disable.
      await saveSettings(project, "global", { warmMode: true });
      panel.handleInput("\r");
      panel.handleInput("\x1b[B");
      panel.handleInput("\r");
      await panel.flush();
      assert.deepEqual(disableCalls, [undefined, undefined]);
    } finally {
      defaultWarmManager.disable = origDisable;
    }
  });
});

test("Models menu does not pre-select Global: Auto for a saved custom local model and cleanup copy omits removed scope artifacts", async () => {
  await withFixture(async ({ root, project, deps }) => {
    await saveSettings(project, "global", { embeddingModel: "local/custom-external-model" });
    const settings = await loadSettings(project);
    const levels = await loadSettingsLevels(project);
    const panel = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps,
      theme: new FakeTheme() as never,
      tui: makeTui(24) as never,
      done: () => {},
      initialSection: "Models",
      shellSettings: {},
    });
    panel.handleInput("\x1b[A");
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "options");
    const renderedOptions = textOf(panel.render(120));
    assert.match(renderedOptions, /› Inherit \(use global\/default\)/);
    assert.doesNotMatch(renderedOptions, /› Global: Auto \(default\)/);

    // Confirm Enter on Inherit does NOT wipe the saved global custom model.
    panel.handleInput("\r");
    await panel.flush();
    assert.equal((await loadSettings(project)).embeddingModel, "local/custom-external-model");

    // Verify Storage cleanup confirmation copy does not mention removed scope artifacts.
    const storagePanel = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps,
      theme: new FakeTheme() as never,
      tui: makeTui(24) as never,
      done: () => {},
      initialSection: "Storage",
      shellSettings: {},
    });
    storagePanel.handleInput("\x1b[B");
    storagePanel.handleInput("\x1b[B");
    assert.equal(storagePanel.snapshot.rowIndex, 2);
    storagePanel.handleInput("\r");
    assert.equal(storagePanel.snapshot.mode, "confirm-cleanup");
    const confirmText = textOf(storagePanel.render(120));
    assert.match(confirmText, /pi-zg lock artifacts are kept/i);
    assert.doesNotMatch(confirmText, /scope artifacts/i);
  });
});

test("a repeated y while a confirmed cleanup is still running cannot queue a second cleanup", async () => {
  await withFixture(async ({ root, project, settings, levels, deps, cleanupCalls }) => {
    let releaseCleanup!: () => void;
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    let cleanupStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      cleanupStarted = resolve;
    });
    let cleanupInvocations = 0;
    const gatedDeps = {
      ...deps,
      async cleanup(
        cleanupProject: Project,
        target: Parameters<typeof deps.cleanup>[1],
        confirmed: boolean,
        expectedTargetPath?: string,
      ) {
        cleanupInvocations += 1;
        cleanupStarted();
        await cleanupGate;
        await deps.cleanup(cleanupProject, target, confirmed, expectedTargetPath);
      },
    };

    const panel = new SettingsPanel({
      project,
      settings,
      levels,
      usage: formatFakeUsage({ projectRoot: root }),
      deps: gatedDeps,
      theme: new FakeTheme() as never,
      tui: makeTui(24) as never,
      done: () => {},
      initialSection: "Storage",
      shellSettings: {},
    });
    panel.handleInput("\x1b[B");
    panel.handleInput("\x1b[B");
    assert.equal(panel.snapshot.rowIndex, 2);
    panel.handleInput("\r");
    assert.equal(panel.snapshot.mode, "confirm-cleanup");

    panel.handleInput("y");
    await started;
    assert.equal(
      panel.snapshot.mode,
      "rows",
      "confirmation must be consumed synchronously, before the asynchronous cleanup finishes",
    );
    panel.handleInput("y");
    panel.handleInput("y");
    releaseCleanup();
    await panel.flush();

    assert.equal(cleanupInvocations, 1, "a second y must never enqueue a redundant cleanup");
    assert.equal(cleanupCalls.length, 1);
    assert.equal(cleanupCalls[0]!.target, "project-index");
    assert.equal(cleanupCalls[0]!.confirmed, true);
  });
});
