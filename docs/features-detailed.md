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

The row's activity slot shows one of four states:

- gray hollow square — stopped (workstream hasn't been opened this session)
- nothing — loaded + idle
- pulsating blue dot — any linked Copilot session is working
- bell icon — an agent finished while the workstream was unfocused (clears on focus)

A workstream allows at most one linked Copilot session; secondary Copilot
session tiles hide the "🔗 Link" button so only the first tile becomes the
linked one.

![New Workstream dialog](assets/feature-workstream-create.png)

**Workstreams without a repo.** Leave **Repo** at *None* and the dialog offers
**New Folder** (the default) or **Existing Folder**. New Folder creates an empty
folder of its own under the **Parent folder** (default `~/Workstreams`), named
after the workstream (`<parent>/<slug>`, with `-2`, `-3`… if taken), and opens
the workstream there with a new Copilot session. The parent folder is the same
setting the phone companion uses for the workstreams it creates, and the last
one you used is remembered.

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

## Sync server monitoring

The **Sync server** button in the sidebar footer shows the shared sync server's
state as a dot: grey (no server configured — set one up under Settings →
Companion), green, yellow (a warning, e.g. a large document) or red
(unreachable, CPU, memory, disk or refused logins). Workstreams checks it every
two minutes while open.

Click it for the **Sync server** panel:
- reachability, and with a **monitor key** the vitals: CPU, memory, swap,
  disk, refused logins;
- 24-hour sparklines and the largest documents with their app;
- open problems, each with **Mute 24 h**, and recent alerts;
- **Settings**: the monitor key (`MONITOR_KEY` from the server's `.env`) and
  every threshold.

Each problem adds one Inbox entry (under **Sync server**, with a hint on what to
check) and one desktop notification when it starts, and one more when it
clears.

```sh
workstreams agent call sync.status
workstreams agent call sync.history hours=6
workstreams agent call sync.mute kind=cpu hours=24
```

See [ADR 040](adrs/040-sync-server-monitoring.md).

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

Open **Pipelines** (in the sidebar, or **Pipelines…** in the Inbox) and paste a
link to an Azure DevOps pipeline (`…/_build?definitionId=N`) or to one of its runs
(`…/_build/results?buildId=N`); `dev.azure.com/<org>/…` and
`<org>.visualstudio.com/…` both work. The pipeline is listed with its ADO
project, its mode and its last result. It doesn't need to belong to a repo in
Workstreams.

| Mode | Notifies |
| --- | --- |
| Off | Nothing; the pipeline stays listed with its last result |
| Failures (default) | Runs that finish `failed` |
| Successes | Runs that finish `succeeded` |
| Both | Either |
| Failure report | No single run; one report per failing pipeline on its own schedule, optionally triaged first (below) |

Partially succeeded and canceled runs never notify. By default only runs of the
repo's **default branch** notify (the branch menu on each row names it, e.g.
"Default branch (main)"), so failures on experiment and feature branches stay
out of the Inbox; pick **All branches** to hear about every branch. Any trigger
counts. Only runs that finish after you add a pipeline (or change its mode or
branches) notify. A retried run that changes to a watched result notifies once
more. Pipelines are checked with the PRs, every two minutes while Workstreams is
open, with your Azure CLI login. A pipeline whose check fails shows the error
on its row, and on the sidebar's Pipelines entry. Each run in the Inbox shows
its result, run number, branch, trigger and finish time; clicking it opens the
run in ADO and marks it read. See
[ADR 038](adrs/038-pipeline-notifications.md).

A failed run has a **Triage now** button: a headless Copilot run reads the
failure and says whether it needs you (see *Triage* below). Failed runs
investigated before triage existed keep their **Open investigation** button,
which switches to that workstream.

```sh
workstreams agent call inbox.pipeline_add url='https://dev.azure.com/<org>/<project>/_build/results?buildId=<n>' mode=failures
workstreams agent call inbox.pipelines
workstreams agent call inbox.pipeline_mode pipeline=<pipeline-id> mode=both
workstreams agent call inbox.pipeline_remove id=<pipeline-id>
workstreams agent call inbox.pipeline_set_repo pipeline=<pipeline-id> repo=<repo-id|none|auto>
workstreams agent call inbox.triage pipeline=<notification-id>
```

`inbox.list` returns `pipelines` and `pipeline_items` next to the PR events,
and `inbox.read id=<notification-id> read=true` works for both kinds.

#### Failure reports

A noisy or flaky pipeline can be set to **Failure report**. Its runs no longer
notify one by one. Instead each such pipeline reports on **its own schedule**,
picked on its row in the Pipelines manager: every N hours (1–23, counted from
entering the mode or the last report), every N days at a time (1–14), or on
chosen weekdays at a time (local time, DST-safe). Out-of-range values are
refused with a message. At each slot, a pipeline that had a failed run since
its previous report gets **one** Inbox entry, titled with the period it covers
("Failure report — CI-Main · last 4 h"): "5 of 12 failed", *Still failing* or
*Passed since* (the newest run succeeded), and the last failed run as a link.
Expand it to see each failed run's number, branch, finish time, link and
**failing step**. A pipeline with no failures gets no entry. If Workstreams was
closed at a slot, the report arrives within a poll after the next start,
covering the gap (at most the larger of 7 days and the period). The failing
step costs one ADO request per failed run, at most 20 per pipeline per day;
later runs say "step not fetched". Pipelines that were in Daily failures moved
to Failure report every day at the old digest time.

#### Triage

With **Triage: On** (next to the schedule; only in Failure report), a due
report with failures isn't posted: a **headless Copilot run** triages it first,
and the row shows **Triaging…**. It runs your configured Copilot command as it
is, with `-p`, a new session id, `--no-ask-user` and `--output-format json`, no
terminal, in a hidden worktree of the pipeline's repo (fresh from the default
branch on origin) or your home folder. It reads the logs with `az`, changes
nothing, and answers `VERDICT: ISSUE` or `VERDICT: NO_ISSUE` with a summary
(NO_ISSUE only when every failure is transient or already resolved).

- **No issue**: nothing reaches the Inbox; the row shows a green **No issue ·
  time** chip whose popover shows the summary. The worktree is removed.
- **Issue found**: one Inbox entry "Issue found — CI-Main" with the summary,
  the report collapsed below, and **Open in new workstream**, which opens a
  workstream on the triage's worktree with a Copilot session resuming the
  triage (a second click goes back to it). The chip is red.
- **Triage inconclusive** (no verdict, a failed run, 60 minutes without an
  end, a question for you, or the app closed meanwhile): one entry with the
  reason, the report and Open in new workstream. The chip is amber.

**Triage now** on a failed run, a report or a pipeline row starts the same
triage by hand. One triage runs per pipeline at a time (a slot due meanwhile
waits for the next one); at most the **triage cap** (Pipelines header,
default 10) start automatically in any 24 hours, beyond it the plain report is
posted; while the Inbox is muted none starts. Each row's chip lists its last
10 triages, and worktrees of triages never opened are removed after 7 days.
See [ADR 047](adrs/047-failure-reports-and-headless-triage.md).

```sh
workstreams agent call inbox.pipeline_mode pipeline=<pipeline-id> mode=failure_report every=4h
workstreams agent call inbox.pipeline_mode pipeline=<pipeline-id> mode=failure_report every=weekly:mon,thu@09:00
workstreams agent call inbox.pipeline_triage pipeline=<pipeline-id> value=on
workstreams agent call inbox.triage pipeline=<pipeline-id>
workstreams agent call inbox.triage_cap value=5
```

`inbox.list` returns `pipeline_digests`, `pipeline_triages` and `triage_cap`;
`inbox.pipelines` returns each pipeline's `report_schedule`, `schedule_label`,
`triage` and `last_triage`.

### Mute all

**Mute all** in the Inbox header stops recording new entries from every
source (pull requests, pipelines, reports and triages, agent messages, schedule notices,
sync alerts) until you turn it off, or until a date and time you pick. Muted
events are dropped, not saved for later, and nothing from the muted time shows
up after you unmute. While muted, the Inbox shows a *Muted* banner and the
sidebar shows a muted bell instead of the count. Entries already in the Inbox
stay, and the phone companion keeps working.

```sh
workstreams agent call inbox.mute_all_on until=2026-12-01T08:00:00Z
workstreams agent call inbox.mute_all_off
```

`inbox.list` reports it as `mute`. `inbox.unmute_all` is different: it clears
the PR "Stop tracking" rules.

### Pull requests

The PR part of the Inbox collects Azure DevOps pull request activity as a
stream of events, grouped per pull request. In **Repos**, select an ADO repo and
pick a **PR notifications** mode. The selector saves immediately, independently of
**Save changes**. Install Azure CLI and run `az login` with the account that can
access the repository.

| Mode | Watches |
| --- | --- |
| Off | Nothing; polling stops for that repo (default) |
| Reviews assigned to me | PRs that name the signed-in user directly as reviewer |
| PRs I opened | PRs authored by the signed-in user, including drafts |
| Both | Either of the above; the author role wins when a PR matches both |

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
| Disable | Stop polling that repo; keep its history and baselines |
| Archive repo | Keep notifications enabled until explicitly switched off |
| Connection failure | Show the repo error and keep the last successful snapshot; auth failures include `az login` guidance |
| Mute | **Stop tracking** (bell icon) on an event stops tracking events like it in **every repo**: same kind, same subject (gate name, reviewer, comment author, or PR author) and same outcome, so muting "Comment requirements passed" keeps "… failed". New matching events are skipped and existing ones are marked read. **Muted (n)** lists the rules; **Reset all** lifts them without replaying what was skipped ([ADR 036](adrs/036-pr-inbox-mutes.md)) |
| Passive signal | Sidebar footer shows an accented pill counting **pull requests** with at least one unread event (capped at `99+`) and brightens the row, so no click is needed to notice new activity |

ADO polling starts with the application, not with the inbox or a workstream.
A single native worker checks enabled repos every two minutes after the previous
pass completes. Enabling a repo schedules its first check within two seconds when
the worker is idle. The UI refreshes the local inbox every five seconds; those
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
workstreams agent call inbox.configure repo=<id-or-name> mode=both
workstreams agent call inbox.list
workstreams agent call inbox.read id=<notification-id> read=true
workstreams agent call inbox.read id=<notification-id> read=false
workstreams agent call inbox.configure repo=<id-or-name> mode=off
workstreams agent call inbox.mute id=<notification-id>
workstreams agent call inbox.unmute_all
```

`mode` accepts `off`, `reviewer`, `author` or `both`.

`inbox.list` includes each event's kind, summary and mute key (`subject`,
`outcome`), notification URLs, read state, per-repo connection errors, last
successful check timestamps and the active `mutes`.
See [ADR 030](adrs/030-ado-pr-inbox.md) and [ADR 031](adrs/031-pr-inbox-event-stream.md).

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

## Code viewer tiles

Monaco Editor with syntax highlighting for 20+ languages, plus the editable
behaviour described under "Editable text files".

![Monaco editor with TypeScript syntax highlighting](assets/feature-code-editor.png)

## Doc viewer tiles

VS Code-style markdown renderer with:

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

Repo Explorer / Session Meta / Workbench file-detail panes use a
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
- **Live:** for a feature run, the graph follows the run — the runner re-reads
  the session's todos after each tool call and at each stage — and every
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

### Feature runs

**New feature run** in the Plan tile hands an idea to the flow above, run by a
headless Copilot session ([ADR 049](adrs/049-feature-runs.md)):

- **Stages**, in order, each a turn of one session (`--session-id` first,
  `--resume` after): Idea, Grill (`grill-me`), Spec · Acceptance · Plan
  (`after-grill`), Implement (todo id in each commit message), Review
  (`adversarial-review`, at most 3 rounds, reviewer from the other model
  family), Validate (`validate-acceptance`) and Ship (your event prompts). Any
  stage but Idea and Ship can be skipped (Ship's prompts only run past the
  before-ship gate). No time limits; any number of runs at once.
- **The dialog** (no presets; it starts from your last run in this workstream,
  idea and name empty): the idea, a name (derived from the idea, editable), the
  model (the project default) with per-stage overrides, where the code changes
  (this workstream's folder — with a warning first when it has uncommitted
  changes —, this workstream's worktree when it is one, or a new worktree and
  branch `feature/<name>`, the default), the gates (Grill on, Acceptance on,
  Plan off, Before ship on), *Let the agent stop and ask me* (on), phone
  notifications (none / only when it finishes or fails / every gate, question,
  failure and finish), Skip per stage, and event prompts.
- **Event prompts** have an id, a When (after Spec · Acceptance · Plan,
  Implement, Review or Validate; when waiting for me; when the run fails; when
  it finishes; after event prompt `<id>`) and a prompt, and run as extra turns
  in the run's session. Cycles, empty and duplicate ids are refused (the
  message names the cycle); renaming an id updates the prompts chained to it.
  Quick add: draft-pr, push, ready, deploy, phone-summary.
- **Gates** wait with a yellow stage, a *Waiting for you* banner, a *needs you*
  badge, an Inbox item and (per the setting) a phone message. Finish the round
  in Answer mode, or press *Approve — the run continues* in Acceptance Review;
  the plan and before-ship gates have *Approve*. *Request changes* re-runs the
  stage with your text; *Stop run* keeps the worktree and branch. With the
  grill gate off, the agent answers with every recommendation, recorded as
  `reco (auto)`.
- **Questions and failures:** a `NEEDS INPUT:` answer waits with a reply box
  (or, with asking off, is logged as an assumption). A crash is retried once;
  then a failure banner offers Retry stage, Resume with instructions and Stop
  run, and the "when the run fails" prompts run. **Kill stage** stops the
  running stage's process group without those prompts. Prompts fired when
  waiting or when the run fails only report their own failure (logged, no
  gate); a failing finish prompt stops at a failure gate. An event prompt's child runs only after it
  succeeds; its `NEEDS INPUT:` waits for your reply. A plan turn that wrote no
  `acceptance.md` stops at a failure gate instead of the acceptance gate.
- **Stale actions are refused:** every gate has an id, and every gate action
  (a click, a CLI call with `gate=<id>`, a phone reply) names the gate it was
  made for; one without it, or for a gate the run has already left, says so
  instead of acting on the next one. *Stop run* works at any time. *Kill
  stage* names the turn it means, so a late click can't kill the next one.
- **Where to watch:** a new-worktree run gets a "feature: <name>" workstream
  nested under the starting one (Plan tile on the run, Repo Explorer on the
  worktree), listed with its badge in the starting Plan tile. Its branch is
  always new: a `feature/<name>` that already exists is refused. A run in
  place shows behind a *This session's features* / *Run: <name>* switcher.
  Inbox items about a run go to its own workstream even while the Inbox is
  muted, and opening one focuses the run in a Plan tile (one is added when
  the workstream has none). *Changes* shows the diff since the commit the run
  started from.
- **The stage strip** tops the Plan tile for every feature: not started,
  running, waiting for you, done, failed, skipped; click a stage to open its
  tab. For a run, gated stages show *● you* and Kill stage shows while one
  runs; for an interactive feature the strip is inferred from the grill's
  Status, acceptance approval, the todos, plan.md's `review_status` and the
  validation results. A run also has **Log** (by stage; tool calls folded;
  gate actions, event prompts, errors, config changes and assumptions marked),
  **Changes** (the Repo Explorer diff against the base branch) and **Config**
  (edits apply to what hasn't started, each logged). The **Graph** is live
  during a run and records each todo's status history (see Plan tile above).
- **Phone:** each live run's thread ("Feature run: <name>") can be replied to:
  an answer resumes a question, `approve` or `stop` acts on a gate.

CLI parity: `workstreams agent call feature_run.start idea=@- [name=…] [where=…]
[config=<json>]`, then `feature_run.list|get|approve|request_changes|answer|stop|
kill_stage|retry_stage|resume|update_config` (see the `feature-run` skill).

## Pair Pilot tile

Pair with a Copilot agent that **drives** while you **navigate** (ADR 051): it
types code into a shared editor at human pace and explains each step aloud,
and you interrupt it whenever you want. Add one from **+ Add tile → Pair
Pilot**, or use **New pairing workstream** (the people icon next to `+` in the
sidebar): the usual new-workstream form, folder or new worktree, creating a
workstream whose only tile is Pair Pilot. It can sit next to a Copilot session
tile; it works in the workstream's folder or worktree.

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
  action=take|now|handback note=…`, and `pair.switch`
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

## Workbench tile

A per-workstream scratch list of files you're actively working on. Right-click
on file rows or the open-file toolbar gets the shared file context menu (copy
path / copy filename / open in system). The opened file's full path is shown
in the viewer toolbar.

## App settings

Status-bar gear opens a Settings modal with one tab per section — Fonts,
Terminal, Copilot CLI, Devlog export, Rendering, App behavior and Phone
companion (arrow keys move between tabs). The modal keeps a fixed size within
the window, and Reset defaults stays at the bottom on every tab:

- Three global font sizes: code editor, markdown body, terminal cell
- Terminal scroll speed
- Configurable Copilot CLI command (default `agency copilot --yolo`; set to
  `copilot --yolo` to use the public GitHub Copilot CLI)
- Confirm-close dialog (with a "Don't ask again" checkbox)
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
| See the list | Every non-archived workstream, in sidebar order, with lane, loaded state and session count. Updates as you change things here. |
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

## Periodic sessions

Scheduled Copilot work runs headless in a **Periodic session** tile while
Workstreams is open ([ADR 046](adrs/046-headless-periodic-sessions.md), building
on [ADR 044](adrs/044-periodic-sessions.md)). Each tile has its own Copilot
session; each run is the workspace's configured Copilot command, unchanged, plus
`-p <prompt> --session-id=<S>` (first run) or `--resume=<S>` (later runs)
`--no-ask-user --output-format json`, as a plain process in the workstream's
folder. The agent remembers earlier runs, and no run can wait for input.

| Do | What happens |
|---|---|
| Add tile → **Periodic session** | The form: the prompt, a frequency, and **Notify in Inbox** / **Notify my phone** (both off). Saving adds a terminal-less tile; its first run is at the first scheduled time; nothing starts now. |
| **Run now** (tile header) | Runs the prompt at once (skipped, and recorded, while a run is going). |
| **Edit schedule** (tile header) | Edits the prompt, frequency and toggles; the next run is re-planned. |
| Reply box (tile footer) | Runs your text as the session's next turn now, like a run. |
| **Open interactively** (tile header) | Opens an ordinary Copilot tile in the same workstream resuming the session. While any open Copilot tile is on that session the schedule shows **Paused while open interactively**: due runs pass, Run now and replies start nothing. Close it to resume (no catch-up). Offered after the first run. |
| Sidebar → **Schedules** | Every schedule: workstream, tile, the prompt's first line, frequency, next run, last result; **Run now**, **Pause/Resume**, **Edit**, **Delete** (which removes the tile). |
| `workstreams agent call schedule.create prompt=@- frequency=daily:09:00` | An agent makes a new Periodic session tile on a fresh session in its workstream (also `schedule.list/run/pause/resume/delete`). |

- **Results:** every run ends with one result: **ok** (exit 0), **failed**
  (non-zero exit or the command couldn't start), **timed out** (still going
  after 60 minutes; its process is killed), or **needs input** (the agent began
  its final reply with `NEEDS INPUT:`, which every run prompt asks it to do
  when it needs a decision; shown in amber with the question).
- **Run log:** newest first, each run's result, start time and duration;
  selecting one shows its prompt, then every agent message in order (tool
  calls are not shown) and any question. A running run appends messages live,
  and keeps them when the log is re-read mid-run. The last 50 runs per
  tile are kept across restarts, each with its JSONL events file.
- **Notifications (by Workstreams, not the agent):** **Notify in Inbox** posts
  each ok run's answer to the Inbox; failed, timed-out and needs-input runs
  always do. **Notify my phone** (with the companion on) posts each run's
  prompt and answer to the tile's phone thread; a reply from the phone runs
  the next turn and its answer comes back there. Mute all silences the Inbox
  posts as it does every other source.
- **Frequencies:** hourly, every N hours, every N minutes, daily at HH:MM,
  weekly on a day at HH:MM, in the laptop's local time (DST-correct). Anything
  more often than every 5 minutes is refused.
- **Busy and missed runs:** one run per tile; a run due while another is going
  is skipped and listed as *skipped*. Runs missed while the app was closed or
  the laptop slept are never caught up.
- **Failures:** three failed or timed-out runs in a row pause the schedule
  with one Inbox entry; an ok or needs-input run resets the count. Resume
  clears it.
- **Lifecycle:** closing the tile deletes its schedule; deleting the schedule
  removes the tile; archiving the workstream pauses its schedules (unarchiving
  leaves them paused). Workstreams with schedules show a clock in the sidebar.
- **Upgrading:** a schedule made on an ordinary Copilot tile before this moves,
  once, to a new Periodic session tile on the same session, with its prompt,
  frequency, toggles and pause; the old tile shows a one-time notice and,
  while it stays open on that session, keeps the new tile paused.

## Session persistence

Workstreams, tile layouts, terminal scrollback, and per-tile view state all
survive app restarts.

## Copilot CLI enrichment

Reads the session-store DB for context %, turn count, summaries. Surfaces
session state per linked tile.

## Copilot sessions

Each workstream has at most one *linked* Copilot CLI session. The linked
session is what the Repo Explorer, Code Review, Goal Loop and inline-comment
surfaces read from and write to, which is why secondary Copilot tiles hide the
"🔗 Link" button.

The tile shows a live activity indicator while the agent is working and rings a
bell when it goes idle while unfocused. The CLI command is configurable — the
default is `agency copilot --yolo`; set it to `copilot --yolo` to use the public
GitHub Copilot CLI.

The command is global by default, but each **repo** can override it: open
**Repos** from the sidebar footer, pick a repo, and set a **Copilot command**
(blank inherits the global). Every workstream in that repo then spawns sessions
with the repo's command — useful when one repo needs a different launcher from
the rest.

## Goal loops

> **Hidden by default (2026-10-09).** Not offered in the add-tile menu and its
> shortcut does nothing; a saved tile shows a placeholder. The code and its data
> are kept — set `VITE_ENABLE_GOAL_LOOP=1` to bring it back
> ([ADR 035](adrs/035-hiding-unused-tiles.md)).

A goal loop runs a bounded orchestrator → worker pipeline against the repo
until the goal is met, and it must prove progress: every definition has to
include deterministic verification, an independent evaluator, human approval,
or a layered combination of those.

[Watch a deterministic seeded run](assets/demos/goal-loop.webm) move from its
reviewable definition through working state to measured stages and accepted
evidence.

Definitions are strict `files/loops/*.loop.yaml` files stored in the
workstream's bound Copilot session (the `create-loop` skill can generate one).
`Alt+L` (`Option+L` on macOS) opens the tile, which has two tabs:

- **Definitions** lists every definition on the left and opens the selected
  YAML in an editor on the right, the same shape as the Repo Explorer diff
  view. **Run** in the toolbar saves any pending edit, reparses the catalog,
  and starts the definition currently open — so a run always pins the YAML on
  screen. Invalid files are listed too, and can be repaired in place, but
  cannot be run.
- **Loops** lists every run, newest first, filtered by All, Running, Completed
  or Attention. Selecting a run shows its evidence on the right. Finished runs
  stay readable, and each row keeps the definition it started with rather than
  whatever is selected today.

Starting a run switches to **Loops** with that run selected.

Execution model:

- `limits.taskAttempts` configures the **total** worker attempt budget,
  including the initial attempt.
- Accepted batches feed back into orchestration, and the run continues until a
  cycle reports that the overall goal has no work remaining.
- Verifiers may be repository scripts outside the definition folder.
- When a task exhausts its attempt budget, the orchestrator is asked to split it
  into narrower tasks and the run continues. The failed task is kept as
  **Superseded** — its verifier output, evaluator feedback and timings stay
  readable as the reason the smaller tasks exist, but it no longer blocks the
  run or counts as needing attention. Only `attention` tasks are re-planned:
  `blocked` and `interrupted` are deliberate escalations and go straight to a
  human. If decomposition yields nothing usable, the run stops and says so.
  See [ADR 025](adrs/025-orchestrator-replan-on-attention.md).
- `limits.replanAttempts` sets how many re-plans one run may spend. It defaults
  to `1`; use `0` to escalate to a human on the first stuck task, or a higher
  number for objectives whose right decomposition is hard to guess up front.
- Every run pins the exact YAML and its SHA-256 hash, so the evidence stays
  durable even if the definition later changes.

Human-gated runs persist an **Awaiting approval** stage with Approve / Request
revision / Reject actions in the tile, plus an approval indicator in the
sidebar.

**Pause survives a restart.** Pause a run, quit the app, reopen, and Resume.
Queued tasks are preserved and the wall-clock budget is refreshed, because time
spent paused is not compute time.

The run view is overview-first. State, elapsed time, next expected evidence and
a **measured time breakdown** (per-role totals plus the single slowest stage)
sit at the top, while the definition, objective, task list and event timeline
stay collapsed. Every agent and verifier episode records its own duration, so
"which step is slow" is answered from evidence rather than guesswork. Tasks are
listed **newest-first** with a sort toggle and a state filter, long results
collapse to a preview, and the list auto-opens only when something needs
attention. Each card foregrounds only the current state or the latest
actionable evaluator request, keeping worker JSON, evidence and historical
evaluations behind **Details**.

The same controller is scriptable, so definitions can be authored and verified
without opening the app:

```bash
npm run loop:cli -- validate <repo> <file>   # check against the authoritative parser
npm run loop:cli -- list <repo>              # discover definitions
npm run loop:cli -- run-file <repo> <file>   # execute one
```

MVP1 is manual and local: a loop runs while Workstreams is open. See
[ADR 021](adrs/021-manual-coding-goal-loop.md),
[ADR 022](adrs/022-versioned-loop-definitions.md), and
[ADR 023](adrs/023-human-loop-approval.md).

## Task board and devlog export

> **Retired (2026-09-15).** The board is hidden behind the `tasks` feature
> flag and no longer ships enabled — see
> [ADR 028](adrs/028-sunsetting-the-task-board.md). Tracking work in it made
> work harder to track, and the free-form text file won. The code and all 26
> tasks / 213 events are intentionally still there; set `VITE_ENABLE_TASKS=1`
> to bring it back. The **Devlog export** settings tab is hidden with it
> ([ADR 035](adrs/035-hiding-unused-tiles.md)).
>
> The **quick-note bar** described below is *not* retired. It is the part that
> survived — 87 manual notes on a near-daily cadence — and its history is meant
> to become a per-workstream activity log. The rest of this section describes
> the board as it still behaves with the flag on.

The task board is a **global** surface (sidebar → **Tasks**), not a tile,
because a task may have no workstream and often outlives the one it had.

Five columns match the active status vocabulary used in a hand-written devlog
(⚒️ 👁️ 🧊 🚗 🙋 ✅), with:

- **Label swimlanes**, so a long in-progress column stays scannable.
- **Per-column tinting with lane separators.** In progress is the most salient
  column and labels itself `In progress (active)`, so the cue never rests on
  colour alone.
- **Drag-and-drop** between columns. Dropping a card back on its own column is
  a no-op, so `🕵️` and `❌` keep their glyph.

Each card shows its **open subtasks with individual state** plus a done/total
count (completed subtasks drop off the card and stay visible in the detail
panel) and links straight to the **workstream** it is attached to.

Per task there is an **append-only activity log** and one **free-form Notes**
field — editable multi-line context that lands in the exported page. Notes can
be deleted but never rewritten. **URLs in log entries are clickable**, and links
found in the notes are surfaced as a clickable row under the box; both open in
the system browser.

Input commits differ by field on purpose: the single-line **label and subtask
boxes commit with `Enter`**, while the log entry box keeps `⌘⏎` so a multi-line
entry is still possible.

A workstream's `⋯` menu has **Create task…**, which opens the board with a task
already created, named after the workstream, attached to it, and selected for
renaming — and **Go to task** once it is bound, since the relation is 1:1.
Creating a task always opens **that** task's detail pane, even if another was
already selected. The sidebar keeps an always-on list of **in-progress tasks**
that navigates straight to the bound workstream, or, when you are already in
it, opens the task on the board.

**Export** renders the **last work day or today** (your pick, skipping
weekends) into your wiki as markdown — one `##` section per task with its
labels, workstream, subtasks, notes and event log — then commits and pushes it.
Export is one-way and never overwrites a page it did not generate. **Preview**
shows exactly what would be written without writing anything.

See [ADR 020](adrs/020-task-board-devlog-export.md).

## Local code review

> **Hidden by default (2026-10-09).** Not offered in the add-tile menu and its
> shortcut does nothing; a saved tile shows a placeholder. The code and its data
> are kept — set `VITE_ENABLE_CODE_REVIEW=1` to bring it back
> ([ADR 035](adrs/035-hiding-unused-tiles.md)).

A diff-first, PR-style review tile for AI-agent *or* human-written code, with
no Azure DevOps round-trips and no MCP. `Alt+A` opens it.

Pick a diff source (working tree, last commit, or a branch base), read the real
diff, comment inline on the modified side, and **edit code in place** in the
diff when the source is the working tree.

Comments live in the bound Copilot session's own `session.db`. The agent reads
and replies with its built-in `sql` tool (guided by the `code-review` skill),
and you pull in the replies with the **Sync** button.

See [ADR 014](adrs/014-code-review-tile.md).

## Search all files

The Search tab (or `Ctrl+Shift+F`) runs a fast content search across the repo,
respecting `.gitignore` and grouping matches by file with highlighted previews.
Click a result to jump straight to that line.

Toggle case-sensitive (`Aa`) or regex (`.*`) matching. `Ctrl+P` still does
filename search. Searches run off the UI thread, so they never freeze the app.

See [ADR 012](adrs/012-repo-content-search.md).

## Editable unstaged diffs and review threads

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

## Code walkthrough (experimental)

> **Hidden by default (2026-10-09).** Not offered in the add-tile menu and its
> shortcut does nothing; a saved tile shows a placeholder. The code and its data
> are kept — set `VITE_ENABLE_WALKTHROUGH=1` to bring it back
> ([ADR 035](adrs/035-hiding-unused-tiles.md)).

Step through a Rust test's **real execution** to understand code, not to debug
it. Because it is a replay, you can also step **backwards**.

Record once, then replay in the app:

```bash
node scripts/trace-record.mjs --test <name> [--package <crate>]
```

The walkthrough tile drives a bound Repo Explorer, so you get debug order *and*
the freedom to wander off and hit **Resync**. Traces are stored under the owning
Copilot session, not in your repo, so they never show up in `git status`.

Replay works on any platform. **Recording** needs a debug adapter:

- macOS / Linux — `lldb-dap` (Xcode Command Line Tools or an LLVM install).
- Windows — [CodeLLDB](https://marketplace.visualstudio.com/items?itemName=vadimcn.vscode-lldb)
  (`code --install-extension vadimcn.vscode-lldb`), because it bundles the PDB
  reader an MSVC-toolchain Rust build needs.

Point `WORKSTREAMS_DAP_ADAPTER` at an adapter in a non-standard location.
Recording *from the tile* is macOS-only for now; on Windows use the CLI.

Test discovery is explicit rather than automatic: enter an optional Cargo
package (`-p`) and name filter, then press **Load**. It runs in the background
and does not open a terminal window.

`Alt+D` opens the tile (disabled by default — see App settings and feature
flags). With it focused, `↑`/`↓` step, `o` finishes the current function and
returns to its caller, `Home`/`End` jump to the ends, and `r` resyncs the
editor.

Equivalent CLIs:

```bash
node scripts/trace-tests.mjs --manifest-dir <dir> [--package <name>] [--filter <text>]
node scripts/trace-replay.mjs <trace.json>
```

See [ADR 018](adrs/018-code-walkthrough-debugger.md).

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
workstreams agent call ws.lane lane="Media Store"   # or lane=none to unfile

# The common flow: a workstream with its own worktree and branch.
workstreams agent call ws.create name="Read chunks" type=worktree \
  repo=<id from repo.list> branch=eralvare/add-read-chunks

# Or one that works directly in the repository clone.
workstreams agent call ws.create name="Waimea main" type=base_repo repo=<id>
```

Pull requests can be linked to a workstream, many-to-many: a workstream often
carries several PRs, and the same PR is frequently relevant to more than one
workstream — the one whose branch produced it, and the one reviewing it.

```sh
workstreams agent call pr.link url=https://dev.azure.com/org/proj/_git/repo/pullrequest/25563 note="review round 2"
workstreams agent call pr.list
workstreams agent call pr.unlink url=https://.../pullrequest/25563
```

The URL is parsed when it is stored, so a typo is rejected while the agent can
still fix it and a listing can show `repo#25563` instead of the full URL.
Re-linking is idempotent — the same PR pasted in either Azure DevOps host shape,
with different casing or a `?_a=…` query string, resolves to one link rather
than several — and never erases an existing note. This stores the **link only**:
nothing reads the pull request, its comments or its builds.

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

Not yet implemented: handing a task off to a freshly provisioned workstream with
a primed session, and Windows support (named pipes need their own answer for the
path and permission model).

## Work lanes and the workstream list

Workstreams live in one list, grouped into **work lanes** — collapsible folders
for related work. A lane holds any number of workstreams, a workstream sits in
at most one, and a lane is independent of the repository: `project_id` already
carries that, so a lane can span several repos or split one.

The double-chevron button in the Workstreams header collapses every lane at
once, or expands them all when they're all collapsed; like a single lane's
state, it's remembered.

Drag a workstream onto a lane to file it, or onto **No lane** to take it out.
"No lane" is always visible, even when empty, because it is what you drag onto
to remove a workstream from a lane. Dropping onto a row joins that row's lane.

Lane names are unique regardless of case, and **deleting a lane never deletes
its workstreams** — they fall back to "No lane".

**Filter by text.** A box above the stops narrows the list as you type, matching
the workstream name **and** its repo name — so "waimea" finds every workstream
in that repo even though none of them says "waimea". `Alt+K` focuses it from
anywhere, `Esc` or the `×` clears it. It is not persisted: a stop is a standing
preference, a search is a question you asked once, and reopening the app to a
list mysteriously missing most of its rows would be a bug.

Two things behave differently while you are typing:

- **Empty lanes disappear.** They normally stay visible as drop targets
  ([ADR 027](adrs/027-work-lanes.md)), but that is about dragging, and eight
  empty lane headers around one hit is unreadable. They come back when the box
  is cleared.
- **A failed creation stays visible** whatever you type, for the same reason it
  survives every other filter: it has no other signal, so a search that hides it
  hides the only evidence something is broken. A workstream that is merely
  `creating` gets no such exemption.

If the text matches nothing under the current stop but *does* match elsewhere,
the list says so and gives the count — otherwise searching for something you
archived last week looks like the search is broken.

The list is filtered by three stops:

| Stop | Shows |
| --- | --- |
| **Loaded** | Workstreams you have open — including ones restored from the last session |
| **Not archived** | Everything still in play (the default) |
| **All** | Including archived, rendered dimmed |

The labels name the axis deliberately. "Loaded" asks whether you have this
workstream open; archived asks whether you have put it away. They are different
questions — a workstream can be either, both, or neither — so calling the first
stop "Live" would imply one scale across two different things.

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
vanish exactly when it needs attention. A lane whose rows are all filtered out
keeps its folder and shows a hidden count, so it never looks deleted.

**Clicking an archived workstream** offers to unarchive and open it. It asks
first, and refuses when the worktree is gone — archiving can delete the
worktree, so unarchiving blindly would open an empty workspace that looks broken
for invisible reasons.

Ordering is automatic: lanes and workstreams sort by name, case-insensitively
and with numeric collation, so `PR 10` follows `PR 9`. Manual drag-ordering was
removed so that drag could mean lane membership and nothing else.
See [ADR 027](adrs/027-work-lanes.md).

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

Any markdown file opened in Repo Explorer, Workbench, or Session Meta can be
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

- **Feature-flagged tiles.** `Alt+A` (code review), `Alt+D` (code walkthrough)
  and `Alt+L` (goal loop) sit behind the `code-review`, `debug-walkthrough` and
  `goal-loop` sunset flags, all off by default. The keys are still parsed, but
  the app refuses to create a hidden tile, so they do nothing
  ([ADR 010](adrs/010-feature-flags.md), [ADR 035](adrs/035-hiding-unused-tiles.md)).
  The generated reference marks each row with its flag name rather than hiding
  it. (`Alt+P`, the Plan tile, is no
  longer flagged — [ADR 034](adrs/034-grill-answer-mode.md).)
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
`PATH` once, then uses it for spawned tiles, loop verifiers and trace
recording — so no `PATH` setup is needed, and a verifier calling `npm` or
`cargo` resolves the same way it does in a terminal.

Because that value is snapshotted at startup, **restart the app after editing
your shell profile**.

Terminal tiles run your login shell (`$SHELL`, falling back to `/bin/zsh`)
instead of PowerShell, and the WSL tile is hidden. The Copilot CLI must be
installed and on your `PATH`.

See [ADR 016](adrs/016-macos-support.md) and
[ADR 017](adrs/017-macos-gui-launch-path.md).

## Rust Pocket learning service

Workstreams compiles and tests answers from the Rust Pocket phone app
([ADR 042](adrs/042-rust-pocket-learning-service.md)). Each check runs real
`rustc`/`cargo test` in its own folder (not a sandbox), with timeouts and an
output cap, and reports each test and each declared constraint. Agents can queue
a check and read the result:

```sh
workstreams agent call learning.check request=@- <<'END_OF_REQUEST'
{"card_id":"even","card_version":"1","harness":{"cases":[{"name":"evens","body":"assert!(is_even(2));"}]},"source":"pub fn is_even(n: i32) -> bool { n % 2 == 0 }"}
END_OF_REQUEST
workstreams agent call learning.jobs id=<job-id>
```

**Pairing.** Settings → Phone has a **Rust Pocket** section under the phone
companion. *Set up Rust Pocket* creates its document (reusing the companion's
sync server enrolment when it's the same server) and shows a QR code with a key
of its own. *Unpair…* and *Pair a new phone…* change only that key; the
companion stays paired either way, and a request signed with one app's key is
refused by the other.

**Packs.** Rust Pocket's *Generate pack* asks Workstreams to draft new cards on
a topic with the same tool-less Copilot, then validates them at once with the
real compiler: each exercise's reference solution must pass and a deliberately
wrong answer must fail. The draft, with each card's validation, goes back to
the phone for review; nothing joins the shelf until you approve it there.

```sh
workstreams agent call learning.pack request=@- <<'END_OF_REQUEST'
{"topic":"Slices and arrays"}
END_OF_REQUEST
```

**How the phone reaches the Mac.** Requests and results travel through a
learning document of their own on your SyncEngine server, never the
companion's. Workstreams accepts only requests signed with the Rust Pocket key
and at most five minutes old; each attempt runs at most once, and each result
is signed and bound to the exact request it answers. Rust Pocket must use the
same sync server; the pairing code names it.

The tutor answers help requests (`nudge`, `hint` or `solution`) with one
`copilot -p` call that has no tools, so a help request can never run commands
or edit files. Its reply is read the same way:

```sh
workstreams agent call learning.help request=@- <<'END_OF_REQUEST'
{"card_id":"even","card_version":"1","level":"hint","exercise":{"prompt":"Return whether n is even"},"source":"pub fn is_even(n: i32) -> bool { n }"}
END_OF_REQUEST
```

