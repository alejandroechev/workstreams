---
name: pair-pilot
description: 'Drive the Pair Pilot tile of the Workstreams workstream you are running in: start a pairing, send it words (and code selections) exactly like its ask box, pause, resume, replay its edits (chapters), set its speed and how it introduces each edit, and read its status, or switch a Copilot session tile to Pair Pilot and back. Uses the `workstreams agent` CLI over a local socket; no MCP, no secrets. Only works inside a Workstreams session tile, gated on $WORKSTREAMS_SOCKET. Trigger phrases - "/pair-pilot", "start a pairing", "ask the pair pilot", "pause the pair pilot", "rewind the pair pilot", "what is the pair pilot doing", "switch to pair pilot".'
---

# Pair Pilot (agent side)

A **Pair Pilot tile** is a pairing: a Copilot agent drives — it types code into
a shared editor at human pace and explains each step aloud — and the human
navigates from the tile's ask box (ADR 051), following the present through
subtitles and a player whose timeline is the agent's edits as chapters (ADR
052, ADR 054). These commands do from a terminal
exactly what the tile's controls do. They act on the Pair Pilot tile of the
workstream you run in; if it has several, the oldest.

## First: are you inside Workstreams?

```sh
[ -n "$WORKSTREAMS_SOCKET" ] && echo inside || echo outside
```

If that prints `outside`, you cannot reach the tile. Say so and stop.

## Start a pairing

```sh
workstreams agent call pair.start task="Build FizzBuzz"
workstreams agent call pair.start task="Build FizzBuzz" model=claude-opus-5.5
```

Like the start screen's **Start**: the agent greets the navigator and starts
driving. `model` is optional; the tile's chosen model (default
`claude-opus-5.5`) is used otherwise. Refused while the agent is working.

## Talk to it, like the ask box

```sh
workstreams agent call pair.say text="why check fifteen first?"
```

Exactly what pressing Enter in the ask box does:

- while it types, speaks or runs a command, the step is **interrupted**: the
  text typed so far is saved, the agent answers, then finishes from where it
  stopped;
- while it waits for an answer (its question shows in the tile), this **is**
  the answer;
- while it is idle, this starts a new turn in the same session.

Sent while the player is rewound, the message also carries that moment — the
agent's file, its lines, how long ago and that version of the file — and the
player jumps back to live, where the answer arrives.

### With code selections

```sh
workstreams agent call pair.say text="are these two consistent?" \
  selections='[{"path":"fizzbuzz.js","start_line":4,"end_line":5},{"path":"fizzbuzz.test.js","start_line":6,"end_line":6}]'
```

Like selection chips in the ask box: each selection's file, lines and exact
text go with the words, read as the player shows them (the past version while
rewound; otherwise the live file). While rewound, a file that did not exist
yet is refused, and a file the agent never edited is sent as it is now and
said to be so.

## Pause and resume

```sh
workstreams agent call pair.pause
workstreams agent call pair.resume
```

Pause freezes typing and speech mid-step, like typing into the ask box; resume
continues from the same place, like clearing it. `pair.say` also resumes on its
own: after an interrupt the agent answers and carries on. There is no stop —
to change course, say so with `pair.say`.

## The player: edits, speed, live

```sh
workstreams agent call pair.seek edit=-1             # the previous edit, from its card (twice ↺ / Option+←)
workstreams agent call pair.seek to=edit-start       # the start of the current edit (↺ / Option+←)
workstreams agent call pair.seek edit=1              # the next edit (Option+→); past the last one is live
workstreams agent call pair.seek chapter=3           # edit 3, like its chapter on the timeline or in Changes
workstreams agent call pair.seek beats=-2            # two beats back (a sentence, an edit or a command); pauses there
workstreams agent call pair.speed value=1.5          # the −/+ stepper: 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12 or 16
workstreams agent call pair.live                     # back to live (Option+L)
```

Each edit is a **chapter**: a card ("Edit 3 of 7 · fizzbuzz.js · lines 4–5 ·
title"), a pause, the explanation spoken in full, then the typing. A seek by
edit, chapter or `to=edit-start` goes to that edit's card, keeping the
player's state (playing plays on, paused stays paused); a seek by beats pauses
where it lands. Moving back is **view-only** — the files on disk always
stay at "now" — and while the player is behind live **the agent holds**: its
current step does not finish and no new one starts until playback reaches live
again. The speed paces the live agent and replays alike; the voice speaks only
at 1×, and at any other speed only subtitles show. There is no reverse playback. A
move back waits for a running command or save to finish first; if that takes
more than 10 s, `pair.seek` fails with `PAIR_BUSY` (nothing happens later) —
retry when it has finished.

## How each edit is introduced

```sh
workstreams agent call pair.settings pause_ms=1200 narrate_first=true
workstreams agent call pair.settings change_pause_ms=800   # linger on each change of an edit before the next (0–10000)
workstreams agent call pair.settings pause_ms=0 narrate_first=false   # no card pause; speak while typing
workstreams agent call pair.settings follow_file=true follow_scroll=false   # keep the human's scroll position
```

Like the Settings pane and the file header: `pause_ms` (0–3000) is how long
each edit's chapter card shows before its narration; `narrate_first` speaks the
explanation in full before typing; `follow_file` shows the agent's file;
`follow_scroll` scrolls the editor with the agent (off: nothing moves the
human's scroll position). All are optional and remembered by the tile.

## Take the wheel (the human edits, then hands back)

```sh
workstreams agent call pair.wheel action=take        # the agent finishes its step, then waits; the human edits in the tile
workstreams agent call pair.wheel action=now         # while handing over: end the agent's step now (an interruption)
workstreams agent call pair.wheel action=handback note="I renamed the loop variable"
```

Like the tile's **Take the wheel** button (Option+H). `wheel` in the status is
`agent`, `handing` (the agent is finishing its step) or `driving`. While
driving, the human edits files in the tile (saved automatically) and the
agent's next call is held — not run, not answered; `pair.say`, `pair.pause`,
`pair.resume`, `pair.seek`, `pair.live` and `pair.speed` fail with
`PAIR_DRIVING`. `handback` saves, then the agent's held call is NOT RUN and
gets the human's changes as diffs plus the note (an idle agent gets them as a
new message); it re-reads the changed files and carries on. `NOT_DRIVING`:
nothing to hand back, or nothing being handed over for `now`. `SAVE_FAILED`:
an edit could not be saved, or a file changed on disk while the human drove
(they choose Keep mine or Use disk's in the tile); the human keeps the wheel —
retry later.

## Switch a session tile to Pair Pilot, and back

```sh
workstreams agent call pair.switch to=pair            # the other Copilot session tile → Pair Pilot
workstreams agent call pair.switch to=copilot         # the Pair Pilot tile → Copilot session tile
workstreams agent call pair.switch tile=<tile id>     # a named tile; the direction follows its type
workstreams agent call pair.switch to=copilot force=true  # stop a mid-turn Pair Pilot, then switch it back
```

Like a tile's **Switch** button (ADR 053). The tile is switched in place, and
the **same Copilot session** continues on the other side with its whole
conversation:

- A session tile becomes a Pair Pilot tile that opens straight into that
  session. Its next message resumes it with Pair Pilot's instructions and
  tools.
- A Pair Pilot tile becomes a session tile running `copilot --resume=<id>`.

The app stops one side's process before it starts the other, so only one
process ever writes the session. The switch is refused (`SWITCH_BUSY`) while
that session is mid-turn: wait for its turn to end, or stop it, then retry.
For a Pair Pilot tile only, `force=true` stops its turn first and switches.

Your own tile never switches, because you are mid-turn running the command
(`SWITCH_SELF`): ask the human to use its Switch button. Without `tile`, the
command picks the workstream's only matching tile other than yours.

It returns `{tile_id, tile_type, session_id}`.

## List the workspace's files

```sh
workstreams agent call pair.files               # every file the tile's Files pane lists
workstreams agent call pair.files query="src test"   # filtered like its search
```

Returns `{files, tree}`: the sorted paths (the workspace's files — no hidden,
`.gitignore`d, `node_modules`, `.git`, `dist`, `build` or `target` files —
plus the agent's files mid-work) and the Files pane's tree as indented text,
folders first and ending in `/` (ADR 061). The human opens files from that
pane (⌘P / Ctrl+P); to point them at one, use your `show_file` tool.

## Design boards

```sh
workstreams agent call pair.boards                              # the folder's boards
workstreams agent call pair.board name=login                    # one board as text
workstreams agent call pair.board.create type=sketch name=login # notes | sketch
workstreams agent call pair.board.export name=login format=svg  # md | excalidraw | svg | png
workstreams agent call pair.board.export name=plan format=md dir=docs/design
```

Boards live in the app database per workspace folder, shared by every Pair
Pilot tile on it (ADR 062). `pair.boards` returns `{boards:[{name,type,updated_at,changed}]}`;
`pair.board` returns `{name,type,text}` — a note's Markdown or a sketch
described element by element; `pair.board.create` returns `{board}`,
`pair.board.export` the written `{path}`; `pair.board.export` writes into `design/` unless `dir` names another
folder inside the workspace (`md` for notes; `excalidraw`, `svg`, `png` for
sketches). Only the human renames or deletes boards.

## Read its status

```sh
workstreams agent call pair.status
```

Every other pair command returns the same status:

```json
{
  "state": "running",
  "status": "typing",
  "active_file": "fizzbuzz.js",
  "model": "claude-opus-5.5",
  "session_id": "…",
  "waiting_question": null,
  "transcript": [{ "role": "navigator", "text": "Build FizzBuzz" }],
  "playhead": { "behind_ms": 0, "speed": 1, "chapter": 2 },
  "settings": { "pause_ms": 1200, "narrate_first": true },
  "chapters": [
    { "index": 1, "file": "fizzbuzz.js", "title": "Create the fizzbuzz function", "at_ms": 4200, "added": 12, "removed": 0 },
    { "index": 2, "file": "fizzbuzz.js", "title": "Print the first fifteen", "at_ms": 31800, "added": 5, "removed": 1 }
  ]
}
```

`state` is `running`, `paused` or `idle`; `transcript` holds the latest ten
lines (`agent`, `navigator`, `tool`, `system`, `interrupt`, `note`, `warning`);
`playhead` says how far behind live the player is, at what speed it plays and
which edit (chapter) it is in; `chapters` lists every edit with its file,
title, time, lines added and removed and `author` (`agent`, or `navigator`
for the human's edits while driving); `wheel` says who drives (`agent`,
`handing` or `driving`); `steps` lists the latest web, MCP and sub-agent
calls (`kind: "tool"`, with `tool`, `text`, `done`, `success` and a short
`result`) and commands (`kind: "command"`, shell or run_command, with `text`,
`done`, `success` and `code`) — ADR 057.

## Errors

- `NO_PAIR_TILE`: the workstream has no Pair Pilot tile. Ask the human to add
  one (Add tile → Pair Pilot).
- `BAD_PARAMS`: `pair.start` needs `task`, `pair.say` needs `text` (and
  `selections` must be a JSON list of `{path, start_line, end_line}`),
  `pair.seek` needs exactly one of `edit` (non-zero), `to=edit-start`,
  `chapter` (from 1) or `beats` (non-zero), `pair.speed` needs a `value` from
  0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16 (reverse playback was removed), and
  `pair.settings` takes `pause_ms` 0–3000 and `narrate_first` true or false,
  and `pair.wheel` needs `action` take, now or handback (`note` only with
  handback).
- `PAIR_DRIVING` / `NOT_DRIVING` (`pair.wheel`, ADR 055): the human has the
  wheel (hand back first), or there is nothing to hand back.
- `SWITCH_BUSY` / `NO_SESSION` / `SESSION_IN_USE` / `NOT_LOADED`
  (`pair.switch`): the session is mid-turn, the session tile has no linked
  Copilot session yet, another process still holds it, or the tile's
  workstream isn't open in the app. `NO_SWITCH_TILE` / `SWITCH_SELF`: no
  other tile to switch, or you named your own.
- `PAIR`: the tile refused or did not answer (it must be loaded in the app;
  open its workstream). Read `pair.status` before retrying.
