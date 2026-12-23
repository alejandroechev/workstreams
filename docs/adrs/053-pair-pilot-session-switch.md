---
id: "053"
status: Accepted
date: 2026-12-13
---

# ADR 053: Switching one Copilot session between a session tile and Pair Pilot

## Status

**Generalised** by [ADR 064](064-modes-and-pipelines.md) (2026-12-24): one mode control switches between Conversation, Pairing and Pipeline on the same session.

Accepted (2026-12-13). It builds on ADR 051/052 (Pair Pilot) and on the
Copilot session tile (ADR 044's turn cursor, the session poller's lock files).
The spike it rests on is `~/Code/tools/spikes/pair-switch/SPIKE.md`.

## Context

The user plans, designs or "grills" in a regular Copilot session tile, which
runs the `copilot` CLI in a pty, and then wants to implement the result in Pair
Pilot. Pair Pilot is a Copilot SDK session driving at human pace through its
own tools. After that, they may want to go back to the session tile. Both
should be **one conversation**, not a summary handed over.

The spike answered the unknowns with the real CLI (1.0.126) and the real Pair
Pilot engine (copilot-sdk 2.0.11 over the installed CLI):

- **Shared store.** Both sides read and write
  `~/.copilot/session-state/<id>/events.jsonl`, and each resumes the other's
  sessions by id. A resume carries the whole history.
  - Pair Pilot's resume re-supplies its system message (append mode) and its
    restricted tool set. Both take effect.
  - A plain CLI resume brings back the CLI's own system prompt and tools.
  - History with tool calls to tools the current side lacks raises no error.
- **No single-owner enforcement.** The CLI only warns. A session open in the
  TUI was resumed by the SDK anyway (`session.resume.alreadyInUse: true`), and
  the reverse happened too. Two processes then append to one `events.jsonl`,
  and the histories diverge.
- **Closing is clean.**
  - A pty close (SIGHUP, then a force kill after a grace period) exits the CLI
    in about 3 s, after it writes `session.shutdown`.
  - Pair Pilot's teardown stops its own CLI process.
  - In both cases the `inuse.<pid>.lock` is gone, or is left only by a dead
    process.
  - Even a kill in mid-turn resumes sensibly. It is still refused, so the user's
    work is never cut off silently.
- **Busy is readable.** Both sides write `assistant.turn_start`/`turn_end` and
  `session.shutdown`, so the existing turn cursor tells whether a turn is in
  flight, the same way for both.
- **Model quirks.**
  - Right after switching to Pair Pilot, the model kept its CLI habits for a
    turn, answering in text rather than through `say`.
  - Right after switching back, the CLI model once tried to call `say`. It got
    "Tool 'say' does not exist" and recovered in the same turn.

## Decision

### Switch the tile in place, hand the session over

- A **Switch** button (Heroicon `ArrowsRightLeftIcon`) appears on Copilot
  session tiles ("Switch to Pair Pilot") and on Pair Pilot tiles ("Switch to
  Copilot session").
- The tile keeps its id and its place in the layout. Only its `tile_type` and
  `config_json` change, through `switch_tile_type`. That command switches only
  between these two types, and only from the other one.

`src/domain/session-switch.ts` runs the hand-off. The UI and the CLI share it:

1. Find the session id: the session tile's `copilot_session_id` (or the legacy
   `resume_by_id`), or Pair Pilot's `pair.sessionId`. A tile without one is
   refused (`NO_SESSION`).
2. **Refuse mid-turn** (`SWITCH_BUSY`). This uses the session's turn cursor
   (`session_handoff_state`), and for Pair Pilot also the tile's own "turn
   active". A turn still opening its session isn't in the events file yet.
   - **Forced (Pair Pilot → session tile only, amended 2026-12-16).** Clicking
     Switch on a mid-turn Pair Pilot tile asks "Pair Pilot is mid-turn. Stop
     it and switch to the Copilot session?". Accepted (or `pair.switch
     force=true`), the tile's turn is stopped as by its Stop (the in-flight
     edit rolls back, the engine acknowledges), and the switch carries on
     from step 3 without the turn-cursor check: the release ends the turn's
     process and the session tile resumes the session. A busy session tile is
     still refused — it is the user's own CLI conversation.
3. **Stop this side.**
   - A session tile: `close_terminal`, which returns once the CLI has exited.
   - Pair Pilot: the new `pair_release`. `PairEngine::release` fences the tile,
     discards its session whatever mount opened it, and, unlike `close`,
     returns only once the teardown has finished and its CLI process has
     stopped.
4. **Wait until no live process holds the session.** `session_handoff_state`
   removes dead processes' locks and lists live owners. It polls for up to
   10 s, then refuses with `SESSION_IN_USE`, naming the PIDs.
5. **Change the tile, then start the other side.**
   - **Session tile → Pair Pilot.** The session tile's config moves under
     `copilot`. `pair` gets:
     - the session id;
     - the session's last model, read from its events;
     - `switchedIn: true`;
     - a system transcript entry, "Continued from a Copilot session";
     - any Pair Pilot settings kept from an earlier switch.

     A Pair Pilot tile with a session id is "started", so it opens straight
     into the session with no start screen. Its next message resumes the
     session with Pair Pilot's system message and tools. That first message is
     prefixed with one line: "this Copilot session was just switched to Pair
     Pilot…". This is the workaround for the first quirk.
   - **Pair Pilot → session tile.** The saved `copilot` config comes back.
     Without one, a new config is built from the workspace and the configured
     command. It gets `copilot_session_id`/`resume_by_id` = the session and
     `is_resumed`. The Pair Pilot settings stay under `pair` for the next switch.
     - The app clears stale locks and spawns the tile's CLI with
       `--resume=<id>`, exactly as a resumed session tile does.
     - It posts the notice "Continued from Pair Pilot".
     - It does not inject a prompt, because that would cost a turn. The second
       quirk is self-correcting, so it is only documented.

The session's other keys stay under `copilot` while the tile is Pair Pilot, so
code that reads session tiles' `copilot_session_id` never mistakes a Pair Pilot
tile for one.

### CLI parity: `pair.switch`

`workstreams agent call pair.switch [tile=<id>] [to=pair|copilot] [force=true]` does what
the button does (`force=true` is its "Stop it and switch" answer).

- **The registry resolves the target under the DB lock.** It is a named tile,
  or else the workstream's only matching tile other than the caller's own.
  - It refuses `SWITCH_SELF`: the caller is mid-turn running the command.
  - It refuses `NO_TILE`, `NO_SWITCH_TILE`, and `BAD_PARAMS` for a wrong type,
    a wrong direction or an ambiguous target.
- **The app runs the switch.** Once the lock is released, the request is relayed
  over the Pair Pilot CLI relay as `pair.switch`.
  - It is answered by an app-level handler (`PairPilotPort.onSwitchRequest`),
    not by a tile's controller, and it waits up to 60 s.
  - The UI owns the tile's process and layout, so it runs the same function as
    the button. Its refusals keep their codes.
  - It returns `{tile_id, tile_type, session_id}`.

### Cost

- Each switch rebuilds the prompt cache on its first turn, because the system
  message and tools changed. That cost about 20–60k cache-write tokens per
  switch in the spike.
- Switching to Pair Pilot also pays CodingAgent start-up (about 10 s).

## Consequences

- Planning in a session tile and implementing in Pair Pilot (and back) is one
  conversation. Neither side sees a summary; each sees the history.
- Only one process ever writes a session during a switch. Two tiles opening the
  same session by other means (two session tiles linked to one id) are not new
  and are not prevented here.
- A refused `SESSION_IN_USE` after the session tile's process was stopped
  leaves a stopped session tile. Its Restart button resumes it.
- Pair Pilot's working directory is the workstream folder. A session tile's own
  `cwd` is kept and used again when it switches back.

## Validation

- Unit (TS):
  - `session-switch.test.ts`: configs both ways, the hand-off order, the
    refusals, the wait.
  - Controller: the one-time switch note.
  - Ports: `release`, `onSwitchRequest`, and `pair.switch` never reaching a
    tile's handler.
  - Backends: `sessionHandoffState`, `switchTileType`.
- Unit (Rust):
  - `handoff_state` (open turn, live owners, model, stale locks removed).
  - `PairEngine::release` (returns after shutdown, bounded when the session
    hangs).
  - `db::switch_tile_type`.
  - `pair.switch` resolution.
- CLI scenario through the real binary:
  `a_session_tile_is_switched_to_pair_pilot_and_back_through_the_cli`.
- Playwright: `e2e/tests/pair-switch.spec.ts`.
  - Both directions in place.
  - The mid-turn refusal.
  - The resumed session recalls a fact from before each switch (the fake agent
    keeps facts per session).
  - `pair.switch` with `SWITCH_BUSY` / `SESSION_IN_USE` / `BAD_TILE`.
- Real round trip: `scripts/pair-switch.smoke.ts`, evidence in
  `docs/pair-pilot/smoke-switch.md`.
  1. The Copilot CLI is told codeword A.
  2. Pair Pilot resumes the session, recalls A, types it with `type_code`, and
     is told B.
  3. Pair Pilot is released (its CLI stops), and the session is switched back
     with `--resume=<id>`.
  4. The CLI recalls A and B.
