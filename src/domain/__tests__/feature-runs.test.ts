import { describe, expect, it } from "vitest";
import {
  QUICK_ADD,
  STAGES,
  STAGE_TAB,
  addEventPrompt,
  defaultConfig,
  deriveName,
  inferStages,
  prefillConfig,
  quickAdd,
  renameEventPrompt,
  stageModel,
  validateConfig,
  validateEventPrompts,
  whenLabel,
  whenOptions,
  type EventPrompt,
} from "../feature-runs";

describe("feature run config defaults", () => {
  it("has the agreed defaults", () => {
    const config = defaultConfig();
    expect(config.idea).toBe("");
    expect(config.name).toBe("");
    expect(config.model).toBeNull();
    expect(config.stageModels).toEqual({});
    expect(config.where).toBe("new_worktree");
    expect(config.gates).toEqual({ grill: true, acceptance: true, plan: false, ship: true });
    expect(config.agentMayAsk).toBe(true);
    expect(config.phone).toBe("every");
    expect(config.skip).toEqual({});
    expect(config.events).toEqual([]);
  });

  it("prefills from the last run with the idea and name emptied", () => {
    const last = { ...defaultConfig(), idea: "Old idea", name: "old", phone: "none" as const, gates: { grill: true, acceptance: true, plan: true, ship: true }, events: [{ id: "push", when: "run:finish" as const, text: "Push." }] };
    const filled = prefillConfig(last);
    expect(filled.idea).toBe("");
    expect(filled.name).toBe("");
    expect(filled.phone).toBe("none");
    expect(filled.gates.plan).toBe(true);
    expect(filled.events).toEqual([{ id: "push", when: "run:finish", text: "Push." }]);
    // A copy: editing the prefill never touches the stored run.
    filled.events[0].text = "changed";
    expect(last.events[0].text).toBe("Push.");
    expect(prefillConfig(null)).toEqual(defaultConfig());
  });

  it("derives a branch-safe name from the idea", () => {
    expect(deriveName("Add a \"quality\" option to Prompt image in the Diagram tile")).toBe("add-a-quality-option-to");
    expect(deriveName("   ")).toBe("");
    expect(deriveName("Ünïcode & symbols!! here")).toBe("unicode-symbols-here");
  });

  it("uses the stage override, else the run's model", () => {
    const config = { ...defaultConfig(), model: "m1", stageModels: { review: "m2" } };
    expect(stageModel(config, "review")).toBe("m2");
    expect(stageModel(config, "implement")).toBe("m1");
    expect(stageModel(defaultConfig(), "grill")).toBeNull();
  });

  it("requires an idea and a branch-safe name", () => {
    expect(validateConfig({ ...defaultConfig(), name: "x" })).toContain("Describe what you want built.");
    expect(validateConfig({ ...defaultConfig(), idea: "x", name: "" })).toContain("Give the run a name.");
    expect(validateConfig({ ...defaultConfig(), idea: "x", name: "bad name" })).toContain("The name may only use lowercase letters, digits and dashes.");
    expect(validateConfig({ ...defaultConfig(), idea: "x", name: "ok-1" })).toEqual([]);
    expect(validateConfig({ ...defaultConfig(), idea: "x", name: "ok-1", skip: { ship: true } })).toEqual(["Ship can't be skipped: its event prompts only run past the before-ship gate."]);
  });
});

describe("stages", () => {
  it("lists the seven stages in order with their tabs", () => {
    expect(STAGES.map((s) => s.label)).toEqual(["Idea", "Grill", "Spec · Acceptance · Plan", "Implement", "Review", "Validate", "Ship"]);
    expect(STAGE_TAB).toEqual({ idea: "overview", grill: "grill", plan: "acceptance", implement: "graph", review: "log", validate: "acceptance", ship: "changes" });
    expect(STAGES.filter((s) => s.skippable).map((s) => s.key)).toEqual(["grill", "plan", "implement", "review", "validate"]);
    expect(STAGES.find((s) => s.key === "grill")?.gates).toEqual(["grill"]);
    expect(STAGES.find((s) => s.key === "plan")?.gates).toEqual(["acceptance", "plan"]);
    expect(STAGES.find((s) => s.key === "ship")?.gates).toEqual(["ship"]);
  });
});

describe("event prompts", () => {
  const ev = (id: string, when: EventPrompt["when"], text = "do it"): EventPrompt => ({ id, when, text });

  it("labels each trigger", () => {
    expect(whenLabel("after:plan")).toBe("after Spec · Acceptance · Plan");
    expect(whenLabel("run:wait")).toBe("when waiting for me");
    expect(whenLabel("run:fail")).toBe("when the run fails");
    expect(whenLabel("run:finish")).toBe("when the run finishes");
    expect(whenLabel("event:push")).toBe("after event prompt push");
  });

  it("offers every trigger plus the other prompts", () => {
    const options = whenOptions([ev("a", "run:finish"), ev("b", "event:a")], "a").map((o) => o.value);
    expect(options).toEqual(["after:plan", "after:implement", "after:review", "after:validate", "run:wait", "run:fail", "run:finish", "event:b"]);
  });

  it("refuses empty and duplicate ids", () => {
    expect(validateEventPrompts([ev("", "run:finish")])).toEqual(["Every event prompt needs an id."]);
    expect(validateEventPrompts([ev("b", "run:finish"), ev("b", "run:fail")])).toEqual(["The id b is used twice."]);
    expect(validateEventPrompts([ev("a b", "run:finish")])).toEqual(["The id a b may only use letters, digits, dashes and underscores."]);
  });

  it("refuses an unknown parent and names a cycle", () => {
    expect(validateEventPrompts([ev("a", "event:zzz")])).toEqual(["a runs after zzz, which doesn't exist."]);
    expect(validateEventPrompts([ev("a", "event:b"), ev("b", "event:a")])).toEqual(["These event prompts chain in a cycle: a → b → a"]);
    expect(validateEventPrompts([ev("a", "event:a")])).toEqual(["These event prompts chain in a cycle: a → a"]);
    expect(validateEventPrompts([ev("a", "run:finish"), ev("b", "event:a"), ev("c", "event:b")])).toEqual([]);
  });

  it("refuses an empty prompt", () => {
    expect(validateEventPrompts([ev("a", "run:finish", "  ")])).toEqual(["Event prompt a has no prompt."]);
  });

  it("renaming an id updates the prompts chained to it", () => {
    const renamed = renameEventPrompt([ev("a", "run:finish"), ev("b", "event:a")], "a", "first");
    expect(renamed).toEqual([ev("first", "run:finish"), ev("b", "event:first")]);
  });

  it("quick-adds five filled prompts with unique ids", () => {
    expect(QUICK_ADD.map((q) => q.id)).toEqual(["draft-pr", "push", "ready", "deploy", "phone-summary"]);
    let events: EventPrompt[] = [];
    for (const q of QUICK_ADD) events = quickAdd(events, q.id);
    expect(events).toHaveLength(5);
    expect(events.every((e) => e.text.trim().length > 0)).toBe(true);
    expect(events.find((e) => e.id === "draft-pr")?.when).toBe("after:plan");
    events = quickAdd(events, "push");
    expect(events.map((e) => e.id)).toContain("push-2");
    expect(addEventPrompt([ev("prompt-1", "run:finish")]).map((e) => e.id)).toEqual(["prompt-1", "prompt-2"]);
  });
});

describe("interactive stage inference", () => {
  it("reads a feature mid-implementation", () => {
    const stages = inferStages({
      grillStatus: "Converged (Round 2).",
      acceptance: "approved",
      todos: { total: 23, done: 14, inProgress: 1 },
      reviewStatus: "pending",
      validation: { total: 8, run: 0, failed: 0 },
      planCompleted: false,
    });
    expect(stages.idea).toEqual({ state: "done" });
    expect(stages.grill).toEqual({ state: "done" });
    expect(stages.plan).toEqual({ state: "done" });
    expect(stages.implement).toEqual({ state: "running", progress: "14/23" });
    expect(stages.review.state).toBe("not_started");
    expect(stages.validate.state).toBe("not_started");
    expect(stages.ship.state).toBe("not_started");
  });

  it("reads the early and late phases", () => {
    const early = inferStages({ grillStatus: "Round 1 open — awaiting answers.", acceptance: "none", todos: { total: 0, done: 0, inProgress: 0 }, reviewStatus: null, validation: { total: 0, run: 0, failed: 0 }, planCompleted: false });
    expect([early.grill.state, early.plan.state, early.implement.state]).toEqual(["running", "not_started", "not_started"]);
    const drafting = inferStages({ grillStatus: "Converged", acceptance: "draft", todos: { total: 0, done: 0, inProgress: 0 }, reviewStatus: null, validation: { total: 0, run: 0, failed: 0 }, planCompleted: false });
    expect(drafting.plan.state).toBe("running");
    const late = inferStages({ grillStatus: "Converged", acceptance: "approved", todos: { total: 3, done: 3, inProgress: 0 }, reviewStatus: "pass", validation: { total: 4, run: 4, failed: 1 }, planCompleted: false });
    expect([late.implement.state, late.review.state, late.validate.state]).toEqual(["done", "done", "failed"]);
    const reviewing = inferStages({ grillStatus: "Converged", acceptance: "approved", todos: { total: 3, done: 3, inProgress: 0 }, reviewStatus: "round-2", validation: { total: 4, run: 1, failed: 0 }, planCompleted: true });
    expect([reviewing.review.state, reviewing.validate.state, reviewing.ship.state]).toEqual(["running", "running", "done"]);
    const none = inferStages({ grillStatus: null, acceptance: "none", todos: { total: 0, done: 0, inProgress: 0 }, reviewStatus: null, validation: { total: 0, run: 0, failed: 0 }, planCompleted: false });
    expect(none.grill.state).toBe("not_started");
  });
});

describe("UI helpers", () => {
  it("renames one row and keeps chains, even with a duplicate id", async () => {
    const { renameEventPromptAt } = await import("../feature-runs");
    const events: EventPrompt[] = [
      { id: "a", when: "run:finish", text: "x" },
      { id: "b", when: "event:a", text: "y" },
      { id: "b", when: "run:fail", text: "z" },
    ];
    expect(renameEventPromptAt(events, 0, "first").map((e) => [e.id, e.when])).toEqual([["first", "run:finish"], ["b", "event:first"], ["b", "run:fail"]]);
    // Renaming one of two "b"s leaves chains to the other alone.
    const chained: EventPrompt[] = [...events, { id: "c", when: "event:b", text: "w" }];
    expect(renameEventPromptAt(chained, 2, "b2")[3].when).toBe("event:b");
  });

  it("marks the stages that wait for you", async () => {
    const { gateMarks } = await import("../feature-runs");
    const gates = { grill: true, acceptance: false, plan: true, ship: true };
    expect([...gateMarks(gates, { grill: "done", plan: "waiting", ship: "not_started" })]).toEqual(["ship"]);
    expect([...gateMarks({ grill: true, acceptance: false, plan: false, ship: false }, { grill: "not_started" })]).toEqual(["grill"]);
  });

  it("reads the grill's Status and plan.md's review status", async () => {
    const { grillStatus, planReviewStatus, acceptanceApproval } = await import("../feature-runs");
    expect(grillStatus("# G\n\n> **Status:** Converged (Round 2).\n")).toBe("Converged (Round 2).");
    expect(grillStatus("# G\nno status")).toBe("");
    expect(planReviewStatus("---\nid: x\nreview_status: pass\n---\n# Plan")).toBe("pass");
    expect(planReviewStatus("# Plan")).toBeNull();
    expect(acceptanceApproval("---\nstatus: approved\n---\n")).toBe("approved");
    expect(acceptanceApproval("---\nstatus: draft\n---\n")).toBe("draft");
    expect(acceptanceApproval(null)).toBe("none");
  });
});
