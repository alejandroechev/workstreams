---
id: "069"
status: Accepted
date: 2026-12-29
---

# ADR 069: Pairing's Review mode — a narrated tour of a PR, with a code review beside it

## Status

Accepted (2026-12-29), built from the `pairing-review` grill. Extends
[ADR 051](051-pair-pilot.md), [ADR 052](052-pair-pilot-v2.md) and
[ADR 054](054-pair-pilot-feedback-round-1.md). In a review there is no wheel
([ADR 055](055-pair-pilot-take-the-wheel.md)), no opened tool set
([ADR 057](057-pair-pilot-opened-tool-set.md)) and no design boards
([ADR 062](062-pair-pilot-design-boards.md)).

## Context

Reviewing a large PR means reading its files in alphabetical order without
knowing why they changed. Pair Pilot already plays, explains, rewinds and takes
questions, but its agent writes the code it types. A narrator that retypes a
diff could change it, and nobody would notice.

## Decision

- **The app plays git's diff; the agent only names changes.** `pr_review.rs`
  reads both versions of every changed file from git. `ChangeSet` (TypeScript)
  splits them into changes with ids (`f3.2`). The narrator's `show_changes`
  takes ids, a title and an explanation, never code. The player's file is
  always the PR's "before" with the shown changes applied, so showing them all
  gives git's "after" exactly. The "before" exists only there, and nothing is
  written to disk.
- **The PR's own line numbers.** The diff goes from the merge base to the PR's
  commit, as both sites show it. Azure DevOps' `refs/pull/<id>/merge` gives
  both sides in one fetch. When it is missing (conflicts) or out of date, and
  on GitHub, the PR's side and its target are fetched by name. The fetched refs
  are ours and deleted again. The worktree is detached at the PR's commit.
- **Key or routine.** The agent marks each step. Key changes are typed; routine
  ones appear at once. The app overrides the mark for generated files: known
  lockfiles, generated names, `linguist-generated` in `.gitattributes`, or a
  "generated" note in the first five lines.
- **Read-only by construction.** A review session has `view`, `glob`, `grep`
  and its own tools. No shell, edits, web, MCP or sub-agents. `git_history`
  builds git's arguments itself. `run_command` shows the exact command and runs
  only from the Run button: the PR's text could ask for anything.
- **An interruption leaves the change as far as it was typed**, marked
  unfinished and not counted as shown. The agent answers, then calls
  `show_changes` for it again, and the app types the rest from there, so a
  rewind has all of it. A Stop takes back what that call typed. *(Changed
  2026-12-29: it used to put the rest on screen at once, which skipped the part
  you had interrupted to ask about.)*
- **The background review is its own SDK session** (`pr_review_run.rs`), not a
  headless `copilot -p`. It follows the `focused-code-review` skill's text with
  two agents defined by the app: one GPT, one Claude, maximum effort, and each
  model required (no silent fallback). Its permission handler allows reads and
  reading git commands only.
- **Findings have a shape.** The session reports them through a
  `report_findings` tool. The app checks every field and returns what is wrong,
  so the agent corrects it.
- **Findings are held back in Rust.** They live in `pr_reviews`. Reading them is
  refused until the tour ended; the status says running, ready or failed, never
  how many. A run that ends after the tour posts an Inbox message.
- **Each finding needs a decision.** The narrator gives its own verdict first.
  `show_finding` waits for Comment or Dismiss, and `finish_findings` is refused
  while one is undecided, so a doubted finding can't be dropped silently.
- **You approve text, not intent.** What the comment box shows is what is
  posted. Editing it clears the approval. Only the tile's Post button posts;
  no agent tool or CLI command can. A comment that was being posted when the
  app closed is never retried by itself.
- **Lines outside the diff.** Azure DevOps takes them; the thread is tied to
  the reviewed iteration when it can be. GitHub refuses them, so the comment
  goes on the file (or the PR), and the text you approve says which line.

## Alternatives considered

- **The agent retypes the diff with `type_code`.** Not exact, and slow.
- **Check out the "before" in the worktree.** Then the agent's reads and the
  tests would see the wrong version.
- **A headless run for the background review** (`periodic_runner.rs`). It uses
  the workspace's command, often with `--yolo`, and gives its findings as prose.
- **Merge findings by line in the app.** Two reviewers rarely name the same
  lines for one problem; the coordinating session joins them.

## Consequences

- A review of new commits is a new review.
- The two reviewer models are named in `review/start.ts` and `pr_review.rs`.
  When one is retired, reviews fail with its name until both are updated.
- Comments use your `az` and `gh` logins.
- Local changes can use the same player later: it only needs two versions of
  each file.
