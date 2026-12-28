---
id: "054"
status: Accepted
date: 2026-12-14
---

# ADR 054: Pair Pilot feedback round 1 — chapters, change marks, simpler controls and native voices

## Status

Accepted (2026-12-14); its centred speech, thinking and question cards are
amended by [ADR 068](068-pair-pilot-agent-strip.md) (the agent strip). Implements the eight items of the round-1 feedback
mocks (`2026-12-14-pair-pilot-feedback-mocks`). It **amends ADR 052's
player** (reverse playback and the 2×/4×/8× fast speeds are gone; the speed
now paces the live agent too; file tabs are replaced by a file header) and
**ADR 051's voice** (macOS gets a native engine). The engine, the five tools,
the conditional commit, the interruption router and v2's live gate (effect
tokens, `tryEnter`) are unchanged — every new beat goes through that gate.

## Context

A full feature built with Pair Pilot surfaced eight problems: the agent jumps
between edits with no transition and talks while it types, so the navigator
keeps pausing; it is never clear what the agent changed in a file; the tabs
went unused and there was no way to travel back to an edit; a replacement
re-typed lines that end up unchanged; the DVR controls (reverse, fast
rewind/forward) did not match how the navigator re-watches an edit; "Thinking"
was a tiny label; the ask box was one line with chips eating its width; and
WebKit's `speechSynthesis` hides the Premium/Enhanced macOS voices (`say -v
'?'` lists "Ava (Premium)", Safari and WKWebView do not).

## Decision

### 1 · Edit transitions (recorded beats)

Each `type_code` / `replace_code` runs four beats in the tool host, each taken
**at a live moment** with `atLive` (the synchronous check-and-act of ADR 052):

1. **Card** — `edit_chapter` (file, title, mode, target lines, the file of the
   previous edit, the explanation and the planned +/−/~ lines) and
   `editor_open` + `editor_highlight` (the target, outlined). The editor makes
   a smooth camera move to the outlined lines.
2. **Pause** — `edit_phase card` with its length, then a `gatedSleep` (a pause
   or rewind stretches it). *Pause between edits*: 0–10 s (was 0–3 s), default
   1.2 s. Amended 2026-12-16 (user-requested): right after another edit, half
   of it lingers on that edit before its card, half is the new card's; and a
   separate *Pause between changes* (0–10 s, default 0.8 s) lingers on each
   finished change of a multi-place edit before moving to the next. Both are
   divided by the player's speed and saved globally (ADR 056).
3. **Narrate** — `edit_phase narrate`: the explanation is spoken **in full
   before any typing** (*Narrate before typing*, default on). The card shows a
   countdown ring for the pause and the narration.
4. **Type** — `edit_phase type`: the outline gives way to the change marks.

When the previous edit was in another file the card is first an
interstitial over the dimmed editor ("→ test/fizzbuzz.test.js · new file").
The chapter and phase events are timeline events, so a rewind replays the
card, the pause and the narration exactly as they happened; at speeds above
1× they shrink with the replay. Live, the pause is divided by the player's
speed. An interruption during the card or the narration leaves the edit NOT
applied (nothing was typed). With the pause at 0 and narration off a tile
behaves as before (v1/v2 specs run that way).

### 2 · The agent's change marks

`src/domain/pair-pilot/diff.ts` gives the line changes between a baseline and
the shown text (LCS of lines). Monaco shows them as gutter bars (added green,
modified amber), a faint line tint, overview-ruler marks, and a red deletion
marker whose hover shows the removed lines. **Inline diff** adds the removed
lines as read-only view zones, struck through in red, between the current
ones; **Off** hides everything. The baseline is **since the session start**
(the file before the agent first touched it; the default), **since your last
message** or **this edit** (`Timeline.baselineFor`). The marks show **while
the agent types**: `LiveMarks` recomputes them against the live text at most
every 200 ms (with a trailing compute, so the last state is always marked) and
with a bounded diff, and exactly, at once, when the file settles; between
computes Monaco moves the decorations with the text. The line under the
agent's caret has a pulsing bar until the edit saves. With the marks Off none
of it runs. Option+↓/↑ (and the header's buttons) go to the next or previous change.
The mode and baseline are kept in the tile config.

### 3 · Chapters, the Changes pane, the file header

`type_code` and `replace_code` take an optional `title` ("a 2–5 word chapter
title"; the system prompt asks for one); without it the explanation's first
sentence is the title. Each edit is a **chapter** of the timeline
(`Timeline.chapters()`: start, end, file, title, the file before and after it,
lines added and removed). The player's timeline is split into chapter
segments (YouTube-style; segments under 1.5 % of the bar merge into the next)
with hover cards (time, edit number, title, file, +/−, a code preview); a click
anywhere seeks there. The **Changes** pane (the rail's first pane, open by
default) groups the edits by file with +/− totals; the edit at the playhead is
highlighted with a small diff; clicking an edit seeks to its chapter (playing
on, or staying paused). The tabs are gone: one **file header** shows "path ·
edit n of m · title", the marks' stat and controls, the **Follow file** pin, Open in
Repo Explorer, and **Open file…** — a filterable list of the workspace's files
opened with **Cmd+P** (Ctrl+P elsewhere), scoped to the tile (the app's global
keymap has no Cmd+P; Repo Explorer's own Ctrl+P lives in its tile).

### 4 · No re-typing unchanged text

`editSteps(old, new)` diffs by lines (LCS), then by characters inside changed
lines (equal-size runs line by line; otherwise the run's common prefix and
suffix are kept), and returns bottom-up steps (remove then type at an offset),
so earlier offsets stay valid. `replace_code` animates only those steps; a
`type_code` overwrite of an existing, non-empty file does too (it opens on the
file as it is). The saved file is byte-identical (a property test over random
edits checks it). An interruption saves what was done and describes the spot,
widened until unique, as `PARTIAL` / `REPLACE` for `replace_code` — for an
overwrite as well.

### 5 · Simpler controls

Play/Pause; a **−/+ speed stepper** over 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16
(the top raised from 4× to 16× after round 1: at 16× the card and pause beats
shrink by 16, the voice is silent — subtitles only — and typing batches bigger
chunks per 30 ms tick rather than ticking faster, so the UI and the throttled
live marks keep their frame budget);
**↺ Start of this edit** (pressed again within 1.5 s: the previous edit); **next
edit** (after the last one: live); the chapter timeline; the **live** chip or
"N behind · Back to live". Reverse playback and the fast rewind/forward and
step buttons are removed. The speed now applies **live as well**: the typing
speed is the base speed × the player's speed and the card's pause shrinks. The
voice speaks only at exactly 1× (amended 2026-12-16; it first followed the
speed up to 1.5×): at every other speed, slower or faster, the live and replay
voices are silent and only subtitles show, each sentence keeping its scaled
reading time. Keys (matched
on `KeyboardEvent.code` in the tile's capture phase, winning over the ask box
and tile navigation): Option+Space, Option+−/=, Option+←, Option+→, Option+L,
Option+↓/↑. Every move — a click on the timeline, an edit in Changes, ↺,
next edit, Option+←/→ — keeps the player's state: playing, it plays on from
there; paused, it stays paused (only Play and Live start it). The live gate is unchanged: while
the playhead is behind, no result returns, no step starts, nothing is written.

### 6 · Thinking

While the agent generates its next step at live, a card over the slightly
dimmed editor shows "Thinking… m:ss", the last action ("after: node --test →
exit 0"), the latest line of the model's reasoning summary when the SDK
streams one (`assistant.reasoning_delta` / `assistant.reasoning` from
copilot-sdk 2.0.11, mapped to a `reasoning` event; hidden when absent), a
"Still working — type to steer" hint after 20 s, and a shimmer on its top
edge.

Amended 2026-12-16 (user feedback):

- The same card shows what a tool is waiting on, once it has lasted 0.7 s: a
  command running ("Running `node --test`… 0:12"), a built-in read ("Reading
  fizzbuzz.js…", "Searching for `fizzbuzz`…", "Finding `*.js`…") and, for
  anything else, "Waiting for a tool…". The question waiting for an answer
  keeps its own subtitle; nothing shows while rewound or driving.
- *Amended 2026-12-17 (user-requested): what is said moves to the middle —
  the agent's sentence (a speaker icon) or my message (You) in a card like the
  Thinking one; one card at a time (question, sentence, my message, Thinking;
  my message rides on the Thinking card when both would show); the editor
  keeps the agent's caret clear of it. Open file… lists recent files first;
  Cmd/Ctrl+F finds in the file (a rebindable "Find in file" shortcut).*
- *Superseded 2026-12-16 (user-requested): the reasoning is no longer
  narrated — no "Thinking: …" subtitle, no voice; the thinking card shows it in
  full instead (no one-line cap). Away from 1× the player shows "Voice off · 1×
  only" and a 1× button (Option+0).* Previously: the reasoning summary was also narration: each complete sentence, once (no
  partial streaming deltas, no repeats, bold headings skipped, at most two per
  update), shows as an italic, dimmer "Thinking: …" subtitle and is spoken (at
  1× only; muted, the subtitle alone). It is recorded like the agent's
  sentences, so a replay shows and speaks it. The agent's own narration wins:
  when the agent speaks, types or runs, the reasoning stops and what was
  queued is dropped.
- The agent's question subtitle is never clamped: it wraps, and a very long
  one scrolls in a box at most ~40% of the editor's height.

### 7 · The ask box

A text box that grows from 3 to 8 lines; the selection chips on their own
wrapping row above it; Send on its right. Enter sends, Shift+Enter is a new
line; the first keystroke still pauses, clearing still resumes, and the
player's Option keys still win. There is no in-app speech input (amended
2026-12-16: the mic button and the WebView speech recognition were removed);
an external dictation tool types into the box like a keyboard, with the same
pause and resume.

### 8 · Native voices on macOS

`src-tauri/src/native_speech.rs` drives **AVSpeechSynthesizer** through
`objc2` / `objc2-avf-audio` 0.3.2 (the objc2 versions already in the tree):

- **Threading.** One synthesizer, created lazily and used only on the main
  thread (`AppHandle::run_on_main_thread`; a `thread_local` holds it), whose
  run loop delivers the delegate's callbacks. Commands hop there and back with
  a oneshot channel.
- **Events.** A delegate (`define_class!`) maps each utterance to the id the
  tile gave it and emits `pair-speech` `{utterance, kind: start | finish |
  cancel}`.
- **Commands.** `speech_list_voices` (id, "Ava (Premium)"-style name,
  language, quality default/enhanced/premium; Premium → Enhanced → others),
  `speech_speak` (utterance id, text, voice id, rate — 1 is the default rate,
  mapped into AVSpeech's range), `speech_stop`, `speech_pause`,
  `speech_resume`. Elsewhere they fail.
- **In the tile** `NativeSynth` is a `SynthLike`, so the existing coordinator
  (`SharedSpeech`: one sentence at a time, per-tile channels, parking on
  pause, mute, captions, replay, voice only at 1×) is unchanged. A cancel settles
  what was playing at once. If the voice list or a speak fails, it falls back
  to the WebView's voice for good. The backend offers the native port on
  macOS only.
- **Settings** sorts and labels Premium and Enhanced voices first, keeps the
  chosen voice **by id** (a v1 name still maps), and adds a **voice lab**: a
  sample sentence, a rate, an English-only filter, and Play per voice on its
  own channel.

The real-machine check is `npm run check:native-speech`
(`src-tauri/examples/native_speech_check.rs`, on the main thread, as libtest
runs tests off it): it lists the voices (the Premium ones included), writes an
utterance to audio buffers, then speaks one and asserts `start` then `finish`.

### CLI parity

`pair.seek` takes exactly one of `edit=±n` (relative edits, playing from the
card; past the last is live), `to=edit-start`, `chapter=n` or `beats=±n`
(pauses, as before). `pair.speed value=` takes the stepper's speeds; a
`direction=reverse` is refused. `pair.settings pause_ms= narrate_first=`. The
status adds `playhead.chapter`, `settings` and `chapters` (and drops
`direction`). The registry validates them before relaying.

### Tests

Unit tests cover the diff (a property test over random edits), the beats
through the gate (including a gate that rewinds right after every check), the
chapters, baselines and speeds, the controller's moves and CLI, the native
voice's port and its `NativeSynth`, and the new components. Playwright covers
the eight items against the dev server with the fake pair agent, which now
titles its edits and streams a reasoning line
(`e2e/tests/pair-pilot-r1.spec.ts`; the native voice is the speech_* commands
mocked in the harness), and the v1/v2 specs follow the new header, player and
keys. A real pairing (`scripts/pair-pilot-r1.smoke.ts`, part of `npm run
smoke:pair`) checks that every edit is a card, then the narration, then
typing, that a fix types far less than a full retype, and that nothing
completes while an edit replays; its evidence is in
[`docs/pair-pilot/smoke-run-r1.md`](../pair-pilot/smoke-run-r1.md).

### Follow file, Follow scroll, and a header in two rows

The header is two rows: the file, "edit n of m" and the edit's title,
prominent; then the toggles and actions (Follow file, Follow scroll, the marks'
view and baseline, next/previous change, Open file…, Open in Repo Explorer),
wrapping in a narrow tile.

- **Follow file** (the old Follow): the editor shows the agent's file; opening
  another file turns it off.
- **Follow scroll** (on by default): the editor scrolls with the agent — its
  caret, an edit's target, the subtitles' clearance. Scrolling by hand
  never turns it off (amended 2026-12-16, at the user's request: only the
  toggle does; the agent's next move scrolls the view back); clicking it on
  jumps to the agent (its caret, or its edit's lines).
- **Nothing auto-scrolls while paused** (at live or behind) **or with Follow
  scroll off**: not seeks, not replayed frames. A seek still changes the
  text, and a shorter text clamps the view; the editor keeps your position
  per file and puts it back once the text is long enough again (after the
  editor's layout). Another file opens where you left it, or at the top.

Both toggles are tile settings (persisted, in `pair.status`, and set with
`pair.settings follow_file=… follow_scroll=…`).

### Review round 1

A cross-model review tightened the design:

- **Whole characters.** Diffs trim, and typing and backspacing step, on code
  points and never between a CR and its LF, so an interruption never saves
  half an emoji (which could not cross into Rust) or a lone CR.
- **Big files.** A middle too big for the LCS is split at lines that occur
  once on both sides, in order (patience-style anchors); a region still too
  big is applied in one gated step, never erased and retyped.
- **Stages end.** An edit left during its card or narration (Enter, Stop, an
  error) records an `end` phase, and a rollback or save also ends the stage
  when replayed, so no overlay stays up.
- **Cheap frames.** The last chapter's document is kept incrementally; its
  +/− lines are exact when it ends or its file settles and refreshed at most
  every 500 ms while it is typed.
- **Native commands in order.** `NativeSynth` sends speak, stop, pause and
  resume one at a time; a cancelled sentence that was not sent never is; a
  stop names its utterances and the engine ignores it unless one is still
  pending, so a late stop never cuts a newer sentence.
- **Leaving 1×** (any other speed; first: crossing 1.5×) stops what the
  channel is playing, has queued or parked, and keeps that sentence's time
  silently.
- **The chosen voice on every channel** (fixed 2026-12-16): the replay and
  voice-lab speakers never listed the voices themselves, so after a rewind
  the replayed sentences went out with no voice and the engine's default
  spoke. A speaker now finds the chosen voice in the engine's own list.
- **Baselines** are looked up at the exact playhead and cached by the event
  they resolve to; live and replay share one editor-event reducer (a delete
  clears the target highlight in both).

## Amendment 2026-12-17 (user-requested)

- **Command time limit.** `run_command`'s limit is a global setting (Settings
  pane, `pair.settings command_timeout_s=`), 10 s – 30 min, default 2 min; the
  tool reads it per call, so a change applies to the next command.
- **Changes in time order.** The Changes pane lists the edits in the order they
  happened, each with its file; **Group by file** brings back the file groups.
- **No jump on open.** Opening a file sets no agent caret (it used to sit at the
  end of the file), so Follow scroll goes straight to the edit's outlined
  target instead of to the end first; the caret shows once the agent types.
- **One target box.** The target outline is one dashed box around its lines,
  not a box per line.

## Consequences

- Each edit takes a few seconds longer (card plus narration); the pause is
  tunable to 0, narration can be turned off, and faster speeds shrink both.
- Live speed other than 1× makes the agent type faster or slower, silently;
  the recording keeps real time, so a 1× replay of a fast stretch is fast.
- The marks run an LCS per settle; files are small in practice, and a huge
  middle falls back to one hunk.
- Memory: chapters keep references to file texts the timeline already holds.
- The native voice adds two small crates (`objc2-avf-audio`, `block2` was
  already present) on macOS only; WebKit's voice remains the fallback.

## Alternatives considered

- **A separate diff editor** for the changes — rejected: view zones in the one
  editor keep the reading view clean and the selection model intact.
- **Recomputing marks on every typing chunk** — rejected: Monaco already moves
  decorations with the edits; a recompute when the file settles is enough.
- **Local neural or cloud voices** (tiers 2 and 3 in the mocks) — deferred:
  the Premium macOS voices were the cheap first step, and the `SynthLike` seam
  is where another engine would plug in.
- **Keeping reverse playback** — rejected: navigators re-watch an edit or jump
  to a moment; reverse was the video metaphor taken too literally.
