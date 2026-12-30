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
  effectiveLimits,
  eventSubject,
  formatEvents,
  normalizeConfig,
  normalizeSubject,
  quietFinish,
  DEFAULT_LIMITS,
  FOREVER,
  isMuted,
  MONITOR_MUTES,
  type EventSource,
  muteFor,
  type PipelineTemplate,
} from "../pipelines";

describe("templates", () => {
  it("ships One task, Feature and the three monitors, all valid", () => {
    expect(BUILTIN_TEMPLATES.map((t) => t.id)).toEqual(["one-task", "feature", "ado-pipeline-watch", "pr-reviews", "sync-server"]);
    expect(BUILTIN_TEMPLATES.slice(2).map((t) => [t.topic, t.trigger?.event])).toEqual([
      ["ADO pipelines", "ado_run_failed"], ["PR reviews", "pr_event"], ["Sync server", "sync_problem"],
    ]);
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
      "steps.c: type must be prompt, gate or notify.",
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

describe("monitor templates: triggers, notify-when, Notify steps and limits", () => {
  const watch: PipelineTemplate = {
    id: "watch", name: "Watch", topic: "ADO pipelines",
    inputs: [
      { id: "pipeline", label: "Pipeline link", main: false },
      { id: "schedule", label: "Report schedule", kind: "schedule", default: "days:1@09:00" },
      { id: "triage", label: "Triage", options: [{ value: "on", label: "On" }, { value: "off", label: "Off" }], default: "on" },
    ],
    trigger: { event: "ado_run_failed", subject: "{{inputs.pipeline}}" },
    steps: [
      { id: "triage", type: "prompt", label: "Triage", prompt: "{{events}}", notify: "marker", notify_marker: "ISSUE:", when_input: "triage=on" },
      { id: "post", type: "notify", label: "Post", text: "{{event_count}}: {{events}}", when_input: "triage=off" },
    ],
  };
  const link = "https://dev.azure.com/Contoso/My%20Project/_build?definitionId=42&_a=summary";

  it("derives what an event trigger watches, an ADO link as org/project/definition", () => {
    expect(normalizeSubject("ado_run_failed", link)).toBe("contoso/my project/42");
    expect(normalizeSubject("ado_run_failed", " https://contoso.visualstudio.com/Proj/_build?definitionId=7 ")).toBe("contoso/proj/7");
    expect(normalizeSubject("ado_run_failed", " Contoso/My Project/42/ ")).toBe("contoso/my project/42");
    expect(normalizeSubject("ado_run_failed", "https://example.com/x?definitionId=7")).toBe("https://example.com/x?definitionId=7");
    expect(normalizeSubject("pr_event", " repo-1 ")).toBe("repo-1");
    expect(eventSubject(watch, { pipeline: link })).toBe("contoso/my project/42");
    expect(eventSubject({}, {})).toBeNull();
  });

  it("defaults the inputs, has no main input when the first says so, and subscribes to the trigger", () => {
    const config = defaultConfig(watch, { pipeline: link });
    expect(mainInput(watch)).toBeUndefined();
    expect(config.inputs.triage).toBe("on");
    expect(config.name).toBe("watch");
    expect(config.trigger).toEqual({ source: "ado_run_failed", subject: "contoso/my project/42" });
    expect(validateTemplate(watch)).toEqual([]);
    expect(validateConfig(config)).toEqual([]);
    expect(effectiveLimits(config)).toEqual(DEFAULT_LIMITS);
    expect(effectiveLimits({ trigger: null })).toBeNull();
    expect(effectiveLimits({ limits: { cap24h: 2, timeoutMinutes: 1, keepRuns: 3 } })).toEqual({ cap24h: 2, timeoutMinutes: 1, keepRuns: 3 });
    expect(quietFinish(config)).toBe(true);
    expect(quietFinish(defaultConfig(builtinTemplate("one-task")!, { prompt: "x" }))).toBe(false);
  });

  it("saves the subject from the inputs and leaves a run's events with the run", () => {
    const config = { ...defaultConfig(watch, { pipeline: "" }), inputs: { pipeline: link, triage: "on" }, batch: [] };
    expect(normalizeConfig(config)).toMatchObject({ trigger: { subject: "contoso/my project/42" } });
    expect(normalizeConfig(config).batch).toBeUndefined();
  });

  it("names what is wrong with a trigger, a notify rule, a when_input, options and limits", () => {
    const bad = {
      ...watch, topic: " ", phone: "loud",
      inputs: [{ id: "x", label: "X", options: [{ value: "a", label: "A" }], default: "b", kind: "file" }],
      trigger: { event: "mail", subject: "{{inputs.y}}" },
      steps: [
        { id: "a", type: "prompt", label: "A", prompt: "{{events}}", notify: "marker", level: "loud", when_input: "x=c" },
        { id: "b", type: "gate", label: "B", text: "t", notify: "always", when_input: "nope", inbox: false },
        { id: "c", type: "notify", label: "C", text: " ", entry: "triage" },
        { id: "d", type: "prompt", label: "D", prompt: "p", entry: "report" },
      ],
    } as unknown as PipelineTemplate;
    expect(validateTemplate(bad)).toEqual([
      "topic: give the topic a name, or leave it out.",
      "phone: none, finish or every.",
      "inputs.x: kind must be text, project or schedule.",
      "inputs.x: the default isn't one of its options.",
      "trigger: unknown event source “mail”: sync_problem, pr_event, ado_run_failed.",
      "trigger: unknown placeholder {{inputs.y}}.",
      "steps.a: say which marker notifies (notify_marker).",
      "steps.a: level must be info, needs-you or failure.",
      "steps.a: “c” isn't one of x's options.",
      "steps.b: only a Notify step can stay out of the Inbox (inbox).",
      "steps.b: only a prompt step notifies when its answer says so.",
      "steps.b: when_input must be <input id>=<value> with one of the template's inputs.",
      "steps.c: say what it posts (text).",
      "steps.c: only a prompt step's notice can be a triage entry (entry).",
      "steps.d: entry must be triage; got “report”.",
    ]);
    const config = { ...defaultConfig(watch, { pipeline: link, triage: "maybe", schedule: "30h" }), limits: { cap24h: 0, timeoutMinutes: 2000, keepRuns: 1.5 }, stepNotify: { post: { when: "always" as const }, triage: { when: "marker" as const } } };
    expect(validateConfig(config)).toEqual([
      "Report schedule: Every N hours must be 1 to 23; got '30'.",
      "Triage: choose one of On, Off.",
      "The 24-hour cap must be a whole number from 1 to 1000.",
      "The timeout must be 1 to 1440 minutes.",
      "Keep 1 to 1000 past runs.",
      "Notify: post isn't a prompt step.",
      "Notify: say which marker makes Triage notify.",
    ]);
    expect(validateConfig({ ...defaultConfig(watch), inputs: { pipeline: " ", triage: "on" } })).toEqual(["Fill in what the event trigger watches."]);
    const task = (source: string, subject: string) => validateConfig({ ...defaultConfig(builtinTemplate("one-task")!, { prompt: "x" }), trigger: { source: source as EventSource, subject } });
    expect(task("pr_event", "r")).toEqual([]);
    expect(task("pr_event", "")).toEqual(["Choose the repository to watch."]);
    expect(task("ado_run_failed", "x")).toEqual(["“x” isn't an Azure DevOps pipeline link (…/_build?definitionId=<number>)."]);
    expect(task("sync_problem", "server")).toEqual(["Only the Sync server template runs on a sync server problem: it keeps the monitor key."]);
    expect(task("mail", "x")).toEqual(["Unknown event source “mail”: pr_event, ado_run_failed."]);
    expect(normalizeConfig({ ...defaultConfig(builtinTemplate("one-task")!, { prompt: "x" }), trigger: { source: "ado_run_failed", subject: link } }).trigger).toEqual({ source: "ado_run_failed", subject: "contoso/my project/42" });
    expect(validateConfig({ ...defaultConfig(watch, { pipeline: link }), trigger: { source: "pr_event", subject: "r" } })).toEqual(["This template runs on a failed Azure DevOps pipeline run, not pr_event."]);
  });

  it("formats a run's events, and logs changes to the trigger, limits and notify rules", () => {
    expect(formatEvents([])).toBe("(no events)");
    expect(formatEvents([{ id: 1, source: "pr_event", subject: "r", dedupKey: "k", title: "A comment", payload: { detail: "a\nb" }, at: 1 }, { id: 2, source: "pr_event", subject: "r", dedupKey: "j", title: "A vote", payload: null, at: 2 }]))
      .toBe("1. A comment\n   a\n   b\n2. A vote");
    const before = defaultConfig(watch, { pipeline: link });
    const after = { ...before, trigger: null, limits: { cap24h: 2, timeoutMinutes: 5, keepRuns: 3 }, stepNotify: { triage: { when: "never" as const } } };
    expect(configChanges(before, after)).toEqual([
      "No longer runs on events.",
      "Limits set to 2 event runs a day, 5 minutes a step, 3 runs kept.",
      "Triage notifies never.",
    ]);
    expect(configChanges(after, before)).toEqual([
      "Runs on a failed Azure DevOps pipeline run.",
      "Limits set to 10 event runs a day, 60 minutes a step, 10 runs kept.",
      "Triage notifies when its answer starts with ISSUE:.",
    ]);
    expect(templateFromRun(before, "mine", "Mine")).toMatchObject({ topic: "ADO pipelines", trigger: watch.trigger });
  });
});

describe("monitor mutes and thresholds (C3)", () => {
  const sync = () => defaultConfig(builtinTemplate("sync-server")!);

  it("a kind is muted until its time, a document's kind by its base", () => {
    const config = { ...sync(), mutes: { doc_size: 1_000 } };
    expect(isMuted(config, "doc_size:abc", 999)).toBe(true);
    expect(isMuted(config, "doc_size", 999)).toBe(true);
    expect(isMuted(config, "doc_size:abc", 1_000)).toBe(false);
    expect(isMuted(config, "cpu", 0)).toBe(false);
    expect(isMuted(sync(), "cpu", 0)).toBe(false);
  });

  it("a mute covers its kind and everything under it, part by part, whatever the case", () => {
    const config = { ...sync(), mutes: { vote: FOREVER, "policy:Comment requirements:approved": FOREVER, "comment:Bot": FOREVER } };
    expect(isMuted(config, "vote:Ana:10", 0)).toBe(true);
    expect(isMuted(config, "policy:comment requirements:approved", 0)).toBe(true);
    expect(isMuted(config, "policy:Comment requirements:rejected", 0)).toBe(false);
    expect(isMuted(config, "comment:bot", 0)).toBe(true);
    expect(isMuted(config, "comment:Bottom", 0)).toBe(false);
  });

  it("a PR reviews thread's kinds mute until unmuted", () => {
    const prs = defaultConfig(builtinTemplate("pr-reviews")!, { repository: "p" });
    expect(prs.phone).toBe("none");
    expect(BUILTIN_TEMPLATES.map((t) => defaultConfig(t).phone)).toEqual(["every", "every", "every", "none", "every"]);
    expect(MONITOR_MUTES.pr_event?.kinds.map((k) => k.id)).toEqual(["assigned", "comment", "vote", "policy", "closed"]);
    expect(muteFor(prs, "vote", 100).mutes).toEqual({ vote: FOREVER });
    expect(muteFor({ ...prs, mutes: { vote: FOREVER } }, "vote", 100, null).mutes).toEqual({});
  });

  it("the sync server's kinds mute for 24 hours, dropping ended mutes", () => {
    expect(MONITOR_MUTES.sync_problem?.kinds.map((k) => k.id)).toEqual(["unreachable", "cpu", "memory", "disk", "logins", "doc_size", "doc_growth"]);
    const config = { ...sync(), mutes: { cpu: 5 } };
    expect(muteFor(config, "doc_size", 100).mutes).toEqual({ doc_size: 100 + 24 * 3_600_000 });
    expect(muteFor({ ...config, mutes: { cpu: 500, disk: 1 } }, "disk", 100, null).mutes).toEqual({ cpu: 500 });
  });

  it("mutes and thresholds belong to a template that runs on events, thresholds 0 or more", () => {
    expect(validateConfig({ ...sync(), mutes: { cpu: 5 }, thresholds: { cpuPercent: 90 } })).toEqual([]);
    expect(validateConfig({ ...sync(), thresholds: { cpuPercent: -1 } })).toEqual(["A threshold must be a number of 0 or more."]);
    const plain = defaultConfig(builtinTemplate("one-task")!, { prompt: "x" });
    expect(validateConfig({ ...plain, mutes: { cpu: 5 } })).toEqual(["Mutes and thresholds are for a template that runs on events."]);
  });

  it("settings that leave no step to run say what would change that", () => {
    const watch = (inputs: Record<string, string>, skip: Record<string, boolean>) =>
      validateConfig({ ...defaultConfig(builtinTemplate("ado-pipeline-watch")!, { pipeline: "o/p/1", ...inputs }), skip });
    expect(watch({ triage: "on" }, { triage: true })).toEqual(["No step would run with these settings: turn on “Triage”, or set “Triage” to “Off: just tell me”."]);
    expect(watch({ triage: "off" }, { notify: true })).toEqual(["No step would run with these settings: turn on “Failures”, or set “Triage” to “On: an agent looks at the failures”."]);
    expect(watch({ triage: "off" }, { triage: true })).toEqual([]);
    expect(watch({ triage: "maybe" }, {})).toEqual([expect.stringMatching(/^Triage: choose one of/)]);
  });

  it("a mute's change is logged", () => {
    expect(configChanges(sync(), { ...sync(), mutes: { cpu: 5 } })).toEqual(["Mutes changed."]);
    expect(configChanges(sync(), { ...sync(), thresholds: { cpuPercent: 90 } })).toEqual(["Thresholds changed."]);
  });
});

it("a skill is one skill's name, on a prompt step", () => {
  const at = (step: object) => validateTemplate({ id: "x", name: "X", inputs: [], steps: [{ id: "a", label: "A", ...step }] } as unknown as PipelineTemplate);
  expect(at({ type: "prompt", prompt: "Go", skill: "plugin:some-skill" })).toEqual([]);
  expect(at({ type: "prompt", prompt: "Go", skill: "use this one" })).toEqual(["steps.a: skill must be one skill's name."]);
  expect(at({ type: "gate", text: "OK?", skill: "cfv" })).toEqual(["steps.a: only a prompt step uses a skill."]);
});

it("the main input can't be optional", () => {
  const at = (inputs: object[]) => validateTemplate({ id: "x", name: "X", inputs, steps: [{ id: "a", label: "A", type: "prompt", prompt: "Go" }] } as unknown as PipelineTemplate);
  expect(at([{ id: "task", label: "Task", optional: true }])).toEqual(["inputs.task: the main input can't be optional."]);
  expect(at([{ id: "task", label: "Task" }, { id: "who", label: "Who", optional: true }])).toEqual([]);
});
