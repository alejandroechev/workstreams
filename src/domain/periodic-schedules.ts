import type { ScheduleFrequency } from "./schedules";
import { needsInputQuestion } from "./headless-turn";

export * from "./schedules";
export * from "./headless-turn";

/**
 * Periodic sessions (ADR 044, ADR 046): the pure model.
 *
 * A schedule belongs to one Periodic session tile and its Copilot session. At
 * each due time the app starts one headless, non-interactive Copilot call on
 * that session (`periodic_runner.rs`). Everything here is free of I/O so the
 * runner (`schedule-runner.ts`) and the UI share one set of rules. Times are
 * ms epoch; calendar presets are in the laptop's local time, so `Date`'s local
 * constructors keep them DST-correct.
 */

/**
 * "interrupted": the app quit while the run was going. Not a failure.
 * "needs_input": the agent ended its reply with a question for the user.
 */
export type ScheduleResult = "ok" | "running" | "skipped" | "interrupted" | "failed" | "timed_out" | "needs_input";

/** What started a run: its schedule, Run now, the tile's reply box, or a phone reply. */
export type PeriodicRunKind = "scheduled" | "manual" | "reply" | "phone";
export type PeriodicRunStatus = "running" | "ok" | "failed" | "timed_out" | "needs_input" | "skipped" | "interrupted";

export interface PeriodicToolCall {
  id: string;
  name: string;
  status: "running" | "ok" | "failed";
}

/** One headless run (or skipped slot) in a Periodic session tile's run log (`periodic_runs.rs`). */
export interface PeriodicRun {
  id: string;
  schedule_id: string;
  tile_id: string;
  kind: PeriodicRunKind;
  status: PeriodicRunStatus;
  started_at: number;
  ended_at: number | null;
  exit_code: number | null;
  /** What was asked, without the app's needs-input instruction. */
  prompt: string;
  answer: string | null;
  question: string | null;
  error: string | null;
  tools: PeriodicToolCall[];
  /** Every agent message of the run, in order (saved while it goes). */
  messages: string[];
  events_path: string | null;
}

/**
 * What a run's detail shows: every agent message, in order. A run stored
 * before messages were kept shows its answer. A needs-input run's last
 * message is its question, shown on its own, so it isn't repeated here.
 */
export function shownMessages(run: Pick<PeriodicRun, "messages" | "answer" | "question">): string[] {
  const messages = run.messages?.length ? run.messages : run.answer ? [run.answer] : [];
  return run.question !== null && messages.length > 0 && needsInputQuestion(messages[messages.length - 1]) !== null
    ? messages.slice(0, -1)
    : messages;
}

/**
 * The run log after a re-read: a running run keeps what live events already
 * showed when the read is older (fewer messages or tool calls), so a re-read
 * never wipes it back to just "Running".
 */
export function mergeRunLog(read: PeriodicRun[], current: PeriodicRun[] | null): PeriodicRun[] {
  if (!current) return read;
  const live = new Map(current.filter((r) => r.status === "running").map((r) => [r.id, r]));
  return read.map((r) => {
    const seen = live.get(r.id);
    if (!seen || r.status !== "running") return r;
    const progress = (x: PeriodicRun) => (x.messages?.length ?? 0) + x.tools.length;
    return progress(seen) > progress(r) ? seen : r;
  });
}

export interface PeriodicSchedule {
  id: string;
  tile_id: string;
  workstream_id: string;
  prompt: string;
  frequency: ScheduleFrequency;
  notify_inbox: boolean;
  notify_phone: boolean;
  paused: boolean;
  /** Null: not planned yet (new from an agent, or just resumed); the runner plans it. */
  next_run_at: number | null;
  last_run_at: number | null;
  last_result: ScheduleResult | null;
  last_error: string | null;
  /** Consecutive failures ("could not start", "timed out"); a skip doesn't count. */
  failures: number;
  /** "Run now" asked for (UI or `schedule.run`); the runner clears it. */
  run_requested: boolean;
  /** When Run now was asked for; an old request, or one from before this app started, expires. */
  run_requested_at: number | null;
  created_at: number;
  /** Bumped on every stored change; the runner claims a run against the revision it read. */
  revision: number;
  /** The tile's Copilot session, assigned when the schedule was made. */
  session_id: string | null;
  /** A run created the session: later runs resume it. */
  session_started: boolean;
  /** An ordinary Copilot tile open on the same session: the schedule is paused while it is. */
  interactive_tile_id: string | null;
}

export const MAX_CONSECUTIVE_FAILURES = 3;
export const RUN_TIMEOUT_MS = 60 * 60 * 1000;
/** Ticks further apart than this mean the scheduler wasn't running in between (laptop asleep). */
export const MAX_TICK_GAP_MS = 2 * 60 * 1000;
/** A Run now not picked up within this long is dropped. */
export const RUN_REQUEST_TTL_MS = 5 * 60 * 1000;

/** Appended to every run's prompt; the same text as `NEEDS_INPUT_INSTRUCTION` in `periodic_runner.rs`. */
export const NEEDS_INPUT_INSTRUCTION =
  "(From Workstreams: this run is unattended and nobody can answer you during it. If you need a decision or information from the user before you can go on, do not guess: stop, and begin your final reply with NEEDS INPUT: followed by your question.)";
export const PAUSED_INTERACTIVE = "Paused while open interactively";

export type DueDecision =
  | { action: "wait" }
  | { action: "plan" }
  | { action: "missed" }
  | { action: "expire" }
  | { action: "skip"; manual?: true }
  | { action: "run"; manual: boolean };

export interface DueContext {
  now: number;
  /** A run is going in the tile. */
  busy: boolean;
  /** An ordinary tile is open on the session: nothing starts, and due slots pass. */
  interactive: boolean;
  /** The workstream is archived: nothing runs. */
  archived: boolean;
  /**
   * The previous tick, when the scheduler has been running since then; null
   * on the first tick after the app started or after a gap (asleep). Only a
   * slot that fell after it runs; anything older was missed.
   */
  activeSince: number | null;
  /** When this app instance started: older Run now requests expire. */
  startedAt: number;
}

/** What the runner should do with a schedule now. */
export function decideDue(schedule: PeriodicSchedule, context: DueContext): DueDecision {
  if (schedule.run_requested) {
    const at = schedule.run_requested_at;
    const fresh = at !== null && at >= context.startedAt && context.now - at <= RUN_REQUEST_TTL_MS;
    if (!fresh || context.archived || context.interactive) return { action: "expire" };
    // Run now is explicit, so it runs even a paused schedule; a paused one never runs by itself.
    return context.busy ? { action: "skip", manual: true } : { action: "run", manual: true };
  }
  if (schedule.paused || context.archived) return { action: "wait" };
  if (schedule.next_run_at === null) return { action: "plan" };
  if (context.now < schedule.next_run_at) return { action: "wait" };
  if (context.interactive || context.activeSince === null || schedule.next_run_at <= context.activeSince) return { action: "missed" };
  return context.busy ? { action: "skip" } : { action: "run", manual: false };
}

export type RunOutcome =
  | { result: "ok" }
  | { result: "needs_input" }
  | { result: "skipped" }
  | { result: "interrupted" }
  | { result: "failed"; error: string }
  | { result: "timed_out" };

/** The state change a run's outcome causes, and whether it paused the schedule. */
export function applyRunResult(
  schedule: PeriodicSchedule,
  outcome: RunOutcome,
  now: number,
): { patch: Partial<PeriodicSchedule>; autoPaused: boolean } {
  if (outcome.result === "skipped") {
    return { patch: { last_result: "skipped", last_run_at: now }, autoPaused: false };
  }
  if (outcome.result === "interrupted") return { patch: { last_result: "interrupted" }, autoPaused: false };
  if (outcome.result === "ok" || outcome.result === "needs_input") {
    return { patch: { last_result: outcome.result, last_error: null, failures: 0 }, autoPaused: false };
  }
  const failures = schedule.failures + 1;
  const error = outcome.result === "failed" ? outcome.error : "The run was still going after 60 minutes, so it was stopped.";
  const pause = failures >= MAX_CONSECUTIVE_FAILURES && !schedule.paused;
  return {
    patch: { last_result: outcome.result, last_error: error, failures, ...(pause ? { paused: true } : {}) },
    autoPaused: pause,
  };
}

/** What a finished run means for its schedule; null while it is still going. */
export function outcomeOfRun(run: Pick<PeriodicRun, "status" | "error">): RunOutcome | null {
  switch (run.status) {
    case "running":
      return null;
    case "failed":
      return { result: "failed", error: run.error ?? "The run failed." };
    default:
      return { result: run.status };
  }
}

/** The prompt a run sends: verbatim, plus the needs-input instruction. */
export function composeRunPrompt(prompt: string): string {
  return `${prompt}\n\n${NEEDS_INPUT_INSTRUCTION}`;
}

/** "timed out", "needs input": a result as people read it. */
export function resultLabel(result: string): string {
  return result.replace(/_/g, " ");
}

export function describeLastResult(schedule: Pick<PeriodicSchedule, "last_result" | "last_error">): string {
  if (!schedule.last_result) return "never run";
  const label = resultLabel(schedule.last_result);
  const failed = schedule.last_result === "failed" || schedule.last_result === "timed_out";
  return schedule.last_error && failed ? `${label}: ${schedule.last_error}` : label;
}

/** The notice an old tile shows once its schedule moved (the same text as `moved_notice` in Rust). */
export function movedNotice(title: string): string {
  return `This tile's schedule moved to the Periodic session tile "${title}", which runs it on this same session. ` +
    "It stays paused while this tile is open on the session; close this tile to let it run.";
}

export function promptFirstLine(prompt: string): string {
  return prompt.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "";
}
