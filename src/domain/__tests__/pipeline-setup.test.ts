import { describe, expect, it, vi } from "vitest";
import { applySetup, chooseTemplate, configOf, defaultSetup, setupProblem, usableTemplates, withMainInput, type PipelineSetup } from "../pipeline-setup";
import { BUILTIN_TEMPLATES, EVENT_CHOICES, type EventTrigger, type PipelineConfig, type TemplateEntry } from "../pipelines";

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
    expect(usableTemplates(entries).map((e) => e.id)).toEqual(["one-task", "feature", "ado-pipeline-watch", "pr-reviews", "sync-server"]);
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

describe("monitor templates in the setup", () => {
  it("fills a template's defaults, runs on its events and subscribes only then", async () => {
    const watch = chooseTemplate(defaultSetup(), entries, "ado-pipeline-watch");
    expect(watch).toMatchObject({ templateId: "ado-pipeline-watch", when: "event", inputs: { branches: "default", mode: "failures", triage: "on" } });
    expect(setupProblem(watch, entries)).toBe("Fill in Pipeline link.");
    const link = { ...watch, inputs: { ...watch.inputs, pipeline: "https://dev.azure.com/o/p/_build?definitionId=3" } };
    expect(setupProblem(link, entries)).toBeNull();
    expect(configOf(link, entries).trigger).toEqual({ source: "ado_run_failed", subject: "o/p/3" });
    expect(configOf({ ...link, when: "manual" }, entries).trigger).toBeUndefined();
    expect(chooseTemplate(watch, entries, "one-task").when).toBe("now");
    const p = port();
    expect(await applySetup(p, "w", link, entries)).toBeNull();
    expect(p.configure).toHaveBeenCalledWith("w", expect.objectContaining({ trigger: { source: "ado_run_failed", subject: "o/p/3" } }), null);
    expect(p.start).not.toHaveBeenCalled();
  });
});

describe("an event picked for a template without a trigger", () => {
  const LINK = "https://dev.azure.com/O/P/_build?definitionId=3";
  const onEvent = (trigger: EventTrigger | null, prompt = "Look into it"): PipelineSetup => ({ ...defaultSetup({ prompt }), when: "event", trigger });

  it("asks for the event and what to watch, and leaves the sync server to its own template", () => {
    expect(setupProblem(onEvent(null), entries)).toBe("Choose the event that starts it, and what to watch.");
    expect(setupProblem(onEvent({ source: "pr_event", subject: " " }), entries)).toBe("Choose the repository to watch.");
    expect(setupProblem(onEvent({ source: "ado_run_failed", subject: "" }), entries)).toBe("Fill in the link of the pipeline to watch.");
    expect(setupProblem(onEvent({ source: "ado_run_failed", subject: "nightly" }), entries)).toMatch(/“nightly” isn't an Azure DevOps pipeline link/);
    expect(setupProblem(onEvent({ source: "sync_problem", subject: "server" }), entries)).toMatch(/Sync server template/);
    expect(setupProblem(onEvent({ source: "ado_run_failed", subject: LINK }), entries)).toBeNull();
    expect(EVENT_CHOICES).toEqual(["pr_event", "ado_run_failed"]);
  });

  it("subscribes the thread, waits for an event, and keeps the main input as its task", async () => {
    const p = port();
    expect(await applySetup(p, "w", onEvent({ source: "ado_run_failed", subject: LINK }), entries)).toBeNull();
    expect(p.start).not.toHaveBeenCalled();
    expect(p.configure).toHaveBeenCalledWith("w", expect.objectContaining({ inputs: { prompt: "Look into it" }, trigger: { source: "ado_run_failed", subject: "o/p/3" } }), null);
    expect(configOf({ ...onEvent({ source: "pr_event", subject: "r" }), when: "manual" }, entries).trigger).toBeUndefined();
  });

  it("changes what an existing thread watches and keeps its other settings", () => {
    const previous = { ...configOf(onEvent({ source: "pr_event", subject: "repo-1" }), entries), phone: "none" as const, limits: { cap24h: 3, timeoutMinutes: 5, keepRuns: 2 } };
    expect(configOf(onEvent({ source: "pr_event", subject: "repo-2" }), entries, previous)).toEqual({ ...previous, trigger: { source: "pr_event", subject: "repo-2" } });
  });

  it("follows to another template without a trigger, and a template's own event always wins", () => {
    const picked = onEvent({ source: "pr_event", subject: "repo-1" });
    expect(chooseTemplate(picked, entries, "feature")).toMatchObject({ when: "event", trigger: { source: "pr_event", subject: "repo-1" } });
    const watch = chooseTemplate({ ...picked, inputs: { pipeline: LINK } }, entries, "ado-pipeline-watch");
    expect(configOf(watch, entries).trigger).toEqual({ source: "ado_run_failed", subject: "o/p/3" });
  });
});

describe("changing a monitor thread", () => {
  it("keeps its mutes and thresholds when its template stays, and drops them for another", async () => {
    const sync = chooseTemplate(defaultSetup(), entries, "sync-server");
    const previous = { ...configOf(sync, entries), mutes: { cpu: 9 }, thresholds: { cpuPercent: 90 } };
    const same = port();
    await applySetup(same, "w", { ...sync, inputs: { key: "new" } }, entries, previous);
    expect(same.configure).toHaveBeenCalledWith("w", expect.objectContaining({ inputs: { key: "new" }, mutes: { cpu: 9 }, thresholds: { cpuPercent: 90 } }), null);
    const other = port();
    await applySetup(other, "w", { ...defaultSetup({ prompt: "Go" }), when: "manual" }, entries, previous);
    expect(other.configure).toHaveBeenCalledWith("w", expect.not.objectContaining({ mutes: expect.anything() }), null);
  });

  it("changes only the inputs and when it runs on the same template: every other setting stays", async () => {
    const watch = chooseTemplate(defaultSetup({ pipeline: "https://dev.azure.com/o/p/_build?definitionId=3" }), entries, "ado-pipeline-watch");
    const previous: PipelineConfig = {
      ...configOf(watch, entries), phone: "none", model: "gpt-6-sol", stepModels: { triage: "gpt-6-luna" }, agentMayAsk: false, skip: { notify: true },
      limits: { cap24h: 3, timeoutMinutes: 5, keepRuns: 2 }, stepNotify: { triage: { when: "always" } }, mutes: { x: 9 },
    };
    const p = port();
    await applySetup(p, "w", { ...watch, inputs: { ...watch.inputs, pipeline: "https://dev.azure.com/o/p/_build?definitionId=4" } }, entries, previous);
    expect(p.configure).toHaveBeenCalledWith("w", { ...previous, inputs: { ...previous.inputs, pipeline: "https://dev.azure.com/o/p/_build?definitionId=4" }, trigger: { source: "ado_run_failed", subject: "o/p/4" } }, null);
  });

  it("names the run after a new main input, and keeps the name otherwise", () => {
    const task = defaultSetup({ prompt: "Write the notes" });
    const previous = { ...configOf(task, entries), name: "my-notes" };
    expect(configOf(task, entries, previous).name).toBe("my-notes");
    expect(configOf({ ...task, inputs: { prompt: "Another thing" } }, entries, previous).name).toBe("another-thing");
  });
});

it("an optional input can be left empty; the others can't", () => {
  const inputs = [{ id: "task", label: "Task" }, { id: "who", label: "Reviewer", optional: true }, { id: "key", label: "Key" }];
  const template = { ...BUILTIN_TEMPLATES[0], id: "mine", inputs };
  const entries = [{ id: "mine", name: "Mine", builtin: false, path: null, template, errors: [] }];
  const setup = (given: Record<string, string>) => ({ ...defaultSetup(given), templateId: "mine" });
  expect(setupProblem(setup({ task: "Go" }), entries)).toBe("Fill in Key.");
  expect(setupProblem(setup({ task: "Go", key: "k" }), entries)).toBeNull();
});
