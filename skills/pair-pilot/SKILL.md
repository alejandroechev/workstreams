---
name: pair-pilot
description: 'Drive the Pair Pilot tile of the Workstreams workstream you are running in: start a pairing, send it words (and code selections) exactly like its ask box, pause, resume, step and scrub its player back and forth in time, and read its status, or switch a Copilot session tile to Pair Pilot and back. Uses the `workstreams agent` CLI over a local socket; no MCP, no secrets. Only works inside a Workstreams session tile, gated on $WORKSTREAMS_SOCKET. Trigger phrases - "/pair-pilot", "start a pairing", "ask the pair pilot", "pause the pair pilot", "rewind the pair pilot", "what is the pair pilot doing", "switch to pair pilot".'
---

# Pair Pilot (agent side)

A **Pair Pilot tile** is a pairing: a Copilot agent drives — it types code into
a shared editor at human pace and explains each step aloud — and the human
navigates from the tile's ask box (ADR 051), following the present through
subtitles and a DVR-style player (ADR 052). These commands do from a terminal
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

## The player: step, scrub, speed, live

```sh
workstreams agent call pair.seek beats=-2            # two beats back (Option+← twice)
workstreams agent call pair.seek beats=1             # one beat forward (Option+→)
workstreams agent call pair.speed value=4 direction=reverse   # rewind at 4×
workstreams agent call pair.speed value=1            # play at 1× (like ⏯)
workstreams agent call pair.live                     # back to live (Option+L)
```

A beat is one spoken sentence, one edit or one command with its output.
Rewinding is **view-only** — the files on disk always stay at "now" — and while
the player is behind live **the agent holds**: its current step does not
finish and no new one starts until playback reaches live again. Forward
playback stops at live and drops to 1×. Speech plays only at 1× forward;
faster or reversed playback shows subtitles only. `pair.seek` pauses the player
where it lands, like a frame step. A rewind waits for a running command or
save to finish first; if that takes more than 10 s, `pair.seek` /
`pair.speed` fail with `PAIR_BUSY` (nothing happens later) — retry when it
has finished.

## Switch a session tile to Pair Pilot, and back

```sh
workstreams agent call pair.switch to=pair            # the other Copilot session tile → Pair Pilot
workstreams agent call pair.switch to=copilot         # the Pair Pilot tile → Copilot session tile
workstreams agent call pair.switch tile=<tile id>     # a named tile; the direction follows its type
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

Your own tile never switches, because you are mid-turn running the command
(`SWITCH_SELF`): ask the human to use its Switch button. Without `tile`, the
command picks the workstream's only matching tile other than yours.

It returns `{tile_id, tile_type, session_id}`.

## Read its status

```sh
workstreams agent call pair.status
```

Every pair command returns the same status:

```json
{
  "state": "running",
  "status": "typing",
  "active_file": "fizzbuzz.js",
  "model": "claude-opus-5.5",
  "session_id": "…",
  "waiting_question": null,
  "transcript": [{ "role": "navigator", "text": "Build FizzBuzz" }],
  "playhead": { "behind_ms": 0, "speed": 1, "direction": "forward" }
}
```

`state` is `running`, `paused` or `idle`; `transcript` holds the latest ten
lines (`agent`, `navigator`, `tool`, `system`, `interrupt`, `note`, `warning`);
`playhead` says how far behind live the player is, and at what speed and
direction it plays.

## Errors

- `NO_PAIR_TILE`: the workstream has no Pair Pilot tile. Ask the human to add
  one (Add tile → Pair Pilot).
- `BAD_PARAMS`: `pair.start` needs `task`, `pair.say` needs `text` (and
  `selections` must be a JSON list of `{path, start_line, end_line}`),
  `pair.seek` needs a non-zero whole `beats`, `pair.speed` needs `value` 1, 2,
  4 or 8 and `direction` forward or reverse.
- `SWITCH_BUSY` / `NO_SESSION` / `SESSION_IN_USE` / `NOT_LOADED`
  (`pair.switch`): the session is mid-turn, the session tile has no linked
  Copilot session yet, another process still holds it, or the tile's
  workstream isn't open in the app. `NO_SWITCH_TILE` / `SWITCH_SELF`: no
  other tile to switch, or you named your own.
- `PAIR`: the tile refused or did not answer (it must be loaded in the app;
  open its workstream). Read `pair.status` before retrying.
