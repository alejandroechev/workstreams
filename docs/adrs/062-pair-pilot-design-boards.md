---
id: "062"
status: Accepted
date: 2026-12-20
---

# ADR 062: Pair Pilot design boards

## Status

Accepted (2026-12-20), at the user's request: port the standalone Kaksin's
design boards (its commits `63c89e4..bd9ffae`, the approved spec US-1…US-13
and acceptance tests AT-1…AT-18) into the Workstreams Pair Pilot tile.
Builds on ADR 051 (the tool host), ADR 052/054 (timeline, chapters, player),
ADR 055 (the wheel), ADR 057 (tool steps), ADR 060 (`show_file`), ADR 061
(the Files pane) and reuses ADR 043's Excalidraw/Mermaid dependencies.

## Context

Pairing sessions need somewhere to plan, write pseudocode and sketch UIs and
diagrams together, at the same human pace as code, without cluttering the
repo. Kaksin added two board types and the tools around them; Workstreams'
tile shares Kaksin's model (one shown file, a timeline, chapters, the wheel),
but its tool host runs in the tile, its engine is the Rust `copilot-sdk`
crate and its storage is the app database.

## Decision

### Boards and storage

- Two types: **Notes** (Markdown) and **Sketch** (an Excalidraw scene,
  `.excalidraw`-compatible). Addressed as `board:<name>` — never a file.
- Stored in `workstreams.db`, table `pair_boards`, keyed by the **canonical
  workspace folder**: immutable id (uuid), name (unique per folder in any
  case, `name_key`), type, content (Markdown, or scene JSON with the image
  files it references), created/updated times (ms). Nothing is written into
  the workspace except an explicit export. Every Pair Pilot tile on the folder
  sees the same boards (a change from any tile is announced to all of them); a
  tile on another folder sees none.
- Native commands `pair_boards_list`, `pair_board_get` (by name),
  `pair_board_create`, `pair_board_rename`, `pair_board_delete` and
  `pair_board_save` — a save names the board's **id and type** and the content
  hash it was made from, and commits only if that board (not one that replaced
  it under the same name) of that type still has that hash and the content fits
  5 MB; checked and written in one SQLite transaction. One app process holds
  the database, so no other lock is needed. `pair_board_write_binary` writes a
  PNG export, confined to the workspace. The in-memory stub
  (`MemoryPairBoards`, localStorage-backed for reloads) implements the same
  contract for E2E and dev.
- The tile's `BoardStore` owns Kaksin's write rules: a sketch saved from a
  scene that changed meanwhile is **merged per element** (the last write wins;
  new ids added by both sides conflict), a note conflicts; the size limit
  applies to what would be committed (a merge's); a commit that loses the hash
  race is re-read and merged again, and gives up as *busy* after four tries.
- One **canonical element normaliser** serves change detection, merging and
  clashes: it ignores Excalidraw's bookkeeping (versions, nonces, timestamps,
  seeds, fractional indexes) and a bound text's measured size, spells "nothing"
  one way, but keeps every real edit (angle, groupIds, frameId, opacity,
  strokeWidth, fontSize, bindings, order, a fixed-width text's width). Merges
  keep my reorders and new elements' stacking, and keep only the image files
  the merged scene uses.

### The view

- A **Boards pane** in the right rail (Shift+Option+G): New board (Notes or
  Sketch, and a name), and each board to open, rename or delete — only the
  navigator renames or deletes. A board opens in the tile's main view like a
  file; Follow file follows the agent onto boards. Boards are not listed in the
  Files pane.
- A **Notes** board is the Monaco editor (Markdown) with a live preview beside
  it (the app's `MarkdownView`; ` ```mermaid ` blocks drawn by its Mermaid
  renderer), refreshed at most every 150 ms while typed.
- A **Sketch** board is an Excalidraw canvas loaded lazily through the Diagram
  tile's loader (nothing of Excalidraw loads until a sketch is shown or a
  render is asked for). It follows what the agent draws (Follow scroll),
  outlines what `show_board` points at, and hands my changes over debounced,
  once the pointer is up, as the board they were made on (its id) and the
  scene they started from; a scene arriving meanwhile is merged under them.
  Changes Excalidraw makes on its own (no input of mine within 3 s) are not
  mine. It waits for Excalidraw's initial load before applying scenes, and a
  board's view mounts only once its content is known.
- A bar over a board names its type and offers **Export…** (md; excalidraw,
  svg, png) into a workspace folder (default `design/`).

### The agent's tools

Kaksin's names, parameters and wording, in `tool_specs` / `CUSTOM_TOOLS` and
the system prompt (each prompt also ends with a short `[Boards]` list), run by
the TypeScript tool host:

- `type_code` / `replace_code` / `show_file` take `board:<name>` for Notes
  boards (`type_code` creates a missing one) with the same pacing, change
  marks, chapters, rewind and wheel as code; `delete_file` refuses boards.
- `create_board`, `list_boards`, `read_board` (a note's Markdown; a sketch
  described element by element with ids, positions, sizes, groups, frames and
  connections), `draw_on_board` (Mermaid converted in the tile, primitives, or
  the 14-component wireframe kit — each component ordinary shapes, grouped),
  `update_board_elements` / `delete_board_elements` by stable id (an unknown id
  is an error and changes nothing), `show_board` (an outline, no chapter, no
  change) and `export_board` (only when the navigator asks).
- Drawing is element by element: the narration first (Narrate first), each
  element pops in a beat after the previous one (the first after the card, so
  a rewind to the step's start shows the board before it), labels typed,
  arrows after both ends, the pause/speed gate. Generated element ids are a
  readable slug plus a random suffix; an explicit id already on the board is
  refused.
- **Board identity everywhere**: every edit, save, live document, cached view,
  draft, wheel write and export is bound to the board's immutable id and type;
  a write to a board deleted and re-created under its name, or a sketch scene
  aimed at a note, is refused.

### Snapshot for the model

The Copilot SDK's tool results **can carry images** (`ToolResult::Expanded`
with `binaryResultsForLlm`). `read_board` on a sketch asks the tile to render
a PNG (Excalidraw `exportToBlob`); the tile answers with one marked string
(`\0ws-rich-result\0{"text","images":[…]}`) that `pair_pilot::tool_result`
unwraps into `textResultForLlm` plus an `image/png` binary result. Other
results stay plain text. When the render fails, the text says the snapshot is
unavailable.

### Timeline, wheel, chips, export

- Each board step is a chapter in Changes (counted in elements for a sketch);
  the timeline records scene and label frames, `show_board`'s outline (`point`,
  with `show_file`'s lifetime, a "Showed" marker) and each board's type per
  moment, so a rewind replays a board as it was and as the type it was.
- **The wheel**: with the agent idle a board is mine to edit (a draft saved
  500 ms after I stop; sketches merge, a changed note takes what's there now; a
  save that kept racing retries by itself, other refusals wait for my next
  edit). While the agent works, drawing on a sketch or a key (or paste) on a
  note **takes the wheel at once** (Take it now) and the edit that took it —
  the initiating keystroke included — lands on the board's draft at the wheel.
  Board saves at the wheel are navigator chapters; merged saves propagate the
  committed content to the draft, rebasing what I drew since. Handing back
  describes sketches element by element (added, moved, resized, relabelled,
  removed), notes as diffs.
- **Chips**: selected sketch elements become one chip per board ("2 elements
  · login"; the message lists their ids, types and labels); text selected on a
  note is a chip like code's.
- **Before a message or an export** my board saves are flushed and awaited
  with one absolute deadline (`SaveBarrier`); a refusal ends the wait as such.
  The navigator's export is bound to the board's id and saved content; it is a
  normal file change (a step in Changes, a file in Files), written at once —
  never held like the agent (player paused, at the wheel) — and refused while
  rewound.

### CLI parity

`pair.boards`, `pair.board name=`, `pair.board.create type= name=` and
`pair.board.export name= format= [dir=]`, validated in Rust (names as the
store checks them, the type, the format, a folder inside the workspace) and
relayed to the tile.

## Consequences

- Deviations from Kaksin: storage is the app database instead of
  `~/.kaksin` files (no cross-process lock: one process owns SQLite); renders
  run in the tile that hosts the tool host (no server round trip, no "no page
  open" case); only one agent backend exists, so "the other backend's"
  text-only path is the fallback when a render fails; the wheel is
  Workstreams' explicit handover (ADR 055), so editing a board while the agent
  works triggers Take the wheel + Take it now; with the agent idle a board is
  editable without the wheel.
- Vite's dev pre-bundling defines `define` as `undefined` for dependencies:
  Monaco's AMD loader otherwise makes Excalidraw's UMD dependency
  (es6-promise-pool, its font loader) register with AMD and throw. The
  production build already removes those checks.
- Excalidraw stays out of start-up and code-only sessions; the PNG snapshot
  and SVG/PNG exports load it on demand.
