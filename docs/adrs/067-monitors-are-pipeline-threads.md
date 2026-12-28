---
id: "067"
status: Accepted
date: 2026-12-28
---

# ADR 067: Monitors are pipeline threads

## Status

Accepted (2026-12-28). Implements `files/features/monitors-as-pipelines/`
(grill, spec, acceptance tests, plan `monitors-as-pipelines-4b7e2d`). Extends
the engine of [ADR 064](064-modes-and-pipelines.md) and uses the topics of
[ADR 063](063-topics-and-starting-workstreams.md). **Supersedes**
[ADR 036](036-pr-inbox-mutes.md) (global PR mutes) and, in part:

- [ADR 030](030-ado-pr-inbox.md) and [ADR 031](031-pr-inbox-event-stream.md):
  the per-repo opt-in and watch mode. The poller, its baselines and its
  events stay.
- [ADR 038](038-pipeline-notifications.md): the Pipelines dialog, its modes
  Off, Successes and Both, and choosing a pipeline's repo.
- [ADR 040](040-sync-server-monitoring.md): the panel and the settings in it.
- [ADR 045](045-pipeline-digest-and-inbox-mute.md): where a report is
  configured and who receives it. Mute all is unchanged.
- [ADR 047](047-failure-reports-and-headless-triage.md): headless triage,
  Triage now, the triage cap and Open in new workstream. Report schedules and
  their catch-up stay.

## Context

The app had three monitors: ADO pipeline watches (with failure reports and
triage), the PR inbox and the sync server monitor. Each had its own
configuration screen, runtime and rules, outside topics and outside Pipeline
mode. A triage ran in a throwaway session, so it could not remember that it had
seen the same failure the day before.

Pipeline mode (ADR 064) already had what a monitor needs around an agent turn:
one session, a run history, settings, a schedule, a phone thread and an agent
CLI. It lacked a way to start on something other than time.

## Decision

### Pollers are event sources; threads decide

- The native pollers stay, app-wide, with their token, cadence, request caps,
  baselines and tombstones. **No thread polls.** Each watched pipeline, repo or
  server is asked once per poll, however many threads watch it, and nothing is
  asked when no thread does.
- Each finding is an event with a source, a subject and a dedup key.
  `pipeline_events` stores it in `monitor_events` for each thread subscribed to
  that source and subject, and starts a run.

| Source | Subject | Poller | Template and topic |
| --- | --- | --- | --- |
| `sync_problem` | `server` | `sync_monitor.rs` | Sync server |
| `pr_event` | the repository's project id | `pr_inbox.rs` | PR reviews |
| `ado_run_failed` | `org/project/definitionId` | `pipeline_inbox.rs`, `pipeline_digest.rs`, `ado_monitor.rs` | ADO pipeline watch, in *ADO pipelines* |

- One topic per source, one thread per watched thing. The three built-in
  templates are started like any other, from the Start dialog.
- **The Inbox stays the one feed.** It lists notices from every monitor next to
  agent messages, and keeps Mute all. Everything else about a monitor is in its
  thread's settings.

### What Pipeline mode gained

- **On an event** (`config.trigger`), next to Now, When I press Run and On a
  schedule.
- **Batches.** What one poll finds is one batch, so one run (`{{events}}`,
  `{{event_count}}`). Events that arrive during a run, or while the thread is in
  another mode, wait and run as one batch afterwards. Schedules still skip.
- **Notify-when** on a prompt step: always, never, or when the answer starts
  with a marker. A run whose steps notify nothing ends without a trace.
- **Notify** steps post without a Copilot turn. `inbox: false` tells the phone
  only, for a source that keeps its own Inbox entries (PRs, and ADO runs and
  reports with triage off).
- **Limits** per thread: 10 event runs in 24 hours, 60 minutes a step and 10
  past runs, unless changed. An event over the cap is recorded as skipped, with
  the reason. The cap counts runs from the events they took, so it holds when
  older runs were already trimmed.
- **Mutes** (event kind → until when, matched part by part: `vote` covers
  `vote:Ana:10`) and **thresholds**, read by the source.
- **Secret inputs**, such as the sync server's key. The agent CLI shows them as
  `••••••`, and that value written back keeps the saved one.

### ADO pipelines and triage

- A thread takes **each batch of failures**, or **a failure report** on its own
  schedule (its `schedule` input, as ADR 047's).
- Triage is a prompt step in the **thread's one session**, so it remembers
  earlier failures, and in the thread's **own long-lived worktree**
  (`monitor/<name>`). The worktree is fetched and fast-forwarded to the default
  branch's tip before each turn, only when it is clean. Otherwise the turn works
  on it as it is, and its prompt and log say so.
- `NO_ISSUE:` leaves nothing. `ISSUE:`, or an answer with neither marker, posts
  one Inbox entry with **Fix in a new workstream** (a branch-off with the answer
  as its brief) and **Open thread**. Fixing inside the monitor's session was
  rejected: it would mix the fix into every later triage.

### After the app was closed

Nothing is caught up except failure reports:

- What the first poll finds runs once, as one batch per thread. Events already
  queued when the app closed run on the scheduler's first pass.
- A missed failure report is made **once**, after the first check that knows
  every run in its window. It covers at most the larger of 7 days and the
  schedule's period; older failures are dropped. Pausing a thread is not being
  closed: resumed, it starts a new window.
- Ordinary schedules plan their next time and run nothing.
- An event run that was **between turns** (a Notify step about to post) goes on.
  A Copilot turn that was cut off stops at a failure gate with Retry and an
  Inbox entry, as any pipeline does (ADR 064), and new events wait behind it.
  Running it again without asking was rejected: a cut turn may have done part of
  its work.

### Pruning events

`monitor_events` is also each thread's memory of what it has taken, so a row
may only go when its source can never deliver that key again.
`pipeline_events::prune` runs at start and hourly, with the Inbox's retention.
It considers only events that were handled (skipped, or taken by a run that is
over) and received more than **30 days** ago. Queued events, and those of a run
under way or waiting at a gate, are never pruned.

| Events | When the source can deliver the key again | Pruned |
| --- | --- | --- |
| Sync problems (`<kind>-<check time>-<started or resolved>`) | Never after its check: the key holds the time of the check | After 30 days |
| Failure reports (`report:<id>`) | Never: the id is made for one delivery | After 30 days |
| Failed ADO runs (`pipeline\|<pipeline>\|<run>\|failed`) | On **every** poll while the run is among the pipeline's newest 50, which for a weekly pipeline is about a year | Once the run also finished more than 30 days ago. In the same transaction the thread's no-replay point (`ado_watchers.since`) moves up to that finish time, and the poller never delivers a run that finished at or before it |
| PR events (`pr\|…\|<PR>\|<kind>\|…`) of a **completed** PR | Never: ADO can't reactivate it, and the poller reads only active PRs and the ones it still follows | After 30 days |
| PR events of an active or abandoned PR | At any time: a gate that fails and passes again, or a vote changed and changed back, makes the same key, and an abandoned PR can be reactivated | **Never** |
| Any other key (sent with `pipeline.event`) | Unknown: the caller chooses it | **Never** |

What is kept forever is bounded by the PRs that never complete and the events
agents send by hand.

### Migration

On first start each source's old configuration becomes threads
(`monitor_migration.rs`), after one shared backup
(`<db>.before-monitors.bak`). An Off pipeline becomes a paused thread, PR
threads get the old global mutes, and the sync thread gets
the key, thresholds and mutes. The old tables and settings are dropped only when
the backup exists. Runs, PRs and problems already seen are not announced again,
Inbox entries stay, and threads start with no run history.

### The agent CLI

Monitors have no commands of their own; `pipeline.*` covers them.
`pipeline.start` makes a thread, and `pipeline.update_config workstream=`
changes a saved setting at a time (`when=event` or `manual` for its trigger).
`pipeline.schedule paused=` pauses it, `pipeline.get` shows its template, event
source, inputs, notify-when, limits, mutes and thresholds, and `pipeline.list`
includes threads that never ran. `workstreams agent help` lists the commands.
The removed screens' commands answer with a hint.

## Consequences

- One place to configure, pause and read back each monitor, next to its history,
  and one runtime for all of them. A new source needs a poller that calls
  `deliver_batch_to` and a template.
- Triage remembers, at the cost of a session that grows for months. It relies on
  the Copilot CLI's compaction.
- Copilot turns happen only on events, and each thread's cap bounds them.
- Successful pipeline runs no longer notify: a pipeline that was watched for
  successes, or for both, becomes a thread on its failures.
- A batch posts one notice that lists its events, so two sync problems found by
  one check share an Inbox entry.
- A monitor whose turn was cut off by closing the app waits for the user. Its
  Inbox entry says so.
- `monitor_events` grows slowly for PRs that stay open for ever.
