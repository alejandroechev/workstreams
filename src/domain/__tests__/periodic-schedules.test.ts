import { afterAll, describe, expect, it } from "vitest";
import {
  applyRunResult,
  composeRunPrompt,
  decideDue,
  describeLastResult,
  MAX_CONSECUTIVE_FAILURES,
  NEEDS_INPUT_INSTRUCTION,
  RUN_REQUEST_TTL_MS,
  outcomeOfRun,
  promptFirstLine,
  type PeriodicRun,
  type PeriodicSchedule,
} from "../periodic-schedules";

// DST cases need a zone with a change; Santiago springs forward at midnight.
const originalTz = process.env.TZ;
process.env.TZ = "America/Santiago";
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();

function schedule(overrides: Partial<PeriodicSchedule> = {}): PeriodicSchedule {
  return {
    id: "s1",
    tile_id: "t1",
    workstream_id: "w1",
    prompt: "Check for new videos",
    frequency: { kind: "daily", time: "09:00" },
    notify_inbox: false,
    notify_phone: false,
    paused: false,
    next_run_at: null,
    last_run_at: null,
    last_result: null,
    last_error: null,
    failures: 0,
    run_requested: false,
    run_requested_at: null,
    created_at: 0,
    revision: 0,
    session_id: "S",
    session_started: false,
    interactive_tile_id: null,
    ...overrides,
  };
}

describe("decideDue", () => {
  const due = at(2026, 11, 23, 9, 0);
  // The scheduler ticked 15 s before the due time: it was awake when the slot fell.
  const awake = (now: number, over: Partial<{ busy: boolean; archived: boolean; interactive: boolean; activeSince: number | null; startedAt: number }> = {}) =>
    ({ now, busy: false, archived: false, interactive: false, activeSince: due - 15_000, startedAt: 0, ...over });

  it("waits until the due time", () => {
    expect(decideDue(schedule({ next_run_at: due }), awake(due - 1))).toEqual({ action: "wait" });
  });

  it("asks for a next run when none is set", () => {
    expect(decideDue(schedule(), awake(due))).toEqual({ action: "plan" });
  });

  it("runs when due and idle, even if the user typed recently", () => {
    expect(decideDue(schedule({ next_run_at: due }), awake(due + 1000))).toEqual({ action: "run", manual: false });
  });

  it("while a tile is open interactively on the session, a due slot is passed over (no catch-up) and Run now is dropped", () => {
    expect(decideDue(schedule({ next_run_at: due }), awake(due + 1000, { interactive: true }))).toEqual({ action: "missed" });
    expect(decideDue(schedule({ next_run_at: due + 5000 }), awake(due + 1000, { interactive: true }))).toEqual({ action: "wait" });
    expect(decideDue(schedule({ run_requested: true, run_requested_at: due }), awake(due, { interactive: true }))).toEqual({ action: "expire" });
  });

  it("skips a run due while another run is going", () => {
    expect(decideDue(schedule({ next_run_at: due }), awake(due + 1000, { busy: true }))).toEqual({ action: "skip" });
  });

  it("treats a slot that fell while the scheduler wasn't running (start, sleep) as missed, however recent (finding 8)", () => {
    expect(decideDue(schedule({ next_run_at: due }), awake(due + 1000, { activeSince: null }))).toEqual({ action: "missed" });
    expect(decideDue(schedule({ next_run_at: due }), awake(due + 1000, { activeSince: due }))).toEqual({ action: "missed" });
    expect(decideDue(schedule({ next_run_at: due }), awake(due + 60 * 60 * 1000, { activeSince: due - 60 * 60 * 1000 }))).toEqual({ action: "run", manual: false });
  });

  it("never runs a paused schedule at its due time, but Run now still runs it", () => {
    expect(decideDue(schedule({ next_run_at: due, paused: true }), awake(due))).toEqual({ action: "wait" });
    expect(decideDue(schedule({ run_requested: true, run_requested_at: due - 1, paused: true }), awake(due))).toEqual({ action: "run", manual: true });
  });

  it("runs now when asked, unless mid-turn", () => {
    expect(decideDue(schedule({ run_requested: true, run_requested_at: due, next_run_at: due + 999_999 }), awake(due))).toEqual({ action: "run", manual: true });
    expect(decideDue(schedule({ run_requested: true, run_requested_at: due }), awake(due, { busy: true }))).toEqual({ action: "skip", manual: true });
  });

  it("expires a Run now without a time, older than the TTL, or from before the app started (finding 8)", () => {
    expect(decideDue(schedule({ run_requested: true }), awake(due))).toEqual({ action: "expire" });
    expect(decideDue(schedule({ run_requested: true, run_requested_at: due - RUN_REQUEST_TTL_MS - 1 }), awake(due))).toEqual({ action: "expire" });
    expect(decideDue(schedule({ run_requested: true, run_requested_at: due - 1 }), awake(due, { startedAt: due }))).toEqual({ action: "expire" });
  });

  it("does nothing for an archived workstream but drop its Run now (finding 4)", () => {
    expect(decideDue(schedule({ next_run_at: due }), awake(due, { archived: true }))).toEqual({ action: "wait" });
    expect(decideDue(schedule({ run_requested: true, run_requested_at: due }), awake(due, { archived: true }))).toEqual({ action: "expire" });
  });
});

describe("applyRunResult", () => {
  const now = at(2026, 11, 23, 9, 0);

  it("resets failures on ok and on needs input", () => {
    const ok = applyRunResult(schedule({ failures: 2 }), { result: "ok" }, now);
    expect(ok.patch).toMatchObject({ last_result: "ok", failures: 0, last_error: null });
    expect(ok.autoPaused).toBe(false);
    const ask = applyRunResult(schedule({ failures: 2 }), { result: "needs_input" }, now);
    expect(ask.patch).toMatchObject({ last_result: "needs_input", failures: 0, last_error: null });
  });

  it("records a skip without counting it as a failure", () => {
    const { patch } = applyRunResult(schedule({ failures: 2 }), { result: "skipped" }, now);
    expect(patch).toMatchObject({ last_result: "skipped" });
    expect(patch.failures).toBeUndefined();
    expect(patch.paused).toBeUndefined();
  });

  it("counts failed and timed out runs, and pauses after 3 in a row", () => {
    let s = schedule();
    const first = applyRunResult(s, { result: "failed", error: "exit code 1" }, now);
    expect(first.patch).toMatchObject({ last_result: "failed", failures: 1, last_error: "exit code 1" });
    s = { ...s, ...first.patch };
    const second = applyRunResult(s, { result: "timed_out" }, now);
    expect(second.patch).toMatchObject({ last_result: "timed_out" });
    expect(second.patch.last_error).toMatch(/60 minutes/);
    s = { ...s, ...second.patch };
    expect(second.autoPaused).toBe(false);
    const third = applyRunResult(s, { result: "failed", error: "could not start" }, now);
    expect(third.patch).toMatchObject({ failures: MAX_CONSECUTIVE_FAILURES, paused: true });
    expect(third.autoPaused).toBe(true);
  });

  it("records an interrupted run without counting or resetting failures", () => {
    const { patch, autoPaused } = applyRunResult(schedule({ failures: 2 }), { result: "interrupted" }, now);
    expect(patch).toEqual({ last_result: "interrupted" });
    expect(autoPaused).toBe(false);
  });

  it("does not re-announce a pause on a schedule already paused", () => {
    const { autoPaused } = applyRunResult(schedule({ failures: 5, paused: true }), { result: "timed_out" }, now);
    expect(autoPaused).toBe(false);
  });
});

describe("outcomeOfRun", () => {
  const run = (over: Partial<PeriodicRun>): PeriodicRun => ({
    id: "r", schedule_id: "s1", tile_id: "t1", kind: "scheduled", status: "ok", started_at: 1, ended_at: 2, exit_code: 0,
    prompt: "P", answer: null, question: null, error: null, tools: [], messages: [], events_path: null, ...over,
  });

  it("maps a finished run to its outcome, and a running one to null", () => {
    expect(outcomeOfRun(run({ status: "ok" }))).toEqual({ result: "ok" });
    expect(outcomeOfRun(run({ status: "needs_input" }))).toEqual({ result: "needs_input" });
    expect(outcomeOfRun(run({ status: "failed", error: "exit code 1" }))).toEqual({ result: "failed", error: "exit code 1" });
    expect(outcomeOfRun(run({ status: "failed" }))).toEqual({ result: "failed", error: "The run failed." });
    expect(outcomeOfRun(run({ status: "timed_out" }))).toEqual({ result: "timed_out" });
    expect(outcomeOfRun(run({ status: "interrupted" }))).toEqual({ result: "interrupted" });
    expect(outcomeOfRun(run({ status: "skipped" }))).toEqual({ result: "skipped" });
    expect(outcomeOfRun(run({ status: "running" }))).toBeNull();
  });
});

describe("the headless run (mirror of periodic_runner.rs)", () => {
  it("sends the prompt verbatim plus the needs-input instruction, and no notify instructions", () => {
    const prompt = "  Check  the course\n\tfor new videos  ";
    const out = composeRunPrompt(prompt);
    expect(out).toBe(`${prompt}\n\n${NEEDS_INPUT_INSTRUCTION}`);
    expect(NEEDS_INPUT_INSTRUCTION).toContain("NEEDS INPUT:");
    expect(out).not.toMatch(/ws-message|companion-reply/);
  });

});

describe("descriptions", () => {
  it("describes the last result", () => {
    expect(describeLastResult(schedule())).toBe("never run");
    expect(describeLastResult(schedule({ last_result: "ok" }))).toBe("ok");
    expect(describeLastResult(schedule({ last_result: "failed", last_error: "exit code 1" }))).toBe("failed: exit code 1");
    expect(describeLastResult(schedule({ last_result: "timed_out", last_error: "late" }))).toBe("timed out: late");
    expect(describeLastResult(schedule({ last_result: "needs_input" }))).toBe("needs input");
  });

  it("takes the prompt's first non-empty line", () => {
    expect(promptFirstLine("\n  Check videos \nthen summarise")).toBe("Check videos");
    expect(promptFirstLine("   ")).toBe("");
  });
});
