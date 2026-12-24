import { realpathSync } from "node:fs";
import { DynamicBorder, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type KeybindingsManager,
  type TUI,
} from "@earendil-works/pi-tui";
import { resolveProject, type Project, type TrustEvidence } from "./project.ts";
import { compileScope, type Scope } from "./scope.ts";
import {
  loadSettings,
  loadSettingsLevels,
  saveSettings,
  type Settings,
  type SettingsLevels,
  type SettingsPatch,
} from "./settings.ts";
import {
  cleanup as cleanupStorage,
  storageUsage as storageUsageStorage,
  type CleanupTarget,
  type Usage,
} from "./storage.ts";
import {
  probeShellCoverage,
  shellSettingsFor,
  type ShellSettings,
} from "./tool.ts";
import {
  EngineCancelledError,
  EngineError,
  createLocalShell,
  makeEngine,
  resolvePackagedBinary,
  type Engine,
} from "./engine.ts";
import { inspect, type IndexState } from "./inspect.ts";
import { ensureIndex, pendingIndexChanges, type Generation, type IndexMode } from "./indexer.ts";
import { DEFAULT_RESULT_LIMIT, sanitizeText } from "./results.ts";
import { defaultWarmManager } from "./warm.ts";

export type SettingsSection = "Search" | "Index" | "Models" | "Performance" | "Storage";
export const SECTIONS: readonly SettingsSection[] = ["Search", "Index", "Models", "Performance", "Storage"];

export const LOCAL_EMBEDDING_MODELS = [
  "local/all-minilm-l6-v2",
  "local/bekko-256-int8",
  "local/bge-small-en-v1.5",
  "local/embeddinggemma-300m",
  "local/gte-modernbert-base",
  "local/jina-embeddings-v2-base-code",
  "local/multilingual-e5-small",
  "local/nomic-embed-text-v1.5",
  "local/potion-code-16m-v2",
  "local/potion-multilingual-128m",
  "local/potion-retrieval-32m",
  "local/qwen3-embedding-0.6b",
] as const;

export interface SettingsUiDependencies {
  resolveProject(cwd: string, trust: TrustEvidence): Promise<Project>;
  loadSettings(project: Project): Promise<Settings>;
  loadSettingsLevels(project: Project): Promise<SettingsLevels>;
  saveSettings(
    project: Project,
    level: "project" | "global",
    patch: SettingsPatch,
  ): Promise<void>;
  compileScope(root: string): Promise<Scope>;
  storageUsage(project: Project): Promise<Usage>;
  cleanup(
    project: Project,
    target: CleanupTarget,
    confirmed: boolean,
    expectedTargetPath?: string,
  ): Promise<void>;
  probeShellCoverage(shellSettings: ShellSettings, root: string, signal: AbortSignal): Promise<boolean>;
  createEngine(shellSettings: ShellSettings): Engine;
  ensureIndex(
    engine: Engine,
    project: Project,
    settings: Settings,
    scope: Scope,
    mode: IndexMode,
    signal: AbortSignal,
    progress: (line: string) => void,
  ): Promise<Generation>;
  inspectIndex(project: Project, scope: Scope): Promise<IndexState>;
}

type PanelMode =
  | "rows"
  | "options"
  | "confirm-rebuild"
  | "confirm-index"
  | "index-progress"
  | "confirm-cleanup";

export interface SettingsPanelSnapshot {
  readonly activeSection: SettingsSection;
  readonly focus: "tabs" | "rows";
  readonly rowIndex: number;
  readonly mode: PanelMode;
  readonly pendingRebuild: boolean;
  readonly pendingChanges: readonly string[];
  readonly message: string;
  readonly error: string;
  readonly optionIndex: number;
}

export interface SettingsPanelOptions {
  readonly project: Project;
  readonly settings: Settings;
  readonly levels: SettingsLevels;
  readonly usage: Usage;
  readonly deps: Pick<
    SettingsUiDependencies,
    | "saveSettings"
    | "compileScope"
    | "storageUsage"
    | "cleanup"
    | "loadSettings"
    | "loadSettingsLevels"
    | "createEngine"
    | "ensureIndex"
  >;
  readonly theme: Theme;
  readonly tui: Pick<TUI, "requestRender"> & { readonly terminal?: { readonly rows: number } };
  readonly keybindings?: KeybindingsManager;
  readonly done: (result: void) => void;
  readonly initialSection?: SettingsSection;
  readonly shellSettings?: ShellSettings;
  readonly initialPendingChanges?: readonly string[];
}

interface PanelRow {
  readonly id: string;
  readonly label: string;
  readonly value: string;
  readonly kind: "info" | "editable" | "action" | "danger";
}

type SettingName = "graph" | "embeddingModel" | "defaultLimit" | "defaultPreview" | "warmMode";

interface MenuOption {
  readonly label: string;
  readonly level: "project" | "global";
  readonly patch: SettingsPatch;
  readonly setting: SettingName;
  readonly description: string;
}

interface PendingChange {
  readonly level: "project" | "global";
  readonly patch: SettingsPatch;
  readonly description: string;
  readonly pendingLabel?: string;
}

interface OptionDecision {
  readonly storedChanged: boolean;
  readonly effectiveChanged: boolean;
  readonly rebuildRequired: boolean;
  readonly pendingLabel?: string;
}

const LIMIT_CHOICES = [3, 4, 5] as const;
const PREVIEW_CHOICES = ["none", "short", "full"] as const;

function padRight(text: string, width: number): string {
  const pad = Math.max(0, width - visibleWidth(text));
  return `${text}${" ".repeat(pad)}`;
}

function wrapPlain(text: string, width: number): string[] {
  const safeWidth = Math.max(1, width);
  const lines: string[] = [];
  for (const rawLine of sanitizeText(text).split("\n")) {
    if (visibleWidth(rawLine) <= safeWidth) {
      lines.push(rawLine);
      continue;
    }
    let current = "";
    for (const token of rawLine.split(/(\s+)/)) {
      if (token.length === 0) continue;
      if (/^\s+$/.test(token)) {
        if (current.length === 0) continue;
        if (visibleWidth(current) + visibleWidth(token) <= safeWidth) current += token;
        else {
          lines.push(current.trimEnd());
          current = "";
        }
        continue;
      }
      if (visibleWidth(current) + visibleWidth(token) <= safeWidth) {
        current += token;
        continue;
      }
      if (current.trimEnd().length > 0) {
        lines.push(current.trimEnd());
        current = "";
      }
      for (const character of Array.from(token)) {
        if (visibleWidth(current) + visibleWidth(character) > safeWidth && current.length > 0) {
          lines.push(current);
          current = "";
        }
        current += character;
      }
    }
    if (current.trimEnd().length > 0) lines.push(current.trimEnd());
  }
  return lines.length > 0 ? lines : [""];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatBytes(bytes: number): string {
  return `${bytes} B`;
}

export class SettingsPanel {
  private readonly project: Project;
  private settings: Settings;
  private levels: SettingsLevels;
  private usage: Usage;
  private readonly deps: SettingsPanelOptions["deps"];
  private theme: Theme;
  private readonly tui: SettingsPanelOptions["tui"];
  private readonly keybindings: KeybindingsManager | undefined;
  private readonly done: (result: void) => void;
  private readonly topBorder: DynamicBorder;
  private readonly bottomBorder: DynamicBorder;
  private activeIndex = 0;
  private focus: "tabs" | "rows" = "tabs";
  private rowIndex = 0;
  private mode: PanelMode = "rows";
  private optionIndex = 0;
  private options: MenuOption[] = [];
  private optionsTitle = "";
  private pendingChange: PendingChange | undefined;
  private pendingCleanup: CleanupTarget | undefined;
  private pendingCleanupPath: string | undefined;
  private pendingRebuild = false;
  private pendingChanges: string[] = [];
  private readonly shellSettings: ShellSettings | undefined;
  private pendingIndexAction: "refresh" | "rebuild" | undefined;
  private runningIndexMode: "refresh" | "rebuild" | undefined;
  private indexController: AbortController | undefined;
  private indexProgressLine = "";
  private message = "";
  private error = "";
  private pending: Promise<void> = Promise.resolve();

  constructor(options: SettingsPanelOptions) {
    this.project = options.project;
    this.settings = options.settings;
    this.levels = options.levels;
    this.usage = options.usage;
    this.deps = options.deps;
    this.theme = options.theme;
    this.tui = options.tui;
    this.keybindings = options.keybindings;
    this.done = options.done;
    this.shellSettings = options.shellSettings;
    this.pendingChanges = [...(options.initialPendingChanges ?? [])];
    this.pendingRebuild = this.pendingChanges.length > 0;
    const initialSection = options.initialSection ?? "Search";
    const index = SECTIONS.indexOf(initialSection);
    this.activeIndex = index >= 0 ? index : 0;
    this.topBorder = new DynamicBorder((text) => this.theme.fg("border", text));
    this.bottomBorder = new DynamicBorder((text) => this.theme.fg("border", text));
  }

  get snapshot(): SettingsPanelSnapshot {
    return {
      activeSection: SECTIONS[this.activeIndex]!,
      focus: this.focus,
      rowIndex: this.rowIndex,
      mode: this.mode,
      pendingRebuild: this.pendingRebuild,
      pendingChanges: [...this.pendingChanges],
      message: this.message,
      error: this.error,
      optionIndex: this.optionIndex,
    };
  }

  invalidate(): void {
    // Rendering is computed directly from state and the current theme.
  }

  setTheme(theme: Theme): void {
    this.theme = theme;
    this.refresh();
  }

  async flush(): Promise<void> {
    await this.pending;
  }

  private refresh(): void {
    this.tui.requestRender();
  }

  private enqueue(task: () => Promise<void>): void {
    const next = this.pending.then(task, task);
    this.pending = next.catch((error: unknown) => {
      this.error = errorMessage(error);
      this.refresh();
    });
  }

  private isSelectUp(data: string): boolean {
    return this.keybindings ? this.keybindings.matches(data, "tui.select.up") : matchesKey(data, "up");
  }

  private isSelectDown(data: string): boolean {
    return this.keybindings ? this.keybindings.matches(data, "tui.select.down") : matchesKey(data, "down");
  }

  private isEnter(data: string): boolean {
    return this.keybindings ? this.keybindings.matches(data, "tui.select.confirm") : matchesKey(data, "enter");
  }

  private isEscape(data: string): boolean {
    return this.keybindings
      ? this.keybindings.matches(data, "tui.select.cancel")
      : matchesKey(data, "escape") || data === "\x1b";
  }

  private contentBudget(): number {
    const rows = this.tui.terminal?.rows ?? 24;
    return Math.max(1, Math.min(8, rows - 7));
  }

  handleInput(data: string): void {
    if (!data) return;
    this.message = "";
    this.error = "";

    if (this.mode === "options") {
      this.handleOptionsInput(data);
      return;
    }
    if (this.mode === "confirm-rebuild") {
      this.handleConfirmRebuildInput(data);
      return;
    }
    if (this.mode === "confirm-index") {
      this.handleConfirmIndexInput(data);
      return;
    }
    if (this.mode === "index-progress") {
      this.handleIndexProgressInput(data);
      return;
    }
    if (this.mode === "confirm-cleanup") {
      this.handleConfirmCleanupInput(data);
      return;
    }
    this.handleRowsInput(data);
  }

  private handleRowsInput(data: string): void {
    if (this.isEscape(data)) {
      this.done(undefined);
      return;
    }
    if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      const direction = matchesKey(data, "shift+tab") ? -1 : 1;
      this.activeIndex = (this.activeIndex + direction + SECTIONS.length) % SECTIONS.length;
      this.focus = "tabs";
      this.rowIndex = 0;
      this.refresh();
      return;
    }
    if (matchesKey(data, "right") || matchesKey(data, "left")) {
      const direction = matchesKey(data, "right") ? 1 : -1;
      this.activeIndex = (this.activeIndex + direction + SECTIONS.length) % SECTIONS.length;
      this.focus = "tabs";
      this.rowIndex = 0;
      this.refresh();
      return;
    }
    const rows = this.rowsForCurrentSection();
    if (this.isSelectUp(data) || this.isSelectDown(data)) {
      const direction = this.isSelectDown(data) ? 1 : -1;
      this.focus = "rows";
      this.rowIndex = Math.max(0, Math.min(rows.length - 1, this.rowIndex + direction));
      this.refresh();
      return;
    }
    if (this.isEnter(data)) {
      const row = rows[this.rowIndex];
      if (row) this.activateRow(row);
      return;
    }
    this.refresh();
  }

  private activateRow(row: PanelRow): void {
    if (row.id === "index-graph") {
      this.openGraphOptions();
      return;
    }
    if (row.id === "models-embedding") {
      this.openModelOptions();
      return;
    }
    if (row.id === "search-limit") {
      this.openLimitOptions();
      return;
    }
    if (row.id === "search-preview") {
      this.openPreviewOptions();
      return;
    }
    if (row.id === "perf-warm") {
      this.openWarmModeOptions();
      return;
    }
    if (row.id === "perf-refresh") {
      this.startIndexAction("refresh");
      return;
    }
    if (row.id === "perf-rebuild") {
      this.pendingIndexAction = "rebuild";
      this.mode = "confirm-index";
      this.refresh();
      return;
    }
    if (row.id === "storage-cleanup-index" || row.id === "storage-cleanup-cache") {
      const target: CleanupTarget = row.id === "storage-cleanup-index" ? "project-index" : "model-cache";
      const item = target === "project-index" ? this.usage.index : this.usage.modelCache;
      if (!item.removable || item.path.length === 0) {
        this.error = item.reason ?? "This storage target is not removable";
        this.refresh();
        return;
      }
      this.pendingCleanup = target;
      this.pendingCleanupPath = item.path;
      this.mode = "confirm-cleanup";
      this.refresh();
      return;
    }
    this.refresh();
  }

  private graphOrigin(): string {
    if (this.levels.project.graph !== undefined) {
      return `${this.levels.project.graph ? "on" : "off"} (project)`;
    }
    if (this.levels.global.graph !== undefined) {
      return `${this.levels.global.graph ? "on" : "off"} (global)`;
    }
    return `${this.settings.graph ? "on" : "off"} (default)`;
  }

  private modelOrigin(): string {
    if (this.levels.project.embeddingModel !== undefined) {
      return `${this.levels.project.embeddingModel} (project)`;
    }
    if (this.levels.global.embeddingModel !== undefined) {
      return `${this.levels.global.embeddingModel} (global)`;
    }
    return "auto (default)";
  }

  private warmModeOrigin(): string {
    if (this.levels.project.warmMode !== undefined) {
      return `${this.levels.project.warmMode ? "on" : "off"} (project)`;
    }
    if (this.levels.global.warmMode !== undefined) {
      return `${this.levels.global.warmMode ? "on" : "off"} (global)`;
    }
    return `${this.settings.warmMode ? "on" : "off"} (default)`;
  }

  private defaultOrigin(setting: "defaultLimit" | "defaultPreview"): string {
    if (this.levels.project[setting] !== undefined) return "project";
    if (this.levels.global[setting] !== undefined) return "global";
    return setting === "defaultLimit" ? `default (${DEFAULT_RESULT_LIMIT})` : "default (none)";
  }

  private rowsForCurrentSection(): PanelRow[] {
    switch (SECTIONS[this.activeIndex]) {
      case "Search":
        return [
          {
            id: "search-limit",
            label: "Default limit",
            value: `limit ${this.settings.defaultLimit} · ${this.defaultOrigin("defaultLimit")} · explicit requests win`,
            kind: "editable",
          },
          {
            id: "search-preview",
            label: "Default preview",
            value: `${this.settings.defaultPreview} · ${this.defaultOrigin("defaultPreview")} · explicit requests win`,
            kind: "editable",
          },
          { id: "search-exact", label: "Known exact targets", value: "ordinary grep/read first; zg exact for scoped lookup", kind: "info" },
          { id: "search-scope", label: "Scope", value: "native zg file selection within trusted project root; results are sanitized", kind: "info" },
        ];
      case "Index":
        return [
          { id: "index-graph", label: "Graph indexing", value: this.graphOrigin(), kind: "editable" },
          {
            id: "index-selection",
            label: "File selection",
            value:
              "native zg 0.3.1 defaults · nested repos & local info/exclude may be indexed; no extra secret guarantee; results may reach the Pi model provider",
            kind: "info",
          },
        ];
      case "Models":
        return [
          { id: "models-embedding", label: "Embedding model", value: this.modelOrigin(), kind: "editable" },
          {
            id: "models-privacy",
            label: "Privacy",
            value: "local embeddings only · no extra .env/key exclusion guarantee; results may reach the Pi model provider",
            kind: "info",
          },
        ];
      case "Performance":
        return [
          {
            id: "perf-warm",
            label: "Warm mode",
            value: `${this.warmModeOrigin()} · opt-in indexed server (~360–508 MiB active, 5m idle stop, direct fallback)`,
            kind: "editable",
          },
          { id: "perf-refresh", label: "Force refresh index", value: "Refresh current workspace index now · human action", kind: "editable" },
          { id: "perf-rebuild", label: "Rebuild index", value: "Deliberate rebuild · confirm before running", kind: "editable" },
          { id: "perf-index", label: "Indexing", value: "automatic on demand · graph on for new indexes · exact always direct", kind: "info" },
        ];
      case "Storage": {
        const index = this.usage.index;
        const cache = this.usage.modelCache;
        return [
          {
            id: "storage-index-usage",
            label: "Project index storage",
            value: `${formatBytes(index.bytes)} · ${index.files} files · ${index.ownership}${index.reason ? ` · ${index.reason}` : ""}`,
            kind: "info",
          },
          {
            id: "storage-cache-usage",
            label: "Shared model cache storage",
            value: `${formatBytes(cache.bytes)} · ${cache.files} files · ${cache.ownership}${cache.reason ? ` · ${cache.reason}` : ""}`,
            kind: "info",
          },
          {
            id: "storage-cleanup-index",
            label: "Clean up project index",
            value: index.removable ? "Delete retained index data · y to confirm" : index.reason ?? "Not removable",
            kind: index.removable ? "danger" : "info",
          },
          {
            id: "storage-cleanup-cache",
            label: "Clean up shared model cache",
            value: cache.removable
              ? "Shared across projects/sessions · y to confirm"
              : cache.reason ?? "Not removable",
            kind: cache.removable ? "danger" : "info",
          },
          {
            id: "storage-retention",
            label: "Retention",
            value: "No automatic eviction; only confirmed manual cleanup",
            kind: "info",
          },
        ];
      }
    }
    return [];
  }

  private openGraphOptions(): void {
    const options: MenuOption[] = [
      {
        label: "Inherit (use global/default)",
        level: "project",
        patch: { graph: null },
        setting: "graph",
        description: "Remove project graph override and inherit global/default",
      },
      {
        label: "Project: On",
        level: "project",
        patch: { graph: true },
        setting: "graph",
        description: "Enable graph indexing for this project",
      },
      {
        label: "Project: Off",
        level: "project",
        patch: { graph: false },
        setting: "graph",
        description: "Disable graph indexing for this project",
      },
      {
        label: "Global: Default (on)",
        level: "global",
        patch: { graph: null },
        setting: "graph",
        description: "Clear the global graph default (default is on)",
      },
      {
        label: "Global: On",
        level: "global",
        patch: { graph: true },
        setting: "graph",
        description: "Set graph indexing on globally",
      },
      {
        label: "Global: Off",
        level: "global",
        patch: { graph: false },
        setting: "graph",
        description: "Set graph indexing off globally",
      },
    ];
    this.options = options;
    this.optionsTitle = "Graph indexing";
    const projectIndex =
      this.levels.project.graph !== undefined ? (this.levels.project.graph ? 1 : 2) : -1;
    const globalIndex =
      this.levels.global.graph !== undefined ? (this.levels.global.graph ? 4 : 5) : -1;
    this.optionIndex = projectIndex > 0 ? projectIndex : globalIndex > 0 ? globalIndex : 0;
    this.mode = "options";
    this.refresh();
  }

  private openModelOptions(): void {
    const options: MenuOption[] = [
      {
        label: "Inherit (use global/default)",
        level: "project",
        patch: { embeddingModel: null },
        setting: "embeddingModel",
        description: "Remove project model override and inherit global/default",
      },
      ...LOCAL_EMBEDDING_MODELS.map((model): MenuOption => ({
        label: `Project: ${model}`,
        level: "project",
        patch: { embeddingModel: model },
        setting: "embeddingModel",
        description: `Use ${model} for this project`,
      })),
      {
        label: "Global: Auto (default)",
        level: "global",
        patch: { embeddingModel: null },
        setting: "embeddingModel",
        description: "Clear the global embedding model default",
      },
      ...LOCAL_EMBEDDING_MODELS.map((model): MenuOption => ({
        label: `Global: ${model}`,
        level: "global",
        patch: { embeddingModel: model },
        setting: "embeddingModel",
        description: `Set ${model} as the global default`,
      })),
    ];
    this.options = options;
    this.optionsTitle = "Embedding model";
    const projectChoice =
      this.levels.project.embeddingModel !== undefined
        ? LOCAL_EMBEDDING_MODELS.indexOf(this.levels.project.embeddingModel as (typeof LOCAL_EMBEDDING_MODELS)[number])
        : -1;
    const globalChoice =
      this.levels.global.embeddingModel !== undefined
        ? LOCAL_EMBEDDING_MODELS.indexOf(this.levels.global.embeddingModel as (typeof LOCAL_EMBEDDING_MODELS)[number])
        : -1;
    const projectIndex = projectChoice >= 0 ? 1 + projectChoice : -1;
    const globalIndex = globalChoice >= 0 ? 2 + LOCAL_EMBEDDING_MODELS.length + globalChoice : -1;
    this.optionIndex = projectIndex > 0 ? projectIndex : globalIndex > 0 ? globalIndex : 0;
    this.mode = "options";
    this.refresh();
  }

  private openLimitOptions(): void {
    const options: MenuOption[] = [
      {
        label: "Inherit (use global/default)",
        level: "project",
        patch: { defaultLimit: null },
        setting: "defaultLimit",
        description: "Remove project result limit override and inherit global/default",
      },
      ...LIMIT_CHOICES.map((value): MenuOption => ({
        label: `Project: ${value} results`,
        level: "project",
        patch: { defaultLimit: value },
        setting: "defaultLimit",
        description: `Default to ${value} results for this project`,
      })),
      {
        label: `Global: Default (${DEFAULT_RESULT_LIMIT})`,
        level: "global",
        patch: { defaultLimit: null },
        setting: "defaultLimit",
        description: "Clear the global result limit default",
      },
      ...LIMIT_CHOICES.map((value): MenuOption => ({
        label: `Global: ${value} results`,
        level: "global",
        patch: { defaultLimit: value },
        setting: "defaultLimit",
        description: `Default to ${value} results globally`,
      })),
    ];
    this.options = options;
    this.optionsTitle = "Default result limit";
    const projectChoice =
      this.levels.project.defaultLimit !== undefined
        ? LIMIT_CHOICES.indexOf(this.levels.project.defaultLimit as (typeof LIMIT_CHOICES)[number])
        : -1;
    const globalChoice =
      this.levels.global.defaultLimit !== undefined
        ? LIMIT_CHOICES.indexOf(this.levels.global.defaultLimit as (typeof LIMIT_CHOICES)[number])
        : -1;
    const projectIndex = projectChoice >= 0 ? 1 + projectChoice : -1;
    const globalIndex = globalChoice >= 0 ? 5 + globalChoice : -1;
    this.optionIndex = projectIndex > 0 ? projectIndex : globalIndex > 0 ? globalIndex : 0;
    this.mode = "options";
    this.refresh();
  }

  private openWarmModeOptions(): void {
    const options: MenuOption[] = [
      {
        label: "Inherit (use global/default off)",
        level: "project",
        patch: { warmMode: null },
        setting: "warmMode",
        description: "Remove project warm-mode override and inherit global/default (off)",
      },
      {
        label: "Project: Off (direct default)",
        level: "project",
        patch: { warmMode: false },
        setting: "warmMode",
        description: "Keep indexed reads direct for this project",
      },
      {
        label: "Project: On (~360–508 MiB active, 5m idle stop)",
        level: "project",
        patch: { warmMode: true },
        setting: "warmMode",
        description: "Enable opt-in warm indexed reads for this project (auto-stops after 5 minutes idle)",
      },
      {
        label: "Global: Default (off)",
        level: "global",
        patch: { warmMode: null },
        setting: "warmMode",
        description: "Clear the global warm-mode default (default is off)",
      },
      {
        label: "Global: Off",
        level: "global",
        patch: { warmMode: false },
        setting: "warmMode",
        description: "Disable warm indexed reads globally",
      },
      {
        label: "Global: On (~360–508 MiB active, 5m idle stop)",
        level: "global",
        patch: { warmMode: true },
        setting: "warmMode",
        description: "Enable opt-in warm indexed reads globally (auto-stops after 5 minutes idle)",
      },
    ];
    this.options = options;
    this.optionsTitle = "Warm mode (human-only, lazy start, 5m idle shutdown)";
    const projectIndex =
      this.levels.project.warmMode !== undefined ? (this.levels.project.warmMode ? 2 : 1) : -1;
    const globalIndex =
      this.levels.global.warmMode !== undefined ? (this.levels.global.warmMode ? 5 : 4) : -1;
    this.optionIndex = projectIndex > 0 ? projectIndex : globalIndex > 0 ? globalIndex : 0;
    this.mode = "options";
    this.refresh();
  }

  private openPreviewOptions(): void {
    const options: MenuOption[] = [
      {
        label: "Inherit (use global/default)",
        level: "project",
        patch: { defaultPreview: null },
        setting: "defaultPreview",
        description: "Remove project preview override and inherit global/default",
      },
      ...PREVIEW_CHOICES.map((value): MenuOption => ({
        label: `Project: ${value}`,
        level: "project",
        patch: { defaultPreview: value },
        setting: "defaultPreview",
        description: `Default to ${value} preview for this project`,
      })),
      {
        label: "Global: Default (none)",
        level: "global",
        patch: { defaultPreview: null },
        setting: "defaultPreview",
        description: "Clear the global preview default",
      },
      ...PREVIEW_CHOICES.map((value): MenuOption => ({
        label: `Global: ${value}`,
        level: "global",
        patch: { defaultPreview: value },
        setting: "defaultPreview",
        description: `Default to ${value} preview globally`,
      })),
    ];
    this.options = options;
    this.optionsTitle = "Default preview";
    const projectChoice =
      this.levels.project.defaultPreview !== undefined
        ? PREVIEW_CHOICES.indexOf(this.levels.project.defaultPreview as (typeof PREVIEW_CHOICES)[number])
        : -1;
    const globalChoice =
      this.levels.global.defaultPreview !== undefined
        ? PREVIEW_CHOICES.indexOf(this.levels.global.defaultPreview as (typeof PREVIEW_CHOICES)[number])
        : -1;
    const projectIndex = projectChoice >= 0 ? 1 + projectChoice : -1;
    const globalIndex = globalChoice >= 0 ? 5 + globalChoice : -1;
    this.optionIndex = projectIndex > 0 ? projectIndex : globalIndex > 0 ? globalIndex : 0;
    this.mode = "options";
    this.refresh();
  }

  private storedValue(level: "project" | "global", setting: SettingName): unknown {
    const values = level === "project" ? this.levels.project : this.levels.global;
    return values[setting];
  }

  private optionValue(option: MenuOption): unknown {
    const raw = (option.patch as Record<string, unknown>)[option.setting];
    return raw === null ? undefined : raw;
  }

  private effectiveValue(setting: SettingName, projectValue: unknown, globalValue: unknown): unknown {
    const resolved = projectValue !== undefined ? projectValue : globalValue;
    if (resolved !== undefined) return resolved;
    if (setting === "graph") return true;
    if (setting === "warmMode") return false;
    if (setting === "defaultLimit") return DEFAULT_RESULT_LIMIT;
    if (setting === "defaultPreview") return "none";
    return undefined;
  }

  private evaluateOption(option: MenuOption): OptionDecision {
    const storedBefore = this.storedValue(option.level, option.setting);
    const storedAfter = this.optionValue(option);
    const storedChanged = storedBefore !== storedAfter;
    const projectAfter =
      option.level === "project" ? storedAfter : this.levels.project[option.setting];
    const globalAfter =
      option.level === "global" ? storedAfter : this.levels.global[option.setting];
    const effectiveBefore = (this.settings as unknown as Record<string, unknown>)[option.setting];
    const effectiveAfter = this.effectiveValue(option.setting, projectAfter, globalAfter);
    const effectiveChanged = effectiveAfter !== effectiveBefore;
    const rebuildRequired =
      option.setting === "graph"
        ? effectiveChanged
        : option.setting === "embeddingModel"
          ? effectiveAfter !== undefined && effectiveChanged
          : false;
    let pendingLabel: string | undefined;
    if (rebuildRequired) {
      if (option.setting === "graph") pendingLabel = `graph ${effectiveAfter ? "on" : "off"}`;
      else if (option.setting === "embeddingModel") pendingLabel = `model ${String(effectiveAfter)}`;
    }
    return {
      storedChanged,
      effectiveChanged,
      rebuildRequired,
      ...(pendingLabel !== undefined ? { pendingLabel } : {}),
    };
  }

  private markPending(label: string | undefined): void {
    this.pendingRebuild = true;
    if (label !== undefined && !this.pendingChanges.includes(label)) {
      this.pendingChanges = [...this.pendingChanges, label];
    }
  }

  private applyOption(option: MenuOption, decision: OptionDecision): void {
    this.mode = "rows";
    this.options = [];
    this.pendingChange = undefined;
    this.enqueue(async () => {
      try {
        await this.deps.saveSettings(this.project, option.level, option.patch);
        this.settings = await this.deps.loadSettings(this.project);
        this.levels = await this.deps.loadSettingsLevels(this.project);
        if (option.setting === "warmMode") {
          const globalDisabled =
            option.level === "global" &&
            (option.patch.warmMode === false || option.patch.warmMode === null);
          if (globalDisabled) {
            await defaultWarmManager.disable();
          } else if (!this.settings.warmMode) {
            await defaultWarmManager.disable(this.project.root);
          }
        }
        if (decision.rebuildRequired) {
          this.markPending(decision.pendingLabel);
          this.message = "Settings saved; rebuild is pending and applies at the next indexed request.";
        } else if (decision.effectiveChanged) {
          this.message = "Settings saved.";
        } else {
          this.message = "Preference saved; effective value unchanged.";
        }
      } catch (error) {
        this.error = errorMessage(error);
      }
      this.refresh();
    });
  }

  private handleOptionsInput(data: string): void {
    if (this.isEscape(data)) {
      this.mode = "rows";
      this.options = [];
      this.message = "Change cancelled; nothing saved.";
      this.refresh();
      return;
    }
    if (this.isSelectUp(data) || this.isSelectDown(data)) {
      const direction = this.isSelectDown(data) ? 1 : -1;
      this.optionIndex = Math.max(0, Math.min(this.options.length - 1, this.optionIndex + direction));
      this.refresh();
      return;
    }
    if (this.isEnter(data)) {
      const option = this.options[this.optionIndex];
      if (!option) return;
      const decision = this.evaluateOption(option);
      this.options = [];
      if (!decision.storedChanged) {
        this.mode = "rows";
        this.message = "No change; nothing saved.";
        this.refresh();
        return;
      }
      if (decision.rebuildRequired) {
        this.pendingChange = {
          level: option.level,
          patch: option.patch,
          description: option.description,
          ...(decision.pendingLabel !== undefined ? { pendingLabel: decision.pendingLabel } : {}),
        };
        this.mode = "confirm-rebuild";
        this.refresh();
        return;
      }
      this.applyOption(option, decision);
      return;
    }
    this.refresh();
  }

  private handleConfirmRebuildInput(data: string): void {
    if (this.isEscape(data)) {
      this.pendingChange = undefined;
      this.mode = "rows";
      this.message = "Change cancelled; nothing saved.";
      this.refresh();
      return;
    }
    if (!this.isEnter(data)) {
      this.refresh();
      return;
    }
    const pending = this.pendingChange;
    if (!pending) {
      this.mode = "rows";
      this.refresh();
      return;
    }
    this.pendingChange = undefined;
    this.mode = "rows";
    this.enqueue(async () => {
      try {
        await this.deps.saveSettings(this.project, pending.level, pending.patch);
        this.settings = await this.deps.loadSettings(this.project);
        this.levels = await this.deps.loadSettingsLevels(this.project);
        this.markPending(pending.pendingLabel);
        this.message = "Settings saved; rebuild is pending and applies at the next indexed request.";
      } catch (error) {
        this.error = errorMessage(error);
      }
      this.refresh();
    });
  }

  private startIndexAction(mode: "refresh" | "rebuild"): void {
    if (this.runningIndexMode) return;
    const controller = new AbortController();
    this.indexController = controller;
    this.runningIndexMode = mode;
    this.pendingIndexAction = undefined;
    this.indexProgressLine = "";
    this.mode = "index-progress";
    this.refresh();
    this.enqueue(async () => {
      try {
        if (!this.shellSettings) {
          throw new EngineError("Configured shell context is unavailable for index maintenance");
        }
        const settings = await this.deps.loadSettings(this.project);
        const scope = await this.deps.compileScope(this.project.root);
        const engine = this.deps.createEngine(this.shellSettings);
        await this.deps.ensureIndex(engine, this.project, settings, scope, mode, controller.signal, (line) => {
          this.indexProgressLine = sanitizeText(line);
          this.refresh();
        });
        if (controller.signal.aborted) throw new EngineCancelledError();
        this.settings = await this.deps.loadSettings(this.project);
        this.levels = await this.deps.loadSettingsLevels(this.project);
        this.pendingRebuild = false;
        this.pendingChanges = [];
        try {
          this.usage = await this.deps.storageUsage(this.project);
        } catch {
          // Keep the last known usage if the post-action size read fails.
        }
        this.message = mode === "rebuild" ? "Workspace index rebuilt." : "Workspace index refreshed.";
      } catch (error) {
        if (controller.signal.aborted || (error as { code?: unknown }).code === "ZG_CANCELLED") {
          this.message =
            mode === "rebuild"
              ? "Index rebuild cancelled; no partial result was published."
              : "Index refresh cancelled.";
        } else {
          this.error = sanitizeText(errorMessage(error));
        }
      } finally {
        this.indexController = undefined;
        this.runningIndexMode = undefined;
        this.indexProgressLine = "";
        this.mode = "rows";
        this.refresh();
      }
    });
  }

  private handleConfirmIndexInput(data: string): void {
    if (this.isEscape(data)) {
      this.pendingIndexAction = undefined;
      this.mode = "rows";
      this.message = "Index rebuild cancelled; nothing changed.";
      this.refresh();
      return;
    }
    if (!this.isEnter(data)) {
      this.refresh();
      return;
    }
    const action = this.pendingIndexAction;
    this.pendingIndexAction = undefined;
    if (!action) {
      this.mode = "rows";
      this.refresh();
      return;
    }
    this.startIndexAction(action);
  }

  private handleIndexProgressInput(data: string): void {
    if (this.isEscape(data)) {
      this.indexController?.abort();
      this.refresh();
      return;
    }
    this.refresh();
  }
  private handleConfirmCleanupInput(data: string): void {
    if (this.isEscape(data)) {
      this.pendingCleanup = undefined;
      this.pendingCleanupPath = undefined;
      this.mode = "rows";
      this.message = "Cleanup cancelled; nothing deleted.";
      this.refresh();
      return;
    }
    if (data !== "y" && data !== "Y") {
      this.refresh();
      return;
    }
    const target = this.pendingCleanup;
    const expectedTargetPath = this.pendingCleanupPath;
    if (!target || !expectedTargetPath) {
      this.pendingCleanup = undefined;
      this.pendingCleanupPath = undefined;
      this.mode = "rows";
      this.error = "Cleanup target is unavailable; nothing deleted.";
      this.refresh();
      return;
    }
    // Consume the confirmation and leave confirm mode synchronously: a repeated y while this asynchronous
    // cleanup is still running must not be able to enqueue a second cleanup of the same target.
    this.pendingCleanup = undefined;
    this.pendingCleanupPath = undefined;
    this.mode = "rows";
    this.enqueue(async () => {
      try {
        await this.deps.cleanup(this.project, target, true, expectedTargetPath);
        this.usage = await this.deps.storageUsage(this.project);
        this.pendingCleanup = undefined;
        this.pendingCleanupPath = undefined;
        this.mode = "rows";
        this.message = target === "project-index" ? "Project index cleaned." : "Shared model cache cleaned.";
      } catch (error) {
        this.pendingCleanup = undefined;
        this.pendingCleanupPath = undefined;
        this.mode = "rows";
        this.error = errorMessage(error);
      }
      this.refresh();
    });
  }

  private renderTabs(width: number): string {
    const active = SECTIONS[this.activeIndex]!;
    const plainParts = SECTIONS.map((section, index) => (index === this.activeIndex ? `[${section}]` : section));
    const fullPlain = plainParts.join(" | ");
    const activeToken = `[${active}]`;
    const styleActive = (token: string): string => {
      const colored = this.theme.fg("accent", token);
      return this.focus === "tabs" ? this.theme.bold(colored) : colored;
    };
    if (visibleWidth(fullPlain) <= width) {
      return SECTIONS.map((section, index) => {
        if (index === this.activeIndex) return styleActive(`[${section}]`);
        return section;
      }).join(" | ");
    }
    const compact = `${this.activeIndex > 0 ? "‹ " : ""}${activeToken}${this.activeIndex < SECTIONS.length - 1 ? " ›" : ""} ${this.activeIndex + 1}/${SECTIONS.length}`;
    if (visibleWidth(compact) <= width) return styleActive(compact);
    return styleActive(activeToken);
  }

  private windowItems<T>(items: readonly T[], selected: number, maxRows: number): { items: T[]; start: number } {
    if (items.length <= maxRows) return { items: [...items], start: 0 };
    const start = Math.max(0, Math.min(selected - Math.floor(maxRows / 2), items.length - maxRows));
    return { items: items.slice(start, start + maxRows), start };
  }

  private renderRowsMode(width: number, maxRows: number): string[] {
    const rows = this.rowsForCurrentSection();
    const selected = Math.max(0, Math.min(rows.length - 1, this.rowIndex));
    const { items } = this.windowItems(rows, selected, maxRows);
    const labelWidth = Math.min(26, Math.max(9, Math.floor(width * 0.4)));
    const lines: string[] = [];
    for (let offset = 0; offset < items.length; offset += 1) {
      const row = items[offset]!;
      const index = this.windowStart(rows.length, selected, maxRows) + offset;
      const isSelected = index === selected && this.focus === "rows";
      const prefix = index === selected ? "› " : "  ";
      const label = padRight(truncateToWidth(row.label, labelWidth), labelWidth);
      const plain = `${prefix}${label} ${row.value}`;
      if (isSelected) lines.push(this.theme.fg("accent", this.theme.bold(plain)));
      else if (index === selected) lines.push(this.theme.fg("accent", plain));
      else lines.push(plain);
    }
    return lines;
  }

  private windowStart(total: number, selected: number, maxRows: number): number {
    if (total <= maxRows) return 0;
    return Math.max(0, Math.min(selected - Math.floor(maxRows / 2), total - maxRows));
  }

  private renderModeContent(width: number, maxRows: number): string[] {
    if (this.mode === "rows") return this.renderRowsMode(width, maxRows);
    if (this.mode === "options") {
      const { items, start } = this.windowItems(this.options, this.optionIndex, maxRows);
      const lines = [this.theme.fg("accent", `Select ${this.optionsTitle}:`)];
      for (let offset = 0; offset < items.length; offset += 1) {
        const option = items[offset]!;
        const index = start + offset;
        const prefix = index === this.optionIndex ? "› " : "  ";
        const plain = `${prefix}${option.label}`;
        lines.push(index === this.optionIndex ? this.theme.fg("accent", this.theme.bold(plain)) : plain);
      }
      return lines.slice(0, Math.min(maxRows + 1, lines.length));
    }
    if (this.mode === "confirm-rebuild") {
      return [
        this.theme.fg("warning", "Rebuild required: changing graph/model scope requires an index rebuild at the next indexed request."),
        this.theme.fg("text", this.pendingChange?.description ?? ""),
        this.theme.fg("dim", "Coverage and results may change after rebuild."),
        this.theme.fg("dim", "Enter confirm save · Esc cancel"),
      ];
    }
    if (this.mode === "confirm-index") {
      const lines: string[] = [];
      for (const line of wrapPlain(
        "Rebuild workspace index now? Applies pending model/graph/scope settings; coverage may change.",
        width,
      )) {
        lines.push(this.theme.fg("warning", line));
      }
      lines.push(this.theme.fg("dim", "Enter confirm rebuild · Esc cancel"));
      return lines.slice(0, Math.max(maxRows, 4));
    }
    if (this.mode === "index-progress") {
      const title = this.runningIndexMode === "rebuild" ? "Rebuilding workspace index…" : "Refreshing workspace index…";
      const lines = [this.theme.fg("accent", title)];
      const progress = this.indexProgressLine.length > 0 ? this.indexProgressLine : "Waiting for workspace index work…";
      for (const line of wrapPlain(progress, width)) lines.push(this.theme.fg("text", line));
      lines.push(this.theme.fg("dim", "Esc cancel"));
      return lines.slice(0, Math.max(maxRows, 4));
    }
    const target = this.pendingCleanup;
    const warning =
      target === "project-index"
        ? "Delete retained project index data? pi-zg lock artifacts are kept."
        : "Delete shared local model cache? Other projects or sessions may share it and re-download models.";
    return [
      this.theme.fg("warning", warning),
      this.theme.fg("text", `Target: ${this.pendingCleanupPath ?? "(unavailable)"}`),
      this.theme.fg("dim", "No automatic eviction; deletion is manual only."),
      this.theme.fg("dim", "Press y to confirm · Esc cancel"),
    ];
  }

  render(width: number): string[] {
    const safeWidth = Math.max(1, width);
    const maxRows = this.contentBudget();
    const lines: string[] = [
      ...this.topBorder.render(safeWidth),
      this.renderTabs(safeWidth),
      ...this.renderModeContent(safeWidth, maxRows),
    ];
    if (this.pendingRebuild) {
      const details = this.pendingChanges.length > 0 ? ` (${this.pendingChanges.join(", ")})` : "";
      for (const line of wrapPlain(`Pending rebuild${details}: applies at the next indexed request.`, safeWidth)) {
        lines.push(this.theme.fg("warning", line));
      }
    }
    if (this.message) lines.push(this.theme.fg("success", this.message));
    if (this.error) lines.push(this.theme.fg("error", this.error));
    let help: string;
    if (this.mode === "rows") {
      help = "Tab/Shift+Tab sections · ←/→ · ↑/↓ rows · Enter select · Esc close";
    } else if (this.mode === "options") {
      help = "↑/↓ choose · Enter select · Esc cancel";
    } else if (this.mode === "confirm-rebuild") {
      help = "Enter confirm · Esc cancel";
    } else if (this.mode === "confirm-index") {
      help = "Enter confirm rebuild · Esc cancel";
    } else if (this.mode === "index-progress") {
      help = "Esc cancel";
    } else {
      help = "Press y to confirm · Esc cancel";
    }
    lines.push(this.theme.fg("dim", help));
    lines.push(...this.bottomBorder.render(safeWidth));
    return lines.map((line) => truncateToWidth(line, safeWidth));
  }
}

function createTrustEvidence(
  ctx: ExtensionContext,
  deps: SettingsUiDependencies,
  shellSettings: ShellSettings,
  signal: AbortSignal,
): TrustEvidence {
  let physicalCwd: string | undefined;
  try {
    physicalCwd = realpathSync(ctx.cwd);
  } catch {
    physicalCwd = undefined;
  }
  const trusted = ctx.isProjectTrusted() === true && physicalCwd !== undefined;
  const coverage = new Map<string, Promise<boolean>>();
  return {
    isTrusted(path) {
      return trusted && path === physicalCwd;
    },
    coversPath(path) {
      let pending = coverage.get(path);
      if (!pending) {
        pending = deps.probeShellCoverage(shellSettings, path, signal).catch(() => false);
        coverage.set(path, pending);
      }
      return pending;
    },
  };
}

function defaultDependencies(pi: ExtensionAPI): SettingsUiDependencies {
  return {
    resolveProject,
    loadSettings,
    loadSettingsLevels,
    saveSettings,
    compileScope,
    storageUsage(project) {
      return storageUsageStorage(project, shellSettingsFor(pi));
    },
    cleanup(project, target, confirmed, expectedTargetPath) {
      return cleanupStorage(project, target, confirmed, {
        ...(expectedTargetPath !== undefined ? { expectedTargetPath } : {}),
        context: shellSettingsFor(pi),
      });
    },
    probeShellCoverage,
    createEngine(shellSettings) {
      const shell = createLocalShell({
        ...(shellSettings.shellPath !== undefined ? { shellPath: shellSettings.shellPath } : {}),
        ...(shellSettings.commandPrefix !== undefined ? { commandPrefix: shellSettings.commandPrefix } : {}),
      });
      return makeEngine(shell, resolvePackagedBinary(), {
        warmManager: defaultWarmManager,
        warmMode: false,
      });
    },
    ensureIndex,
    inspectIndex(_project, scope) {
      const engine: Engine = {
        async run() {
          throw new EngineError("Read-only inspection must not execute zvec-grep");
        },
      };
      return inspect(engine, scope, new AbortController().signal);
    },
  };
}

export function registerSettings(pi: ExtensionAPI, overrides: Partial<SettingsUiDependencies> = {}): void {
  const deps: SettingsUiDependencies = { ...defaultDependencies(pi), ...overrides };
  pi.registerCommand("zg", {
    description: "Open zg settings and storage management",
    handler: async (_args: string, ctx) => {
      if (ctx.mode !== "tui" || !ctx.hasUI) {
        ctx.ui.notify("zg settings require interactive TUI mode", "info");
        return;
      }
      const signal = new AbortController().signal;
      try {
        const shellSettings = shellSettingsFor(pi);
        const trust = createTrustEvidence(ctx, deps, shellSettings, signal);
        const project = await deps.resolveProject(ctx.cwd, trust);
        const settings = await deps.loadSettings(project);
        const levels = await deps.loadSettingsLevels(project);
        const usage = await deps.storageUsage(project);
        let initialPendingChanges: string[] = [];
        try {
          const scope = await deps.compileScope(project.root);
          const state = await deps.inspectIndex(project, scope);
          initialPendingChanges = pendingIndexChanges(state, settings, scope);
        } catch {
          initialPendingChanges = [];
        }
        await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
          return new SettingsPanel({
            project,
            settings,
            levels,
            usage,
            deps,
            theme,
            tui,
            keybindings,
            done,
            shellSettings,
            initialPendingChanges,
          });
        });
      } catch (error) {
        ctx.ui.notify(`zg: ${errorMessage(error)}`, "error");
      }
    },
  });
}
