---
id: "057"
status: Accepted
date: 2026-12-16
---

# ADR 057: Pair Pilot's opened tool set — web, MCP, sub-agents, built-in edits and a mirrored shell

## Status

Accepted (2026-12-16), at the user's request (options 1, 2 and 4). Amends
ADR 051, which restricted the agent to five paced custom tools plus the
read-only built-ins (`view`, `glob`, `grep`), and extends ADR 052's live gate
to every built-in tool. The invariant stays: **everything the agent does is
visible and replayable on the timeline**, and nothing runs while the player
is behind live or the navigator has the wheel (ADR 055).

## Context

ADR 051 kept the agent to tools the tile could show: typed edits, a
run_command it launched itself, spoken text. That made the agent weaker than
a plain Copilot session — no web, no MCP servers, no sub-agents — and models
reach for the built-in `edit`/`create` and `bash` anyway, which had to be
refused.

## Decision

The session's `available_tools` now also has the built-ins `web_fetch`,
`web_search`, `bash` (and `read/write/stop/list_bash`), `powershell` (and
its companions), `task`, `read_agent`, `write_agent`, `list_agents`, `edit`,
`create` and `apply_patch`, plus every MCP server tool (`mcp:*`).

### One gate for every built-in tool

Every permission request the SDK raises is relayed to the tile's gate with
what the tile needs (`gate_request`): a read's path, a URL, an MCP server and
tool, a shell command with its `possiblePaths`, or a write with the file's
complete new content (`newFileContents`, else the after side of `fileEdits`;
deletes and moves are flagged). The tile answers at a live moment, in one
synchronous step with its check (ADR 052): reads, URLs and MCP tools are
"approved" (counted by tool call until the engine says they ended, so a
handover waits for them, ADR 055); while rewound, paused behind live or
driving, the request waits. Our own custom tools are still approved by the
engine and gated in the tile; memory, hooks and anything unknown are refused.

### 1 · Web, MCP and sub-agents

Approved only at live. Each is a timeline step (`tool` / `tool_end` events,
from `tool.execution_start` / `tool.execution_complete`) with its arguments
(JSON, 500 chars) and result (2,000 chars): a tick on the timeline, a chip
under the subtitles, the call and result in the Tools pane, and — replayed —
the step's arguments and result. The thinking card names the wait:
"Searching the web…", "Fetching <url>…", "Calling <server>/<tool>…",
"Running a sub-agent…".

### 2 · Built-in edits are typed

A built-in write is never the SDK's. The tile applies it through exactly
the path of `type_code` (overwrite): only what differs is typed, it is
marked, it is a chapter on the timeline, it rewinds, it saves through the
same conditional commit with the same path safety (workspace confinement;
the native writer's symlink checks). The SDK's write is then **denied** with
the outcome: "Applied in the navigator's shared editor (typed live). The file
now contains your change; do not retry." — or why not (outside the
workspace, a delete or move — not allowed —, an interruption with the
navigator's words, an error). The system prompt still prefers
`type_code`/`replace_code` and explains that the built-ins are typed too.

### 3 · A real, mirrored shell

`bash` (and PowerShell) run in the SDK, approved only at live. Before
approving, the tile reads the files in the request's `possiblePaths` (inside
the workspace) and takes a workspace snapshot. Approval shows the command in
the terminal pane (`term_start`), and its `tool.shell_output` streams into
it and onto the timeline; it holds the player — a rewind waits — until the
engine reports its end (or the turn ends). Then each file it changed is its
own step: a chapter "Changed by `<command>`" with the file before and after
(no typing), marked and replayable; files it changed outside `possiblePaths`
are named in a warning, as for run_command. Stop aborts it through the
session. `run_command` stays, preferred.

### The CLI

`pair.status` reports the latest `steps`: tool steps (tool, text, done,
success, result) and commands (shell or run_command: text, done, success,
code).

## Consequences

- The agent can research, use the user's MCP servers and delegate, and its
  habitual `edit`/`bash` calls work instead of failing.
- A sub-agent's own tool calls are not shown step by step (the SDK marks
  them as a sub-agent's); its permission requests still pass the gate, so
  its writes are typed and its shell commands mirrored.
- A shell command's file changes are shown after the fact, not typed.
- Web and MCP results are truncated on the timeline; the agent gets them in
  full.
