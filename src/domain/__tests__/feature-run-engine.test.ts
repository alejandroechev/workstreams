import { describe, expect, it } from "vitest";
import { defaultConfig, type FeatureRunConfig, type StageKey } from "../feature-runs";
import {
  ASK_OFF_INSTRUCTION,
  ASK_ON_INSTRUCTION,
  approveGate,
  beginStep,
  completeStep,
  configChanges,
  advance,
  answerQuestion,
  newEngine,
  pendingAcceptanceCheck,
  requestChanges,
  resolveAcceptanceCheck,
  resumeWithInstructions,
  retryStage,
  stopRun,
  type Effect,
  type EngineState,
  type StepOutcome,
  type Spawn,
} from "../feature-run-engine";

const ok = (answer = "Done."): StepOutcome => ({ status: "ok", answer });
const crash: StepOutcome = { status: "failed", error: "The run ended with exit code 1" };

/** Drives a run to its next wait, answering each spawn from `script`. */
function drive(state: EngineState, config: FeatureRunConfig, script: (spawn: Spawn, n: number) => StepOutcome, log: Spawn[] = [], effects: Effect[] = [], acceptance = true) {
  for (let guard = 0; guard < 100; guard++) {
    const advanced = advance(state, config);
    state = advanced.state;
    effects.push(...advanced.effects);
    // As the runners do: the Plan→Implement acceptance check, then on.
    if (pendingAcceptanceCheck(state)) {
      const checked = resolveAcceptanceCheck(state, config, acceptance);
      state = checked.state;
      effects.push(...checked.effects);
      continue;
    }
    const begun = beginStep(state, config);
    if (!begun) return { state, log, effects };
    state = begun.state;
    log.push(begun.spawn);
    const outcome = script(begun.spawn, log.length);
    // As the runners do: a turn that printed anything marks the session started on arrival.
    if (outcome.status === "ok" || outcome.status === "needs_input") state = { ...state, sessionStarted: true };
    const done = completeStep(state, config, outcome);
    state = done.state;
    effects.push(...done.effects);
  }
  throw new Error("did not settle");
}

/** advance, passing the Plan→Implement acceptance check as the runners do when the file is there. */
function settle(state: EngineState, config: FeatureRunConfig): EngineState {
  for (;;) {
    state = advance(state, config).state;
    if (!pendingAcceptanceCheck(state)) return state;
    state = resolveAcceptanceCheck(state, config, true).state;
  }
}

const allOff = (over: Partial<FeatureRunConfig> = {}): FeatureRunConfig => ({
  ...defaultConfig(), idea: "Add a CONTRIBUTING.md", name: "demo-run",
  gates: { grill: false, acceptance: false, plan: false, ship: false }, ...over,
});

const stagesOf = (s: EngineState) => s.stages;

describe("the stage runner", () => {
  it("runs the stages in order in one session, and Skip skips (AT-5)", () => {
    const config = allOff({ skip: { validate: true }, events: [{ id: "after-v", when: "after:validate", text: "Note it." }] });
    const { state, log, effects } = drive(newEngine(), config, () => ok());
    expect(log.map((s) => s.stage)).toEqual(["grill", "plan", "implement", "review"]);
    expect(log.map((s) => s.first)).toEqual([true, false, false, false]);
    expect(log[0].prompt).toContain("grill-me");
    expect(log[1].prompt).toContain("after-grill");
    expect(log[2].prompt).toContain("todo id in each commit message");
    // The run's work lands on its branch as commits, one or more per todo (AT-6).
    expect(log[2].prompt).toContain("Commit your work to this run's branch as you complete each todo");
    expect(log[3].prompt).toContain("adversarial-review");
    expect(state.status).toBe("done");
    expect(stagesOf(state)).toEqual({ idea: "done", grill: "done", plan: "done", implement: "done", review: "done", validate: "skipped", ship: "done" });
    expect(effects.some((e) => e.kind === "log" && e.entry.text.includes("after-v"))).toBe(false);
    expect(effects.filter((e) => e.kind === "notify").map((e) => e.kind === "notify" && e.event)).toEqual(["finish"]);
  });

  it("tells the agent to take every recommendation when the grill gate is off (AT-9)", () => {
    const { log } = drive(newEngine(), allOff(), () => ok());
    expect(log[0].prompt).toMatch(/every question.*Recommendation.*Blocking/s);
    expect(log[0].prompt).toContain("reco (auto)");
    expect(log[1].stage).toBe("plan");
  });

  it("no stage prompt adds rules about pushing, PRs or deploys (AT-22)", () => {
    const config = allOff({ gates: { grill: true, acceptance: true, plan: true, ship: true } });
    let state = newEngine();
    const all: Spawn[] = [];
    for (let i = 0; i < 6; i++) {
      const r = drive(state, config, () => ok(), all);
      state = r.state;
      if (state.gate) state = approveGate(state, config).state;
    }
    expect(state.status).toBe("done");
    for (const spawn of all) expect(spawn.prompt).not.toMatch(/\bpush|\bPRs?\b|pull request|deploy/i);
  });

  it("uses the stage's model override and names the other-family rule in Review (AT-21)", () => {
    const config = allOff({ model: "claude-x", stageModels: { review: "gpt-y" } });
    const { log } = drive(newEngine(), config, () => ok());
    expect(log.map((s) => s.model)).toEqual(["claude-x", "claude-x", "claude-x", "gpt-y", "claude-x"]);
    expect(log[3].prompt).toContain("other model family");
    const plain = drive(newEngine(), allOff(), () => ok()).log;
    expect(plain.every((s) => s.model === null)).toBe(true);
  });
});

describe("gates", () => {
  it("waits at the grill gate and continues on approval (AT-7)", () => {
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false } });
    let { state, effects } = drive(newEngine(), config, () => ok());
    expect(state.status).toBe("waiting");
    expect(state.stages.grill).toBe("waiting");
    expect(state.gate).toMatchObject({ kind: "grill", title: "Grill" });
    expect(effects.filter((e) => e.kind === "notify").map((e) => e.kind === "notify" && e.event)).toEqual(["gate"]);
    const approved = approveGate(state, config);
    state = approved.state;
    const advanced = advance(state, config);
    expect(advanced.state.stages.grill).toBe("done");
    expect(beginStep(advanced.state, config)?.spawn.stage).toBe("plan");
  });

  it("requests changes, returns to the gate, and approval moves on (AT-8)", () => {
    const config = allOff({ gates: { grill: false, acceptance: true, plan: false, ship: false } });
    let r = drive(newEngine(), config, () => ok());
    expect(r.state.gate?.kind).toBe("acceptance");
    expect(r.state.stages.plan).toBe("waiting");
    let state = requestChanges(r.state, config, "Add a test for the empty state").state;
    r = drive(state, config, () => ok(), []);
    expect(r.log).toHaveLength(1);
    expect(r.log[0]).toMatchObject({ stage: "plan", first: false });
    expect(r.log[0].prompt).toContain("Add a test for the empty state");
    expect(r.state.gate?.kind).toBe("acceptance");
    state = approveGate(r.state, config).state;
    r = drive(state, config, () => ok(), []);
    expect(r.log.map((s) => s.stage)).toEqual(["plan", "implement", "review", "validate"]);
    expect(r.log[0].prompt).toContain("approved the acceptance tests");
  });

  it("stops at a gate: the run is stopped", () => {
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false } });
    const { state } = drive(newEngine(), config, () => ok());
    const stopped = stopRun(state).state;
    expect(stopped.status).toBe("stopped");
    expect(stopped.gate).toBeNull();
    expect(beginStep(advance(stopped, config).state, config)).toBeNull();
  });

  it("the ship gate waits before Ship, and turning it off mid-run skips the wait (AT-17)", () => {
    const config = allOff({ gates: { grill: false, acceptance: false, plan: false, ship: true } });
    let state = newEngine();
    let r = drive(state, config, (s) => (s.stage === "implement" ? ok() : ok()));
    expect(r.state.gate?.kind).toBe("ship");
    expect(r.state.stages.ship).toBe("waiting");
    // Off before Ship started: no wait.
    const off = { ...config, gates: { ...config.gates, ship: false } };
    state = newEngine();
    r = drive(state, off, () => ok());
    expect(r.state.status).toBe("done");
  });
});

describe("questions", () => {
  const asks = (spawn: Spawn, n: number): StepOutcome =>
    spawn.stage === "implement" && n === 3 ? { status: "needs_input", answer: "NEEDS INPUT: Should Retry reuse the quality?", question: "Should Retry reuse the quality?" } : ok();

  it("pauses when the agent may ask, and the reply resumes the session (AT-10 A)", () => {
    const config = allOff();
    const r = drive(newEngine(), config, asks);
    expect(r.log[0].prompt).toContain(ASK_ON_INSTRUCTION);
    expect(r.state.gate).toMatchObject({ kind: "question", question: "Should Retry reuse the quality?" });
    expect(r.state.stages.implement).toBe("waiting");
    const next = drive(answerQuestion(r.state, config, "Reuse it").state, config, () => ok(), []);
    expect(next.log[0]).toMatchObject({ stage: "implement", first: false });
    expect(next.log[0].prompt).toContain("Reuse it");
    expect(next.state.status).toBe("done");
  });

  it("logs an assumption and goes on when asking is off (AT-10 B)", () => {
    const config = allOff({ agentMayAsk: false });
    const r = drive(newEngine(), config, asks);
    expect(r.log.every((s) => s.prompt.includes(ASK_OFF_INSTRUCTION))).toBe(true);
    expect(ASK_OFF_INSTRUCTION).toContain("decide and state your assumption");
    expect(r.state.gate).toBeNull();
    expect(r.state.status).toBe("done");
    expect(r.effects.some((e) => e.kind === "log" && e.entry.kind === "assumption" && e.entry.text.includes("Should Retry reuse the quality?"))).toBe(true);
  });
});

describe("failures", () => {
  const notifyFail = { id: "notify-fail", when: "run:fail" as const, text: "Tell me it failed." };

  it("retries a crash once, then stops at a failure gate that fires the fail prompts (AT-11)", () => {
    const config = allOff({ events: [notifyFail] });
    const r = drive(newEngine(), config, (s) => (s.stage === "implement" ? crash : ok()));
    expect(r.log.filter((s) => s.stage === "implement" && s.kind === "turn")).toHaveLength(2);
    expect(r.state.status).toBe("failed");
    expect(r.state.gate).toMatchObject({ kind: "failure", stage: "implement" });
    expect(r.state.stages.implement).toBe("failed");
    expect(r.log.filter((s) => s.eventId === "notify-fail")).toHaveLength(1);
    expect(r.log[r.log.length - 1].prompt).toContain("Tell me it failed.");
    const resumed = drive(resumeWithInstructions(r.state, config, "Use the smaller fixture").state, config, () => ok(), []);
    expect(resumed.log[0]).toMatchObject({ stage: "implement", first: false });
    expect(resumed.log[0].prompt).toContain("Use the smaller fixture");
    expect(resumed.state.status).toBe("done");
  });

  it("Retry stage re-runs the failed step", () => {
    const config = allOff();
    const r = drive(newEngine(), config, (s) => (s.stage === "validate" ? crash : ok()));
    const retried = drive(retryStage(r.state, config).state, config, () => ok(), []);
    expect(retried.log[0].stage).toBe("validate");
    expect(retried.state.status).toBe("done");
  });

  it("a kill marks the stage failed without firing the fail prompts (AT-12)", () => {
    const config = allOff({ events: [notifyFail] });
    let state = newEngine();
    let spawn: Spawn | undefined;
    for (let i = 0; i < 10; i++) {
      state = settle(state, config);
      const begun = beginStep(state, config)!;
      state = begun.state;
      spawn = begun.spawn;
      if (spawn.stage === "implement") break;
      state = completeStep(state, config, ok()).state;
    }
    expect(state.running?.stage).toBe("implement");
    const killed = completeStep(state, config, { status: "killed" });
    const after = drive(killed.state, config, () => ok(), []);
    expect(after.state.gate).toMatchObject({ kind: "failure", title: "You killed the Implement stage" });
    expect(after.state.stages.implement).toBe("failed");
    expect(after.log).toHaveLength(0);
    expect(after.state.running).toBeNull();
  });

  it("a review still failing after round 3 is a failure gate", () => {
    const config = allOff();
    const r = drive(newEngine(), config, (s) => (s.stage === "review" ? ok("REVIEW FAILED: 1 finding open") : ok()));
    expect(r.state.gate).toMatchObject({ kind: "failure", stage: "review", title: "Review still failing after round 3" });
  });

  it("an answer it can't read is a failure without a retry", () => {
    const config = allOff();
    const r = drive(newEngine(), config, (s) => (s.stage === "grill" ? { status: "ok", answer: null } : ok()));
    expect(r.log).toHaveLength(1);
    expect(r.state.gate?.kind).toBe("failure");
  });
});

describe("event prompts", () => {
  const events = [
    { id: "draft-pr", when: "after:plan" as const, text: "Create a draft PR." },
    { id: "push", when: "run:finish" as const, text: "Push the branch." },
    { id: "apk", when: "event:push" as const, text: "Build the APK." },
    { id: "notes", when: "after:implement" as const, text: "Write notes." },
  ];

  it("run on their triggers, in the session, and chain (AT-13)", () => {
    const config = allOff({ events });
    const { log, state } = drive(newEngine(), config, () => ok());
    expect(log.map((s) => s.eventId ?? s.stage)).toEqual(["grill", "plan", "draft-pr", "implement", "notes", "review", "validate", "push", "apk"]);
    expect(log.slice(1).every((s) => !s.first)).toBe(true);
    expect(log.find((s) => s.eventId === "apk")?.prompt).toContain("Build the APK.");
    expect(state.status).toBe("done");
  });

  it("a failed finish prompt stops at a failure gate that fires the fail prompts; its chain waits for a retry (AT-13)", () => {
    const config = allOff({ events: [...events, { id: "notify-fail", when: "run:fail" as const, text: "Tell me." }] });
    const { log, state } = drive(newEngine(), config, (s) => (s.eventId === "push" ? crash : ok()));
    expect(log.some((s) => s.eventId === "apk")).toBe(false);
    expect(state.gate).toMatchObject({ kind: "failure" });
    expect(state.status).toBe("failed");
    expect(log.filter((s) => s.eventId === "notify-fail")).toHaveLength(1);
    const retried = drive(retryStage(state, config).state, config, () => ok(), []);
    expect(retried.log.map((s) => s.eventId ?? s.stage)).toEqual(["push", "apk"]);
    expect(retried.state.status).toBe("done");
  });

  it("a failed fail prompt only reports: no new gate, no loop", () => {
    const config = allOff({ events: [{ id: "notes", when: "after:implement", text: "Notes." }, { id: "notify-fail", when: "run:fail", text: "Tell me." }] });
    const { log, state, effects } = drive(newEngine(), config, (s) => (s.eventId === "notes" || s.eventId === "notify-fail" ? crash : ok()));
    expect(log.filter((s) => s.eventId === "notify-fail").length).toBeLessThanOrEqual(2);
    expect(state.gate?.title).toContain("notes");
    expect(effects.some((e) => e.kind === "log" && e.entry.kind === "error" && e.entry.text.includes("“notify-fail” failed"))).toBe(true);
  });

  it("a failed after-stage prompt stops at a failure gate and its chain doesn't run", () => {
    const config = allOff({ events: [{ id: "notes", when: "after:implement", text: "Notes." }, { id: "more", when: "event:notes", text: "More." }] });
    const { log, state } = drive(newEngine(), config, (s) => (s.eventId === "notes" ? crash : ok()));
    expect(log.some((s) => s.eventId === "more")).toBe(false);
    expect(state.gate).toMatchObject({ kind: "failure" });
  });

  it("an after-stage prompt's failure fires the fail prompts", () => {
    const config = allOff({ events: [...events, { id: "notify-fail", when: "run:fail" as const, text: "Tell me." }] });
    const { log, state } = drive(newEngine(), config, (s) => (s.eventId === "notes" ? crash : ok()));
    expect(log.filter((s) => s.eventId === "notify-fail")).toHaveLength(1);
    expect(state.gate?.kind).toBe("failure");
    const retried = drive(retryStage(state, config).state, config, () => ok(), []);
    expect(retried.log.map((s) => s.eventId ?? s.stage)).toEqual(["notes", "review", "validate", "push", "apk"]);
  });

  it("when-waiting prompts run while the run waits", () => {
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false }, events: [{ id: "ping", when: "run:wait", text: "Ping me." }] });
    const { log, state } = drive(newEngine(), config, () => ok());
    expect(log.map((s) => s.eventId ?? s.stage)).toEqual(["grill", "ping"]);
    expect(state.gate?.kind).toBe("grill");
  });

  it("a config edit mid-run applies to what hasn't started (AT-17)", () => {
    const config = allOff({ gates: { grill: false, acceptance: false, plan: false, ship: true } });
    let state = newEngine();
    for (let i = 0; i < 10; i++) {
      state = settle(state, config);
      const begun = beginStep(state, config)!;
      state = begun.state;
      if (begun.spawn.stage === "implement") break;
      state = completeStep(state, config, ok()).state;
    }
    const edited = { ...config, gates: { ...config.gates, ship: false }, events: [{ id: "review-note", when: "after:review" as const, text: "Note the review." }] };
    const changes = configChanges(config, edited);
    expect(changes).toEqual(["Gate “Before ship” turned off.", "Event prompt review-note added (after Review)."]);
    state = completeStep(state, edited, ok()).state;
    const r = drive(state, edited, () => ok(), []);
    expect(r.log.map((s) => s.eventId ?? s.stage)).toEqual(["review", "review-note", "validate"]);
    expect(r.state.status).toBe("done");
  });
});

describe("restart safety", () => {
  it("a step left running fails at once", () => {
    const config = allOff();
    let state = advance(newEngine(), config).state;
    state = beginStep(state, config)!.state;
    const recovered = completeStep(state, config, { status: "failed", error: "The app closed while this stage ran." , noRetry: true });
    expect(recovered.state.gate?.kind).toBe("failure");
    const stages: StageKey[] = ["grill"];
    expect(stages.map((s) => recovered.state.stages[s])).toEqual(["failed"]);
  });
});

describe("helpers", () => {
  it("routes notifications to the phone per the run's setting (AT-15)", async () => {
    const { phoneWants } = await import("../feature-run-engine");
    const events = ["gate", "question", "failure", "finish"] as const;
    expect(events.filter((e) => phoneWants("none", e))).toEqual([]);
    expect(events.filter((e) => phoneWants("finish", e))).toEqual(["failure", "finish"]);
    expect(events.filter((e) => phoneWants("every", e))).toEqual(["gate", "question", "failure", "finish"]);
  });

  it("describes every kind of config change", () => {
    const before = allOff({ events: [{ id: "a", when: "run:finish", text: "x" }, { id: "b", when: "run:finish", text: "y" }] });
    const after: FeatureRunConfig = {
      ...before, agentMayAsk: false, phone: "none", skip: { review: true }, model: "m", stageModels: { review: "r" },
      events: [{ id: "a", when: "run:fail", text: "x" }],
    };
    expect(configChanges(before, after)).toEqual([
      "“Let the agent stop and ask me” turned off.",
      "Phone notifications set to None.",
      "Review set to Skip.",
      "Model for Review set to r.",
      "Model set to m.",
      "Event prompt a changed.",
      "Event prompt b removed.",
    ]);
  });

  it("refuses actions that don't fit the gate", () => {
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false } });
    const { state } = drive(newEngine(), config, () => ok());
    expect(() => answerQuestion(state, config, "x")).toThrow("isn't waiting for an answer");
    expect(() => retryStage(state, config)).toThrow("isn't waiting at a failure");
    expect(() => requestChanges(state, config, " ")).toThrow("Say what should change.");
    expect(() => stopRun(stopRun(state).state)).toThrow("already stopped");
  });

  it("an event removed mid-run doesn't run, and a resumed event prompt carries the instructions", () => {
    const events = [{ id: "notes", when: "after:implement" as const, text: "Write notes." }];
    const config = allOff({ events });
    const r = drive(newEngine(), config, (s) => (s.eventId === "notes" ? crash : ok()));
    const resumed = drive(resumeWithInstructions(r.state, config, "Shorter").state, config, () => ok(), []);
    expect(resumed.log[0].prompt).toContain("Shorter");
    expect(resumed.log[0].prompt).toContain("Write notes.");
    const gone = drive(retryStage(r.state, config).state, allOff(), () => ok(), []);
    expect(gone.log.map((s) => s.eventId ?? s.stage)).toEqual(["review", "validate"]);
  });

  it("Request changes at the ship gate runs a turn and comes back", () => {
    const config = allOff({ gates: { grill: false, acceptance: false, plan: true, ship: true } });
    let r = drive(newEngine(), config, () => ok());
    expect(r.state.gate?.kind).toBe("plan");
    r = drive(requestChanges(r.state, config, "Fewer todos").state, config, () => ok(), []);
    expect(r.state.gate?.kind).toBe("plan");
    r = drive(approveGate(r.state, config).state, config, () => ok(), []);
    expect(r.state.gate?.kind).toBe("ship");
    r = drive(requestChanges(r.state, config, "Tidy the README").state, config, () => ok(), []);
    expect(r.log.map((s) => s.stage)).toEqual(["ship"]);
    expect(r.state.gate?.kind).toBe("ship");
    r = drive(approveGate(r.state, config).state, config, () => ok(), []);
    expect(r.state.status).toBe("done");
  });

  it("Ship can't be skipped: a skip on Ship never bypasses the before-ship gate (f1)", () => {
    const config = allOff({ gates: { grill: false, acceptance: false, plan: false, ship: true }, skip: { ship: true }, events: [{ id: "push", when: "run:finish", text: "Push." }] });
    const r = drive(newEngine(), config, () => ok());
    expect(r.state.gate?.kind).toBe("ship");
    expect(r.log.some((s) => s.eventId === "push")).toBe(false);
    const after = drive(approveGate(r.state, config).state, config, () => ok(), []);
    expect(after.log.map((s) => s.eventId)).toEqual(["push"]);
    expect(after.state.stages.ship).toBe("done");
  });
});

describe("run badges", () => {
  it("maps a run's status to its sidebar badge", async () => {
    const { runBadge } = await import("../feature-run-engine");
    expect(["running", "waiting", "failed", "done", "stopped"].map((status) => runBadge({ status: status as never }))).toEqual(["running", "needs you", "failed", "done", "stopped"]);
  });
});

describe("the sidebar's runs", () => {
  it("badges the child or the origin with its most urgent run and nests children", async () => {
    const { sidebarRuns } = await import("../feature-run-engine");
    const run = (id: string, child: string | null, status: string) => ({ id, originWorkstreamId: "w1", childWorkstreamId: child, status }) as never;
    const { badges, childOf } = sidebarRuns([run("a", "c1", "waiting"), run("b", null, "running"), run("c", null, "failed"), run("d", "c2", "stopped")]);
    expect(Object.fromEntries(badges)).toEqual({ c1: "needs you", w1: "failed" });
    expect(Object.fromEntries(childOf)).toEqual({ c1: "w1", c2: "w1" });
  });
});

describe("review round 1", () => {
  const event = (id: string, when: FeatureRunConfig["events"][number]["when"], text = "Do it.") => ({ id, when, text });

  it("f2: killing a when-waiting prompt keeps the gate the run waits at, and its continuation", () => {
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false }, events: [event("ping", "run:wait")] });
    let state = newEngine();
    for (;;) {
      state = settle(state, config);
      const begun = beginStep(state, config)!;
      state = begun.state;
      if (begun.spawn.eventId === "ping") break;
      state = completeStep(state, config, ok()).state;
    }
    const gateId = state.gate!.id;
    state = completeStep(state, config, { status: "killed" }).state;
    // An explicit kill is a failure gate that keeps the grill gate for recovery (round 3, f5).
    expect(state.gate).toMatchObject({ kind: "failure", previous: { kind: "grill", id: gateId } });
    state = retryStage(state, config, state.gate!.id).state;
    expect(state.gate).toMatchObject({ kind: "grill", id: gateId });
    expect(state.stages.grill).toBe("waiting");
    const r = drive(approveGate(state, config, gateId).state, config, () => ok(), []);
    expect(r.state.status).toBe("done");
  });

  it("f5: a restart while a report prompt runs after approval stops at a recoverable failure gate", async () => {
    const { interrupt } = await import("../feature-run-engine");
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false }, events: [event("ping", "run:wait")] });
    let state = advance(newEngine(), config).state;
    state = beginStep(state, config)!.state;
    state = completeStep(state, config, ok()).state; // grill gate; ping queued
    state = approveGate(state, config).state; // ping still first
    state = settle(state, config);
    const begun = beginStep(state, config)!;
    expect(begun.spawn.eventId).toBe("ping");
    const recovered = interrupt(begun.state, config).state;
    expect(recovered.gate?.kind).toBe("failure");
    expect(recovered.status).toBe("failed");
    const r = drive(retryStage(recovered, config).state, config, () => ok(), []);
    expect(r.log.map((s) => s.stage)).toEqual(["plan", "implement", "review", "validate"]);
    expect(r.state.status).toBe("done");
  });

  it("f6: an event prompt's NEEDS INPUT asks and the answer resumes that prompt; its chain runs only after success", () => {
    const config = allOff({ events: [event("notes", "after:implement", "Write notes."), event("more", "event:notes", "More.")] });
    const asks = (s: Spawn): StepOutcome => (s.eventId === "notes" && !s.prompt.includes("Short ones") ? { status: "needs_input", answer: "NEEDS INPUT: How long?", question: "How long?" } : ok());
    const r = drive(newEngine(), config, asks);
    expect(r.state.gate).toMatchObject({ kind: "question", question: "How long?" });
    expect(r.log.some((s) => s.eventId === "more")).toBe(false);
    const next = drive(answerQuestion(r.state, config, "Short ones").state, config, asks, []);
    expect(next.log.map((s) => s.eventId ?? s.stage)).toEqual(["notes", "more", "review", "validate"]);
    expect(next.log[0].prompt).toContain("Short ones");
    expect(next.log[0].prompt).toContain("Write notes.");
  });

  it("f6: an event prompt without a readable answer is a failure, not a success", () => {
    const config = allOff({ events: [event("notes", "after:implement"), event("more", "event:notes")] });
    const r = drive(newEngine(), config, (s) => (s.eventId === "notes" ? { status: "ok", answer: null } : ok()));
    expect(r.log.some((s) => s.eventId === "more")).toBe(false);
    expect(r.state.gate?.kind).toBe("failure");
  });

  it("f7: a started grill turn is read as it was prompted, whatever the config says now", () => {
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false } });
    let state = advance(newEngine(), config).state;
    const begun = beginStep(state, config)!;
    expect(begun.spawn.prompt).toContain("Answer mode");
    state = begun.state;
    const edited = { ...config, gates: { ...config.gates, grill: false } };
    state = completeStep(state, edited, ok()).state;
    expect(state.gate?.kind).toBe("grill");
  });

  it("f7: a started turn's question follows the ask setting it was prompted with", () => {
    const config = allOff({ agentMayAsk: false });
    let state = advance(newEngine(), config).state;
    state = beginStep(state, config)!.state;
    state = completeStep(state, { ...config, agentMayAsk: true }, { status: "needs_input", answer: "NEEDS INPUT: x?", question: "x?" }).state;
    expect(state.gate).toBeNull();
  });

  it("f7: an event prompt edited before it starts runs on its new trigger and in the new order", () => {
    const config = allOff({ events: [event("a", "after:implement"), event("b", "after:implement")] });
    let state = newEngine();
    for (;;) {
      state = settle(state, config);
      const begun = beginStep(state, config)!;
      state = begun.state;
      if (begun.spawn.stage === "implement") break;
      state = completeStep(state, config, ok()).state;
    }
    const edited = allOff({ events: [event("c", "after:implement"), event("b", "after:review"), event("a", "after:implement")] });
    state = completeStep(state, config, ok()).state;
    const r = drive(state, edited, () => ok(), []);
    expect(r.log.map((s) => s.eventId ?? s.stage)).toEqual(["c", "a", "review", "b", "validate"]);
  });

  it("f8: an action for a gate that is no longer the open one is refused", async () => {
    const { STALE_GATE } = await import("../feature-run-engine");
    const config = allOff({ gates: { grill: true, acceptance: true, plan: false, ship: false } });
    let r = drive(newEngine(), config, () => ok());
    const grillGate = r.state.gate!.id;
    r = drive(approveGate(r.state, config, grillGate).state, config, () => ok(), []);
    expect(r.state.gate?.kind).toBe("acceptance");
    expect(r.state.gate!.id).not.toBe(grillGate);
    expect(() => approveGate(r.state, config, grillGate)).toThrow(STALE_GATE);
    expect(() => stopRun(r.state, grillGate)).toThrow(STALE_GATE);
    expect(approveGate(r.state, config, r.state.gate!.id).state.gate).toBeNull();
    expect(r.effects.some((e) => e.kind === "notify" && e.gateId === r.state.gate!.id)).toBe(true);
  });

  it("f9: a first turn that failed before the session existed creates it again; one that killed after it existed resumes", () => {
    const config = allOff();
    let state = advance(newEngine(), config).state;
    state = beginStep(state, config)!.state;
    state = completeStep(state, config, { status: "failed", error: "exit 1" }).state;
    let begun = beginStep(settle(state, config), config)!;
    expect(begun.spawn.first).toBe(true);
    state = completeStep(begun.state, config, { status: "killed", sessionStarted: true }).state;
    state = retryStage(state, config).state;
    begun = beginStep(settle(state, config), config)!;
    expect(begun.spawn.first).toBe(false);
  });

  it("f12: with Grill skipped the plan prompt works from the idea without a grill-me.md, and the acceptance check is asked for", async () => {
    const { needsAcceptanceCheck } = await import("../feature-run-engine");
    const config = allOff({ skip: { grill: true }, gates: { grill: false, acceptance: true, plan: false, ship: false } });
    const state = advance(newEngine(), config).state;
    const begun = beginStep(state, config)!;
    expect(begun.spawn.stage).toBe("plan");
    expect(begun.spawn.prompt).toContain("there is no grill-me.md");
    expect(begun.spawn.prompt).toContain(config.idea);
    expect(needsAcceptanceCheck(begun.state, config)).toBe(true);
    const { acceptanceGuard } = await import("../feature-run-engine");
    expect(acceptanceGuard(begun.state, config, ok(), true)).toEqual(ok());
    const failed = completeStep(begun.state, config, acceptanceGuard(begun.state, config, ok(), false)).state;
    expect(failed.gate?.kind).toBe("failure");
    expect(failed.gate?.failedStep).toMatchObject({ kind: "turn", stage: "plan", phase: "main" });
  });
});

describe("review round 2", () => {
  const event = (id: string, when: FeatureRunConfig["events"][number]["when"], text = "Do it.") => ({ id, when, text });
  const needs = (q = "Which?"): StepOutcome => ({ status: "needs_input", answer: `NEEDS INPUT: ${q}`, question: q });
  /** Drives until `stop` says the begun spawn is the one wanted; returns the state with it running. */
  function until(config: FeatureRunConfig, stop: (s: Spawn) => boolean, state = newEngine()) {
    for (let i = 0; i < 50; i++) {
      state = settle(state, config);
      const begun = beginStep(state, config)!;
      state = begun.state;
      if (stop(begun.spawn)) return { state, spawn: begun.spawn };
      state = completeStep({ ...state, sessionStarted: true }, config, ok()).state;
    }
    throw new Error("not reached");
  }

  it("f1: nothing advances while a turn is unresolved", () => {
    const config = allOff();
    const { state } = until(config, (s) => s.stage === "ship" || s.stage === "validate");
    const stuck = { ...state, queue: [{ kind: "finish" as const }] };
    const advanced = advance(stuck, config);
    expect(advanced.state.status).toBe("running");
    expect(advanced.effects).toEqual([]);
  });

  it("f4: each handed-out turn has its own execution id, and a kill for another one is refused", async () => {
    const { checkExecution } = await import("../feature-run-engine");
    const config = allOff();
    let state = advance(newEngine(), config).state;
    state = beginStep(state, config)!.state;
    const first = state.execution!;
    expect(() => checkExecution(state, first)).not.toThrow();
    state = completeStep({ ...state, sessionStarted: true }, config, ok()).state;
    expect(() => checkExecution(state, first)).toThrow("already ended");
    state = beginStep(settle(state, config), config)!.state;
    expect(state.execution).toBe(first + 1);
    expect(() => checkExecution(state, first)).toThrow("already ended");
  });

  it("f7: an answer is not evidence that the session exists; only the arrival signal is", () => {
    const config = allOff();
    let state = beginStep(advance(newEngine(), config).state, config)!.state;
    state = completeStep(state, config, ok()).state;
    expect(state.sessionStarted).toBe(false);
    expect(beginStep(settle(state, config), config)!.spawn.first).toBe(true);
  });

  it("f8: an event's NEEDS INPUT with asking off is a failure under its trigger's policy, and starts nothing", () => {
    const config = allOff({ agentMayAsk: false, events: [event("notes", "after:implement"), event("more", "event:notes")] });
    const r = drive(newEngine(), config, (s) => (s.eventId === "notes" ? needs() : ok()));
    expect(r.log.some((s) => s.eventId === "more")).toBe(false);
    expect(r.state.gate).toMatchObject({ kind: "failure" });
  });

  it("f8: a when-waiting prompt never opens a question gate, even after the gate it fired for was approved", () => {
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false }, events: [event("ping", "run:wait"), event("pong", "event:ping")] });
    let r = drive(newEngine(), config, (s) => (s.eventId === "ping" ? ok() : ok()));
    // ping ran while waiting; approve, then run another wait prompt that asks after approval
    const gate = r.state.gate!;
    let state = approveGate(r.state, config, gate.id).state;
    r = drive(state, config, () => ok(), []);
    expect(r.state.status).toBe("done");
    // Same, with ping still queued at approval and asking: logged, no question gate, no chain.
    state = until(config, (s) => s.stage === "grill").state;
    state = completeStep({ ...state, sessionStarted: true }, config, ok()).state;
    state = approveGate(state, config, state.gate!.id).state;
    const next = drive(state, config, (s) => (s.eventId === "ping" ? needs() : ok()), []);
    expect(next.log.some((s) => s.eventId === "pong")).toBe(false);
    expect(next.state.status).toBe("done");
    expect(next.effects.some((e) => e.kind === "log" && e.entry.kind === "error" && e.entry.text.includes("“ping” failed"))).toBe(true);
  });

  it("f8 (as amended in round 3, f5): killing a when-waiting prompt after approval stops at a failure gate without fail prompts", () => {
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false }, events: [event("ping", "run:wait"), event("tell", "run:fail")] });
    let state = until(config, (s) => s.stage === "grill").state;
    state = completeStep({ ...state, sessionStarted: true }, config, ok()).state;
    state = approveGate(state, config, state.gate!.id).state;
    state = settle(state, config);
    const begun = beginStep(state, config)!;
    expect(begun.spawn.eventId).toBe("ping");
    state = completeStep(begun.state, config, { status: "killed" }).state;
    expect(state.gate).toMatchObject({ kind: "failure" });
    expect(state.gate!.previous).toBeUndefined();
    const stopped = drive(state, config, () => ok(), []);
    expect(stopped.log).toEqual([]);
    const r = drive(retryStage(state, config, state.gate!.id).state, config, () => ok(), []);
    expect(r.log.map((s) => s.eventId ?? s.stage)).toEqual(["ping", "plan", "implement", "review", "validate"]);
    expect(r.state.status).toBe("done");
  });

  it("f9: a started plan turn is read with every gate it was prompted with", () => {
    const config = allOff();
    const { state } = until(config, (s) => s.stage === "plan");
    const edited = { ...config, gates: { ...config.gates, plan: true, acceptance: true } };
    const done = completeStep({ ...state, sessionStarted: true }, edited, ok()).state;
    expect(done.gate).toBeNull();
  });

  it("f9: prompts on the same trigger that haven't started follow the current order", () => {
    const config = allOff({ events: [event("a", "after:implement"), event("b", "after:implement"), event("c", "after:implement")] });
    const { state } = until(config, (s) => s.eventId === "a");
    const edited = allOff({ events: [event("c", "after:implement"), event("a", "after:implement"), event("b", "after:implement"), event("d", "after:implement")] });
    const r = drive({ ...completeStep({ ...state, sessionStarted: true }, config, ok()).state }, edited, () => ok(), []);
    expect(r.log.map((s) => s.eventId ?? s.stage)).toEqual(["c", "b", "d", "review", "validate"]);
  });

  it("f10: every path past planning checks acceptance.md: asking off, and the acceptance gate off", async () => {
    const { acceptanceGuard } = await import("../feature-run-engine");
    const askOff = allOff({ agentMayAsk: false, gates: { grill: false, acceptance: true, plan: false, ship: false } });
    let { state } = until(askOff, (s) => s.stage === "plan");
    let failed = completeStep(state, askOff, acceptanceGuard(state, askOff, needs(), false)).state;
    expect(failed.gate).toMatchObject({ kind: "failure" });
    const gateOff = allOff();
    ({ state } = until(gateOff, (s) => s.stage === "plan"));
    failed = completeStep(state, gateOff, acceptanceGuard(state, gateOff, ok(), false)).state;
    expect(failed.gate).toMatchObject({ kind: "failure" });
    expect(acceptanceGuard(state, gateOff, ok(), true)).toEqual(ok());
    // Asking on: the question waits; nothing goes past planning yet.
    const askOn = allOff({ gates: { grill: false, acceptance: true, plan: false, ship: false } });
    ({ state } = until(askOn, (s) => s.stage === "plan"));
    expect(acceptanceGuard(state, askOn, needs(), false)).toEqual(needs());
  });

  it("f10: with Grill skipped, planning writes spec, acceptance and plan from the idea without after-grill", () => {
    const config = allOff({ skip: { grill: true }, gates: { grill: false, acceptance: true, plan: false, ship: false } });
    const begun = beginStep(advance(newEngine(), config).state, config)!;
    expect(begun.spawn.prompt).not.toContain("Use the after-grill skill");
    expect(begun.spawn.prompt).toContain("don't use the after-grill skill");
    expect(begun.spawn.prompt).toContain("there is no grill-me.md");
    for (const file of ["spec.md", "acceptance.md", "plan.md"]) expect(begun.spawn.prompt).toContain(file);
    expect(begun.spawn.prompt).toContain("SQL");
    let state = completeStep({ ...begun.state, sessionStarted: true }, config, ok()).state;
    state = approveGate(state, config, state.gate!.id).state;
    const rest = beginStep(settle(state, config), config)!;
    expect(rest.spawn.prompt).not.toContain("after-grill");
    expect(rest.spawn.prompt).toContain("plan.md");
  });
});

describe("review round 3", () => {
  const event = (id: string, when: FeatureRunConfig["events"][number]["when"], text = "Do it.") => ({ id, when, text });
  function until(config: FeatureRunConfig, stop: (s: Spawn) => boolean, state = newEngine()) {
    for (let i = 0; i < 50; i++) {
      state = settle(state, config);
      if (pendingAcceptanceCheck(state)) { state = resolveAcceptanceCheck(state, config, true).state; continue; }
      const begun = beginStep(state, config)!;
      state = begun.state;
      if (stop(begun.spawn)) return { state, spawn: begun.spawn };
      state = completeStep({ ...state, sessionStarted: true }, config, ok()).state;
    }
    throw new Error("not reached");
  }

  it("f1: a revision requested at the Ship gate comes back to that gate, even if the gate was turned off meanwhile", () => {
    const config = allOff({ gates: { grill: false, acceptance: false, plan: false, ship: true }, events: [event("push", "run:finish")] });
    let r = drive(newEngine(), config, () => ok());
    expect(r.state.gate?.kind).toBe("ship");
    let state = requestChanges(r.state, config, "Tidy the README", r.state.gate!.id).state;
    state = settle(state, config);
    const begun = beginStep(state, config)!;
    expect(begun.spawn.stage).toBe("ship");
    const edited = { ...config, gates: { ...config.gates, ship: false } };
    state = completeStep({ ...begun.state, sessionStarted: true }, edited, ok()).state;
    expect(state.gate?.kind).toBe("ship");
    r = drive(state, edited, () => ok(), []);
    expect(r.log.some((s) => s.eventId === "push")).toBe(false);
  });

  it("f2: a prompt runs at most once per trigger activation, across its chain, whatever the edits", () => {
    const config = allOff({ events: [event("a", "after:implement"), event("b", "event:a")] });
    const { state } = until(config, (s) => s.eventId === "a");
    const edited = allOff({ events: [event("a", "event:b"), event("b", "after:implement")] });
    const r = drive(completeStep({ ...state, sessionStarted: true }, config, ok()).state, edited, () => ok(), []);
    expect(r.log.map((s) => s.eventId ?? s.stage)).toEqual(["b", "review", "validate"]);
  });

  it("f5: killing a when-waiting prompt while waiting opens a failure gate that keeps the gate, without fail prompts", () => {
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false }, events: [event("ping", "run:wait"), event("tell", "run:fail")] });
    const { state } = until(config, (s) => s.eventId === "ping");
    const grill = state.gate!;
    const killed = completeStep(state, config, { status: "killed" }).state;
    expect(killed.gate).toMatchObject({ kind: "failure", previous: { id: grill.id, kind: "grill" } });
    expect(killed.status).toBe("failed");
    expect(drive(killed, config, () => ok(), []).log).toEqual([]);
    // Resume with instructions also restores the gate after the prompt.
    const resumed = drive(resumeWithInstructions(killed, config, "Shorter", killed.gate!.id).state, config, () => ok(), []);
    expect(resumed.log.map((s) => s.eventId)).toEqual(["ping"]);
    expect(resumed.state.gate).toMatchObject({ id: grill.id, kind: "grill", continuation: grill.continuation });
    expect(resumed.state.status).toBe("waiting");
  });

  it("f8: acceptance.md is checked again at the Plan→Implement transition, and on retry", () => {
    const config = allOff({ events: [event("tidy", "after:plan")] });
    const r = drive(newEngine(), config, () => ok(), [], [], false);
    expect(r.state.gate).toMatchObject({ kind: "failure", stage: "plan" });
    expect(r.state.stages.implement).toBe("not_started");
    const failed = drive(r.state, config, () => ok(), [], [], false);
    expect(failed.log).toEqual([]);
    const retried = drive(retryStage(r.state, config, r.state.gate!.id).state, config, () => ok(), [], [], true);
    expect(retried.log.map((s) => s.stage)).toEqual(["implement", "review", "validate"]);
    expect(retried.state.status).toBe("done");
  });

  it("f1: a revision that asks still comes back to its gate", () => {
    const config = allOff({ gates: { grill: false, acceptance: false, plan: false, ship: true } });
    let r = drive(newEngine(), config, () => ok());
    let state = requestChanges(r.state, config, "Tidy", r.state.gate!.id).state;
    r = drive(state, config, () => ({ status: "needs_input", answer: "NEEDS INPUT: Which?", question: "Which?" }), []);
    state = answerQuestion(r.state, config, "That one", r.state.gate!.id).state;
    r = drive(state, { ...config, gates: { ...config.gates, ship: false } }, () => ok(), []);
    expect(r.state.gate?.kind).toBe("ship");
  });

  it("f8: Resume with instructions at the acceptance check checks the file again", () => {
    const config = allOff();
    const r = drive(newEngine(), config, () => ok(), [], [], false);
    const resumed = resumeWithInstructions(r.state, config, "I restored it", r.state.gate!.id).state;
    expect(drive(resumed, config, () => ok(), [], [], false).state.gate).toMatchObject({ kind: "failure", title: "acceptance.md is missing" });
    expect(drive(resumed, config, () => ok(), [], [], true).state.status).toBe("done");
  });

  it("f5: Stop at a killed report prompt's failure gate stops the run, the kept gate included", () => {
    const config = allOff({ gates: { grill: true, acceptance: false, plan: false, ship: false }, events: [event("ping", "run:wait")] });
    const { state } = until(config, (s) => s.eventId === "ping");
    const killed = completeStep(state, config, { status: "killed" }).state;
    const stopped = stopRun(killed).state;
    expect(stopped.status).toBe("stopped");
    expect(stopped.gate).toBeNull();
    expect(stopped.stages.grill).toBe("failed");
  });
});
