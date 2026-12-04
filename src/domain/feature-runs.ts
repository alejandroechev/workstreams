/**
 * Feature runs (ADR 049): the per-run config, its defaults and validation,
 * the fixed stage list, and the stage strip inferred for interactive
 * features. No UI here. The trigger strings and validation rules are the
 * ones `src-tauri/src/feature_runs.rs` uses.
 */

export type StageKey = "idea" | "grill" | "plan" | "implement" | "review" | "validate" | "ship";
export type GateKey = "grill" | "acceptance" | "plan" | "ship";
export type StageState = "not_started" | "running" | "waiting" | "done" | "failed" | "skipped";
export type RunTab = "overview" | "grill" | "acceptance" | "graph" | "log" | "changes" | "config";
export type WhereKind = "new_worktree" | "folder" | "worktree";
export type PhoneNotify = "none" | "finish" | "every";
export type EventWhen =
  | "after:plan"
  | "after:implement"
  | "after:review"
  | "after:validate"
  | "run:wait"
  | "run:fail"
  | "run:finish"
  | `event:${string}`;

export interface EventPrompt {
  id: string;
  when: EventWhen;
  text: string;
}

export interface FeatureRunConfig {
  idea: string;
  name: string;
  /** Null: the project's default (no `--model` is passed). */
  model: string | null;
  stageModels: Partial<Record<StageKey, string>>;
  where: WhereKind;
  gates: Record<GateKey, boolean>;
  agentMayAsk: boolean;
  phone: PhoneNotify;
  skip: Partial<Record<StageKey, boolean>>;
  events: EventPrompt[];
}

export interface StageInfo {
  key: StageKey;
  label: string;
  /** The gates that make this stage wait for you, in the order they come. */
  gates: GateKey[];
  skippable: boolean;
  /** The skill the stage's prompt invokes. */
  skill: string | null;
}

export const STAGES: readonly StageInfo[] = [
  { key: "idea", label: "Idea", gates: [], skippable: false, skill: null },
  { key: "grill", label: "Grill", gates: ["grill"], skippable: true, skill: "grill-me" },
  { key: "plan", label: "Spec · Acceptance · Plan", gates: ["acceptance", "plan"], skippable: true, skill: "after-grill" },
  { key: "implement", label: "Implement", gates: [], skippable: true, skill: null },
  { key: "review", label: "Review", gates: [], skippable: true, skill: "adversarial-review" },
  { key: "validate", label: "Validate", gates: [], skippable: true, skill: "validate-acceptance" },
  // Not skippable: Ship is the before-ship gate and your prompts after it.
  { key: "ship", label: "Ship", gates: ["ship"], skippable: false, skill: null },
];

export const STAGE_TAB: Record<StageKey, RunTab> = {
  idea: "overview",
  grill: "grill",
  plan: "acceptance",
  implement: "graph",
  review: "log",
  validate: "acceptance",
  ship: "changes",
};

export const GATE_LABELS: Record<GateKey, string> = {
  grill: "Grill",
  acceptance: "Acceptance tests",
  plan: "Plan",
  ship: "Before ship",
};

export const STAGE_STATE_LABELS: Record<StageState, string> = {
  not_started: "not started",
  running: "running",
  waiting: "waiting for you",
  done: "done",
  failed: "failed",
  skipped: "skipped",
};

export const stageLabel = (key: string): string => STAGES.find((s) => s.key === key)?.label ?? key;

export function defaultConfig(): FeatureRunConfig {
  return {
    idea: "",
    name: "",
    model: null,
    stageModels: {},
    where: "new_worktree",
    gates: { grill: true, acceptance: true, plan: false, ship: true },
    agentMayAsk: true,
    phone: "every",
    skip: {},
    events: [],
  };
}

/** The dialog's starting point: the last run started in this workstream, idea and name empty. */
export function prefillConfig(last: FeatureRunConfig | null): FeatureRunConfig {
  if (!last) return defaultConfig();
  const copy = structuredClone(last);
  return { ...defaultConfig(), ...copy, idea: "", name: "" };
}

/** A branch-safe name from the idea's first words. */
export function deriveName(idea: string): string {
  const words = idea
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return words.slice(0, 5).join("-");
}

export function stageModel(config: FeatureRunConfig, stage: StageKey): string | null {
  return config.stageModels[stage]?.trim() || config.model?.trim() || null;
}

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const ID_RE = /^[A-Za-z0-9_-]+$/;

export function validateConfig(config: FeatureRunConfig): string[] {
  const problems: string[] = [];
  if (!config.idea.trim()) problems.push("Describe what you want built.");
  if (!config.name.trim()) problems.push("Give the run a name.");
  else if (!NAME_RE.test(config.name)) problems.push("The name may only use lowercase letters, digits and dashes.");
  if (config.skip.ship) problems.push("Ship can't be skipped: its event prompts only run past the before-ship gate.");
  return [...problems, ...validateEventPrompts(config.events)];
}

const WHEN_LABELS: Record<string, string> = {
  "after:plan": "after Spec · Acceptance · Plan",
  "after:implement": "after Implement",
  "after:review": "after Review",
  "after:validate": "after Validate",
  "run:wait": "when waiting for me",
  "run:fail": "when the run fails",
  "run:finish": "when the run finishes",
};

export function whenLabel(when: EventWhen): string {
  if (when.startsWith("event:")) return `after event prompt ${when.slice("event:".length)}`;
  return WHEN_LABELS[when] ?? when;
}

export function whenOptions(events: EventPrompt[], selfId: string): Array<{ value: EventWhen; label: string }> {
  const fixed = Object.keys(WHEN_LABELS) as EventWhen[];
  const chained = events.filter((e) => e.id !== selfId && e.id.trim()).map((e) => `event:${e.id}` as EventWhen);
  return [...fixed, ...chained].map((value) => ({ value, label: whenLabel(value) }));
}

/** Why a set of event prompts can't be saved; empty when it can. */
export function validateEventPrompts(events: EventPrompt[]): string[] {
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const event of events) {
    const id = event.id.trim();
    if (!id) {
      if (!problems.includes("Every event prompt needs an id.")) problems.push("Every event prompt needs an id.");
      continue;
    }
    if (!ID_RE.test(id)) problems.push(`The id ${id} may only use letters, digits, dashes and underscores.`);
    if (ids.has(id)) problems.push(`The id ${id} is used twice.`);
    ids.add(id);
    if (!event.text.trim()) problems.push(`Event prompt ${id} has no prompt.`);
  }
  if (problems.length > 0) return problems;
  const parent = new Map<string, string>();
  for (const event of events) {
    if (!event.when.startsWith("event:")) continue;
    const target = event.when.slice("event:".length);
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

/** Renames a prompt and every prompt chained to it. */
export function renameEventPrompt(events: EventPrompt[], from: string, to: string): EventPrompt[] {
  return events.map((e) => ({
    ...e,
    id: e.id === from ? to : e.id,
    when: e.when === `event:${from}` ? (`event:${to}` as EventWhen) : e.when,
  }));
}

function uniqueId(events: EventPrompt[], base: string): string {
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

export const QUICK_ADD: readonly EventPrompt[] = [
  { id: "draft-pr", when: "after:plan", text: "Create a draft PR for this branch, with spec.md as its description." },
  { id: "push", when: "run:finish", text: "Push the branch." },
  { id: "ready", when: "run:finish", text: "Mark the PR for this branch ready for review." },
  { id: "deploy", when: "run:finish", text: "Run the repo's release workflow and report its result." },
  { id: "phone-summary", when: "run:finish", text: "Send me a short summary of this run on my phone (companion-reply skill)." },
];

export function quickAdd(events: EventPrompt[], key: string): EventPrompt[] {
  const template = QUICK_ADD.find((q) => q.id === key);
  if (!template) return events;
  return [...events, { ...template, id: uniqueId(events, template.id) }];
}

// ── Stage strip for an interactive feature (no run) ─────────────────────

export interface StripStage {
  state: StageState;
  /** "14/23" while implementing, when known. */
  progress?: string;
}

export interface InteractiveFeatureFacts {
  /** The grill's Status line; null without a grill-me.md. */
  grillStatus: string | null;
  acceptance: "none" | "draft" | "approved";
  todos: { total: number; done: number; inProgress: number };
  /** plan.md's `review_status` front matter; null when absent. */
  reviewStatus: string | null;
  /** Acceptance test results: how many were run and how many failed. */
  validation: { total: number; run: number; failed: number };
  planCompleted: boolean;
}

export function inferStages(facts: InteractiveFeatureFacts): Record<StageKey, StripStage> {
  const grillDone = facts.grillStatus !== null && /converged/i.test(facts.grillStatus);
  const grill: StripStage = { state: facts.grillStatus === null ? "not_started" : grillDone ? "done" : "running" };
  const hasPlan = facts.todos.total > 0;
  let plan: StripStage;
  if (hasPlan && facts.acceptance !== "draft") plan = { state: "done" };
  else if (facts.acceptance === "draft" || grillDone) plan = { state: "running" };
  else plan = { state: "not_started" };
  const { total, done, inProgress } = facts.todos;
  let implement: StripStage;
  if (total === 0) implement = { state: "not_started" };
  else if (done === total) implement = { state: "done" };
  else if (done > 0 || inProgress > 0) implement = { state: "running", progress: `${done}/${total}` };
  else implement = { state: "not_started" };
  const status = (facts.reviewStatus ?? "").trim().toLowerCase();
  let review: StripStage;
  if (status === "pass" || status === "passed") review = { state: "done" };
  else if (status === "fail" || status === "failed" || status === "escalated") review = { state: "failed" };
  else if (status && status !== "pending") review = { state: "running" };
  else review = { state: "not_started" };
  const v = facts.validation;
  let validate: StripStage;
  if (v.run === 0) validate = { state: "not_started" };
  else if (v.failed > 0) validate = { state: "failed" };
  else if (v.run >= v.total) validate = { state: "done" };
  else validate = { state: "running" };
  return {
    idea: { state: "done" },
    grill,
    plan,
    implement,
    review,
    validate,
    ship: { state: facts.planCompleted ? "done" : "not_started" },
  };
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

/** Stages marked "● you": a gate of theirs is on and they haven't reached or passed it. */
export function gateMarks(gates: Record<GateKey, boolean>, states: Partial<Record<StageKey, StageState>>): Set<StageKey> {
  const marks = new Set<StageKey>();
  for (const stage of STAGES) {
    const state = states[stage.key] ?? "not_started";
    if (stage.gates.some((g) => gates[g]) && !["waiting", "done", "skipped"].includes(state)) marks.add(stage.key);
  }
  return marks;
}

/** The grill's `**Status:**` line, or "" when it has none. */
export function grillStatus(text: string): string {
  return /\*\*Status:\*\*\s*(.+)/.exec(text)?.[1]?.trim() ?? "";
}

function frontMatterValue(text: string, key: string): string | null {
  if (!text.startsWith("---")) return null;
  const end = text.indexOf("\n---", 3);
  const block = end < 0 ? text : text.slice(0, end);
  const match = new RegExp(`^${key}\\s*:\\s*(.+)$`, "m").exec(block);
  return match ? match[1].trim() : null;
}

/** plan.md's `review_status`, or null without one. */
export function planReviewStatus(text: string): string | null {
  return frontMatterValue(text, "review_status");
}

/** Whether acceptance.md is approved, a draft, or absent. */
export function acceptanceApproval(text: string | null): InteractiveFeatureFacts["acceptance"] {
  if (text === null) return "none";
  return frontMatterValue(text, "status")?.toLowerCase() === "approved" ? "approved" : "draft";
}

/** Suggestions for the model fields; any model name can be typed. */
export const MODEL_SUGGESTIONS = ["claude-opus-5.5", "claude-sonnet-5.5", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6-luna"];
