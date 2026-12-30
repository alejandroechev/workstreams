---
id: "063"
status: Accepted
date: 2026-12-22
---

# ADR 063: Topics, and starting a workstream from another

## Status

Accepted (2026-12-22). Supersedes the lanes of [ADR 027](027-work-lanes.md); its
filters, sorting and guarded unarchiving stay. Builds the *Handoff* follow-up of
[ADR 026](026-agent-driven-workstreams.md).

## Context

The things you care about are bigger than a workstream: a trip was five of them,
each with its own context, and what one learned stayed in its session. Lanes
grouped them by name only. Of 148 workstreams, 52 of the 55 active ones had one
Copilot session, so a workstream already behaved like a thread of work.

There was also no good way to branch off. "Fork to new worktree" opened the
*same* session in a second place, and the CLI's `/fork` takes over the terminal.

## Decision

### A topic holds workstreams and what they learned

- Every workstream is in exactly one topic. A one-off is a topic with one
  workstream. *(Amended: the sidebar used to show a one-off as a single row;
  it now always shows the topic's header with its workstream under it, so every
  topic looks and behaves the same.)*
- **The database guarantees it.** Around ten places insert workstreams, and one
  that forgot would make a row vanish. Triggers in `topics.rs` give each new
  workstream its topic, archive a topic with an empty log along with its last
  workstream, and remove one that is emptied. *(Amended by
  [ADR 065](065-sidebar-lists-live-work-only.md): a topic is archived with its
  last active workstream even when its log has entries, and archived topics
  leave every list.)* The sidebar still shows a
  workstream whose topic it can't find.
- **Lanes became tags.** A topic can have several; the list is flat and tags
  filter it, because folders would show a topic with two tags twice.
- In the app and on the phone the words are Topic, Workstream and Tag. Agent
  commands keep `ws.*` and gain `topic.*`. `ws.lane` and `ws.lanes` are gone.

### The log is append-only, and enforced

`topic_log` rows are numbered per topic. Triggers refuse every update, delete
and replacement except one: erasing an entry's text, for a secret that got in. Only the app can
do that, and it then rewrites the database (`VACUUM`) and empties the write-ahead
log. `secure_delete` wasn't enough: SQLite left the text behind when it moved
rows between pages, and a Finish proposal had held a copy. A flag makes the next
start finish it if the app closes first. Backups made earlier keep it.

An entry can name the one it replaces, and new workstreams get only the *current*
ones. Agents write only when asked, or through what you keep when finishing: every later agent
reads the log, so its quality matters more than its size.

**A finished workstream leaves one entry: a brief, or nothing** *(changed
2026-12-30)*. Finish used to propose separate facts to tick one by one. Nobody
read them all, and a few workstreams filled the log. Now its agent writes at most
250 words, with a line on what was achieved first and its links last, kept whole
or not at all. A topic can keep them without asking (`topics.auto_remember`); it
then deletes the worktree only when nothing in it would be lost.

A new agent gets the newest entries whole up to 2,000 words, then one line each
for the next 20 and the command to read them, so its first message stays small
however many workstreams were finished.

### One way to start a workstream

`handoff.rs` serves the dialog, the one box *(since removed from the sidebar:
the `+` and its Start dialog are enough; since 2026-12-30 each topic's header
has a `+` too, which opens the dialog with that topic chosen)* and
`ws.branch_off` in three steps:
*plan* (database locked), *make* the folder, worktree or copy (unlocked, since it
takes seconds), *record* (locked). A failure undoes what was made, except a
worktree something was changed in meanwhile: it is kept, and you are told.

- **Where it works:** the parent's repo gets a new worktree from the parent's
  commit; another repo is used as it is; without one it gets its own folder.
- **First messages are stored** in `start_prompts` and handed over once by
  whatever starts the session's process. A row goes only when the message is in
  the session's history, so closing the app or a CLI that ends early doesn't
  lose it. The app chooses the new session's id (`--session-id`) and links it to
  the tile before launching: finding it afterwards by process or folder left a
  gap in which a restart sent the goal twice. The topic's log is filled in at that moment, so an entry erased while a
  message waits never reaches the agent.
- **A brief is written by the parent's agent.** The app asks it (`agent_asks`),
  only between turns and never into a message you are typing (keystrokes made
  while it types are held back and follow). The turns are the session's own: the
  CLI writes background agents' events into the same history, marked with an
  `agentId`, and those are left out, here, in where a full fork ends and in
  what `ws.parent` reads (added 2026-12-28; until then a brief waited for every
  background agent to end). The session poller tells them apart too *(added
  2026-12-30)*: the sidebar shows a ring, not the working dot, while only a
  background agent is at work, and the bell waits for it. While a brief waits,
  its row says why. The agent
  starts the workstream itself with `ws.branch_off`. Starting without a brief
  claims the same request, so a late brief finds nothing to start. A brief well
  over 400 words is sent back. On start, `recover` sends again what wasn't surely
  typed, and fails what a closed app left
  half-way, so it can be tried again.
- **Pipeline and Pairing agents are asked in a turn of their own** *(added
  2026-12-29; until then only a Conversation's agent was found, and Finish
  opened an empty form for the others without saying why)*. They have no
  terminal to type into, so `agent_turn.rs` runs one headless turn on the
  workstream's session, as a pipeline step does, and the mode stays as it is.
  Meanwhile the session is *held*: a pipeline step, a pairing message or a mode
  switch can't put a second process on it, and Pair Pilot's own is released
  first. The turn may run only the `workstreams` command, whatever the
  configured one allows: nobody watches it, and a review's session holds the
  PR's text ([ADR 069](069-pair-pilot-pr-review.md)). A turn that ends without an answer fails its request with the reason;
  a Finish can then be tried again or written by hand. Archiving stops the
  turn, and a request cut off by closing the app is asked again.
- **A pipeline step can start one by itself**, when its prompt says so. A step
  runs without a tile, so its workstream's own session counts as the parent's
  *(fixed 2026-12-30: the child couldn't read the conversation it came from, and
  a full fork was refused)*.
- **Parent and child lead to each other**, in the workstream's menu, on the topic
  page and in `ws.get`.
- **The child can read its parent's conversation** with `ws.parent`, read-only,
  so a short brief is safe.

### A full fork copies the saved session

The CLI has no command for it, so `session_fork.rs` copies the session's folder
under a new id. A spike and `tests/topics_smoke.rs` (real CLI, up to 612 MB, a
parent in the middle of a turn) settled the rules:

- History is cut after the last *finished* turn. `assistant.turn_end` alone isn't
  that: a turn has one per model call.
- The new id and folder go in the first event. Live schedules are cancelled and
  autopilot turned off by appended events, or both copies would act on them.
- Links inside the session point into the copy, and linked files elsewhere are
  copied, so writing through one never reaches the parent.
- Todos go through SQLite's backup, as the database may be in use. Goals, locks
  and running commands stay behind.
- **The format isn't documented**, so every copy is checked: unless the CLI
  starts and resumes it, the copy, worktree and workstream are removed, and you are offered
  a brief. Run the smoke test after a CLI update.

### Migration

On first start the database is copied to `workstreams.db.before-topics`, then in
one transaction every workstream gets its own topic with its lane as a tag.
`work_lanes` and `lane_id` stay, unused, so going back is possible.

### The phone

The companion document gains `laptop.topics` and `topicId`, optional at schema 2.
Tags are still published as `lanes`, and each workstream carries its topic's
first one, so a phone app from before topics keeps working.

## Consequences

- An agent started from another repo's topic works in that checkout directly,
  which can collide with someone already there. Choose a worktree in the dialog.
- `ws.branch_off` can create a topic, which ADR 027 kept for people. The `ws`
  skill limits it to when you ask.
- A pipeline step due while its agent answers a request is skipped, or pauses
  its run, as when another tile has the session.
- Topics can't be nested, and there is no "what needs you" screen yet.

## Alternatives considered

- **Lanes with notes.** A lane is broad ("Personal"); notes there would reach
  workstreams they have nothing to do with.
- **Notes as a Markdown file.** Easy for agents, but two could overwrite each
  other, and one in a public repo could be published by accident.
- **A copy of the conversation as the default.** It starts with the parent's
  context already used up, much of it about something else.
- **A separate agent writing the brief** from the saved history. It would have to
  rediscover what mattered.
