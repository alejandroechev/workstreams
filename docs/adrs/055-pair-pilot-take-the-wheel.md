---
id: "055"
status: Accepted
date: 2026-12-15
---

# ADR 055: Pair Pilot — take the wheel

## Status

Accepted (2026-12-15). Builds on ADR 051 (the tool host, the conditional
commit, the interruption router), ADR 052 (the live gate: effect tokens,
`tryEnter`) and ADR 054 (chapters, change marks, the file header). Nothing in
those changes: the navigator's drive is one more reason the gate holds, and
one more author of chapters and marks.

## Context

The navigator could only steer with words. Some changes are faster to make
than to describe ("rename this", "fix that typo", "write the note file"). The
user approved a "Take the wheel" mode with these decisions: an explicit
handover that never cuts a step in the middle (unless asked), the agent held
while the navigator edits, the navigator's edits recorded like the agent's,
and a hand back that tells the agent exactly what changed so it re-plans with
fresh file contents.

## Decision

### Handover

- **Take the wheel** — a button in the file header's second row
  (`HandRaisedIcon`), **Option+H** / Alt+H (free in the keymap; tile-scoped
  like the other player keys), and `pair.wheel action=take`.
- It is an agreement: the agent's step in progress finishes normally
  (`wheel: "handing"`; the header and the player say "Handing over after this
  step…"). A message sent meanwhile interrupts the step like any other. **Take it now** (`action=now`, or Option+H again) ends the step
  early through the existing interrupt path with the words "I'm taking the
  wheel now. Wait until I hand it back." (the usual INTERRUPTED result: a
  partly typed edit is saved and described).
- Rewound, taking the wheel first goes live. An idle or thinking agent hands
  over at once; one waiting on `ask_navigator` too (the hand back answers it).
- The handover completes only once nothing of the agent's is under way: its
  step has returned (or its question is waiting for an answer), no command
  or write holds an effect token — a command still running after a Stop
  included, and Take it now too — and every built-in read the engine was
  allowed has ended. The engine reports reads (`tool_note` with a `readId`
  on `tool.execution_start`, `tool_end` on `tool.execution_complete`); the
  tile counts approved reads until they end (a read whose end never comes
  stops counting after 15 s) and admits no new read while handing over or
  driving. Each wait is rechecked for the same handover.
- Then the tile is **driving**: the tool host is held
  (`holdWheel`) and the controller's gate holds with a new reason
  ("navigator driving"). The agent's next call neither starts nor returns —
  the same synchronous `atLive` start check that guards a rewind now also
  checks the wheel, so no tool result, frame, write or command can slip
  through, and built-in reads wait at the gate. The timeline's clock runs
  while driving (for the navigator's chapters).

### While the navigator drives

- The editor (Monaco) is editable for the shown file, with a teal border and
  a banner ("You're driving — the agent is waiting. Hand back when done.").
  The player (play, speed, ↺, next edit, timeline, live) is disabled, the
  Option player keys go to the editor (word jumps), subtitles, chapter cards
  and the thinking card are hidden; the CLI refuses `pair.say/pause/resume/
  seek/live/speed` with `PAIR_DRIVING`.
- Any workspace file opened with the Open file… switcher can be edited; the
  switcher also offers **Create <path>**. Paths are confined like the agent's
  (`resolveInWorkspace`); delete and rename are out of scope.
- Saving: 500 ms after typing stops, on a file switch and on hand back,
  through the same conditional native commit the agent's edits use (expected
  hash, atomic write), in one queue per drive with file creation. Each line
  keeps its own newline (unchanged lines exactly; new lines take the file's
  most common one), so a mixed-newline file edited and undone is
  byte-identical. A save is confirmed only if reading it back gives exactly
  the bytes written. Otherwise, or if the file changed on disk underneath, it
  is a **conflict**: the draft stays in the editor, nothing more is written to
  that file, and the banner offers **Keep mine** (write it over the disk's) or
  **Use disk's**. The header shows Saving… / Saved / Not saved.
- Each save is recorded as a **navigator chapter** (`author: "navigator"`, one
  per file per drive, updated by later saves), in teal on the chapter
  timeline, as "You" in hover cards and the Changes pane. Change marks are
  attributed: the lines the navigator changed (carried through later edits by
  a line map; a line the agent changed again is the agent's) show a teal
  gutter bar and tint, "You" on hover; a run of changes is split where the
  author changes. The attribution is memoized on the
  marks' recompute, so it adds nothing per typed frame.
- The agent is a silent observer: its voice is cancelled and nothing is sent
  to it. The ask box becomes the **hand-back note** (placeholder "Note for the
  agent (sent when you hand back)…"; Enter is a new line; ⌘/Ctrl+Enter hands
  back).

### Handing back

- **Hand back** (button, ⌘/Ctrl+Enter in the note, Option+H, or
  `pair.wheel action=handback note=…`) freezes editing and saves every
  file's last revision after whatever is queued. If a save fails or a file is
  in conflict, the navigator keeps the wheel, the draft and the note (the CLI
  answers `SAVE_FAILED`). Otherwise it builds a report from the confirmed
  saves (raw bytes decide what changed; a newline-only change is reported):
  each file changed or created with +/− lines, git-style diffs without
  context capped at 200 lines in total ("(truncated)"), and the note.
- If the agent was held on a call (or calls it before its turn ends), that
  call is **not run**; its result is `NOT RUN: the navigator took the wheel
  and changed files. <report> Re-read files before editing; briefly
  acknowledge their changes with say; then continue.` Further calls asked
  for before the hand back are not run either. If its turn ends without a
  call, or it was idle, it gets a new prompt `The navigator drove and changed:
  <report> …Continue.` A question it was waiting on is answered with the
  report, and calls queued behind it are not run. With no change and no
  note, the held call simply runs.
- The system prompt adds one rule: the navigator may take the wheel; after a
  NOT RUN / "drove and changed" message, acknowledge the changes with say and
  re-read every changed file with view before editing it.
- Playback resumes, live and playing.

### Ending a drive otherwise

Stop and closing the tile end the drive: editing stops, the last edits are
saved after what is queued, and only the confirmed saves are reported — kept
(persisted in the tile config as `handBack`) and sent ahead of the next
message, which waits for those saves to settle, so the agent still hears of
them after a reload.

## Consequences

- The gate invariant is unchanged: while held — rewound or driving — no result
  returns, no step starts, no command launches and the agent writes nothing.
  The navigator's saves are the only writes, and they use the agent's
  conditional commit.
- A long drive keeps a tool call open in the engine. The Rust relay has no
  result timeout (as for `ask_navigator`), so this is safe.
- Replaying a drive shows the file at each save, not keystroke by keystroke.
- The fake pair agent acknowledges a hand back and redoes its held call, so
  E2E and dev exercise the whole loop offline. `npm run smoke:pair` includes a
  real run (`scripts/pair-pilot-wheel.smoke.ts`): the wheel taken while the
  agent types, the step finishing, the held call NOT RUN, the agent re-reading
  and acknowledging the navigator's change, keeping it, and `node --test`
  passing ([transcript](../pair-pilot/smoke-run-wheel.md)).
