---
name: pipeline
description: 'Drive Workstreams pipelines and modes (ADR 064) from a Copilot session running inside Workstreams: choose a workstream''s pipeline (One task, Feature, a monitor of an ADO pipeline, a repo''s PRs or the sync server, or a template file), run it now, on a schedule or on events, act on its gates and questions, and switch a workstream between Conversation, Pairing and Pipeline on its one Copilot session. Uses the `workstreams agent` CLI over a local socket; no MCP, no secrets. Only works inside a Workstreams session tile, gated on $WORKSTREAMS_SOCKET. Trigger phrases - "/pipeline", "run this as a pipeline", "run it in the background", "schedule this", "approve the pipeline", "watch this ADO pipeline", "monitor this repo''s PRs", "mute votes in that monitor", "what is my pipeline waiting for", "switch it to pairing", "stop the pipeline".'
---

# Pipelines and modes (agent side)

A workstream works in one of three **modes**, all on the same Copilot session:
**Conversation** (the Copilot CLI), **Pairing** (Pair Pilot) and **Pipeline**
(a template's steps run one at a time as headless turns, stopping at gates
where the user decides). A pipeline replaces the old feature runs and Periodic
sessions: the built-in templates are `one-task` (one prompt in the background,
its answer to the Inbox and the phone) and `feature` (Grill, Spec · Acceptance,
Plan, Implement, Review, Validate, then Before ship). Template files live in
`~/.workstreams/pipelines/` (the `create-pipeline` skill writes them).

## First: are you inside Workstreams?

```sh
[ -n "$WORKSTREAMS_SOCKET" ] && echo inside || echo outside
```

If that prints `outside`, you can't reach pipelines. Say so.

## Start one

A pipeline runs on its workstream's own session, so **not on yours while you
are using it**: start a new Pipeline workstream with `ws.branch_off`, or act on
another workstream you created.

```sh
# A new workstream that runs a One task in the background:
workstreams agent call ws.branch_off goal="Summarise this week's merged PRs" work_mode=pipeline brief=@- <<'END_OF_BRIEF'
The repos are app and kaksin; the user wants a short list per repo.
END_OF_BRIEF

# The Feature template, waiting for the user to press Run:
workstreams agent call ws.branch_off goal="Dark mode" work_mode=pipeline template=feature when=manual brief=@- <<'END_OF_BRIEF'
…
END_OF_BRIEF

# On an existing Pipeline workstream (an id or name):
echo "Summarise the week's merged PRs" | workstreams agent call pipeline.start workstream=Digest input=@- frequency=daily:09:00
```

- `template` defaults to `one-task`; `input` is its main input (the prompt,
  the idea), and with `ws.branch_off` the goal and brief fill it.
- `when`: `now` (default), `manual` (waits for `pipeline.run_now`),
  `schedule` (with `frequency=`) or `event` (any template, below). Frequencies: `every:30m`, `hourly`,
  `every:2h`, `daily:09:00`, `weekly:mon:09:00`; never more often than every
  5 minutes, and a time missed while the app was closed is not caught up.
- `start_at=<step id>` skips the steps before it (for example `plan` when the
  grill and spec already exist in the session's files).
- `config` (JSON, or `config=@-`) sets the rest: `{"skip":{"plan-gate":false},
  "stepModels":{"review":"gpt-6.2-sol"},"agentMayAsk":true,"phone":"every",
  "events":[{"id":"push","when":"run:finish","text":"Push the branch."}]}`.
  `when` values: `after:<prompt step id>`, `run:wait`, `run:fail`,
  `run:finish`, `event:<id>`.

Ask the user before choosing gates for them: they decide where it waits.

## Run any template on an event

```sh
# Each batch of comments, votes, gates and closures on the user's PRs in a repository (its id or name):
workstreams agent call ws.branch_off goal="Draft a reply to each comment" work_mode=pipeline event=pr_event subject=app brief='…'
# Each batch of failed runs of an Azure DevOps pipeline, on its default branch:
workstreams agent call pipeline.start workstream=Digest input="Find which commit broke it" event=ado_run_failed subject="https://dev.azure.com/<org>/<project>/_build?definitionId=<n>"
workstreams agent call pipeline.update_config workstream=Digest event=pr_event subject=app   # watch something else
workstreams agent call pipeline.update_config workstream=Digest when=manual                  # stop watching
```

- `event=` implies `when=event`. The input (or goal) is the task of every run;
  the app adds the events' details to the first step, as outside data.
- `pipeline.start` on the same template keeps what it watches unless you pass
  another `event=` or `when=`.
- The monitor templates below have their own event: set their inputs instead.
  `sync_problem` works only with `sync-server`, which has the monitor key.
- The run's result tells the user; its events aren't listed in the Inbox. Limits
  and pausing work as below; mutes are for monitors.

## Monitor threads (run on events)

The templates `ado-pipeline-watch` (inputs `pipeline` = the pipeline's link,
`branches` default|all, `mode` failures|failure_report, `schedule` = a
failure report's `4h` | `2d@09:00` | `weekly:mon,thu@09:00`, `triage` on|off),
`pr-reviews` (`repository` = a repository's project id) and `sync-server`
(`key` = the monitor key) run **on events** from the app's native sources
(`when=event`, their default). Starting one moves the workstream to its topic
(ADO pipelines, PR reviews, Sync server).

```sh
# A new one: ws.branch_off work_mode=pipeline template=pr-reviews inputs='…' brief='…'. On a Pipeline workstream you have:
workstreams agent call pipeline.start workstream="App PRs" template=pr-reviews inputs='{"repository":"<project id>"}'
# Then one setting at a time (limits, mutes, thresholds, inputs, stepNotify, phone); null lifts a mute or resets a setting:
workstreams agent call pipeline.update_config workstream="App PRs" config='{"limits":{"cap24h":5},"mutes":{"vote":253402300799999}}'
workstreams agent call pipeline.update_config workstream="App PRs" config='{"mutes":{"vote":null}}'
workstreams agent call pipeline.update_config workstream="App PRs" when=manual   # its event trigger off (when=event: on)
workstreams agent call pipeline.schedule workstream="App PRs" paused=true     # pause its events
workstreams agent call pipeline.get workstream="App PRs"                      # template, trigger, inputs, limits, mutes, thresholds, notify, phone, paused, events
workstreams agent call pipeline.list                                          # threads: every monitor, never-run ones too
workstreams agent call pipeline.event source=pr_event subject=<project id> title="A comment on PR 9" key=pr-9:c1 payload='{"detail":"One nit."}'
```

- What one check finds runs once, as one batch. Events arriving during a run,
  or while the thread is in another mode, wait and run as one batch; a key the
  thread has seen is ignored. Starting a thread again with `pipeline.start` on
  its own template changes what you give and keeps the rest, a pause included;
  another template starts from its own defaults.
- Pointed at another pipeline or repository, a thread skips the events that
  still waited from the old one; `pipeline.get` lists them with the reason.
- What happens while a thread is paused, archived or has its trigger off is not
  delivered when it watches again, from the moment you resume it. In another
  mode it keeps watching, and its events wait.
- Settings that leave no step to run (`triage=on` with `"skip":{"triage":true}`)
  are refused with what to change. A change made during a run leaves that run
  its template, inputs, trigger and events.
- Turning `triage` off puts what still waits for it in the Inbox, once.
- `pipeline.get`'s `lastError` starting with `Not checked:` says why a thread's
  pipeline isn't polled; `inbox.list`'s `problems` names a source that isn't
  working.
- After the app was closed nothing is caught up, except a failure report whose
  time passed (once, at most the larger of 7 days and its period).
- `config.limits`: `cap24h` (event-triggered runs in 24 hours; an event over
  it is skipped with the reason), `timeoutMinutes` (a step running longer is
  stopped), `keepRuns` (past runs kept). Defaults 10, 60, 10.
- `config.stepNotify`: `{"triage":{"when":"marker","marker":"ISSUE:","quiet":"NO_ISSUE:"}}`
  — `always`, `never`, or when the answer starts with the marker (with a quiet
  marker set, an answer with neither notifies too). A run whose steps notify
  nothing ends quietly.
- `config.mutes`: `{"doc_size": <until, ms since the epoch>}` — an event
  whose `payload.kind` is the key, or under it part by part (`doc_size`
  covers `doc_size:abc`), isn't delivered to that thread. A PR reviews
  thread's keys are `assigned`, `comment`, `vote`, `policy`, `closed`, or
  `kind:subject[:outcome]` (`policy:CI:approved`, `vote:Ana:10`); its mutes
  last until lifted (`253402300799999`), and `inbox.mute id=<notification>`
  (Stop tracking) adds one. The Sync server thread's mutes are also set with
  `sync.mute kind=<kind> hours=24`; its `config.thresholds` (e.g.
  `{"cpuPercent":90}`) replace the rules' defaults.
- A PR reviews thread (`inputs`: `repository` = project id, `watch` =
  `both` | `reviewer` | `author`) is what makes the app poll that repo's pull
  requests; its events land in the Inbox's Pull requests section and its
  Notify step tells the phone only once its `config.phone` is turned on
  (the template's default is `none`, as PR events never went to the phone).
  Pausing it stops the polling.
- An ADO pipeline watch thread (`inputs` above) is what makes the app poll
  that pipeline (once, app-wide, whatever its threads). In `failures` mode
  each poll's failed runs on its branches are one batch; in `failure_report`
  mode one report of the failures since the last one (with their failing
  steps) arrives at each slot of its `schedule`. With `triage=on` its triage
  step reads the logs in the thread's one session and its own worktree of
  the repository it works in (made at the first triage, brought to the
  default branch's tip before each; with local changes it says so and works
  on it as it is), and posts an Inbox triage entry (Fix in a new workstream,
  Open thread) only when its answer starts with `ISSUE:` or it can't tell;
  `NO_ISSUE:` leaves no trace. With `triage=off` the Inbox's Pipelines
  section keeps the runs or the report, and its Notify step tells only the
  phone. Its limits are the thread's `config.limits`; pausing it stops the
  polling.
- A `secret` input (the Sync server's `key`) reads `••••••` in the output;
  passing that value back keeps the saved key.
- `pipeline.event` sources: `sync_problem` (subject `server`), `pr_event`
  (subject: the repository's project id; a PR reviews thread's Notify step
  only tells the phone, since the Inbox lists what the PR poller records),
  `ado_run_failed` (subject: the pipeline's link or `org/project/definitionId`;
  `payload.runId`, `runNumber`, `branch`, `url` make a triage entry's report).

## Follow it

```sh
workstreams agent help pipeline                          # the commands and their parameters
workstreams agent call pipeline.templates
workstreams agent call pipeline.list
workstreams agent call pipeline.get workstream=Digest     # its settings, schedule and current run
workstreams agent call pipeline.get id=<run id>           # one run: steps, gate, log
```

`status` is `running`, `waiting` (a gate or a question: `engine.gate`),
`failed` (a failure gate), `stopped` or `done`; `headline` reads like the
sidebar ("Step 3/10: Spec · Acceptance", "Waiting for you", "Paused").

## Act on it (only when the user asked you to)

```sh
workstreams agent call pipeline.approve id=<id> gate=<gate id>
echo "Add a test for the empty state" | workstreams agent call pipeline.request_changes id=<id> gate=<gate id> text=@-
echo "Reuse it" | workstreams agent call pipeline.answer id=<id> gate=<gate id> text=@-
workstreams agent call pipeline.retry id=<id> gate=<gate id>
echo "Use the smaller fixture" | workstreams agent call pipeline.resume id=<id> gate=<gate id> text=@-
workstreams agent call pipeline.continue id=<id>          # paused because its session was open elsewhere
workstreams agent call pipeline.run_now workstream=Digest
workstreams agent call pipeline.schedule workstream=Digest frequency=every:2h
workstreams agent call pipeline.schedule workstream=Digest paused=true
workstreams agent call pipeline.update_config id=<id> config='{"phone":"finish"}'          # this run only
workstreams agent call pipeline.update_config workstream=Digest config='{"phone":"finish"}' # its saved settings and current run
workstreams agent call pipeline.kill_step id=<id> execution=<n>
workstreams agent call pipeline.stop id=<id>
```

Gate actions need the gate's id from `pipeline.get` (`engine.gate.id`) as
`gate=<id>`: refused without it, or when the run moved on since you read it.
Stopping and killing are destructive: confirm with the user first.

## Switch modes

```sh
workstreams agent call ws.mode workstream=Digest mode=conversation
```

Modes: `conversation`, `pairing`, `pipeline`. The session (and its history)
stays; the agent's next turn opens with a note naming the mode. Refused while
the agent or a pipeline step is mid-turn (`SWITCH_BUSY`), and for your own
workstream (`SWITCH_SELF`): ask the user to use the mode control on its tile.
Leaving Pipeline pauses the run; coming back goes on at the next step.
