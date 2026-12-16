---
id: "058"
status: Accepted
date: 2026-12-16
---

# ADR 058: Pair Pilot keyboard shortcuts — every main-view action, rebindable, global

## Status

Accepted (2026-12-16), at the user's request ("add shortcuts to all actions
that can be done in the main view so it's possible to interact only with
keyboard", with a configuration pane). Extends ADR 054's player keys and
ADR 056's global settings.

## Context

ADR 054 gave the player its keys (Option+Space, −/=, ←/→, L, ↓/↑), ADR 055
added Option+H and Cmd/Ctrl+P opened files. Everything else in the main
view — Follow file and Follow scroll, the change marks and their baseline,
mute, the rail's panes, Open in Repo Explorer, the selection chips, moving
focus between the ask box and the editor — needed the mouse.

## Decision

- **One keymap module** (`src/domain/pair-pilot/shortcuts.ts`) lists every
  action (`SHORTCUTS`: id, label, group, whether it is a player action,
  whether it repeats when held), its default key, matching on the physical
  key (`code`, since Option changes `key` on macOS), rebinding, labels
  ("⌥F", "⇧⌥F"; "Alt+Shift+F" off macOS) and tooltip hints. It replaces
  `playerKey` / `quickOpenKey`.
- **Defaults.** The ADR 054/055 keys are unchanged. The new actions use
  **Shift+Option+letter** (F follow file, S follow scroll, M marks, B
  baseline, V mute, D/T/R the Changes/Chat/Tools panes, O Repo Explorer, K
  drop the last chip, A the ask box, W the editor), because the app already
  binds most Option+letters globally (add a tile, expand, side by side,
  close); in a focused Pair Pilot tile those keep working. Settings is
  **Option+,** and the new Shortcuts pane **Option+/**. The defaults avoid
  Option+E/N/U/I/` (accent dead keys), Option+1 (¡) and Shift+Option+/ (¿).
  Pane keys toggle (open, or close when open).
- **The Shortcuts pane** (a fifth rail pane) lists every action with its key,
  grouped; *Change* then a key press rebinds (Esc cancels; a lone modifier
  waits for the key), and the action that had that key loses it; *Reset all*
  restores the defaults. A new key needs Option, ⌘ or Ctrl (F1–F12 may stand
  alone), so a binding never steals typing. While a row records, the tile's own keys stand back.
- **Global.** Only the overrides (what differs from the defaults) are saved,
  as `shortcuts` in the ADR 056 `pair.defaults` record, sanitized (known
  actions, valid combos or null = unbound), and applied live in every tile.
- **Driving (ADR 055).** The player actions (play/pause, speeds, edit and
  change jumps, live) stay the editor's while the navigator drives; every
  other action works.
- **Tooltips** of the header's buttons and the rail show the current key.
- The default keys are registered in `src/domain/external-keys.ts`, so
  `docs/keymaps.md` lists them.

## Consequences

- The tile can be driven by keyboard alone; the defaults can be changed per
  user without touching code.
- Shift+Option+F shadows Monaco's "Format document" while the Pair Pilot tile
  has focus (rebindable). Option+L and Option+arrows still win over the app's
  loop-tile and tile-navigation keys in the tile, as before (ADR 054).
- No CLI: shortcuts are a UI preference, and every action they trigger is
  already reachable through `pair.*`.
