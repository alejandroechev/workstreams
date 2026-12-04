---
id: "050"
status: Accepted
date: 2026-12-04
---

# ADR 050: A live, interactive plan graph with a todo drill-down

## Status

Accepted (2026-12-04). Milestone 2 of feature runs
([ADR 049](049-feature-runs.md)): US-12 and US-13 of
`files/features/feature-runs/spec.md`, grill decisions F2, F3, F4 and R2-A6.
Replaces the Mermaid rendering of the Plan tile's Graph tab.

## Context

The Plan tile's Graph tab drew a plan's todos as a Mermaid `graph TD`
(`todo-deps-mermaid.ts`): a static picture, read once when the feature was
selected, that could not be clicked and did not move while a run worked
through the todos. A feature run (ADR 049) already streams its agent's JSONL
and knows when a stage changes, and the user wants to see progress live and to
drill into a todo: what it depends on, when it started and finished, what the
agent did meanwhile, its commits and the review findings about it.

The session's `todos` table keeps only the current status, so there is no
history to read back.

## Decision

### React Flow with a dagre layout, loaded lazily

The Graph tab is `src/tiles/feature-run/FeatureGraph.tsx`, built on
**`@xyflow/react`** (React Flow, MIT) with an automatic left-to-right layout
from **`@dagrejs/dagre`** (MIT; small and synchronous, unlike elkjs). The Plan
tile loads it with `React.lazy`, so React Flow, its stylesheet and dagre load
only when a graph is shown — as Excalidraw does for the Diagram tile (ADR 043).

- **Nodes** show the todo id, title and status, coloured: pending (grey), in
  progress (blue, with a pulsing dot), done (green), blocked (red). Other
  statuses read as pending.
- **Edges** run from a dependency to the todo that needs it, and turn green
  once the dependency is done. Edges to todos outside the plan are dropped.
- **Pan and zoom** by dragging and scrolling; a toolbar has Fit to view, Zoom
  out and Zoom in, and a done count. A status change re-renders the nodes in
  place; only a change of shape (todos or edges added) lays out and fits again.
- The pure parts are `src/domain/plan-graph.ts` (nodes, edges, links, colours)
  and `src/domain/plan-graph-layout.ts` (dagre), kept apart so the drawer's
  imports don't pull dagre into the main bundle.

Mermaid is no longer used for the plan graph: `todo-deps-mermaid.ts` and its
tests are removed. Mermaid stays for Markdown and the grill (ADR 034).

### Live: the run's own events, and a one-minute poll

- **A run's events** refresh the graph without reopening the tab. The native
  runner re-reads the run's session todos (`SELECT id, status FROM todos`)
  after **every finished tool call** and on each stage change; a tool call is
  how an agent changes todos (the `sql` tool, or `sqlite3` in a shell), and the
  JSONL carries tool names but not their arguments, so the change is detected
  by its effect rather than by parsing the call. A change announces the run
  (`feature-run` event); the Plan tile re-reads the todos and the run.
- **A one-minute fallback poll** runs while the Graph tab is shown and the
  workstream is visible. It covers anything the events miss and is the only
  refresh for an interactive session, whose todos change in a session.db no
  run reports on. Tests may shorten it (`window.__WS_PLAN_GRAPH_POLL_MS__`).

### Status history is recorded by the run

Each status a run sees for a todo, with its time, is a row of
`feature_run_todo_history` (`run_id`, `todo_id`, `status`, `at`), written only
when the status differs from the last one seen (or the todo is new). It is
returned with the run (`todoHistory` of `feature_run_get` /
`feature_run.get`). The memory backend mirrors it, and its fake Copilot changes
todos per scripted turn or through E2E seams. An interactive session has no
history: the transitions are only observed while a run watches.

### The drill-down drawer

Clicking a node opens `TodoDrawer` on the right, beside the graph (it shrinks
in a narrow tile rather than covering the graph):

- the **description**;
- **Depends on** and **Needed by**, each todo a link that selects its node;
- for a run, the **status history** with timestamps;
- for a run, the **agent's messages and tool calls while the todo was in
  progress**: run-log messages inside each in-progress stretch of its history
  (the last stretch open-ended while it is still in progress);
- **commits** whose message names the todo id as a whole word (the Implement
  prompt asks for it), from the git log of the run's folder (or the
  workstream's), each with a **diff** link: for a run it opens the Changes tab
  on that commit (the Repo Explorer's Log tab restores a `commitHash` view
  state), for an interactive session it shows the commit over the graph with a
  way back;
- for a run, the **review findings** about it: `plan_review_findings` rows of
  the run's session.db whose `todo_id` is the todo or whose body names it
  (`query_session_review_findings`; older tables without `todo_id` still read).

An interactive session's drawer shows the description, dependencies, status
and commits, and says the activity log needs a feature run.

## Consequences

- Two dependencies join the frontend: `@xyflow/react` (with `zustand` and
  `classcat`) and `@dagrejs/dagre` (with `graphlib`), all MIT, loaded only with
  the Graph tab.
- Reading the session todos after every tool call is a small read-only SQLite
  query per call; it buys liveness without parsing tool arguments.
- Status history exists only for runs and only from the moment the runner saw
  each status; a change made and undone between two observations is not seen.
- Agents read the same data with `feature_run.get` (log and `todoHistory`),
  git and the session's own tables; the drawer adds no new action, so no new
  agent command is needed for parity.
