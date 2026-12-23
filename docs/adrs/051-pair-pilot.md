---
id: "051"
status: Accepted
date: 2026-12-10
---

# ADR 051: Pair Pilot — an agent that drives at human pace, inside a tile

## Status

**Amended** by [ADR 064](064-modes-and-pipelines.md) (2026-12-24): Pairing is a mode chosen in the Start dialog; the "New pairing workstream" button is gone.

Accepted (2026-12-10). Implements `files/features/pair-pilot-in-workstreams/`
(spec US-1…US-10, acceptance AT-1…AT-16, grill decisions A1–E3, R2-A1…A7),
after two spikes: the Rust Copilot SDK (`spikes/pairpilot-rust-sdk`) and
WebView text-to-speech (`spikes/tts-webview`).

## Context

The PairPilot prototype proved a flow: a Copilot agent *drives* — it types
code into a shared editor at human pace and explains each step aloud — while
a human *navigates* and interrupts. It ran outside Workstreams, in Chrome, on a
Node server with the Node SDK. The user wants it as part of how they already
work: a tile in any workstream, a native engine, the macOS WebView's voice,
and text (or dictation from an external tool) instead of browser speech
recognition.

Two things were unknown. Whether a Rust SDK could block a custom tool until the
app releases it, complete it early with "INTERRUPTED …", abort, resume and
restrict built-ins (the spike: `copilot-sdk` 2.0.11 can, but only with the
user's installed Copilot CLI as the runtime — the SDK's own runtime can't read
the CLI's keychain login and falls back to a free `gh` account with no
models). And whether the WebView's `speechSynthesis` works in Tauri (the
spike: it does, but `cancel()` fires `error`, not `end`).

## Decision

### A tile type, and a workstream that starts with one

`pair_pilot` is a tile type in Add tile. **New pairing workstream** in the
sidebar opens the usual new-workstream form (folder or new worktree, no session
choice) and creates a workstream whose only tile is Pair Pilot
(`createWorkstreamFlow` with `firstTile: "pair_pilot"`). A Pair Pilot tile can
sit next to any other tile, including a Copilot session, with no warning. It
works in the workstream's directory or worktree.

### The engine: the Rust SDK over the installed CLI

`src-tauri/src/pair_pilot.rs` holds one SDK session per tile:

- **Runtime:** `copilot-sdk` 2.0.11, `ClientMode::CodingAgent`, with the user's
  Copilot CLI spawned over stdio (`RuntimeConnection::SpawnedStdio`,
  `CliProgram::Path`). The session id reaches the tile as soon as the session
  opens and is saved at once. The CLI is found from the configured Copilot command
  when its program is `copilot`, then `copilot` on the repaired PATH (ADR 017),
  then the newest `~/.copilot-cli/<version>/copilot`; otherwise a clear error.
  `COPILOT_CLI_PATH` is removed from the child's environment (it breaks the
  in-process transport). Each session gets **its own client** (its own CLI
  process), so a discarded session's transport can be shut down for good
  without touching any other; listing models uses one shared client.
- **Tools:** only the read-only built-ins `view`, `glob`, `grep`, plus five
  custom tools: `say`, `type_code`, `replace_code`, `run_command`,
  `ask_navigator`. The permission handler approves reads and our own tools and
  nothing else.
- **Model:** always explicit; the tile's picker lists the SDK's models and
  defaults to `claude-opus-5.5`. Changing the model resumes the same session
  with the new one.
- **Resume:** the tile keeps the session id; after a restart the engine
  resumes it, re-supplying the system prompt (otherwise the prompt cache
  breaks).
- **Relay:** a custom tool's handler emits `pair-pilot-tool` to the tile,
  which acknowledges it (`pair_tool_ack`) and answers with `pair_tool_result`.
  A call no tile picks up within 15 s returns an error the agent can see.
  Models do issue parallel calls and the SDK runs them concurrently, so each
  call gets its **request sequence** from the model's message (or from its
  arrival, if that comes first) and calls run strictly in that order. A call
  never runs past a missing predecessor: if one does not arrive in time, the
  rest of its batch fails with an ordering error, and the missing call, should
  it arrive late, never runs either. Ordering is scoped to the session and
  its batch: retiring a generation closes out its announced-but-missing
  calls, a fenced session's announcements are ignored, and a new session
  starts with nothing left over from the old one.
- **Mounts:** every native session belongs to one *mount* of the tile (a
  fresh id each time the tile component mounts) and has its own key. Send,
  abort, close, acknowledgements, results and events all carry the mount, and
  the engine refuses mismatches; a send from a new mount replaces (and
  resumes) the old mount's session, and an old mount's late close or abort
  does nothing. Sends for a tile run one at a time; a Stop or close fences the
  tile at once, without waiting for a send that may be stuck opening a
  session (that send then never starts its turn).
- **Teardown barrier:** a discarded session is torn down in the background —
  a bounded abort and disconnect, then its client is stopped (or its process
  force-stopped) — and the next open for the tile waits for that teardown, so
  a late abort or disconnect of the old session can never reach the session
  that resumes its id.
- **Turn generations:** every call and event carries the tile's generation.
  An `INTERRUPTED` result retires it, so queued siblings return `SKIPPED`
  without reaching the tile; a Stop retires it with `ABORTED`, aborts the SDK
  turn and waits for that turn's idle while swallowing its events, all within
  5 s, and returns the new generation. If the Stop does not finish in time
  (or fails), the session is fenced off and discarded, never reused: its late
  calls and events are dropped, and the next send resumes it in a fresh
  session. The tile stays *stopping* until then (bounded at 6 s, covering the
  native cancel of the in-flight edit and the abort; past it, or
  on failure, it takes a new mount id), queues messages sent meanwhile, and
  ignores calls and events of older generations or other mounts. An older
  send's failure never ends a newer turn.
- **Events:** turn start, final messages, read-only tool notes, idle (with
  `aborted`) and errors reach the tile as `pair-pilot-event`.
- **Seam:** `PairRuntime`/`PairSession` traits; Rust tests use a fake runtime.

### The tools live in the tile, in TypeScript

The prototype's pacing, partial edits, interruption router and prompts are
copied and adapted (no shared package) into `src/domain/pair-pilot/`:

- **Pacing:** characters per second with jitter and punctuation pauses,
  Instant, and a pause gate shared by typing and speech.
- **`type_code` / `replace_code`:** typed into a live document; saved when the
  edit completes, through one native **conditional commit**
  (`pair_commit_file`): it writes only if the file still has the content hash
  read at the start (or still does not exist) and the operation was not
  cancelled, and returns `committed`, `conflict` or `cancelled`. The new
  content goes to a temporary file in the same folder, is synced, and is
  swapped in atomically by rename (a new file is linked in only if the name is
  still free); the target is re-hashed just before the swap, so a save that
  landed meanwhile is a conflict and survives, and a failed write never
  damages the file. Every open is non-blocking and only regular files are
  accepted (a FIFO cannot hang it), file I/O runs off the IPC thread, and each
  operation has its own lock, so a Stop never waits on another edit. A conflict
  leaves the newer file untouched and tells the agent to re-read it; Stop
  cancels the operation natively (`pair_cancel_op`) before the engine is
  told, so a commit either happened already or never will, and the tool
  result reports what actually happened. An unreadable or non-UTF-8 file is
  an error, never "missing". An interruption **keeps and saves** what was typed and tells
  the agent exactly how to finish (`<<<REMAINING … REMAINING>>>`, or the
  `PARTIAL`/`REPLACE` pair, widened until the partial text is unique in the
  file, falling back to the whole file); the file is "unfinished" until a later edit
  completes it. A replacement counts as complete only when the old text is
  fully deleted and the new text fully typed; a complete edit interrupted by
  Enter during its narration is saved and reported fully applied. **Stop
  rolls back** the in-flight edit. Paths are confined to
  the workspace, and natively every read and write is **anchored to a
  descriptor** of the workspace folder: each path component is opened
  relative to its verified parent with `O_NOFOLLOW` (`openat`, via rustix),
  missing folders are created the same way (`mkdirat`), and the file itself
  is opened with `O_NOFOLLOW`, so a symlink, or a folder swapped for one
  mid-operation, can never lead outside.
- **`run_command`:** `sh -c` in its own process group through
  `pair_run_command`, output streamed to the tile's terminal, a 120 s timeout
  (amended 2026-12-17: a setting, *Command time limit*, 10 s – 30 min, ADR 054)
  that keeps running while output drains (background children holding the
  pipes are killed with the group), killed by PID (never by name). A command
  reserves its slot before it is queued to spawn, so an early Stop is kept;
  closing the tile or quitting the app closes admission and kills its
  commands. Output drains in bounded batches and only a bounded tail is kept,
  so a chatty command cannot starve its deadline; the reader threads feed a
  bounded queue, output reaches the tile batched (at most every 50 ms, at
  most 16 KiB per event, a flood keeping its tail), and the terminal panel
  keeps the last 2,000 lines. Runs are identified by tile, mount and run id,
  so a late kill from one mount never stops another mount's run.
  **It never writes files:** the prompt and the tool description say so (not
  even if the navigator asks), and commands that plainly write files
  (redirections other than to `/dev/null` or stream duplication, `tee`,
  `touch`, `rm`, `mv`, `cp`, `mkdir`, `sed -i`, `perl -i`, git subcommands
  that rewrite the tree, `find -delete`, inline scripts that write files, ...)
  — except `git mv` (amended 2026-12-16, user-requested: a move has nothing to
  type; it runs and the moved file is a "Renamed `a` → `b`" timeline step) —
  are refused unrun with a result pointing to `type_code`/`replace_code` and
  a warning chip in the transcript. The workspace is snapshotted (path to
  hash, skipping `node_modules`, `.git` and build output) before and after
  every command; files it changed anyway (a test runner updating snapshots)
  are named in a warning chip and in the tool result. *Amended 2026-12-16
  (user-requested): project tooling (installs, builds, codegen, formatters)
  is allowed and the prompt says so; the files a command changes are
  "Changed by `cmd`" timeline steps (before: the content the timeline knew;
  over 256 KB only named), and the result lists them, with no warning.*
- **The router:** a navigator message answers `ask_navigator`, interrupts the
  running tool, is queued while the agent thinks, or starts a new turn when
  idle.

Keeping the tool host in the tile means the native engine and the fake agent
share it, and the typing animation needs no round trip per character.

### The voice: the WebView's speechSynthesis

One coordinator owns the app's single `speechSynthesis`, and each tile
speaks through its own channel: a sentence at a time, and a tile's cancel,
pause, resume or mute only touches its own utterances. A paused tile parks its
sentence and gives up the synthesizer (the sentence replays from its start on
resume), and a tile's caption and watchdog start only when its sentence
actually starts playing (a parked sentence's watchdog stops, and its replay
gets a fresh one), so queuing behind another tile never skips narration. A
cancel settles the sentence and frees the voice at once, without waiting for
the browser's own event, so a wedged engine cannot block other tiles. Sentence by sentence,
each awaited on `end` **or** `error`; English voices
without the novelty ones (Zarvox, Bells, …); rate clamped to 0.7–1.6; the
sentence being spoken as a live caption. Mute reads silently: each step waits
a reading-time delay. A pause holds the synthesizer and the gate together.

### The ask box drives the agent

The ask box keeps focus while the tile is focused, so an external dictation
tool types into it. The first keystroke pauses typing and speech; clearing the
box resumes; Enter interrupts, answers, or starts a turn (the router above).

**Typing is the only control** (amended 2026-12-11). The tile has no Pause,
Resume or Stop button: freezing is starting to type, backing out is clearing
the box, and redirecting is saying so. Sending always lifts the pause, however
it began, so after an interrupt the agent answers and carries on without being
told to. Dropping Stop removes the clean abort (an edit rolled back); a
"stop" said through the ask box is up to the model, and its unfinished edit
stays saved and marked. Closing the tile still ends the turn and rolls back.

### The tile

> Amended by [ADR 052](052-pair-pilot-v2.md) (2026-12-11): the top bar, file
> list, terminal panel, transcript column, caption and Speed/Instant are
> replaced by a focus layout — file tabs, subtitles over the editor, a
> DVR-style player bar, and Chat / Tools / Settings panes.

Top bar (status, speed + Instant, mute, voice, rate,
model, Open in Repo Explorer), file list with "typing" and "unfinished"
markers (Heroicons, per the iconography rule) and Follow agent, a read-only
Monaco editor showing the agent's caret and the lines it is about to replace,
the transcript (a drawer below 760 px), and a terminal panel. Open in Repo
Explorer opens the current file in an embedded Repo Explorer, as the Plan
tile's Changes view does. The tile config keeps the session id, model, task,
transcript (last 200), speed, mute, voice and rate.

A hidden workstream keeps its tiles mounted, so a pairing goes on while you
look elsewhere, and its config keeps saving; closing the tile or the
workstream stops its turn and closes the native session.

### CLI parity

`pair.start`, `pair.say` (exactly the ask box's Enter, so it also resumes),
`pair.pause` and `pair.resume` (typing in, and clearing, the ask box) and
`pair.status` act on the oldest Pair Pilot tile
of the caller's workstream. The pairing's state lives in the tile, so the
registry only resolves which tile, under the database lock; the request is then
relayed to the tile (`pair-pilot-cli` → `pair_cli_reply`) **after** the lock is
released, because the tile may need the database to answer.

### Offline: the fake pair agent

`MemoryPairPilot` is the in-memory port: a scripted FizzBuzz driver that uses
every tool, can issue parallel calls, follows `REMAINING`/`PARTIAL` after an
interruption, remembers per-session facts (so a "resumed" session remembers),
simulates `node file.js`, and relays `pair.*` calls. Playwright covers AT-1 to
AT-15 with it and a mocked `speechSynthesis`.

### A real smoke run

`npm run smoke:pair` runs AT-16 headless: `examples/pair_bridge.rs` exposes
the real engine over JSON lines, and the real TypeScript controller and tool
host drive it (voice simulated). Its transcript is in
[`docs/pair-pilot/smoke-run.md`](../pair-pilot/smoke-run.md).

## Consequences

- Pairing works with the user's login and models, and a hidden workstream's
  pairing goes on; but a pending tool call needs the tile mounted. Closing the
  workstream stops the turn.
- The first message takes about 10 s while the CLI loads the user's MCP
  servers and skills (`ClientMode::CodingAgent`). The spike's minimal mode
  (about 3 s) needs an isolated `COPILOT_HOME` and a token: a later
  optimisation.
- macOS only for v1; no voice input. Text-to-speech was proven in a debug
  build; the signed release app needs one smoke check.
- Whether "the first keystroke pauses" suits a dictation tool that types in
  bursts or pastes a phrase is only known in real use.

## Alternatives considered

- **A Node sidecar running the prototype's server** — not needed once the Rust
  spike passed every check; it would ship Node and a second process.
- **The SDK's in-process runtime** — falls back to a free `gh` account with no
  models (keychain), so the installed CLI is spawned instead.
- **Tool host in Rust** — the typing animation and the editor live in the
  WebView; a Rust host would need an event per character and a second copy of
  the logic for the fake agent.
- **`AVSpeechSynthesizer` through a Rust bridge, or `say`** — the WebView's
  voice passed the spike, so neither was built.
