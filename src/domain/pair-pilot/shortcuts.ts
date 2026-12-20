/**
 * Pair Pilot's keyboard shortcuts: every action of the main view has a key,
 * so the tile can be driven by keyboard alone. Matched on the physical key
 * (`code`), since Option changes `key` on macOS. The player keys are
 * Option+key; the rest are Shift+Option+letter, so the app's own Option+letter
 * keys still work in the tile. The defaults avoid Option+E, N, U, I and `
 * (accent dead keys), Option+1 (¡) and Shift+Option+/ (¿). The user can rebind any
 * action in the Shortcuts pane; only the overrides are saved, globally.
 */

export type ShortcutId =
  | "playPause"
  | "slower"
  | "faster"
  | "normalSpeed"
  | "restartEdit"
  | "nextEdit"
  | "live"
  | "prevChange"
  | "nextChange"
  | "wheel"
  | "openFile"
  | "find"
  | "followFile"
  | "followScroll"
  | "marks"
  | "baseline"
  | "mute"
  | "paneChanges"
  | "paneChat"
  | "paneTools"
  | "paneSettings"
  | "paneShortcuts"
  | "paneBoards"
  | "openExplorer"
  | "removeChip"
  | "focusAsk"
  | "focusEditor";

export interface KeyCombo {
  code: string;
  alt?: boolean;
  shift?: boolean;
  meta?: boolean;
  ctrl?: boolean;
}

export type Keymap = Record<ShortcutId, KeyCombo | null>;
export type ShortcutOverrides = Partial<Record<ShortcutId, KeyCombo | null>>;

export interface ShortcutDef {
  id: ShortcutId;
  label: string;
  group: "Player" | "Editor" | "Panes" | "Ask";
  /** A player action: while the navigator drives, the key stays the editor's. */
  playback?: boolean;
  /** Held down, it repeats (the change jumps); other held keys are swallowed. */
  repeats?: boolean;
}

export const SHORTCUTS: readonly ShortcutDef[] = [
  { id: "playPause", label: "Play / pause", group: "Player", playback: true },
  { id: "slower", label: "Slower", group: "Player", playback: true },
  { id: "faster", label: "Faster", group: "Player", playback: true },
  { id: "normalSpeed", label: "Back to 1× (the voice plays only at 1×)", group: "Player", playback: true },
  { id: "restartEdit", label: "Start of this edit (twice: the previous)", group: "Player", playback: true },
  { id: "nextEdit", label: "Next edit", group: "Player", playback: true },
  { id: "live", label: "Go live", group: "Player", playback: true },
  { id: "mute", label: "Mute / unmute the voice", group: "Player" },
  { id: "wheel", label: "Take the wheel / take it now / hand back", group: "Editor" },
  { id: "openFile", label: "Open the file explorer", group: "Editor" },
  { id: "find", label: "Find in file", group: "Editor" },
  { id: "followFile", label: "Follow file", group: "Editor" },
  { id: "followScroll", label: "Follow scroll", group: "Editor" },
  { id: "marks", label: "Change marks: next view", group: "Editor" },
  { id: "baseline", label: "Changes since: next baseline", group: "Editor" },
  { id: "prevChange", label: "Previous change", group: "Editor", playback: true, repeats: true },
  { id: "nextChange", label: "Next change", group: "Editor", playback: true, repeats: true },
  { id: "openExplorer", label: "Open in Repo Explorer", group: "Editor" },
  { id: "focusEditor", label: "Focus the editor", group: "Editor" },
  { id: "paneChanges", label: "Changes pane", group: "Panes" },
  { id: "paneChat", label: "Chat pane", group: "Panes" },
  { id: "paneTools", label: "Tools pane", group: "Panes" },
  { id: "paneSettings", label: "Settings pane", group: "Panes" },
  { id: "paneShortcuts", label: "Shortcuts pane", group: "Panes" },
  { id: "paneBoards", label: "Boards pane", group: "Panes" },
  { id: "focusAsk", label: "Focus the ask box", group: "Ask" },
  { id: "removeChip", label: "Remove the last selection chip", group: "Ask" },
];

const IDS = new Set<string>(SHORTCUTS.map((s) => s.id));
const DEF = new Map(SHORTCUTS.map((s) => [s.id, s]));

const opt = (code: string): KeyCombo => ({ code, alt: true });
/** Shift+Option: the app's own Option+letter keys (add a tile, expand, close) keep working in the tile. */
const sopt = (code: string): KeyCombo => ({ code, alt: true, shift: true });

export function defaultKeymap(mac: boolean): Keymap {
  return {
    playPause: opt("Space"),
    slower: opt("Minus"),
    faster: opt("Equal"),
    normalSpeed: opt("Digit0"),
    restartEdit: opt("ArrowLeft"),
    nextEdit: opt("ArrowRight"),
    live: opt("KeyL"),
    prevChange: opt("ArrowUp"),
    nextChange: opt("ArrowDown"),
    wheel: opt("KeyH"),
    openFile: mac ? { code: "KeyP", meta: true } : { code: "KeyP", ctrl: true },
    find: mac ? { code: "KeyF", meta: true } : { code: "KeyF", ctrl: true },
    followFile: sopt("KeyF"),
    followScroll: sopt("KeyS"),
    marks: sopt("KeyM"),
    baseline: sopt("KeyB"),
    mute: sopt("KeyV"),
    paneChanges: sopt("KeyD"),
    paneChat: sopt("KeyT"),
    paneTools: sopt("KeyR"),
    paneSettings: opt("Comma"),
    paneShortcuts: opt("Slash"),
    paneBoards: sopt("KeyG"),
    openExplorer: sopt("KeyO"),
    removeChip: sopt("KeyK"),
    focusAsk: sopt("KeyA"),
    focusEditor: sopt("KeyW"),
  };
}

const same = (a: KeyCombo, b: KeyCombo) => a.code === b.code && !!a.alt === !!b.alt && !!a.shift === !!b.shift && !!a.meta === !!b.meta && !!a.ctrl === !!b.ctrl;

/** Binds `id` to `combo` (null unbinds); any other action on that combo loses it. */
export function rebind(map: Keymap, id: ShortcutId, combo: KeyCombo | null): Keymap {
  const next = { ...map };
  if (combo) {
    for (const k of Object.keys(next) as ShortcutId[]) {
      const c = next[k];
      if (k !== id && c && same(c, combo)) next[k] = null;
    }
  }
  next[id] = combo ? { ...combo } : null;
  return next;
}

function isCombo(v: unknown): v is KeyCombo {
  if (!v || typeof v !== "object") return false;
  const c = v as Record<string, unknown>;
  if (typeof c.code !== "string" || c.code.length === 0) return false;
  return ["alt", "shift", "meta", "ctrl"].every((m) => c[m] === undefined || typeof c[m] === "boolean");
}

function cleanCombo(c: KeyCombo): KeyCombo {
  const out: KeyCombo = { code: c.code };
  if (c.alt) out.alt = true;
  if (c.shift) out.shift = true;
  if (c.meta) out.meta = true;
  if (c.ctrl) out.ctrl = true;
  return out;
}

/** Only known actions, each a valid combo or null (unbound). */
export function sanitizeShortcutOverrides(raw: unknown): ShortcutOverrides {
  const out: ShortcutOverrides = {};
  if (!raw || typeof raw !== "object") return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!IDS.has(k)) continue;
    if (v === null) out[k as ShortcutId] = null;
    else if (isCombo(v)) out[k as ShortcutId] = cleanCombo(v);
  }
  return out;
}

/** The defaults with the saved overrides applied, in order (a later one wins a shared key). */
export function resolveKeymap(overrides: ShortcutOverrides | undefined, mac: boolean): Keymap {
  let map = defaultKeymap(mac);
  for (const [k, v] of Object.entries(sanitizeShortcutOverrides(overrides))) map = rebind(map, k as ShortcutId, v ?? null);
  return map;
}

/** What to save: only the actions that differ from the defaults. */
export function overridesOf(map: Keymap, mac: boolean): ShortcutOverrides {
  const defaults = defaultKeymap(mac);
  const out: ShortcutOverrides = {};
  for (const s of SHORTCUTS) {
    const a = map[s.id];
    const d = defaults[s.id];
    if (a === null ? d !== null : d === null || !same(a, d)) out[s.id] = a;
  }
  return out;
}

export type KeyEventLike = { code: string; altKey: boolean; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; repeat?: boolean };

/** The action a key press triggers; "none" for a swallowed held key; null when it is no shortcut. */
export function matchShortcut(e: KeyEventLike, map: Keymap): ShortcutId | "none" | null {
  const pressed = { code: e.code, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, ctrl: e.ctrlKey };
  for (const s of SHORTCUTS) {
    const c = map[s.id];
    if (c && same(c, pressed)) return e.repeat && !s.repeats ? "none" : s.id;
  }
  return null;
}

/** A press as a combo to bind; null for a lone modifier, or a key without Option/⌘/Ctrl (it would steal typing) other than F1–F12. */
export function comboFromEvent(e: KeyEventLike): KeyCombo | null {
  if (/^(Alt|Shift|Meta|Control|OS)(Left|Right)?$/.test(e.code) || e.code === "") return null;
  if (!e.altKey && !e.metaKey && !e.ctrlKey && !/^F([1-9]|1[0-2])$/.test(e.code)) return null;
  return cleanCombo({ code: e.code, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey, ctrl: e.ctrlKey });
}

const KEY_NAMES: Record<string, string> = {
  Space: "Space",
  Minus: "-",
  Equal: "=",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backquote: "`",
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Enter: "Enter",
  Escape: "Esc",
  Backspace: "⌫",
  Tab: "Tab",
};

function keyName(code: string): string {
  if (KEY_NAMES[code]) return KEY_NAMES[code]!;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  return code;
}

/** "⌥F", "⌘P", "⇧⌥,"; off macOS "Alt+F", "Ctrl+P". */
export function comboLabel(c: KeyCombo, mac: boolean): string {
  const key = keyName(c.code);
  if (mac) return `${c.ctrl ? "⌃" : ""}${c.shift ? "⇧" : ""}${c.alt ? "⌥" : ""}${c.meta ? "⌘" : ""}${key}`;
  const mods = [c.ctrl && "Ctrl", c.meta && "Win", c.alt && "Alt", c.shift && "Shift"].filter(Boolean);
  return [...mods, key].join("+");
}

/** A button's tooltip with its current key: "Follow file (⌥F)". */
export function shortcutHint(text: string, id: ShortcutId, map: Keymap, mac: boolean): string {
  const c = map[id];
  return c ? `${text} (${comboLabel(c, mac)})` : text;
}

export function shortcutDef(id: ShortcutId): ShortcutDef {
  return DEF.get(id)!;
}
