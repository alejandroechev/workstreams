/**
 * Pipelines (ADR 064): templates, a run's config, and their validation. No
 * UI here. Templates are JSON for the frontend; the native side reads the
 * YAML files in ~/.workstreams/pipelines/ and checks them with the same rules
 * (`src-tauri/src/pipeline_templates.rs`). The built-ins are shared JSON.
 */
import type { ScheduleFrequency } from "./schedules";
import builtins from "./pipeline-templates.json";
import { parseSchedule } from "./pipeline-digest";

export type StepState = "not_started" | "running" | "waiting" | "done" | "failed" | "skipped";
export type PhoneNotify = "none" | "finish" | "every";
/** `after:<step id>`, a run trigger, or `event:<prompt id>` (after that event prompt). */
export type EventWhen = "run:wait" | "run:fail" | "run:finish" | `after:${string}` | `event:${string}`;

export interface EventPrompt {
  id: string;
  when: EventWhen;
  text: string;
}

/** Where an event comes from (the native pollers): a sync server problem, a pull request event, a failed ADO pipeline run. */
export type EventSource = "sync_problem" | "pr_event" | "ado_run_failed";
export const EVENT_SOURCES: readonly EventSource[] = ["sync_problem", "pr_event", "ado_run_failed"];
export const EVENT_SOURCE_LABELS: Record<EventSource, string> = {
  sync_problem: "a sync server problem",
  pr_event: "a pull request event",
  ado_run_failed: "a failed Azure DevOps pipeline run",
};

/**
 * The events you can pick for a template without a trigger. Not
 * `sync_problem`: the sync server is checked with the key its own template
 * asks for (`sync_monitor::thread`).
 */
export const EVENT_CHOICES: readonly EventSource[] = ["pr_event", "ado_run_failed"];

/** A template's "On an event" trigger: the source, and what it watches (a template string over the inputs). */
export interface TemplateTrigger {
  event: EventSource;
  subject: string;
}

export interface InputOption {
  value: string;
  label: string;
}

export interface TemplateInput {
  id: string;
  label: string;
  multiline?: boolean;
  /** The input a brief, or the one box, fills. `false` on the first input: none does. */
  main?: boolean;
  /** A choice among these values. */
  options?: InputOption[];
  /** Filled in when a run's settings are made. */
  default?: string;
  /** `project`: one of the app's repositories (its id); `schedule`: a failure report's (`4h`, `2d@09:00`, `weekly:mon,thu@09:00`). */
  kind?: "text" | "project" | "schedule";
  /** Shown as dots, like a password. */
  secret?: boolean;
  /** May be left empty; the others are asked for before it starts. */
  optional?: boolean;
}

/** When a prompt step posts its answer: always, never, or when it starts with a marker. */
export type NotifyWhen = "always" | "never" | "marker";
export const NOTIFY_WHENS: readonly NotifyWhen[] = ["always", "never", "marker"];
export type NotifyLevel = "info" | "needs-you" | "failure";
export const NOTIFY_LEVELS: readonly NotifyLevel[] = ["info", "needs-you", "failure"];

interface StepBase {
  id: string;
  label: string;
  /** Whether a run may skip it; a gate that may not is always on. */
  optional?: boolean;
  /** Skipped unless a run turns it on. */
  skip?: boolean;
  /** `<input id>=<value>`: runs only when that input has that value. */
  when_input?: string;
}

export interface PromptStep extends StepBase {
  type: "prompt";
  prompt: string;
  /** Used instead when the gate right after this step is off. */
  unattended?: string;
  /** The skill it uses: its prompt opens by asking for it, unless it names it already. */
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
  /** Posts its answer to the Inbox and phone: always, never, or when it starts with `notify_marker`. */
  notify?: NotifyWhen;
  notify_marker?: string;
  /** With `notify: marker`: an answer starting with this stays quiet; one with neither marker notifies. */
  quiet_marker?: string;
  /** The Inbox level of its notices (default info). */
  level?: NotifyLevel;
  /** `triage`: its notice is the Inbox's triage entry (Fix in a new workstream, Open thread), not a message. */
  entry?: "triage";
}

export interface GateStep extends StepBase {
  type: "gate";
  text: string;
  /** Where the Plan tile reviews what it waits for. */
  review?: "grill" | "acceptance" | "plan" | "changes";
}

/** Posts `text` (with `{{events}}`) to the Inbox and phone, without a Copilot turn. */
export interface NotifyStep extends StepBase {
  type: "notify";
  text: string;
  level?: NotifyLevel;
  /** false: to the phone only; its events' source keeps their Inbox entries (the PR inbox's Pull requests). */
  inbox?: boolean;
}

export type TemplateStep = PromptStep | GateStep | NotifyStep;

export interface PipelineTemplate {
  id: string;
  name: string;
  description?: string;
  inputs: TemplateInput[];
  steps: TemplateStep[];
  events?: EventPrompt[];
  /** The topic a workstream started from it goes to (created when missing). */
  topic?: string;
  /** Its own event, for "On an event"; without one, the user picks the event and what to watch. */
  trigger?: TemplateTrigger;
  /** A new thread's phone notices; default every. */
  phone?: PhoneNotify;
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

/** What a thread subscribes to: events of this source about this subject. */
export interface EventTrigger {
  source: EventSource;
  subject: string;
}

/** Per-thread limits on event-triggered runs (one run at a time always holds). */
export interface Limits {
  /** Event-triggered runs in a rolling 24 hours. */
  cap24h: number;
  /** A step still going after this is stopped. */
  timeoutMinutes: number;
  /** Past runs kept (with their logs). */
  keepRuns: number;
}

/** Today's triage limits (pipeline_triage::DEFAULT_CAP, periodic_runner::RUN_TIMEOUT_MS). */
export const DEFAULT_LIMITS: Limits = { cap24h: 10, timeoutMinutes: 60, keepRuns: 10 };

/** A step's notify-when, as a run's settings override it. */
export interface StepNotify {
  when: NotifyWhen;
  marker?: string;
  quiet?: string;
}

/** One event a run handles (`monitor_events` row). */
export interface BatchEvent {
  id: number;
  source: EventSource;
  subject: string;
  dedupKey: string;
  title: string;
  /** Conventions: `detail` (text) and `url` are shown under the title. */
  payload: unknown;
  at: number;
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
  /** "On an event": what it watches; absent or null when it doesn't. */
  trigger?: EventTrigger | null;
  /** Absent: the defaults, when it runs on events. */
  limits?: Limits;
  /** Per step, overriding the template's notify-when. */
  stepNotify?: Record<string, StepNotify>;
  /** A run's events (set when it starts; not part of the saved settings). */
  batch?: BatchEvent[];
  /** A monitor thread's mutes: an event kind (its payload's `kind`, up to a `:`) → muted until (ms). */
  mutes?: Record<string, number>;
  /** A monitor thread's thresholds, read by its source (the sync server's rules); absent: the defaults. */
  thresholds?: Record<string, number>;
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
  return template.inputs.find((i) => i.main) ?? (template.inputs[0]?.main === false ? undefined : template.inputs[0]);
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

export function defaultConfig(template: PipelineTemplate, given: Record<string, string> = {}): PipelineConfig {
  const main = mainInput(template);
  const inputs = { ...given };
  for (const input of template.inputs) if (input.default !== undefined && !(inputs[input.id] ?? "").trim()) inputs[input.id] = input.default;
  const subject = eventSubject(template, inputs);
  return {
    template: structuredClone(template),
    inputs,
    name: deriveName((main && inputs[main.id]) || template.name),
    model: null,
    stepModels: {},
    skip: {},
    agentMayAsk: true,
    phone: template.phone ?? "every",
    events: structuredClone(template.events ?? []),
    ...(template.trigger ? { trigger: { source: template.trigger.event, subject: subject ?? "" } } : {}),
  };
}

/** An ADO pipeline as `org/project/definitionId` (lowercase), from its link or already in that form; anything else as it is, trimmed. */
export function normalizeSubject(source: EventSource, raw: string): string {
  const text = raw.trim();
  if (source !== "ado_run_failed") return text;
  const parts = adoLinkParts(text);
  if (parts) return `${parts.organization}/${parts.project}/${parts.definitionId}`.toLowerCase();
  const short = text.replace(/^\/+|\/+$/g, "");
  return /^[^/]+\/[^/]+\/\d+$/.test(short) ? short.toLowerCase() : text;
}

/** An ADO pipeline link's organization, project and definition id, as the link writes them (`ado_link_parts`). */
export function adoLinkParts(raw: string): { organization: string; project: string; definitionId: string } | null {
  const match = /^https?:\/\/([^/?#]+)\/([^?#]*)(?:\?([^#]*))?/i.exec(raw.trim());
  if (!match) return null;
  const [, host, path, query = ""] = match;
  const id = query.split("&").map((p) => p.split("=")).find(([k]) => k.toLowerCase() === "definitionid")?.[1];
  const segments = path.split("/").filter(Boolean).map(percentDecode);
  const lower = host.toLowerCase();
  const [org, project] = lower === "dev.azure.com" ? [segments[0], segments[1]] : lower.endsWith(".visualstudio.com") ? [lower.slice(0, -".visualstudio.com".length), segments[0]] : [undefined, undefined];
  if (!org || !project || !id || !/^\d+$/.test(id)) return null;
  return { organization: org, project, definitionId: id };
}

function percentDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** What a template's event trigger watches, from the inputs; null when it has none. */
export function eventSubject(template: Pick<PipelineTemplate, "trigger">, inputs: Record<string, string>): string | null {
  if (!template.trigger) return null;
  return normalizeSubject(template.trigger.event, render(template.trigger.subject, { inputs, name: "" }));
}

/** The settings as saved: the trigger's subject follows the inputs, and a run's events stay with the run. */
export function normalizeConfig(config: PipelineConfig): PipelineConfig {
  const next = structuredClone(config);
  delete next.batch;
  if (next.trigger) next.trigger = { source: next.trigger.source, subject: eventSubject(next.template, next.inputs) ?? normalizeSubject(next.trigger.source, next.trigger.subject) };
  return next;
}

export const PICK_EVENT = "Choose the event that starts it, and what to watch.";

/** Why an event picked for a template without a trigger can't start it; null when it can (`trigger_problem` in Rust). */
export function triggerProblem(trigger: EventTrigger): string | null {
  if (trigger.source === "sync_problem") return "Only the Sync server template runs on a sync server problem: it keeps the monitor key.";
  if (!EVENT_CHOICES.includes(trigger.source)) return `Unknown event source “${trigger.source}”: ${EVENT_CHOICES.join(", ")}.`;
  const subject = normalizeSubject(trigger.source, trigger.subject);
  if (trigger.source === "pr_event") return subject ? null : "Choose the repository to watch.";
  if (!subject) return "Fill in the link of the pipeline to watch.";
  return /^[^/]+\/[^/]+\/\d+$/.test(subject) ? null : `“${subject}” isn't an Azure DevOps pipeline link (…/_build?definitionId=<number>).`;
}

/**
 * These settings running on events or not (`Config::on_event` in Rust): on
 * the template's own event, else the one picked, else the one they had.
 */
export function withEvent(config: PipelineConfig, onEvent: boolean, picked: EventTrigger | null = null): PipelineConfig {
  const next = { ...config };
  const own = config.template.trigger;
  if (picked && !onEvent) throw new Error("An event starts it only when it runs on an event.");
  if (picked && own) throw new Error("This template has its own event: set what it watches in its inputs.");
  if (!onEvent) delete next.trigger;
  else if (own) next.trigger = { source: own.event, subject: eventSubject(config.template, config.inputs) ?? "" };
  else if (picked) next.trigger = { source: picked.source, subject: normalizeSubject(picked.source, picked.subject) };
  else if (!next.trigger) throw new Error(PICK_EVENT);
  return next;
}

/** The limits that apply: the thread's own, the defaults when it runs on events, else none. */
export function effectiveLimits(config: Pick<PipelineConfig, "limits" | "trigger">): Limits | null {
  if (config.limits) return { ...DEFAULT_LIMITS, ...config.limits };
  return config.trigger ? { ...DEFAULT_LIMITS } : null;
}

/** A step's notify-when: the run's override, else the template's; null when it has none. */
export function stepNotify(config: Pick<PipelineConfig, "stepNotify">, step: TemplateStep): StepNotify | null {
  const own = config.stepNotify?.[step.id];
  if (own) return own;
  if (step.type !== "prompt" || !step.notify) return null;
  return { when: step.notify, ...(step.notify_marker !== undefined ? { marker: step.notify_marker } : {}), ...(step.quiet_marker !== undefined ? { quiet: step.quiet_marker } : {}) };
}

/** Whether the steps post their own notices, so the run's end posts nothing. */
export function quietFinish(config: Pick<PipelineConfig, "template" | "stepNotify">): boolean {
  return config.template.steps.some((s) => s.type === "notify" || stepNotify(config, s) !== null);
}

/** Whether a step's `when_input` holds (`<input>=<value>`); a step without one always runs. */
export function inputHolds(config: Pick<PipelineConfig, "inputs">, step: TemplateStep): boolean {
  if (!step.when_input) return true;
  const at = step.when_input.indexOf("=");
  return (config.inputs[step.when_input.slice(0, at)] ?? "") === step.when_input.slice(at + 1);
}

/** A run's events as its prompts and notices show them: one numbered entry each, with its detail and link. */
export function formatEvents(batch: readonly BatchEvent[] = []): string {
  if (batch.length === 0) return "(no events)";
  return batch.map((event, i) => {
    const payload = (event.payload ?? {}) as { detail?: unknown; url?: unknown };
    const lines = [`${i + 1}. ${event.title}`];
    if (typeof payload.detail === "string" && payload.detail.trim()) lines.push(...payload.detail.trim().split("\n").map((l) => `   ${l}`));
    if (typeof payload.url === "string" && payload.url.trim()) lines.push(`   ${payload.url.trim()}`);
    return lines.join("\n");
  }).join("\n");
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

const PLACEHOLDER = /\{\{\s*([a-z][a-z_]*(?:\.[A-Za-z0-9_-]+)?)\s*\}\}/g;

/** Whether a text shows the run's events itself. */
export const showsEvents = (text: string): boolean => [...text.matchAll(PLACEHOLDER)].some(([, key]) => key === "events");

/** Fills a template's placeholders; unknown ones stay as they are (validation names them). */
export function render(text: string, config: Pick<PipelineConfig, "inputs" | "name"> & { batch?: BatchEvent[] }, implementer: string | null = null): string {
  return text.replace(PLACEHOLDER, (whole, key: string) => {
    if (key === "name") return config.name;
    if (key === "events") return formatEvents(config.batch);
    if (key === "event_count") return String(config.batch?.length ?? 0);
    if (key === "dir") return `files/features/${config.name}/`;
    if (key === "implementer") return implementer ?? "this session's model";
    if (key.startsWith("inputs.")) return config.inputs[key.slice("inputs.".length)] ?? "";
    return whole;
  });
}

const SLUG = /^[a-z0-9][a-z0-9-]*$/;
const EVENT_ID = /^[A-Za-z0-9_-]+$/;

const RUN_KEYS = ["name", "dir", "implementer", "events", "event_count"];

function unknownPlaceholders(texts: Array<string | undefined>, inputs: Set<string>, keys: readonly string[]): string[] {
  const out: string[] = [];
  for (const text of texts) {
    for (const [, key] of (text ?? "").matchAll(PLACEHOLDER)) {
      const known = keys.includes(key) || (key.startsWith("inputs.") && inputs.has(key.slice(7)));
      if (!known) out.push(key);
    }
  }
  return out;
}

/** A skill's name; a plugin's has its prefix (`plugin:skill`). */
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;

/** Why a template can't be used; empty when it can (mirrors pipeline_templates.rs). */
export function validateTemplate(template: PipelineTemplate): string[] {
  const problems: string[] = [];
  if (!SLUG.test(template.id ?? "")) problems.push("id: use lowercase letters, digits and dashes.");
  if (!template.name?.trim()) problems.push("name: give the template a name.");
  if (template.topic !== undefined && !template.topic.trim()) problems.push("topic: give the topic a name, or leave it out.");
  if (template.phone !== undefined && !(template.phone in PHONE_LABELS)) problems.push("phone: none, finish or every.");
  const inputs = new Set<string>();
  const byId = new Map<string, TemplateInput>();
  for (const input of template.inputs ?? []) {
    if (!SLUG.test(input.id ?? "")) problems.push(`inputs: “${input.id}” isn't a valid id.`);
    if (inputs.has(input.id)) problems.push(`inputs: “${input.id}” is used twice.`);
    inputs.add(input.id);
    byId.set(input.id, input);
    if (!input.label?.trim()) problems.push(`inputs.${input.id}: give it a label.`);
    if (input.kind !== undefined && !["text", "project", "schedule"].includes(input.kind)) problems.push(`inputs.${input.id}: kind must be text, project or schedule.`);
    if (input.options !== undefined) {
      if (input.options.length === 0 || input.options.some((o) => !o.value?.trim() || !o.label?.trim())) problems.push(`inputs.${input.id}: every option needs a value and a label.`);
      if (input.default !== undefined && !input.options.some((o) => o.value === input.default)) problems.push(`inputs.${input.id}: the default isn't one of its options.`);
    }
  }
  const main = mainInput({ ...template, inputs: template.inputs ?? [] });
  if (main?.optional) problems.push(`inputs.${main.id}: the main input can't be optional.`);
  if (template.trigger) {
    if (!(EVENT_SOURCES as readonly string[]).includes(template.trigger.event)) problems.push(`trigger: unknown event source “${template.trigger.event}”: ${EVENT_SOURCES.join(", ")}.`);
    if (!template.trigger.subject?.trim()) problems.push("trigger: say what it watches (subject).");
    for (const key of unknownPlaceholders([template.trigger.subject], inputs, [])) problems.push(`trigger: unknown placeholder {{${key}}}.`);
  }
  if (!template.steps?.length) problems.push("steps: a template needs at least one step.");
  const ids = new Set<string>();
  for (const step of template.steps ?? []) {
    const where = `steps.${step.id ?? "?"}`;
    if (!SLUG.test(step.id ?? "")) problems.push(`${where}: use lowercase letters, digits and dashes for the id.`);
    if (ids.has(step.id)) problems.push(`${where}: the id is used twice.`);
    ids.add(step.id);
    if (!step.label?.trim()) problems.push(`${where}: give it a label.`);
    const loose = step as Partial<PromptStep>;
    if (step.type === "prompt") {
      if (!step.prompt?.trim()) problems.push(`${where}: the prompt is empty.`);
      if (step.retries !== undefined && !(Number.isInteger(step.retries) && step.retries >= 0 && step.retries <= 3)) problems.push(`${where}: retries must be 0 to 3.`);
      for (const key of unknownPlaceholders([step.prompt, step.unattended, ...(step.requires ?? []), ...(step.produces ?? [])], inputs, RUN_KEYS)) problems.push(`${where}: unknown placeholder {{${key}}}.`);
      if (step.notify !== undefined && !NOTIFY_WHENS.includes(step.notify)) problems.push(`${where}: notify must be always, never or marker.`);
      if (step.notify === "marker" && !step.notify_marker?.trim()) problems.push(`${where}: say which marker notifies (notify_marker).`);
    } else if (step.type === "gate") {
      if (!step.text?.trim()) problems.push(`${where}: say what the gate waits for.`);
    } else if (step.type === "notify") {
      if (!step.text?.trim()) problems.push(`${where}: say what it posts (text).`);
      for (const key of unknownPlaceholders([step.text], inputs, RUN_KEYS)) problems.push(`${where}: unknown placeholder {{${key}}}.`);
    } else problems.push(`${where}: type must be prompt, gate or notify.`);
    if (step.type !== "notify" && (step as { inbox?: boolean }).inbox !== undefined) problems.push(`${where}: only a Notify step can stay out of the Inbox (inbox).`);
    const entry = (step as { entry?: string }).entry;
    if (entry !== undefined && entry !== "triage") problems.push(`${where}: entry must be triage; got “${entry}”.`);
    else if (entry !== undefined && step.type !== "prompt") problems.push(`${where}: only a prompt step's notice can be a triage entry (entry).`);
    if (step.type !== "prompt" && (loose.notify !== undefined || loose.notify_marker !== undefined || loose.quiet_marker !== undefined)) problems.push(`${where}: only a prompt step notifies when its answer says so.`);
    if ((step.type === "prompt" || step.type === "notify") && step.level !== undefined && !NOTIFY_LEVELS.includes(step.level)) problems.push(`${where}: level must be info, needs-you or failure.`);
    if (loose.skill !== undefined && step.type !== "prompt") problems.push(`${where}: only a prompt step uses a skill.`);
    else if (loose.skill !== undefined && !SKILL_NAME.test(loose.skill)) problems.push(`${where}: skill must be one skill's name.`);
    if (step.when_input !== undefined) {
      const at = step.when_input.indexOf("=");
      const input = at > 0 ? byId.get(step.when_input.slice(0, at)) : undefined;
      if (!input) problems.push(`${where}: when_input must be <input id>=<value> with one of the template's inputs.`);
      else if (input.options && !input.options.some((o) => o.value === step.when_input!.slice(at + 1))) problems.push(`${where}: “${step.when_input.slice(at + 1)}” isn't one of ${input.id}'s options.`);
    }
    if (step.skip && step.optional === false) problems.push(`${where}: a step that can't be skipped can't be skipped by default.`);
  }
  return [...problems, ...validateEventPrompts(template.events ?? [], template.steps ?? [])];
}

/**
 * Why no step would run though one isn't skipped (every step left on is ruled
 * out by an input), and what would change that; null when one runs
 * (`Config::no_step_runs`).
 */
export function noStepRuns(config: PipelineConfig): string | null {
  const steps = config.template.steps;
  const skipped = (step: TemplateStep) => isSkipped(config, step);
  if (steps.some((s) => !skipped(s) && inputHolds(config, s)) || steps.every(skipped)) return null;
  const ways = steps.filter((s) => skipped(s) && inputHolds(config, s)).map((s) => `turn on “${s.label}”`);
  for (const step of steps.filter((s) => !skipped(s))) {
    const at = step.when_input?.indexOf("=") ?? -1;
    if (at < 0) continue;
    const id = step.when_input!.slice(0, at);
    const value = step.when_input!.slice(at + 1);
    const input = config.template.inputs.find((i) => i.id === id);
    ways.push(`set “${input?.label ?? id}” to “${input?.options?.find((o) => o.value === value)?.label ?? value}”`);
  }
  return `No step would run with these settings: ${ways.join(", or ")}.`;
}

const whole = (n: unknown, min: number, max: number) => typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;

/** Why a run's settings can't be saved; empty when they can. */
export function validateConfig(config: PipelineConfig): string[] {
  const problems: string[] = [];
  const main = mainInput(config.template);
  if (main && !config.inputs[main.id]?.trim()) problems.push(`Fill in “${main.label}”.`);
  for (const input of config.template.inputs) {
    const value = config.inputs[input.id];
    if (input.kind === "schedule" && value?.trim()) {
      const schedule = parseSchedule(value);
      if (!schedule.ok) problems.push(`${input.label}: ${schedule.error}.`);
    }
    if (input.options && value?.trim() && !input.options.some((o) => o.value === value)) problems.push(`${input.label}: choose one of ${input.options.map((o) => o.label).join(", ")}.`);
  }
  if (!SLUG.test(config.name)) problems.push("The name may only use lowercase letters, digits and dashes.");
  for (const step of config.template.steps) {
    if (config.skip[step.id] && step.optional === false) problems.push(`${step.label} can't be skipped.`);
  }
  if (config.template.steps.every((s) => isSkipped(config, s))) problems.push("At least one step must run.");
  // An invalid choice is named already, and may be all that is wrong.
  const idle = problems.length === 0 ? noStepRuns(config) : null;
  if (idle) problems.push(idle);
  if (config.trigger) {
    if (!config.template.trigger) {
      const problem = triggerProblem(config.trigger);
      if (problem) problems.push(problem);
    } else if (config.trigger.source !== config.template.trigger.event) problems.push(`This template runs on ${EVENT_SOURCE_LABELS[config.template.trigger.event]}, not ${config.trigger.source}.`);
    else if (!(eventSubject(config.template, config.inputs) ?? "").trim()) problems.push("Fill in what the event trigger watches.");
  }
  if ((Object.keys(config.mutes ?? {}).length > 0 || Object.keys(config.thresholds ?? {}).length > 0) && !config.template.trigger) {
    problems.push("Mutes and thresholds are for a template that runs on events.");
  }
  if (Object.values(config.thresholds ?? {}).some((v) => typeof v !== "number" || !Number.isFinite(v) || v < 0)) problems.push("A threshold must be a number of 0 or more.");
  if (config.limits) {
    if (!whole(config.limits.cap24h, 1, 1000)) problems.push("The 24-hour cap must be a whole number from 1 to 1000.");
    if (!whole(config.limits.timeoutMinutes, 1, 1440)) problems.push("The timeout must be 1 to 1440 minutes.");
    if (!whole(config.limits.keepRuns, 1, 1000)) problems.push("Keep 1 to 1000 past runs.");
  }
  for (const [id, rule] of Object.entries(config.stepNotify ?? {})) {
    const step = stepById(config, id);
    if (step?.type !== "prompt") problems.push(`Notify: ${id} isn't a prompt step.`);
    else if (!NOTIFY_WHENS.includes(rule.when)) problems.push(`Notify: ${step.label} must notify always, never or by marker.`);
    else if (rule.when === "marker" && !rule.marker?.trim()) problems.push(`Notify: say which marker makes ${step.label} notify.`);
  }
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
  if (!!before.trigger !== !!after.trigger) out.push(after.trigger ? `Runs on ${EVENT_SOURCE_LABELS[after.trigger.source]}.` : "No longer runs on events.");
  const limits = (c: PipelineConfig) => JSON.stringify(effectiveLimits(c));
  const now = effectiveLimits(after);
  if (limits(before) !== limits(after) && now) out.push(`Limits set to ${now.cap24h} event runs a day, ${now.timeoutMinutes} minutes a step, ${now.keepRuns} runs kept.`);
  const sorted = (o: Record<string, number> | undefined) => JSON.stringify(Object.entries(o ?? {}).sort());
  if (sorted(before.mutes) !== sorted(after.mutes)) out.push("Mutes changed.");
  if (sorted(before.thresholds) !== sorted(after.thresholds)) out.push("Thresholds changed.");
  for (const step of after.template.steps) {
    const was = JSON.stringify(stepNotify(before, step));
    const is = stepNotify(after, step);
    if (was !== JSON.stringify(is)) out.push(`${step.label} notifies ${describeNotify(is)}.`);
  }
  return out;
}

/** A step's notify-when in words. */
export function describeNotify(rule: StepNotify | null): string {
  if (!rule) return "only through the run's end";
  if (rule.when === "always") return "always";
  if (rule.when === "never") return "never";
  return `when its answer starts with ${rule.marker ?? ""}${rule.quiet ? ` (quiet on ${rule.quiet})` : ""}`;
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
  return {
    id, name, description: config.template.description, inputs: structuredClone(config.template.inputs), steps, events: structuredClone(config.events),
    ...(config.template.topic ? { topic: config.template.topic } : {}),
    ...(config.template.phone ? { phone: config.template.phone } : {}),
    ...(config.template.trigger ? { trigger: structuredClone(config.template.trigger) } : {}),
  };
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

/** A pipeline that runs without you (`Automation` in pipelines.rs). */
export interface PipelineAutomation {
  workstreamId: string;
  by: "schedule" | "event";
  paused: boolean;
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

/** What a native source delivers (`pipeline_events::Event`): `subject` names what is watched (an ADO pipeline link or org/project/definitionId, a repository's project id, `server`); `dedupKey` is unique per event. */
export interface MonitorEvent {
  source: EventSource;
  subject: string;
  dedupKey: string;
  title: string;
  /** `detail` and `url` are shown under the title. */
  payload?: unknown;
  at: number;
}

/** A thread's event as stored: queued, taken by `runId`, or `skipped` with why (`StoredEvent` in Rust). */
export interface StoredMonitorEvent {
  id: number;
  workstreamId: string;
  source: EventSource;
  subject: string;
  dedupKey: string;
  title: string;
  payload: unknown;
  receivedAt: number;
  runId: string | null;
  skipped: string | null;
}

/** What a delivery did, by thread (`Delivery` in Rust). */
export interface Delivery {
  queued: string[];
  started: string[];
  skipped: string[];
  duplicates: string[];
  /** Threads whose settings mute its kind: nothing is kept. */
  muted: string[];
}

/** A mute with no end (9999-12-31): `pipeline_templates::FOREVER`. */
export const FOREVER = 253_402_300_799_999;

/**
 * Whether events of `kind` are muted at `at` (`Config::muted`). A mute covers
 * its kind and every kind under it, part by part, whatever the case:
 * `doc_size` covers `doc_size:abc`, `vote` every vote, `vote:Ana` Ana's votes.
 */
export function isMuted(config: Pick<PipelineConfig, "mutes">, kind: string, at: number): boolean {
  const k = kind.toLowerCase();
  return Object.entries(config.mutes ?? {}).some(([key, until]) => {
    const m = key.toLowerCase();
    return until > at && (k === m || k.startsWith(`${m}:`));
  });
}

/** The kinds a monitor thread can mute in its settings, by its event source, and for how long (null: until unmuted). */
export const MONITOR_MUTES: Partial<Record<EventSource, { kinds: Array<{ id: string; label: string }>; hours: number | null }>> = {
  pr_event: {
    hours: null,
    kinds: [
      { id: "assigned", label: "Review assignments" },
      { id: "comment", label: "Comments" },
      { id: "vote", label: "Votes" },
      { id: "policy", label: "Build gates" },
      { id: "closed", label: "Closures" },
    ],
  },
  sync_problem: {
    hours: 24,
    kinds: [
      { id: "unreachable", label: "Unreachable or slow" },
      { id: "cpu", label: "CPU" },
      { id: "memory", label: "Memory" },
      { id: "disk", label: "Disk" },
      { id: "logins", label: "Rejected logins" },
      { id: "doc_size", label: "Document size" },
      { id: "doc_growth", label: "Document growth" },
    ],
  },
};

function muteEnd(config: PipelineConfig, now: number): number {
  const hours = MONITOR_MUTES[config.template.trigger?.event ?? "sync_problem"]?.hours;
  return hours === null ? FOREVER : now + (hours ?? 24) * 3_600_000;
}

/** Mutes `kind` for its source's time from `now` (null unmutes it); ended mutes go. */
export function muteFor(config: PipelineConfig, kind: string, now: number, until: number | null = muteEnd(config, now)): PipelineConfig {
  const mutes = Object.fromEntries(Object.entries(config.mutes ?? {}).filter(([k, t]) => t > now && k !== kind));
  if (until !== null) mutes[kind] = until;
  return { ...config, mutes };
}

export const DAY_MS = 24 * 60 * 60 * 1000;

export const capReason = (cap: number) => `Skipped: this thread's cap of ${cap} event-triggered runs in 24 hours was reached.`;

/** Why a step was stopped at its thread's timeout (`pipelines::timed_out_text`). */
export const timedOutText = (minutes: number) => `The step was still going after ${minutes} minute${minutes === 1 ? "" : "s"}, its thread's timeout, so it was stopped.`;

/** An event's state for the run log: waiting, taken by a run, or skipped. */
export function eventStatus(event: Pick<StoredMonitorEvent, "runId" | "skipped">): "queued" | "taken" | "skipped" {
  return event.skipped ? "skipped" : event.runId ? "taken" : "queued";
}
