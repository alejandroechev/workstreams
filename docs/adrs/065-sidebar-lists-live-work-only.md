---
id: "065"
status: Accepted
date: 2026-12-23
---

# ADR 065: The sidebar lists live work only

## Status

Accepted (2026-12-23). **Supersedes** the Loaded / Not archived / All filter
stops of [ADR 027](027-work-lanes.md) (and ADR 029's reasoning about them) and
**amends** [ADR 063](063-topics-and-starting-workstreams.md): a topic's log no
longer keeps it active once all its workstreams are archived.

## Context

The sidebar had three stops: **Loaded**, **Not archived** (the default) and
**All**, which also showed archived workstreams, dimmed. The phone instead has a
single **Loaded only** chip next to its tag chips, and never lists archived work.

Topics made the desktop list worse in one way. A topic whose workstreams were
all archived stayed active when its log had entries (ADR 063), so it kept
showing, with nothing in it, in the sidebar, the Start dialog and Move to topic.
Older databases also had topics left active from before the triggers.

## Decision

- **No stops.** The sidebar always shows the workstreams that aren't archived.
  A **Loaded** chip at the start of the tag row (as on the phone) narrows that
  to the workstreams whose tiles are open now; it is remembered, and an old
  "Loaded" stop carries over.
- **Archived workstreams never show** in the sidebar, nor in its search or its
  "N elsewhere" count. Two exceptions, because they have no other place to show:
  a failed creation (as before), and a workstream whose worktree is still being
  removed or whose removal failed (its progress, warning and Retry).
- **A topic is archived with its last active workstream, log or not**
  (`workstreams_settle_their_topic` / `workstreams_leave_their_topic` in
  `topics.rs`, recreated on every start; the memory backend's `settle`).
  `topics::archive_settled_topics` archives the topics older databases left
  active, on every start. A topic with a log and **no** workstreams left (they
  were moved or deleted) still stays active and listed, as before.
- **Archived topics leave the UI**, with their workstreams: no list of topics
  shows them (sidebar, Start dialog, Move to topic). An archived workstream of
  an *active* topic is reached from that topic's page, which lists it with
  **Reopen**.
- **Amended (sidebar layout):** every topic shows its header, a one-off too,
  so the list reads the same for every topic. The filter section (search box,
  Loaded and tag chips) is collapsed by default behind a funnel button in the
  Workstreams header, which lights up while a filter is on; `Alt+K` opens it.
  The choice is remembered (`ws-sidebar-filter-open` in localStorage). The
  "Start something" box is gone: the `+` opens the Start dialog.
- **Amended 2026-12-28 (views, and hiding the pane):** the Loaded chip became
  **All / Loaded / Automatic**, always shown and apart from the search and tags
  (`ws-sidebar-view`; a Loaded chip left on carries over). Monitors made Loaded
  misleading: a pipeline that runs on a schedule or on events works with its
  tiles closed, so under Loaded it ran unseen. Automatic lists those, paused
  ones included, by `pipeline_automations` (Pipeline mode only: in another mode
  a schedule skips and events wait). It isn't called Scheduled because most
  monitors run on events. Closing one says that its pipeline keeps running.
  The list no longer collapses by itself; the whole pane does
  (`ws-sidebar-hidden`, `Alt+Z`), to a strip with the Inbox, so a notice is
  never out of sight.

## Consequences

- There is no way in the app to see or reopen a workstream of an archived
  topic. That is the intent: archiving the last workstream puts the topic
  away. The database keeps everything, and the agent CLI still reaches it.
- A topic's log is no longer a reason to keep it in the list; its entries stay
  in the database.
