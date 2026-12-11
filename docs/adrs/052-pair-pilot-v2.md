---
id: "052"
status: Accepted
date: 2026-12-11
---

# ADR 052: Pair Pilot v2 — DVR playback, subtitles and a focus layout

## Status

Accepted (2026-12-11). Implements `files/features/pair-pilot-ui-v2/` (spec
US-1…US-10, acceptance AT-1…AT-14, grill decisions A1–A9, B1–B3, C1–C2, D1–D5,
E1–E5). It **amends ADR 051's tile section** (the layout, the speed control and
the caption); the engine, the five tools, the conditional commit, the router
and "typing is the only control" stay as ADR 051 decided.

## Context

ADR 051's tile shows everything at once: a top bar (status, speed slider,
Instant, voice, rate, model, Open in Repo Explorer), a file list, the editor, a
terminal panel and a transcript column. The navigator follows the agent by
watching the caret and listening. What they miss is gone: nothing rewinds. And
to ask about a piece of code they have to describe it in words.

The navigator wants a view of *the present* — what the agent is saying, over
the code it is typing — and to step back through what they missed like a DVR
on a live stream, and to point at code precisely.

## Decision

### A timeline of everything the tile showed

`src/domain/pair-pilot/timeline.ts` records every frame the tile shows, in
memory for the tile's lifetime (A9): editor opens, typing chunks, deletes,
highlights, saves and rollbacks; each spoken sentence's start and end (the
tool host now speaks sentence by sentence and marks each); command start,
output and exit; the navigator's messages and the agent's open question. The
controller feeds it from the same UI events it already mirrors.

- **Timeline time** stands still while the live agent is held (paused,
  rewound) or idle, so the live edge is always reachable: playing forward at
  1× from a past moment catches up.
- **Files at any moment** are rebuilt from the nearest snapshot: each edit
  starts with an `open` (its whole content) and ends with a save or rollback,
  so at most one edit's chunks are replayed. Memory is bounded by the tile's
  lifetime.
- **Beats** (A3) are a sentence starting, an edit starting and a command
  ending. **Markers** are edits (at their start), commands (at their exit) and
  the navigator's messages.
- **What the playhead shows**: the agent's file at that moment, the subtitle
  (the agent's sentence while it is spoken; my last message until the agent
  speaks again; the agent's question, sticky until I answer) and the latest
  command (until the agent edits again).

A reload starts with an empty timeline; the transcript still persists.

### The playhead and the agent's hold (A1, A2, A4–A7)

`Playback` is the playhead: live (following the edge) or at a past time, with
a speed of 1×, 2×, 4× or 8× in either direction. Forward playback stops at the
live edge and drops to 1×; reverse stops at the start and pauses.

The live agent runs only while the player is **playing at the live edge**.
Being paused (⏯, the ask box's first keystroke) or rewound holds the shared
pause gate, so the live typing and speech hold where they are; the tool host
also waits on the gate **before a step starts and before it returns**, so a
finished step's result is not given back and no new step begins (US-6). This
is the live-stream model: the agent's next call does not exist until the
current one returns. Rewinding is view-only (A2): disk always reflects "now".

A step or a marker click pauses the player where it lands, like a frame step;
⏯ plays at 1× from there; ⏪/⏩ (and Option+Shift+←/→) cycle 2×, 4×, 8× in
that direction and play; Option+L (or the behind chip) goes live and plays,
unless the ask box holds the pause.

**Speech only at 1× forward** (A7): past sentences replay through a second
voice channel (`<tile>#replay`), since the live voice stays parked while
rewound; at 2× and above, and in reverse, only the subtitles change. **1×** is
the **base typing speed** in Settings (A6): live typing always runs at 1×,
since faster means catching up through the recording. The Speed slider and
Instant are gone (a stored Instant of 0 still means instant, and the slider
shows it as the fastest).

**Live is one synchronous decision point** (review rounds 1–2). The pause
gate grants *effect tokens*: every effect — an edit's frame, a sentence's
subtitle and voice, a native write, a command's launch, a result or `ERROR`
handed back to the engine — takes a token with `tryEnter()` in the same
synchronous step as it acts, with no await between the check and the act; if
the gate is held it waits and tries again. A write holds its token until the
native commit (and its frames) are done; a command holds it from dispatch
until the process has exited or been killed. A rewind (step back, a marker,
reverse playback) requested while a token is held is *pending*: the gate is
held at once, so nothing new starts, the status reads "Rewind after command
finishes…" or "Rewind after save…", and the rewind begins when the tokens
are released. Enter, Go Live, Stop, dispose and a CLI deadline (10 s, then
`PAIR_BUSY`) cancel a pending rewind — it never runs later — and Stop
releases the tokens of the run it cancels once its op is cancelled, so a
stuck write cannot wedge the player. A Stop never authorises a write; an
interrupted edit is saved, at live. So disk never changes, no command runs
and nothing is handed to the agent while the playhead is behind.

Round 3 closed the remaining paths:

- **Starts re-check.** A queued call re-checks, in the same synchronous step
  as it would start, that no interruption or Stop came while it waited; a
  Stop retires the turn (after at most 2 s for a write already under way to
  report its outcome), so its queued calls end `ABORTED` without effects,
  the next turn never waits on a stuck step, and a retired turn's late
  completions show nothing.
- **Commands end before rewinds.** A command's token is released only when
  its run has ended; a stopped command is killed (`SIGKILL` to its process
  group) again every second until then.
- **Built-in reads are gated too.** `view`, `glob` and `grep` run inside the
  SDK, so the session's permission handler (`copilot-sdk`'s async
  `PermissionHandler`) asks the tile's gate for each read request
  (`pair-pilot-gate`, answered through the tool relay's ack/result) and
  approves it only at live; a Stop, another mount, or no tile denies it.
- **Refusals keep their code.** The tile's `pair.*` refusals carry their own
  structured code (e.g. `PAIR_BUSY`) back through `pair_cli_reply`.

**Holding a step forever is safe.** The native relay waits for a tool's
result with no deadline once the tile has acknowledged the call (only the
acknowledgement is bounded, 15 s); `ask_navigator` already blocks
indefinitely. A long rewind therefore cannot time a step out.

### The focus layout (D1–D5)

- **Removed:** the top bar, the left file list, the terminal panel and the
  transcript column (and the live caption, replaced by subtitles).
- **File tabs** above the editor: the files the agent worked on this lifetime
  and ones you opened, marked typing (pencil) or unfinished (warning); a
  **Follow** pin; a ⋯ menu with **Open in Repo Explorer** and the workspace's
  files.
- **The editor** with **subtitles** over its bottom (C1, C2): centred, on a
  dark backdrop, at most two lines; the agent's sentence in white, my last
  message in blue, the agent's question highlighted; tool chips beneath (a
  command chip "node f.js → exit 0" opens the Tools pane on click; no pane
  opens by itself, D4, provisional). Subtitles show when muted. The editor
  keeps the agent's caret above them: Monaco's `padding.bottom` is the
  subtitles' measured height and the editor scrolls when the caret would fall
  under it. Content changes are applied as **minimal model edits**, not
  `setValue`, so a selection survives the agent's typing.
- **The player bar** under the editor (B1, B2): Heroicon buttons (fast rewind,
  step back, play/pause, step forward, fast forward; no Stop), a status label
  ("1× · Speaking", "2× reverse · Replaying", "Paused"), the timeline with the
  playhead, the live edge, coloured markers that jump on click, and the live
  time. While behind, a "N behind — back to live" chip sits on the editor.
- **Keys** (A4, A5) while the tile is focused, matched on `KeyboardEvent.code`
  (Option rewrites `key` on macOS) in the tile's capture phase, with
  `preventDefault` and `stopPropagation`, so they win over the ask box's word
  jumps and the app's Alt+arrow tile navigation: Option+←/→ step a beat
  (holding repeats, which scrubs), Option+Shift+←/→ cycle speeds, Option+Space
  plays or pauses, Option+L goes live.
- **The right rail**: Chat (the full transcript), Tools (the terminal and the
  tool calls with their results, plus the engine's read notes) and Settings
  (voice, speech rate, mute, base typing speed, model). One pane at a time,
  closed by default; it narrows the editor, or overlays it below 760 px (D5);
  the open pane is kept in the tile config (`pair.pane`).
- **Typing still pauses** (B3): ADR 051's ask-box behaviour is unchanged.

### Context with a message (A8, E1–E5)

`src/domain/pair-pilot/context.ts` formats what a message carries besides the
words, as a `[Navigator context]` block after them — in the prompt, the
answer, or the `INTERRUPTED` result, wherever the router delivers it.

- **Sent while rewound:** the file shown, its visible lines, how long ago and
  that version of the file (and whether it has changed since); then the
  player jumps to live, where the answer arrives.
- **Selection chips:** each settled, non-empty selection in the editor (after a
  drag, double or triple click, or shift+arrows settles for 300 ms) becomes a
  chip `file:L–L` in the ask box, "(N ago)" when made while rewound, holding
  the text **as it was when selected**. Several chips, from several files; ✕
  drops one; clicking without selecting keeps them; sending consumes them.
  Selecting never pauses. The transcript names them ("— with fizzbuzz.js:4–5").

- **Files in the past:** the first edit of a file records what it was before
  (or that it did not exist). Rewound, a tab shows that version, or says the
  file did not exist yet; a file the agent never touched has no history, so it
  shows today's version labelled as such, and a chip from it reads "(now)".
  Disk is never passed off as the past.
- **Capture:** a selection's text, file and playhead are taken as it is made;
  only its chip waits for it to settle, and a send takes a selection still
  settling. Only the user's own selections count (not a tab's restored one).
  The editor keeps one newline form (LF) and translates the agent's offsets,
  while a selection keeps the file's own newlines; `pair.say` slices lines by
  the same rules, and takes every in-memory version (and the viewing block)
  at the moment it arrives, before reading any file from disk.

### CLI parity

`pair.status` gains `playhead {behind_ms, speed, direction}`. New:
`pair.seek beats=±n` (a safe integer, moved in one step and clamped; it
waits up to 10 s for a running save or command, then fails with `PAIR_BUSY`),
`pair.live`, `pair.speed value=1|2|4|8 direction=forward|reverse` (1× reverse
included). `pair.say` takes optional `selections`, a JSON
list of `{path, start_line, end_line}` read as the player shows them. The
registry validates the parameters (CLI values arrive as text) and relays to
the tile as ADR 051 does.

### Tests

Playwright covers AT-1…AT-13 against the dev server with the fake pair agent
(`e2e/tests/pair-pilot-v2.spec.ts`; ADR 051's spec is updated for the new
layout), plus the Option keys in WebKit (`pair-pilot-keys.webkit.spec.ts`).
AT-14 is a real pairing through the headless engine
(`scripts/pair-pilot-v2.smoke.ts`, part of `npm run smoke:pair`): it rewinds
mid-file, checks that nothing completes while behind, selects a line of the
past version, asks about it and lets the agent finish; its evidence is in
[`docs/pair-pilot/smoke-run-v2.md`](../pair-pilot/smoke-run-v2.md).

## Consequences

- The navigator can re-watch anything since the tile mounted, and the agent
  can never get ahead of what they have seen; but a forgotten rewind holds the
  agent indefinitely (the behind chip and status make it visible).
- Timeline memory grows with the pairing (every typing chunk is an event);
  bounded by the tile's lifetime, it is not persisted.
- Live thinking time (the model generating its next call) is recorded as
  is, so 1× replay includes those gaps; fast forward skims them.
- Whether Option+arrows reach the tile in the signed WKWebView build as they
  do in the dev server is checked in the real smoke run and by hand.

## Alternatives considered

- **Rewinding reverts disk** — rejected (A2): disk is "now"; the past is view
  only.
- **A persisted timeline** — rejected for v2 (A9).
- **A live edge at wall-clock time** — 1× replay would never catch up while
  the agent holds; timeline time that stands still while held makes "play to
  live" work.
- **Replaying past speech through the live voice** — it is parked while
  rewound (its sentence replays on resume), so a second channel speaks the
  past.
