---
id: "061"
status: Accepted
date: 2026-12-20
---

# ADR 061: Pair Pilot's Files pane (the file explorer)

## Status

Accepted (2026-12-20), at the user's request: port the standalone Kaksin's
file explorer (its commit `b7a3a60`) into the Workstreams tile. Amends ADR
054's "Open file…" switcher (replaced) and ADR 055's "Create" from the
switcher (now the pane's search). Pane state stays per tile, as ADR 056 left
it.

## Context

"Open file…" (⌘P / Ctrl+P) was a modal list: good for a name you know, no
help for finding your way around a workspace you don't. Kaksin replaced the
same modal with a tree in its right rail, and the two apps keep their
behaviour in step.

## Decision

- **A Files pane in the right rail** (the folder icon, after Changes), a pane
  like the others: at most one is open, which one is the tile's own view state
  (saved with the tile, not in `pair.defaults`).
- **The tree** is the workspace's files plus the agent's files mid-work (the
  ones it is typing or left unfinished, even before they exist on disk), with
  their markers. Folders first, then files, alphabetically (case-insensitive);
  folders collapsed except the way to the shown file, which is highlighted and
  scrolled into view. A folder on that way closed by hand stays closed.
  **Recent** files (opened by you or worked on by the agent, newest first, at
  most 8; `touchRecent` / `recentFirst`) head the pane when nothing is
  searched, then **All files**.
- **The search** filters by name or path (every space-separated fragment, in
  order, case-insensitive — the switcher's rule): only the matches show, their
  folders open, no groups. ↑/↓ move through them, Enter opens the selected one
  (the first to begin with), Esc clears the search and, when it is empty,
  gives the focus back to the ask box. At the wheel it offers
  **Create &lt;path&gt;** for a path that is not a file yet.
- **Opening a file** is exactly the switcher's `openFile`: read-only with
  Follow file turned off (at the wheel, opened for editing), the recent list
  updated.
- **⌘P / Ctrl+P and the header's Open file…** open the pane with its search
  cleared and focused (they do not toggle it). The shortcut keeps its id
  (`openFile`); its label is "Open the file explorer". The modal switcher is
  removed.
- **Refresh**: the list is read again whenever the workspace changes
  (`filesVersion`: the agent's edits, commands, deletes, your saves) and each
  time the pane opens.
- **The rows are a pure helper** (`explorerRows` in
  `src/domain/pair-pilot/view.ts`), ported from Kaksin's and unit-tested; the
  pane (`FilesPane`) is presentational and the tile owns which folders are open
  and what opening means.
- **The file list's rules are explicit**: `pair_list_files` leaves out hidden
  files, honours `.gitignore` (in a git repository or not) and skips
  `node_modules`, `.git`, `dist`, `build` and `target` like the command
  snapshots do; capped at 5000 files (was 2000).
- **CLI parity**: `pair.files [query=…]` returns `files` (the sorted paths the
  pane lists, filtered like its search) and `tree` (the pane's tree, fully
  expanded, as indented text with folders ending in `/`). Opening a file stays
  a UI action, as the switcher was: no agent command opens a file in the
  navigator's editor (the agent itself has `show_file`, ADR 060).

## Consequences

- Finding a file no longer needs its name; the tree shows where the shown file
  lives.
- The pane takes the rail slot of whichever pane was open (Changes by
  default) while you use it; the rail's icon or Shift+Option+D bring Changes
  back.
- Differences from Kaksin: the tree leaves out dotfiles (Workstreams' file
  list always did; Kaksin lists git's tracked files, dotfiles included); the
  search's query resets when the pane closes (Kaksin keeps its input until
  ⌘P); and it uses the switcher's fragment matching rather than Kaksin's
  `quickOpenMatches`.

## Rejected

- **Keeping the modal next to the pane**: two ways to do one thing, and ⌘P
  would have had to pick one. Kaksin removed it for the same reason.
- **A `pair.open` command** that opens a file in the navigator's editor: the
  navigator's view is theirs; agents point at files with `show_file`.
