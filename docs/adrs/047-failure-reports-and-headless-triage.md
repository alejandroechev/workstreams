---
id: "047"
status: Accepted
date: 2026-11-27
---

# ADR 047: Scheduled failure reports and headless triage

## Status

**Partly superseded by [ADR 067](067-monitors-are-pipeline-threads.md)** (2026-12-28):
triage is a prompt step of the **ADO pipeline watch** thread, in the thread's one
session and its own long-lived worktree, answering `ISSUE:` or `NO_ISSUE:`. The
headless triages and their hidden worktrees, the triage cap, Triage now and Open
in new workstream are gone (old hidden worktrees are still removed after 7 days).
An ISSUE entry offers **Fix in a new workstream** and **Open thread**. Report
schedules, their DST rules and their catch-up still hold.

Accepted (2026-11-27). Supersedes, in [ADR 045](045-pipeline-digest-and-inbox-mute.md),
the global digest time, investigating a digest as one batch and
Auto-investigate (with its follow-ups, claims, reservations and spawn gate),
and the Investigate amendment (2026-11-06) of
[ADR 038](038-pipeline-notifications.md). ADR 045's kept runs, consumed
ledger, failing-step fetch cap, fenced untrusted ADO text and Mute all still
hold. Reuses the headless runner of [ADR 046](046-headless-periodic-sessions.md).

## Context

Daily failures (ADR 045) gave every watched pipeline one global digest a day,
whatever its cadence: an hourly pipeline waited a day, a weekly one was
reported on days it never ran. Investigate (ADR 038, ADR 045) opened an
interactive workstream for every failure, so a flake or an agent-pool outage
cost a workstream and a session to look at, exactly like a real regression.
Auto-investigate added follow-ups into running sessions and a reservation
machine across git and the first spawn to keep that safe, three review rounds
deep.

The Copilot CLI's non-interactive mode (ADR 046) can read the logs and decide
on its own; only the cases that need a person need the Inbox.

## Decision

### Failure report, on each pipeline's own schedule

- **The mode `failure_report` replaces `daily_failures`** ("Failure report" in
  the picker: Off · Failures · Successes · Both · Failure report). Run
  keeping, the consumed ledger and the 20 step fetches per pipeline per local
  day are ADR 045's.
- **A per-pipeline schedule**, stored on the watch (`report_schedule`):
  - `hours:N` (1–23): N hours after entering the mode or the last report;
  - `days:N@HH:MM` (1–14): at local HH:MM every N days, counted from the day
    the window began;
  - `weekly:mon,thu@HH:MM`: at local HH:MM on the chosen weekdays.

  Day and week slots are local wall-clock times through the injectable clock
  and zone (a skipped time resolves to the first instant after it, a repeated
  one to the earlier), so DST moves them with the clock. Out-of-range values
  are refused with a message, in the UI and the agent CLI alike. Entering the
  mode without one gives `days:1@09:00`.
- **Due** when the schedule's first slot after the window began
  (`digest_since`) has come. A window with at least one failed run posts **one**
  unread report entry; one without posts nothing; either way the next window
  starts now, so no window is reported twice. A slot missed while the app was
  closed (more than one slot passed) posts once at the next start, covering
  the gap, capped at the larger of 7 days and the period; runs older than the
  cap are deliberately dropped unreported. The cap applies only to that
  recovery: a normal window (a weekly one across a fall-back is 169 h) and
  one holding runs deferred while a triage ran keep every run.
- **Complete windows only** (review r1-f3). A Failure-report pipeline's
  check pages back through completed runs (`maxTime`, 50 a page, at most 10
  pages beyond the newest) to its open window's start, carrying on from where
  an earlier contiguous check stopped, and records how far back every run is
  known (`covered_back_to`, `covered_at`). A due window is finished (posted,
  triaged or moved on) only from a check after its slot that reached its
  start; otherwise it waits, so reports can come up to one poll (2 minutes)
  after their slot. Other pipelines, and covered ones, ask one page.
- **The entry is today's digest** (failed of total, still failing or passed
  since, the last failed run, the failed runs with their failing step); its
  title names the period its window covers: "Failure report — CI-Main · last
  4 h" (whole hours under 48 h, else days).
- **The global digest time is removed**: its setting, the Pipelines header
  control and `inbox.digest_time`.
- **Migration, once.** On start, every `daily_failures` pipeline becomes
  `failure_report` `days:1@<the old global time, else 09:00>`, keeping its
  window and kept runs; Auto-investigate (`digest`) becomes Triage on. The old
  time is then deleted, so a second start finds nothing to move.

### Triage

- **Per pipeline, Off / On** (default Off), only in Failure report (refused
  otherwise, naming Failure report); leaving the mode turns it off.
- **A due report with failures and Triage on starts a headless triage instead
  of posting.** The report is stored (its runs consumed) but hidden from the
  Inbox (`pipeline_digests.triage_id`, read so retention expires it); the
  triage keeps a snapshot of it. Nothing reaches the Inbox yet; the pipeline
  row shows **Triaging…**.
- **The run** is ADR 046's: the configured Copilot command as it is (the
  repo's override, else the global setting; the user owns its permissions,
  `--yolo` included) plus `-p <prompt + the NEEDS INPUT instruction>
  --session-id=<a new uuid> --no-ask-user --output-format json`, a plain
  process with no PTY (`periodic_runner::execute`), JSONL kept under
  `triage-runs/<id>.jsonl`. Its cwd is a **hidden worktree** of the pipeline's
  first linked repo under the app data dir (`triage-worktrees/<triage id>`),
  on a new branch `triage/<pipeline>-<id>` (`git worktree add -b`, never an
  existing branch) from `origin/<default branch>` (fetched first; git's
  default, else ADO's), or the home directory without a repo or when git
  fails (the prompt says why). It is not a workstream.
- **The prompt** carries, inside ADR 045's fenced untrusted-data block, the
  failed runs and counts, the checkout, and the previous triage's verdict and
  summary (bounded like all ADO-derived text); outside it, the instruction to
  read logs with `az` and **change nothing**, and the rule: the final reply
  MUST start with `VERDICT: ISSUE` or `VERDICT: NO_ISSUE`, then a summary.
  NO_ISSUE only when every failure is transient or already resolved (an infra
  flake, an agent or pool outage, a cancelled or timed-out job, a test that has
  passed since on the same code); ISSUE when any failure points at code,
  pipeline config or a persistent infrastructure problem; when unsure, ISSUE.
- **The verdict parser** tolerates leading whitespace and markdown emphasis
  and a case-insensitive keyword, like `needs_input_question`.
- **Inconclusive** is a missing or unknown verdict, a non-zero exit or spawn
  error, a 60-minute timeout (its process group killed by PID, never by
  name), `NEEDS INPUT:`, or a triage still `running` when the app starts
  ("interrupted").

### Outcomes

- **NO_ISSUE**: no Inbox entry at all (not the report either), no workstream,
  no sidebar change; the hidden worktree is removed. The row chip reads **No
  issue · <time>** (green) and expands to the summary.
- **ISSUE**: one unread entry "Issue found — <pipeline>" with the summary,
  the report collapsed below, and **Open in new workstream**; the chip is
  **Issue found · <time>** (red), its history links to the entry.
- **Inconclusive**: one entry "Triage inconclusive — <pipeline>" with the
  reason (and question), the report and Open in new workstream; the chip is
  **Inconclusive** (amber).
- Every write goes through the Inbox mute gate (`inbox_mute::is_muted_at`).
- **Open in new workstream** (Issue found and inconclusive only) makes, once
  and in one transaction under the database lock, a workstream on the
  triage's worktree (or standalone in the home directory when it has none,
  or it is claimed for cleanup) with an ordinary Copilot tile resuming the
  triage's session id, recorded on the triage; the app switches to it. A second click goes to the same
  workstream and adds nothing. From then on the worktree belongs to the
  workstream and is never cleaned up by triage.

### Triage now

**Triage now** replaces Investigate on a failed per-run notification
(Failures mode), on a report entry and on a pipeline row (its current
window's failed runs, else its latest failed notification). It is the same
headless triage with the same outcomes, not counted against the cap, still
one per pipeline, refused while muted. No interactive investigation
workstream is made for new triages. Existing `pipeline_investigations` rows
and workstreams stay readable: their entries still read **Open
investigation** and switch to them. The investigation commands
(`start_pipeline_investigation`, auto-investigation, follow-ups) and
`inbox.investigate` / `inbox.pipeline_auto_investigate` are removed, with the
follow-up resume path.

### Limits and history

- **One triage running per ADO pipeline** (organization, project and
  definition, recorded on the triage, so re-adding the pipeline doesn't allow
  a second). A slot due while one runs (automatic or Triage now, Triage on or
  off) posts nothing and starts nothing; its runs stay for the next window.
- **Rechecked before the spawn** (r1-f4). The worktree is made without the
  database lock; right before the process starts the triage must still be
  running and the Inbox unmuted, else it is cancelled: no Inbox entry, no
  history row, its worktree removed and its place in the cap given back.
- **A global cap on automatic triages per rolling 24 hours** (setting
  `pipeline_triage_cap`, default 10, 0–100, set in the Pipelines header or
  with `inbox.triage_cap`), counted in its own ledger
  (`pipeline_triage_starts`); at the cap the plain report is posted.
- **Muted**: no triage starts and due reports are dropped (ADR 045).
- **History**: the last 10 triages per pipeline (`pipeline_triages`: status,
  verdict, reason, question, summary, session, times) are kept and shown from
  the row's chip. A row still running, with an unread Inbox entry, or with an
  unopened worktree waits before it is trimmed.
- **Deadlines** (r1-f5). The runner checks a monotonic 60-minute deadline on
  every pass, also while output keeps coming. Git (fetch, worktree add and
  remove) has its own 5-minute budget per placement or removal, counted apart
  from the 60 minutes; it is killed by process group when it passes.
- **Cleanup**: on the poller's tick, hidden worktrees of triages never opened
  as a workstream are removed after 7 days — only paths recorded in
  `pipeline_triages` that are exactly `<triage-worktrees>/<triage id>`,
  through git without `--force`. Each is first claimed under the database
  lock (`cleanup_claimed`); an open meanwhile falls back to the home
  directory, and an open before makes it ineligible (r1-f1). It is marked
  removed only once git removed it; one with changes is kept and logged.

### Agent CLI

`inbox.pipeline_mode pipeline=<id> mode=failure_report
every=4h|2d@09:00|weekly:mon,thu@09:00` (validated; on a pipeline already in
the mode only its schedule changes), `inbox.pipeline_triage pipeline=<id>
value=on|off`, `inbox.triage pipeline=<id>` (Triage now), `inbox.triage_cap
[value=N]`; `inbox.pipelines` reports `report_schedule`, `schedule_label`,
`triage`, `last_triage` and `triages`; `inbox.list` reports
`pipeline_triages` and `triage_cap`. `inbox.digest_time`,
`inbox.pipeline_auto_investigate` and `inbox.investigate` no longer exist (no
aliases).

The in-memory backend mirrors all of it (schedules, triage start and its
spawn log, a test seam to finish a triage, outcomes, limits, cleanup) for
tests and E2E.

## Rejected

- **Cron expressions**: three shapes cover the cadences in use, and validate
  with a message a person can act on.
- **Posting the report and the triage together**: a NO_ISSUE would still cost
  an Inbox entry, which is the noise this removes.
- **Interactive triage workstreams**: the old Investigate; a person is
  involved only when the verdict asks for one.
- **Follow-ups into an earlier triage session**: each triage is a fresh
  session given the previous verdict and summary as context.
- **Triaging per-run notifications automatically** and **phone delivery**: out
  of scope.

## Consequences

- A flaky pipeline in Failure report with Triage on is silent except for its
  row's chip; a real issue arrives as one entry the user can continue in a
  workstream on the exact checkout the triage read.
- A NO_ISSUE verdict is trusted; a wrong one hides a failure until the next
  report (the chip and history keep it visible on the row).
- Each automatic triage costs one headless Copilot run, at most the cap per
  24 hours, plus a worktree for up to 7 days when unopened.
- Old investigation workstreams remain until the user deletes them; no new
  ones are made.

## References

- [ADR 038: Pipeline notifications in the Inbox](038-pipeline-notifications.md)
- [ADR 045: Daily failure digest, batch and auto investigation, and Mute all](045-pipeline-digest-and-inbox-mute.md)
- [ADR 046: Headless periodic sessions](046-headless-periodic-sessions.md)
