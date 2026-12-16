---
id: "059"
status: Accepted
date: 2026-12-16
---

# ADR 059: Pair Pilot's delete_file tool

## Status

Accepted (2026-12-16), at the user's request (option 1 of: a dedicated tool,
or `rm` allowed in `run_command`). Amends ADR 051, where only the navigator
could delete files.

## Context

The agent asked the navigator to delete files it no longer needed ("Could
you remove the unused opponent.mjs, package.json, package-lock.json and
node_modules?"). It could create and change files, but not delete them:
`rm` is refused by `run_command`'s guard and the built-in edit tool's delete
was refused too.

## Decision

- **A sixth custom tool, `delete_file {path, explanation, title?}`**, deletes
  a file, or a folder with everything in it, inside the workspace — never the
  workspace itself or `.git`.
- **Native, symlink-safe** (`pair_delete_path`): it walks from the root's
  descriptor like every workspace operation (ADR 055's symlink review); a
  symlink on the path is refused, one inside a deleted folder is removed as a
  link and never followed. It returns the files it removed with their text
  (at most 200, each up to 256 KB; dependency and build folders are deleted
  but not listed) and the total count.
- **Paced like an edit**: the explanation is spoken; at a live moment the file
  opens under a "Deleted `path`" chapter card (mode `delete`) for the pause
  between edits; then it is deleted, at a live moment (paused, rewound or
  driving, it waits). The card shows at least 300 ms (÷ the player's speed)
  even with no pause between edits, so a rewind to the step still shows the
  file. A folder goes file by file — each listed file under its own card,
  then deleted — and then the folder with the rest (one step for the folder
  when none is listed, e.g. `node_modules`).
- **On the timeline**: a new editor event, `removed`, makes the file absent
  from then on; rewinding to the step's start shows it as it was. The Changes
  pane lists it with its removed lines.
- The built-in edit tool's delete request goes through the same path; `rm` and
  `git rm` stay refused by `run_command`, whose refusal now points to
  `delete_file`. The prompt says to delete with `delete_file`, never asking
  the navigator.

## Consequences

- The agent cleans up after itself, visibly and rewindably.
- A deleted file's content is only shown when it was text and not too large.
