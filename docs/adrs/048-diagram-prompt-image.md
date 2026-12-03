---
id: "048"
status: Accepted
date: 2026-12-02
---

# ADR 048: Prompt image in the Diagram tile

## Status

Accepted (2026-12-02). Extends [ADR 043](043-diagram-tile.md) (the Diagram
tile and its queued agent additions) and reuses the headless runner of
[ADR 046](046-headless-periodic-sessions.md).

## Context

The Diagram tile could insert images it was given but not make them. Copilot's
CLI has a built-in `image_generation` tool (GPT Image), reachable from a
non-interactive run: probed on Copilot CLI 1.0.119, a
`copilot -p … --session-id=<uuid> --no-ask-user --output-format json` run calls
the tool once, writes the original to
`~/.copilot/session-state/<uuid>/images/image-<hash>.png` (1024–1536 px, about
1.3 MB), and its `tool.execution_complete` event names that file
(`saved_to: <path>` in `result.content`) and carries the tool's arguments in
`tool.execution_start` (`prompt`, `size`, `input_images`). A run takes 35–65 s.
Given an absolute path in the prompt, the agent passes an existing image as
`input_images: [{path}]` and the tool edits it.

## Decision

**A ✨ Prompt image button, next to Import Mermaid, runs one headless Copilot
turn per image and places the result without blocking the canvas.**

- **The engine is the ADR 046 runner** (`diagram_image.rs` over
  `periodic_runner::execute`): the workspace's configured Copilot command as it
  is (the user owns permissions), plus
  `-p <wrapped prompt> --session-id=<new uuid> --no-ask-user --output-format json`,
  plus `--model <diagram.imageModel>` (default `gpt-6-luna`, set in Settings →
  Copilot CLI) unless the command already has `--model`, plus
  `--available-tools=image_generation` (last, as one token): the relay turn has
  no other tool, so a prompt (the user's or an agent's) can't reach the shell,
  files or MCP servers. Verified on Copilot CLI 1.0.119: such a run calls only
  `image_generation` and still succeeds. It runs as a plain
  process in a throwaway temp folder (never the workstream), with a 3-minute
  timeout that kills its process group by PID.
- **The wrapped prompt** holds the user's prompt verbatim between markers and
  asks the agent to call `image_generation` exactly once with it unchanged,
  pass the shape's `size` (Square 1024×1024, Landscape 1536×1024, Portrait
  1024×1536) and, unless it is Auto, the chosen `quality` (Low, Medium or
  High; see the 2026-12-03 amendment), change no files, and reply DONE. The prompt the tool actually
  received is read back from the JSONL and kept.
- **One outcome per run**: `ok` (exit 0, a completed `image_generation` call
  and its file: the one it names when it is in the session's `images/` folder,
  else the newest image written there since the run began; a completed call
  followed by a non-zero exit is an `error`), `not_available` (no
  call at all: "Image generation isn't available for this Copilot account
  (plan or organisation policy)"), `blocked` (the tool refused; its message is
  shown), `timed_out`, or `error` (non-zero exit or the command could not
  start). The refusal and not-available JSONL shapes are assumptions (they
  could not be forced on a real account) and are covered by synthetic events.
- **Stored small**: the board keeps a PNG of at most 1024 px on its longest
  side and at most 2 MB (Rust `image`, downscaled, never upscaled; a PNG within
  both is kept byte for byte, anything else is re-encoded and, if still over
  2 MB, shrunk until it fits). The original stays in the session's images
  folder.
- **Files are read defensively.** Image files (the generated one, an agent's
  `file=`) are read at most 20 MB, as regular files (checked with `fstat` on
  the opened handle, so never a FIFO or device), opened without following a
  symbolic link and without blocking. A generated image is only ever read by
  its file name, walking from a handle on the Copilot state root
  (`~/.copilot/session-state`): on Unix the session folder and its `images/`
  folder are opened relative to the previous handle with
  `openat(…, O_DIRECTORY|O_NOFOLLOW)` and the file with
  `openat(…, O_NOFOLLOW|O_NONBLOCK)`, so no step can be a link or be swapped
  for one. The path the CLI reports is taken only when its parent is that
  folder; the fallback scan only considers regular files. On Windows a
  reparse point (session folder, `images/` folder or file) is refused and files are opened with
  `FILE_FLAG_OPEN_REPARSE_POINT` (not handle-relative). An agent's `file=` that
  is itself a symlink is refused (not followed). The header's size is checked
  before decoding (at most 8192 px a side, 50 M pixels) and every image is
  then fully decoded under the same limits, even when its original bytes are
  kept, and a PNG is read through to its IEND chunk (`png::Reader::finish`),
  so a truncated or corrupt file is refused.
- **Run folders.** Each run gets a new owner-only (0700) folder under one
  root per database, `<db folder>/diagram-image-runs/<short hash of the
  database path>/`, holding its reference image and JSONL; the worker removes
  it when the run ends. At start the instance takes an exclusive lock on the
  root's `.lock` file (held for the app's lifetime) and only then sweeps what
  a crashed run left there; an instance that can't get the lock (another one
  on the same database) sweeps nothing. The sweep touches only that root's
  own entries (never the lock file) and never follows a link. An agent's file is read and decoded before the
  app's database lock is taken (`agent_registry::prepare`).
- **Through the queued-addition path.** `diagram_additions` gains `kind`
  (`mermaid`, `prompt_image`, `image`) and a JSON `payload`. A generation goes
  `pending` (an agent's, waiting for the tile) → `running` → `ready` (with its
  image) or `failed` (with the reason and its kind); the runner writes only the
  addition, then emits `state-changed`. The board's tile applies it as it
  applies Mermaid: through its canvas when the board shows, else into the
  stored scene, so a canvas save never overwrites it and no scene is written
  behind an open canvas. Applied additions are deleted.
- **Non-blocking UI.** Generate closes the dialog and appends a dashed
  placeholder rectangle (`customData.promptImagePending = <addition>`) at the
  centre of the view, 512 px on its longest side with the shape's aspect,
  stepping right past other placeholders. An HTML overlay over it shows
  "Generating… m:ss" with Cancel, or, on failure, the reason in red with
  **Retry** (same prompt and shape, a new session) and **Dismiss** (the
  placeholder goes; the board is as before). The result replaces the
  placeholder, centred in it, at most 512 px on screen, selected (a board not
  showing opens with it selected). Placeholder changes and the swap are not on
  the undo stack.
- **One write path per board.** The canvas's debounced saves and the tile's
  own edits (placeholders, swapped-in images, agent additions) go through one
  serial chain per board, kept at module scope so it outlives a mount: a tile
  that opens waits for its boards' writes still in flight (a closing tile's
  flush included) before it reads them, and fetches again when any of those
  boards' write revisions moved while it read (bounded). Switching boards
  saves the outgoing canvas's pending drawing first, and a board whose canvas
  is still on screen is never written offscreen (that waits for the next
  pass). When the tile opens, placeholders whose generation no longer exists
  (cancelled or deleted earlier) are removed quietly; an edit drops the canvas's pending save first (it
  predates the edit and already-current elements are read from the canvas),
  so a save flushed by a board switch can never put back a scene without the
  image after its addition was resolved. Cancel and Dismiss are recorded the
  moment they are clicked: a placement already queued checks that record at
  the moment it places and does nothing. If the request to the app fails, the
  record is dropped, the placeholder gets its buttons back, the error is
  shown and the tile looks at the queue again (so a result held back is
  placed); once it succeeds, removing the placeholder is retried until its
  board's canvas is ready (the placeholder reads "Cancelling…" until then). The dialog closes when the board
  changes, so a reference from one board is never sent to another.
- **Three per tile.** A fourth request is refused with a message and starts no
  process; an agent's request waits until a slot frees. Cancel deletes the
  addition (under the lock runs start under) and only then kills the run by
  PID, so a failed delete kills nothing; a late result of a cancelled run is dropped.
  Deleting a board, a Diagram tile or its workstream kills its runs and frees
  their slots (the tile and workstream cases under the same database lock as
  a start, so a run either started before and is killed or finds its row
  gone). At app exit nothing new starts, every reservation and run is
  cancelled, and the workers get up to 2 s to clean up. A freed slot (a
  cancel, or a run whose board is gone) notifies the tile, which then starts
  queued requests on its other boards.
  Runs die with the app, and one still marked running at start becomes failed.
- **Refine a selected image.** With exactly one image selected, the dialog
  offers "Use selected image as reference": its file is written into the run's
  folder and named in the prompt for `input_images`; the result goes right of
  the original on the same row. The original is never changed (append-only,
  as ADR 043).
- **Images remember how they were made**:
  `customData.promptImage = {prompt, sentPrompt, shape, quality, at, sessionId}`.
  Selecting one shows "Prompt image: <prompt>" with **Copy prompt** and
  **Regenerate** (the dialog pre-filled with its prompt, shape and quality).
- **Agents** (`diagram` skill): `diagram.prompt_image board= prompt=@-
  [shape=] [quality=]` queues a generation the tile runs like the UI and returns its
  addition id; `diagram.add_image board= file=` places a PNG or JPEG the agent
  has (a relative path is the caller's), downscaled the same way, to the right
  of the drawing. `diagram.get` lists every addition by kind and state, never
  its pixels. Missing, unreadable or non-image files, unknown boards and empty
  prompts are refused (`BAD_FILE`, `BAD_IMAGE`, `DIAGRAM`, `MISSING_PARAM`).

## Rejected

- **Calling an image API directly, or Microsoft Foundry**: no public endpoint
  for Copilot's image model, and a key or Azure resource to manage.
- **Blocking the canvas while it generates**: a minute is too long.
- **Letting the agent enrich the prompt**: the user gets what they asked for,
  and sees what was sent.
- **Replacing a refined image in place**: automatic changes only append.
- **Passing the reference with `--attachment`**: unverified as an edit input;
  the path in the prompt was probed and works.
- **WebP storage**: smaller, but PNG keeps alpha and is what the tool writes.

## Consequences

- Each image costs a Copilot turn plus the image (AI credits) and about a
  minute; it follows the account's plan and organisation policy.
- A board holds up to about 1–1.5 MB per generated image.
- Generations exist only while the app runs; quitting mid-run leaves a red
  placeholder with Retry.
- An agent's request to a board whose tile is never opened stays pending, and
  `diagram.get` says so.
- The JSONL shapes of a refusal and of a missing tool are assumed; a CLI change
  there shows as `error` or `not_available` rather than a crash.

## Amendment (2026-12-02): images on dark boards in WebKit

On macOS the app runs in WebKit, which leaves the canvas `filter` property
disabled. Excalidraw's dark mode inverts the whole canvas with a CSS filter and
un-inverts each image with `context.filter`, so in WebKit every image on a
board (generated, inserted or pasted) showed inverted (excalidraw#6516).
Chromium, where the e2e suite ran, supports the filter, so the suite didn't see
it.

- **Fix:** `src/diagram/canvas-filter-shim.ts`, installed by
  `excalidraw-loader.ts` before Excalidraw loads. Only when
  `"filter" in CanvasRenderingContext2D.prototype` is false, it adds a `filter`
  property (saved and restored with the context state), and while a filter is
  set, `drawImage` draws a cached, pre-filtered copy of the image. It
  implements `invert`, `hue-rotate`, `saturate`, `grayscale`, `brightness` and
  `contrast` with the Filter Effects matrices. Everything else stays native.
- **Guard:** a `webkit` Playwright project runs `*.webkit.spec.ts` specs.
  `diagram-image-colors.webkit.spec.ts` puts a half-white, half-black image on
  a dark board and checks the rendered pixels stay light and dark (inverted
  before the fix: white rendered at 18, black at 237). A second case checks
  that shapes draw where they are placed. CI installs WebKit for them.
- **Limit:** only images are filtered. A dark-theme PNG export in WebKit,
  where Excalidraw filters the whole export canvas, is not inverted.
- **Rejected: `context-filter-polyfill`.** It was tried first and reverted. It
  proxies every 2D context in the app, copies the whole canvas on each draw
  call and replays a call history that is never cleared, with `restore()`
  treated as a draw. On the board, shapes drew shifted and shrunk while their
  selection boxes stayed put. The history grew the WebView past 3.7 GB, and
  macOS killed it, leaving the app blank after a workstream switch.

## Amendment (2026-12-03): quality

The image tool also takes `quality` (`auto`, `low`, `medium`, `high`). The
dialog shows it as a second row of pills under Shape, Auto selected. Auto
passes nothing, so the tool keeps its own default and the relay prompt is the
same as before. Any other choice adds `Quality: pass quality "<q>".` to the
relay prompt. The choice is stored in the generation's payload (`quality`;
missing on older ones means Auto), kept in the placed image's
`customData.promptImage`, reused by Retry and pre-selected by Regenerate. Agents
pass `quality=` to `diagram.prompt_image`; an unknown value is refused with
`BAD_QUALITY`.
