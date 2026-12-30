# Features (deep dive)

> A long-form reference for every feature in Workstreams. The [README](../README.md)
> has the elevator pitch; this file is the deep dive.

## Workstream management

Create, switch, and persist project workstreams with git repo detection.
Switching or archiving a workstream prompts before discarding unsaved
editable file buffers.

Each workstream row has a kebab "Change worktree…" action that re-points the
workstream at a different worktree directory (switch existing or create a new
branch worktree) and respawns affected terminal / Copilot session PTYs in the
new location.

The row's activity slot shows one of five states:

- gray hollow square — stopped (workstream hasn't been opened this session)
- nothing — loaded + idle
- pulsating blue dot — any linked Copilot session is working
- pulsating blue ring — the session finished its turn, but a background agent it
  started is still at work
- bell icon — an agent finished while the workstream was unfocused (clears on
  focus); with a background agent still at work, it waits for that one

A workstream allows at most one linked Copilot session; secondary Copilot
session tiles hide the "🔗 Link" button so only the first tile becomes the
linked one.

**Starting a workstream.** The sidebar's `+` opens the **Start dialog** — the
same one as "New workstream from here", topic pages and the `+` on a topic's
header, which opens it with that topic chosen: a mode (Conversation,
Pairing or Pipeline), a goal (the workstream is named from its first words), a
topic (its own by default) and where it **works in**:

| Works in | What it gets |
| --- | --- |
| A new worktree | A fresh branch and worktree of the chosen repository |
| An existing worktree | One of the repository's worktrees that is already there, as it is (listed by branch and folder; never removed when you discard or undo the start) |
| The repository itself | The repository's own folder |
| Its own folder | An empty folder under `~/Workstreams` (the folder the phone companion uses) |

A new workstream always starts its own Copilot session; to work on a session
you already have, link it to a session tile.

## Repo creation

Add repos via two flows, both surfaced via a dropdown menu under the sidebar `+`:

- **Import existing repo** — pick an existing directory, auto-detect remote
  and branch.
- **Create new repo** — scaffold a folder with README + .gitignore, run
  `git init -b master`, make initial commit, and optionally create a private
  or public GitHub remote via `gh repo create`.

![Create New Repo dialog](assets/feature-repo-create.png)

## Repo management

Open **Repos** from the sidebar footer to search and edit repositories. Repos
with no active workstreams are marked **dormant**.

Archiving a repo is non-destructive: it remains stored, existing workstreams
keep their repository link, and it can be restored later. Archived repos are
hidden from the default list and from new-workstream repo pickers.

The repo filter offers:

- **Not archived** — the default.
- **Non-dormant** — repos with at least one active workstream.
- **All** — includes archived repos so they can be restored.

## Planning (ADO sprints and features)

**Planning** (sidebar) is a simpler view of your Azure DevOps work, and a
safer way to plan it. Connect once by pasting your team's sprint or backlog
link (`dev.azure.com/<org>/…` or `<org>.visualstudio.com/…`); it uses your
Azure CLI login. Pick the sprint you're working on in the header; it's
remembered, and when it ends a banner offers to switch to ADO's current sprint.

| Tab | What it shows / does |
| --- | --- |
| Sprint | Your user stories in the selected sprint, as a board by state or a list by feature (the toggle is remembered). Each story shows its story points (**?** when not estimated), feature and task progress, and lists its tasks (by state; title, the assignee when it isn't you, and a state picker). **Show tasks** (remembered) hides them; click a card's "N/M tasks" to expand just that one. Changing a task's state goes into the draft and shows *not published* until you publish. When all of a story's tasks are done, the card offers to resolve the story (also through the draft). The header shows committed SP against 8, done, to go, days left and the number not estimated. |
| Features | Your open features: target date, sprints left, done (Resolved + Closed) vs pending SP (yours in brackets), not estimated, every story (others' with their names; Removed left out), and **at risk** when your pending SP exceed sprints left × 8. |
| Plan sprint | Drag (or use the arrows) between your candidates — carried over from the previous sprint first, then your stories not in a sprint, then unassigned stories in your features — and the sprint, against a gauge marked at 8: green 7–9, yellow below, orange above. Nothing is blocked. |
| Orphaned PRs | Your PRs from the last 7 / 30 / 90 days, across every repo of the organization, with no linked work item (abandoned ones left out), newest first; the tab shows how many. **Hide** a PR or **Hide repo**; **Show hidden** lists them with Unhide. **Link to…** a sprint story, one of its tasks, or a story of your features — through the draft, like everything else here. Paste this semester's **KTLO feature** link at the top of the tab once; then **＋ New KTLO story…** in a row's Link to… list drafts a new story under it (name = the PR's title, 1 story point, the sprint after ADO's current one, all editable), with the PR linked. Other PRs can link to that drafted story too, and resetting Link to… on the PR it was made for drops it. A KTLO feature closed in ADO is flagged and disables new KTLO stories. |
| Plan feature | Create a feature (title, target date, description) or pick one; add stories with story points (any number), rename, re-estimate, reorder and remove them. The total updates as you type. |

Every planning change goes into a **draft** ("N changes not published", with
Review), which survives restarts. **Publish to ADO** writes it in order:
- an item someone changed in ADO meanwhile is not written; it is shown as
  *changed in ADO* with ADO's value and stays in the draft;
- removing sets state Removed, and nothing is deleted;
- **Discard** throws the draft away.

Data refreshes when Planning opens, every 5 minutes while it's open, and on
Refresh.

```sh
workstreams agent call planning.sprint
workstreams agent call planning.features
workstreams agent call planning.feature id=<feature-id>
workstreams agent call planning.move story=<id> sprint="S23 (Nov 22)"
workstreams agent call planning.estimate story=<id> points=3
workstreams agent call planning.add_story feature=<id> title="…" points=2
workstreams agent call planning.task_state task=<id> state=Closed
workstreams agent call planning.orphan_prs days=30
workstreams agent call planning.hide_pr pr=<id>
workstreams agent call planning.hide_repo repo="SCC/engaine"
workstreams agent call planning.link_pr pr=<id> item=<story-or-task-id, or a drafted story's temporary id>
workstreams agent call planning.ktlo
workstreams agent call planning.set_ktlo link="https://skype.visualstudio.com/OneWork/_workitems/edit/4533022"
workstreams agent call planning.ktlo_story pr=<id> title="…" points=1 sprint="S23 (Nov 22)"
workstreams agent call planning.publish
```

The draft commands change the same draft the view shows. See
[ADR 039](adrs/039-ado-planning.md).

## Monitor threads

The app watches three things for you: Azure DevOps pipelines, pull requests and
the shared sync server. Each watched pipeline, repository or server is a
**thread**: a Pipeline workstream made from a built-in template (Start dialog →
Pipeline), in the topic of its source.

| Template | Topic | Watches | Details |
| --- | --- | --- | --- |
| ADO pipeline watch | ADO pipelines | One pipeline's failed runs, with triage if you want it | [Pipelines](#pipelines) |
| PR reviews | PR reviews | One repository's pull requests | [Pull requests](#pull-requests) |
| Sync server | Sync server | The sync server's problems | [below](#sync-server-monitoring) |

The app checks each watched thing once every two minutes while it is open, and
nothing that no thread watches. What one check finds runs the thread once, as one
batch. Events that arrive while the thread runs, or while it is in Conversation
or Pairing, wait and run as one batch afterwards. The notices land in the
**Inbox**, your one feed.

A thread's **Settings** hold everything about its monitor: whether it runs on
events, when a step notifies, phone notices, mutes, thresholds (Sync server) and
its **limits**: event-triggered runs in 24 hours (10; events over it are listed
as skipped, with the reason), minutes a step may run (60) and past runs kept
(10). **Pause events** stops it, **Change** edits its inputs, and its recent
events are listed under its runs. **Change** keeps every other setting, and a
paused thread stays paused; choosing another template starts from that one's
defaults. When a thread is pointed at another pipeline or repository, events still
waiting from the old one are listed as skipped.

Several threads can watch the same pipeline or repository, and it is still checked
once. Each failure-report thread reports on its own schedule, for its own branches,
what it hasn't reported before. A PR reviews thread takes only the pull requests it
watches: those you review, those you opened, or both.

**After Workstreams was closed**, nothing is caught up, with one exception:

- What the first check finds runs once, as one batch, and so do events that were
  waiting when you quit.
- A **failure report** whose time passed (by more than 15 minutes) is made once,
  covering at most the larger of 7 days and its period.
- Other schedules wait for their next time.
- A Copilot turn that was cut off waits in its thread, and in the Inbox, for you
  to press **Retry** or **Stop**. New events wait behind it.

**Pausing** a thread (or archiving it, or turning its trigger off) is different:
nothing that happens meanwhile is reported when you resume it, however short the
pause. Switching the workstream to Conversation or Pairing isn't a pause: what
arrives waits, and runs as one batch when it is back in Pipeline.

A monitor that isn't working says so: a source that couldn't be moved to threads
or read is named at the top of the Inbox, next to what the others found, and a
thread whose pipeline can't be checked says why beside its trigger. One broken
thread never stops the others.

Settings that would leave no step to run (triage on, with its Triage step turned
off) aren't saved; the settings say what to change.

Handled events are forgotten after 30 days, except those the source could still
report again.

Agents manage monitors with the same `pipeline.*` commands as any pipeline:

```sh
workstreams agent call pipeline.start workstream="App PRs" template=pr-reviews inputs='{"repository":"<project id>"}'
workstreams agent call pipeline.update_config workstream="App PRs" config='{"mutes":{"vote":253402300799999},"limits":{"cap24h":5}}'
workstreams agent call pipeline.update_config workstream="App PRs" config='{"mutes":{"vote":null}}'   # null lifts it
workstreams agent call pipeline.schedule workstream="App PRs" paused=true
workstreams agent call pipeline.get workstream="App PRs"    # template, event source, inputs, limits, mutes, events
workstreams agent call pipeline.list                        # threads (never-run monitors too) and runs
workstreams agent help pipeline                             # the commands, from the app's own list
```

See [ADR 067](adrs/067-monitors-are-pipeline-threads.md).

## Sync server monitoring

The shared sync server is watched by a **Sync server** thread: a Pipeline
workstream in the **Sync server** topic, made from the **Sync server**
template (Start dialog → Pipeline → Sync server, *On an event*). Its input is
the optional **monitor key** (`MONITOR_KEY` from the server's `.env`); the
server is the companion's (Settings → Companion). With no Sync server thread,
or a paused one, nothing is checked. Workstreams checks it every two minutes
while open.

The **Sync server** button in the sidebar footer shows the state as a dot:
grey (not watched), green, yellow (a warning, e.g. a large document) or red
(unreachable, CPU, memory, disk or refused logins). It opens the thread, or the
Start dialog when there is none.

Each problem that starts or clears is delivered to the thread as a
`sync_problem` event; its Notify step posts one Inbox entry (with a hint on
what to check) and a phone message per its phone setting, and the monitor
shows one desktop notification. The thread's **Settings** hold:
- **Mutes**: each problem kind can be muted for 24 hours (a muted kind posts
  nothing; it still shows on the dot); **Mute all** on the Inbox still
  silences everything;
- **Thresholds**: every rule's threshold (empty means the default);
- its limits and phone notifications, like any monitor thread.

A monitor from before threads (with its key, mutes and thresholds, or with
none: just the server) becomes the Sync server thread on first start, after a backup of the
database (`<db>.before-monitors.bak`); alerts already in the Inbox stay.

```sh
workstreams agent call sync.status              # state, latest vitals, problems, the thread's mutes
workstreams agent call sync.history hours=6
workstreams agent call sync.mute kind=cpu hours=24   # in the thread's settings
workstreams agent call pipeline.get workstream="Sync server"   # the key reads ••••••
```

See [ADR 040](adrs/040-sync-server-monitoring.md) and [ADR 067](adrs/067-monitors-are-pipeline-threads.md).

## Inbox: pull requests and pipelines

The **Inbox** in the sidebar has sections for **Agent messages**, **Pull
requests**, **Pipelines** and **Sync server**, with a filter for each, an
Unread / With read toggle, and one unread badge. Read entries of every kind are
deleted 5 days after they arrived; unread ones stay until you read them, and an
expired event is not reported again ([ADR 041](adrs/041-agent-messages-and-inbox-retention.md)).

### Agent messages

Ask a Copilot session to message you when something happens — "/ws-message
when the benchmarks finish" — and it sends one message to the Inbox when it
does, fails, or gives up. Messages are grouped by workstream and show their
level (Info, Done, Needs you, Error), title, a two-line preview and time. The
expand button shows the whole markdown message in place; clicking the message
takes you to the session that sent it and marks it read. The `ws-message` skill
is installed globally by `npm run install-skills`.

```sh
workstreams agent call inbox.message level=done title='Benchmarks finished' body=@- <<'END_OF_MESSAGE'
p95 dropped 38 → 21 ms. Report in `bench/out.md`.
END_OF_MESSAGE
```

`inbox.list` returns them as `agent_messages`, and `inbox.read id=<id>
read=true` marks them. A session may send 20 messages an hour.

### Pipelines

An Azure DevOps pipeline is watched by an **ADO pipeline watch** thread: a
Pipeline workstream in the **ADO pipelines** topic, made in the Start dialog
(Pipeline → ADO pipeline watch, *On an event*). Its inputs:

| Input | Values |
| --- | --- |
| Pipeline link | `…/_build?definitionId=N` (or `org/project/N`, in any case); `dev.azure.com/<org>/…` and `<org>.visualstudio.com/…` both work |
| Branches | Default branch only (default), or All branches |
| Mode | **Each batch of failures** (default), or **A failure report on a schedule** |
| Report schedule | Every N hours (1–23), every N days at HH:MM (1–14), or weekdays at HH:MM (local time, DST-safe); default every day at 09:00 |
| Triage | **On** (default): an agent looks at the failures; **Off**: just tell me |

The pipeline doesn't need to belong to a repo in Workstreams. Workstreams
checks each watched pipeline once per poll (every two minutes while open,
with your Azure CLI login), however many threads watch it. Only failed runs
count, any trigger, and only runs that finish after the thread started (or
was resumed or restored, or changed its mode, branches or pipeline): nothing older is replayed. A pipeline whose
check fails shows the error in the Inbox. A paused or archived thread watches
nothing. See [ADR 038](adrs/038-pipeline-notifications.md) and
[ADR 067](adrs/067-monitors-are-pipeline-threads.md).

**Each batch of failures.** The failed runs of one poll are one event batch
for the thread (`{{events}}`); runs arriving during a run wait and run as one
more batch. With triage off, the Notify step lists them in the Inbox under
their pipeline: result, run number, branch, trigger and finish time; clicking
one opens it in ADO and marks it read. Runs investigated before triage
existed keep their **Open investigation** button.

**A failure report on a schedule.** At each slot, a pipeline that had failed
runs since its previous report runs the thread once with a report titled
with its period ("Failure report — CI-Main · last 4 h"): "5 of 12 failed",
*Still failing* or *Passed since*, and each failed run's number, branch,
finish time, link and **failing step** (one ADO request per failed run, at
most 20 per pipeline per day; later runs say "step not fetched"). A report
keeps what it said: a run retried later shows its new result only in reports
still to come. No failures, no run. If Workstreams was closed at a slot, the report comes within a poll
after the next start, covering the gap (at most the larger of 7 days and the
period). A thread resumed after a pause, or whose mode or branches changed,
starts a new window instead: what finished before isn't in it. With triage off, the report is posted to the Inbox as it is.

#### Triage

With triage on, the thread's prompt step looks at the batch or the report in
the thread's **one session** (which remembers earlier failures), in the
thread's **own worktree** of the pipeline's repo: made at its first triage
(next to the repo, on a branch `monitor/<thread>` from the default branch),
and brought to the default branch's tip before each triage (fetch, then a
fast-forward, only when it has no local changes; otherwise it is used as it
is and the triage and the run's log say so). A thread without a repo works
from its own folder, reading ADO with `az`. Preparing the worktree counts
towards the step's timeout (at most 5 minutes of it), and **Stop** ends it too. The agent changes nothing and
answers starting with `ISSUE:` or `NO_ISSUE:`.

- **NO_ISSUE**: nothing reaches the Inbox.
- **ISSUE**, or **inconclusive** (any other answer, a failed step, a timeout):
  one Inbox entry "Issue found — CI-Main" (or "Triage inconclusive — …") with
  the answer and the failures collapsed below, and two actions:
  - **Fix in a new workstream** starts a branch-off from the thread, in a new
    worktree, whose first message is the triage's answer as its brief;
  - **Open thread** opens the thread where the triage ran.

Turning triage off while failures or reports wait puts them in the Inbox at once,
since nobody will triage them. If **Stop** comes while the worktree is being
made, what may hold someone's files is left, and the run's log says where.

The thread's limits replace the old triage cap: at most 10 runs in 24 hours,
a 60-minute step timeout, the last 10 runs kept (all in its Settings). Hidden
worktrees of the old headless triages are still removed after 7 days.

```sh
workstreams agent call pipeline.start workstream=<thread> template=ado-pipeline-watch \
  inputs='{"pipeline":"https://dev.azure.com/<org>/<project>/_build?definitionId=<n>","mode":"failure_report","schedule":"4h","triage":"on"}'
workstreams agent call pipeline.get workstream=<thread>
```

`inbox.list` returns `pipelines` (each with the threads watching it),
`pipeline_items`, `pipeline_digests` and `pipeline_triages`; `inbox.read
id=<id> read=true` works for each. The old `inbox.pipelines`,
`inbox.pipeline_*` and `inbox.triage*` commands are gone; calling one answers
with a hint pointing to `pipeline.*`. Pipelines watched before threads become
threads on first start (one per pipeline, in its mode, schedule, branches and
triage setting; an Off pipeline becomes a paused thread), after a backup of
the database (`<db>.before-monitors.bak`); nothing already seen is announced
again, and the next report continues where the last one ended.

### Mute all

**Mute all** in the Inbox header stops recording new entries from every
source (pull requests, pipelines, reports and triages, agent messages, schedule notices,
sync alerts) until you turn it off, or until a date and time you pick. Muted
events are dropped, not saved for later, and nothing from the muted time shows
up after you unmute. While muted, the Inbox shows a *Muted* banner and the
sidebar shows a muted bell instead of the count. Entries already in the Inbox
stay, and the phone companion keeps working. A monitor thread's notices don't
reach the phone either while the Inbox is muted; its failures and questions, and
other pipelines' results, still do.

```sh
workstreams agent call inbox.mute_all_on until=2026-12-01T08:00:00Z
workstreams agent call inbox.mute_all_off
```

`inbox.list` reports it as `mute`. A PR reviews thread's own mutes are in its
settings (below).

### Pull requests

The PR part of the Inbox collects Azure DevOps pull request activity as a
stream of events, grouped per pull request. A repository is watched by its
**PR reviews thread**: a Pipeline-mode workstream in the
**PR reviews** topic, started from the **PR reviews** template with the
repository and which pull requests to watch. Its settings hold its mutes, its
phone notices and its limits; pausing it stops the polling of that repo. Each
repo header in the Inbox has **Open thread**. Install Azure CLI and run
`az login` with the account that can access the repository.

| Pull requests (`watch` input) | Watches |
| --- | --- |
| I review | PRs that name the signed-in user directly as reviewer |
| I opened | PRs authored by the signed-in user, including drafts |
| I review or opened (default) | Either of the above; the author role wins when a PR matches both |

Each event the poller finds goes to the repo's thread as a `pr_event`. A
thread whose settings mute it takes nothing and nothing is recorded;
otherwise the event lands in the Inbox's Pull requests section (below), and
the thread's **Notify** step runs, with no Copilot turn. As before, PR
events don't reach the phone: a PR reviews thread's phone setting is
**None** (the template's default, and what migrated threads get); set it in
the thread's settings to have the Notify step tell the phone too. Mute all
on the Inbox still drops everything.

Each watched pull request reports these events:

| Event | Fires when |
| --- | --- |
| Assigned | An active, non-draft PR first names the user directly as reviewer |
| Comment | Someone else posts a human comment; system entries and the user's own are skipped |
| Vote | A reviewer approves, approves with suggestions, waits for the author, or rejects |
| Gate | A branch policy settles to approved, rejected or broken; queued and running do not notify |
| Closed | The PR is completed or abandoned |

| Behavior | Rule |
| --- | --- |
| First successful check | Silently baseline the PRs that already match; no backlog flood |
| Widening the mode | The newly added role gets its own silent baseline, so an old authored backlog is not announced |
| First read of a PR | Its existing comments, votes and gates are recorded, not reported |
| Authored PRs | Produce no *assigned* event — the user opened them |
| Drafts | Excluded from the reviewer role; included for the author role |
| Teams/groups | Do not notify for group membership alone |
| Depth cap | At most 25 pull requests per repo are followed in detail, newest first |
| Read/unread | Persist locally, per event; a group can be marked read in one click, and opening the PR reads all of its events |
| Read filter | The inbox shows only unread events by default and drops PRs with nothing unread; **All** reveals read history. Reopening the inbox returns to **Unread** |
| Duplicates | Never report the same comment, vote transition, gate outcome or closure twice |
| Closed right away | A comment whose thread was resolved (closed, fixed, won't fix, by design) within **1 minute** of being posted, such as an AI reviewer's "no feedback", is kept but arrives **already read**: no badge, no bell, still visible under **All**. If a check lands between the post and the close, the notification is marked read on the next check |
| Pause the thread | Stop polling that repo; keep its history and baselines; the repo reads *Notifications off* |
| Archive repo | Keep notifications enabled until its thread is paused |
| Connection failure | Show the repo error and keep the last successful snapshot; auth failures include `az login` guidance |
| Mute | Per thread. In the thread's settings, **Mutes** turns a whole kind off (review assignments, comments, votes, build gates, closures) until unmuted. **Stop tracking** (bell icon) on an Inbox event adds a narrower mute to its repo's thread: same kind, same subject (gate name, reviewer, comment author, or PR author) and same outcome, so muting "Comment requirements passed" keeps "… failed"; the repo's existing matching events are marked read. The thread's settings list these too, each with **Unmute**; lifting one doesn't replay what was skipped ([ADR 036](adrs/036-pr-inbox-mutes.md)) |
| Passive signal | Sidebar footer shows an accented pill counting **pull requests** with at least one unread event (capped at `99+`) and brightens the row, so no click is needed to notice new activity |

ADO polling starts with the application, not with the inbox or a workstream.
A single native worker checks the repos PR reviews threads watch every two
minutes after the previous pass completes. A new or changed thread schedules
its repo's check within two seconds when the worker is idle. The UI refreshes the local inbox every five seconds; those
reads do not contact ADO. Closing Workstreams stops polling.

**Limitation:** this is a snapshot-based inbox, not an ADO event feed. Activity
that appears and disappears between checks cannot be recovered, and a PR beyond
the depth cap is followed only for assignment and closure. Existing notifications
stay in history after a PR closes. Each account gets separate baselines and
history; a successful check with a different Azure CLI account switches the
visible inbox to that account.

On platforms with the local agent channel, the same controls are available from
a Workstreams session:

```sh
workstreams agent call pipeline.start workstream=<thread> template=pr-reviews inputs='{"repository":"<project id>","watch":"both"}'
workstreams agent call inbox.list
workstreams agent call inbox.read id=<notification-id> read=true
workstreams agent call inbox.read id=<notification-id> read=false
workstreams agent call inbox.mute id=<notification-id>       # Stop tracking: a mute in the repo's thread
workstreams agent call pipeline.get workstream=<thread>     # config.mutes, e.g. {"vote": <until>, "policy:CI:approved": <until>}
workstreams agent call pipeline.schedule workstream=<thread> paused=true
```

`watch` accepts `reviewer`, `author` or `both`. A mute key is a kind
(`assigned`, `comment`, `vote`, `policy`, `closed`) or `kind:subject[:outcome]`.
`inbox.configure` and `inbox.unmute_all` are gone; calling them answers with
where their job is done now.

`inbox.list` includes each event's kind, summary and mute key (`subject`,
`outcome`), notification URLs, read state, and per repo its connection error,
last successful check and PR reviews thread (`workstream_id`).
See [ADR 030](adrs/030-ado-pr-inbox.md),
[ADR 031](adrs/031-pr-inbox-event-stream.md) and
[ADR 067](adrs/067-monitors-are-pipeline-threads.md).

On first start after the PR inbox became PR reviews threads, each repo the
PR inbox watched became a thread named after the repo, working in the
repository itself, with the old global mutes in every thread's settings and
phone notices off. The poller's state moved to `pr_inbox_state`; what it had seen and
its baselines stayed, so nothing old is announced again. `pr_inbox_config`
and `pr_inbox_mutes` were dropped after a backup
(`<db>.before-monitors.bak`).

## Adaptive tiling

Tiles auto-arrange:

- 1 tile → fullscreen
- 2 tiles → 50/50 split
- 3 tiles → focus + stack
- 4 tiles → 2x2 grid
- 5+ tiles → focus + grid

The fullscreen tile has a distinct yellow border to make the mode obvious at
a glance. Each tile shows a Heroicon in its header (per-type default,
override via config) and a double-click on the title renames it inline.

![Four-tile adaptive grid: Copilot session + Repo Explorer + Session Meta + Terminal](assets/feature-tiling-grid.png)

A **side-by-side** mode is available when exactly two tiles are selected
(`Alt+S`) for focused compare workflows. It has two orientations, each with its
status-bar button: next to each other (the original), or **one above the
other**, each tile taking the full width. The button of the other orientation
switches an active split; its own button exits. Drag the divider between the
two tiles to resize them (or focus it and use the arrow keys); double-click it
to split evenly. Neither tile can shrink below 15%, and the split is kept while
the workstream is open:

![Side-by-side mode: Repo Explorer + Session Meta](assets/feature-side-by-side.png)

## Terminal tiles

Full interactive terminals via xterm.js + portable-pty (ConPTY on Windows).
Loaded workstreams keep their terminal instances alive while hidden; switching
back explicitly remeasures, fits, and repaints xterm so WKWebView does not show
a stale frame. Hidden workstreams cannot steal terminal focus.

Terminal and Copilot tiles resize xterm and the underlying PTY as one
operation, so a wrapped command line keeps its first row visible and the cursor
stays over the character it is actually on while you edit.

## Code editor

Files open in the Repo Explorer (and Session Meta) in Monaco Editor, with
syntax highlighting for 20+ languages, plus the editable behaviour described
under "Editable text files". A tile that points at a file (a pipeline
template's **Edit** link) opens it in the workstream's Repo Explorer, adding one
when the workstream has none
([ADR 066](adrs/066-remove-unused-features.md)).

![Monaco editor with TypeScript syntax highlighting](assets/feature-code-editor.png)

## Markdown rendering

Markdown files render in a VS Code-style renderer with:

- GFM support and syntax-highlighted code blocks
- Inline **Mermaid diagrams** with zoom / pan
- On-disk image rendering — relative `![alt](path/to.png)` references are
  resolved against the source file's directory and loaded as blob URLs
- Inter-document link navigation: clicking `[other](other.md)` opens the
  target file in the same surface, `#anchor` links scroll within the rendered
  preview, and `http(s)://` links delegate to the system browser
- Repo Explorer hosts a back / forward history for navigating between
  previewed files

![Rendered markdown in fullscreen mode](assets/feature-doc-viewer.png)

## Repo Explorer tile

Multi-tab repo browser (Files / Diff / Log / Hooks / Search):

- Alphabetical sort with folders first
- Ctrl+P filename search, Monaco find-in-file (Ctrl+F)
- **Open file tabs**: every file you open becomes a tab above the editor, per
  explorer tile. Casual opens (tree click, link, Ctrl+P, search result) share
  one italic **preview** tab that the next casual open replaces; a tab is
  **kept** once you double-click it, edit the file, or pin it. Any kind of file
  can be a tab (code, markdown, image, PDF, SQLite), there is no tab limit and
  the strip scrolls. Switching tabs keeps each text file's undo history,
  cursor, scroll position and markdown view mode. The tabs, their order, the
  preview flag, the active tab and each file's first visible line and cursor
  are saved in the tile's view state and come back after a restart.
  `Ctrl+Tab` / `Ctrl+Shift+Tab` opens a most-recently-used switcher (release
  Ctrl to open), `Ctrl+W` closes the shown tab and `Cmd/Ctrl+1…9` jumps to a
  tab; these only act while the explorer is focused, so terminals keep their
  own `Ctrl+W`. Back / Forward walk the history across tabs without adding or
  closing any. Middle-click closes a tab; right-click offers Close others,
  Close to the right, Close all, Pin / Unpin and Reveal in tree (shows the
  file highlighted in the folder tree). Pinned tabs survive Close others and
  Close all.
- Inline previews for audio and image files (png, jpg, gif, webp, bmp, ico,
  svg, avif)
- SQLite databases (`.db`, `.sqlite`, `.sqlite3`, `.db3`, or any file with
  the `SQLite format 3\0` magic header) open in a read-only table browser
- **Diff** tab: unified file-list + Monaco diff editor with A/M/D/R status
  badges. Unstaged includes both modified tracked files and untracked files.
  A **Split / Unified** toggle in the diff toolbar switches between
  side-by-side and inline layouts (persisted per tile). Its modified side is
  editable and supports the same inline file-comment threads as the Files tab;
  comments remain keyed to the repo-relative working file, so they appear in
  either surface. Deleted files and historical diff modes cannot carry file
  comments because they have no modified-side working-file lines. A custom
  branch picker lists local branches and compares the selected target's merge
  base to `HEAD` (`target...HEAD`); the target is persisted per tile and
  restored with the Diff tab.
  Unstaged edits save with `Cmd+S` on macOS or `Ctrl+S` elsewhere. Comment
  composers show a Saving state and inline write errors; successful writes
  close the composer and stale list responses cannot erase the new thread.
  File rows read `name - directory`, so the file is identifiable without
  scrolling; the full directory stays reachable by scrolling the list sideways.
  Drag the divider between the file list and the diff to resize them (arrow
  keys nudge it when focused, double-click resets it). The width is remembered
  app-wide, and the diff always keeps at least 200 px.
  **Code comments** is a focused review of the comments a diff introduces:
  it narrows the file list to files whose added or changed lines contain a
  code comment (whole-line, trailing, or inside a block comment; markers in
  strings are ignored), shows how many such lines each file has, and collapses
  each diff to just those lines. Comment syntax is chosen per language from the
  file name (C-like `//` + `/* */`, `#`, `--`, `<!-- -->`, `;`); files with no
  known syntax never match. When nothing matches, the diff pane says so instead
  of showing an unfiltered file. While it is on the diff is shown unified and
  the old-line-number column is hidden.
  **Reading order**: ask the workstream's Copilot agent to "order my diff" and
  it saves a recommended order through the agent channel (the `diff-order`
  skill). The diff then opens sorted by it, each row numbered, with a
  **Recommended / Name** toggle (Name = full path). The choice is not
  remembered: every diff load starts on Recommended when an order exists.
  Orders are kept per workstream and diff mode (Custom branch per target),
  latest only. The app rejects an order that is not exactly the changed files
  and fingerprints the diff on save, so it can tell later: content edited since
  (order still used, small pencil marker) or files added/removed (order
  degraded — survivors keep their order, new files follow by path — under an
  amber **stale** chip). With no order, the toolbar names the prompt to use.
  The Code comments filter keeps positions instead of renumbering. Saving needs
  the agent channel, so it works on macOS and Linux only. See
  [ADR 032](adrs/032-diff-reading-order.md).

  ```sh
  workstreams agent call diff.order.get mode=unstaged
  workstreams agent call diff.order.set mode=unstaged paths=src/a.ts,src/a.test.ts,README.md
  workstreams agent call diff.order.set mode=custom_branch target=main paths=...
  ```
- **Log** tab: ahead / behind counts against `origin/<current-branch>`, with
  an `origin/<branch>` badge + accent border on the matching commit
- **Hooks** tab: lists active git hooks; the selected hook opens in a Monaco
  editor with shell syntax highlighting (auto-detected from the shebang for
  extensionless hooks) and an inline Edit / Save / Cancel flow
- Search overlays are scoped inside the tile with arrow-key + Enter
  navigation
- Right-click actions use a viewport-clamped menu: create files/folders with an
  in-app name field, reveal paths in Finder/File Explorer, and dismiss via an
  outside click or Escape without changing fullscreen mode.

A stand-alone CLI scenario (`node scripts/repo-explorer-cli.mjs <dir>
<query>`) mirrors the same filename search logic without launching the
desktop app. `node scripts/repo-explorer-cli.mjs <dir> --diff-branch <branch>`
lists the same `branch...HEAD` changed-file set as the custom diff picker.

![Diff tab showing split-mode unstaged changes](assets/feature-diff.png)

## Editable text files

Repo Explorer / Session Meta file-detail panes use a
Monaco-backed editor with:

- Explicit Ctrl+S plus 10 s debounced auto-save
- Conditional writes that detect external modification
- Read-only side-by-side conflict diffs
- Dangerous-path warnings for `.git/`, `node_modules/`, build artifacts, and
  lockfiles

See [ADR 006](adrs/006-editable-text-files.md).

## Inline file comments

Per-workstream comments anchored to line ranges in any file viewable in Repo
Explorer.

Toolbar toggle (chat-bubble icon) shows / hides them as Monaco view zones
below the anchored line. Select lines → click the floating `+ Comment`
button → write markdown → Save. Comments get inline Edit / Delete.

Stored in `file_comments` (workstream-scoped SQLite); persistent across app
restarts. See [ADR 009](adrs/009-inline-file-comments.md).

## Session Meta tile

Inspects the linked Copilot session via three tabs:

- **Config** — Skills, Extensions, Agents, MCP Servers, Instructions, Plugins
  (git hooks were removed and stay in the Repo Explorer Hooks tab)
- **State** — file browser of `~/.copilot/session-state/<id>` that navigates
  into subfolders just like Repo Explorer and opens files in the embedded
  Monaco / image / audio viewer
- **DB** — read-only SQLite table browser scoped to the session DB

## Plan tile

`Alt+P`, or **Plan** in the `+ Add tile` menu. Follows the linked Copilot
session's features (`session-state/<id>/files/features/<name>/`): a feature
list, then per feature an Overview, its Acceptance tests and todo Graph, and
its **Grill**.

The **Graph** tab ([ADR 050](adrs/050-live-plan-graph.md)) draws the plan's
todos with React Flow, laid out left to right by their dependencies (loaded
only when the tab opens):

- **Nodes** show id, title and status: pending, in progress (pulsing), done or
  blocked. An edge turns green once its dependency is done.
- **Pan** by dragging, **zoom** by scrolling or with − / +, and **Fit** to view.
- **Live:** for a pipeline run, the graph follows the run — the runner re-reads
  the session's todos after each tool call and at each step — and every
  minute it re-reads them anyway, which is how an interactive session's
  changes show up.
- **Click a todo** for a drawer beside the graph: the description, *Depends
  on* and *Needed by* (each a link to that todo), its commits (message naming
  the todo id) with a **diff** link, and, for a run, its status history with
  timestamps, the agent's messages and tool calls while it was in progress,
  and the review findings about it. An interactive session's drawer says the
  activity log needs a run.

The Grill tab opens in **Answer mode**, a focused way to answer a `grill-me.md`
([ADR 034](adrs/034-grill-answer-mode.md)):

- **One question per screen.** `←` / `→` / `Enter` move, number keys pick an
  option, and the strip of markers jumps anywhere. Markers are coloured by
  importance (Low grey, Medium blue, High yellow, Blocking red) and filled once
  answered.
- **Filter** to "High and up" or "Blocking only", and to unanswered questions.
  Change a question's importance; the file records it as `(you)`.
- **Answers save as you go** into that question's `**Answer:**` slot only —
  options as `b` or `b — <note>`, or free text. A round the agent appends
  meanwhile is kept. Finished earlier rounds are read-only.
- **The recommendation is hidden** until you press *Show recommendation*; then
  *Accept recommendation* writes `reco` (never offered on Blocking questions).
  *Always show recommendations* turns hiding off for every grill.
- **Visuals**: mermaid diagrams in the question, images, and HTML prototypes
  from `grill-assets/<id>/`, per option with *Compare options side by side*.
  Prototypes run sandboxed: scripts work, but no network, no access to the app,
  no navigation. *Show me this* asks the agent for a visual on its next review.
- **Finish round** says how many unanswered questions will take the
  recommendation, then writes `reco (default — not reviewed)` into them. It
  refuses while a Blocking question is unanswered. Nothing is sent to the
  session — type `review` there.

Edit / Preview / Slides show the file itself. The same operations are available
without the UI: `node scripts/grill-cli.mjs parse|answer|finish <grill-me.md>`.

The Acceptance tab opens in **Review** mode, for approving the feature's
`acceptance.md` before implementation ([ADR 037](adrs/037-acceptance-review-mode.md)).
**List** keeps the list where results are recorded.

- **One test per screen**, in file order: Validates, the automation tag,
  Given/When/Then, *Passes when* and both Verify notes. Use `←` / `→` / `Enter`
  and Previous/Next to move. The strip is coloured by your mark (grey not
  reviewed, green looks right, yellow needs change), and you can filter by mark.
- **Mark it:** *Looks right*, *Needs change* with a note, or *Clear mark*. Add
  a *Missing test* note below the card, or press *Show me this* to ask for a
  storyboard. Everything is written into the draft file as you go; nothing is
  sent to the session. Type `review` there to have the agent apply your marks,
  or `approve`, which it refuses while anything still needs changes.
- **Storyboards:** UI tests get a filmstrip of low-fi mockups, one or more per
  Given/When/Then step, from `acceptance-assets/<AT>/`. They are sandboxed like
  grill prototypes, and clicking a frame's header enlarges it. Once a
  validation round has saved screenshots
  (`validation/r<n>/<AT>-<frame>.png`), each appears beside its mockup as
  *Expected* / *Actual — round n*, read-only.
- **Once `acceptance.md` is approved, Review mode is read-only and never writes
  it**, so the validation digest stays meaningful.

CLI parity: `node scripts/acceptance-cli.mjs parse|mark|missing|request <acceptance.md>`.

### Modes and pipelines

A workstream works in one of three **modes**, all on its one Copilot session
([ADR 064](adrs/064-modes-and-pipelines.md)): **Conversation** (the Copilot
CLI tile), **Pairing** (the Pair Pilot tile) and **Pipeline** (the Pipeline
tile, which runs a template's steps as headless turns of that session).

| Where | What it does |
| --- | --- |
| Start dialog → mode switch | Conversation (always preselected), Pairing or Pipeline. A pipeline asks for a template, its inputs (the goal fills the main one; a brief joins it when branching off) and when it runs: **Now**, **When I press Run**, **On a schedule** or **On an event**. |
| Main tile header → mode control | Switches in place: the session and its history stay. Refused while the agent or a pipeline step is mid-turn. Leaving a pipeline pauses it — also at a gate, so approving it meanwhile starts nothing — and coming back goes on at the next step. The agent's next turn opens with a note naming the mode. |
| Pipeline view | The template's steps and their state, the gate banner (Approve, Request changes, Send answer, Retry step, Resume with instructions, Stop run), the run's log by step, past runs, the schedule (Pause / Resume), **Run now**, **Go on** after a pause because the session was open elsewhere, **Settings** (steps and gates on or off, models, asking, phone, event prompts), **Change** (template, inputs, start step, when) and **Save as template**. The plan graph appears when the session has todos. |
| Choosing a start step | Earlier steps are skipped, and the files they produce that the session already has (grill-me.md, spec.md, …) are named — a conversation that grilled a feature can go straight to the plan. |
| Sidebar / phone | Each row's mode icon, and a pipeline's step or **Waiting for you**. On the phone, the pipeline's thread answers the agent's question and has **Approve**, **Run now** and **Stop** buttons. |

**Templates.** One task (a prompt in the background; its last answer goes to
the Inbox and the phone) and Feature (Grill, Spec · Acceptance, Plan,
Implement, Review, Validate, then Before ship, with the Grill and Acceptance
gates on and the Plan gate off) are built in. Your own are YAML files in
`~/.workstreams/pipelines/<id>.yaml`; the template list shows invalid ones
with their errors and an **Edit** link that opens the file in the Repo
Explorer. The list shows each template's id, and a button copies the chosen
one's: it is what you tell an agent to start a workstream with.
`workstreams pipeline validate <file>`
checks a file, and the `create-pipeline` skill writes one from a description.
A step's `skill` makes its prompt open with "Use the <skill> skill for this
step", unless the prompt already names it.

**Schedules** use the presets of the old Periodic sessions: hourly, every N
hours or minutes (at least 5), daily or weekly at a local time. Runs happen
while the app is open, in the same workstream and session; a missed time is
not caught up, a due time while the workstream is in another mode or busy is
recorded as skipped, and three failed starts in a row pause the schedule with
an Inbox item. Archiving a workstream pauses it.

**On an event** works with every template. The three monitor templates (and
template files with a `trigger`) have their own event; for any other, you pick
one, in the Start dialog or in **Change**:

| Event | What to watch | What starts a run |
| --- | --- | --- |
| A pull request event | One of your repositories | Comments, votes, build gates and closures on the PRs you review or opened |
| A failed Azure DevOps pipeline run | The pipeline's link | Failed runs on its default branch |

The prompt stays the task for every run, and the events that started it are
added to the first step, quoted and marked as data from outside. What one check
finds is one run; events that arrive during a run wait for the next one. The
run's result tells you, so the events aren't also listed in the Inbox. The
limits (10 event runs a day) and **Pause events** are the thread's, as for a
monitor. A sync server problem can't be picked: it needs the monitor key that
only the Sync server template has. See
[ADR 067](adrs/067-monitors-are-pipeline-threads.md#an-event-picked-for-any-template-2026-12-30).

```bash
workstreams agent call pipeline.start workstream=Replies input="Draft a reply to each comment" event=pr_event subject=app
workstreams agent call pipeline.update_config workstream=Replies event=ado_run_failed subject="https://dev.azure.com/<org>/<project>/_build?definitionId=<n>"
```

**Agents** use `pipeline.templates|start|list|get|run_now|schedule|approve|
request_changes|answer|retry|resume|continue|stop|kill_step|update_config`,
`ws.mode`, and `ws.branch_off … work_mode=pipeline template=…` (the `pipeline`
skill).

Feature runs, Periodic session tiles and goal loops were replaced by
pipelines: on first start the app backs up the database to
`<db>.before-pipelines.bak` and drops their tables.

## Pair Pilot tile

Pair with a Copilot agent that **drives** while you **navigate** (ADR 051): it
types code into a shared editor at human pace and explains each step aloud,
and you interrupt it whenever you want. Add one from **+ Add tile → Pair
Pilot**, or choose **Pairing** in the Start dialog (`+` in the sidebar) for a
workstream whose main tile is Pair Pilot. It can sit next to a Copilot session
tile; it works in the workstream's folder or worktree.

![A Pair Pilot tile: the shared editor with a chapter card, the agent's spoken explanation, the player timeline and the Changes pane.](assets/feature-pair-pilot.png)

At a glance: the agent explains and types at human pace; typing in the ask
box pauses or interrupts it; each edit is a chapter with change marks; a
player rewinds and replays; **Take the wheel** lets you edit; the **Files**
pane and **design boards** (Notes and Sketch) sit on the right rail; every
action has a shortcut; and a Copilot session tile can switch into Pair Pilot
and back. The details follow.

- **Start.** Type the task, pick a model (the list your Copilot account
  reports; `claude-opus-5.5` by default, remembered per tile) and press
  **Start** (or `Cmd+Enter`).
- **How it drives.** The agent can only change things through five paced
  tools: `say`, `type_code` (create, overwrite or append), `replace_code` (an
  exact snippet, found once), `run_command` and `ask_navigator`; its built-in
  tools are read-only (view, glob, grep). Code types character by character at
  the **base typing speed** (Settings; this is what 1× means). A replacement,
  or a rewrite of an existing file, types **only what differs** (ADR 054):
  unchanged lines never move, and the caret goes straight to the first real
  change. A file is saved when its edit completes. Parallel
  tool calls run one at a time, in order. `run_command` is only for running,
  testing and inspecting: a command that writes files (`touch`, `rm`, `>`,
  `sed -i`, …) is refused with a warning chip. Project tooling runs: the agent
  installs dependencies, builds, generates and formats itself, and every file
  a command changes (a lockfile, a snapshot) is a "Changed by `cmd`" step on
  the timeline (very large ones are only named). It deletes files and folders
  with its own **delete_file** tool (ADR 059): the file shows under a
  "Deleted" card for the pause, then goes; rewinding shows it again. To
  point at existing code it uses **show_file** (ADR 060): the editor opens
  the file, scrolls to the lines and outlines them while it explains; a
  "Showed" marker on the timeline replays it.
- **Each edit is a chapter (ADR 054).** A card slides in — "Edit 3 of 7 ·
  fizzbuzz.js · lines 4–5", the edit's title and what it will do — while the
  editor scrolls smoothly to the target lines and outlines them. After the
  **pause between edits** (Settings, 0–10 s, default 1.2 s; right after another
  edit, half of it lingers on that edit before the card moves on) the explanation is
  spoken **in full before typing** (Settings: *Narrate before typing*, on by
  default), with a countdown ring on the card; then it types. When the next
  edit is in another file, a short interstitial says so ("→
  fizzbuzz.test.js · new file"). Inside one edit that changes several places,
  the **pause between changes** (Settings, 0–10 s, default 0.8 s) lingers on
  each finished change before moving to the next. A `git mv` is allowed and
  shows as a "Renamed `a` → `b`" step. The agent's question is a centred
  **Needs your input** card (yellow border, a raised hand, white text) with a
  **Copy** button; a command it needs you to run is in the question. The
  thinking card names what a tool waits on, with its command, path or URL
  beneath in a smaller, dimmer font. These beats are recorded: rewinding replays
  them, and faster speeds shrink them. The agent gives each edit a short title;
  without one, the explanation's first sentence is used.
- **What the agent changed.** Changed lines are marked in the editor as the
  agent types them, and stay marked after: the line being typed has a
  pulsing blue bar until the edit saves, and changed lines get green
  bars for added lines, amber for modified ones, a faint tint, marks on the
  scrollbar's overview ruler, and a red marker where lines were removed (hover
  it for the removed text). **Inline diff** shows removed lines struck through
  between the current ones; **Off** hides the marks. The header's selector
  compares **since the session start** (default), **since your last message**
  or **this edit**, and counts "+3 −3 ~1". **Option+↓/↑** (or the header's
  buttons) jump to the next or previous change.
- **The voice and subtitles.** On macOS a native voice (AVSpeechSynthesizer),
  which offers the **Premium** and **Enhanced** voices the WebView hides;
  elsewhere, or if it fails, the WebView's own voice. Sentence by sentence.
  What it says shows in a **card in the middle** of the editor, like the
  Thinking card, with a speaker icon (up to three lines, also when muted);
  your last message shows there as **You**, in blue, until the agent answers
  (on the Thinking card while it thinks), and its question to you is the
  Needs-your-input card. One card at a time: the question, the agent's
  sentence, your message, then Thinking. Commands show as a chip at the
  bottom ("node fizzbuzz.js → exit 0"); clicking it opens Tools. The editor
  scrolls so the agent's caret is never under the card or the chips. In **Settings** pick an English voice (Premium
  and Enhanced first, labelled; novelty voices such as Zarvox are hidden; kept
  by its id), set the rate (0.7–1.6), or **Mute**: each step then waits a
  reading-time delay instead. The **voice lab** plays the same sentence in each
  voice (with its own rate, English only by default) to compare them. Get more
  in System Settings → Accessibility → Spoken Content → Manage Voices.
- **Thinking.** While the agent works out its next step, a card over the
  slightly dimmed editor shows "Thinking… 0:07", what it did last ("after:
  node --test → exit 0"), its reasoning **in full** when the model streams
  one (every line, wrapping, its own scroll when very long — never spoken and
  never a subtitle), and after 20 s "Still working — type to steer". While a
  tool works with nothing typed or spoken, the card says what it waits on
  ("Running a command… 0:12", "Reading a file…", "Searching…", "Waiting for
  a tool…") with the command, path or URL beneath it, smaller and dimmer.
- **Interrupting.** The ask box keeps focus while the tile is focused, so a
  dictation tool types straight into it. It grows from 3 to 8 lines as you
  type (Shift+Enter for a new line), with the selection chips on their own row
  above it and Send on its right (no in-app speech input). The first keystroke pauses typing and
  speech; clearing the box resumes. **Enter** interrupts the current step:
  what it typed so far is kept and saved, the file is marked *unfinished*, the
  agent answers your words, then finishes the file from where it stopped. When
  the agent asks you something, Enter sends your answer; when it is idle,
  Enter starts a new turn.
- **Files (ADR 054).** One header above the editor names the shown file,
  which edit it is in ("edit 4 of 7 · Handle 15 first"), and marks the file
  being typed (even before it exists on disk) or left unfinished by an
  interruption. **Open file…** (**Cmd+P**, Ctrl+P elsewhere) opens the
  **Files** pane with its search focused (ADR 061); **Cmd+F** (Ctrl+F)
  finds text in the shown file, and Esc gives the ask box its focus back; the header also has **Open in Repo
  Explorer**. The header is two rows: the file, its edit and title first,
  then the toggles and actions. **Follow file** makes the editor follow
  whatever file the agent works on (opening another file turns it off).
  **Follow scroll** (on by default) scrolls with the agent; scrolling by hand
  never turns it off (the agent's next move scrolls the view back) — only its
  toggle does, and clicking it on jumps back to the agent. While
  paused, or with Follow scroll off, nothing moves your scroll position — not
  seeks, not replayed edits; each file keeps where you left it.
- **Changes.** The rail's first pane, open by default, is the pairing's
  navigation: the agent's edits grouped by file with +/− totals, each with its
  title, time and +/−; the edit at the playhead is highlighted with a small
  diff. Click an edit to jump to the start of that chapter; collapse a file.
- **The player (ADR 052, ADR 054).** A bar under the editor plays the
  pairing like a live stream: **Play/Pause**, a **−/+ speed stepper** (0.5,
  0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16×), **↺ start of this edit** (press it twice
  quickly for the previous edit), **next edit**, a status ("1× · Typing",
  "Paused"), and a timeline split into the edits as **chapters**, YouTube-style
  (hover one for its time, title, file, +/− and a code preview; click anywhere
  to jump), with marks for commands and your messages; at its end **● live**,
  or "0:12 behind · Back to live". The speed paces the live agent too; the
  voice speaks only at 1×; at any other speed only subtitles show, and the
  player says so ("Voice off · 1× only") next to a **1×** button that goes
  back (**Option+0**). There is no
  reverse playback. Keys while the tile is focused (they win over the ask
  box): **Option+Space** play/pause, **Option+−/=** slower/faster,
  **Option+←** start of this edit (twice: the previous one), **Option+→**
  next edit, **Option+L** live, **Option+↓/↑** next/previous change, **Option+H** take the
  wheel. Every other action of the main view has a key too (ADR 058):
  **Shift+Option+F/S** Follow file/scroll, **M** marks, **B** baseline, **V**
  mute, **D/T/R** the Changes/Chat/Tools panes, **O** Repo Explorer, **K**
  drop the last chip, **A/W** focus the ask box/editor, **Option+,** Settings
  and **Option+/** the **Shortcuts** pane, which lists every key and rebinds
  it (Change, then press the keys; Reset all). The keys are global. While
  you drive, the player's keys stay the editor's. While
  behind, the editor shows the files as they were and follows the file being
  changed; disk always stays at "now"; **the agent waits** — its current step
  does not finish and no new one starts until playback reaches live. The
  timeline lives for the tile's lifetime (a reload starts it empty; the
  transcript is kept).
- **The Files pane (ADR 061).** The folder icon on the right rail (or
  **Cmd+P** / Ctrl+P, or the header's **Open file…**, which also focus its
  search) shows the workspace as a tree: folders first, then files,
  alphabetically; folders closed except the ones on the way to the shown file,
  which is highlighted and scrolled into view. Click a folder to open or close
  it. It lists what the tile always listed — no hidden files, nothing
  `.gitignore` ignores, no `node_modules`, `.git`, `dist`, `build` or `target`
  — plus the agent's files mid-work (with their typing / unfinished markers),
  and it refreshes as files change. With nothing searched, **Recent** files
  (yours and the agent's, newest first, at most 8) come first. The search
  filters by name or path (each space-separated fragment, in order): only the
  matches show, their folders open; ↑/↓ move, Enter opens, Esc clears the
  search and then gives the ask box its focus back. Opening a file shows it
  read-only and turns Follow file off (at the wheel it opens it for editing,
  and the search offers **Create &lt;path&gt;**). Which pane is open is the
  tile's own.
- **Design boards (ADR 062).** The **Boards** pane (the squares icon, or
  Shift+Option+G) lists the workspace folder's boards — kept in the app
  database (`pair_boards`), shared by every Pair Pilot tile on that folder,
  never written into the repo unless exported. **New board** asks for Notes or
  Sketch and a name; each board can be opened, renamed or deleted (only by
  you). A **Notes** board is Markdown in the editor with a live preview beside
  it (Mermaid blocks drawn); a **Sketch** board is an Excalidraw canvas,
  loaded only when one is shown. Follow file follows the agent onto boards.
  The agent writes notes with `type_code` / `replace_code` on `board:<name>`
  (paced, marked, chapters like code), creates and lists boards, reads them
  (`read_board`: the Markdown, or the sketch described element by element plus
  a PNG snapshot), draws element by element (`draw_on_board`: Mermaid,
  primitives or a wireframe kit — narration first, labels typed, arrows after
  their ends, the camera following), changes or removes elements by id, points
  at them (`show_board`, an outline, no change) and exports only when you ask.
  Each board step is a chapter; a rewind shows the board as it was. With the
  agent idle you edit a board directly (saved half a second after you stop;
  another tile's changes to a sketch merge per element, a changed note is
  reloaded with a notice); while it works, drawing or typing on a board takes
  the wheel at once, keeping that edit, and handing back describes sketch
  changes element by element. Select elements (or note text) to attach them to
  your message. **Export…** writes `.md`, or `.excalidraw`, `.svg` or `.png`,
  into `design/` (or a folder you name) as a normal file change; pending board
  saves are flushed first, as before a message.

  ![A Pair Pilot Sketch design board: an Excalidraw canvas the agent draws on, beside the Boards pane.](assets/feature-pair-pilot-board.png)
- **Take the wheel (ADR 055).** **Take the wheel** in the file header (or
  **Option+H**) to edit the code yourself. The agent's step in progress
  finishes first ("Handing over after this step…"); **Take it now** cuts it
  short like an interruption. Rewound, it goes live first. Then the agent
  waits — its next call doesn't run — and the editor is yours: a teal border
  and the banner "You're driving — the agent is waiting. Hand back when
  done." Edit the shown file or any file from the **Files** pane, whose search
  can also **Create** one (inside the workspace). Your edits save 500 ms after you stop
  typing (and on a file switch); the header says Saving… / Saved. They show as
  your chapters in teal on the timeline and in Changes ("You"), and your
  changed lines are marked in teal ("You" on hover). The player is off and the
  agent stays silent. The ask box becomes your **note**: Enter is a new line,
  **⌘/Ctrl+Enter** (or **Hand back**) gives the wheel back. The agent's held
  call isn't run; it gets your changes as diffs plus the note, acknowledges
  them, re-reads the files and carries on (idle, it gets them as a new
  message). Stop or closing the tile ends the drive; the agent hears of your
  edits with your next message.
- **Pointing at code.** Select lines in the editor and a chip
  (`fizzbuzz.js:4–5`) joins the ask box; select more, in any file, for more
  chips; ✕ drops one. Each chip keeps the text as it was when you selected it
  ("(1:12 ago)" when rewound), and your next message sends them. Selecting
  never pauses. A message sent while rewound also carries the file you were
  looking at, its visible lines, how long ago and that version of it, then
  the player jumps to live.
- **No buttons to hold or stop it.** Typing in the ask box is the only
  control: after an interrupt the agent answers and carries on by itself. To
  change course, say so.
- **Layout.** The file header, a read-only Monaco editor with the agent's
  caret, the subtitles and the change marks, the player bar and the ask box.
  A right rail opens one pane at a time — **Changes** (open by default; the
  edits in the order they happened, each with its file, or grouped by file
  with **Group by file**),
  **Chat** (the full transcript), **Tools** (the terminal output and the list
  of tool calls with their results) and **Settings** (voice and voice lab,
  speech rate, mute, pause between edits, command time limit, narrate before
  typing, base typing speed, model) — narrowing the editor, or over it when the tile is under
  about 760 px. The Settings tab is **global** — model, voice, rate, mute,
  base typing speed, pause between edits, command time limit, narrate first:
  change one in a Pair
  Pilot tile and every other tile (and every new one) uses it, live
  ([ADR 056](adrs/056-pair-pilot-global-settings.md)). Follow file, Follow
  scroll, the open pane, the marks and the player's speed stay each tile's
  own.
- **After a restart** the tile shows the transcript, and the next thing you
  send continues the same Copilot session.
- **Switching with a Copilot session tile (ADR 053).** The **Switch** button
  (⇄) in a Copilot session tile's header turns it into a Pair Pilot tile, in
  the same place, that continues the **same Copilot session**. Plan or design
  in the CLI, then implement in Pair Pilot with the whole conversation
  behind it.
  - It opens straight into the session, with "Continued from a Copilot
    session" in Chat and the session's model selected. Your first message
    tells the agent it now drives as Pair Pilot.
  - The Pair Pilot tile's **Switch** button goes back: the session tile
    resumes the session with `--resume=<id>` and shows "Continued from Pair
    Pilot". It keeps its earlier name and folder, and Pair Pilot's voice,
    rate and model are remembered for the next switch.
  - The switch is refused while the session is mid-turn. Wait or stop it.
    A mid-turn Pair Pilot tile's Switch offers **Stop it and switch**: the
    turn stops and the tile goes back to the session tile.
  - In the workstream list, a workstream with a Pair Pilot tile shows the
    Pair icon (green) next to its name, and while its pairing is mid-turn and
    its player is playing the working dot is green instead of blue (paused, or
    while you hold the wheel, it is off).
  - The app stops one side's process and waits until nothing holds the
    session before the other side resumes it.
  - A session tile that has no linked session yet can't switch.
  - Each switch's first turn costs a prompt-cache rebuild. Right after
    switching back, the CLI model may try a Pair Pilot tool once and recover.
  - Agents use `pair.switch tile=<id> to=pair|copilot` (`force=true` stops a
    mid-turn Pair Pilot first).
- **More tools, all visible (ADR 057).** Besides its paced tools the agent
  may use the web (`web_search`, `web_fetch`), your MCP servers' tools and
  sub-agents: each is a step on the timeline (a tick and a chip; replayed,
  what it asked and what came back) and in the Tools pane, and the thinking
  card says "Searching the web…", "Fetching <url>…", "Calling <tool>…" or
  "Running a sub-agent…". Its built-in `edit`/`create` are typed in the
  shared editor like its own edits (marked, a chapter, rewindable). Its
  built-in shell commands show in the terminal as they run, and each file one
  changed becomes its own marked step ("Changed by `…`"). All of them wait
  while you are rewound, paused behind live or driving.
- **Agents** drive it with `pair.start`, `pair.say` (with optional
  `selections`), `pair.pause`, `pair.resume`, `pair.status` (with the
  `playhead`, the edit `settings` and the `chapters`), `pair.files query=…`
  (the Files pane's paths and its tree as text), `pair.boards`, `pair.board
  name=…` (a board as text), `pair.board.create type=notes|sketch name=…`,
  `pair.board.export name=… format=md|excalidraw|svg|png [dir=…]`, the player's `pair.seek
  edit=±n | to=edit-start | chapter=n | beats=±n`, `pair.live` and `pair.speed
  value=0.5…16`, `pair.settings pause_ms=… command_timeout_s=… narrate_first=…`, `pair.wheel
  action=take|now|handback note=…`, `pair.review action=…` (below), and `pair.switch`
  (the `pair-pilot` skill).

The engine is the Rust Copilot SDK driving your installed Copilot CLI with
your login; the first message takes about 10 s while it loads. macOS only, and
no voice input (dictate with an external tool). `npm run smoke:pair` runs real
pairings headless: an interruption ([transcript](pair-pilot/smoke-run.md)) and
the player — rewind, hold, select the past, ask
([transcript](pair-pilot/smoke-run-v2.md)) — and a session switched from the
Copilot CLI to Pair Pilot and back, recalling across both switches
([transcript](pair-pilot/smoke-switch.md)), and taking the wheel mid-edit,
changing the agent's line and handing back with a note
([transcript](pair-pilot/smoke-run-wheel.md)).

### Reviewing a PR

In the Start dialog choose **Pairing**, then **Review**, and paste the PR's
link or pick one you watch. A PR in the Inbox has a **Review** button that opens
the same dialog. Azure DevOps uses your `az` login, GitHub your `gh` login. The
PR's repository must be one of yours; otherwise the dialog offers to import it.

- **Its own worktree.** The PR is checked out next to your repository
  (`<repo>-review-pr-<n>`). Your checkout isn't touched. Archiving the
  workstream removes it.
- **The plan.** The agent proposes the chapters, what it leaves out and a rough
  length. Press **Start**, or **Shorter** / **Deeper**, or say what you want.
- **The tour.** The app plays the exact diff from git: key changes are typed,
  routine ones appear at once, and so do lockfiles and generated files. Pause,
  rewind, change the speed and ask as in any pairing. Interrupt while a change
  is being typed and it stops there; the agent answers, then the rest of that
  change is typed. There is no wheel: nobody edits files. The **Review** pane counts the lines shown, and lists what was
  skipped once the tour ends.
- **Questions.** The agent reads the code, git history and the PR's text. When
  you ask it to run something you see the exact command and press **Run**.
- **Notes.** Select lines, write in the box and press **Save note**. The agent
  doesn't hear it.
- **The background review.** On unless you turn it off when you start. Two
  reviewers read the code at maximum effort, following the
  `focused-code-review` skill (which must be installed). Nothing about what
  they found shows before the tour ends. If they need longer, the Inbox tells
  you when it's ready. If it fails, the tour goes on and you can run it again.
- **The findings.** One at a time, most serious first: the lines, the problem,
  who found it and a fix. The agent checks each one first and says which it
  doubts. **Comment** (edit the draft first), **Dismiss**, or ask.
- **Posting.** Your notes and kept findings are in one list. Tick **Post this**
  on the ones you approve and press **Post**: they go to the PR as written, in
  your name. Editing a text clears its tick. GitHub takes no comments on lines
  its diff doesn't show; those go on the file, and the text names the line.

There is no voting; **Open the PR** takes you there. When the PR gets new
commits, start a new review.

Agents start one with `ws.branch_off review=<link> [background=false]` and press
its buttons with `pair.review action=start|shorter|deeper|end-tour|findings|retry`
or `action=comment|dismiss id=…`. `pair.status` shows the review. Posting
comments and allowing a command are only in the tile.
`npx vitest run --config vitest.smoke.config.ts scripts/pair-pilot-review.smoke.ts`
runs a real one on a scratch repository.

## Diagram tile

A whiteboard for thinking next to your sessions and code, built on Excalidraw
(ADR 043). Add one from **+ Add tile → Diagram** or with `Alt+G`.

- **Boards.** One tile holds several named boards: `+` adds one, double-click a
  board's name to rename it, `×` on the active board deletes it (after a
  confirm; the last board stays). Each board keeps its own drawing.
- **Drawing** is Excalidraw: rectangles, diamonds, ellipses, arrows that stay
  attached to shapes when they move, lines, free-hand, text and images, with
  its own tool shortcuts while the canvas has focus.
- **Kept out of your repos.** Boards are stored in the app database, not the
  workstream folder, so drawing never shows up in `git status`.
  **⋯ → Save to file…** opens the system Save dialog (any folder; the
  workstream folder is suggested) and writes a `.excalidraw` file that opens at
  excalidraw.com.
- **Import Mermaid** turns a flowchart, sequence, class or state diagram into
  ordinary shapes, arrows and text beside your drawing — edit or move any part.
  Invalid Mermaid shows its error and adds nothing.
- **✨ Prompt image** (next to Import Mermaid, ADR 048) makes an image from a
  prompt with Copilot's built-in image tool (GPT Image). Pick a shape (Square,
  Landscape or Portrait), optionally a quality (Auto, the default, lets the
  tool choose; Low, Medium or High) and **Generate**: the dialog closes at once and a
  dashed "Generating… m:ss" placeholder appears at the centre of the view, with
  **Cancel**. Keep drawing or switch boards; after about a minute the image
  replaces the placeholder on the board you asked from (at most 512 px on
  screen, stored as a PNG of at most 1024 px) and is selected. Up to three run
  at once per tile. If it fails, the placeholder turns red with the reason
  (for example, image generation isn't available for your Copilot plan or
  organisation policy), **Retry** and **Dismiss**.
  - Each image is one headless Copilot turn with your configured Copilot
    command, in a temporary folder, plus `--model gpt-6-luna` unless your
    command sets a model (change it in Settings → Copilot CLI → Prompt image
    model). Your prompt is passed unchanged; it costs AI credits.
  - With exactly one image selected, tick **Use selected image as reference**
    to edit it ("make the background darker"): the result is placed to its
    right and the original is kept.
  - Selecting a generated image shows "Prompt image: …" with **Copy prompt**
    and **Regenerate** (the dialog pre-filled). The original full-size image
    stays in the Copilot session's `images` folder.
- **Palette** offers hand-drawn starting shapes in four groups: Flow
  (component, database, decision, actor, note), Sequence (actor with lifeline,
  message, reply, activation), Class (class box, interface, inheritance,
  association) and State (state, initial, final, transition). Placed shapes are
  ordinary shapes; inserting a message moves nothing else.
- **Getting it out:** ⋯ → **Copy as PNG** (the selection, or the whole board),
  **Copy as Excalidraw** (pastes into excalidraw.com as editable shapes), and
  **Export** as SVG, PNG or Excalidraw. Paste a screenshot onto the board to
  annotate it.
- **`.excalidraw` files** in the Repo Explorer open as the same canvas, as a
  tab like any file, and edits are saved back to the file.
- **Agents** read and add to boards with the `diagram` skill:
  `workstreams agent call diagram.list`, `diagram.get board=<name>` (the board
  as text: labelled shapes and connections) and
  `diagram.add board=<name> mermaid=@-`. An addition is drawn beside your
  shapes when the board's tile is open; agents never delete or move what you
  drew. `diagram.prompt_image board=<name> prompt=@- [shape=] [quality=]` asks the tile
  to generate an image exactly as Prompt image does, and
  `diagram.add_image board=<name> file=<png|jpeg>` places a picture the agent
  already has to the right of the drawing.

## App settings

Status-bar gear opens a Settings modal with one tab per section — Fonts,
Terminal, Copilot CLI, Rendering, App behavior and Phone
companion (arrow keys move between tabs). The modal keeps a fixed size within
the window, and Reset defaults stays at the bottom on every tab:

- Three global font sizes: code editor, markdown body, terminal cell
- Terminal scroll speed
- Configurable Copilot CLI command (default `agency copilot --yolo`; set to
  `copilot --yolo` to use the public GitHub Copilot CLI)
- Confirm-close dialog (with a "Don't ask again" checkbox). Closing stops the
  sessions together, in the background, showing how many are left, and takes a
  few seconds at most
- **Disable GPU (WebGL) rendering** — on by default, so terminals use the
  reliable DOM renderer. Uncheck it for extra speed. If a GPU-rendered terminal
  ever goes **black** and won't recover, re-enable the setting to fall back to
  the DOM renderer, which never blanks. Terminals also self-recover from GPU
  context loss and permanently drop to the DOM renderer after repeated losses.

Persisted in the SQLite settings table.

## Phone companion

An Android app drives this laptop from your phone. It is **off until you enable
it** in the **Phone companion** tab of Settings. Design: [ADR 033](adrs/033-phone-companion.md).

**Enable and pair.**

1. Enter your SyncEngine server (default `https://sync.stormlab.app`) and, the
   first time, its registration key. The key enrols the laptop and is not
   stored.
2. Click **Enable phone companion**. Workstreams creates the shared document and
   a random 32-byte pairing secret, and shows a QR code. A pairing code you can
   paste sits under it — treat it like a password, because whoever holds it can
   start agents on this laptop.
3. In the companion app, scan the QR code or paste the code.

**Pair a new phone…** issues a new secret: the current phone stops working until it scans
the new code. **Turn off** disconnects. The status line under the heading says
whether the companion is connected, connecting, or why it is not.

**What the phone can do.**

| Phone action | What happens on the laptop |
| --- | --- |
| See the list | Every non-archived workstream, in sidebar order, by topic, with its tags, loaded state and session count. Updates as you change things here. |
| Swipe a not-loaded row → **Load** | Loads it in the background. The workstream you are looking at stays on screen. |
| **+** → name (and optional prompt) | Creates a standalone workstream (no repo, no worktree) in a new empty folder under the folder root (default `~/Workstreams`, configurable; shared with the desktop's no-repo workstreams), loads it, and with a prompt adds a Copilot session running it. |
| Tap a row → prompt → **Start session** | Loads the workstream if needed, then appends a Copilot session tile running the repo's Copilot command (or the global one) with `-i <prompt>`. A workstream with sessions opens its **Sessions** list first; **+** starts a new one. |
| **Sessions** → a session → message → **Send** | Stops that Copilot session and resumes it in the same tile with `--resume=<id> -i <message>`. Works for sessions started on the laptop too; see *Conversations* below. |

The phone shows *Laptop online* while it hears this laptop's presence (every 10
seconds), and *Offline · last seen HH:MM* otherwise; offline, it sends nothing.
Each request shows a spinner, then a success or error toast, and *Laptop didn't
respond* if nothing answered within five minutes.

**Messages back to the phone.** The prompt and create sheets on the phone have
a **Send me the result** toggle, on by default. It adds a fixed line to the
prompt asking the agent to use the `companion-reply` skill. Any Copilot
session in Workstreams can message the phone while the companion is on
(ADR 044): one the phone started or messaged replies in its thread, and a
laptop session's first message opens a thread named after its tile, which you
can then message back. The agent sends a `progress` update or its final `result` with:

```sh
workstreams agent call companion.send kind=result text=@- <<'END'
## Done
- …
END
```

`text=@-` reads the message from stdin, so markdown and quotes survive the
shell. The app knows which session is calling, so the agent needs no
session id, URL or secret. It refuses, and queues nothing, when the companion
is off, when the session already sent 20 messages to the phone in the last hour
(counted apart from the Inbox's cap), for any kind but `progress` or `result`,
and for empty text or more than 20 000 characters; the
skill then tells the agent to answer in the terminal. On the phone, **Messages**
lists those sessions newest first with unread counts; a session with a result
shows **Done**. Sessions and messages are pruned 3 days after the last message,
and each keeps its latest 200 messages. Install the skill with
`npm run install-skills` (it copies `skills/` into `~/.copilot/skills/`).

**Conversations.** A workstream's **Sessions** list on the phone shows every
Copilot tile in it, with its summary line, last activity, a phone/laptop marker
and *working* / *idle*. Tiles not yet linked to a Copilot session show
*can't be resumed yet* and can't be messaged. Open one to see the thread: your
prompts, the agent's progress and results, and a marker for each resume.
Sending a message:

1. loads the workstream in the background if needed (the one on screen stays);
2. writes `Resumed from phone: <first line>` into the tile's terminal;
3. sends Ctrl+C twice, waits up to 5 s for Copilot to exit, then closes it;
4. deletes lock files a dead CLI left in the session's folder, so the resumed
   CLI doesn't stop to ask whether another CLI is running it;
5. respawns the same tile with `--resume=<session id> -i <message>`.

A message interrupts whatever the agent is doing, and messages run in the order
sent. If the tile was re-linked to another Copilot session after the phone saw
it, the message fails ("different Copilot session") and nothing is touched.
Messaging a laptop session makes it a phone session, so it may reply through
`companion-reply` from then on. Each message picks its own **Send me the
result** and **Publish HTML artifacts**; the phone remembers the last choice.
Threads keep their latest 200 messages, prompts included.

**HTML artifacts.** Both phone prompt sheets also have **Publish HTML artifacts**,
off by default. If you request HTML with it on, the agent uses `/ws-artifact` to
publish a self-contained page in
[`alejandroechev/workstreams-artifacts`](https://github.com/alejandroechev/workstreams-artifacts),
wait for GitHub Pages deployment, and include the verified public URL in its
reply. Install the global skill with the same `npm run install-skills` command.
The toggle does not request an artifact by itself. Never publish confidential
content or private source material. Reply web links now open in the phone's
browser; Messages stays open in the companion.

**Security model.**

- Every request is signed with HMAC-SHA256 over its kind, arguments and
  creation time. Unsigned, wrongly signed, expired (older than five minutes) and
  future-dated requests are refused and marked failed with the reason.
- A request is claimed before it runs and is never run twice; one interrupted
  by a crash is marked failed, not retried.
- The phone cannot run arbitrary commands: only load, create and start a
  session, and the command a session runs is the laptop's own setting.
- A document written by a newer version is left untouched, and the status line
  reads *Update Workstreams*.
- Development builds never connect, so a dev instance can't run your phone's
  requests.
- The window keeps running while minimised (`backgroundThrottling` is
  disabled), so requests are answered with the window in the background.

## Session persistence

Workstreams, tile layouts, terminal scrollback, and per-tile view state all
survive app restarts.

## Copilot CLI enrichment

Reads the session-store DB for context %, turn count, summaries. Surfaces
session state per linked tile.

## Copilot sessions

Each workstream has at most one *linked* Copilot CLI session. The linked
session is what the Repo Explorer, the Plan tile and inline comments read from
and write to, which is why secondary Copilot tiles hide the "🔗 Link" button.

The tile shows a live activity indicator while the agent is working and rings a
bell when it goes idle while unfocused. The CLI command is configurable — the
default is `agency copilot --yolo`; set it to `copilot --yolo` to use the public
GitHub Copilot CLI.

The command is global by default, but each **repo** can override it: open
**Repos** from the sidebar footer, pick a repo, and set a **Copilot command**
(blank inherits the global). Every workstream in that repo then spawns sessions
with the repo's command — useful when one repo needs a different launcher from
the rest.

## Search all files

The Search tab (or `Ctrl+Shift+F`) runs a fast content search across the repo,
respecting `.gitignore` and grouping matches by file with highlighted previews.
Click a result to jump straight to that line.

Toggle case-sensitive (`Aa`) or regex (`.*`) matching. `Ctrl+P` still does
filename search. Searches run off the UI thread, so they never freeze the app.

See [ADR 012](adrs/012-repo-content-search.md).

## Editable unstaged diffs and comment threads

The **Unstaged** diff is **editable in place**: type on the modified side and
`Cmd+S` / `Ctrl+S` (or the Save button) writes straight to the working file,
then re-reads the diff.

Inline file comments work there too — select modified-side lines and use the
comment toggle to create the same reviewer↔agent threads shown in the Files
tab. A second toggle **hides resolved threads**, so a heavily-reviewed file
shows only what is still open. Comments can be deleted straight from the
Comments tab list (one thread, or every thread the filters leave visible) or,
when their file no longer exists, from the load-failure view.

Historical modes (Last commit, Branch vs master, or a **custom target branch**)
stay read-only and uncommentable, because their modified side is a past commit
rather than a file on disk.

Threads imported from an external review (for example via the
`ado-file-comments` skill) keep the **original reviewer's name** rather than
being attributed to you, and are read-only.

## Agents driving the app

A Copilot session spawned by Workstreams can act on the app that hosts it. The
app injects three variables into every session: `WORKSTREAMS_ACTIVE_WS`,
`WORKSTREAMS_ACTIVE_TILE`, and `WORKSTREAMS_SOCKET`.

```sh
workstreams agent ping                       # is the app reachable?
workstreams agent call agent.whoami          # which workstream am I?
workstreams agent call repo.list             # non-archived repositories
workstreams agent call repo.list filter=all  # include archived repositories
workstreams agent call repo.list filter=non_dormant
workstreams agent call repo.archive repo=<id>
workstreams agent call repo.unarchive repo=<id>
workstreams agent call ws.list               # what may I act on?
workstreams agent call ws.get id=ws-a1b2     # one workstream in full
workstreams agent call ws.update id=ws-a1b2 name="Phase 2"

# A new workstream from this one, with its own agent; mode=fork copies the conversation.
workstreams agent call ws.branch_off goal="Add an npx command" topic=Kaksin brief=@- <<'END'
...
END
workstreams agent call ws.parent query="settings"    # search the one this came from

workstreams agent call topic.list
workstreams agent call topic.log                      # newest first
workstreams agent call topic.log_add text="Travel in March" replaces=1
workstreams agent call topic.move topic="Madrid 2027" # also topic.get, .create, .tag, .link

# The common flow: a workstream with its own worktree and branch.
workstreams agent call ws.create name="Read chunks" type=worktree \
  repo=<id from repo.list> branch=eralvare/add-read-chunks

# Or one that works directly in the repository clone.
workstreams agent call ws.create name="Waimea main" type=base_repo repo=<id>
```

**`ws.create` provisions, it does not merely record.** A `type=worktree` request
runs the same `git worktree add` the UI runs, creates the pinned session tile,
and returns the resulting directory — so the workstream opens on real code and
carries its repository's colour. If git fails, nothing is written at all, rather
than leaving a workstream that points at a directory which was never created.

The branch may already exist: an existing local branch is checked out, one that
exists only on `origin` gets a local branch at the remote tip, and an unknown
branch is created from the base. Passing `branch=` without `type=worktree` is
refused rather than silently stored.

Arguments are `key=value`, not JSON on the command line — shell quoting is a
real failure mode for an agent composing a call. stdout is always JSON;
human-readable diagnostics go to stderr; the exit code distinguishes a wrong
command (`2`) from an app that is not running (`3`) from a process that is not
inside Workstreams at all (`4`).

**Writes go through the app, not the database.** `ws.create` calls the same code
the UI calls, so an agent-made workstream gets the same default layout as a
person's rather than being a bare row.

**Identity is issued, not claimed.** The socket is shared by every session of one
app instance, so the app mints a token per session and keeps the mapping. A
request presents that token; it cannot name an identity. An agent may act on its
own workstream and ones it created — the second clause is what makes handoff
possible.

**Destructive commands are discouraged, not prevented.** There is no confirmation
dialog by design: the skill at `~/.copilot/skills/workstreams/` tells the agent
to ask the human before deleting a workstream, removing a worktree, or writing to
a workstream it did not create. Scope enforcement is mechanical; permission to
destroy within that scope is social.

Everything is local — a Unix socket in `$TMPDIR`, owner-only, no MCP server and
no network. Every command is recorded in a local `command_log`, which stores
*which* recognised parameters were present and how many were not — never their
values. No caller-supplied text reaches the log, so an audit trail cannot become
a transcript. See
[ADR 026](adrs/026-agent-driven-workstreams.md).

Not yet implemented: Windows support (named pipes need their own answer for the
path and permission model).

## Topics and the workstream list

A **topic** is something you keep coming back to: an app, a trip, a feature. It
holds workstreams, tags, repositories, links and a log. Every workstream is in
one topic. A one-off is a topic with a single workstream, shown as one row; a
topic with more has an arrow.

- **Start a one-off** by typing it into the box at the top and pressing Enter. It
  gets its own folder, a name from its first words, and an agent already on it.
- **Move a workstream** by dragging it onto a topic, or with **Move to topic…**
  in its `…` menu, where you can also name a new topic.
- **Tags** go on topics, as many as you like. The buttons above the list show
  only the topics with one; the pencil renames and deletes them.

Your lanes became tags, and each workstream you had got its own topic.

### The topic page

**Open topic page** in a workstream's menu, or the stack icon on a topic, shows:

- **What it remembers**: one brief per finished workstream, and notes you or an
  agent add. Each shows as a line, with **Show all**, in a box that scrolls. They
  can't be edited; a note can say it replaces an older entry. **Erase…** removes
  a text for good, for a password that got in; only you can do it.
- **Active workstreams** with their status, and **archived** ones with what they
  achieved and a **Reopen** button.
- **Repositories**, one of them the default for new workstreams, and **links**.

A new workstream in a topic starts with what it remembers: the newest entries
whole, up to about 2,000 words, then a line for each of the next 20, and the
command to read any of them (`workstreams agent call topic.log`). Agents add to it
only when you ask, for example "add what we decided to the topic", or when they
finish.

### New workstream from here

In a session tile's header or a workstream's menu. Give it a goal and choose what
its agent gets:

| | Brief (default) | Full conversation |
| --- | --- | --- |
| Its agent knows | A handoff of at most 400 words from this one's agent | Everything up to the last finished turn |
| Context used at the start | Very little | As much as this one |
| Comes along | — | Files and todos; not schedules, goals or running commands |

It joins the same topic unless you pick another. For the same repository it gets
a new worktree, and the dialog says how many uncommitted files stay behind.
**Works in** can also pick the repository itself, one of its existing
worktrees, or a folder of its own.

It works from every mode; a Pipeline or Pairing agent writes the brief in one
background turn. If the agent is busy you'll see **Brief pending** and why it waits; nothing
interrupts it (background agents it started don't count as busy), and
**Start without a brief** is there if you don't want to wait. You can also just
ask in chat, on the laptop or the phone: "start a Kaksin workstream from here to
add an npx command", or "full fork".

The new agent can search the conversation it came from when something is missing.
A full fork is an independent copy. If the Copilot CLI can't open it, nothing is
left behind and you can start with a brief instead.

### Finish

**Finish…** in a workstream's menu asks its agent for a brief, whatever its mode: a
Conversation is asked in its terminal, a Pipeline or Pairing workstream in one
background turn on its session, once its current step or turn ends. The brief is
at most 250 words, with a line on what was achieved and the few links worth
keeping. **Remember and archive** keeps it whole (you can edit it first);
**Archive without remembering** keeps nothing. If the agent has no conversation
yet or doesn't answer, you are told and can write it yourself.

With **Finish without asking me** on, on the topic's page, the brief is kept and
the workstream archived as soon as the agent answers. Its worktree is deleted only
if it has no uncommitted or untracked files and its commit is on a branch.

**Archive** saves
nothing. A topic is archived with its last active workstream, even one that
knows something, and then leaves every list ([ADR 065](adrs/065-sidebar-lists-live-work-only.md)).
An archived workstream of a topic that still has active ones is on the topic's
page, with **Reopen**.

### Finding things

**Filter by text.** A box above the chips narrows the list as you type, matching
the workstream name **and** its repo name — so "waimea" finds every workstream
in that repo even though none of them says "waimea". `Alt+K` focuses it from
anywhere, `Esc` or the `×` clears it. It is not persisted: a chip is a standing
preference, a search is a question you asked once, and reopening the app to a
list mysteriously missing most of its rows would be a bug.

A topic's name matches too, and then all of its workstreams show. **A failed
creation stays visible** whatever you type, for the same reason it survives every
other filter: it has no other signal, so a search that hides it hides the only
evidence something is broken. A workstream that is merely `creating` gets no such
exemption.

If the text matches nothing with the current chips but *does* match a workstream
they hide, the list says so and gives the count.

**The list shows work that isn't archived**, by topic. Above it, always in
view and apart from the search and tags, **All / Loaded / Automatic** chooses
what it lists, and is remembered:

- **Loaded**: the workstreams you have open, including ones restored from the
  last session.
- **Automatic**: Pipeline workstreams that run on their own, on a schedule or on
  the events they watch, open or not. A paused one stays, marked **Paused**.

An open automatic workstream is in both. Its icon has a clock. Closing it
doesn't stop its pipeline, and the menu says so (**Close (its pipeline keeps
running)**): to stop it, pause it or archive it. While a pipeline works, its row
has a mauve pulsing dot, open or not (blue is a session at work, green a
pairing).

**The left pane hides** with the double arrow at its top or `Alt+Z`, leaving a
thin strip with the way back and the Inbox. That is remembered too.

Archived workstreams never show here (search included), except a
failed creation and a worktree that is still being removed or failed to be,
which have nowhere else to show
([ADR 065](adrs/065-sidebar-lists-live-work-only.md)).

**The loaded set survives a restart** ([ADR 029](adrs/029-persisted-loaded-workstreams.md)).
The workstreams you had open come back marked loaded, because that set is how
you track what is in progress and rebuilding it by hand every morning is real
work. What does *not* come back is the processes: tiles mount when you visit a
workstream, not at startup, so reopening the app does not spawn every terminal
and Copilot session at once. A restored workstream you have not visited yet
shows as loaded and has no tiles running.

Archived workstreams are never restored, whatever the flag says — archiving is
how you put something away, and it would not stay away.

`creating` and `create_failed` stay visible under **every** filter: a failed
creation has no other signal, so hiding it would make a broken workstream
vanish exactly when it needs attention.

**Clicking an archived workstream** offers to unarchive and open it. It asks
first, and refuses when the worktree is gone — archiving can delete the
worktree, so unarchiving blindly would open an empty workspace that looks broken
for invisible reasons.

Ordering is automatic: topics and workstreams sort by name, case-insensitively
and with numeric collation, so `PR 10` follows `PR 9`. See
[ADR 063](adrs/063-topics-and-starting-workstreams.md) and, for the filters,
[ADR 027](adrs/027-work-lanes.md).

## Workstream lifecycle

**Switch a workstream to another repo** with the same **Change worktree…**
action. Pick a directory in a different repo and the workstream moves repo with
it — colour, grouping and tile working directories follow. A directory in no
known repo is refused up front rather than importing itself.

**Close (stop) a workstream** from the row's `⋯` menu → **Close (stop
processes)**. This tears down a loaded workstream's tiles and terminals
(killing its PTYs) without archiving it. It stays in the active list and
reverts to the moon "stopped" indicator; selecting it again reloads and
respawns everything.

Close is also how you take something off the restored set — it clears the
persisted flag, so a closed workstream does not come back open next launch. It
works on a workstream restored from the last session but never visited, which
has nothing mounted to tear down and skips the unsaved-work prompt accordingly.

The sidebar groups workstreams by what they are doing — **Live** (tiles and
processes running) and **Idle** (kept, but stopped) — with archived work and
repo administration tucked out of the way. "Idle" is a runtime fact rather than
a stored status, which is why closed workstreams used to be indistinguishable
from running ones. See [ADR 019](adrs/019-sidebar-status-sections.md).

## Non-blocking worktree operations

Creating or archiving a workstream runs its git work (pull, worktree
add/remove) on a background thread, so the UI never freezes. The sidebar row
itself shows live provisioning / archiving progress, and failures surface
inline with Retry / Discard. A new (or forked) worktree workstream opens by
itself once it's ready, like a base-repo one: it's selected if you're still on
the workstream you created it from, and otherwise only loaded in the
background, so you aren't pulled away from wherever you went meanwhile.

See [ADR 011](adrs/011-nonblocking-worktree-ops.md).

## Present mode (markdown slides)

Any markdown file opened in Repo Explorer or Session Meta can be
presented as a slide deck.

- Use the three-way **mode selector** (Edit / Preview / Slides) in the file
  toolbar to jump straight to any mode in one click; the Slides segment shows
  for markdown only. `Ctrl+Shift+V` still flips preview ⇄ edit.
- Slides are split on `---` thematic breaks. A leading YAML frontmatter block
  is treated as deck config (for example `fontScale: 1.5`), not a slide.
- Navigate with `→` / `Space` / `PageDown` (next), `←` / `PageUp` (prev),
  `Home` / `End`, or click the right / left half of the slide. An auto-dimming
  control cluster shows the slide counter and a progress bar.
- `Alt+F` (or double-click the tile header) goes fullscreen; `Esc` exits
  present mode back to preview.

Slides render the live editor buffer, so editing a slide and flipping back to
Present reflects changes immediately.

## Keyboard and mouse reference

All app-level commands use **Alt** to avoid conflicts with terminal
(`Ctrl+C/V/...`) and Monaco (`Ctrl+F/P/...`) shortcuts. On macOS the same
combinations are typed with **Option**, and matching uses the physical key
position, so an Option combo that rewrites the typed character still works.

**Every shortcut is listed in the [keyboard reference](keymaps.md)**, generated
directly from the binding registries in `src/domain/`, so it cannot drift from
what the app actually does. Do not restate those tables here.

Behaviour the generated table does not capture:

- **Editor guard.** Tile-creation shortcuts are suppressed while a Monaco
  editor has text focus, so typing `w` in a file never spawns a terminal tile.
- **The `+ Add tile` menu is the in-app cheat sheet.** Each tile type displays
  its own shortcut beside it, read from the same registry.

Mouse:

- **Double-click a tile's header bar** to toggle fullscreen for that tile.
- **Shift-click another tile** while one is focused to compare the two
  side-by-side; the focused tile becomes the left pane.
- **Option-click (Alt-click) another tile** to show the two one above the
  other; the focused tile is on top.

## macOS environment

Apps launched from the Dock, Finder, or Spotlight inherit launchd's minimal
`PATH` (`/usr/bin:/bin:/usr/sbin:/sbin`) and never read `~/.zshrc`, which would
hide `copilot`, `agency`, `node` and Homebrew binaries from every tile.

On a GUI launch Workstreams detects this and asks your login shell for its
`PATH` once, then uses it for spawned tiles and headless runs — so no `PATH`
setup is needed, and an agent calling `npm` or `cargo` resolves the same way
it does in a terminal.

Because that value is snapshotted at startup, **restart the app after editing
your shell profile**.

Terminal tiles run your login shell (`$SHELL`, falling back to `/bin/zsh`)
instead of PowerShell, and the WSL tile is hidden. The Copilot CLI must be
installed and on your `PATH`.

See [ADR 016](adrs/016-macos-support.md) and
[ADR 017](adrs/017-macos-gui-launch-path.md).
