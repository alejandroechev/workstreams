---
id: "064"
status: Accepted
date: 2026-12-24
---

# ADR 064: Modes — Conversation, Pairing and Pipeline on one session

## Status

Accepted (2026-12-24). Implements `files/features/modes/` (grill, spec,
acceptance tests, plan `modes-e99bee`). **Supersedes** feature runs
([ADR 049](049-feature-runs.md)), Periodic sessions
([ADR 044](044-periodic-sessions.md)'s schedules and
[ADR 046](046-headless-periodic-sessions.md)'s tile) and goal loops
([ADR 022](022-versioned-loop-definitions.md)). Generalises the session
switch of [ADR 053](053-pair-pilot-session-switch.md) and drops the "New
pairing workstream" button of [ADR 051](051-pair-pilot.md). Builds on the
headless runner of ADR 046, the topics and Start dialog of
[ADR 063](063-topics-and-starting-workstreams.md), the agent CLI of
[ADR 026](026-agent-driven-workstreams.md) and the phone companion of
[ADR 033](033-phone-companion.md).

## Context

Most workstreams are one thread of work with one Copilot session. Around that
session the app had grown four ways of working, each a separate tile with its
own runtime: the Copilot CLI tile, Pair Pilot (ADR 051), Periodic sessions
(ADR 044/046) and feature runs in the Plan tile (ADR 049), plus goal loops
(ADR 022). Feature runs made a child workstream and a worktree of their own;
Periodic sessions ran one prompt on a schedule; neither could be stepped into.
Usage was lopsided: 153 Copilot session tiles, no Pair Pilot or Periodic tiles
in use, no feature runs, and a handful of loop runs.

## Decision

### A workstream has one mode, on one session (A1, A2, A3)

- `workstreams.mode` is `conversation`, `pairing` or `pipeline`. The
  workstream's **main tile** shows that mode: a Copilot session tile, a Pair
  Pilot tile, or a **Pipeline** tile. Other tiles (terminal, Repo Explorer,
  files) are helpers and don't change.
- **Every mode drives the same Copilot session.** Pair Pilot keeps its id in
  `pair.sessionId`; the others in `copilot_session_id`. A pipeline run gives a
  workstream with no session yet a new id (`pipelines::session_of`).
- The main tile's **type is the source of truth** for the mode a switch
  leaves; the column follows it. The migration that adds the column sets it
  once: a workstream whose only Copilot tile is Pair Pilot is in Pairing, the
  rest in Conversation.

### Choosing and switching (B1–B4, C1–C4)

- The **Start dialog** (ADR 063) starts with a mode switch — Conversation,
  Pairing, Pipeline — and Conversation is preselected every time. A Pipeline
  start asks for a template, the inputs it declares (the goal, and a brief
  when branching off, fill the main one) and **when it runs**: now, when I
  press Run, or on a schedule. "New workstream from here" offers the same
  modes, independent of Brief / Full conversation. The one box and the phone
  still start Conversations. The "New pairing workstream" button is gone, and
  so is the old new-workstream form: the sidebar's `+` opens the Start dialog
  (one place to start anything). Its **Works in** gained **An existing
  worktree** (one of the repository's worktrees from `git worktree list`,
  used as it is, `workstream_type = import_worktree`, never removed by an
  undone start; `ws.branch_off place=existing worktree=<path>` for agents).
  Starting on an existing Copilot session at creation was dropped: link the
  session to a tile instead.
  `handoff::record` makes the main tile of the chosen mode in the same
  transaction as the workstream, and a run chosen for *now* starts right after.
- **One mode control** on the main tile's header switches to any other mode,
  in place (`session-switch.ts::switchMode`, generalising ADR 053): refuse
  while the side being left is mid-turn, stop its process (close the
  terminal, release Pair Pilot), wait until no process holds the session, then
  `pipelines::set_mode` records it. Only the workstream's **main tile** (its
  Pipeline tile, else its oldest Copilot session or Pair Pilot tile) has the
  control and may switch: a helper Copilot tile would change the mode without
  pausing the run. One switch at a time per tile, until the new side's process
  has launched; a second one meanwhile is refused. Pausing the run, switching the tile and
  recording the mode are one transaction, and the stored session id survives
  a config the UI built from an older copy of the tile. Leaving Pipeline stops
  nothing in the UI: the backend **pauses** the run, refusing while a step is
  running. A run at
  a gate pauses too, so approving it from another mode (or the phone) starts
  nothing until the workstream is back in Pipeline; switching back goes on at
  the next step. A run only starts, and a paused one only goes on, while its
  workstream is in Pipeline mode and not archived.
- **The agent is told** (C4). Pairing keeps ADR 053's note on the first
  message. Conversation starts the CLI with a one-line note (`-i`) saying it is
  back in the CLI. Entering Pipeline marks the tile (`switch_note`), and the
  next step's prompt opens with "step n of N of the <template> pipeline".
- `ws.mode` in the agent CLI relays the same switch to the app's UI (as
  `pair.switch` does); a session can't switch its own workstream.

### Pipelines (D1–D9, Round-2 A1)

- **Templates** are data: built-ins in `src/domain/pipeline-templates.json`
  (`one-task`, `feature`), shared by the TypeScript and Rust engines; user
  templates are YAML files in `~/.workstreams/pipelines/` (or
  `$WORKSTREAMS_PIPELINES_DIR`), checked by the Rust validator with
  `deny_unknown_fields`; the file stem is the id and a built-in id is refused.
  Listing shows invalid files with their errors. `workstreams pipeline
  validate|list` checks them without the app; the `create-pipeline` skill
  writes them; **Save as template** writes one from a run.
- **A step** is a prompt turn (it may name a skill, model, whether the agent
  may ask, retries, a fail marker, files it requires or produces) or a gate
  (approve, or request changes, which re-runs the step before it and comes
  back). There are no branches, conditions, loops or shell steps. Event
  prompts (`after:<step>`, `run:wait|fail|finish`, `event:<id>`) are extra
  turns, as in ADR 049.
- **The engine** generalises the feature-run engine: one state machine with
  the same JSON shape in `src/domain/pipeline-engine.ts` and
  `src-tauri/src/pipeline_engine.rs`. A run can **start at a later step**:
  earlier steps are skipped and the log names their files that already exist
  in the session (C3). That choice belongs to a run that starts now: Run now
  and scheduled runs always start at the first step.
- **The runner** (`pipelines.rs`, on ADR 046's `periodic_runner`) runs one
  run per workstream, in its folder, as turns of its session. Before each
  spawn it checks no other live process holds the session; if one does, the
  run pauses with "the session is open in another tile" (Go on resumes it).
  Gates, questions and failures post to the Inbox (mandatory) and the phone;
  a finished run posts its last answer, which is how **One task** reports back.
- **Triggers**: Run now, or a schedule with the Periodic presets
  (`pipeline_schedule.rs`, ticking every 20 s): at least every 5 minutes, in
  local time, always in the same workstream and session; a time missed while
  the app was closed or asleep is not caught up; a due time while the
  workstream is in another mode, a run is going or the session is open
  elsewhere is recorded as skipped; three starts in a row that fail pause the
  schedule with an Inbox item. Settings and schedule are saved together
  (`pipeline_schedule::configure`), so no tick sees one without the other.
  Archiving or deleting a workstream pauses its schedule and stops its
  current run, killing a running step's process tree.
- **The Feature template** keeps the feature-run stages (Grill, Spec ·
  Acceptance, Plan, Implement, Review, Validate), gates (Grill, Acceptance,
  Plan — off by default — and an always-on Before ship) and event prompts; a
  parity test holds its prompts to the old stage instructions. Its worktree
  is the one chosen when the workstream starts: there is no child
  "feature: <name>" workstream any more.
- **The Pipeline view** is the main tile of a Pipeline workstream: the
  template's steps and their state, the gate banner (approve, request changes,
  answer, retry, resume with instructions, stop), the run's log by step, past
  runs, the schedule, Settings (steps and gates on or off, models, asking,
  phone notices, event prompts) and the plan graph when the session has todos.
  With no pipeline yet it asks for one, including the step to start from.

### Seeing and acting from elsewhere (D11, E1)

- The **sidebar** shows each row's mode icon and a Pipeline workstream's
  current step or "Waiting for you".
- The **phone** gets `mode` and `pipeline: {headline, waiting}` on each
  published workstream (additive at schema version 2). Each Pipeline
  workstream has one thread, `pipeline:<workstream id>`: a message answers the
  agent's question; "approve", "stop" and "run now" act on the run, and the
  phone app offers them as one-tap buttons. The thread's link names the
  current run and its open gate, and the reply carries the run it was meant
  for: gate ids start again in every run, so a reply sent before the run moved
  on, or before another run started, is refused. "stop" works mid-turn too.
- The agent CLI has `pipeline.templates|start|list|get|run_now|schedule|
  approve|request_changes|answer|retry|resume|continue|stop|kill_step|
  update_config`, `ws.mode`, and `ws.branch_off work_mode= template= when=
  frequency= start_at=`; the `pipeline` skill teaches them.

### What was removed (D9, D10)

Feature runs (engine, runner, Plan tile run tab, dialog, `feature_run.*`),
Periodic session tiles and their schedules UI and runner (`schedule.*`), and
goal loops (runtime, Goal Loop tile, `workstreams loop`, the `create-loop`
skill and the `github-copilot-sdk` crate). On first start the app copies the
database to `<db>.before-pipelines.bak`, then drops their tables and removes
Periodic and Goal Loop tiles; nothing is dropped if the copy fails. Loop YAML
files in session folders are left alone. The Plan tile stays, for reading the
grill, spec, acceptance tests, plan and its graph.

## Consequences

- One runtime and one engine instead of three; a fourth way of working is a
  template, not a feature.
- A Conversation can turn into a pipeline mid-way without losing its context,
  and a pipeline can be stepped into and resumed.
- Two processes never write one session: a run pauses rather than spawn while
  another tile holds it, and switching waits for the session to be free.
- Users with feature runs, schedules or loops lose them (there were none in
  use); the backup keeps the rows.
- Pipelines have no events beyond time yet (PR comments, CI failures, phone
  messages): that is the monitoring mode left for later.

## Update: events, notify-when, Notify steps and limits (monitors, Phase 1)

The monitors-as-pipelines feature (`files/features/monitors-as-pipelines/`,
to be recorded in ADR 067) extends this ADR's engine without changing how
One task and Feature run:

- A template may declare `trigger: {event, subject}` (`sync_problem`,
  `pr_event`, `ado_run_failed`) and a `topic`. A thread whose settings run
  **On an event** (`config.trigger`) subscribes to that source and subject;
  `pipeline_events::deliver_event` (the router the native pollers call)
  queues each event in `monitor_events` (deduplicated per thread) and starts
  a run with every queued event as `config.batch` (`{{events}}`,
  `{{event_count}}`) when the thread is idle, in Pipeline mode and under its
  cap; otherwise the events wait for the run's end or the switch back.
- A prompt step may set `notify: always | never | marker` (`notify_marker`,
  `quiet_marker`, `level`); a **notify** step posts `text` with no Copilot
  turn; a step may run only when an input has a value (`when_input`). When any
  step notifies, the run's end posts nothing more.
- `config.limits` (`cap24h`, `timeoutMinutes`, `keepRuns`; defaults 10, 60,
  10 for event threads) cap event-triggered runs in 24 hours (an event over it
  is recorded as skipped with the reason), stop a step at the timeout, and
  trim old runs.
- Phase 2 (sync server): a monitor thread's settings gain `mutes` (event
  kind → muted until; an event whose `payload.kind` is muted is not delivered
  to that thread, `Delivery.muted`) and `thresholds` (read by its source). A
  template input marked `secret` (the monitor key) reads `••••••` in the agent
  CLI's output, and a masked value written back keeps the saved one. The sync
  monitor's settings are migrated into a Sync server thread on first start,
  after a `<db>.before-monitors.bak` backup shared by the later sources
  (`monitor_migration.rs`).
- Phase 3 (PR reviews): a mute key covers its kind and every kind under it,
  part by part, whatever the case (`vote` covers `vote:Ana:10`); a mute with
  no end is `FOREVER` (9999-12-31, safe in JavaScript). A Notify step can say
  `inbox: false`: it tells the phone only, because its events' source keeps
  their Inbox entries (the PR reviews template, whose events stay in the
  Inbox's Pull requests view). A template can set a new thread's `phone`
  (none, finish or every; default every): PR reviews says `none`, since PR
  events never went to the phone. The PR reviews template gains a `watch`
  input (reviewer, author, both). `pr_inbox` polls the repos PR reviews threads
  watch and records an event only when a thread took it; the PR inbox's repos
  are migrated into threads working in the repository itself, with the old
  global mutes in each and phone notices off.
- Phase 4 (ADO pipelines and triage): `ado_monitor.rs` reads the pipelines
  watched from ADO pipeline watch threads (`ado_watchers` keeps each thread's
  no-replay point; `pipeline_watches` became the state-only `ado_pipelines`).
  `pipeline_inbox` polls each watched pipeline once and delivers one
  `ado_run_failed` event per failed run, the runs of one poll as one batch
  (`pipeline_events::deliver_batch_to`). In failure-report mode,
  `pipeline_digest` builds the report on the thread's `schedule` input (an
  input kind validated like ADR 047 schedules) and delivers it as one event.
  A prompt step may say `entry: triage`: its ISSUE or inconclusive answer
  becomes the Inbox's triage entry (Fix in a new workstream = a branch-off
  from the thread with the answer as its brief; Open thread). Before each
  turn, a runtime `prepare` hook gives an ADO thread with a repo its own
  long-lived worktree (made once, `monitor/<slug>`) and brings it to the
  default branch's tip when clean, or notes in the prompt and log that it has
  local changes. The Inbox keeps `pipeline_events`, `pipeline_digests` and
  `pipeline_triages` as its views, written only for what a thread took. The
  Pipelines dialog, the triage cap, the headless triages and the
  `inbox.pipeline*` / `inbox.triage*` commands (now hints to `pipeline.*`)
  are gone; old watches migrate into threads (`migrate_ado`).
