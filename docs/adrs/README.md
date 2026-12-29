# Architecture Decision Records

The substantial design decisions behind Workstreams live here. They are
**contributor-facing**: they exist to give context to anyone reading the code,
not to document how to use the app. For that, see the
[README](../../README.md) and the [features deep dive](../features-detailed.md).

Records are never deleted. When a decision stops holding, its status changes to
**Retired** or **Superseded by ADR NNN**, and it keeps a link forward to
whatever replaced it — the history is the point.

## Index

| ADR | Decision | Status |
| --- | --- | --- |
| [001](001-workstream-tiling-architecture.md) | Workstream + tiling architecture — the core domain model and count-driven adaptive layout | Accepted |
| [002](002-discipline-enforcement.md) | Discipline enforcement via a 5-layer defense of hooks, CI, and audits | Accepted |
| [003](003-cdp-feature-validation.md) | Per-feature CDP visual validation against the running Tauri app | Accepted |
| [004](004-playwright-e2e.md) | Playwright E2E via the Vite dev server with a Tauri host shim | Accepted |
| [005](005-repo-create-vs-import.md) | Separate repo *create* and *import* flows | Accepted |
| [006](006-editable-text-files.md) | Editable text files in tile file-detail panes, with conflict detection | Accepted |
| [007](007-diff-grok-integration.md) | diff-grok review skill + Diff Review tile | **Retired** (2026-07-08) → [014](014-code-review-tile.md) |
| [008](008-mcp-bridge-for-skills.md) | MCP bridge for Copilot CLI skills | **Retired** (2026-07-08) |
| [009](009-inline-file-comments.md) | Inline file comments in the session DB, with a reviewer↔agent model | Rewritten (2026-07-08) |
| [010](010-feature-flags.md) | Feature flags for optional tiles | **Superseded by [066](066-remove-unused-features.md)** (no flags left) |
| [011](011-nonblocking-worktree-ops.md) | Non-blocking worktree provisioning, with the sidebar row as progress UI | Accepted |
| [012](012-repo-content-search.md) | Repo Explorer content search — off-thread "search all files" | Accepted |
| [013](013-local-agent-review.md) | Local agent review over MCP and the Workstreams DB | **Superseded by [014](014-code-review-tile.md)** |
| [014](014-code-review-tile.md) | Code Review tile — diff-first, session-DB backed, MCP-free | **Superseded by [066](066-remove-unused-features.md)** (tile removed) |
| [015](015-interactive-monaco-zones.md) | Interactive Monaco view zones + a UI-bug reproduction harness | Accepted |
| [016](016-macos-support.md) | macOS support on Apple Silicon, unsigned and un-notarised | Accepted |
| [017](017-macos-gui-launch-path.md) | Repair the GUI-launch environment on macOS (`PATH`, `TERM`) | Accepted |
| [018](018-code-walkthrough-debugger.md) | Code walkthrough — recorded execution traces for reading code | **Superseded by [066](066-remove-unused-features.md)** (tile removed) |
| [019](019-sidebar-status-sections.md) | Sidebar status sections derived from runtime state, not stored status | Accepted |
| [020](020-task-board-devlog-export.md) | Task board, labels, event log, and devlog export | **Superseded by [066](066-remove-unused-features.md)** (Tasks removed) |
| [021](021-manual-coding-goal-loop.md) | Manual coding goal loop — a bounded orchestrator→worker pipeline | **Superseded by [064](064-modes-and-pipelines.md)** (goal loops removed) |
| [022](022-versioned-loop-definitions.md) | Session-stored YAML loop definitions, pinned per run by hash | **Superseded by [064](064-modes-and-pipelines.md)** (goal loops removed) |
| [023](023-human-loop-approval.md) | Human approval as a first-class loop sensor | **Superseded by [064](064-modes-and-pipelines.md)** (goal loops removed) |
| [024](024-repo-explorer-tile.md) | Repo Explorer tile — multi-tab browsing, search, and font resize | Accepted |
| [025](025-orchestrator-replan-on-attention.md) | Re-plan a stuck task through the orchestrator before asking a human | **Superseded by [064](064-modes-and-pipelines.md)** (goal loops removed) |
| [026](026-agent-driven-workstreams.md) | Agents drive the app through a CLI over a local socket | Accepted |
| [027](027-work-lanes.md) | Work lanes, one workstream list, and the removal of manual ordering | Accepted (amended by [029](029-persisted-loaded-workstreams.md); lanes superseded by [063](063-topics-and-starting-workstreams.md); filter stops superseded by [065](065-sidebar-lists-live-work-only.md); `work_lanes` dropped by [066](066-remove-unused-features.md)) |
| [028](028-sunsetting-the-task-board.md) | Sunsetting the task board behind a sunset-class feature flag | **Superseded by [066](066-remove-unused-features.md)** (Tasks removed) |
| [029](029-persisted-loaded-workstreams.md) | The loaded set survives a restart; the tiles mount lazily | Accepted |
| [030](030-ado-pr-inbox.md) | ADO reviewer inbox with per-repo opt-in and app-lifetime polling | Accepted (partly superseded by [067](067-monitors-are-pipeline-threads.md)) |
| [031](031-pr-inbox-event-stream.md) | PR inbox as a per-pull-request event stream — watch modes, comment/vote/gate/closure events | Accepted (partly superseded by [067](067-monitors-are-pipeline-threads.md)) |
| [032](032-diff-reading-order.md) | Agent-recommended reading order for Repo Explorer diffs — app-validated, fingerprinted, degrades instead of discarding | Accepted |
| [033](033-phone-companion.md) | Phone companion driving Workstreams through a shared Automerge document — signed, fresh, once-only requests; conversations resume any session (amended) | Accepted |
| [034](034-grill-answer-mode.md) | Answering grills in the Plan tile — parsed grill-me.md markers, one-slot compare-and-swap writes, sandboxed prototypes | Accepted |
| [035](035-hiding-unused-tiles.md) | Hiding the Code Review, Code Walkthrough and Goal Loop tiles behind per-tile sunset flags; Devlog settings follow Tasks | **Superseded by [066](066-remove-unused-features.md)** (tiles removed) |
| [036](036-pr-inbox-mutes.md) | Muting kinds of PR inbox events globally by kind, subject and outcome; muted events are skipped, matching ones read | **Superseded by [067](067-monitors-are-pipeline-threads.md)** (mutes are per thread) |
| [037](037-acceptance-review-mode.md) | Reviewing acceptance tests in the Plan tile: one test per screen, marks in the draft file, storyboards, read-only screenshots, no writes after approval | Accepted |
| [038](038-pipeline-notifications.md) | Pipeline notifications in the Inbox: watch pipelines added by link, per-pipeline mode and branches (default branch only by default, or all), no replay, checked in the PR inbox poller | Accepted; Investigate amendment **superseded by [047](047-failure-reports-and-headless-triage.md)** (partly superseded by [067](067-monitors-are-pipeline-threads.md)) |
| [043](043-diagram-tile.md) | A `diagram` tile on Excalidraw: several boards per tile stored in `workstreams.db` until saved to a `.excalidraw` file; `.excalidraw` files open as a canvas in the Repo Explorer; Mermaid import (Mermaid pinned to 11.13.0) and a software palette; copy/export PNG, SVG and Excalidraw; agents read boards as text and queue Mermaid additions the open tile appends (`diagram.list/get/add`) | Accepted |
| [044](044-periodic-sessions.md) | Periodic Copilot sessions: a schedule per session tile (presets, at least 5 minutes apart, laptop local time) resumes the same session with its prompt through the phone's resume path; mid-turn runs are skipped, missed runs never caught up, 60-minute timeout, auto-pause after 3 failures with an Inbox entry; Schedules modal + `schedule.*` agent commands. Any session may message the phone (20/hour per tile), amending ADR 033 | Accepted; runner and tile **partly superseded by [046](046-headless-periodic-sessions.md)**; schedules **superseded by [064](064-modes-and-pipelines.md)** |
| [045](045-pipeline-digest-and-inbox-mute.md) | Daily failures pipeline mode: one daily digest entry per failing pipeline (global time, default 09:00 local, missed digests caught up ≤7 days, DST-safe), failing step from one timeline request per failed run (≤20/pipeline/day); Investigate a digest as one batch workstream; per-pipeline Auto-investigate (follow-up into an existing investigation, ≤3 new per rolling 24 h); Mute all with an optional end, one gate for every Inbox writer, nothing replays | Accepted; digest time and investigations **partly superseded by [047](047-failure-reports-and-headless-triage.md)** (partly superseded by [067](067-monitors-are-pipeline-threads.md)) |
| [046](046-headless-periodic-sessions.md) | Headless periodic sessions: every schedule lives on a terminal-less Periodic session tile with its own Copilot session; each run is the configured command + `-p --session-id/--resume --no-ask-user --output-format json` as a plain child process, ending ok / failed / timed out (60 min, process group killed) / needs input (`NEEDS INPUT:` prefix); run log of 50 per tile; Open interactively pauses the schedule; Workstreams posts results to the Inbox and phone, phone replies run a turn; one-time migration on the same session ids | Accepted; tile and schedules **superseded by [064](064-modes-and-pipelines.md)** (the runner stays) |
| [047](047-failure-reports-and-headless-triage.md) | Failure report mode on each pipeline's own schedule (every N hours / N days at HH:MM / weekdays at HH:MM, DST-safe, catch-up ≤ max(7 d, period), title names the period), Daily failures migrated once; headless Triage (ADR 046 runner, hidden worktree, `VERDICT: ISSUE/NO_ISSUE`): NO_ISSUE leaves no trace, ISSUE/inconclusive post one entry openable as a workstream resuming the session; Triage now replaces Investigate; one per pipeline, rolling 24 h cap, 60-minute timeout, last 10 kept, unopened worktrees removed after 7 days | Accepted (partly superseded by [067](067-monitors-are-pipeline-threads.md)) |
| [048](048-diagram-prompt-image.md) | Prompt image in the Diagram tile: one headless Copilot turn per image (ADR 046 runner, configured command + `--model gpt-6-luna` unless set, temp folder, 3-minute timeout) calls `image_generation` with the prompt verbatim; non-blocking placeholder, three per tile, Cancel/Retry/Dismiss; result through `diagram_additions` (kinds `prompt_image`/`image`), PNG ≤ 1024 stored, ≤ 512 shown; refine a selected image (path as `input_images`), placed beside the original; prompt metadata with Copy/Regenerate; `diagram.prompt_image` / `diagram.add_image` | Accepted |
| [049](049-feature-runs.md) | Feature runs: a fixed stage list (Grill, Spec · Acceptance · Plan, Implement, Review, Validate, Ship) as turns of one headless Copilot session (ADR 046 runner, no time limit, unlimited runs); per-run gates (grill/acceptance/plan/before ship), NEEDS INPUT questions or logged assumptions, one automatic retry then a failure gate, Kill stage by PID; event prompts with chains; new worktree + child workstream or in place; Inbox always, phone per setting with replies; stage strip, Log, Changes and Config in the Plan tile; pure engine in TS and Rust; `feature_run.*` agent commands | **Superseded by [064](064-modes-and-pipelines.md)** (the Feature pipeline template) |
| [050](050-live-plan-graph.md) | The Plan tile's Graph tab is a lazily loaded React Flow graph with a dagre layout (status colours, done edges highlighted, pan/zoom/fit) replacing the Mermaid plan graph; live on a run's own events (session todos re-read after each finished tool call and on stage changes) plus a one-minute poll that also serves interactive sessions; runs record todo status history; a node opens a drill-down drawer (description, dependency links, history, in-progress activity, commits with a diff link, review findings) | Accepted |
| [051](051-pair-pilot.md) | Pair Pilot: a `pair_pilot` tile (and New pairing workstream) where a Copilot agent drives at human pace through five paced tools (`say`, `type_code`, `replace_code`, `run_command`, `ask_navigator`) plus read-only built-ins; `copilot-sdk` 2.0.11 over the installed Copilot CLI, one session per tile, tool calls relayed to the tile and serialized per tile, resume by session id; the tool host (pacing, partial-edit saving, rollback on Stop, interruption router) in TypeScript in the tile; WebView speechSynthesis voice; an ask box that pauses on the first keystroke and interrupts on Enter; `pair.*` agent commands relayed to the tile after the DB lock; an in-memory fake pair agent for E2E | Accepted (amended by [064](064-modes-and-pipelines.md): Pairing is a mode) |
| [052](052-pair-pilot-v2.md) | Pair Pilot v2: an in-memory timeline of everything the tile showed and a DVR-style playhead (step by beats, 2×/4×/8× either way, live edge in timeline time); the live agent holds — no step returns or starts — while paused or rewound; speech only at 1× forward through a replay voice; a focus layout (file tabs, subtitles over the editor, a player bar with markers and Option keys, a right rail with Chat/Tools/Settings panes); selections and the rewound moment sent with a message; `pair.seek`/`pair.live`/`pair.speed`; amends ADR 051's tile | Accepted |
| [053](053-pair-pilot-session-switch.md) | Switching one Copilot session between a session tile and Pair Pilot, in place: refuse mid-turn (turn cursor + the tile's own turn), stop this side (`close_terminal` / `PairEngine::release`, which waits for the CLI process), wait until no live process holds the session (`session_handoff_state`), then `switch_tile_type` and resume on the other side (Pair Pilot opens straight into the session with a one-time switch note; the session tile resumes with `--resume=<id>`); `pair.switch` relayed to an app-level handler | Accepted (generalised by [064](064-modes-and-pipelines.md)) |
| [057](057-pair-pilot-opened-tool-set.md) | Pair Pilot's opened tool set: web, MCP and sub-agents approved at live and shown as timeline steps; built-in edit/create typed in the shared editor (the SDK's write denied as applied); a real shell mirrored into the terminal with the files it changed as marked steps; one tile gate for every built-in request; `pair.status` steps; amends ADR 051 | Accepted |
| [058](058-pair-pilot-keyboard-shortcuts.md) | Pair Pilot keyboard shortcuts: every main-view action has a key (new ones Shift+Option+letter so the app's Option+letters keep working), a Shortcuts pane to rebind them, overrides saved globally in `pair.defaults` | Accepted |
| [059](059-pair-pilot-delete-file.md) | Pair Pilot's `delete_file` tool: a file or folder inside the workspace, symlink-safe natively, paced like an edit (its card over the file, then it goes), a `removed` timeline event so a rewind shows it again; `rm` stays refused | Accepted |
| [060](060-pair-pilot-show-file.md) | Pair Pilot's `show_file` tool: the agent opens a file and outlines lines (an edit's target box and camera), then speaks; no edit, no chapter; a `focus` timeline event replays it, one "Showed" marker | Accepted |
| [061](061-pair-pilot-files-pane.md) | Pair Pilot's Files pane (ported from Kaksin): the workspace as a tree in the right rail (folders first, collapsed except the way to the shown file, highlighted), Recent files on top, a search that filters by path (↑/↓, Enter, Esc; Create &lt;path&gt; at the wheel); ⌘P / Ctrl+P and Open file… open it with the search focused, replacing ADR 054's modal switcher; per-tile pane state; the file list skips build output explicitly; `pair.files` | Accepted |
| [062](062-pair-pilot-design-boards.md) | Pair Pilot design boards (ported from Kaksin): Notes (Markdown + Mermaid preview) and Sketch (lazy Excalidraw) boards per canonical workspace folder in `pair_boards` (immutable id, id+type+hash-checked saves, per-element merge, 5 MB), a Boards pane, `board:<name>` in the text tools plus `create_board`/`list_boards`/`read_board` (text + PNG snapshot via the SDK's binary results)/`draw_on_board` (Mermaid, primitives, wireframe kit)/`update_board_elements`/`delete_board_elements`/`show_board`/`export_board`, paced element by element, chapters and rewind, the wheel on boards, chips, export to `design/`; `pair.boards`/`pair.board`/`pair.board.create`/`pair.board.export` | Accepted |
| [063](063-topics-and-starting-workstreams.md) | Topics: every workstream in exactly one (guaranteed by triggers), tags instead of lanes, an append-only log enforced by the database with erase for you only; starting a workstream from another with a brief its agent writes (`ws.branch_off`, `agent_asks`, `start_prompts`, `ws.parent`) or a full fork that copies the saved session and checks that it opens; the one box, the topic page and Finish | Accepted (amended by [065](065-sidebar-lists-live-work-only.md)) |
| [064](064-modes-and-pipelines.md) | Modes: a workstream is in Conversation, Pairing or Pipeline mode, all on its one Copilot session; the Start dialog chooses, one mode control switches in place (refused mid-turn, a pipeline pauses and goes on at its next step, the agent gets a note); pipelines run template steps (prompt turns and gates, event prompts) as headless turns of that session — built-ins One task and Feature, YAML templates in ~/.workstreams/pipelines, start at a later step, Run now or a schedule (Periodic presets, no catch-up, skip when busy); Pipeline view, sidebar and phone show the step; replaces feature runs, Periodic sessions and goal loops (tables dropped after a backup) | Accepted |
| [065](065-sidebar-lists-live-work-only.md) | The sidebar lists live work only: no Loaded / Not archived / All stops, a Loaded chip in the tag row (as on the phone), archived workstreams never listed (except a failed creation or a worktree still being removed); a topic is archived with its last active workstream even with a log (triggers recreated and old topics archived on every start), and archived topics leave every list; archived workstreams of active topics reopen from the topic page | Accepted |
| [066](066-remove-unused-features.md) | Removing unused features after a usage audit: Tasks and the devlog export, the Code Review, Code Walkthrough and Workbench tiles, the old viewer tile types (files open in the Repo Explorer), learning packs, pull request links and the feature flags; their tables dropped once after a `<db>.before-cleanup.bak` backup, after the topics migration | Accepted |
| [067](067-monitors-are-pipeline-threads.md) | Monitors are pipeline threads: the native pollers (ADO pipelines, PRs, sync server) route events to the Pipeline threads that watch them, batched, capped and muted per thread; triage in the thread's one session and own worktree; nothing caught up after a restart but failure reports; events pruned only past their source's redelivery | Accepted |
| [068](068-pair-pilot-agent-strip.md) | Pair Pilot's agent strip: what the agent says, thinks and asks and the command it runs move from cards centred over the editor to a full-width strip between the editor and the player, about the ask box's height with its own scroll; its font size is a global setting (`captionSize`, 11–28 px) | Accepted |
| [069](069-pair-pilot-pr-review.md) | Pairing's Review mode: a narrated tour of a PR, with a code review beside it | Accepted |
| [056](056-pair-pilot-global-settings.md) | Pair Pilot's Settings tab is global: model, voice, rate, mute, base speed, pause between edits and narrate first are one `pair.defaults` row in the app settings, applied to every tile live; seeded once from the first tile's saved config. Follow file/scroll, the open pane, the marks and the player's speed stay per tile | Accepted |
| [055](055-pair-pilot-take-the-wheel.md) | Pair Pilot "Take the wheel": the agent finishes its step (or Take it now interrupts it), then is held through the live gate while the navigator edits files in the tile (autosaved through the conditional commit, new files from the switcher, recorded as navigator chapters and marks in teal); hand back answers the held call NOT RUN with capped diffs and a note, or prompts an idle agent; `pair.wheel action=take/now/handback`; Option+H | Accepted |
| [054](054-pair-pilot-feedback-round-1.md) | Pair Pilot feedback round 1: each edit a recorded chapter (card with the target outlined and a camera move, a pause, the narration in full, then typing; an interstitial on a file switch); change marks in Monaco (gutter bars, tint, deletion markers, overview ruler, inline diff as view zones; baselines session / last message / this edit); a chapter timeline with hover cards, a Changes pane and a file header with an Open file… switcher instead of tabs; minimal typing (line LCS then characters, bottom-up); a −/+ speed stepper that paces the live agent too, ↺ start of edit, next edit, no reverse; a thinking card; a growing ask box; a native macOS AVSpeechSynthesizer voice (Premium voices) behind the same speech coordinator; `pair.seek edit/to/chapter`, `pair.speed` speeds, `pair.settings`; amends ADR 052's player and ADR 051's voice | Accepted |
| [042](042-rust-pocket-learning-service.md) | A native learning service compiles and tests Rust Pocket answers: fixed rustc/cargo commands per job directory, the harness travels with each request, a job ledger with one lock-free worker, `learning.check`/`help`/`pack`/`jobs`; a tool-less `copilot -p` tutor; pack validation (solution passes, wrong answer fails); its own pairing key and a learning document on the sync relay | **Superseded by [066](066-remove-unused-features.md)** (learning service removed) |
| [041](041-agent-messages-and-inbox-retention.md) | Agents post messages to the Inbox (`inbox.message`, the `ws-message` skill); read Inbox entries of every kind expire after 5 days, with tombstones so pollers don't re-report them | Accepted |
| [040](040-sync-server-monitoring.md) | Workstreams watches the shared sync server (a read-only vitals endpoint behind MONITOR_KEY) and alerts once per problem: Inbox, desktop notification, a status dot | Accepted (partly superseded by [067](067-monitors-are-pipeline-threads.md)) |
| [039](039-ado-planning.md) | Planning your ADO sprint and features in a global view: you pick the sprint, an 8-SP gauge, changes go through a draft published with per-item revision checks | Accepted |

## Writing a new ADR

Write one for a decision that is expensive to reverse, constrains later work, or
that a future reader would otherwise have to reconstruct from the diff. Routine
implementation choices do not need one.

Every record starts with machine-readable front matter as the very first bytes
of the file, followed by a blank line before the `# ` heading:

```yaml
---
id: "025"
status: Accepted
date: 2026-09-03
---
```

| Field | Required | Format |
| --- | --- | --- |
| `id` | Yes | Quoted, zero-padded three-digit ADR number matching the filename prefix, such as `"025"`. |
| `status` | Yes | Exactly one of `Accepted`, `Retired`, `Rewritten`, or `Superseded`. |
| `date` | Yes | A real ISO calendar date in `YYYY-MM-DD` format that reflects the date recorded by the ADR. |
| `superseded_by` | No | Quoted, zero-padded three-digit number of an existing replacement ADR, such as `"026"`. |

The front matter mirrors machine-readable facts; it does not replace or shorten
the record's prose `## Status` section, which preserves dates, links, and
explanation. The repo-managed pre-commit hook runs the ADR validator (also
available as `npm run check-adrs`) and rejects records that do not follow this
convention.

1. Copy the shape of a recent record: **Title**, **Status**, **Context**,
   **Decision**, **Consequences**. Record what you *rejected* and why — that is
   usually the part worth keeping.
2. **Do not assign a number while the work is in flight.** Take the next free
   number when you are ready to commit, so two parallel branches cannot claim
   the same one. (ADRs 004 and 024 collided exactly this way and had to be
   renumbered later.)
3. Add a row to the index above.
4. If it replaces an existing decision, set the old record's status to
   *Superseded by ADR NNN* and link forward to the new one.

The prose status may include detail such as **Superseded by ADR NNN** even
though the corresponding front-matter status is the normalized `Superseded`
value and the replacement number lives in `superseded_by`.
