/**
 * The feature-run engine (ADR 049), as pure functions over a run's state:
 * which Copilot turn comes next, what a turn's outcome does, and what each
 * gate action does. The memory backend drives it with a fake Copilot; the
 * native runner (`src-tauri/src/feature_runs.rs`) implements the same rules
 * and prompts.
 *
 * A run is a queue of steps. `advance` applies the internal ones (entering a
 * stage, finishing it, finishing the run); `beginStep` hands out the next
 * Copilot turn (a stage's prompt or an event prompt); `completeStep` applies
 * its outcome. A gate keeps the rest of the queue as its continuation, and
 * only "report" event prompts (when waiting, when the run fails) run while
 * it is open.
 */
import type { TodoTransition } from "./todo-history";
import {
  GATE_LABELS,
  STAGES,
  stageLabel,
  stageModel,
  whenLabel,
  type EventWhen,
  type FeatureRunConfig,
  type GateKey,
  type StageKey,
  type StageState,
} from "./feature-runs";

export type Phase = "main" | "rest";
export type RunStatus = "running" | "waiting" | "failed" | "stopped" | "done";
export type GateKind = GateKey | "question" | "failure";
export type LogKind = "message" | "gate" | "event" | "error" | "config" | "assumption" | "stage";

export type Step =
  | { kind: "turn"; stage: StageKey; phase: Phase; prompt?: string; attempt?: number }
  | { kind: "event"; id: string; root: EventWhen; stage: StageKey; report: boolean; prompt?: string; attempt?: number }
  | { kind: "enter"; stage: StageKey }
  | { kind: "stage_done"; stage: StageKey }
  | { kind: "finish" };

/** A step a Copilot process runs: a stage's turn or an event prompt. */
export type WorkStep = Extract<Step, { kind: "turn" | "event" }>;

export interface Gate {
  kind: GateKind;
  stage: StageKey;
  phase: Phase;
  title: string;
  text: string;
  question?: string;
  /** What Retry stage and Resume with instructions run again (failure gates). */
  failedStep?: Step;
  /** The queue as it was when the gate opened; it goes on after the gate. */
  continuation: Step[];
}

export interface EngineState {
  status: RunStatus;
  stages: Record<StageKey, StageState>;
  queue: Step[];
  gate: Gate | null;
  /** The turn a Copilot process is running now. */
  running: (WorkStep & { attempt: number }) | null;
  sessionStarted: boolean;
}

export interface Spawn {
  kind: "turn" | "event";
  stage: StageKey;
  eventId?: string;
  prompt: string;
  model: string | null;
  /** The first turn creates the session (`--session-id`); later ones resume it. */
  first: boolean;
}

export type StepOutcome =
  | { status: "ok"; answer: string | null; sessionStarted?: boolean }
  | { status: "needs_input"; answer: string; question: string }
  | { status: "failed"; error: string; noRetry?: boolean; sessionStarted?: boolean }
  | { status: "killed" };

export interface LogEntryDraft {
  stage: StageKey;
  kind: LogKind;
  text: string;
}

export type NotifyEvent = "gate" | "question" | "failure" | "finish";

export type Effect =
  | { kind: "log"; entry: LogEntryDraft }
  | { kind: "notify"; event: NotifyEvent; stage: StageKey; title: string; text: string };

interface Result {
  state: EngineState;
  effects: Effect[];
}

/** Appended to every prompt when the agent may ask (mirrored in feature_runs.rs). */
export const ASK_ON_INSTRUCTION =
  "(From Workstreams: this is an unattended feature run. If you need a decision or information from the user before you can go on, do not guess: stop, and begin your final reply with NEEDS INPUT: followed by your question. The run waits for their answer.)";
/** Appended to every prompt when the agent may not ask (mirrored in feature_runs.rs). */
export const ASK_OFF_INSTRUCTION =
  "(From Workstreams: this is an unattended feature run and nobody answers questions during it. When you need a decision, decide and state your assumption in your reply, then continue.)";
export const REVIEW_FAILED_MARKER = "REVIEW FAILED:";

const ORDER: StageKey[] = STAGES.map((s) => s.key);
const nextStage = (stage: StageKey): StageKey | null => ORDER[ORDER.indexOf(stage) + 1] ?? null;
const label = (stage: StageKey) => stageLabel(stage);

export function composePrompt(body: string, config: FeatureRunConfig): string {
  return `${body}\n\n${config.agentMayAsk ? ASK_ON_INSTRUCTION : ASK_OFF_INSTRUCTION}`;
}

const featureDir = (config: FeatureRunConfig) => `files/features/${config.name}/`;

function preamble(config: FeatureRunConfig): string {
  return `You are running the feature "${config.name}" as a Workstreams feature run, one stage at a time in this session. Keep its feature files (grill-me.md, spec.md, acceptance.md, plan.md) in this session's ${featureDir(config)} folder.`;
}

/** The prompt of a stage's own turn. */
export function stagePrompt(config: FeatureRunConfig, stage: StageKey, phase: Phase, implementer: string | null = null): string {
  const intro = preamble(config);
  const dir = featureDir(config);
  switch (stage) {
    case "grill":
      return `${intro}\n\nStage: Grill. Use the grill-me skill to grill this idea:\n\n${config.idea}\n\n${
        config.gates.grill
          ? "Write grill-me.md with the first round of questions, then stop: the user answers them in the Plan tile's Answer mode, and the run goes on when they finish the round."
          : "Nobody answers the grill in this run: answer every question yourself with its Recommendation, Blocking questions included, and record each answer as `reco (auto)`. Then converge the grill."
      }`;
    case "plan":
      if (phase === "rest") {
        return `${intro}\n\nThe user approved the acceptance tests: mark ${dir}acceptance.md approved, then go on with the after-grill skill and write plan.md and its todos.`;
      }
      return `${intro}\n\nStage: Spec · Acceptance · Plan. Use the after-grill skill on ${dir}grill-me.md (when there is no grill, work from the idea: ${config.idea}).\n\n${
        config.gates.acceptance
          ? "Write spec.md and acceptance.md, then stop: the user reviews the acceptance tests in Acceptance Review, and the run goes on when they approve them."
          : "Nobody reviews the acceptance tests in this run: mark acceptance.md approved yourself and go on to write plan.md and its todos in this turn."
      }`;
    case "implement":
      return `${intro}\n\nStage: Implement. Implement the plan in ${dir}plan.md, todo by todo, following this repository's AGENTS.md. Include the todo id in each commit message.`;
    case "review":
      return `${intro}\n\nStage: Review. Use the adversarial-review skill on this feature's changes, at most 3 rounds. The reviewer must be a model from the other model family than the one that wrote the code (${implementer ?? "this session's model"}). If findings are still open after round 3, begin your final reply with ${REVIEW_FAILED_MARKER} followed by the open findings.`;
    case "validate":
      return `${intro}\n\nStage: Validate. Use the validate-acceptance skill to run every acceptance test in ${dir}acceptance.md and record the results.`;
    case "ship":
      return `${intro}\n\nStage: Ship.`;
    default:
      return intro;
  }
}

export const changesPrompt = (text: string, gate: string, stage: StageKey) =>
  `The user requested changes to the ${gate}: ${text}\nRedo that part of the ${label(stage)} stage with them, then stop again for their review.`;
export const replyPrompt = (text: string, stage: StageKey) => `The user's answer: ${text}\nContinue the ${label(stage)} stage.`;
export const resumePrompt = (text: string, stage: StageKey) =>
  `The user's instructions: ${text}\nContinue the ${label(stage)} stage where it stopped.`;

export function newEngine(): EngineState {
  return {
    status: "running",
    stages: { idea: "done", grill: "not_started", plan: "not_started", implement: "not_started", review: "not_started", validate: "not_started", ship: "not_started" },
    queue: [{ kind: "enter", stage: "grill" }],
    gate: null,
    running: null,
    sessionStarted: false,
  };
}

const clone = (state: EngineState): EngineState => structuredClone(state);
const log = (effects: Effect[], stage: StageKey, kind: LogKind, text: string) => effects.push({ kind: "log", entry: { stage, kind, text } });

function eventSteps(config: FeatureRunConfig, when: EventWhen, stage: StageKey, report: boolean, root: EventWhen = when): Step[] {
  return config.events.filter((e) => e.when === when).map((e) => ({ kind: "event" as const, id: e.id, root, stage, report }));
}

function completeStage(state: EngineState, config: FeatureRunConfig, stage: StageKey): void {
  const after = ["plan", "implement", "review", "validate"].includes(stage)
    ? eventSteps(config, `after:${stage}` as EventWhen, stage, false)
    : [];
  state.queue.unshift(...after, { kind: "stage_done", stage });
}

function shipSteps(state: EngineState, config: FeatureRunConfig): void {
  if (state.stages.ship !== "skipped") state.stages.ship = "running";
  state.queue.unshift(...eventSteps(config, "run:finish", "ship", false), { kind: "finish" });
}

const GATE_TEXT: Record<GateKey, string> = {
  grill: "Answer the grill in Answer mode; finishing the round continues the run.",
  acceptance: "Review the acceptance tests in Acceptance Review; approving there continues the run.",
  plan: "Look at the plan in the Graph tab, then approve it.",
  ship: "Look at the changes, then approve to run the ship prompts.",
};

function openGate(state: EngineState, config: FeatureRunConfig, effects: Effect[], kind: GateKey | "question", stage: StageKey, phase: Phase, question?: string): void {
  const title = kind === "question" ? "The agent is asking" : GATE_LABELS[kind];
  const text = kind === "question" ? question ?? "" : GATE_TEXT[kind];
  state.gate = { kind, stage, phase, title, text, ...(question !== undefined ? { question } : {}), continuation: state.queue };
  state.queue = eventSteps(config, "run:wait", stage, true);
  state.status = "waiting";
  state.stages[stage] = "waiting";
  log(effects, stage, "gate", kind === "question" ? `NEEDS INPUT: ${question}` : `Waiting for you: ${title}.`);
  effects.push({ kind: "notify", event: kind === "question" ? "question" : "gate", stage, title, text });
}

function openFailure(state: EngineState, config: FeatureRunConfig, effects: Effect[], step: WorkStep, title: string, text: string, fireFail: boolean): void {
  const stage = step.stage;
  const failedStep: Step = { ...step, attempt: 0 };
  state.gate = { kind: "failure", stage, phase: step.kind === "turn" ? step.phase : "main", title, text, failedStep, continuation: state.queue };
  state.queue = fireFail ? eventSteps(config, "run:fail", stage, true) : [];
  state.status = "failed";
  state.stages[stage] = "failed";
  log(effects, stage, "error", `${title}: ${text}`);
  effects.push({ kind: "notify", event: "failure", stage, title, text });
}

function afterPhase(state: EngineState, config: FeatureRunConfig, effects: Effect[], step: Extract<Step, { kind: "turn" }>, answer: string): void {
  const { stage, phase } = step;
  switch (stage) {
    case "grill":
      if (config.gates.grill) return openGate(state, config, effects, "grill", stage, phase);
      log(effects, stage, "gate", "Grill gate off: the agent took every recommendation (reco (auto)).");
      return completeStage(state, config, stage);
    case "plan":
      if (phase === "main" && config.gates.acceptance) return openGate(state, config, effects, "acceptance", stage, phase);
      if (config.gates.plan) return openGate(state, config, effects, "plan", stage, phase);
      return completeStage(state, config, stage);
    case "review": {
      const trimmed = answer.replace(/^[\s*_]+/, "");
      if (trimmed.startsWith(REVIEW_FAILED_MARKER)) {
        const findings = trimmed.slice(REVIEW_FAILED_MARKER.length).replace(/^[\s*_]+/, "").trim() || "Findings are still open after 3 rounds.";
        return openFailure(state, config, effects, step, "Review still failing after round 3", findings, true);
      }
      return completeStage(state, config, stage);
    }
    case "ship":
      if (config.gates.ship) return openGate(state, config, effects, "ship", stage, phase);
      return shipSteps(state, config);
    default:
      return completeStage(state, config, stage);
  }
}

/** Applies every internal step at the front of the queue. */
export function advance(input: EngineState, config: FeatureRunConfig): Result {
  const state = clone(input);
  const effects: Effect[] = [];
  if (state.status === "stopped" || state.status === "done") return { state, effects };
  for (let guard = 0; guard < 1000; guard++) {
    const front = state.queue[0];
    if (!front) break;
    if (front.kind === "event" && !config.events.some((e) => e.id === front.id)) {
      state.queue.shift();
      log(effects, front.stage, "event", `Event prompt ${front.id} was removed from the config, so it didn't run.`);
      continue;
    }
    if (front.kind === "turn" || front.kind === "event" || state.gate) break;
    state.queue.shift();
    if (front.kind === "stage_done") {
      state.stages[front.stage] = "done";
      const next = nextStage(front.stage);
      if (next) state.queue.unshift({ kind: "enter", stage: next });
    } else if (front.kind === "enter") {
      const stage = front.stage;
      if (stage === "ship") {
        if (config.skip.ship) {
          state.stages.ship = "skipped";
          log(effects, stage, "stage", "Skipped.");
          shipSteps(state, config);
        } else if (config.gates.ship) {
          openGate(state, config, effects, "ship", stage, "main");
        } else {
          shipSteps(state, config);
        }
      } else if (config.skip[stage]) {
        state.stages[stage] = "skipped";
        log(effects, stage, "stage", "Skipped.");
        const next = nextStage(stage);
        if (next) state.queue.unshift({ kind: "enter", stage: next });
      } else {
        state.stages[stage] = "running";
        state.queue.unshift({ kind: "turn", stage, phase: "main" });
      }
    } else if (front.kind === "finish") {
      if (state.stages.ship === "running") state.stages.ship = "done";
      state.status = "done";
      log(effects, "ship", "stage", "Run finished.");
      effects.push({ kind: "notify", event: "finish", stage: "ship", title: "Finished", text: `The run “${config.name}” finished.` });
    }
  }
  return { state, effects };
}

/** Hands out the next Copilot turn, or null when the run is waiting, finished or stopped. */
export function beginStep(input: EngineState, config: FeatureRunConfig): { state: EngineState; spawn: Spawn } | null {
  if (input.status === "stopped" || input.status === "done" || input.running) return null;
  const front = input.queue[0];
  if (!front || (front.kind !== "turn" && front.kind !== "event")) return null;
  if (input.gate && !(front.kind === "event" && front.report)) return null;
  const state = clone(input);
  state.queue.shift();
  state.running = { ...front, attempt: (front.attempt ?? 0) + 1 };
  const first = !state.sessionStarted;
  if (front.kind === "turn") {
    const body = front.prompt ?? stagePrompt(config, front.stage, front.phase, stageModel(config, "implement"));
    return { state, spawn: { kind: "turn", stage: front.stage, prompt: composePrompt(body, config), model: stageModel(config, front.stage), first } };
  }
  const event = config.events.find((e) => e.id === front.id)!;
  return {
    state,
    spawn: { kind: "event", stage: front.stage, eventId: front.id, prompt: composePrompt(front.prompt ?? event.text, config), model: config.model?.trim() || null, first },
  };
}

/** The log line when an event prompt starts. */
export function eventStartText(config: FeatureRunConfig, id: string, root: EventWhen): string {
  const event = config.events.find((e) => e.id === id);
  return `Event prompt “${id}” (${whenLabel(event?.when ?? root)}): ${event?.text ?? ""}`;
}

/** Applies the outcome of the running turn. */
export function completeStep(input: EngineState, config: FeatureRunConfig, outcome: StepOutcome): Result {
  const state = clone(input);
  const effects: Effect[] = [];
  const step = state.running;
  state.running = null;
  if (!step || state.status === "stopped" || state.status === "done") return { state, effects };
  if (outcome.status !== "killed" && (outcome.status !== "failed" || outcome.sessionStarted !== false)) state.sessionStarted = true;
  if (outcome.status === "killed") {
    log(effects, step.stage, "error", "You killed the stage.");
    openFailure(state, config, effects, step, `You killed the ${label(step.stage)} stage`, "Its process was stopped. Retry it, resume with instructions, or stop the run.", false);
    return { state, effects };
  }
  if (step.kind === "event") {
    if (outcome.status === "failed") {
      if (step.report) {
        log(effects, step.stage, "error", `Event prompt “${step.id}” failed: ${outcome.error}. Nothing chained to it runs.`);
      } else {
        const fireFail = step.root !== "run:finish" && step.root !== "run:fail";
        openFailure(state, config, effects, step, `Event prompt “${step.id}” failed`, `${outcome.error}. Nothing chained to it runs.`, fireFail);
      }
      return { state, effects };
    }
    log(effects, step.stage, "event", `→ Event prompt “${step.id}” done.`);
    state.queue.unshift(...eventSteps(config, `event:${step.id}` as EventWhen, step.stage, step.report, step.root));
    return { state, effects };
  }
  if (step.kind !== "turn") return { state, effects };
  if (outcome.status === "failed") {
    if (step.attempt < 2 && !outcome.noRetry) {
      log(effects, step.stage, "error", `${outcome.error}. Retrying once.`);
      state.queue.unshift({ ...step });
      return { state, effects };
    }
    openFailure(state, config, effects, step, `The ${label(step.stage)} stage failed`, outcome.error, true);
    return { state, effects };
  }
  if (outcome.status === "needs_input") {
    if (config.agentMayAsk) {
      openGate(state, config, effects, "question", step.stage, step.phase, outcome.question);
      return { state, effects };
    }
    log(effects, step.stage, "assumption", `The agent asked “${outcome.question}”; asking is off, so it decides and states its assumption.`);
    afterPhase(state, config, effects, step, outcome.answer);
    return { state, effects };
  }
  if (!outcome.answer || !outcome.answer.trim()) {
    openFailure(state, config, effects, step, `The ${label(step.stage)} stage failed`, "It ended without an answer that could be read.", true);
    return { state, effects };
  }
  afterPhase(state, config, effects, step, outcome.answer);
  return { state, effects };
}

function resolveGate(input: EngineState, kinds: GateKind[], what: string): { state: EngineState; gate: Gate } {
  const gate = input.gate;
  if (!gate || !kinds.includes(gate.kind)) throw new Error(`The run isn't waiting ${what}.`);
  const state = clone(input);
  state.gate = null;
  state.status = "running";
  state.stages[gate.stage] = "running";
  // Report prompts still queued for the gate (when waiting, when failed) stay first.
  state.queue = [...state.queue, ...gate.continuation];
  return { state, gate: structuredClone(gate) };
}

const APPROVABLE: GateKind[] = ["grill", "acceptance", "plan", "ship"];

export function approveGate(input: EngineState, config: FeatureRunConfig): Result {
  const { state, gate } = resolveGate(input, APPROVABLE, "at a gate");
  const effects: Effect[] = [];
  log(effects, gate.stage, "gate", `You approved: ${gate.title}.`);
  const reports = state.queue.length - gate.continuation.length;
  const rest = state.queue.splice(reports);
  const head: EngineState = { ...state, queue: [] };
  if (gate.kind === "grill") completeStage(head, config, "grill");
  else if (gate.kind === "acceptance") head.queue.push({ kind: "turn", stage: "plan", phase: "rest" });
  else if (gate.kind === "plan") completeStage(head, config, "plan");
  else shipSteps(head, config);
  state.stages = head.stages;
  state.queue = [...state.queue, ...head.queue, ...rest];
  return { state, effects };
}

function insertAfterReports(state: EngineState, gate: Gate, steps: Step[]): void {
  const reports = state.queue.length - gate.continuation.length;
  state.queue.splice(reports, 0, ...steps);
}

export function requestChanges(input: EngineState, config: FeatureRunConfig, text: string): Result {
  if (!text.trim()) throw new Error("Say what should change.");
  const { state, gate } = resolveGate(input, APPROVABLE, "at a gate");
  const effects: Effect[] = [];
  log(effects, gate.stage, "gate", `You requested changes: “${text}”. The stage runs again and comes back to this gate.`);
  insertAfterReports(state, gate, [{ kind: "turn", stage: gate.stage, phase: gate.phase, prompt: changesPrompt(text, gate.title, gate.stage) }]);
  void config;
  return { state, effects };
}

export function answerQuestion(input: EngineState, config: FeatureRunConfig, text: string): Result {
  if (!text.trim()) throw new Error("Write an answer.");
  const { state, gate } = resolveGate(input, ["question"], "for an answer");
  const effects: Effect[] = [];
  log(effects, gate.stage, "gate", `You replied: “${text}”`);
  insertAfterReports(state, gate, [{ kind: "turn", stage: gate.stage, phase: gate.phase, prompt: replyPrompt(text, gate.stage) }]);
  void config;
  return { state, effects };
}

export function retryStage(input: EngineState, config: FeatureRunConfig): Result {
  const { state, gate } = resolveGate(input, ["failure"], "at a failure");
  const effects: Effect[] = [];
  log(effects, gate.stage, "gate", "You retried the stage.");
  insertAfterReports(state, gate, gate.failedStep ? [gate.failedStep] : []);
  void config;
  return { state, effects };
}

export function resumeWithInstructions(input: EngineState, config: FeatureRunConfig, text: string): Result {
  if (!text.trim()) throw new Error("Write the instructions.");
  const { state, gate } = resolveGate(input, ["failure"], "at a failure");
  const effects: Effect[] = [];
  log(effects, gate.stage, "gate", `You resumed with instructions: “${text}”`);
  const step = gate.failedStep;
  if (step?.kind === "turn") insertAfterReports(state, gate, [{ ...step, prompt: resumePrompt(text, step.stage) }]);
  else if (step?.kind === "event") {
    const event = config.events.find((e) => e.id === step.id);
    insertAfterReports(state, gate, [{ ...step, prompt: `The user's instructions: ${text}\n\n${event?.text ?? ""}` }]);
  }
  return { state, effects };
}

export function stopRun(input: EngineState): Result {
  if (input.status === "stopped" || input.status === "done") throw new Error(`The run is already ${input.status}.`);
  const state = clone(input);
  const effects: Effect[] = [];
  const at = state.gate?.stage ?? state.running?.stage ?? "ship";
  for (const key of ORDER) if (state.stages[key] === "running" || state.stages[key] === "waiting") state.stages[key] = "failed";
  state.status = "stopped";
  state.gate = null;
  state.queue = [];
  log(effects, at, "error", "You stopped the run. The worktree and branch are kept.");
  return { state, effects };
}

/** One log line per change between two configs, for the Config tab's edits. */
export function configChanges(before: FeatureRunConfig, after: FeatureRunConfig): string[] {
  const out: string[] = [];
  for (const key of Object.keys(GATE_LABELS) as GateKey[]) {
    if (before.gates[key] !== after.gates[key]) out.push(`Gate “${GATE_LABELS[key]}” turned ${after.gates[key] ? "on" : "off"}.`);
  }
  if (before.agentMayAsk !== after.agentMayAsk) out.push(`“Let the agent stop and ask me” turned ${after.agentMayAsk ? "on" : "off"}.`);
  if (before.phone !== after.phone) out.push(`Phone notifications set to ${PHONE_LABELS[after.phone]}.`);
  for (const stage of ORDER) {
    if (!!before.skip[stage] !== !!after.skip[stage]) out.push(`${label(stage)} ${after.skip[stage] ? "set to Skip" : "no longer skipped"}.`);
    if ((before.stageModels[stage] ?? "") !== (after.stageModels[stage] ?? "")) out.push(`Model for ${label(stage)} set to ${after.stageModels[stage] || "the run's model"}.`);
  }
  if ((before.model ?? "") !== (after.model ?? "")) out.push(`Model set to ${after.model || "the project default"}.`);
  for (const event of after.events) {
    const old = before.events.find((e) => e.id === event.id);
    if (!old) out.push(`Event prompt ${event.id} added (${whenLabel(event.when)}).`);
    else if (old.when !== event.when || old.text !== event.text) out.push(`Event prompt ${event.id} changed.`);
  }
  for (const event of before.events) {
    if (!after.events.some((e) => e.id === event.id)) out.push(`Event prompt ${event.id} removed.`);
  }
  return out;
}

export const PHONE_LABELS: Record<FeatureRunConfig["phone"], string> = {
  none: "None",
  finish: "Only when the run finishes or fails",
  every: "Every gate, question and failure, and when it finishes",
};

/** Whether a notification goes to the phone under the run's setting. */
export function phoneWants(setting: FeatureRunConfig["phone"], event: NotifyEvent): boolean {
  if (setting === "none") return false;
  if (setting === "finish") return event === "failure" || event === "finish";
  return true;
}

/** A run as both backends return it (`FeatureRun` in feature_runs.rs). */
export interface FeatureRun {
  id: string;
  name: string;
  originWorkstreamId: string;
  /** The "feature: <name>" workstream of a new-worktree run. */
  childWorkstreamId: string | null;
  /** The Plan tile that shows the run (the child's, or the one it started from). */
  planTileId: string | null;
  where: FeatureRunConfig["where"];
  directory: string;
  branch: string | null;
  baseBranch: string | null;
  sessionId: string;
  config: FeatureRunConfig;
  engine: EngineState;
  status: RunStatus;
  createdAt: number;
  updatedAt: number;
}

export interface FeatureRunLogEntry {
  seq: number;
  stage: StageKey;
  kind: LogKind;
  text: string;
  /** Tool calls made before this message, folded under it. */
  tools: string[];
  at: number;
}

export interface FeatureRunDetail {
  run: FeatureRun;
  log: FeatureRunLogEntry[];
  /** Each todo status the run saw, oldest first (ADR 050). */
  todoHistory: TodoTransition[];
}

/** Where a workstream's run could change code, for the start dialog. */
export interface FeatureRunWorkspace {
  directory: string | null;
  isWorktree: boolean;
  hasRepo: boolean;
  branch: string | null;
  /** The folder has uncommitted changes. */
  dirty: boolean;
}

/** The sidebar badge of a run: running, needs you, failed or done. */
export function runBadge(run: Pick<FeatureRun, "status">): "running" | "needs you" | "failed" | "done" | "stopped" {
  switch (run.status) {
    case "waiting":
      return "needs you";
    case "failed":
      return "failed";
    case "done":
      return "done";
    case "stopped":
      return "stopped";
    default:
      return "running";
  }
}

const BADGE_RANK = { failed: 4, "needs you": 3, running: 2, done: 1, stopped: 0 } as const;

/**
 * The sidebar's view of runs: each workstream's most urgent run badge (a
 * child workstream carries its run's; an in-place run badges its origin),
 * and which workstream each child is nested under.
 */
export function sidebarRuns(runs: FeatureRun[]): { badges: Map<string, ReturnType<typeof runBadge>>; childOf: Map<string, string> } {
  const badges = new Map<string, ReturnType<typeof runBadge>>();
  const childOf = new Map<string, string>();
  for (const run of runs) {
    if (run.childWorkstreamId) childOf.set(run.childWorkstreamId, run.originWorkstreamId);
    const badge = runBadge(run);
    if (badge === "stopped") continue;
    const ws = run.childWorkstreamId ?? run.originWorkstreamId;
    const current = badges.get(ws);
    if (!current || BADGE_RANK[badge] > BADGE_RANK[current]) badges.set(ws, badge);
  }
  return { badges, childOf };
}
