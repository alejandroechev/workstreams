---
id: "056"
status: Accepted
date: 2026-12-16
---

# ADR 056: Pair Pilot settings are global

## Status

Accepted (2026-12-16), at the user's request ("for now"). Amends ADR 051/054,
where each Pair Pilot tile kept its settings in its own config.

## Context

Settings changed in one pairing (the voice, the speeds, the marks…) had to be
set again in every other tile and every new one.

## Decision

- What the **Settings tab** holds is one global default used by every tile and
  session, existing and new: the model, voice, speech rate, mute, base typing
  speed, pause between edits and narrate before typing — and nothing else.
- Everything else stays each tile's own (saved in its config, never synced
  across tiles, never in the global record): Follow file, Follow scroll, the
  open pane, the change marks' view and baseline, and the player's speed.
  (Clarified 2026-12-16: an earlier version also made those global.)
- They are one JSON row (`pair.defaults`) in the app's settings table
  (`get_setting` / `set_setting`), hydrated with the other app settings, and
  cached in localStorage where there is no Tauri (dev, E2E). Only known keys
  of the right type are kept.
- Changing a setting in a tile saves it globally at once; every other open
  tile applies it live (the controller's `applySettings`, plus the tile's
  voice and rate). Writes happen only when something
  changed, so tiles never echo each other.
- The global settings win over a tile's own saved ones. Migration: when no
  global settings exist yet, the first Pair Pilot tile to open seeds them
  from its saved config (in practice the tile in use).
- The tile config still keeps what is per tile or session: the session id,
  task, transcript, the pending hand-back report, and the view settings
  above.

## Consequences

- Two pairings can no longer use different voices or base speeds at the same
  time; each still has its own player speed, Follow, marks and open pane.
