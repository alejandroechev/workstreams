---
id: "066"
status: Accepted
date: 2026-12-23
---

# ADR 066: Removing unused features

## Status

Accepted (2026-12-23). **Supersedes** [ADR 010](010-feature-flags.md) (feature
flags), [ADR 014](014-code-review-tile.md) (Code Review tile),
[ADR 018](018-code-walkthrough-debugger.md) (Code Walkthrough),
[ADR 020](020-task-board-devlog-export.md) and
[ADR 028](028-sunsetting-the-task-board.md) (Tasks and the devlog export),
[ADR 035](035-hiding-unused-tiles.md) (hiding unused tiles) and
[ADR 042](042-rust-pocket-learning-service.md) (the learning service). Drops the
`work_lanes` table that [ADR 063](063-topics-and-starting-workstreams.md) had
already replaced with tags.

## Context

The owner audited what the app's own database says is used:

- **Tasks** (and the devlog export built on them) were last touched on
  2026-09-15 and have been hidden behind the `tasks` sunset flag since
  (ADR 028). The per-workstream topic log (ADR 063) does the job instead.
- **Code Review** tiles: none was ever created.
- **Code Walkthrough** tiles: one, created in August in a workstream that is now
  archived.
- **Learning packs** (the Rust Pocket service, ADR 042): never used.
- **Workbench** tiles: none was ever created.
- The **old viewer tile types** `code_viewer`, `doc_viewer` and `file_viewer`:
  none was ever created; the Repo Explorer opens every file.
- **Leftover tables**: `work_lanes` (lanes became tags in ADR 063),
  `copilot_session_links` and `workstream_pull_requests` (both empty).

Hiding features (ADR 028, ADR 035) kept their code, tests, commands, tables and
flags alive, and every one of them still had to build, pass and be read around.
Nothing was waiting to come back.

## Decision

Delete them completely. No data export.

- **Tasks and the devlog export**: the task board, the in-progress list, the
  quick note in the status bar, the sidebar's Tasks section and the action
  menu's *Create task…* / *Go to task*, the `tasks.rs` and `devlog.rs`
  commands, the Settings *Devlog export* tab and the `app.devlog_directory`
  setting.
- **Code Review tile** (`code_review`): the tile, its diff and review commands,
  the code that created its review tables in session databases, the harness case and the
  `.github/skills/code-review` skill. The Repo Explorer's inline file comments
  stay; their session-DB plumbing moved from `code_review/` to `session_db/`.
- **Code Walkthrough tile** (`debug_walkthrough`): the tile, `trace_record.rs`,
  the trace commands and the `scripts/trace-*.mjs` CLIs. The event that drove a
  Repo Explorer stays, renamed `explorer-nav`, because other tiles now use it
  to open files (below).
- **Learning packs**: `src/learning/`, the `learning_*.rs` modules, the
  `learning.check|help|pack|jobs` agent commands, the Settings section and the
  E2E hooks.
- **Workbench tile** and its *Add to Workbench* context-menu entry.
- **Old viewer tile types**. A tile that asks to open a file (the Pipeline
  setup's *Edit* links) now opens it in the workstream's Repo Explorer: the
  focused explorer, or the first one in tile order, revealed and sent an
  `explorer-nav` event; when the workstream has none, a new Repo Explorer is
  added with the file in its saved view state.
- **Pull request links**: the `pr.link|list|unlink` agent commands, which were
  the only writers of `workstream_pull_requests`.
- **Feature flags**: with no flagged feature left, `src/domain/feature-flags.ts`,
  the disabled-tile placeholder, the `VITE_ENABLE_*` variables and
  `.env.local.example` are gone.
- **Shortcuts** Alt+A, Alt+B and Alt+D add nothing now.

### Database

`db::retire_unused_features` runs once at startup, right after the topics
migration (which still copies `work_lanes` into tags on a database it has not
migrated yet, and now skips that copy when the table or `workstreams.lane_id`
does not exist). When any retired table is present it:

1. copies the database to `<db>.before-cleanup.bak` (`-2`, `-3`, … when that
   exists) with `VACUUM INTO`, and changes nothing if that fails;
2. in one transaction removes the retired tiles from every layout
   (`tile_order_json`, and a focused or fullscreen id), deletes those tiles,
   deletes the `app.devlog_directory` and `learning.*` settings, and drops
   `task_events`, `task_labels`, `subtasks`, `tasks`, `labels`,
   `learning_jobs`, `code_traces`, `copilot_session_links`,
   `workstream_pull_requests` and `work_lanes`.

New databases never create these tables. `workstreams.lane_id` stays on old
databases as an unused column (dropping a column in SQLite means rebuilding the
table); dropping `work_lanes` sets it to NULL through its `ON DELETE SET NULL`.

The `reviews` / `review_comments` tables the Code Review tile added to Copilot
session databases are left where they are: those databases belong to the
Copilot CLI.

## Consequences

- Less code to build, test and read: the frontend, the Rust backend, the agent
  registry, the E2E suite and the docs all shrink.
- A user of an old build loses tasks, task notes, traces, learning jobs and PR
  links from the app. The backup next to the database still has them.
- Bringing a feature back means restoring it from git history and its ADR, not
  flipping a flag.
- Any ADR that mentions these features describes history.
