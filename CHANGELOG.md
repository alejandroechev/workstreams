# Changelog

All notable changes to Workstreams are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project aims to follow [Semantic Versioning](https://semver.org/).

Entries describe what changed for someone *using* the app. The full commit log
for any release is attached to its
[GitHub release](https://github.com/alejandroechev/workstreams/releases).

## [Unreleased]

### Added

- **Finish keeps one brief per workstream**, whole or not at all, instead of facts
  to tick one by one. A topic can keep it without asking and archive by itself.
  What a topic remembers shows a line each, in a box that scrolls.
- Any pipeline template can run **On an event**, not only the monitors: pick a
  repository's pull request events or an Azure DevOps pipeline's failed runs when
  you start it, or later in **Change**. The events' details are added to the
  first step.

### Changed

- The Plan tile follows the `after-grill` flow: **Overview / Grill / Acceptance /
  Graph**. The Plan and Todos tabs are gone — `plan.md` is read outside the app,
  and todo data still feeds Overview's progress bar. The new **Acceptance** tab
  renders a plan's acceptance tests with their status, what they validate and how
  they are run, and lets you mark one pass / fail / blocked. It is hidden for
  features that have no tests.

### Fixed

- Unarchiving no longer opens a workstream whose worktree was deleted when it
  was archived — it says the directory is gone instead of opening an empty
  workspace. Unarchiving now also asks for confirmation, so a misclick in the
  list does not silently change state.
- `ws.create` with a branch now actually creates the worktree, the session tile
  and the repository link. It previously recorded the branch name and nothing
  else, producing a workstream that had no colour and opened empty. A failed
  provision now writes nothing instead of leaving a half-built workstream.
- A worktree can now be created for a branch that already exists — checking out
  a local branch, or branching from `origin` when only the remote has it.
  Previously every worktree was created with `git worktree add -b`, which fails
  outright on an existing branch, so making a workstream for a colleague's PR
  branch was impossible.
- A session with a background agent at work no longer flickers between working and
  idle in the sidebar.

### Added

- The sidebar shows a pulsating **ring** while a session has finished its turn but
  a background agent it started is still at work. The bell waits for that agent.
- Each topic in the sidebar has a **+** that starts a workstream in that topic.
- **Work lanes** group related workstreams into collapsible folders in the
  sidebar — one lane per workstream, optional, and independent of which repo it
  belongs to. Drag a workstream onto a lane to file it, or onto "No lane" to
  take it out. Agents can file a workstream with `ws.lane`; creating and
  deleting lanes stays a human action. See
  [ADR 027](docs/adrs/027-work-lanes.md).
- The Live, Idle and Archived sections are now **one list** with a
  Loaded / Not archived / All filter. Archived workstreams appear inline at
  reduced opacity, and clicking one offers to unarchive and open it.

- `pr.link`, `pr.list` and `pr.unlink` agent commands associate pull requests
  with workstreams, many-to-many. The URL is parsed on the way in, so a listing
  reads `repo#25563` and a typo is caught immediately; re-linking the same PR is
  idempotent however it was pasted. CLI only — there is no UI for this yet, and
  nothing reads the pull request itself.
- `repo.list` and `ws.get` agent commands, so an agent can find a repository to
  create a workstream in and verify what it created.
- An agent inside a Copilot session tile can now act on the app hosting it —
  creating and updating workstreams, and listing the ones it owns — through a
  `workstreams agent` CLI over a local socket. Writes go through the app rather
  than straight to the database, so a workstream an agent creates is built the
  same way the UI builds one. An agent may act on its own workstream and ones it
  created; destructive commands ask the human first. See
  [ADR 026](docs/adrs/026-agent-driven-workstreams.md).
- Every named command now lands in a local `command_log`, human and agent alike,
  recording the command and its structured parameters — never prose.

- A goal loop now asks the orchestrator to break a stuck task into smaller ones
  before stopping for a human. The failed task stays visible as *Superseded*
  with its evidence intact, and a run that can be rescued this way finishes on
  its own. `limits.replanAttempts` controls how many times per run this may
  happen (default `1`, `0` to escalate immediately). See
  [ADR 025](docs/adrs/025-orchestrator-replan-on-attention.md).
- `CODE_OF_CONDUCT.md`, issue forms and a pull request template, so the project
  states how to contribute and what to expect.
- An index for the Architecture Decision Records at `docs/adrs/`, listing every
  record with a one-line summary and its status, including the ones that have
  been retired or superseded.
- A database model reference at `docs/db-model.md`, linked from the README for
  the first time.
- This changelog.
- A machine-checked demo-media manifest and recording command now guard clip
  provenance, encoding, size budgets, publication references, and legacy GIF
  retirement.
- A deterministic Playwright screencast harness records isolated demo scenarios
  against synthetic in-memory data without launching the desktop app.
- The published overview now demonstrates workstream context and adaptive
  Copilot, Repo Explorer, and terminal tiling through
  `docs/assets/demos/overview.webm`, `overview.mp4`, `overview.png`, and the
  high-motion-quality `overview.gif` fallback. The README links all four
  outputs, and the landing page publishes them from `assets/demos/`.
- A deterministic Goal Loop recording now shows its reviewable definition,
  working state, measured stage timings, and accepted worker, verifier, and
  evaluator evidence through `docs/assets/demos/goal-loop.webm`,
  `goal-loop.mp4`, and `goal-loop.png`. The README links all three outputs, and
  the landing page publishes them from `assets/demos/`.
- A deterministic local code review recording now opens a synthetic working-tree
  diff, anchors feedback through the inline Monaco controls, and displays the
  resulting thread through `docs/assets/demos/local-code-review.webm`,
  `local-code-review.mp4`, and `local-code-review.png`. The README links all
  three outputs, and the landing page publishes them from `assets/demos/`.
- The landing page now resolves the latest release through GitHub and offers the
  matching Windows or Apple Silicon macOS installer, with a no-JavaScript
  fallback, release announcement, and repeated final call to action.

### Changed

- The Goal Loop tile is reorganised around two tabs with a Repo-Explorer-style
  header. **Definitions** pairs the catalog with its YAML editor and a Run
  button; **Loops** lists every run — filterable by Running, Completed or
  Attention — so finished runs stay readable instead of only the newest one
  being reachable.

- `CONTRIBUTING.md` is now about how to get a change accepted, including an
  explicit policy on AI-assisted contributions. Its previous release and
  versioning content moved to the contributor guide.

- The README is restructured around what the app does for you. It is now a
  third of its previous length, install instructions sit near the top instead
  of halfway down, and the long-form detail moved to
  `docs/features-detailed.md`, which gained the goal loop, task board, code
  review, code walkthrough and search sections it was missing.
- Release notes now lead with a curated summary drawn from this file rather
  than opening with the commit SHA.

### Fixed

- The duplicate ADR number 004: the Repo Explorer record is now 024.
- Comment threads in the Repo Explorer Comments tab no longer flicker, and their
  Resolve, Reply and Copy buttons work. The inline view zones were rebuilt on
  every re-render of the tile, which the app triggers on a two-second poll, so
  the button was replaced between pressing and releasing the mouse and the
  browser never delivered the click.
- Evaluators may return revision feedback as either one string or an array of
  strings. Array feedback is joined into one actionable revision message
  instead of interrupting the loop with an invalid-verdict error.

## [0.7.0] - 2026-09-03

### Added

- **Goal loops.** Author a reusable YAML definition and let a bounded
  orchestrator→worker pipeline run it against the repo until the objective is
  met. Every loop must carry deterministic verification, an independent
  evaluator, human approval, or a combination. Runs pin the definition by
  SHA-256, record a measured per-stage time breakdown, and can be paused,
  closed, and resumed after an app restart. Definitions are editable from the
  Goal Loop tile and scriptable through `npm run loop:cli`.
- **Task board improvements.** Per-column tinting with lane separators and a
  clearly salient In progress column, clickable URLs in log entries and notes,
  `Enter` to commit a label or subtask, hidden completed subtasks on cards, and
  opening the detail pane on the task you just created.
- A GitHub Pages landing page.

### Changed

- Loop runs are presented overview-first: state, elapsed time and the slowest
  stage lead, while the definition, task list and event timeline stay
  collapsed. Tasks are listed newest-first with a sort toggle and state filter.
- Session Meta lists configuration items alphabetically within each category.

### Fixed

- Wrapped terminal input no longer loses its first row, and the cursor stays
  over the character it is actually on while you edit.
- Loop verifiers inherit the login shell's `PATH` on macOS, so a verifier
  calling `npm` or `cargo` resolves it the same way a terminal does.
- Transient Copilot SDK startup failures are retried instead of failing the
  run outright.
- Every spawned PTY child process is collected rather than leaked.

## Earlier releases

Curated notes start at 0.7.0. For 0.6.0 and earlier, see the commit log
attached to each [GitHub release](https://github.com/alejandroechev/workstreams/releases).

[unreleased]: https://github.com/alejandroechev/workstreams/compare/v0.7.0...HEAD
[0.7.0]: https://github.com/alejandroechev/workstreams/releases/tag/v0.7.0
