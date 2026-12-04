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

/**
 * What a stage turn was prompted with, kept on the running turn so its
 * outcome is read the way it was asked (a mid-run edit can't change that).
 */
export interface TurnSnapshot {
  /** Every gate as the prompt was built with them; the outcome opens these. */
  gates?: FeatureRunConfig["gates"];
  /** Whether the prompt let the agent ask. */
  ask?: boolean;
}

export type Step =
  /** `reopen`: a revision asked at that gate; it comes back to it whatever the config says now. */
  | ({ kind: "turn"; stage: StageKey; phase: Phase; prompt?: string; attempt?: number; reopen?: GateKey } & TurnSnapshot)
  | ({ kind: "event"; id: string; when: EventWhen; root: EventWhen; stage: StageKey; report: boolean; prompt?: string; attempt?: number; activation?: string } & TurnSnapshot)
  | { kind: "enter"; stage: StageKey }
  | { kind: "stage_done"; stage: StageKey }
  /**
   * Runs the event prompts on a trigger one at a time, each picked from the
   * config of that moment (so an edit to prompts not started yet applies).
   * `activation` names the root trigger's activation: a prompt runs at most
   * once in it, across its whole chain (`EngineState.activations`).
   */
  | { kind: "fire"; when: EventWhen; root: EventWhen; stage: StageKey; report: boolean; activation?: string; done?: string[] }
  /** Before Plan is done: acceptance.md must still exist (the runner checks the file). */
  | { kind: "acceptance_check" }
  | { kind: "finish" };

/** A step a Copilot process runs: a stage's turn or an event prompt. */
export type WorkStep = Extract<Step, { kind: "turn" | "event" }>;

export interface Gate {
  /** Unique per run (`g<n>`): a delayed reply or action for an earlier gate is refused. */
  id: string;
  kind: GateKind;
  stage: StageKey;
  phase: Phase;
  title: string;
  text: string;
  question?: string;
  /** What Retry stage / Resume with instructions run again (failure gates), or what an answer resumes (questions). */
  failedStep?: Step;
  /** The queue as it was when the gate opened; it goes on after the gate. */
  continuation: Step[];
  /** The gate the run waited at when this failure gate opened (a killed report prompt); restored after it. */
  previous?: Gate;
}

export interface EngineState {
  status: RunStatus;
  stages: Record<StageKey, StageState>;
  queue: Step[];
  gate: Gate | null;
  /** The turn a Copilot process is running now. */
  running: (WorkStep & { attempt: number }) | null;
  /** Positive evidence the session exists (the runner's arrival signal). */
  sessionStarted: boolean;
  /** How many gates opened so far, for gate ids. */
  gateSeq?: number;
  /** The id of the latest handed-out turn: Kill stage names it. */
  execution?: number;
  /** Prompts started per trigger activation (see the `fire` step). */
  activations?: Record<string, string[]>;
  activationSeq?: number;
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

/**
 * A turn's result. An answer is not evidence that the session exists: the
 * runner marks `EngineState.sessionStarted` when the CLI's session-start
 * signal arrives; `sessionStarted` here only carries what a failed or killed
 * turn showed. Never inferred from an exit code.
 */
export type StepOutcome =
  | { status: "ok"; answer: string | null }
  | { status: "needs_input"; answer: string; question: string }
  | { status: "failed"; error: string; noRetry?: boolean; sessionStarted?: boolean }
  | { status: "killed"; sessionStarted?: boolean };

export interface LogEntryDraft {
  stage: StageKey;
  kind: LogKind;
  text: string;
}

export type NotifyEvent = "gate" | "question" | "failure" | "finish";

export type Effect =
  | { kind: "log"; entry: LogEntryDraft }
  | { kind: "notify"; event: NotifyEvent; stage: StageKey; title: string; text: string; gateId?: string };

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
/** Why a gate action is refused when its gate is no longer the open one. */
export const STALE_GATE = "That gate was already handled: the run has moved on. Look at it again before acting.";
/** Why a Kill stage is refused when the turn it named already ended. */
export const STALE_EXECUTION = "That stage already ended: the run has moved on. Look at it again before killing anything.";

const ORDER: StageKey[] = STAGES.map((s) => s.key);
const nextStage = (stage: StageKey): StageKey | null => ORDER[ORDER.indexOf(stage) + 1] ?? null;
const label = (stage: StageKey) => stageLabel(stage);

export function composePrompt(body: string, config: FeatureRunConfig, ask: boolean = config.agentMayAsk): string {
  return `${body}\n\n${ask ? ASK_ON_INSTRUCTION : ASK_OFF_INSTRUCTION}`;
}

const featureDir = (config: FeatureRunConfig) => `files/features/${config.name}/`;

function preamble(config: FeatureRunConfig): string {
  return `You are running the feature "${config.name}" as a Workstreams feature run, one stage at a time in this session. Keep its feature files (grill-me.md, spec.md, acceptance.md, plan.md) in this session's ${featureDir(config)} folder.`;
}

/** The prompt of a stage's own turn; `grillSkipped` makes planning work from the idea alone. */
export function stagePrompt(config: FeatureRunConfig, stage: StageKey, phase: Phase, implementer: string | null = null, grillSkipped = false): string {
  const intro = preamble(config);
  const dir = featureDir(config);
  switch (stage) {
    case "grill":
      return `${intro}\n\nStage: Grill. Use the grill-me skill to grill this idea:\n\n${config.idea}\n\n${
        config.gates.grill
          ? "Write grill-me.md with the first round of questions, then stop: the user answers them in the Plan tile's Answer mode, and the run goes on when they finish the round."
          : "Nobody answers the grill in this run: answer every question yourself with its Recommendation, Blocking questions included, and record each answer as `reco (auto)`. Then converge the grill."
      }`;
    case "plan": {
      if (phase === "rest") {
        return grillSkipped
          ? `${intro}\n\nThe user approved the acceptance tests: mark ${dir}acceptance.md approved, then write ${dir}plan.md and its todos (tracked in SQL), following the feature-plan skill's format.`
          : `${intro}\n\nThe user approved the acceptance tests: mark ${dir}acceptance.md approved, then go on with the after-grill skill and write plan.md and its todos.`;
      }
      const source = grillSkipped
        ? `There is no grill for this run (the Grill stage was skipped), so there is no grill-me.md: don't look for one, and don't use the after-grill skill (it needs a grill). Working from the idea alone, write the feature's files yourself in ${dir}, following the formats the after-grill and feature-plan skills use: spec.md (user stories and NFRs), acceptance.md (acceptance tests) and plan.md with its todos tracked in SQL. The idea:\n\n${config.idea}`
        : `Use the after-grill skill on ${dir}grill-me.md.`;
      return `${intro}\n\nStage: Spec · Acceptance · Plan. ${source}\n\n${
        config.gates.acceptance
          ? `Write spec.md and ${dir}acceptance.md, then stop: the user reviews the acceptance tests in Acceptance Review, and the run goes on when they approve them.`
          : "Nobody reviews the acceptance tests in this run: mark acceptance.md approved yourself and go on to write plan.md and its todos in this turn."
      }`;
    }
    case "implement":
      return `${intro}\n\nStage: Implement. Implement the plan in ${dir}plan.md, todo by todo, following this repository's AGENTS.md. Commit your work to this run's branch as you complete each todo (git commit), and include the todo id in each commit message.`;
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
export const eventReplyPrompt = (text: string, id: string, original: string) =>
  `The user's answer: ${text}\nContinue the event prompt “${id}”:\n\n${original}`;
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
    gateSeq: 0,
  };
}

const clone = (state: EngineState): EngineState => structuredClone(state);
const log = (effects: Effect[], stage: StageKey, kind: LogKind, text: string) => effects.push({ kind: "log", entry: { stage, kind, text } });

/**
 * Run:wait and run:fail prompts only report their own failure (so nothing
 * loops); a failing run:finish prompt opens a failure gate like any other.
 */
const REPORT_TRIGGERS: EventWhen[] = ["run:wait", "run:fail"];
const fire = (when: EventWhen, stage: StageKey): Step => ({ kind: "fire", when, root: when, stage, report: REPORT_TRIGGERS.includes(when), done: [] });

function completeStage(state: EngineState, config: FeatureRunConfig, stage: StageKey): void {
  void config;
  const after: Step[] = ["plan", "implement", "review", "validate"].includes(stage) ? [fire(`after:${stage}` as EventWhen, stage)] : [];
  // After-Plan prompts run first; then acceptance.md must still be there.
  const check: Step[] = stage === "plan" ? [{ kind: "acceptance_check" }] : [];
  state.queue.unshift(...after, ...check, { kind: "stage_done", stage });
}

function shipSteps(state: EngineState): void {
  state.stages.ship = "running";
  state.queue.unshift(fire("run:finish", "ship"), { kind: "finish" });
}

const GATE_TEXT: Record<GateKey, string> = {
  grill: "Answer the grill in Answer mode; finishing the round continues the run.",
  acceptance: "Review the acceptance tests in Acceptance Review; approving there continues the run.",
  plan: "Look at the plan in the Graph tab, then approve it.",
  ship: "Look at the changes, then approve to run the ship prompts.",
};

function nextGateId(state: EngineState): string {
  state.gateSeq = (state.gateSeq ?? 0) + 1;
  return `g${state.gateSeq}`;
}

function openGate(state: EngineState, effects: Effect[], kind: GateKey | "question", stage: StageKey, phase: Phase, question?: string, resume?: Step): void {
  const title = kind === "question" ? "The agent is asking" : GATE_LABELS[kind];
  const text = kind === "question" ? question ?? "" : GATE_TEXT[kind];
  const id = nextGateId(state);
  state.gate = { id, kind, stage, phase, title, text, ...(question !== undefined ? { question } : {}), ...(resume ? { failedStep: resume } : {}), continuation: state.queue };
  state.queue = [fire("run:wait", stage)];
  state.status = "waiting";
  state.stages[stage] = "waiting";
  log(effects, stage, "gate", kind === "question" ? `NEEDS INPUT: ${question}` : `Waiting for you: ${title}.`);
  effects.push({ kind: "notify", event: kind === "question" ? "question" : "gate", stage, title, text, gateId: id });
}

/**
 * A failure gate; `step` null when there is nothing to re-run (a restart
 * between turns). A gate open now (a killed report prompt) is kept as
 * `previous` and comes back once this one is resolved.
 */
function openFailure(state: EngineState, effects: Effect[], step: Step | null, stage: StageKey, title: string, text: string, fireFail: boolean): void {
  const id = nextGateId(state);
  const failedStep = step ? (strip({ ...step, ...(step.kind === "turn" || step.kind === "event" ? { attempt: 0 } : {}) }) as Step) : undefined;
  const previous = state.gate ?? undefined;
  state.gate = {
    id, kind: "failure", stage, phase: step?.kind === "turn" ? step.phase : "main", title, text,
    ...(failedStep ? { failedStep } : {}), continuation: state.queue, ...(previous ? { previous } : {}),
  };
  state.queue = fireFail ? [fire("run:fail", stage)] : [];
  state.status = "failed";
  state.stages[stage] = "failed";
  log(effects, stage, "error", `${title}: ${text}`);
  effects.push({ kind: "notify", event: "failure", stage, title, text, gateId: id });
}

/** Drops a running turn's snapshot, so a re-run is prompted from the config of then. */
function strip<T extends Step>(step: T): T {
  const copy = { ...step } as T & TurnSnapshot;
  delete copy.gates;
  delete copy.ask;
  return copy;
}

function afterPhase(state: EngineState, config: FeatureRunConfig, effects: Effect[], step: Extract<Step, { kind: "turn" }>, answer: string): void {
  const { stage, phase } = step;
  const gates = step.gates ?? config.gates;
  // A revision comes back to the gate it was asked at.
  if (step.reopen) return openGate(state, effects, step.reopen, stage, phase);
  switch (stage) {
    case "grill":
      if (gates.grill) return openGate(state, effects, "grill", stage, phase);
      log(effects, stage, "gate", "Grill gate off: the agent took every recommendation (reco (auto)).");
      return completeStage(state, config, stage);
    case "plan":
      if (phase === "main" && gates.acceptance) return openGate(state, effects, "acceptance", stage, phase);
      if (gates.plan) return openGate(state, effects, "plan", stage, phase);
      return completeStage(state, config, stage);
    case "review": {
      const trimmed = answer.replace(/^[\s*_]+/, "");
      if (trimmed.startsWith(REVIEW_FAILED_MARKER)) {
        const findings = trimmed.slice(REVIEW_FAILED_MARKER.length).replace(/^[\s*_]+/, "").trim() || "Findings are still open after 3 rounds.";
        return openFailure(state, effects, step, stage, "Review still failing after round 3", findings, true);
      }
      return completeStage(state, config, stage);
    }
    case "ship":
      if (config.gates.ship) return openGate(state, effects, "ship", stage, phase);
      return shipSteps(state);
    default:
      return completeStage(state, config, stage);
  }
}

/** Applies every internal step at the front of the queue. */
export function advance(input: EngineState, config: FeatureRunConfig): Result {
  const state = clone(input);
  const effects: Effect[] = [];
  // A turn not resolved yet (its end couldn't be stored): nothing moves past it.
  if (state.status === "stopped" || state.status === "done" || state.running) return { state, effects };
  for (let guard = 0; guard < 1000; guard++) {
    const front = state.queue[0];
    if (!front) break;
    if (front.kind === "event") {
      const event = config.events.find((e) => e.id === front.id);
      if (!event || event.when !== front.when) {
        state.queue.shift();
        log(effects, front.stage, "event", `Event prompt ${front.id} was ${event ? "moved to another trigger" : "removed from the config"}, so it didn't run here.`);
        continue;
      }
    }
    if (front.kind === "turn" || front.kind === "event" || front.kind === "acceptance_check") break;
    if (state.gate && !(front.kind === "fire" && front.report)) break;
    state.queue.shift();
    if (front.kind === "fire") {
      const activations = (state.activations ??= {});
      let activation = front.activation;
      if (!activation) {
        state.activationSeq = (state.activationSeq ?? 0) + 1;
        activation = `a${state.activationSeq}`;
        activations[activation] = [...(front.done ?? [])];
      }
      const started = (activations[activation] ??= []);
      const next = config.events.find((e) => e.when === front.when && !started.includes(e.id));
      if (next) {
        started.push(next.id);
        state.queue.unshift(
          { kind: "event", id: next.id, when: front.when, root: front.root, stage: front.stage, report: front.report, activation },
          { kind: "fire", when: front.when, root: front.root, stage: front.stage, report: front.report, activation },
        );
      }
    } else if (front.kind === "stage_done") {
      state.stages[front.stage] = "done";
      const next = nextStage(front.stage);
      if (next) state.queue.unshift({ kind: "enter", stage: next });
    } else if (front.kind === "enter") {
      const stage = front.stage;
      if (stage === "ship") {
        // Ship can't be skipped: its prompts only run past the before-ship gate.
        if (config.gates.ship) openGate(state, effects, "ship", stage, "main");
        else shipSteps(state);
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
      state.activations = {};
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
  const ask = config.agentMayAsk;
  const first = !state.sessionStarted;
  state.execution = (state.execution ?? 0) + 1;
  if (front.kind === "turn") {
    state.running = { ...front, attempt: (front.attempt ?? 0) + 1, ask, gates: { ...config.gates } };
    const body = front.prompt ?? stagePrompt(config, front.stage, front.phase, stageModel(config, "implement"), state.stages.grill === "skipped");
    return { state, spawn: { kind: "turn", stage: front.stage, prompt: composePrompt(body, config, ask), model: stageModel(config, front.stage), first } };
  }
  state.running = { ...front, attempt: (front.attempt ?? 0) + 1, ask };
  const event = config.events.find((e) => e.id === front.id)!;
  return {
    state,
    spawn: { kind: "event", stage: front.stage, eventId: front.id, prompt: composePrompt(front.prompt ?? event.text, config, ask), model: config.model?.trim() || null, first },
  };
}

/** Whether the run waits for the Plan→Implement acceptance check (the runner looks for the file). */
export function pendingAcceptanceCheck(state: EngineState): boolean {
  return state.status === "running" && !state.gate && !state.running && state.queue[0]?.kind === "acceptance_check";
}

/** The Plan→Implement check: on with acceptance.md, else a recoverable failure gate that checks again on retry. */
export function resolveAcceptanceCheck(input: EngineState, config: FeatureRunConfig, exists: boolean): Result {
  void config;
  const state = clone(input);
  const effects: Effect[] = [];
  if (!pendingAcceptanceCheck(state)) return { state, effects };
  const check = state.queue.shift()!;
  if (!exists) openFailure(state, effects, check, "plan", "acceptance.md is missing", "acceptance.md isn't in the feature's folder any more, so the run can't go past planning. Restore it, then retry.", true);
  return { state, effects };
}

/** Whether the running turn is a planning turn: its end may open the acceptance gate or go past planning. */
export function needsAcceptanceCheck(state: EngineState, config: FeatureRunConfig): boolean {
  void config;
  const step = state.running;
  return !!step && step.kind === "turn" && step.stage === "plan";
}

export const NO_ACCEPTANCE = "The planning turn didn't write acceptance.md, so the run can't go on to the acceptance gate or past planning";

/**
 * A planning turn whose end would open the acceptance gate or go past
 * planning (an answer, or a question while asking is off) without
 * acceptance.md is a recoverable failure instead.
 */
export function acceptanceGuard(state: EngineState, config: FeatureRunConfig, outcome: StepOutcome, acceptanceExists: boolean): StepOutcome {
  if (acceptanceExists || !needsAcceptanceCheck(state, config)) return outcome;
  const asks = state.running?.ask ?? config.agentMayAsk;
  const proceeds = outcome.status === "ok" || (outcome.status === "needs_input" && !asks);
  return proceeds ? { status: "failed", error: NO_ACCEPTANCE, noRetry: true, sessionStarted: true } : outcome;
}

/** Refuses a Kill stage for a turn that is no longer the one running. */
export function checkExecution(state: EngineState, execution: number): void {
  if (!state.running || state.execution !== execution) throw new Error(STALE_EXECUTION);
}

/** The log line when an event prompt starts. */
export function eventStartText(config: FeatureRunConfig, id: string, root: EventWhen): string {
  const event = config.events.find((e) => e.id === id);
  return `Event prompt “${id}” (${whenLabel(event?.when ?? root)}): ${event?.text ?? ""}`;
}

function completeEvent(state: EngineState, config: FeatureRunConfig, effects: Effect[], step: Extract<WorkStep, { kind: "event" }>, outcome: Exclude<StepOutcome, { status: "killed" }>): void {
  const fail = (error: string) => {
    if (step.report) {
      log(effects, step.stage, "error", `Event prompt “${step.id}” failed: ${error}. Nothing chained to it runs.`);
      return;
    }
    openFailure(state, effects, step, step.stage, `Event prompt “${step.id}” failed`, `${error}. Nothing chained to it runs.`, true);
  };
  if (outcome.status === "failed") return fail(outcome.error);
  if (outcome.status === "needs_input") {
    // A question never counts as success: no chain starts from it.
    if (step.report) return fail(`it asked “${outcome.question}”, and prompts on this trigger only report`);
    if (!(step.ask ?? config.agentMayAsk)) return fail(`it asked “${outcome.question}” while asking is off`);
    openGate(state, effects, "question", step.stage, "main", outcome.question, strip({ ...step, attempt: 0 }));
    return;
  } else if (!outcome.answer || !outcome.answer.trim()) {
    return fail("it ended without an answer that could be read");
  }
  log(effects, step.stage, "event", `→ Event prompt “${step.id}” done.`);
  state.queue.unshift({ kind: "fire", when: `event:${step.id}` as EventWhen, root: step.root, stage: step.stage, report: step.report, ...(step.activation ? { activation: step.activation } : {}) });
}

/** Applies the outcome of the running turn. */
export function completeStep(input: EngineState, config: FeatureRunConfig, outcome: StepOutcome): Result {
  const state = clone(input);
  const effects: Effect[] = [];
  const step = state.running;
  state.running = null;
  if (!step || state.status === "stopped" || state.status === "done") return { state, effects };
  if ((outcome.status === "failed" || outcome.status === "killed") && outcome.sessionStarted === true) state.sessionStarted = true;
  if (outcome.status === "killed") {
    if (step.kind === "event" && step.report) {
      // An explicit kill stops the run even here: a failure gate without the
      // fail prompts, keeping any gate the run waited at for after it.
      openFailure(state, effects, step, step.stage, `You killed the event prompt “${step.id}”`, "Its process was stopped and nothing chained to it runs. Retry it, resume with instructions, or stop the run.", false);
      return { state, effects };
    }
    log(effects, step.stage, "error", "You killed the stage.");
    openFailure(state, effects, step, step.stage, `You killed the ${label(step.stage)} stage`, "Its process was stopped. Retry it, resume with instructions, or stop the run.", false);
    return { state, effects };
  }
  if (step.kind === "event") {
    completeEvent(state, config, effects, step, outcome);
    return { state, effects };
  }
  if (outcome.status === "failed") {
    if (step.attempt < 2 && !outcome.noRetry) {
      log(effects, step.stage, "error", `${outcome.error}. Retrying once.`);
      state.queue.unshift(strip({ ...step }));
      return { state, effects };
    }
    openFailure(state, effects, step, step.stage, `The ${label(step.stage)} stage failed`, outcome.error, true);
    return { state, effects };
  }
  if (outcome.status === "needs_input") {
    if (step.ask ?? config.agentMayAsk) {
      // Kept so the answer resumes it as it was (a revision's gate).
      openGate(state, effects, "question", step.stage, step.phase, outcome.question, strip({ ...step, attempt: 0 }));
      return { state, effects };
    }
    log(effects, step.stage, "assumption", `The agent asked “${outcome.question}”; asking is off, so it decides and states its assumption.`);
    afterPhase(state, config, effects, step, outcome.answer);
    return { state, effects };
  }
  if (!outcome.answer || !outcome.answer.trim()) {
    openFailure(state, effects, step, step.stage, `The ${label(step.stage)} stage failed`, "It ended without an answer that could be read.", true);
    return { state, effects };
  }
  afterPhase(state, config, effects, step, outcome.answer);
  return { state, effects };
}

/**
 * A run found mid-turn, or between turns, when the app starts: that turn is
 * lost, so the run stops at a recoverable failure gate that keeps the rest of
 * the run (`interrupt` in feature_run_engine.rs).
 */
export function interrupt(input: EngineState, config: FeatureRunConfig): Result {
  if (input.status === "stopped" || input.status === "done") return { state: clone(input), effects: [] };
  let state = clone(input);
  const effects: Effect[] = [];
  if (state.running) {
    const done = completeStep(state, config, { status: "failed", error: "The app closed while this stage ran", noRetry: true });
    state = done.state;
    effects.push(...done.effects);
  }
  if (state.status === "running" && !state.gate) {
    const stage = ORDER.find((k) => state.stages[k] === "running") ?? "ship";
    openFailure(state, effects, null, stage, "The app closed while the run was going", "Retry to go on from where it was.", false);
  }
  return { state, effects };
}

function resolveGate(input: EngineState, kinds: GateKind[], what: string, expected?: string | null): { state: EngineState; gate: Gate } {
  const gate = input.gate;
  if (expected && gate?.id !== expected) throw new Error(STALE_GATE);
  if (!gate || !kinds.includes(gate.kind)) throw new Error(`The run isn't waiting ${what}.`);
  const state = clone(input);
  state.gate = null;
  state.status = "running";
  state.stages[gate.stage] = "running";
  if (gate.previous) {
    // The gate the run waited at before a report prompt was killed comes back.
    const previous = structuredClone(gate.previous);
    state.gate = previous;
    state.status = previous.kind === "failure" ? "failed" : "waiting";
    state.stages[previous.stage] = previous.kind === "failure" ? "failed" : "waiting";
  }
  // Report prompts still queued for the gate (when waiting, when failed) stay first.
  state.queue = [...state.queue, ...gate.continuation];
  return { state, gate: structuredClone(gate) };
}

const APPROVABLE: GateKind[] = ["grill", "acceptance", "plan", "ship"];

function insertAfterReports(state: EngineState, gate: Gate, steps: Step[]): void {
  const reports = state.queue.length - gate.continuation.length;
  state.queue.splice(reports, 0, ...steps);
}

export function approveGate(input: EngineState, config: FeatureRunConfig, expected?: string | null): Result {
  const { state, gate } = resolveGate(input, APPROVABLE, "at a gate", expected);
  const effects: Effect[] = [];
  log(effects, gate.stage, "gate", `You approved: ${gate.title}.`);
  const head: EngineState = { ...state, queue: [] };
  if (gate.kind === "grill") completeStage(head, config, "grill");
  else if (gate.kind === "acceptance") head.queue.push({ kind: "turn", stage: "plan", phase: "rest" });
  else if (gate.kind === "plan") completeStage(head, config, "plan");
  else shipSteps(head);
  state.stages = head.stages;
  insertAfterReports(state, gate, head.queue);
  return { state, effects };
}

export function requestChanges(input: EngineState, config: FeatureRunConfig, text: string, expected?: string | null): Result {
  if (!text.trim()) throw new Error("Say what should change.");
  const { state, gate } = resolveGate(input, APPROVABLE, "at a gate", expected);
  const effects: Effect[] = [];
  log(effects, gate.stage, "gate", `You requested changes: “${text}”. The stage runs again and comes back to this gate.`);
  insertAfterReports(state, gate, [{ kind: "turn", stage: gate.stage, phase: gate.phase, prompt: changesPrompt(text, gate.title, gate.stage), reopen: gate.kind as GateKey }]);
  void config;
  return { state, effects };
}

export function answerQuestion(input: EngineState, config: FeatureRunConfig, text: string, expected?: string | null): Result {
  if (!text.trim()) throw new Error("Write an answer.");
  const { state, gate } = resolveGate(input, ["question"], "for an answer", expected);
  const effects: Effect[] = [];
  log(effects, gate.stage, "gate", `You replied: “${text}”`);
  const asked = gate.failedStep;
  if (asked?.kind === "event") {
    const original = config.events.find((e) => e.id === asked.id)?.text ?? "";
    insertAfterReports(state, gate, [{ ...asked, prompt: eventReplyPrompt(text, asked.id, original) }]);
  } else {
    const reopen = asked?.kind === "turn" ? asked.reopen : undefined;
    insertAfterReports(state, gate, [{ kind: "turn", stage: gate.stage, phase: gate.phase, prompt: replyPrompt(text, gate.stage), ...(reopen ? { reopen } : {}) }]);
  }
  return { state, effects };
}

export function retryStage(input: EngineState, config: FeatureRunConfig, expected?: string | null): Result {
  const { state, gate } = resolveGate(input, ["failure"], "at a failure", expected);
  const effects: Effect[] = [];
  log(effects, gate.stage, "gate", "You retried the stage.");
  insertAfterReports(state, gate, gate.failedStep ? [gate.failedStep] : []);
  void config;
  return { state, effects };
}

export function resumeWithInstructions(input: EngineState, config: FeatureRunConfig, text: string, expected?: string | null): Result {
  if (!text.trim()) throw new Error("Write the instructions.");
  const { state, gate } = resolveGate(input, ["failure"], "at a failure", expected);
  const effects: Effect[] = [];
  log(effects, gate.stage, "gate", `You resumed with instructions: “${text}”`);
  const step = gate.failedStep;
  if (step?.kind === "turn") insertAfterReports(state, gate, [{ ...step, prompt: resumePrompt(text, step.stage) }]);
  else if (step?.kind === "event") {
    const event = config.events.find((e) => e.id === step.id);
    insertAfterReports(state, gate, [{ ...step, prompt: `The user's instructions: ${text}\n\n${event?.text ?? ""}` }]);
  } else if (step) insertAfterReports(state, gate, [step]);
  return { state, effects };
}

export function stopRun(input: EngineState, expected?: string | null): Result {
  if (input.status === "stopped" || input.status === "done") throw new Error(`The run is already ${input.status}.`);
  if (expected && input.gate?.id !== expected) throw new Error(STALE_GATE);
  const state = clone(input);
  const effects: Effect[] = [];
  const at = state.gate?.stage ?? state.running?.stage ?? "ship";
  for (const key of ORDER) if (state.stages[key] === "running" || state.stages[key] === "waiting") state.stages[key] = "failed";
  state.status = "stopped";
  state.gate = null;
  state.queue = [];
  state.activations = {};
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
  /** The commit the run started from: its Changes and commits are base..HEAD. */
  baseCommit: string | null;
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
