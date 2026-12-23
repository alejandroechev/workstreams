/**
 * The Feature template does what feature runs did (ADR 064, D8; ADR 049's
 * stage prompts). Each step's prompt keeps the old stage's instructions, as
 * they read before feature runs were removed.
 */
import { describe, expect, it } from "vitest";
import { stepPrompt } from "../pipeline-engine";
import { BUILTIN_TEMPLATES, defaultConfig, isSkipped, type PipelineConfig } from "../pipelines";

const feature = (): PipelineConfig => defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "feature")!, { idea: "Dark mode" });
const DIR = "files/features/dark-mode/";

describe("the Feature template keeps the feature-run stages", () => {
  it("has today's stages, gates and an always-on Before ship gate", () => {
    const steps = feature().template.steps;
    expect(steps.map((s) => s.id)).toEqual(["grill", "grill-gate", "spec", "acceptance-gate", "plan", "plan-gate", "implement", "review", "validate", "ship-gate"]);
    expect(steps.filter((s) => s.type === "gate").map((s) => s.label)).toEqual(["Grill", "Acceptance tests", "Plan", "Before ship"]);
    expect(steps.find((s) => s.id === "ship-gate")!.optional).toBe(false);
    expect(isSkipped(feature(), steps.find((s) => s.id === "plan-gate")!)).toBe(true);
  });

  it("sends each stage's instructions", () => {
    const config = { ...feature(), model: "claude-opus-5.5" };
    const prompt = (id: string, unattended = false) => stepPrompt(config, id, unattended);
    expect(prompt("grill")).toContain("Use the grill-me skill to grill this idea:\n\nDark mode");
    expect(prompt("grill")).toContain("Write grill-me.md with the first round of questions, then stop");
    expect(prompt("grill", true)).toContain("answer every question yourself with its Recommendation, Blocking questions included, and record each answer as `reco (auto)`");
    expect(prompt("spec")).toContain(`use the after-grill skill on it`);
    expect(prompt("spec")).toContain("the Grill step was skipped");
    expect(prompt("plan")).toContain(`${DIR}plan.md and its todos (tracked in SQL)`);
    expect(prompt("implement")).toContain(`Implement the plan in ${DIR}plan.md, todo by todo, following this repository's AGENTS.md.`);
    expect(prompt("implement")).toContain("include the todo id in each commit message");
    expect(prompt("review")).toContain("Use the adversarial-review skill on this feature's changes, at most 3 rounds.");
    expect(prompt("review")).toContain("(claude-opus-5.5)");
    expect(prompt("review")).toContain("begin your final reply with REVIEW FAILED: followed by the open findings");
    expect(prompt("validate")).toContain(`Use the validate-acceptance skill to run every acceptance test in ${DIR}acceptance.md and record the results.`);
  });
});
