import { describe, expect, it } from "vitest";
import {
  advance,
  answerQuestion,
  approveGate,
  beginStep,
  completeStep,
  newEngine,
  pause,
  pendingCheck,
  requestChanges,
  requiresGuard,
  resolveCheck,
  resume,
  retryStep,
  runHeadline,
  runningRequires,
  stopRun,
  type EngineState,
  type Effect,
  type StepOutcome,
} from "../pipeline-engine";
import { builtinTemplate, defaultConfig, type PipelineConfig } from "../pipelines";

const feature = (over: Partial<PipelineConfig> = {}) => ({ ...defaultConfig(builtinTemplate("feature")!, { idea: "Add a --version flag" }), ...over });
const oneTask = () => defaultConfig(builtinTemplate("one-task")!, { prompt: "Summarise this week's PRs" });

/** Drives a run: advances, starts the next turn and ends it with `answer`, until it stops at a gate or finishes. */
function drive(config: PipelineConfig, state: EngineState, answers: (step: string) => StepOutcome = () => ({ status: "ok", answer: "Done." })) {
  const effects: Effect[] = [];
  const turns: string[] = [];
  let current = state;
  for (let i = 0; i < 50; i++) {
    const moved = advance(current, config);
    effects.push(...moved.effects);
    current = moved.state;
    const check = pendingCheck(current, config);
    if (check) {
      const resolved = resolveCheck(current, config, []);
      effects.push(...resolved.effects);
      current = resolved.state;
      continue;
    }
    const begun = beginStep(current, config);
    if (!begun) break;
    turns.push(begun.spawn.eventId ? `event:${begun.spawn.eventId}` : begun.spawn.step);
    const done = completeStep(begun.state, config, answers(begun.spawn.step));
    effects.push(...done.effects);
    current = done.state;
  }
  return { state: current, effects, turns };
}

describe("the Feature template", () => {
  it("runs every step in order, waiting at each gate that is on", () => {
    const config = feature();
    let run = drive(config, newEngine(config).state);
    expect(run.turns).toEqual(["grill"]);
    expect(run.state.gate).toMatchObject({ kind: "approve", step: "grill-gate", review: "grill" });
    run = drive(config, approveGate(run.state, config, run.state.gate!.id).state);
    expect(run.turns).toEqual(["spec"]);
    expect(run.state.gate?.step).toBe("acceptance-gate");
    run = drive(config, approveGate(run.state, config).state);
    // The plan gate is off by default.
    expect(run.turns).toEqual(["plan", "implement", "review", "validate"]);
    expect(run.state.steps["plan-gate"]).toBe("skipped");
    expect(run.state.gate?.step).toBe("ship-gate");
    run = drive(config, approveGate(run.state, config).state);
    expect(run.state.status).toBe("done");
    expect(run.effects.find((e) => e.kind === "notify" && e.event === "finish")).toBeTruthy();
  });

  it("prompts a step to go on alone when the gate after it is off", () => {
    const config = feature({ skip: { "grill-gate": true, "acceptance-gate": true } });
    const run = drive(config, newEngine(config).state);
    expect(run.turns).toEqual(["grill", "spec", "plan", "implement", "review", "validate"]);
    const first = beginStep(advance(newEngine(config).state, config).state, config)!;
    expect(first.spawn.prompt).toContain("Nobody answers the grill in this run");
    expect(first.spawn.prompt).toContain("Add a --version flag");
    expect(first.spawn.first).toBe(true);
  });

  it("keeps a gate turned on mid-turn closed when its step was prompted to go on alone", () => {
    const config = feature({ skip: { "grill-gate": true } });
    const begun = beginStep(advance(newEngine(config).state, config).state, config)!;
    const turnedOn = feature();
    const run = drive(turnedOn, completeStep(begun.state, turnedOn, { status: "ok", answer: "Converged." }).state);
    expect(run.state.steps["grill-gate"]).toBe("skipped");
    expect(run.effects.some((e) => e.kind === "log" && e.entry.text.includes("ran unattended"))).toBe(true);
  });

  it("starts at a chosen step, skipping the earlier ones and naming their files", () => {
    const config = feature();
    const started = newEngine(config, { startAt: "spec", existing: { grill: ["files/features/add-a-version-flag/grill-me.md"] } });
    expect(started.state.steps.grill).toBe("skipped");
    expect(started.state.steps["grill-gate"]).toBe("skipped");
    expect(started.effects.map((e) => e.kind === "log" && e.entry.text)).toContain("Skipped: the run started at Spec · Acceptance. Already there: files/features/add-a-version-flag/grill-me.md.");
    expect(drive(config, started.state).turns).toEqual(["spec"]);
  });

  it("fails the review step on its marker, with the open findings", () => {
    const config = feature({ skip: { "grill-gate": true, "acceptance-gate": true } });
    const run = drive(config, newEngine(config).state, (step) => ({ status: "ok", answer: step === "review" ? "**REVIEW FAILED:** 2 major findings open" : "Done." }));
    expect(run.state.status).toBe("failed");
    expect(run.state.gate).toMatchObject({ kind: "failure", step: "review", text: "2 major findings open" });
  });

  it("refuses to go on without the files a step requires", () => {
    const config = feature({ skip: { "grill-gate": true } });
    const run = drive(config, newEngine(config).state, (step) => (step === "spec" ? { status: "failed", error: "stop here", noRetry: true } : { status: "ok", answer: "Done." }));
    expect(run.state.gate?.step).toBe("spec");
    expect(drive(config, retryStep(run.state, config).state).turns).toEqual(["spec"]);
    // The guard: a turn that ends without acceptance.md fails instead.
    const begun = beginStep(advance(newEngine(config, { startAt: "spec" }).state, config).state, config)!;
    expect(runningRequires(begun.state, config)).toEqual(["files/features/add-a-version-flag/acceptance.md"]);
    expect(requiresGuard(begun.state, config, { status: "ok", answer: "Wrote spec.md" }, ["files/features/add-a-version-flag/acceptance.md"])).toMatchObject({ status: "failed", noRetry: true });
    // The check between steps: missing files open a recoverable failure.
    const atCheck = advance(completeStep(begun.state, config, { status: "ok", answer: "Done." }).state, config).state;
    expect(pendingCheck(atCheck, config)?.files).toEqual(["files/features/add-a-version-flag/acceptance.md"]);
    const missing = resolveCheck(atCheck, config, ["files/features/add-a-version-flag/acceptance.md"]);
    expect(missing.state.gate).toMatchObject({ kind: "failure", step: "spec" });
  });

  it("runs a step again with the requested changes, then comes back to the same gate", () => {
    const config = feature();
    let run = drive(config, newEngine(config).state);
    run = drive(config, approveGate(run.state, config).state);
    expect(() => requestChanges(run.state, config, "  ")).toThrow("Say what should change.");
    const changed = requestChanges(run.state, config, "Add a test for the phone", run.state.gate!.id);
    const begun = beginStep(advance(changed.state, config).state, config)!;
    expect(begun.spawn.step).toBe("spec");
    expect(begun.spawn.prompt).toContain("Add a test for the phone");
    const back = drive(config, completeStep(begun.state, config, { status: "ok", answer: "Updated." }).state);
    expect(back.state.gate?.step).toBe("acceptance-gate");
    expect(() => approveGate(back.state, config, run.state.gate!.id)).toThrow("already handled");
  });
});

describe("questions, retries and stopping", () => {
  it("resumes a step with your answer", () => {
    const config = oneTask();
    let asked = true;
    const run = drive(config, newEngine(config).state, () => (asked ? ((asked = false), { status: "needs_input", answer: "NEEDS INPUT: which repo?", question: "Which repo?" }) : { status: "ok", answer: "Done." }));
    expect(run.state.gate).toMatchObject({ kind: "question", question: "Which repo?" });
    const answered = answerQuestion(run.state, config, "workstreams", run.state.gate!.id);
    const begun = beginStep(advance(answered.state, config).state, config)!;
    expect(begun.spawn.prompt).toContain("The user's answer: workstreams");
  });

  it("retries a crashed step as many times as it allows, then stops at a failure", () => {
    const config = oneTask();
    const crash = drive(config, newEngine(config).state, () => ({ status: "failed", error: "exit 1" }));
    expect(crash.turns).toEqual(["task", "task"]);
    expect(crash.state.gate?.kind).toBe("failure");
    const noRetries = { ...config, template: { ...config.template, steps: [{ ...config.template.steps[0], retries: 0 }] } } as PipelineConfig;
    expect(drive(noRetries, newEngine(noRetries).state, () => ({ status: "failed", error: "exit 1" })).turns).toEqual(["task"]);
  });

  it("finishes One task with its answer as the finish notice", () => {
    const config = oneTask();
    const run = drive(config, newEngine(config).state, () => ({ status: "ok", answer: "12 PRs merged, 3 waiting." }));
    expect(run.state.status).toBe("done");
    expect(run.effects).toContainEqual(expect.objectContaining({ kind: "notify", event: "finish", text: "12 PRs merged, 3 waiting." }));
  });

  it("stops", () => {
    const config = oneTask();
    const stopped = stopRun(advance(newEngine(config).state, config).state, config);
    expect(stopped.state.status).toBe("stopped");
    expect(() => stopRun(stopped.state, config)).toThrow("already stopped");
  });
});

describe("stepping in from another mode", () => {
  it("pauses between steps and goes on at the next step", () => {
    const config = feature({ skip: { "grill-gate": true, "acceptance-gate": true } });
    let state = advance(newEngine(config, { startAt: "implement" }).state, config).state;
    const begun = beginStep(state, config)!;
    expect(() => pause(begun.state, config)).toThrow("Wait for the agent");
    state = advance(completeStep(begun.state, config, { status: "ok", answer: "Implemented." }).state, config).state;
    const paused = pause(state, config);
    expect(paused.state.paused).toBe(true);
    expect(beginStep(advance(paused.state, config).state, config)).toBeNull();
    expect(runHeadline({ status: "running", engine: paused.state, config })).toBe("Paused");
    const resumed = beginStep(advance(resume(paused.state, config).state, config).state, config)!;
    expect(resumed.spawn.step).toBe("review");
  });

  it("keeps a run at a gate waiting; approved meanwhile, it starts nothing until it is back", () => {
    const config = feature();
    const run = drive(config, newEngine(config).state);
    const paused = pause(run.state, config).state;
    expect([paused.paused, paused.status]).toEqual([true, "waiting"]);
    expect(runHeadline({ status: "waiting", engine: paused, config })).toBe("Waiting for you");
    const approved = advance(approveGate(paused, config, paused.gate!.id).state, config).state;
    expect(beginStep(approved, config)).toBeNull();
    expect(beginStep(advance(resume(approved, config).state, config).state, config)!.spawn.step).toBe("spec");
  });

  it("names the step it is on", () => {
    const config = feature();
    const state = advance(newEngine(config).state, config).state;
    expect(runHeadline({ status: "running", engine: state, config })).toBe("Step 1/10: Grill");
  });
});

describe("event prompts", () => {
  it("run after their step, and their chain after them", () => {
    const config = { ...oneTask(), events: [
      { id: "notify", when: "after:task" as const, text: "Post it" },
      { id: "chain", when: "event:notify" as const, text: "Then this" },
      { id: "end", when: "run:finish" as const, text: "Wrap up" },
    ] };
    expect(drive(config, newEngine(config).state).turns).toEqual(["task", "event:notify", "event:chain", "event:end"]);
  });
});
