# Workstreams

> A desktop workspace for parallel Copilot CLI agents — tiling, persistent
> sessions, pair programming with an agent that drives, and scheduled
> sessions.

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

### New: Pair Pilot and scheduled sessions

- **Pair Pilot sessions** *(macOS)* — pair with a Copilot agent that
  **drives** while you **navigate**. Add tile → **Pair Pilot**, or **New
  pairing workstream** in the sidebar for a workstream that starts with one
  ([ADR 051](docs/adrs/051-pair-pilot.md),
  [ADR 052](docs/adrs/052-pair-pilot-v2.md),
  [ADR 054](docs/adrs/054-pair-pilot-feedback-round-1.md)).
  - **Human pace, explained aloud.** The agent types into a shared editor
    character by character and explains each step out loud (macOS Premium
    voices natively, else the WebView's), with the sentence on screen.
  - **Interrupt by typing or dictating.** Typing in the ask box (or an
    external dictation tool) pauses it; Enter interrupts — it keeps what it
    typed, answers you, then finishes from where it stopped. No Stop button.
  - **Chapters.** Each edit is a chapter: a card ("Edit 3 of 7 · fizzbuzz.js
    · lines 4–5"), the target outlined, the explanation, then typing — only
    the parts that differ.
  - **Change marks.** The agent's changes stay marked — gutter bars, removed
    text, an inline diff — since the session, your last message or this
    edit; the **Changes** pane lists the edits in order (or grouped by
    file).
  - **A player.** The timeline is the chapters (hover for a preview):
    play/pause, 0.5×–16× speed, rewind to the start of an edit, next edit and
    back to live. Rewinding is view-only and the agent waits until you catch
    up.
  - **Take the wheel** (Option+H) to edit any file yourself, autosaved and
    marked in teal; hand back with a note and the agent reads your diffs and
    carries on ([ADR 055](docs/adrs/055-pair-pilot-take-the-wheel.md)).
  - **Files pane.** The workspace as a tree, recent files on top, with a
    search on Cmd+P / Ctrl+P
    ([ADR 061](docs/adrs/061-pair-pilot-files-pane.md)).
  - **Design boards.** **Notes** (Markdown with a live preview, Mermaid
    included) and **Sketch** (an Excalidraw canvas) boards per workspace
    folder, kept in the app rather than the repo. The agent writes notes and
    draws sketches at human pace — element by element, from Mermaid, shapes
    or a wireframe kit — reads them back, and exports to `design/` only when
    you ask ([ADR 062](docs/adrs/062-pair-pilot-design-boards.md)).
  - **Pointing.** `show_file` opens a file and outlines the lines the agent
    is talking about, `show_board` outlines board elements
    ([ADR 060](docs/adrs/060-pair-pilot-show-file.md)); select code or board
    elements to attach them to your next message.
  - **The opened tool set.** Besides its paced tools the agent can search and
    fetch the web, use your MCP servers and sub-agents; its built-in edits are
    typed in the shared editor and its shell commands stream into the
    terminal, with the files they change marked. Every step is shown and
    replayable ([ADR 057](docs/adrs/057-pair-pilot-opened-tool-set.md),
    [ADR 059](docs/adrs/059-pair-pilot-delete-file.md)).
  - **Keyboard-only.** Every action has a shortcut; the **Shortcuts** pane
    (Option+/) lists and rebinds them
    ([ADR 058](docs/adrs/058-pair-pilot-keyboard-shortcuts.md)).
  - **Switch** a Copilot session tile into Pair Pilot and back on the
    **same** Copilot session: plan in the CLI, implement in Pair Pilot
    ([ADR 053](docs/adrs/053-pair-pilot-session-switch.md)).
  - **Settings** — voice and a voice lab, rate, mute, pause between edits,
    narrate first, typing speed, model — are global and shared live by every
    Pair Pilot tile ([ADR 056](docs/adrs/056-pair-pilot-global-settings.md)).
  - **Agents drive it** with the `pair.*` CLI (`pair.start`, `pair.say`,
    `pair.seek`, `pair.wheel`, `pair.switch`, `pair.board.*`, …). A pairing
    resumes after a restart.

  ![A Pair Pilot tile: the shared editor with a chapter card, the agent's spoken explanation, the player timeline and the Changes pane.](docs/assets/feature-pair-pilot.png)

  ![A Pair Pilot Sketch design board: an Excalidraw canvas the agent draws on, beside the Boards pane.](docs/assets/feature-pair-pilot-board.png)

- **Scheduled sessions (Periodic session tiles)** — schedule recurring
  Copilot work: Add tile → **Periodic session**, or ask an agent
  (`schedule.create`)
  ([ADR 044](docs/adrs/044-periodic-sessions.md),
  [ADR 046](docs/adrs/046-headless-periodic-sessions.md)).
  - **Schedules:** hourly, every N hours, or daily or weekly at a time (never
    more often than every 5 minutes), while the app is open. Missed runs are
    not caught up.
  - **Headless, with memory.** Each run is a non-interactive `copilot -p` on
    the tile's own session, so the agent remembers earlier runs and a run can
    never wait for input.
  - **Clear outcomes:** **ok**, **failed**, **timed out** (after an hour) or
    **needs input** — the agent's question, in amber, which you answer from
    the tile's reply box or your phone. Three failures in a row pause the
    schedule.
  - **Run log** (every agent message, appended live), **Run now**, **Edit
    schedule**, and **Open interactively**, which resumes the session in an
    ordinary tile and pauses the schedule while it is open.
  - **Results** go to the Inbox and the phone when you turn those on, and
    always to the Inbox when a run fails or needs input. The sidebar's
    **Schedules** lists every schedule.

  ![Two Periodic session tiles: their schedules, run logs with ok and needs-input runs, and each selected run's messages.](docs/assets/feature-periodic-session.png)

### The workspace

- **Tiling that adapts to count** — 1 fullscreen, 2 split, 3 focus+stack, 4
  grid, 5+ focus+grid. Your agents stay visible instead of stacking up as tabs.
- **Copilot sessions, one per workstream** — a linked session with a live
  activity indicator and a bell when it goes idle. The CLI command is
  configurable globally or per repo.
- **Repo browser that edits in place** — Files / Diff / Log / Hooks / Search.
  The unstaged diff is editable directly, audio, images, PDFs and SQLite files
  preview inline, and git hooks open in a real editor. Open files stay as tabs
  (a VS Code-style preview tab, pins, `Ctrl+Tab` switcher), keep their undo,
  cursor and scroll, and come back after a restart. Leave inline comments on
  any lines for the workstream's agent to answer.
- **Diffs in a reading order** — ask the workstream's agent to "order my diff"
  and the Repo Explorer diff sorts by its recommendation, numbered, with a
  Recommended / Name toggle. The app checks the order covers every changed file
  and flags it when the diff has moved on since (macOS and Linux;
  [ADR 032](docs/adrs/032-diff-reading-order.md)).
- **Search that never freezes the app** — `.gitignore`-aware content search
  across the repo, off the UI thread, with regex and case toggles.
- **Topics that remember** — group workstreams by what they're about, with tags,
  repositories, links and an append-only log. Every new workstream in a topic
  starts knowing what the earlier ones learned. **Finish** asks the agent what is
  worth keeping before archiving
  ([ADR 063](docs/adrs/063-topics-and-starting-workstreams.md)).
- **New workstream from here** — branch off any session with a short brief its
  agent writes, or a full, independent copy of the conversation. Works from the
  app, or by asking in chat.
- **One box for one-offs** — type a task, press Enter, and an agent is on it in
  its own folder.
- **A list that stays short** — filter by tag, by Loaded / Not archived / All, or
  by typing (`Alt+K`). The set you had open comes back open on the next launch,
  without respawning everything in it.
- **Workstreams without a repo** — pick *None* as the repo and a workstream
  gets a new empty folder of its own (default under `~/Workstreams`), with a
  Copilot session ready in it.
- **A whiteboard for thinking** — a Diagram tile (`Alt+G`) built on
  Excalidraw, with several boards per tile, Mermaid import into editable
  shapes, a software shape palette, and copy/export as PNG, SVG or
  Excalidraw. **✨ Prompt image** makes an image from a prompt with Copilot's
  image tool (or refines a selected one) while you keep drawing. Boards stay
  out of your repos until you save one, and Copilot sessions can read a board,
  add to it, and put images on it
  ([ADR 043](docs/adrs/043-diagram-tile.md),
  [ADR 048](docs/adrs/048-diagram-prompt-image.md)).
- **Everything persists** — workstreams, tile layouts, terminal scrollback,
  open files and per-tile view state all survive a restart.
- **Keyboard-driven** — `Alt+<letter>` opens any tile type, `Alt+Arrows` moves
  focus, `Alt+S` compares two tiles side by side. Shift-click a second tile to
  put it next to the focused one, Option-click to stack it below; drag the
  divider to resize.

### Planning and shipping features

- **Answer grills one question at a time** — the Plan tile's Grill tab turns a
  `grill-me.md` into a focused view: importance-coloured questions you can
  filter, option buttons, the recommendation hidden until you ask, and Mermaid
  diagrams or sandboxed HTML prototypes per option. Answers save straight into
  the file ([ADR 034](docs/adrs/034-grill-answer-mode.md)). The **Acceptance**
  tab does the same for approving a feature's acceptance tests: one test per
  screen, a storyboard of mockups per UI test, Looks right / Needs change
  marks, and the real screenshots beside the mockups once validation has run
  ([ADR 037](docs/adrs/037-acceptance-review-mode.md)).
- **Feature runs** — **New feature run** in the Plan tile hands an idea to a
  headless Copilot session that runs Grill, Spec · Acceptance · Plan,
  Implement, Review (cross-model, at most 3 rounds), Validate and Ship as turns
  of one session. It stops only at the gates you choose, when the agent asks,
  or at a failure; answer or approve in the Plan tile, the Inbox or from your
  phone. Your own event prompts ("after the plan, create a draft PR") run at
  the moments you name. A run can get its own worktree, branch and nested
  workstream. Agents drive runs with `feature_run.*`
  ([ADR 049](docs/adrs/049-feature-runs.md)).
- **Live plan graph** — the Plan tile's Graph tab draws a plan's todos as an
  interactive graph (pan, zoom, fit) that updates as the agent works through
  them. Click a todo for its description, dependencies, status history, what
  the agent did while it was in progress, its commits (with a diff) and the
  review findings about it ([ADR 050](docs/adrs/050-live-plan-graph.md)).
- **Planning your ADO work** — a Planning view (sidebar) shows your user
  stories in the sprint you pick, and your features' done vs pending story
  points against their target dates. Change task states, link **Orphaned PRs**
  to a story, plan a sprint against an 8-story-point gauge, or break a feature
  into estimated stories. Every change is a draft until you press **Publish to
  ADO** ([ADR 039](docs/adrs/039-ado-planning.md)).

### Staying informed

- **Inbox for PRs, pipelines and agents** — opt in per repo to follow reviews
  assigned to you, PRs you opened, or both, with comment, vote, build-gate and
  closure events. Paste a link to any ADO pipeline to be told when its runs
  fail or succeed. Agents `/ws-message` you into **Agent messages**, and
  scheduled sessions and feature runs post there too
  ([ADR 030](docs/adrs/030-ado-pr-inbox.md),
  [ADR 038](docs/adrs/038-pipeline-notifications.md),
  [ADR 041](docs/adrs/041-agent-messages-and-inbox-retention.md)).
  - **Failure reports.** A noisy pipeline can send one report per failing
    pipeline on its own schedule, with each failed run's failing step.
  - **Triage.** A headless Copilot run reads the failures in a hidden worktree
    and answers `VERDICT: ISSUE` or `VERDICT: NO_ISSUE`; only real issues post
    an entry you can **Open in new workstream**. **Triage now** does the same
    by hand ([ADR 047](docs/adrs/047-failure-reports-and-headless-triage.md)).
  - **Mute all** silences every source, until you turn it off or until a date
    ([ADR 045](docs/adrs/045-pipeline-digest-and-inbox-mute.md)); a kind of
    event you don't care about can be muted on its own.
  - Uses your `az login` account, checks every two minutes while the app is
    open, keeps read state across restarts, and expires read entries after 5
    days.
- **Sync server monitoring** — a status dot in the sidebar watches the shared
  sync server every two minutes: unreachable, CPU, memory, disk, refused
  logins, and documents growing out of hand. Each problem raises one Inbox
  entry and desktop notification when it starts and one when it clears
  ([ADR 040](docs/adrs/040-sync-server-monitoring.md)).
- **Phone companion** *(opt-in)* — pair the
  [Android companion](https://github.com/alejandroechev/workstreams-companion)
  by QR code to see your workstreams from your phone, load or create one,
  start a Copilot session with a prompt, or message any existing session (it
  is stopped and resumed with your message, in the same tile). Requests travel
  through your own SyncEngine server, signed with a secret only the laptop and
  the phone hold, expire after five minutes and run at most once
  ([ADR 033](docs/adrs/033-phone-companion.md)).
  - **Replies from any session.** Ask for the result and the agent sends it to
    the phone's **Messages** with the `companion-reply` skill
    (`npm run install-skills`) — from any Copilot session, not only ones the
    phone started, at most 20 phone messages an hour per session.
  - **HTML artifacts.** The phone's **Publish HTML artifacts** toggle asks
    agents to use `/ws-artifact` for requested HTML, publish it to the
    [shared gallery](https://alejandroechev.github.io/workstreams-artifacts/)
    and return a link. Publishing is public and opt-in.
  - The shared document stays small: above 2 MB of history the laptop moves to
    a fresh one that the phone follows by itself (**Settings → Companion →
    Rotate now** does it on demand).

### Agents and services

- **Agents that can drive the app** — every session Workstreams spawns gets
  the `workstreams agent` CLI over a local socket: it can create and update
  its own workstreams, link PRs, post to the Inbox or the phone, create
  schedules, start feature runs, draw on boards and drive Pair Pilot. It acts
  only on what it owns, and asks before destroying anything. No MCP, no
  network ([ADR 026](docs/adrs/026-agent-driven-workstreams.md)).
- **Rust Pocket learning service** *(opt-in)* — pair the Rust Pocket phone
  app from Settings → Phone with a key of its own, and Workstreams compiles and
  tests its Rust answers with the real compiler, validates generated card
  packs, and answers hint requests with a tool-less `copilot -p`. Requests
  travel through a learning document on your SyncEngine server, signed and run
  at most once ([ADR 042](docs/adrs/042-rust-pocket-learning-service.md)).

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
shell's `PATH` on a GUI launch, so tiles and headless runs resolve `node`,
`cargo` and Homebrew binaries with no setup — but **restart the app after
editing your shell profile**, since the value is snapshotted at
startup. See [macOS environment](docs/features-detailed.md#macos-environment).

## Quick start

1. Open **Repos** from the sidebar footer → **Import existing repo** (pick a
   folder) or **Create new repo** (scaffold + optional `gh repo create`). Repo
   work runs in the background, so the app stays responsive.
2. The workstream opens with an empty canvas. Add tiles from the `+ Add tile`
   menu or with a shortcut — `Alt+C` Copilot session, `Alt+R` Repo Explorer,
   `Alt+T` Terminal, `Alt+P` Plan, `Alt+B` Workbench, `Alt+G` Diagram. **Pair
   Pilot** and **Periodic session** tiles are in the same menu.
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
| Agent runtime | GitHub Copilot SDK for Rust (Pair Pilot), headless `copilot -p` (scheduled sessions, feature runs) |
| Whiteboards | Excalidraw (Diagram tile, Pair Pilot Sketch boards) |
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
