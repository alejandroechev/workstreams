import { describe, it, expect } from "vitest";
import {
  SHORTCUTS,
  comboFromEvent,
  comboLabel,
  defaultKeymap,
  matchShortcut,
  overridesOf,
  rebind,
  resolveKeymap,
  sanitizeShortcutOverrides,
  shortcutHint,
  type KeyEventLike,
} from "../shortcuts";

const ev = (code: string, over: Partial<KeyEventLike> = {}): KeyEventLike => ({ code, altKey: false, shiftKey: false, metaKey: false, ctrlKey: false, repeat: false, ...over });
const alt = (code: string, over: Partial<KeyEventLike> = {}) => ev(code, { altKey: true, ...over });
const salt = (code: string) => ev(code, { altKey: true, shiftKey: true });

describe("defaultKeymap", () => {
  it("binds every action, and no two to the same key", () => {
    const map = defaultKeymap(true);
    for (const s of SHORTCUTS) expect(map[s.id], s.id).not.toBeNull();
    const keys = Object.values(map).map((c) => comboLabel(c!, true));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("keeps the player keys and Open file as they were, Cmd+P on macOS and Ctrl+P elsewhere", () => {
    const map = defaultKeymap(true);
    expect(matchShortcut(alt("Space"), map)).toBe("playPause");
    expect(matchShortcut(alt("Minus"), map)).toBe("slower");
    expect(matchShortcut(alt("Equal"), map)).toBe("faster");
    expect(matchShortcut(alt("ArrowLeft"), map)).toBe("restartEdit");
    expect(matchShortcut(alt("ArrowRight"), map)).toBe("nextEdit");
    expect(matchShortcut(alt("KeyL"), map)).toBe("live");
    expect(matchShortcut(alt("ArrowUp"), map)).toBe("prevChange");
    expect(matchShortcut(alt("ArrowDown"), map)).toBe("nextChange");
    expect(matchShortcut(alt("KeyH"), map)).toBe("wheel");
    expect(matchShortcut(alt("Digit0"), map)).toBe("normalSpeed");
    expect(matchShortcut(ev("KeyP", { metaKey: true }), map)).toBe("openFile");
    expect(matchShortcut(ev("KeyP", { ctrlKey: true }), map)).toBeNull();
    expect(matchShortcut(ev("KeyP", { ctrlKey: true }), defaultKeymap(false))).toBe("openFile");
    expect(matchShortcut(ev("KeyF", { metaKey: true }), map)).toBe("find");
    expect(matchShortcut(ev("KeyF", { ctrlKey: true }), defaultKeymap(false))).toBe("find");
  });

  it("gives the rest of the main view a Shift+Option key (the app's Option+letters stay free), avoiding the accent, ¡ and ¿ keys", () => {
    const map = defaultKeymap(true);
    expect(matchShortcut(salt("KeyF"), map)).toBe("followFile");
    expect(matchShortcut(salt("KeyS"), map)).toBe("followScroll");
    expect(matchShortcut(salt("KeyM"), map)).toBe("marks");
    expect(matchShortcut(salt("KeyB"), map)).toBe("baseline");
    expect(matchShortcut(salt("KeyV"), map)).toBe("mute");
    expect(matchShortcut(salt("KeyD"), map)).toBe("paneChanges");
    expect(matchShortcut(salt("KeyT"), map)).toBe("paneChat");
    expect(matchShortcut(salt("KeyR"), map)).toBe("paneTools");
    expect(matchShortcut(alt("Comma"), map)).toBe("paneSettings");
    expect(matchShortcut(alt("Slash"), map)).toBe("paneShortcuts");
    expect(matchShortcut(salt("KeyO"), map)).toBe("openExplorer");
    expect(matchShortcut(salt("KeyK"), map)).toBe("removeChip");
    expect(matchShortcut(salt("KeyA"), map)).toBe("focusAsk");
    expect(matchShortcut(salt("KeyW"), map)).toBe("focusEditor");
    // The app's Option+letter keys (add a tile, expand, side by side, close) are not taken.
    for (const code of ["KeyF", "KeyS", "KeyQ", "KeyT", "KeyR", "KeyM", "KeyB", "KeyA", "KeyD", "KeyK", "KeyW", "KeyC", "KeyP", "KeyG"]) expect(matchShortcut(alt(code), map), code).toBeNull();
    for (const code of ["KeyE", "KeyN", "KeyU", "KeyI", "Backquote", "Digit1"]) expect(matchShortcut(alt(code), map), code).toBeNull();
    expect(matchShortcut(salt("Slash"), map)).toBeNull();
  });
});

describe("matchShortcut", () => {
  it("needs exactly the bound modifiers", () => {
    const map = defaultKeymap(true);
    expect(matchShortcut(alt("KeyF"), map)).toBeNull();
    expect(matchShortcut(ev("KeyF", { shiftKey: true }), map)).toBeNull();
    expect(matchShortcut(salt("KeyF"), map)).toBe("followFile");
  });

  it("a held key repeats only the change jumps; other repeats are swallowed", () => {
    const map = defaultKeymap(true);
    expect(matchShortcut(alt("ArrowDown", { repeat: true }), map)).toBe("nextChange");
    expect(matchShortcut(alt("Space", { repeat: true }), map)).toBe("none");
  });
});

describe("rebind", () => {
  it("moves an action to a new key; the action that had that key loses it", () => {
    const map = rebind(defaultKeymap(true), "followFile", { code: "KeyS", alt: true, shift: true });
    expect(matchShortcut(salt("KeyS"), map)).toBe("followFile");
    expect(map.followScroll).toBeNull();
    expect(matchShortcut(salt("KeyF"), map)).toBeNull();
  });

  it("null unbinds", () => {
    expect(rebind(defaultKeymap(true), "mute", null).mute).toBeNull();
  });
});

describe("resolveKeymap / overrides", () => {
  it("applies saved overrides on the defaults, ignoring unknown actions and bad combos", () => {
    const overrides = sanitizeShortcutOverrides({ mute: { code: "KeyQ", alt: true }, nope: { code: "KeyZ" }, live: { code: 3 }, marks: null });
    expect(overrides).toEqual({ mute: { code: "KeyQ", alt: true }, marks: null });
    const map = resolveKeymap(overrides, true);
    expect(matchShortcut(alt("KeyQ"), map)).toBe("mute");
    expect(matchShortcut(salt("KeyV"), map)).toBeNull();
    expect(map.marks).toBeNull();
  });

  it("an override taking another default's key unbinds that default", () => {
    const map = resolveKeymap({ mute: { code: "KeyF", alt: true, shift: true } }, true);
    expect(matchShortcut(salt("KeyF"), map)).toBe("mute");
    expect(map.followFile).toBeNull();
  });

  it("saves only what differs from the defaults, and it round-trips", () => {
    expect(overridesOf(defaultKeymap(true), true)).toEqual({});
    const map = rebind(defaultKeymap(true), "mute", { code: "KeyF", alt: true, shift: true });
    const saved = overridesOf(map, true);
    expect(saved).toEqual({ mute: { code: "KeyF", alt: true, shift: true }, followFile: null });
    expect(resolveKeymap(saved, true)).toEqual(map);
  });
});

describe("comboFromEvent / labels", () => {
  it("reads a combo from a key press, not a lone modifier", () => {
    expect(comboFromEvent(alt("KeyQ"))).toEqual({ code: "KeyQ", alt: true });
    expect(comboFromEvent(ev("AltLeft", { altKey: true }))).toBeNull();
    expect(comboFromEvent(ev("MetaRight", { metaKey: true }))).toBeNull();
  });

  it("needs Option, ⌘ or Ctrl (Shift alone isn't enough), so a binding never steals typing; F1–F12 may stand alone", () => {
    expect(comboFromEvent(ev("KeyQ"))).toBeNull();
    expect(comboFromEvent(ev("KeyQ", { shiftKey: true }))).toBeNull();
    expect(comboFromEvent(ev("KeyQ", { ctrlKey: true }))).toEqual({ code: "KeyQ", ctrl: true });
    expect(comboFromEvent(ev("F5"))).toEqual({ code: "F5" });
  });

  it("labels like the menus: ⌥F, ⌘P, ⌥Space, ⌥↓; Alt+F off-mac", () => {
    expect(comboLabel({ code: "KeyF", alt: true }, true)).toBe("⌥F");
    expect(comboLabel({ code: "KeyP", meta: true }, true)).toBe("⌘P");
    expect(comboLabel({ code: "Space", alt: true }, true)).toBe("⌥Space");
    expect(comboLabel({ code: "ArrowDown", alt: true }, true)).toBe("⌥↓");
    expect(comboLabel({ code: "Comma", alt: true, shift: true }, true)).toBe("⇧⌥,");
    expect(comboLabel({ code: "KeyF", alt: true }, false)).toBe("Alt+F");
  });

  it("a tooltip hint names the current key, or nothing when unbound", () => {
    const map = defaultKeymap(true);
    expect(shortcutHint("Follow file", "followFile", map, true)).toBe("Follow file (⇧⌥F)");
    expect(shortcutHint("Mute", "mute", rebind(map, "mute", null), true)).toBe("Mute");
  });
});
