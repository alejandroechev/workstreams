---
name: pair-pilot
description: 'Drive the Pair Pilot tile of the Workstreams workstream you are running in: start a pairing, send it words exactly like its ask box, pause, resume, and read its status. Uses the `workstreams agent` CLI over a local socket; no MCP, no secrets. Only works inside a Workstreams session tile, gated on $WORKSTREAMS_SOCKET. Trigger phrases - "/pair-pilot", "start a pairing", "ask the pair pilot", "pause the pair pilot", "what is the pair pilot doing".'
---

# Pair Pilot (agent side)

A **Pair Pilot tile** is a pairing: a Copilot agent drives — it types code into
a shared editor at human pace and explains each step aloud — and the human
navigates from the tile's ask box (ADR 051). These commands do from a terminal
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

## Pause and resume

```sh
workstreams agent call pair.pause
workstreams agent call pair.resume
```

Pause freezes typing and speech mid-step, like typing into the ask box; resume
continues from the same place, like clearing it. `pair.say` also resumes on its
own: after an interrupt the agent answers and carries on. There is no stop —
to change course, say so with `pair.say`.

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
  "transcript": [{ "role": "navigator", "text": "Build FizzBuzz" }]
}
```

`state` is `running`, `paused` or `idle`; `transcript` holds the latest ten
lines (`agent`, `navigator`, `tool`, `system`, `interrupt`, `note`).

## Errors

- `NO_PAIR_TILE`: the workstream has no Pair Pilot tile. Ask the human to add
  one (Add tile → Pair Pilot).
- `BAD_PARAMS`: `pair.start` needs `task`, `pair.say` needs `text`.
- `PAIR`: the tile refused or did not answer (it must be loaded in the app;
  open its workstream). Read `pair.status` before retrying.
