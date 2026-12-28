---
id: "068"
status: Accepted
date: 2026-12-28
---

# ADR 068: Pair Pilot's agent strip

## Status

Accepted (2026-12-28), at the user's request. Amends
[ADR 054](054-pair-pilot-feedback-round-1.md): the speech, thinking and
question cards are no longer centred over the editor.

## Context

What the agent says, thinks and asks, and the command it runs, showed as cards
centred over the editor (and chips along its bottom edge). They covered the
code the agent was typing, so the editor had to scroll the caret clear of them,
and long text was clamped to three lines.

## Decision

- **A full-width strip between the editor and the player** (`AgentStrip`)
  holds them: the speech card (Speaking / You / Thinking), the Thinking card
  (its state, time, after: and hint on the left; my message and the reasoning
  on the right), the Needs-your-input question with Copy, and the tool and
  command chips on the right. Nothing is drawn over the code any more.
- **About the ask box's height** (76 px; the ask box is 3 lines, 64 px), with
  its own scroll: text is never clamped.
- **Its font size is a setting** ("Agent text size", 11–28 px, 15 by
  default): `captionSize` in the global Pair Pilot settings
  ([ADR 056](056-pair-pilot-global-settings.md)), shared live by every tile.
- The strip is hidden while you drive, like the cards before it. The chapter
  card and the file-switch interstitial stay over the editor: they belong to
  the code they introduce.

## Consequences

- The editor loses about 76 px of height in exchange for never being covered;
  the caret-clearance logic for the middle card is no longer fed by the tile.
