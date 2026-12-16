/**
 * App-level user settings (single-user desktop).
 *
 * Persisted in the SQLite settings table via the Tauri `get_setting`/
 * `set_setting` commands so they survive localStorage wipes and are ready
 * for multi-window / cross-process consumers (e.g. workstreams-mcp).
 * A small in-memory cache + synchronous getter is kept so existing
 * callsites that read settings during render don't need to be async.
 *
 * Currently exposes:
 *  - `terminalScrollSpeed`: multiplier for wheel-driven terminal scroll. 1.0
 *    is the legacy speed (1 line per 120px wheel tick). 0.5 halves it.
 *    Clamped to [0.1, 5].
 *  - `textFontSize`: Monaco code editor font size (raw source/text files).
 *  - `markdownFontSize`: MarkdownView rendered body font size.
 *  - `terminalFontSize`: xterm cell-grid font size.
 *
 * Three legacy settings are silently dropped on first hydrate:
 *  - `mermaidFontSize` (in-diagram font feature was removed).
 *  - The old localStorage blob `ws.app-settings.v1` is migrated into SQLite
 *    once, then ignored on subsequent loads.
 */

import { invoke } from "@tauri-apps/api/core";
import type { Project } from "./types";
import type { PairDefaults } from "./pair-pilot/types";

const LEGACY_STORAGE_KEY = "ws.app-settings.v1";

const SQL_KEYS = {
  terminalScrollSpeed: "app.terminal_scroll_speed",
  textFontSize: "app.font.text",
  markdownFontSize: "app.font.markdown",
  terminalFontSize: "app.font.terminal",
  copilotCommand: "app.copilot_command",
  disableWebglRenderer: "app.disable_webgl_renderer",
  devlogDirectory: "app.devlog_directory",
  diagramImageModel: "diagram.imageModel",
} as const;

export interface AppSettings {
  terminalScrollSpeed: number;
  textFontSize: number;
  markdownFontSize: number;
  terminalFontSize: number;
  /** Command line spawned for new Copilot session tiles. Whitespace-split
   * by the Rust backend into program + args; `--resume=<id>` is appended
   * automatically for resumed sessions. Default is the internal Microsoft
   * `agency copilot --yolo` wrapper; can be set to plain `copilot --yolo`
   * (or any compatible CLI) for external users. */
  copilotCommand: string;
  /** When true, terminal/Copilot tiles skip the xterm WebGL (GPU) renderer and
   * use the DOM renderer only. Escape hatch for GPU context-loss "black
   * terminal" issues — the DOM renderer is slower but never goes black. */
  disableWebglRenderer: boolean;
  /**
   * Folder the generated devlog pages are written to (e.g. the user's wiki
   * `devlog/fy2027`). Empty means unset: the export refuses to run rather than
   * guessing, because a wrong path would scatter generated pages somewhere the
   * user never looks -- or next to unrelated notes.
   */
  devlogDirectory: string;
  /** The model of the relay turn that runs a Diagram Prompt image (ADR 048),
   * added as `--model` unless the Copilot command already sets one. */
  diagramImageModel: string;
}

export const DEFAULT_SETTINGS: AppSettings = {
  terminalScrollSpeed: 0.5,
  textFontSize: 12,
  markdownFontSize: 12,
  terminalFontSize: 12,
  copilotCommand: "agency copilot --yolo",
  // Default to the DOM renderer. The xterm WebGL renderer can go black on GPU
  // context loss (see webgl-renderer.ts); defaulting off trades some render
  // speed for reliability. Users can opt back into GPU rendering in Settings.
  disableWebglRenderer: true,
  devlogDirectory: "",
  diagramImageModel: "gpt-6-luna",
};

export const SCROLL_SPEED_MIN = 0.1;
export const SCROLL_SPEED_MAX = 5;
// Unified font-size range shared by code editor, markdown body, and
// terminal cell grid so the three sliders feel consistent.
export const FONT_SIZE_MIN = 8;
export const FONT_SIZE_MAX = 24;
export const TEXT_FONT_SIZE_MIN = FONT_SIZE_MIN;
export const TEXT_FONT_SIZE_MAX = FONT_SIZE_MAX;
export const MARKDOWN_FONT_SIZE_MIN = FONT_SIZE_MIN;
export const MARKDOWN_FONT_SIZE_MAX = FONT_SIZE_MAX;
export const TERMINAL_FONT_SIZE_MIN = FONT_SIZE_MIN;
export const TERMINAL_FONT_SIZE_MAX = FONT_SIZE_MAX;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function clampFontSize(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.round(clamp(value, min, max));
}

/**
 * Coerces a raw partial settings object (possibly from JSON / DB strings /
 * untrusted input) into a fully-populated, in-range AppSettings.
 */
export function sanitize(raw: Partial<AppSettings> | null | undefined): AppSettings {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_SETTINGS };
  const speed =
    typeof raw.terminalScrollSpeed === "number" && Number.isFinite(raw.terminalScrollSpeed)
      ? clamp(raw.terminalScrollSpeed, SCROLL_SPEED_MIN, SCROLL_SPEED_MAX)
      : DEFAULT_SETTINGS.terminalScrollSpeed;
  return {
    terminalScrollSpeed: speed,
    textFontSize: clampFontSize(
      raw.textFontSize,
      TEXT_FONT_SIZE_MIN,
      TEXT_FONT_SIZE_MAX,
      DEFAULT_SETTINGS.textFontSize,
    ),
    markdownFontSize: clampFontSize(
      raw.markdownFontSize,
      MARKDOWN_FONT_SIZE_MIN,
      MARKDOWN_FONT_SIZE_MAX,
      DEFAULT_SETTINGS.markdownFontSize,
    ),
    terminalFontSize: clampFontSize(
      raw.terminalFontSize,
      TERMINAL_FONT_SIZE_MIN,
      TERMINAL_FONT_SIZE_MAX,
      DEFAULT_SETTINGS.terminalFontSize,
    ),
    copilotCommand:
      typeof raw.copilotCommand === "string" && raw.copilotCommand.trim().length > 0
        ? raw.copilotCommand.trim()
        : DEFAULT_SETTINGS.copilotCommand,
    disableWebglRenderer:
      typeof raw.disableWebglRenderer === "boolean"
        ? raw.disableWebglRenderer
        : DEFAULT_SETTINGS.disableWebglRenderer,
    devlogDirectory:
      typeof raw.devlogDirectory === "string" ? raw.devlogDirectory.trim() : DEFAULT_SETTINGS.devlogDirectory,
    diagramImageModel:
      typeof raw.diagramImageModel === "string" && raw.diagramImageModel.trim().length > 0
        ? raw.diagramImageModel.trim()
        : DEFAULT_SETTINGS.diagramImageModel,
  };
}

type Listener = (s: AppSettings) => void;
const listeners = new Set<Listener>();

let cached: AppSettings = { ...DEFAULT_SETTINGS };
let hydrated = false;

function parseNumber(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

async function readSqlSettings(): Promise<Partial<AppSettings>> {
  const entries: Partial<AppSettings> = {};
  const numberKeys: Array<keyof typeof SQL_KEYS> = [
    "terminalScrollSpeed",
    "textFontSize",
    "markdownFontSize",
    "terminalFontSize",
  ];
  const tasks: Promise<void>[] = numberKeys.map(async (k) => {
    try {
      const raw = await invoke<string | null>("get_setting", { key: SQL_KEYS[k] });
      const n = parseNumber(raw);
      if (n !== undefined) (entries as Record<string, number>)[k] = n;
    } catch {
      /* ignore missing key / not on tauri */
    }
  });
  // String-typed: copilotCommand.
  tasks.push((async () => {
    try {
      const raw = await invoke<string | null>("get_setting", { key: SQL_KEYS.copilotCommand });
      if (typeof raw === "string" && raw.trim().length > 0) {
        entries.copilotCommand = raw;
      }
    } catch { /* ignore */ }
  })());
  // String-typed: devlogDirectory.
  tasks.push((async () => {
    try {
      const raw = await invoke<string | null>("get_setting", { key: SQL_KEYS.devlogDirectory });
      if (typeof raw === "string" && raw.trim().length > 0) entries.devlogDirectory = raw;
    } catch { /* ignore */ }
  })());
  // String-typed: diagramImageModel.
  tasks.push((async () => {
    try {
      const raw = await invoke<string | null>("get_setting", { key: SQL_KEYS.diagramImageModel });
      if (typeof raw === "string" && raw.trim().length > 0) entries.diagramImageModel = raw;
    } catch { /* ignore */ }
  })());
  // Boolean-typed: disableWebglRenderer ("1"/"0").
  tasks.push((async () => {
    try {
      const raw = await invoke<string | null>("get_setting", { key: SQL_KEYS.disableWebglRenderer });
      if (raw === "1" || raw === "0") entries.disableWebglRenderer = raw === "1";
    } catch { /* ignore */ }
  })());
  await Promise.all(tasks);
  return entries;
}

async function writeSqlSetting(key: keyof typeof SQL_KEYS, value: number | string | boolean): Promise<void> {
  try {
    const serialized = typeof value === "boolean" ? (value ? "1" : "0") : String(value);
    await invoke("set_setting", { key: SQL_KEYS[key], value: serialized });
  } catch {
    /* ignore */
  }
}

/**
 * Reads the legacy localStorage blob (`ws.app-settings.v1`) if it still
 * exists and folds any usable values into the result. The blob is removed
 * unconditionally so it never re-runs. The defunct `mermaidFontSize` key
 * is silently dropped.
 */
function consumeLegacyLocalStorage(): Partial<AppSettings> {
  const out: Partial<AppSettings> = {};
  try {
    const raw = globalThis.localStorage?.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return out;
    const parsed = JSON.parse(raw) as Partial<AppSettings> & { mermaidFontSize?: unknown };
    if (typeof parsed?.terminalScrollSpeed === "number") {
      out.terminalScrollSpeed = parsed.terminalScrollSpeed;
    }
    // intentionally ignore mermaidFontSize (feature removed)
  } catch {
    /* ignore */
  } finally {
    try {
      globalThis.localStorage?.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      /* ignore */
    }
  }
  return out;
}

/**
 * Hydrate the in-memory cache from SQLite + legacy localStorage. Safe to
 * call multiple times — only the first call hits the DB. App.tsx awaits
 * this on mount so the first render of subscriber components reads real
 * values instead of bare defaults.
 *
 * If a legacy localStorage value was found AND no SQL row existed for
 * `terminalScrollSpeed`, the legacy value is written into SQLite so the
 * migration only happens once.
 */
export async function hydrateAppSettings(): Promise<AppSettings> {
  if (hydrated) return cached;
  const legacy = consumeLegacyLocalStorage();
  const sql = await readSqlSettings();
  await hydratePairDefaults();
  const merged = sanitize({ ...DEFAULT_SETTINGS, ...legacy, ...sql });
  cached = merged;
  hydrated = true;
  // If legacy supplied a scroll speed AND SQL did not, persist it so we
  // never have to read localStorage again.
  if (legacy.terminalScrollSpeed !== undefined && sql.terminalScrollSpeed === undefined) {
    void writeSqlSetting("terminalScrollSpeed", merged.terminalScrollSpeed);
  }
  for (const l of listeners) {
    try {
      l(merged);
    } catch {
      /* ignore */
    }
  }
  return merged;
}

export function getAppSettings(): AppSettings {
  return cached;
}

/**
 * Resolve the effective Copilot command for a spawn: the workstream's project
 * override if set, otherwise the global `copilotCommand` setting.
 *
 * "Repo" == Project. A project's `copilot_command` (trimmed, non-empty) wins;
 * a null/blank override — or a null project (standalone workstream) — inherits
 * the global command. Resolved at spawn time, so changing a project's command
 * takes effect on the next session spawn/restart.
 */
export function resolveCopilotCommand(project: Project | null | undefined): string {
  const override = project?.copilot_command?.trim();
  return override && override.length > 0 ? override : getAppSettings().copilotCommand;
}

/**
 * Mutates a subset of settings, returns the new sanitized snapshot, and
 * write-throughs to SQLite asynchronously. Subscribers are notified
 * synchronously so the UI repaints immediately even if the DB write is
 * still in flight.
 */
export function setAppSettings(next: Partial<AppSettings>): AppSettings {
  const merged = sanitize({ ...cached, ...next });
  // Detect which keys changed so we only write what's needed.
  const changed: Array<keyof typeof SQL_KEYS> = [];
  if (merged.terminalScrollSpeed !== cached.terminalScrollSpeed) changed.push("terminalScrollSpeed");
  if (merged.textFontSize !== cached.textFontSize) changed.push("textFontSize");
  if (merged.markdownFontSize !== cached.markdownFontSize) changed.push("markdownFontSize");
  if (merged.terminalFontSize !== cached.terminalFontSize) changed.push("terminalFontSize");
  if (merged.copilotCommand !== cached.copilotCommand) changed.push("copilotCommand");
  if (merged.disableWebglRenderer !== cached.disableWebglRenderer) changed.push("disableWebglRenderer");
  if (merged.devlogDirectory !== cached.devlogDirectory) changed.push("devlogDirectory");
  if (merged.diagramImageModel !== cached.diagramImageModel) changed.push("diagramImageModel");
  cached = merged;
  for (const k of changed) {
    const v: number | string | boolean =
      k === "terminalScrollSpeed" ? merged.terminalScrollSpeed
      : k === "textFontSize" ? merged.textFontSize
      : k === "markdownFontSize" ? merged.markdownFontSize
      : k === "terminalFontSize" ? merged.terminalFontSize
      : k === "disableWebglRenderer" ? merged.disableWebglRenderer
      : k === "devlogDirectory" ? merged.devlogDirectory
      : k === "diagramImageModel" ? merged.diagramImageModel
      : merged.copilotCommand;
    void writeSqlSetting(k, v);
  }
  for (const l of listeners) {
    try {
      l(merged);
    } catch {
      /* ignore */
    }
  }
  return merged;
}

/**
 * Reset every setting to its default. Persists each change individually
 * so the SQLite rows reflect the reset (rather than just falling back).
 */
export function resetAppSettings(): AppSettings {
  return setAppSettings(DEFAULT_SETTINGS);
}

export function subscribeAppSettings(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// ---- Pair Pilot settings, global for every tile (user-requested) ----

/** One JSON row in the settings table; also cached in localStorage where there is no Tauri (dev, E2E). */
const PAIR_KEY = "pair.defaults";
const PAIR_LOCAL_KEY = "ws.pair-defaults";
let pairDefaults: PairDefaults | null = null;
const pairListeners = new Set<(d: PairDefaults) => void>();

const PAIR_FIELDS: Record<keyof PairDefaults, (v: unknown) => boolean> = {
  model: (v) => typeof v === "string" && v.trim().length > 0,
  voice: (v) => v === null || (typeof v === "string" && v.length > 0),
  rate: (v) => typeof v === "number" && Number.isFinite(v),
  muted: (v) => typeof v === "boolean",
  speed: (v) => typeof v === "number" && Number.isFinite(v),
  playSpeed: (v) => typeof v === "number" && Number.isFinite(v),
  pauseMs: (v) => typeof v === "number" && Number.isFinite(v),
  narrateFirst: (v) => typeof v === "boolean",
  followFile: (v) => typeof v === "boolean",
  followScroll: (v) => typeof v === "boolean",
  marks: (v) => v === "marks" || v === "inline" || v === "off",
  baseline: (v) => v === "session" || v === "message" || v === "edit",
  pane: (v) => v === null || v === "changes" || v === "chat" || v === "tools" || v === "settings",
};

/** Only the known Pair Pilot settings, each of the right type. */
export function sanitizePairDefaults(raw: unknown): PairDefaults {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, ok] of Object.entries(PAIR_FIELDS)) {
    const v = (raw as Record<string, unknown>)[k];
    if (v !== undefined && ok(v)) out[k] = v;
  }
  return out as PairDefaults;
}

/** The Pair Pilot settings every tile uses; null until any was saved. */
export function getPairDefaults(): PairDefaults | null {
  return pairDefaults;
}

/** Saves the given Pair Pilot settings for every tile; notifies (and writes) only when something changed. */
export function setPairDefaults(next: Partial<PairDefaults>): void {
  const merged = sanitizePairDefaults({ ...(pairDefaults ?? {}), ...next });
  const json = JSON.stringify(merged);
  if (pairDefaults !== null && json === JSON.stringify(pairDefaults)) return;
  pairDefaults = merged;
  try {
    globalThis.localStorage?.setItem(PAIR_LOCAL_KEY, json);
  } catch {
    /* ignore */
  }
  void invoke("set_setting", { key: PAIR_KEY, value: json }).catch(() => {});
  for (const l of pairListeners) {
    try {
      l(merged);
    } catch {
      /* ignore */
    }
  }
}

export function subscribePairDefaults(listener: (d: PairDefaults) => void): () => void {
  pairListeners.add(listener);
  return () => {
    pairListeners.delete(listener);
  };
}

async function hydratePairDefaults(): Promise<void> {
  let raw: string | null = null;
  try {
    raw = await invoke<string | null>("get_setting", { key: PAIR_KEY });
  } catch {
    /* not on Tauri */
  }
  if (raw === null) {
    try {
      raw = globalThis.localStorage?.getItem(PAIR_LOCAL_KEY) ?? null;
    } catch {
      /* ignore */
    }
  }
  if (raw === null) return;
  try {
    pairDefaults = sanitizePairDefaults(JSON.parse(raw));
  } catch {
    /* a broken row is ignored */
  }
}

/** Test-only: clear cache + hydration so the next get reads fresh. */
export function _resetAppSettingsCacheForTests(): void {
  cached = { ...DEFAULT_SETTINGS };
  hydrated = false;
  listeners.clear();
  pairDefaults = null;
  pairListeners.clear();
}

// Expose a tiny debug bridge so CDP/E2E probes can set settings directly
// without driving the UI (avoids slider-dragging flakiness). Single-user
// desktop app — no security impact.
if (typeof globalThis !== "undefined") {
  (globalThis as unknown as { __wsAppSettings?: unknown }).__wsAppSettings = {
    get: getAppSettings,
    set: setAppSettings,
    reset: resetAppSettings,
    hydrate: hydrateAppSettings,
  };
}

/**
 * Convert a wheel `deltaY` plus the current scroll speed into an integer
 * number of lines to scroll. Always returns at least 1 so a small tick is
 * not lost.
 *
 * Note: prefer `createWheelLineAccumulator` for actual wheel handlers — the
 * floor-to-1 here is what made the scroll-speed setting feel like a no-op
 * for precision touchpad / smooth-wheel events (where individual deltaY
 * values are small and the floor swallowed the speed multiplier entirely).
 */
export function wheelDeltaToLines(deltaY: number, scrollSpeed: number): number {
  const baseLines = Math.abs(deltaY) / 120;
  const scaled = baseLines * scrollSpeed;
  return Math.max(1, Math.round(scaled));
}

/**
 * Stateful wheel-to-lines converter. Accumulates fractional lines across
 * events so that low scroll speeds produce noticeably slower scrolling on
 * precision touchpads and smooth-wheel devices (where each event has a
 * small deltaY).
 *
 * Returns a function that takes a (signed) `deltaY` and returns the (signed)
 * integer number of lines to scroll on this event. Direction changes reset
 * the pending fractional accumulator so a flip doesn't get swallowed by
 * partial credit in the opposite direction.
 */
export function createWheelLineAccumulator(
  getSpeed: () => number,
): (deltaY: number) => number {
  let pending = 0; // signed, in lines
  return (deltaY: number) => {
    if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
    const speed = getSpeed();
    const baseLines = deltaY / 120;
    const scaled = baseLines * speed;
    if (pending !== 0 && Math.sign(scaled) !== Math.sign(pending)) {
      pending = 0;
    }
    pending += scaled;
    if (Math.abs(pending) < 1) return 0;
    const lines = Math.trunc(pending);
    pending -= lines;
    return lines;
  };
}
