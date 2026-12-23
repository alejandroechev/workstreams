---
name: create-pipeline
description: >-
  Create or revise a reusable Workstreams pipeline template
  (~/.workstreams/pipelines/<id>.yaml) from a natural-language description of
  a process: its steps (agent turns), the gates where the user decides, and
  its inputs. Use when the user says "create a pipeline", "make a pipeline
  template", "turn this process into a pipeline", "/create-pipeline", or
  describes a repeatable multi-step agent process they want to run by hand or
  on a schedule.
---

# Create Pipeline

A pipeline template (ADR 064) is a YAML file in `~/.workstreams/pipelines/`
(or `$WORKSTREAMS_PIPELINES_DIR`). Workstreams lists it next to the built-in
templates (One task, Feature) when a Pipeline workstream starts, and runs its
steps one at a time as turns of the workstream's own Copilot session.

## Non-negotiable behaviour

- Write only `~/.workstreams/pipelines/<id>.yaml`. The file name must be the
  template's `id`. Never reuse a built-in id (`one-task`, `feature`).
- Never start or schedule a pipeline unless the user separately asks.
- Always validate the file, and fix every error it reports:

  ```bash
  workstreams pipeline validate ~/.workstreams/pipelines/<id>.yaml
  ```

  It prints `{"ok":true,...}` and exits 0 when the file is valid. Inside a
  Workstreams session, `workstreams agent call pipeline.templates` also lists
  every template with its errors.
- The validator is authoritative; this document is guidance, not a second schema.

## The format

```yaml
id: weekly-digest            # = the file name; lowercase, digits, dashes
name: Weekly digest          # shown in the template list
description: Summarise the week's PRs and post the result.   # optional
inputs:                      # what the Start dialog asks for
  - id: repos
    label: Repositories
    main: true               # the Start dialog's goal (or a brief) fills it
    multiline: true          # optional
steps:
  - id: gather
    type: prompt
    label: Gather
    prompt: "List the PRs merged this week in {{inputs.repos}}."
    model: claude-sonnet-5.5 # optional; else the run's model
    may_ask: false           # optional: the agent decides instead of asking
    retries: 1               # optional, 0-3 (default 1)
    produces: ["{{dir}}prs.md"]    # optional: files this step writes
  - id: review
    type: gate
    label: Check the list
    text: "Approve to write the digest, or ask for changes."
  - id: write
    type: prompt
    label: Write the digest
    skill: companion-reply   # optional: a skill the prompt uses
    requires: ["{{dir}}prs.md"]    # optional: refused without these files
    prompt: "Write a digest from {{dir}}prs.md and send it to my phone."
events:                      # optional "after X, do Y" turns
  - id: push
    when: run:finish         # after:<prompt step id> | run:wait | run:fail | run:finish | event:<event id>
    text: "Push the branch."
```

- **Step types:** `prompt` (an agent turn) or `gate` (the run waits for the
  user to approve, or to ask for changes, which re-runs the step before it).
  There are no branches, conditions, loops or shell steps.
- **Prompt fields:** `prompt` (required), `unattended` (the prompt used when
  the gate right after the step is switched off), `skill`, `model`, `may_ask`,
  `retries`, `fail_marker` (a reply starting with it fails the step, e.g.
  `REVIEW FAILED:`), `requires`, `produces`, `optional`, `skip`.
- **Gate fields:** `text` (required), `review` (`grill`, `acceptance`, `plan`
  or `changes`: what the Plan tile opens), `optional`, `skip`.
- `optional: false` means the step can't be switched off; `skip: true` means
  it is off unless the user turns it on.
- **Placeholders:** `{{inputs.<id>}}`, `{{name}}` (a slug from the main
  input), `{{dir}}` (`files/features/<name>/` in the session folder) and
  `{{implementer}}` (the model of the step that wrote the code).

## Workflow

1. Ask only what you can't infer: what each step does, where the user wants
   to decide (gates), and what the run needs as input.
2. Keep steps few and single-purpose; put the decision points in gates.
3. Write the file, validate it, fix, validate again.
4. Tell the user the template's name, its steps and gates, and that it is in
   the Start dialog's Pipeline list (or "Change" in a Pipeline workstream).
