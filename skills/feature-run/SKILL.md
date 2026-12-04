---
name: feature-run
description: 'Start and drive Workstreams feature runs (ADR 049) from a Copilot session running inside Workstreams: one headless Copilot session runs Grill, Spec · Acceptance · Plan, Implement, Review, Validate and Ship, stopping at the gates the user chose. Uses the `workstreams agent` CLI over a local socket; no MCP, no secrets. Only works inside a Workstreams session tile, gated on $WORKSTREAMS_SOCKET. Trigger phrases - "/feature-run", "start a feature run", "run this feature headless", "approve the run", "what is my feature run waiting for", "stop the feature run".'
---

# Feature runs (agent side)

A **feature run** is the user's feature flow run headless: one Copilot session
runs each stage as a turn — Grill (`grill-me`), Spec · Acceptance · Plan
(`after-grill`), Implement, Review (`adversarial-review`), Validate
(`validate-acceptance`) — then Ship, which is the user's own event prompts. It
stops where the user chose (gates), when its agent asks (`NEEDS INPUT:`), or at
a failure. You can start runs from your workstream and act on them like the
Plan tile does.

## First: are you inside Workstreams?

```sh
[ -n "$WORKSTREAMS_SOCKET" ] && echo inside || echo outside
```

If that prints `outside`, you can't reach runs. Say so.

## Start a run

```sh
echo "Add a CONTRIBUTING.md with a short how-to-test section" | \
  workstreams agent call feature_run.start idea=@- name=contributing where=new_worktree
```

- `name` is branch-safe (lowercase, digits, dashes); left out, it is derived
  from the idea.
- `where`: `new_worktree` (default: branch `feature/<name>` and a child
  workstream "feature: <name>"), `folder` (this workstream's folder) or
  `worktree` (only when your workstream is a worktree).
- `config` (JSON, or `config=@-`) sets anything else, over the defaults:
  `{"gates":{"grill":true,"acceptance":true,"plan":false,"ship":true},
  "agentMayAsk":true,"phone":"every","model":null,"stageModels":{"review":"gpt-6.2-sol"},
  "skip":{"validate":true},"events":[{"id":"push","when":"run:finish","text":"Push the branch."}]}`.
  When values: `after:plan|after:implement|after:review|after:validate`,
  `run:wait`, `run:fail`, `run:finish`, `event:<id>` (after that prompt
  succeeds). A chain cycle, an empty or a duplicate id, or skipping Ship is
  refused.

Ask the user before choosing gates for them: they decide where the run waits.

## Follow it

```sh
workstreams agent call feature_run.list
workstreams agent call feature_run.get id=<run id>
```

`status` is `running`, `waiting` (a gate or a question: `engine.gate`),
`failed` (a failure gate), `stopped` or `done`; `engine.stages` has each
stage's state, and `log` the typed run log.

## Act on it (only when the user asked you to)

```sh
workstreams agent call feature_run.approve id=<id> gate=<gate id>                 # the gate it waits at
echo "Add a test for the empty state" | workstreams agent call feature_run.request_changes id=<id> gate=<gate id> text=@-
echo "Reuse it" | workstreams agent call feature_run.answer id=<id> gate=<gate id> text=@-   # a NEEDS INPUT question
workstreams agent call feature_run.retry_stage id=<id> gate=<gate id>             # at a failure gate
echo "Use the smaller fixture" | workstreams agent call feature_run.resume id=<id> gate=<gate id> text=@-
workstreams agent call feature_run.kill_stage id=<id> execution=<n>              # stops the running stage
workstreams agent call feature_run.stop id=<id>                    # keeps worktree and branch
workstreams agent call feature_run.update_config id=<id> config='{"gates":{"grill":false,"acceptance":true,"plan":false,"ship":false}}'
```

Gate actions (approve, request_changes, answer, retry_stage, resume) require
the gate's id from `feature_run.get` (`engine.gate.id`) as `gate=<id>`: the
call is refused without it, or if the run has moved on to another gate since
you read it. `kill_stage` requires `execution=<engine.execution>` (the turn
you mean). `stop` takes no gate: it stops the run whatever it is doing.

`update_config` only affects stages and event prompts that haven't started;
each change is noted in the run's log. Stopping and killing are destructive:
confirm with the user first.
