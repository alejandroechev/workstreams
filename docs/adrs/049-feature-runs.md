---
id: "049"
status: Superseded
superseded_by: "064"
date: 2026-12-04
---

# ADR 049: Feature runs

## Status

**Superseded** by [ADR 064](064-modes-and-pipelines.md) (2026-12-24): feature runs became the built-in Feature pipeline template, run in the workstream itself (no child workstream). The live plan graph of ADR 050 stays.

Accepted (2026-12-04). Builds on the headless runner of
[ADR 046](046-headless-periodic-sessions.md), the grill Answer mode of
[ADR 034](034-grill-answer-mode.md), Acceptance Review of
[ADR 037](037-acceptance-review-mode.md), the agent CLI of
[ADR 026](026-agent-driven-workstreams.md), agent messages in the Inbox of
[ADR 041](041-agent-messages-and-inbox-retention.md) and the phone companion of
[ADR 033](033-phone-companion.md). Milestone 1 (US-1…US-11 of
`files/features/feature-runs/spec.md`); the live plan graph and its drill-down
(M2) are [ADR 050](050-live-plan-graph.md).

## Context

A feature is built by hand in one interactive session: `grill-me`, then
`after-grill` (spec, acceptance tests, plan), the implementation,
`adversarial-review`, `validate-acceptance`, and pushing or opening a PR. The
user wants to hand an idea to that same chain and have it run headless,
stopping only where they choose, with their own prompts at the moments they
name, and to see where any feature is in the flow from the Plan tile.

The loop engine (ADR 021/022) is a goal loop, not a stage list, and is unused
in practice. The headless runner of ADR 046 already runs one non-interactive
Copilot turn on a session (`--session-id` first, `--resume` after), streams its
JSONL, and recognises `NEEDS INPUT:`.

## Decision

### A run is a fixed list of stages in one session

Idea → Grill (`grill-me`) → Spec · Acceptance · Plan (`after-grill`) →
Implement → Review (`adversarial-review`, at most 3 rounds) → Validate
(`validate-acceptance`) → Ship (the run's event prompts). Every stage is a turn
of **one** headless Copilot session: the first turn creates it with
`--session-id=<S>`, every later one resumes `<S>`, so each stage has the
earlier ones' context and the feature files land in that session's
`files/features/<name>/`. Each stage but Ship may be **skipped**; a skipped
stage fires no "after" event prompts. **Ship can't be skipped** (the dialog,
both config validations and the CLI refuse it): its event prompts may push or
deploy, so they only run past the before-ship gate when that gate is on. With
Grill skipped, the Spec · Acceptance · Plan prompt says there is no
grill-me.md and does **not** invoke after-grill (it needs a grill): the agent
writes spec.md, acceptance.md and plan.md (todos in SQL) from the idea itself,
following the after-grill and feature-plan formats. Stages use the run's model unless the config
overrides it per stage (`--model` is added unless the configured command sets
one); the review prompt keeps adversarial-review's rule that the reviewer is
from the other model family. The Implement prompt asks the agent to commit its work
to the run's branch as it completes each todo, with the todo id in each commit
message (a commit only: pushing and PRs stay with AGENTS.md). **No stage prompt adds a rule about pushing, PRs or deploys**:
the repository's AGENTS.md governs. There is **no time limit** on a stage
(the runner's timeout is not applied) and **no cap** on concurrent runs.

### The engine is pure, in TypeScript and in Rust

`src/domain/feature-run-engine.ts` and `src-tauri/src/feature_run_engine.rs`
implement the same rules and prompt texts as pure functions over a run's state:
a queue of steps (enter a stage, a stage's turn, an event prompt, finish a
stage, finish the run). `advance` applies the internal steps, `beginStep` hands
out the next Copilot turn, `completeStep` applies its outcome, and each person's
action (approve, request changes, answer, retry, resume, stop) is a function too.
The memory backend drives the TS engine with a fake Copilot (E2E); the native
store drives the Rust one. Both keep the same JSON shape, so the UI reads either.

A running turn keeps a **snapshot** of what its prompt was built from (every
gate and whether the agent may ask), so a mid-run config edit never changes
how the outcome of a started turn is read. Event prompts on a trigger run one
at a time from a `fire` step that picks the next one not run yet from the
config of that moment, so edits (order, additions, removals) to prompts that
haven't started apply. A prompt runs at most once per activation of its root
trigger, across its whole chain (`activations`), so trigger edits mid-chain
can't loop (a → b → a). Nothing advances while a turn is unresolved (its end
couldn't be stored): the runner stops there until Kill stage or the next app
start resolves it.

Every gate has an **id** (`g1`, `g2`, …): notifications carry it, and every
gate action — approve, request changes, answer, retry, resume; desktop, CLI
`gate=`, phone reply — **must** name the gate it was made for; one without it,
or for a gate that is no longer open, is refused ("That gate was already
handled…"). **Stop** is run-level (no gate id); **Kill stage** names the turn
it means (`engine.execution`, a counter per handed-out turn) and is refused
once that turn ended. The engine only resumes a session (`--resume`) on
positive evidence that it exists: the CLI's session-start signal
(`Progress::SessionStarted`), stored the moment it arrives, apart from how the
turn ends — an answer or exit code 0 is not evidence; the runner reads every
output line (none is dropped between checks) and merges the evidence into
whatever end it records.

### Gates, questions and failures

- **Gates** per run: Grill (default on), Acceptance (on), Plan (off) and Before
  ship (on). A run waiting at a gate shows the stage in yellow, a "Waiting for
  you: <gate>" banner, a "needs you" sidebar badge, one Inbox needs-you item
  and a phone message (per the setting). The **grill gate** continues when you
  finish the round in Answer mode; the **acceptance gate** when you approve in
  Acceptance Review (an *Approve — the run continues* button). **Request
  changes** re-runs the stage in the same session with your text and returns to
  the gate — the revision carries the gate it was asked at (`reopen`) and
  reopens it on success even if that gate was turned off meanwhile, so no
  revision at Before ship releases the ship prompts unapproved. **Stop run**
  ends the run and keeps its worktree and branch. A gate waits indefinitely.
- With the **grill gate off** the grill prompt tells the agent to answer every
  question with its Recommendation, Blocking ones included, recorded as
  `reco (auto)`. With the acceptance gate off the plan prompt approves the
  tests and goes on to the plan in the same turn.
- **"Let the agent stop and ask me"** on: a reply starting `NEEDS INPUT:` waits
  like a gate with a reply box; the reply resumes the session. Off: every prompt
  says "decide and state your assumption", and a `NEEDS INPUT:` reply is logged
  as an assumption while the run goes on.
- A stage that **crashes** is retried once automatically; a second failure, an
  answer that can't be read, or a review answering `REVIEW FAILED:` after round
  3 opens a **failure gate** (Retry stage / Resume with instructions / Stop run)
  that fires the "when the run fails" event prompts. **Kill stage** (shown only
  while a stage runs) kills the turn's process group by PID, marks the stage
  failed and opens the failure gate *without* those prompts. An explicit Kill of
  a report prompt (when waiting / when the run fails) also opens a failure
  gate without those prompts, and keeps the gate the run waited at
  (`previous`, with its continuation): Retry or Resume runs the prompt again,
  then that gate is back. Report prompts that fail on their own stay
  report-only. A turn launches only while it may still run — not once the
  app quits or it was killed — decided under the lock the kill and shutdown
  take, with the PID registered under it.
- Every planning turn whose end would open the acceptance gate or go past
  planning (an answer, or a question while asking is off; with the acceptance
  gate on or off) first checks that `acceptance.md` exists; without it the run
  stops at a recoverable failure gate (Retry stage). The file is checked once
  more at the Plan→Implement transition (an `acceptance_check` step after the
  after-Plan prompts, which may have removed it), and again on retry or after
  a restart. Acceptance Review opens the discovered `acceptance.md` directly,
  not a path derived from grill-me.md.

### Event prompts

Each has an id, a When (after Spec · Acceptance · Plan / Implement / Review /
Validate, when waiting for me, when the run fails, when the run finishes, after
event prompt `<id>`) and a prompt. They run as extra turns in the run's own
session, in the order listed, before the next stage; a chained prompt runs
after its parent **succeeds** (a readable answer that isn't a question). A
failed prompt is a failure gate and nothing chained to it runs; a prompt that
answers `NEEDS INPUT:` opens a question gate (when asking is on) and the reply
resumes that prompt — with asking off that question is a failure under its
trigger's policy, never a success; an unreadable answer is a failure. A failing "when the
run finishes" prompt opens a recoverable failure gate like any other (which
fires the "when the run fails" prompts) and its chain waits; Retry stage runs
it and then its chain. Only prompts fired "when waiting for me" and "when the
run fails" **report** their own failure, question or kill (logged; no gate, no
chain) — decided by the trigger, not by whether a gate is still open — so
nothing loops. Saving refuses
empty and duplicate ids and chain cycles (the message names the cycle,
`a → b → a`); renaming an id updates the prompts chained to it. The dialog has
quick-add buttons (draft-pr, push, ready, deploy, phone-summary) and **no
presets**.

### Where the code changes, and where you watch it

The dialog offers this workstream's folder (warning first when it has
uncommitted changes), this workstream's worktree (only when it is one), or — the
default — **a new worktree and branch `feature/<name>`**. A new-worktree run
gets a **child workstream** "feature: <name>" (no schema change: the link lives
in the run, `child_workstream_id`), nested under the starting workstream in the
sidebar, that opens with a Plan tile on the run (`{"featureRunId": …}`) and a
Repo Explorer on the worktree; the starting Plan tile lists it with a badge and
a link. A new-worktree run always creates a **fresh** branch: the base (the
origin's branch, else the default branch) is resolved to a commit first, then
one create-only `git worktree add -b feature/<name> <path> <commit>` makes it;
a `feature/<name>` that exists locally or on the remote is refused, and one
made meanwhile fails the start instead of being reused. A run
in the folder or the workstream's worktree stays in the starting Plan tile,
behind a "This session's features" / "Run: <name>" switcher. Every run records
the commit it started from (`base_commit`) as its immutable diff base; the
graph's commits for a run are the whole messages of `base..HEAD`
(`git_todo_commits`), and for an interactive feature the commits `git log
--grep` finds for its todo ids, matched as whole ids.

### The Plan tile shows runs and interactive features alike

A **stage strip** of the seven stages (not started, running, waiting for you,
done, failed, skipped) tops the Plan tile; clicking a stage opens its tab
(Idea → Overview, Grill → Grill, Spec · Acceptance · Plan → Acceptance,
Implement → Graph, Review → Log, Validate → Acceptance, Ship → Changes). For a
run the states come from the run, gated stages are marked "● you", and Kill
stage shows while a stage runs; for an interactive feature they are inferred
from the grill's Status, acceptance approval, the plan's todos, plan.md's
`review_status` and the validation results. A run adds the **Log** (grouped by
stage in stage order; tool calls folded; gate actions, event prompts, errors,
config changes and assumptions typed), **Changes** (the Repo Explorer diff view
in an `exact_base` mode: the commit the run started from vs HEAD exactly, no
merge base, so a reset or rebase can't hide it; other diff views keep their
merge-base behaviour) and **Config** (mid-run edits that apply only to
stages and prompts that haven't started, each logged) tabs. The Graph tab
became a live React Flow graph with a drill-down in M2
([ADR 050](050-live-plan-graph.md)).

### Storage, restart safety, notifications

`feature_runs` keeps each run's config snapshot, workspace, session and engine
state (JSON); `feature_run_log` its typed log. A run left mid-turn when the app
starts stops at a recoverable failure gate ("The app closed while this stage
ran") that keeps what came after it; while the app shuts down, running turns
are killed (bounded wait) and nothing is retried or started. A state that
can't be stored spawns nothing. Inbox needs-you items are posted for every
gate, question and failure whatever the phone setting, **even while the Inbox
is muted** (muting silences alerts, not these), in the run's own workstream
(the child for a new-worktree run) and Plan tile; the body ends with
`(feature-run:<id>)`. Opening the item resolves the run and opens its
workstream at its Plan tile (another Plan tile there bound to the run or to
none — never one bound to another run — or a new one), and focuses the run in
that tile only; such an
item stays openable while its workstream exists. Notification
texts are clipped to 4 000 characters; phone messages follow the run's setting (none / only finish or
fail / every gate, question, failure and finish, the default) on a thread
`feature-run:<id>` named "Feature run: <name>", each tagged with its gate id
(`[g3]`). The thread is published to the phone as a session it may message,
linked to the open gate: a reply answers the agent's question, and "approve"
or "stop" acts on the waiting gate — and is refused when it names no gate or
the run has moved on to another gate since. Each turn gets its own agent identity, scoped to the
run's workstream (`feature-run:<id>` tile), so a run's agent can't act on other
workstreams.

### Interfaces

Tauri commands `feature_run_*` and agent CLI commands with parity:
`feature_run.start`, `list`, `get`, `approve`, `request_changes`, `answer`,
`stop`, `kill_stage`, `retry_stage`, `resume`, `update_config`. The gate
actions require `gate=<id>`; `kill_stage` requires `execution=<n>`; `stop` is
run-level. The CLI scenario
in `src-tauri/tests/agent_cli_scenario.rs` drives them through the real binary.

## Consequences

- The run engine exists twice (TS for the memory backend, Rust for the app);
  their tests mirror each other and the prompt texts are kept identical.
- A run is only as good as the skills it invokes headless; AT-6 (a real run
  with the Copilot CLI) is the check that grill-me and after-grill behave when
  nobody answers them.
- Several Copilot processes and worktrees can run at once, by decision.
- Context grows across stages in one session; the CLI's compaction is relied on.
