/**
 * Choosing a pipeline (ADR 064, B2/C3): a template, the inputs it declares,
 * where to start, and when it runs. Shared by the Start dialog and the
 * Pipeline view; applying it stores the settings, then starts or schedules.
 */
import type { PipelineRun } from "./pipeline-engine";
import { defaultConfig, DEFAULT_TEMPLATE_ID, mainInput, type PipelineConfig, type TemplateEntry } from "./pipelines";
import { validateFrequency, type ScheduleFrequency } from "./schedules";

/** Now; when I press Run; on a schedule. */
export type PipelineWhen = "now" | "manual" | "schedule";

export const WHEN_LABELS: Record<PipelineWhen, string> = {
  now: "Now",
  manual: "When I press Run",
  schedule: "On a schedule",
};

export interface PipelineSetup {
  templateId: string;
  inputs: Record<string, string>;
  /** The step to start from; earlier ones are skipped. Null: the first. */
  startAt: string | null;
  when: PipelineWhen;
  frequency: ScheduleFrequency;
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
  const empty = template.inputs.find((i) => !(setup.inputs[i.id] ?? "").trim());
  if (empty) return `Fill in ${empty.label}.`;
  if (setup.startAt && !template.steps.some((s) => s.id === setup.startAt)) return `The template has no step “${setup.startAt}”.`;
  return setup.when === "schedule" ? validateFrequency(setup.frequency) : null;
}

export function configOf(setup: PipelineSetup, entries: TemplateEntry[]): PipelineConfig {
  const template = entries.find((e) => e.id === setup.templateId)?.template;
  if (!template) throw new Error("Choose a template.");
  const inputs = Object.fromEntries(template.inputs.map((i) => [i.id, (setup.inputs[i.id] ?? "").trim()]));
  return defaultConfig(template, inputs);
}

export interface SetupPort {
  setSettings(workstreamId: string, config: PipelineConfig): Promise<void>;
  start(workstreamId: string, config: PipelineConfig, startAt?: string | null): Promise<PipelineRun>;
  setSchedule(workstreamId: string, frequency: ScheduleFrequency | null): Promise<unknown>;
}

/** Stores the pipeline, then starts it now or schedules it; the run, if one started. */
export async function applySetup(port: SetupPort, workstreamId: string, setup: PipelineSetup, entries: TemplateEntry[]): Promise<PipelineRun | null> {
  const problem = setupProblem(setup, entries);
  if (problem) throw new Error(problem);
  const config = configOf(setup, entries);
  await port.setSettings(workstreamId, config);
  if (setup.when === "schedule") await port.setSchedule(workstreamId, setup.frequency);
  else await port.setSchedule(workstreamId, null).catch(() => undefined);
  return setup.when === "now" ? port.start(workstreamId, config, setup.startAt) : null;
}
