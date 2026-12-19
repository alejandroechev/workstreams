---
id: "060"
status: Accepted
date: 2026-12-18
---

# ADR 060: Pair Pilot's show_file tool

## Status

Accepted (2026-12-18), at the user's request ("a tool for the agent to
navigate to a particular file"), in both Workstreams and the standalone
Kaksin (formerly Pairspective). Amends ADR 051's tool set and ADR 054's target outline.

## Context

The agent could only bring a file into the navigator's editor by editing it.
To point at existing code ("this is where the score is kept") it had to
describe it in words, and the navigator had to find it.

## Decision

- **A seventh custom tool, `show_file {path, start_line?, end_line?,
  explanation?}`.** At a live moment the editor opens the file (its content
  on disk) and outlines the lines, with the same one-box outline and smooth
  camera move as an edit's target; then the explanation is spoken. It never
  edits and starts no chapter.
- **Lines**: 1-based, clamped to the file; `end_line` defaults to
  `start_line`, a reversed range is swapped; without lines the file shows
  with no outline. Errors: empty path, outside the workspace, a folder, a
  missing file.
- **On the timeline**: an `editor_focus` event becomes a `focus` input after
  the file's `open`. `focusAt(t)` is the outline until the agent's next
  editor step, edit, command, tool or question, so a replay shows it again.
  The player shows one "Showed `path` · lines A–B" tool marker (not an edit
  marker), and the Tools pane lists the call.
- **Follow file** is respected like any of the agent's file switches: with it
  off, the navigator's own file stays and no outline shows.
- The prompt asks the agent to use `show_file` to point at existing code
  while explaining it.

## Consequences

- Walkthroughs and "where is X?" answers are visual and rewindable.
- An outline can linger while the agent thinks after showing; it ends with
  its next step.
