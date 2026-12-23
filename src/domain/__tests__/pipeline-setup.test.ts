import { describe, expect, it, vi } from "vitest";
import { applySetup, configOf, defaultSetup, setupProblem, usableTemplates, withMainInput } from "../pipeline-setup";
import { BUILTIN_TEMPLATES, type TemplateEntry } from "../pipelines";

const entries: TemplateEntry[] = [
  ...BUILTIN_TEMPLATES.map((t) => ({ id: t.id, name: t.name, builtin: true, path: null, template: t, errors: [] })),
  { id: "broken", name: "broken", builtin: false, path: "x", template: null, errors: ["steps: required"] },
];

const port = () => ({ configure: vi.fn(async () => ({})), start: vi.fn(async () => ({ id: "r1" }) as never) });

describe("pipeline setup", () => {
  it("preselects One task, and carries a brief into the chosen template's main input", () => {
    const setup = defaultSetup();
    expect(setup.templateId).toBe("one-task");
    expect(withMainInput(setup, entries, "Summarise").inputs).toEqual({ prompt: "Summarise" });
    expect(withMainInput({ ...setup, templateId: "feature" }, entries, "Dark mode").inputs).toEqual({ idea: "Dark mode" });
    expect(withMainInput({ ...setup, templateId: "broken" }, entries, "x").inputs).toEqual({});
    expect(usableTemplates(entries).map((e) => e.id)).toEqual(["one-task", "feature"]);
  });

  it("names what is missing: a template, an input, a step, a schedule", () => {
    expect(setupProblem({ ...defaultSetup(), templateId: "broken" }, entries)).toBe("Choose a template.");
    expect(setupProblem(defaultSetup(), entries)).toBe("Fill in Prompt.");
    expect(setupProblem({ ...defaultSetup({ prompt: "Go" }), startAt: "nope" }, entries)).toMatch(/nope/);
    expect(setupProblem({ ...defaultSetup({ prompt: "Go" }), when: "schedule", frequency: { kind: "interval", minutes: 1 } }, entries)).toMatch(/5 minutes/);
    expect(setupProblem(defaultSetup({ prompt: "Go" }), entries)).toBeNull();
    // Starting at a later step is for a run that starts now; Run and schedules start at the first.
    expect(setupProblem({ ...defaultSetup({ prompt: "Go" }), startAt: "task", when: "manual" }, entries)).toMatch(/start now/);
    expect(() => configOf({ ...defaultSetup(), templateId: "broken" }, entries)).toThrow();
  });

  it("starts now, waits for Run, or schedules", async () => {
    const now = port();
    expect(await applySetup(now, "w", { ...defaultSetup({ prompt: " Go " }) }, entries)).toEqual({ id: "r1" });
    expect(now.start).toHaveBeenCalledWith("w", expect.objectContaining({ inputs: { prompt: "Go" } }), null);
    const manual = port();
    expect(await applySetup(manual, "w", { ...defaultSetup({ prompt: "Go" }), when: "manual" }, entries)).toBeNull();
    expect(manual.start).not.toHaveBeenCalled();
    expect(manual.configure).toHaveBeenCalledWith("w", expect.objectContaining({ inputs: { prompt: "Go" } }), null);
    const scheduled = port();
    const frequency = { kind: "interval", minutes: 30 } as const;
    await applySetup(scheduled, "w", { ...defaultSetup({ prompt: "Go" }), when: "schedule", frequency }, entries);
    expect(scheduled.configure).toHaveBeenCalledWith("w", expect.anything(), frequency);
    expect(scheduled.start).not.toHaveBeenCalled();
    await expect(applySetup(port(), "w", defaultSetup(), entries)).rejects.toThrow("Fill in Prompt.");
  });
});
