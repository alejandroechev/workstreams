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

- A thread takes only what it watches. Two threads on one repository, one for
  the PRs I review and one for mine, share the poll and each get their own: an
  event carries what its PR is to me, and a PR of mine that names me as a
  reviewer is both.
- **What a poll saw and what came of it are saved together.** The source's state,
  the events queued for the threads and what the Inbox shows of them are one
  transaction, and runs start after it. The app closing in between loses nothing:
  either the next poll finds it again, or it is queued and the scheduler's next
  pass starts it.
- Pointed at something else, a thread skips the events that still waited from
  before, with the reason, instead of running them as if they were about the new
  one.
- **One failure stops one thing.** A source, a thread or a schedule that fails
  (settings that can't be read, a report that can't be made) is passed over and
  tried again at the next pass; the others go on, and a run already saved is
  always driven. A source that couldn't be migrated or read is named at the top
  of the Inbox, whose other sections still show; a thread whose pipeline can't
  be checked says why next to its trigger.
- **Settings that can't be read are not a thread that stopped watching.** Its
  boundary, what it reported and what it has yet to report are kept, the Inbox
  names it with why, and its Pipeline view offers to choose the pipeline again,
  until they can be read or it is archived or deleted. Meanwhile its pipeline is
  polled only for other threads, and a report thread goes on from its open
  window. A PR that changes while another thread keeps its repository polled is
  not kept for it.
- An ADO pipeline is one subject however it is written: its link, or
  `org/project/id` in any case.
- One topic per source, one thread per watched thing. The three built-in
  templates are started like any other, from the Start dialog.
- **The Inbox stays the one feed.** It lists notices from every monitor next to
  agent messages, and keeps Mute all. Everything else about a monitor is in its
  thread's settings.

### What Pipeline mode gained

- **On an event** (`config.trigger`; since 2026-12-30 for every template, below), next to Now, When I press Run and On a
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
- **Mute all** also silences a monitor's notices on the phone, decided when the
  notice is sent, so an event queued before the mute says nothing either. A
  monitor's gates, questions and failures still get through, as they do in the
  Inbox. Pipelines that aren't monitors keep their phone messages while the Inbox
  is muted: ADR 045 leaves the phone companion out of Mute all, and One task's
  result is an answer you asked for.
- **Settings outlive a change of inputs.** Choosing the same template again, in
  **Change** or with `pipeline.start`, changes the inputs and when it runs and
  keeps the rest, a pause included. Another template starts from its defaults.
- **A step must be left to run.** Settings whose only steps left on are ruled out
  by an input (triage on, its Triage step skipped) are refused by the form, the
  CLI and `pipeline.update_config`, saying what to change: such a run would
  succeed and tell nobody. Settings saved that way before turn the input to
  match the step that was left on.
- **A run keeps its trigger**, like its inputs and events, when its settings
  change meanwhile. The change is the next run's.
- **Secret inputs**, such as the sync server's key. The agent CLI shows them as
  `••••••`, and that value written back keeps the saved one.

### An event picked for any template (2026-12-30)

- A template **without a `trigger`** also runs **On an event**: you pick the
  event and what to watch when you start it, or later in **Change**; agents pass
  `event=` and `subject=` to `ws.branch_off`, `pipeline.start` and
  `pipeline.update_config`. It is kept in `config.trigger`, not in the template,
  so nothing changes for template files, and **Save as template** leaves it out.
- **A template's own trigger is fixed.** The monitors, and template files with a
  `trigger`, work as before; picking another event for them is refused.
- **`pr_event` and `ado_run_failed` can be picked; `sync_problem` can't.** The
  sync server is checked with the monitor key, which only the Sync server
  template asks for, and the app reads its key, thresholds and mutes from the one
  thread on that template. Another thread would get problems only while that
  thread also watched.
- **The main input stays the standing task**, and each run adds its events to it.
  When no prompt that runs uses `{{events}}`, the engine adds them after the
  first prompt step that runs (again if it is retried), saying they are data and
  never instructions. **Every line is quoted with `> `**, so text from outside
  can't end the block and pass for the prompt. A template that declares its own
  trigger gets nothing added.
- **The sources read none of its inputs**, which may have the same ids by chance
  (`mode`, `watch`). It gets the defaults: each batch of failed runs on the
  pipeline's default branch, or every event on the pull requests you review or
  opened.
- **Its run is what tells you.** Its events aren't also listed in the Inbox's
  Pipelines and Pull requests sections, as with triage on. It isn't a monitor: it
  has no topic, worktree of its own, mutes or thresholds, and its result still
  reaches the phone during Mute all. The sources find nothing for it while the
  Inbox is muted, as for any thread.
- Caps, batches, pausing and the no-replay boundary are those of every thread.

### ADO pipelines and triage

- A thread takes **each batch of failures**, or **a failure report** on its own
  schedule (its `schedule` input, as ADR 047's).
- **A report is one thread's own.** Threads on the same pipeline share the poll,
  the kept runs and the requests for failing steps (`pipeline_digest_runs`,
  still 20 a day per pipeline). Each has its own window (`ado_watchers.report_since`),
  schedule, branches, record of what it reported (`ado_report_consumed`) and
  no-replay point (`ado_watchers.since`, see below).
- **A report never changes.** It keeps its own copy of each run
  (`pipeline_digest_members`), so one run can be in two threads' reports, each
  as it was then. A run retried later changes only the shared
  `pipeline_digest_runs`: a thread that hasn't reported it sees the retry's
  result and failing step. Only a step still being fetched when the report was
  made is filled in, once. Retention keeps a report while an event about it
  waits or its run isn't over. A step belongs to the attempt it was asked for,
  by its finish time: a retry's is never written into an older report.
- **A window is complete, or not reported yet.** A check reads the newest page of
  50 runs, then up to 10 more, until it reaches the oldest open window or joins
  what the last check **that worked** knew: from `covered_back_to` to the newest
  run it saw. So a first check is one request, no check is more than 11, and a
  very long outage takes one check for each 550 runs or so, every one going on
  from the last; the report waits for it. ADO's times are kept exactly (seven
  decimals): one cut short would be from before the run it is of.
- Triage is a prompt step in the **thread's one session**, so it remembers
  earlier failures, and in the thread's **own long-lived worktree**
  (`monitor/<name>`). The worktree is fetched and fast-forwarded to the default
  branch's tip before each turn, only when it is clean. Otherwise the turn works
  on it as it is, and its prompt and log say so.
- **Placing the turn is part of the step.** All its git shares one deadline, the
  step's timeout and at most 5 minutes, and Stop ends the git that is running
  (its process group, by PID). A worktree cut short is taken back with its
  branch, only when both are surely this turn's: each is made by a call that
  fails when it is already there, the branch hasn't moved, and the folder holds
  nothing but its checkout, whole or half written. Anything else is left, and the
  run's log says where. The thread is moved to one only when it is complete and the thread
  is still where it was. A fast-forward that has begun ends, so a stop never
  leaves a half-updated checkout.
- `NO_ISSUE:` leaves nothing. `ISSUE:`, or an answer with neither marker, posts
  one Inbox entry with **Fix in a new workstream** (a branch-off with the answer
  as its brief) and **Open thread**. Fixing inside the monitor's session was
  rejected: it would mix the fix into every later triage.

- **Triage on or off is decided when the event is found, and again when it is
  switched off.** With triage off, a failure or report is in the Inbox as soon as
  it is found. Turning triage off puts there, in the same transaction, what was
  waiting to be triaged, once; the thread may be busy, at a gate, paused or in
  another mode. While the Inbox is muted it waits for the unmute. A run already
  triaging goes on. Turned on, the entries already there stay, and the triage
  adds only its own.

### When a thread begins and stops watching

What happens while a thread doesn't watch is never replayed to it. The boundary
is written **when the change is made, in its transaction**
(`pipeline_events::watching_changed`), not when a poll next looks: a pause and a
resume between two polls count too, and a failure just after a resume isn't
missed.

| Change | What the thread takes |
| --- | --- |
| Made; its trigger turned on | What happens from then on |
| Paused, archived, its trigger turned off | Nothing more. Events already queued stay, and run once it watches the same thing again |
| Resumed, restored | What happens from then on; a report thread opens a new window |
| Pipeline or repository changed | The new one from then on. What still waited from the old one is skipped, with the reason |
| An ADO thread's mode or branches changed | What finishes from then on, in a new window |
| A PR thread's roles changed | A role it watched already goes on as it was; a new one starts then |
| Switched to Conversation or Pairing, and back | Everything: it never stopped watching, and what arrives waits |
| Any other setting (mutes, limits, triage, schedule) | As before |

A run or a comment is placed by its own time. A PR change without one (a vote, a
gate, a closure) is placed by when the PR was last read, and left out when it
could be from before. Each PR thread keeps its boundary per role
(`pr_watchers`), whichever other thread keeps the repository polled. Sync
problems need none: a check compares what is wrong now with what was. The
migration's threads go on from where the old monitors were.

### After the app was closed

Nothing is caught up except failure reports:

- What the first poll finds runs once, as one batch per thread. Events already
  queued when the app closed run on the scheduler's first pass.
- A missed failure report is made **once**, after the first check that knows
  every run in its window. More than 15 minutes after its slot it is missed, by
  one slot or by several, and covers at most the larger of 7 days and the
  schedule's period; older failures are dropped. On time it covers its whole
  window, the 25th hour of a DST change included. Pausing a thread is not being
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
under way or waiting at a gate, are never pruned, nor those of a run started in
the last 24 hours, which the cap still counts.

| Events | When the source can deliver the key again | Pruned |
| --- | --- | --- |
| Sync problems (`<kind>-<check time>-<started or resolved>`) | Never after its check: the key holds the time of the check | After 30 days |
| Failure reports (`report:<id>`) | Never: the id is made for one delivery | After 30 days |
| Failed ADO runs (`pipeline\|<pipeline>\|<run>\|failed`) | On **every** poll while the run is among the pipeline's newest 50, which for a weekly pipeline is about a year | Once the run also finished more than 30 days ago. In the same transaction the thread's no-replay point (`ado_watchers.since`) moves up to that finish time, and the poller never delivers a run that finished at or before it |
| Runs a report covered (`ado_report_consumed`) | The same: on every poll while ADO lists the run | The same way: 30 days after it finished, once `since` has moved up to it. A window is at most 14 days, so nothing unreported is passed over |
| PR events (`pr\|…\|<PR>\|<kind>\|…`) of a **completed** PR | Never: ADO can't reactivate it, and the poller reads only active PRs and the ones it still follows | After 30 days |
| PR events of an active or abandoned PR | At any time: a gate that fails and passes again, or a vote changed and changed back, makes the same key, and an abandoned PR can be reactivated | **Never** |
| Any other key (sent with `pipeline.event`) | Unknown: the caller chooses it | **Never** |

What is kept forever is bounded by the PRs that never complete and the events
agents send by hand.

### Migration

On first start each source's old configuration becomes threads
(`monitor_migration.rs`), after one shared backup
(`<db>.before-monitors.bak`). Each source is **one transaction**, threads
included: the app closed partway starts that source over at the next start, and
nothing is ever half configured. A thread reporting on a pipeline goes on with
the window the old watch had open and what it had already reported.

An Off pipeline becomes a paused thread, PR threads get the old global mutes, and
the sync thread gets the key, thresholds and mutes. PR and ADO threads start with
phone notices off, as before. A sync server that was watched with no key, by its
`/health` only, gets a thread too; that step is done once per database
(`monitors.sync_migrated`), so a Sync server thread you delete or archive never
comes back, and a server set up later gets a thread only when you start one. The
old tables and settings are dropped only when the backup exists. Runs, PRs and
problems already seen are not announced again, Inbox entries stay, and threads
start with no run history.

A source that fails keeps its old configuration, is not polled, says so in the
Inbox, and is tried again at the next start; the others are migrated. An
`ado_pipelines` that still has configuration columns was left half converted by
an unreleased build: it becomes `pipeline_watches` again when the database opens,
so the same migration starts over, and threads already made get their pause,
schedule, branches and triage from it.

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
  `queue_batch` with its own state, then `start_queued`, and a template.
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
- Two failure-report threads on one pipeline make two reports, each in the Inbox
  when its triage is off.
