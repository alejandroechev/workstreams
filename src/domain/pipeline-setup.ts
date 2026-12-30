/**
 * Choosing a pipeline (ADR 064, B2/C3): a template, the inputs it declares,
 * where to start, and when it runs. Shared by the Start dialog and the
 * Pipeline view; applying it stores the settings, then starts or schedules.
 */
import type { PipelineRun } from "./pipeline-engine";
import { defaultConfig, DEFAULT_TEMPLATE_ID, mainInput, PICK_EVENT, triggerProblem, withEvent, type EventTrigger, type PipelineConfig, type PipelineTemplate, type TemplateEntry } from "./pipelines";
import { validateFrequency, type ScheduleFrequency } from "./schedules";

/** A later start step belongs to a run that starts now (C3); Run now and schedules start at the first. */
export const START_AT_NEEDS_NOW = "Starting from a later step needs the run to start now.";

/** Now; when I press Run; on a schedule; on an event (the template's own, or one you pick). */
export type PipelineWhen = "now" | "manual" | "schedule" | "event";

export const WHEN_LABELS: Record<PipelineWhen, string> = {
  now: "Now",
  manual: "When I press Run",
  schedule: "On a schedule",
  event: "On an event",
};

export const WHEN_CHOICES: readonly PipelineWhen[] = ["now", "manual", "schedule", "event"];

/** Chooses a template: its input defaults are filled, and one with an event trigger runs on events. An event you picked stays picked. */
export function chooseTemplate(setup: PipelineSetup, entries: TemplateEntry[], templateId: string): PipelineSetup {
  const template = entries.find((e) => e.id === templateId)?.template;
  const inputs = { ...setup.inputs };
  for (const input of template?.inputs ?? []) if (input.default !== undefined && !(inputs[input.id] ?? "").trim()) inputs[input.id] = input.default;
  const when: PipelineWhen = template?.trigger ? "event" : setup.when === "event" && !setup.trigger ? "now" : setup.when;
  return { ...setup, templateId, inputs, startAt: null, when };
}

export interface PipelineSetup {
  templateId: string;
  inputs: Record<string, string>;
  /** The step to start from; earlier ones are skipped. Null: the first. */
  startAt: string | null;
  when: PipelineWhen;
  frequency: ScheduleFrequency;
  /** On an event, for a template without a trigger: the event, and what to watch. */
  trigger?: EventTrigger | null;
}

export function defaultSetup(inputs: Record<string, string> = {}): PipelineSetup {
  return { templateId: DEFAULT_TEMPLATE_ID, inputs, startAt: null, when: "now", frequency: { kind: "daily", time: "09:00" } };
}

/** Usable templates only: an invalid file is listed with its errors elsewhere. */
export function usableTemplates(entries: TemplateEntry[]): TemplateEntry[] {
  return entries.filter((e) => e.template && e.errors.length === 0);
}

/** A template's main input gets the text a setup carried over (a brief, the Start dialog's goal). */
export function withMainInput(setup: PipelineSetup, entries: TemplateEntry[], text: string): PipelineSetup {
  const template = entries.find((e) => e.id === setup.templateId)?.template;
  const main = template ? mainInput(template) : undefined;
  return main ? { ...setup, inputs: { ...setup.inputs, [main.id]: text } } : setup;
}

/** Why the setup can't be applied, or null. */
export function setupProblem(setup: PipelineSetup, entries: TemplateEntry[]): string | null {
  const template = entries.find((e) => e.id === setup.templateId)?.template;
  if (!template) return "Choose a template.";
  const empty = template.inputs.find((i) => !i.optional && !(setup.inputs[i.id] ?? i.default ?? "").trim());
  if (empty) return `Fill in ${empty.label}.`;
  if (setup.when === "event" && !template.trigger) {
    const problem = setup.trigger ? triggerProblem(setup.trigger) : PICK_EVENT;
    if (problem) return problem;
  }
  if (setup.startAt && !template.steps.some((s) => s.id === setup.startAt)) return `The template has no step “${setup.startAt}”.`;
  if (setup.startAt && setup.when !== "now") return START_AT_NEEDS_NOW;
  return setup.when === "schedule" ? validateFrequency(setup.frequency) : null;
}

/**
 * The settings a setup asks for. On the template the thread already has, only
 * the inputs and when it runs change and every other setting stays (the name
 * follows a new main input); another template starts from its own defaults.
 */
export function configOf(setup: PipelineSetup, entries: TemplateEntry[], previous?: PipelineConfig | null): PipelineConfig {
  const template = entries.find((e) => e.id === setup.templateId)?.template;
  if (!template) throw new Error("Choose a template.");
  const inputs = Object.fromEntries(template.inputs.map((i) => [i.id, (setup.inputs[i.id] ?? "").trim()]));
  const fresh = defaultConfig(template, inputs);
  let config = fresh;
  if (previous && previous.template.id === template.id) {
    const main = mainInput(template);
    const renamed = !!main && (previous.inputs[main.id] ?? "") !== (fresh.inputs[main.id] ?? "");
    config = { ...previous, template: fresh.template, inputs: fresh.inputs, name: renamed ? fresh.name : previous.name, trigger: fresh.trigger };
    delete config.batch;
  }
  // Only "On an event" subscribes the thread.
  const onEvent = setup.when === "event";
  return withEvent(config, onEvent, onEvent && !template.trigger ? setup.trigger : null);
}

export interface SetupPort {
  configure(workstreamId: string, config: PipelineConfig, frequency: ScheduleFrequency | null): Promise<unknown>;
  start(workstreamId: string, config: PipelineConfig, startAt?: string | null): Promise<PipelineRun>;
}

/**
 * Stores the pipeline with its schedule (or none), then starts it now; the
 * run, if one started. Starting from a later step (C3) belongs to a run
 * that starts now: a manual or scheduled run always starts at the first step.
 */
export async function applySetup(port: SetupPort, workstreamId: string, setup: PipelineSetup, entries: TemplateEntry[], previous?: PipelineConfig | null): Promise<PipelineRun | null> {
  const problem = setupProblem(setup, entries);
  if (problem) throw new Error(problem);
  const config = configOf(setup, entries, previous);
  await port.configure(workstreamId, config, setup.when === "schedule" ? setup.frequency : null);
  // "On an event" waits for one: events start its runs.
  return setup.when === "now" ? port.start(workstreamId, config, setup.startAt) : null;
}
