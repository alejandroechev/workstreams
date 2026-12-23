import { describe, expect, it } from "vitest";
import { STAGES, STAGE_TAB, acceptanceApproval, grillStatus, inferStages, planReviewStatus } from "../feature-files";

describe("stages", () => {
  it("lists the seven stages in order with the tab each opens", () => {
    expect(STAGES.map((s) => s.label)).toEqual(["Idea", "Grill", "Spec · Acceptance · Plan", "Implement", "Review", "Validate", "Ship"]);
    expect(STAGE_TAB).toEqual({ idea: "overview", grill: "grill", plan: "acceptance", implement: "graph", review: "overview", validate: "acceptance", ship: "overview" });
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

describe("interactive stage inference edge cases", () => {
  const facts = { grillStatus: "Converged", acceptance: "approved" as const, reviewStatus: null, validation: { total: 0, run: 0, failed: 0 }, planCompleted: false };
  it("keeps Implement not started while no todo has started, and reads a passed review", () => {
    const stages = inferStages({ ...facts, todos: { total: 4, done: 0, inProgress: 0 }, reviewStatus: "Passed" });
    expect(stages.implement).toEqual({ state: "not_started" });
    expect(stages.review.state).toBe("done");
  });
});

describe("feature file readers", () => {
  it("reads the grill's Status, plan.md's review status and acceptance approval", () => {
    expect(grillStatus("# G\n\n> **Status:** Converged (Round 2).\n")).toBe("Converged (Round 2).");
    expect(grillStatus("# G\nno status")).toBe("");
    expect(planReviewStatus("---\nid: x\nreview_status: pass\n---\n# Plan")).toBe("pass");
    expect(planReviewStatus("# Plan")).toBeNull();
    // Front matter without its closing line, and without the key.
    expect(planReviewStatus("---\nreview_status: fail")).toBe("fail");
    expect(planReviewStatus("---\nid: x\n---\n")).toBeNull();
    expect(acceptanceApproval("---\nstatus: approved\n---\n")).toBe("approved");
    expect(acceptanceApproval("---\nstatus: draft\n---\n")).toBe("draft");
    expect(acceptanceApproval(null)).toBe("none");
  });
});
