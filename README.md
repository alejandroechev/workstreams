# Workstreams

> A desktop workspace for parallel Copilot CLI agents — tiling, persistent
> sessions, and a focused way to answer an agent's questions.

[![CI](https://github.com/alejandroechev/workstreams/actions/workflows/ci.yml/badge.svg)](https://github.com/alejandroechev/workstreams/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/alejandroechev/workstreams?display_name=tag)](https://github.com/alejandroechev/workstreams/releases)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**[Website](https://alejandroechev.github.io/workstreams/)** ·
**[Feature reference](docs/features-detailed.md)** ·
**[Design decisions](docs/adrs/)**

[![Workstreams in use: a workstream sidebar beside a tiled canvas of Copilot session, repo browser and terminal tiles.](docs/assets/demos/overview.gif)](docs/assets/demos/overview.webm)

[Watch the WebM recording](docs/assets/demos/overview.webm) ·
[Watch the MP4 recording](docs/assets/demos/overview.mp4) ·
[View the poster](docs/assets/demos/overview.png)

## Why Workstreams?

When you live in Copilot CLI, every project becomes a fistful of terminal tabs:
one for the agent, one for `git`, one for logs, one for a quick markdown
preview. Close the window and it is all gone.

Workstreams keeps the shape of your work. Every project gets a persistent,
project-aware workspace where sessions, layouts, scrollback and open files all
survive a restart — and where the agents you have running stay side by side
instead of buried behind tabs.

## Features

- **Tiling that adapts to count** — 1 fullscreen, 2 split, 3 focus+stack, 4
  grid, 5+ focus+grid. Your agents stay visible instead of stacking up as tabs.
- **Copilot sessions, one per workstream** — a linked session with a live
  activity indicator and a bell when it goes idle. The CLI command is
  configurable globally or per repo.
- **Goal loops that have to prove themselves** *(hidden by default;
  `VITE_ENABLE_GOAL_LOOP=1`, [ADR 035](docs/adrs/035-hiding-unused-tiles.md))* — describe an objective in a
  YAML definition and let a bounded orchestrator→worker pipeline run it to
  completion. Every loop must carry deterministic verification, an independent
  evaluator, human approval, or a mix. Runs pin the definition by hash, show a
  measured per-stage time breakdown, and survive a pause-quit-resume.
  [Watch a deterministic Goal Loop run](docs/assets/demos/goal-loop.webm)
  ([MP4](docs/assets/demos/goal-loop.mp4) ·
  [poster](docs/assets/demos/goal-loop.png)).
- **Local code review, no round-trips** *(hidden by default;
  `VITE_ENABLE_CODE_REVIEW=1`)* — a diff-first, PR-style tile for agent
  or human code. Comment inline, edit code in place, and the agent replies in
  the same threads. No Azure DevOps, no MCP.
  [Watch a local working-tree review](docs/assets/demos/local-code-review.webm)
  ([MP4](docs/assets/demos/local-code-review.mp4) ·
  [poster](docs/assets/demos/local-code-review.png)).
- **Repo browser that edits in place** — Files / Diff / Log / Hooks / Search.
  The unstaged diff is editable directly, audio, images, PDFs and SQLite files
  preview inline, and git hooks open in a real editor. Open files stay as tabs
  (a VS Code-style preview tab, pins, `Ctrl+Tab` switcher), keep their undo,
  cursor and scroll, and come back after a restart.
- **Search that never freezes the app** — `.gitignore`-aware content search
  across the repo, off the UI thread, with regex and case toggles.
- **One list, grouped into lanes** — related workstreams share a collapsible
  folder (one button collapses or expands them all), filtered by Loaded / Not archived / All, or by typing (`Alt+K`) to
  match on name or repo. Pick a lane (or make a new one) when creating a
  workstream, or drag one between lanes later; archived ones sit
  inline, dimmed, one click from coming back. The set you had open comes back
  open on the next launch, without respawning everything in it: tiles mount when
  you visit a workstream, not at startup.
- **Workstreams without a repo** — pick *None* as the repo and a workstream
  gets a new empty folder of its own (default under `~/Workstreams`), with a
  Copilot session ready in it.
- **Agents that can drive the app** — a session can create and update its own
  workstreams through a local CLI, so the agent does not stop at the edge of the
  worktree. It acts only on what it owns, and asks before destroying anything.
- **A whiteboard for thinking** — a Diagram tile (`Alt+G`) built on Excalidraw,
  with several boards per tile, Mermaid import into editable shapes, a software
  shape palette, copy/export as PNG, SVG or Excalidraw, and `.excalidraw` files
  opening as a canvas in the Repo Explorer. **✨ Prompt image** makes an image
  from a prompt with Copilot's image tool (or refines a selected one) while you
  keep drawing. Boards stay out of your repos until you save one, and Copilot
  sessions can read a board, add to it, and put images on it.
- **Diffs in a reading order** — ask the workstream's agent to "order my diff"
  and the Repo Explorer diff sorts by its recommendation, numbered, with a
  Recommended / Name toggle. The app checks the order covers every changed file
  and flags it when the diff has moved on since (macOS and Linux).
- **Planning your ADO work** — a Planning view (sidebar) shows the user stories
  of yours in the sprint you pick, and your features' done vs pending story
  points against their target dates. Each sprint story lists its tasks, whose
  state you can change; an **Orphaned PRs** tab finds your recent PRs with no
  work item and links them, to an existing story or to a new story under this
  semester's KTLO feature. Plan a sprint by dragging stories against an
  8-story-point gauge, or break a feature into estimated stories. Every change is
  a draft until you press **Publish to ADO**
  ([ADR 039](docs/adrs/039-ado-planning.md)).
- **Sync server monitoring** — a status dot in the sidebar watches the shared
  sync server every two minutes: unreachable, CPU, memory, disk, refused logins,
  and documents growing out of hand. Each problem raises one Inbox entry and
  desktop notification when it starts and one when it clears
  ([ADR 040](docs/adrs/040-sync-server-monitoring.md)).
- **ADO Inbox** — opt in per repo to follow reviews assigned to you, PRs you opened, or both, with per-PR comment, vote, build-gate and closure events. Paste a link to any ADO pipeline (or one of its runs) to be told when its runs fail, succeed or both; each pipeline shows the repo it builds, detected from ADO, which you can override. Ask a Copilot session to `/ws-message` you when something happens and its message lands in the Inbox's **Agent messages**; read entries of every kind expire after 5 days ([ADR 041](docs/adrs/041-agent-messages-and-inbox-retention.md)). A noisy pipeline can be set to **Failure report**: one report per failing pipeline on its own schedule (every N hours, every N days at a time, or chosen weekdays at a time), with each failed run's failing step. With **Triage** on, a headless Copilot run reads the failures first in a hidden worktree and answers `VERDICT: ISSUE` or `VERDICT: NO_ISSUE`: a transient failure leaves only a green chip on the pipeline's row, while an issue (or an unclear result) posts one Inbox entry you can **Open in new workstream** on the same session; **Triage now** does the same by hand on any failed run, report or pipeline ([ADR 047](docs/adrs/047-failure-reports-and-headless-triage.md)). **Mute all** silences every Inbox source, until you turn it off or until a date ([ADR 045](docs/adrs/045-pipeline-digest-and-inbox-mute.md)).
  Uses your `az login` account, checks every two minutes while the app is open,
  and keeps read/unread state across restarts. The first check is silent. An
  unread pill in the sidebar footer flags new assignments without opening it.
  Mute a kind of event you don't care about ("Comment requirements passed") and
  it stops being tracked in every repo.
- **Periodic sessions** — schedule Copilot work (hourly, every N hours, daily
  or weekly at a time, never more often than every 5 minutes) in a
  **Periodic session** tile: Add tile → **Periodic session**, or an agent's
  `schedule.create`. Each run is a headless, non-interactive Copilot call
  (`-p`) on the tile's own session, so the agent remembers earlier runs and a
  run can never wait for input: it ends **ok**, **failed**, **timed out** (after
  an hour) or **needs input** — the agent's question, shown in amber, which you
  answer from the tile's reply box or your phone. The tile shows its run log
  (every agent message, appended live while running), Run now, Edit schedule, and
  **Open interactively**, which resumes the session in an ordinary tile and
  pauses the schedule while it is open. A run due while another is going is
  skipped, missed runs are never caught up, and three failures in a row pause
  the schedule. Workstreams posts results itself: to the Inbox and the phone
  when you turn those on, and always to the Inbox when a run fails or needs
  input. The sidebar's **Schedules** lists them all
  ([ADR 046](docs/adrs/046-headless-periodic-sessions.md), building on
  [ADR 044](docs/adrs/044-periodic-sessions.md)).
- **Phone companion** *(opt-in)* — pair the
  [Android companion](https://github.com/alejandroechev/workstreams-companion)
  by QR code to see your workstreams from your phone, load one in the
  background, create one, start a Copilot session with a prompt, or message
  any existing session (it is stopped and resumed with your message, any
  number of turns, in the same tile). Requests
  travel through your own SyncEngine server, are signed with a secret only the
  laptop and the phone hold, expire after five minutes and run at most once
  ([ADR 033](docs/adrs/033-phone-companion.md)). The shared document stays
  small: every string is stored as one value, and above 2 MB of history the
  laptop moves to a fresh document that the phone follows by itself
  (**Settings → Companion → Rotate now** does it on demand). Ask for the result and the
  agent sends it back to the phone's **Messages** with the `companion-reply`
  skill (`npm run install-skills`) — from any Copilot session, not only ones the
  phone started: a laptop session's first message opens its own thread, which
  you can reply to (at most 20 phone messages an hour per session,
  [ADR 044](docs/adrs/044-periodic-sessions.md)). The phone's **Publish HTML artifacts**
  toggle asks agents to use `/ws-artifact` for requested HTML, publish it to
  the [shared gallery](https://alejandroechev.github.io/workstreams-artifacts/),
  and return a clickable link. Publishing is public and opt-in; the installer
  installs the skills globally (also `ws` and `ws-message`).
- **Rust Pocket learning service** *(opt-in)* — pair the Rust Pocket phone
  app from Settings → Phone with a key of its own, and Workstreams compiles and
  tests its Rust answers with the real compiler and answers hint requests with
  a tool-less `copilot -p`. Requests travel through a learning document on your
  SyncEngine server, signed and run at most once
  ([ADR 042](docs/adrs/042-rust-pocket-learning-service.md)).
- **Answer grills one question at a time** — the Plan tile's Grill tab turns a
  `grill-me.md` into a focused view: importance-coloured questions you can
  filter to what matters, option buttons, the recommendation hidden until you
  ask, and mermaid diagrams or sandboxed HTML prototypes per option. Answers
  save straight into the file
  ([ADR 034](docs/adrs/034-grill-answer-mode.md)). The Acceptance tab does the
  same for approving a feature's acceptance tests: one test per screen, a
  storyboard of mockups per UI test, Looks right / Needs change marks, and the
  real screenshots beside the mockups once validation has run
  ([ADR 037](docs/adrs/037-acceptance-review-mode.md)).
- **Feature runs** — hand an idea to the flow you use by hand: **New feature
  run** in the Plan tile starts a headless Copilot session that runs Grill,
  Spec · Acceptance · Plan, Implement, Review (cross-model, at most 3 rounds),
  Validate and Ship as turns of that one session, stopping only at the gates
  you choose (grill, acceptance, plan, before ship), when the agent asks, or at
  a failure. Answer the grill in Answer mode or approve in Acceptance Review to
  continue; Request changes re-runs a stage with your text. Your own event
  prompts ("after the plan, create a draft PR", "when it finishes, push") run
  at the moments you name, and can chain. A run gets a new worktree and branch
  `feature/<name>` with its own "feature: <name>" workstream nested under the
  starting one, or works in this workstream's folder. The Plan tile shows a
  stage strip for every feature (inferred for interactive ones), plus a run's
  Log, Changes and Config; gates reach the Inbox always and your phone as you
  choose, and a phone reply answers or approves. Agents drive runs with
  `feature_run.*` ([ADR 049](docs/adrs/049-feature-runs.md)).
- **Pair Pilot** — pair with a Copilot agent that *drives*: it types code into
  a shared editor at human pace and explains each step aloud (macOS's
  Premium voices natively, else the WebView's), while you *navigate*. Add
  tile → Pair Pilot, or **New pairing workstream** for a workstream that
  starts with one. Typing into the ask box (an external dictation tool works too) pauses it; Enter
  interrupts — what it typed so far is kept, it answers, then finishes from
  where it stopped, with no button to press. No Stop button. Each edit is a
  **chapter**: a card ("Edit 3 of 7 · fizzbuzz.js · lines 4–5 · title"), the
  target outlined, the explanation spoken in full, then typing — only the
  parts that differ. The agent's changes stay **marked** in the editor (gutter
  bars, deletions with their text, an inline diff) since the session, your
  last message or this edit. A **Changes** pane lists the edits by file; the
  player's timeline is the chapters (hover for a preview); play/pause, a −/+
  speed stepper (0.5×–16×, the voice only at 1×), ↺ start of this edit (twice:
  the previous one), next edit and back to live, with Option keys; moving back
  is view-only and the agent waits until you catch up. A thinking card shows
  while it thinks. Select code to attach it to your next message; a question
  asked while rewound carries that moment. A **Files** pane shows the
  workspace as a tree with recent files on top and a search (Cmd+P / Ctrl+P;
  [ADR 061](docs/adrs/061-pair-pilot-files-pane.md)). A **Boards** pane
  (Shift+Option+G) holds design boards per workspace folder, kept in the app
  database, not the repo: **Notes** (Markdown with a live preview, Mermaid
  included) and **Sketch** (an Excalidraw canvas). The agent writes notes with
  its code tools (`board:<name>`), draws sketches element by element (Mermaid,
  shapes or a wireframe kit), reads them back (as text plus a PNG snapshot),
  points at elements, and exports only when you ask (`.md`, `.excalidraw`,
  `.svg`, `.png` into `design/`); board steps are chapters you can rewind,
  editing one takes the wheel, and selected elements attach to your message
  (`pair.boards`, `pair.board.*`, [ADR 062](docs/adrs/062-pair-pilot-design-boards.md)). Chat, Tools (terminal + tool calls)
  and Settings (voice and a voice lab, rate, mute, pause between edits,
  narrate first, base typing speed, model) open from a right rail; the
  Settings tab is global, shared live by every Pair Pilot tile
  ([ADR 056](docs/adrs/056-pair-pilot-global-settings.md)). Everything the
  agent does is shown and replayable: besides its paced tools it can search
  and fetch the web, use your MCP servers and sub-agents, and its built-in
  edits are typed in the shared editor while its shell commands stream into
  the terminal, the files they change marked
  ([ADR 057](docs/adrs/057-pair-pilot-opened-tool-set.md)); nothing runs
  while you are rewound or driving. A pairing resumes after a restart. Agents drive it with `pair.*`
  ([ADR 051](docs/adrs/051-pair-pilot.md), [ADR 052](docs/adrs/052-pair-pilot-v2.md),
  [ADR 054](docs/adrs/054-pair-pilot-feedback-round-1.md)).
  **Take the wheel** (Option+H) to edit the code yourself: the agent
  finishes its step (or Take it now), then waits while you edit any file or
  create one — autosaved, shown as your chapters and marks in teal. Hand back
  with a note and the agent gets your diffs, re-reads the files and carries
  on (`pair.wheel`, [ADR 055](docs/adrs/055-pair-pilot-take-the-wheel.md)).
  Every action in the tile has a keyboard shortcut, so it works keyboard-only;
  the **Shortcuts** pane (Option+/) lists and rebinds them
  ([ADR 058](docs/adrs/058-pair-pilot-keyboard-shortcuts.md)).
  A Copilot session tile's **Switch** button turns it into a Pair Pilot tile
  that continues the **same** Copilot session, and back: plan in the CLI,
  implement in Pair Pilot, keep the conversation. Refused mid-turn (a busy
  Pair Pilot offers **Stop it and switch**); one side
  is stopped before the other resumes. Agents can use `pair.switch`
  ([ADR 053](docs/adrs/053-pair-pilot-session-switch.md)). In the workstream
  list a pairing workstream shows a green Pair icon, and its working dot is
  green while it pairs and its player plays (off while paused). The agent runs project tooling itself and deletes
  files with its own `delete_file` tool, each a visible, rewindable step
  ([ADR 059](docs/adrs/059-pair-pilot-delete-file.md)), and points at
  existing code with `show_file`, which opens a file and outlines the lines
  it is talking about ([ADR 060](docs/adrs/060-pair-pilot-show-file.md)).
- **Live plan graph** — the Plan tile's Graph tab draws a plan's todos as an
  interactive graph (pan, zoom, fit) that updates as a run's agent works
  through them, with a one-minute refresh for interactive sessions. Click a
  todo for its description, dependencies, status history, what the agent did
  while it was in progress, its commits (with a diff) and the review findings
  about it ([ADR 050](docs/adrs/050-live-plan-graph.md)).
- **Everything persists** — workstreams, tile layouts, terminal scrollback,
  open files and per-tile view state all survive a restart.
- **Keyboard-driven** — `Alt+<letter>` opens any tile type, `Alt+Arrows` moves
  focus, `Alt+S` compares two tiles side by side. Shift-click a second tile to
  put it next to the focused one, Option-click to stack it below; drag the
  divider to resize.
- **Code walkthrough** *(experimental; hidden by default,
  `VITE_ENABLE_WALKTHROUGH=1`)* — record a Rust test's real execution
  and step through it forwards *and* backwards to understand the code.

![A four-tile adaptive grid: Copilot session, Repo Explorer, Session Meta and Terminal.](docs/assets/feature-tiling-grid.png)

![The Diff tab showing split-mode unstaged changes, editable in place.](docs/assets/feature-diff.png)

Full reference: **[docs/features-detailed.md](docs/features-detailed.md)**.

## Install

Pre-built installers are attached to every
[release](https://github.com/alejandroechev/workstreams/releases):

| Platform | Artifact |
| --- | --- |
| Windows | NSIS `.exe`, `.msi`, or the raw `workstreams-<tag>.exe` |
| macOS (Apple Silicon) | `Workstreams-<tag>-arm64.dmg` or `.app.zip` |

Linux is not shipped yet — build from source
([contributor guide](docs/contributor-guide.md#setup)).

The Copilot CLI must be installed and on your `PATH`.

### macOS

The macOS build is **experimental** and is *not* code-signed or notarised, so
Gatekeeper blocks the first launch. Either right-click the app → **Open** →
**Open**, or clear the quarantine flag:

```bash
xattr -dr com.apple.quarantine /Applications/Workstreams.app
```

Only Apple Silicon (`aarch64`) is built. Workstreams recovers your login
shell's `PATH` on a GUI launch, so tiles, loop verifiers and trace recording
resolve `node`, `cargo` and Homebrew binaries with no setup — but **restart the
app after editing your shell profile**, since the value is snapshotted at
startup. See [macOS environment](docs/features-detailed.md#macos-environment).

## Quick start

1. Open **Repos** from the sidebar footer → **Import existing repo** (pick a
   folder) or **Create new repo** (scaffold + optional `gh repo create`). Repo
   work runs in the background, so the app stays responsive.
2. The workstream opens with an empty canvas. Add tiles from the `+ Add tile`
   menu or with a shortcut — `Alt+C` Copilot session, `Alt+R` Repo Explorer,
   `Alt+T` Terminal, `Alt+P` Plan, `Alt+B` Workbench, `Alt+G` Diagram.
3. Move between tiles with `Alt+Arrows`, and fullscreen the focused one with
   `Alt+F`.
4. Open settings (gear icon) to tune font sizes, terminal scroll speed, the
   Copilot command, and rendering.

## Keyboard essentials

App commands use **Alt** so they never collide with terminal (`Ctrl+C/V`) or
Monaco (`Ctrl+F/P`) shortcuts.

A deliberately short summary — the handful worth memorising:

| Key | Action |
| --- | --- |
| `Alt+C` | Add a Copilot session tile to chat with the agent |
| `Alt+R` | Add a Repo Explorer tile to browse and open project files |
| `Alt+T` | Add a terminal tile running your default shell |
| `Alt+F` | Expand the focused tile to fill the workspace, or restore it |
| `Alt+S` | Show the two selected tiles side by side, or restore the layout |
| `Alt+Q` | Close the focused tile |
| `Ctrl+Shift+F` | Search the whole repository for a string, with optional case-sensitive or regular expression matching |

**If you forget one, open the `+ Add tile` menu** — every tile type lists its
own shortcut next to it, so the menu doubles as the cheat sheet.

**[Full keyboard reference →](docs/keymaps.md)** — the authoritative list of
every shortcut, generated from the binding registries in the source, so it can
never drift from the app. Mouse gestures and present mode are covered in the
[features deep dive](docs/features-detailed.md#keyboard-and-mouse-reference).

## Tech stack

| Component | Technology |
| --- | --- |
| App framework | Tauri v2 (Rust backend + WebView2 frontend) |
| Frontend | React 19 + Vite + TypeScript |
| Terminal | xterm.js + portable-pty (ConPTY) |
| Editor | Monaco Editor |
| Doc viewer | react-markdown + remark-gfm + Mermaid (vendored) |
| Plan graph | React Flow (`@xyflow/react`) + dagre, loaded lazily |
| Persistence | SQLite (rusqlite) with WAL |
| Agent runtime | GitHub Copilot SDK for Rust (bundled compatible CLI) |
| Theme | Catppuccin Mocha |

## Documentation

Each document answers a different kind of question, so start with the one that
matches what you need:

- [**Features deep dive**](docs/features-detailed.md) tells you **what the app
  does and how to use it**, feature by feature, with screenshots. Start here if
  you want to know whether something is possible.
- [**Keyboard shortcuts**](docs/keymaps.md) is the auto-generated reference for
  every shortcut in the app; the [essentials table](#keyboard-essentials) above
  covers the handful worth memorising.
- [**Contributor guide**](docs/contributor-guide.md) tells you **how to build,
  test and release** it — setup, commands, the test pyramid, hooks, and CI.
  Read this before changing code.
- [**Contributing**](CONTRIBUTING.md) tells you **how to get a change
  accepted**, and what to expect from a project maintained by one person.
- [**Architecture diagram**](docs/system-diagram.md) and
  [**database model**](docs/db-model.md) describe **how the app is put
  together**. The database reference is generated from `src-tauri/src/db.rs`.
- [**Architecture Decision Records**](docs/adrs/) explain **why it is built
  this way** — the decisions, what they replaced, and what was rejected. Read
  these before proposing a structural change.
- [**Changelog**](CHANGELOG.md) records **what changed in each release**.

## License

MIT — see [LICENSE](LICENSE).
