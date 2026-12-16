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

- Every Pair Pilot setting is one global default used by every tile and
  session, existing and new: the model, voice, speech rate, mute, base typing
  speed, player speed, pause between edits, narrate before typing, Follow
  file, Follow scroll, the change marks' view and baseline, and the open pane.
- They are one JSON row (`pair.defaults`) in the app's settings table
  (`get_setting` / `set_setting`), hydrated with the other app settings, and
  cached in localStorage where there is no Tauri (dev, E2E). Only known keys
  of the right type are kept.
- Changing a setting in a tile saves it globally at once; every other open
  tile applies it live (the controller's `applySettings`, plus the tile's
  voice, rate, marks, baseline and pane). Writes happen only when something
  changed, so tiles never echo each other.
- The global settings win over a tile's own saved ones. Migration: when no
  global settings exist yet, the first Pair Pilot tile to open seeds them
  from its saved config (in practice the tile in use).
- The tile config still keeps what is per session: the session id, task,
  transcript and the pending hand-back report.

## Consequences

- Two pairings can no longer use different voices or speeds at the same time.
- Opening another pane in one tile opens it in the others too.
