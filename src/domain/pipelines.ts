/**
 * Pipelines (ADR 064): templates, a run's config, and their validation. No
 * UI here. Templates are JSON for the frontend; the native side reads the
 * YAML files in ~/.workstreams/pipelines/ and checks them with the same rules
 * (`src-tauri/src/pipeline_templates.rs`). The built-ins are shared JSON.
 */
import type { ScheduleFrequency } from "./schedules";
import builtins from "./pipeline-templates.json";

export type StepState = "not_started" | "running" | "waiting" | "done" | "failed" | "skipped";
export type PhoneNotify = "none" | "finish" | "every";
/** `after:<step id>`, a run trigger, or `event:<prompt id>` (after that event prompt). */
export type EventWhen = "run:wait" | "run:fail" | "run:finish" | `after:${string}` | `event:${string}`;

export interface EventPrompt {
  id: string;
  when: EventWhen;
  text: string;
}

export interface TemplateInput {
  id: string;
  label: string;
  multiline?: boolean;
  /** The input a brief, or the one box, fills. */
  main?: boolean;
}

interface StepBase {
  id: string;
  label: string;
  /** Whether a run may skip it; a gate that may not is always on. */
  optional?: boolean;
  /** Skipped unless a run turns it on. */
  skip?: boolean;
}

export interface PromptStep extends StepBase {
  type: "prompt";
  prompt: string;
  /** Used instead when the gate right after this step is off. */
  unattended?: string;
  /** The skill the prompt invokes, for display. */
  skill?: string;
  model?: string;
  /** Overrides the run's "Let the agent stop and ask me". */
  may_ask?: boolean;
  /** Automatic retries when the step crashes (default 1). */
  retries?: number;
  /** An answer starting with this fails the step. */
  fail_marker?: string;
  /** Session files that must exist when the step ends (`{{dir}}acceptance.md`). */
  requires?: string[];
  /** Session files it writes: a run started after it shows whether they exist. */
  produces?: string[];
}

export interface GateStep extends StepBase {
  type: "gate";
  text: string;
  /** Where the Plan tile reviews what it waits for. */
  review?: "grill" | "acceptance" | "plan" | "changes";
}

export type TemplateStep = PromptStep | GateStep;

export interface PipelineTemplate {
  id: string;
  name: string;
  description?: string;
  inputs: TemplateInput[];
  steps: TemplateStep[];
  events?: EventPrompt[];
  /** Shipped with the app: not edited in place. */
  builtin?: boolean;
  /** Where a template file lives. */
  path?: string | null;
}

/** A template as listed: valid, or with why it can't start. */
export interface TemplateEntry {
  id: string;
  name: string;
  builtin: boolean;
  path: string | null;
  template: PipelineTemplate | null;
  errors: string[];
}

/** One run's settings: the template as it was when the run started, and your choices. */
export interface PipelineConfig {
  template: PipelineTemplate;
  inputs: Record<string, string>;
  /** Names the feature folder (`{{name}}`); a slug. */
  name: string;
  /** Null: the project's default (no `--model`). */
  model: string | null;
  stepModels: Record<string, string>;
  /** Per step: true skips it, false runs a step the template skips by default. */
  skip: Record<string, boolean>;
  agentMayAsk: boolean;
  phone: PhoneNotify;
  events: EventPrompt[];
}

export const BUILTIN_TEMPLATES: readonly PipelineTemplate[] = (builtins.templates as PipelineTemplate[]).map((t) => ({ ...t, builtin: true, path: null }));
export const DEFAULT_TEMPLATE_ID = "one-task";

export const STEP_STATE_LABELS: Record<StepState, string> = {
  not_started: "not started",
  running: "running",
  waiting: "waiting for you",
  done: "done",
  failed: "failed",
  skipped: "skipped",
};

export const PHONE_LABELS: Record<PhoneNotify, string> = {
  none: "None",
  finish: "Only when the run finishes or fails",
  every: "Every gate, question and failure, and when it finishes",
};

export const builtinTemplate = (id: string): PipelineTemplate | undefined => BUILTIN_TEMPLATES.find((t) => t.id === id);

export function mainInput(template: Pick<PipelineTemplate, "inputs">): TemplateInput | undefined {
  return template.inputs.find((i) => i.main) ?? template.inputs[0];
}

/** A slug from text's first words: a run's name and its feature folder. */
export function deriveName(text: string): string {
  const words = text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return words.slice(0, 5).join("-") || "run";
}

export function defaultConfig(template: PipelineTemplate, inputs: Record<string, string> = {}): PipelineConfig {
  const main = mainInput(template);
  return {
    template: structuredClone(template),
    inputs: { ...inputs },
    name: deriveName((main && inputs[main.id]) || template.name),
    model: null,
    stepModels: {},
    skip: {},
    agentMayAsk: true,
    phone: "every",
    events: structuredClone(template.events ?? []),
  };
}

export const stepById = (config: Pick<PipelineConfig, "template">, id: string): TemplateStep | undefined => config.template.steps.find((s) => s.id === id);
export const stepLabel = (config: Pick<PipelineConfig, "template">, id: string): string => stepById(config, id)?.label ?? id;

/** Whether a run skips a step: its choice, or the template's default. */
export function isSkipped(config: Pick<PipelineConfig, "skip">, step: TemplateStep): boolean {
  return config.skip[step.id] ?? step.skip ?? false;
}

export function stepModel(config: PipelineConfig, step: TemplateStep): string | null {
  return config.stepModels[step.id]?.trim() || (step.type === "prompt" ? step.model?.trim() : undefined) || config.model?.trim() || null;
}

const PLACEHOLDER = /\{\{\s*([a-z]+(?:\.[A-Za-z0-9_-]+)?)\s*\}\}/g;

/** Fills a template's placeholders; unknown ones stay as they are (validation names them). */
export function render(text: string, config: Pick<PipelineConfig, "inputs" | "name">, implementer: string | null = null): string {
  return text.replace(PLACEHOLDER, (whole, key: string) => {
    if (key === "name") return config.name;
    if (key === "dir") return `files/features/${config.name}/`;
    if (key === "implementer") return implementer ?? "this session's model";
    if (key.startsWith("inputs.")) return config.inputs[key.slice("inputs.".length)] ?? "";
    return whole;
  });
}

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const EVENT_ID = /^[A-Za-z0-9_-]+$/;

/** Why a template can't be used; empty when it can (mirrors pipeline_templates.rs). */
export function validateTemplate(template: PipelineTemplate): string[] {
  const problems: string[] = [];
  if (!SLUG.test(template.id ?? "")) problems.push("id: use lowercase letters, digits and dashes.");
  if (!template.name?.trim()) problems.push("name: give the template a name.");
  const inputs = new Set<string>();
  for (const input of template.inputs ?? []) {
    if (!SLUG.test(input.id ?? "")) problems.push(`inputs: “${input.id}” isn't a valid id.`);
    if (inputs.has(input.id)) problems.push(`inputs: “${input.id}” is used twice.`);
    inputs.add(input.id);
    if (!input.label?.trim()) problems.push(`inputs.${input.id}: give it a label.`);
  }
  if (!template.steps?.length) problems.push("steps: a template needs at least one step.");
  const ids = new Set<string>();
  for (const step of template.steps ?? []) {
    const where = `steps.${step.id ?? "?"}`;
    if (!SLUG.test(step.id ?? "")) problems.push(`${where}: use lowercase letters, digits and dashes for the id.`);
    if (ids.has(step.id)) problems.push(`${where}: the id is used twice.`);
    ids.add(step.id);
    if (!step.label?.trim()) problems.push(`${where}: give it a label.`);
    if (step.type === "prompt") {
      if (!step.prompt?.trim()) problems.push(`${where}: the prompt is empty.`);
      if (step.retries !== undefined && !(Number.isInteger(step.retries) && step.retries >= 0 && step.retries <= 3)) problems.push(`${where}: retries must be 0 to 3.`);
      for (const text of [step.prompt, step.unattended, ...(step.requires ?? []), ...(step.produces ?? [])]) {
        for (const [, key] of (text ?? "").matchAll(PLACEHOLDER)) {
          const known = key === "name" || key === "dir" || key === "implementer" || (key.startsWith("inputs.") && inputs.has(key.slice(7)));
          if (!known) problems.push(`${where}: unknown placeholder {{${key}}}.`);
        }
      }
    } else if (step.type === "gate") {
      if (!step.text?.trim()) problems.push(`${where}: say what the gate waits for.`);
    } else problems.push(`${where}: type must be prompt or gate.`);
    if (step.skip && step.optional === false) problems.push(`${where}: a step that can't be skipped can't be skipped by default.`);
  }
  return [...problems, ...validateEventPrompts(template.events ?? [], template.steps ?? [])];
}

/** Why a run's settings can't be saved; empty when they can. */
export function validateConfig(config: PipelineConfig): string[] {
  const problems: string[] = [];
  const main = mainInput(config.template);
  if (main && !config.inputs[main.id]?.trim()) problems.push(`Fill in “${main.label}”.`);
  if (!SLUG.test(config.name)) problems.push("The name may only use lowercase letters, digits and dashes.");
  for (const step of config.template.steps) {
    if (config.skip[step.id] && step.optional === false) problems.push(`${step.label} can't be skipped.`);
  }
  if (config.template.steps.every((s) => isSkipped(config, s))) problems.push("At least one step must run.");
  return [...problems, ...validateEventPrompts(config.events, config.template.steps)];
}

const RUN_WHEN: Record<string, string> = {
  "run:wait": "when waiting for me",
  "run:fail": "when the run fails",
  "run:finish": "when the run finishes",
};

export function whenLabel(when: EventWhen, steps: readonly TemplateStep[] = []): string {
  if (when.startsWith("event:")) return `after event prompt ${when.slice(6)}`;
  if (when.startsWith("after:")) return `after ${steps.find((s) => s.id === when.slice(6))?.label ?? when.slice(6)}`;
  return RUN_WHEN[when] ?? when;
}

export function whenOptions(events: EventPrompt[], steps: readonly TemplateStep[], selfId: string): Array<{ value: EventWhen; label: string }> {
  const after = steps.filter((s) => s.type === "prompt").map((s) => `after:${s.id}` as EventWhen);
  const chained = events.filter((e) => e.id !== selfId && e.id.trim()).map((e) => `event:${e.id}` as EventWhen);
  return [...after, ...(Object.keys(RUN_WHEN) as EventWhen[]), ...chained].map((value) => ({ value, label: whenLabel(value, steps) }));
}

/** Why a set of event prompts can't be saved; empty when it can. */
export function validateEventPrompts(events: EventPrompt[], steps: readonly TemplateStep[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const event of events) {
    const id = event.id.trim();
    if (!id) {
      if (!problems.includes("Every event prompt needs an id.")) problems.push("Every event prompt needs an id.");
      continue;
    }
    if (!EVENT_ID.test(id)) problems.push(`The id ${id} may only use letters, digits, dashes and underscores.`);
    if (ids.has(id)) problems.push(`The id ${id} is used twice.`);
    ids.add(id);
    if (!event.text.trim()) problems.push(`Event prompt ${id} has no prompt.`);
    if (event.when.startsWith("after:") && !steps.some((s) => s.id === event.when.slice(6) && s.type === "prompt")) problems.push(`${id} runs after ${event.when.slice(6)}, which isn't a prompt step.`);
    else if (!event.when.startsWith("after:") && !event.when.startsWith("event:") && !(event.when in RUN_WHEN)) problems.push(`${id} has an unknown trigger.`);
  }
  if (problems.length > 0) return problems;
  const parent = new Map<string, string>();
  for (const event of events) {
    if (!event.when.startsWith("event:")) continue;
    const target = event.when.slice(6);
    if (!ids.has(target)) problems.push(`${event.id} runs after ${target}, which doesn't exist.`);
    else parent.set(event.id, target);
  }
  if (problems.length > 0) return problems;
  for (const event of events) {
    const path = [event.id];
    let at = parent.get(event.id);
    while (at !== undefined) {
      path.push(at);
      if (at === event.id) return [`These event prompts chain in a cycle: ${path.join(" → ")}`];
      if (path.length > events.length + 1) break;
      at = parent.get(at);
    }
  }
  return [];
}

/** One log line per change between two configs, for the settings' edits. */
export function configChanges(before: PipelineConfig, after: PipelineConfig): string[] {
  const out: string[] = [];
  if (before.agentMayAsk !== after.agentMayAsk) out.push(`“Let the agent stop and ask me” turned ${after.agentMayAsk ? "on" : "off"}.`);
  if (before.phone !== after.phone) out.push(`Phone notifications set to ${PHONE_LABELS[after.phone]}.`);
  for (const step of after.template.steps) {
    if (isSkipped(before, step) !== isSkipped(after, step)) out.push(`${step.label} ${isSkipped(after, step) ? "set to Skip" : "turned on"}.`);
    if ((before.stepModels[step.id] ?? "") !== (after.stepModels[step.id] ?? "")) out.push(`Model for ${step.label} set to ${after.stepModels[step.id] || "the run's model"}.`);
  }
  if ((before.model ?? "") !== (after.model ?? "")) out.push(`Model set to ${after.model || "the project default"}.`);
  for (const event of after.events) {
    const old = before.events.find((e) => e.id === event.id);
    if (!old) out.push(`Event prompt ${event.id} added (${whenLabel(event.when, after.template.steps)}).`);
    else if (old.when !== event.when || old.text !== event.text) out.push(`Event prompt ${event.id} changed.`);
  }
  for (const event of before.events) if (!after.events.some((e) => e.id === event.id)) out.push(`Event prompt ${event.id} removed.`);
  return out;
}

/** A run's steps as a template for "Save as template": your skips and models become its defaults. */
export function templateFromRun(config: PipelineConfig, id: string, name: string): PipelineTemplate {
  const steps = config.template.steps.map((step) => {
    const copy: TemplateStep = structuredClone(step);
    const skip = isSkipped(config, step);
    if (skip) copy.skip = true;
    else delete copy.skip;
    const model = config.stepModels[step.id]?.trim();
    if (model && copy.type === "prompt") copy.model = model;
    return copy;
  });
  return { id, name, description: config.template.description, inputs: structuredClone(config.template.inputs), steps, events: structuredClone(config.events) };
}

/** A workstream's pipeline: what its next run starts with, and its schedule (`Pipeline` in Rust). */
export interface PipelineSettings {
  workstreamId: string;
  config: PipelineConfig;
  frequency: ScheduleFrequency | null;
  paused: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  /** ok, skipped or failed. */
  lastResult: string | null;
  lastError: string | null;
  failures: number;
  revision: number;
}

/** Models offered for a run and its steps (any name can be typed). */
export const MODEL_SUGGESTIONS = ["claude-opus-5.5", "claude-sonnet-5.5", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"];

function uniqueEventId(events: EventPrompt[], base: string): string {
  if (!events.some((e) => e.id === base)) return base;
  let n = 2;
  while (events.some((e) => e.id === `${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

export function addEventPrompt(events: EventPrompt[]): EventPrompt[] {
  let n = events.length + 1;
  while (events.some((e) => e.id === `prompt-${n}`)) n += 1;
  return [...events, { id: `prompt-${n}`, when: "run:finish", text: "" }];
}

/** The event prompts feature runs offered (ADR 049), for a run's settings. */
export const QUICK_ADD: readonly EventPrompt[] = [
  { id: "draft-pr", when: "after:plan", text: "Create a draft PR for this branch, with spec.md as its description." },
  { id: "push", when: "run:finish", text: "Push the branch." },
  { id: "ready", when: "run:finish", text: "Mark the PR for this branch ready for review." },
  { id: "deploy", when: "run:finish", text: "Run the repo's release workflow and report its result." },
  { id: "phone-summary", when: "run:finish", text: "Send me a short summary of this run on my phone (companion-reply skill)." },
];

/** Quick adds that fit a template: an "after" one only when it has that step. */
export function quickAddsFor(steps: readonly TemplateStep[]): EventPrompt[] {
  return QUICK_ADD.filter((q) => !q.when.startsWith("after:") || steps.some((s) => s.type === "prompt" && s.id === q.when.slice(6)));
}

export function quickAdd(events: EventPrompt[], key: string): EventPrompt[] {
  const template = QUICK_ADD.find((q) => q.id === key);
  if (!template) return events;
  return [...events, { ...template, id: uniqueEventId(events, template.id) }];
}

/** Renames the prompt at `index`; prompts chained to it follow unless another prompt still has the old id. */
export function renameEventPromptAt(events: EventPrompt[], index: number, to: string): EventPrompt[] {
  const from = events[index]?.id;
  if (from === undefined) return events;
  const shared = events.some((e, i) => i !== index && e.id === from);
  return events.map((e, i) => ({
    ...e,
    id: i === index ? to : e.id,
    when: !shared && e.when === `event:${from}` ? (`event:${to}` as EventWhen) : e.when,
  }));
}
