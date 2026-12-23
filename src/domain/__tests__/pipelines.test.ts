import { describe, expect, it } from "vitest";
import {
  addEventPrompt,
  quickAdd,
  quickAddsFor,
  renameEventPromptAt,
  BUILTIN_TEMPLATES,
  builtinTemplate,
  configChanges,
  defaultConfig,
  deriveName,
  isSkipped,
  mainInput,
  render,
  templateFromRun,
  validateConfig,
  validateEventPrompts,
  validateTemplate,
  whenOptions,
  type PipelineTemplate,
} from "../pipelines";

describe("templates", () => {
  it("ships One task and Feature, both valid", () => {
    expect(BUILTIN_TEMPLATES.map((t) => t.id)).toEqual(["one-task", "feature"]);
    for (const template of BUILTIN_TEMPLATES) expect(validateTemplate(template)).toEqual([]);
    expect(mainInput(builtinTemplate("feature")!)?.id).toBe("idea");
  });

  it("names exactly what is wrong", () => {
    const bad = {
      id: "Bad Id", name: " ", inputs: [{ id: "x", label: "X" }, { id: "x", label: "" }],
      steps: [
        { id: "a", type: "prompt", label: "A", prompt: "Use {{inputs.y}} and {{secret}}", retries: 9 },
        { id: "a", type: "gate", label: "", text: "" },
        { id: "c", type: "shell", label: "C" },
        { id: "d", type: "gate", label: "D", text: "t", optional: false, skip: true },
      ],
      events: [{ id: "e", when: "after:nope", text: "x" }],
    } as unknown as PipelineTemplate;
    expect(validateTemplate(bad)).toEqual([
      "id: use lowercase letters, digits and dashes.",
      "name: give the template a name.",
      "inputs: “x” is used twice.",
      "inputs.x: give it a label.",
      "steps.a: retries must be 0 to 3.",
      "steps.a: unknown placeholder {{inputs.y}}.",
      "steps.a: unknown placeholder {{secret}}.",
      "steps.a: the id is used twice.",
      "steps.a: give it a label.",
      "steps.a: say what the gate waits for.",
      "steps.c: type must be prompt or gate.",
      "steps.d: a step that can't be skipped can't be skipped by default.",
      "e runs after nope, which isn't a prompt step.",
    ]);
    expect(validateTemplate({ id: "x", name: "X", inputs: [], steps: [] })).toContain("steps: a template needs at least one step.");
  });

  it("fills placeholders", () => {
    const config = { inputs: { idea: "A <b> & \"quote\"" }, name: "a-b" };
    expect(render("{{name}} in {{dir}}: {{inputs.idea}} by {{implementer}} {{other}}", config)).toBe("a-b in files/features/a-b/: A <b> & \"quote\" by this session's model {{other}}");
    expect(render("{{ implementer }}", config, "gpt-x")).toBe("gpt-x");
  });
});

describe("a run's settings", () => {
  const feature = builtinTemplate("feature")!;

  it("defaults from the template and names the run from its main input", () => {
    const config = defaultConfig(feature, { idea: "Añadir el comando npx" });
    expect(config.name).toBe("anadir-el-comando-npx");
    expect(isSkipped(config, feature.steps.find((s) => s.id === "plan-gate")!)).toBe(true);
    expect(deriveName("!!!")).toBe("run");
  });

  it("refuses what can't run", () => {
    const config = defaultConfig(feature, {});
    expect(validateConfig({ ...config, name: "Bad Name", skip: { "ship-gate": true } })).toEqual(["Fill in “Idea”.", "The name may only use lowercase letters, digits and dashes.", "Before ship can't be skipped."]);
    const one = defaultConfig(builtinTemplate("one-task")!, { prompt: "x" });
    expect(validateConfig({ ...one, skip: { task: true } })).toEqual(["At least one step must run."]);
  });

  it("offers triggers from the template's prompt steps", () => {
    const labels = whenOptions([{ id: "a", when: "run:finish", text: "x" }, { id: "b", when: "run:finish", text: "y" }], feature.steps, "a").map((o) => o.label);
    expect(labels[0]).toBe("after Grill");
    expect(labels).toContain("when the run finishes");
    expect(labels).toContain("after event prompt b");
    expect(labels).not.toContain("after event prompt a");
    expect(validateEventPrompts([{ id: "a", when: "event:b", text: "x" }, { id: "b", when: "event:a", text: "y" }], [])).toEqual(["These event prompts chain in a cycle: a → b → a"]);
  });

  it("describes edits and saves a run as a template", () => {
    const before = defaultConfig(feature, { idea: "x" });
    const after = { ...before, skip: { grill: true, "plan-gate": false }, stepModels: { review: "gpt-6" }, phone: "none" as const, events: [{ id: "push", when: "after:implement" as const, text: "git push" }] };
    expect(configChanges(before, after)).toEqual([
      "Phone notifications set to None.",
      "Grill set to Skip.",
      "Plan turned on.",
      "Model for Review set to gpt-6.",
      "Event prompt push added (after Implement).",
    ]);
    const saved = templateFromRun(after, "my-feature", "My feature");
    expect(validateTemplate(saved)).toEqual([]);
    expect(saved.steps.find((s) => s.id === "grill")?.skip).toBe(true);
    expect(saved.steps.find((s) => s.id === "plan-gate")?.skip).toBeUndefined();
    expect(saved.steps.find((s) => s.id === "review")).toMatchObject({ model: "gpt-6" });
    expect(saved.events).toEqual(after.events);
    expect(saved.builtin).toBeUndefined();
  });
});

describe("event prompt editing", () => {
  it("adds prompts with fresh ids, quick-adds that fit the template, and renames chains", () => {
    const one = addEventPrompt(addEventPrompt([]));
    expect(one.map((e) => e.id)).toEqual(["prompt-1", "prompt-2"]);
    const feature = BUILTIN_TEMPLATES.find((t) => t.id === "feature")!;
    const oneTask = BUILTIN_TEMPLATES.find((t) => t.id === "one-task")!;
    expect(quickAddsFor(feature.steps).map((q) => q.id)).toContain("draft-pr");
    expect(quickAddsFor(oneTask.steps).map((q) => q.id)).not.toContain("draft-pr");
    const pushed = quickAdd(quickAdd([], "push"), "push");
    expect(pushed.map((e) => e.id)).toEqual(["push", "push-2"]);
    expect(quickAdd(pushed, "nope")).toBe(pushed);
    const chained = [{ id: "a", when: "run:finish" as const, text: "x" }, { id: "b", when: "event:a" as const, text: "y" }];
    expect(renameEventPromptAt(chained, 0, "first")[1].when).toBe("event:first");
    expect(renameEventPromptAt(chained, 5, "z")).toBe(chained);
    const shared = [...chained, { id: "a", when: "run:wait" as const, text: "z" }];
    expect(renameEventPromptAt(shared, 0, "first")[1].when).toBe("event:a");
  });
});
