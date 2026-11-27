/**
 * Failure reports of Failure-report pipelines (ADR 045, ADR 047). The native
 * side (`src-tauri/src/pipeline_digest.rs`) is the source of truth; this
 * mirror lets the in-memory backend behave the same in tests and E2E, and
 * holds what the Inbox shows.
 */

/** What a Failure-report pipeline starts with unless another is chosen. */
export const DEFAULT_SCHEDULE = "days:1@09:00";
/** Failed runs per pipeline per local day whose failing step is fetched. */
export const STEP_FETCHES_PER_DAY = 20;
/** The longest gap one digest covers. */
export const MAX_WINDOW_DAYS = 7;
/** New auto-started investigations allowed in any rolling 24 hours. */
export const AUTO_STARTS_PER_DAY = 3;

/** Whether a Daily-failures pipeline's digest also starts its investigation. */
export type AutoInvestigate = "off" | "digest";

export const AUTO_INVESTIGATE_LABELS: Record<AutoInvestigate, string> = { off: "Off", digest: "With digest" };

/** Whether the failing step of a failed run is known, coming, or won't be fetched. */
export type StepState = "none" | "pending" | "fetched" | "not_fetched";

/** A run kept for a digest (every in-scope run, so totals can be counted). */
export interface KeptRun {
  run_id: number;
  run_number: string;
  result: string;
  branch: string;
  trigger: string;
  finished_at: string;
  commit: string;
  step: string | null;
  step_state: StepState;
}

/** `YYYY-MM-DD` of a date in the local time zone. */
export function localDay(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
}

/** A failed run in a digest, newest first. */
export interface DigestRun {
  run_id: number;
  run_number: string;
  branch: string;
  trigger: string;
  finished_at: string;
  commit: string;
  url: string;
  step: string | null;
  step_state: StepState;
  /** The workstream investigating this one run, when there is one. */
  investigation: string | null;
}

/** One digest entry in the Inbox: a failing pipeline's day. */
export interface PipelineDigest {
  id: string;
  pipeline_id: string;
  pipeline_name: string;
  project: string;
  organization: string;
  repo: string | null;
  window_start: string;
  window_end: string;
  /** The period the window covers, for the title: "last 4 h". */
  period: string;
  total: number;
  failed: number;
  state: "still_failing" | "passed_since";
  runs: DigestRun[];
  is_read: boolean;
  created_at: string;
  /** The workstream investigating this digest's failures, when there is one. */
  investigation: string | null;
  /** Auto-investigate will start its investigation on the app's next pass. */
  auto_pending: boolean;
}

/**
 * The instant a local wall-clock time names, as pipeline_digest::resolve: the
 * earlier one when the clock is set back, and for a time skipped by a
 * spring-forward the first valid minute after the gap (JS alone would move it
 * forward by the gap's length).
 */
export function localInstant(year: number, month: number, day: number, hour: number, minute: number): Date {
  for (let k = 0; k <= 180; k++) {
    const wall = new Date(Date.UTC(year, month, day, hour, minute + k));
    const at = new Date(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate(), wall.getUTCHours(), wall.getUTCMinutes());
    if (at.getHours() === wall.getUTCHours() && at.getMinutes() === wall.getUTCMinutes() && at.getDate() === wall.getUTCDate()) return at;
  }
  return new Date(year, month, day, hour, minute);
}

// ── Report schedules (mirror of pipeline_digest::Schedule) ──

const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
export type Weekday = (typeof WEEKDAYS)[number];
export const SCHEDULE_WEEKDAYS: Weekday[] = [...WEEKDAYS];

/** A schedule, read: every N hours, every N days at a local time, or weekdays at a local time. */
export type Schedule =
  | { kind: "hours"; every: number }
  | { kind: "days"; every: number; at: string }
  | { kind: "weekly"; days: Weekday[]; at: string };

function hhmm(text: string): string | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return `${m[1].padStart(2, "0")}:${m[2]}`;
}

/** Reads a schedule (`hours:4` / `4h`, `days:2@09:00` / `2d@09:00`, `weekly:mon,thu@09:00`). */
export function readSchedule(text: string): { ok: true; schedule: Schedule } | { ok: false; error: string } {
  const t = text.trim().toLowerCase();
  const time = (at: string) => hhmm(at);
  const count = (n: string, max: number, what: string): number | string => {
    const v = /^\d+$/.test(n.trim()) ? Number(n) : NaN;
    return v >= 1 && v <= max ? v : `Every N ${what} must be 1 to ${max}; got '${n}'`;
  };
  if (t.startsWith("weekly:")) {
    const [days, at] = t.slice(7).split("@");
    if (at === undefined) return { ok: false, error: `A weekly schedule needs a time: weekly:mon,thu@HH:MM; got '${t}'` };
    const chosen: Weekday[] = [];
    for (const day of days.split(",").map((d) => d.trim()).filter(Boolean)) {
      if (!(WEEKDAYS as readonly string[]).includes(day)) return { ok: false, error: `Unknown weekday '${day}'; use mon, tue, wed, thu, fri, sat or sun` };
      if (!chosen.includes(day as Weekday)) chosen.push(day as Weekday);
    }
    if (chosen.length === 0) return { ok: false, error: "Pick at least one weekday for a weekly schedule" };
    const parsed = time(at);
    if (!parsed) return { ok: false, error: `The time must be HH:MM (24-hour); got '${at}'` };
    chosen.sort((a, b) => WEEKDAYS.indexOf(a) - WEEKDAYS.indexOf(b));
    return { ok: true, schedule: { kind: "weekly", days: chosen, at: parsed } };
  }
  const [head, at] = t.split("@");
  const hours = head.startsWith("hours:") ? head.slice(6) : head.endsWith("h") ? head.slice(0, -1) : null;
  if (hours !== null) {
    if (at !== undefined) return { ok: false, error: `Every N hours takes no time of day; got '${t}'` };
    const n = count(hours, 23, "hours");
    return typeof n === "string" ? { ok: false, error: n } : { ok: true, schedule: { kind: "hours", every: n } };
  }
  const days = head.startsWith("days:") ? head.slice(5) : head.endsWith("d") ? head.slice(0, -1) : null;
  if (days !== null) {
    const n = count(days, 14, "days");
    if (typeof n === "string") return { ok: false, error: n };
    if (at === undefined) return { ok: false, error: `Every N days needs a time: ${n}d@HH:MM (HH:MM, 24-hour)` };
    const parsed = time(at);
    if (!parsed) return { ok: false, error: `The time must be HH:MM (24-hour); got '${at}'` };
    return { ok: true, schedule: { kind: "days", every: n, at: parsed } };
  }
  return { ok: false, error: `Unknown schedule '${t}'; use 4h, 2d@09:00 or weekly:mon,thu@09:00` };
}

/** The stored form of a schedule. */
export function scheduleText(s: Schedule): string {
  if (s.kind === "hours") return `hours:${s.every}`;
  if (s.kind === "days") return `days:${s.every}@${s.at}`;
  return `weekly:${s.days.join(",")}@${s.at}`;
}

/** Validates and normalises a schedule to its stored form. */
export function parseSchedule(text: string): { ok: true; value: string } | { ok: false; error: string } {
  const read = readSchedule(text);
  return read.ok ? { ok: true, value: scheduleText(read.schedule) } : read;
}

function stored(text: string | null | undefined): Schedule {
  const read = readSchedule(text ?? "");
  return read.ok ? read.schedule : (readSchedule(DEFAULT_SCHEDULE) as { ok: true; schedule: Schedule }).schedule;
}

/** "every 4 h", "every 2 days at 09:00", "every day at 09:00", "Mon, Thu at 09:00". */
export function scheduleLabel(text: string): string {
  const s = stored(text);
  if (s.kind === "hours") return `every ${s.every} h`;
  if (s.kind === "days") return s.every === 1 ? `every day at ${s.at}` : `every ${s.every} days at ${s.at}`;
  return `${s.days.map((d) => WEEKDAY_LABELS[WEEKDAYS.indexOf(d)]).join(", ")} at ${s.at}`;
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

/** The longest gap one report covers: the larger of 7 days and the period. */
export function maxWindowMs(text: string): number {
  const s = stored(text);
  const period = s.kind === "hours" ? s.every * HOUR : s.kind === "days" ? s.every * DAY : 7 * DAY;
  return Math.max(period, MAX_WINDOW_DAYS * DAY);
}

/** The first slot after `since` (entering the mode or the last report); day and week slots are local, DST-safe. */
export function nextSlot(text: string, since: Date): Date {
  const s = stored(text);
  if (s.kind === "hours") return new Date(since.getTime() + s.every * HOUR);
  const [h, m] = s.at.split(":").map(Number);
  const [y, mo, d] = [since.getFullYear(), since.getMonth(), since.getDate()];
  const offsets = s.kind === "days"
    ? [0, 1, 2, 3].map((k) => k * s.every)
    : [0, 1, 2, 3, 4, 5, 6, 7, 8].filter((k) => s.days.includes(WEEKDAYS[(new Date(y, mo, d + k).getDay() + 6) % 7]));
  for (const k of offsets) {
    const slot = localInstant(y, mo, d + k, h, m);
    if (slot.getTime() > since.getTime()) return slot;
  }
  return new Date(since.getTime() + (s.kind === "days" ? s.every : 7) * DAY);
}

/** "last 4 h", "last 30 h", "last 7 days": the period a report's window covers. */
export function periodLabel(start: string, end: string): string {
  const minutes = Math.max(0, Math.floor((new Date(end).getTime() - new Date(start).getTime()) / 60000));
  const hours = Math.max(1, Math.floor((minutes + 30) / 60));
  return hours < 48 ? `last ${hours} h` : `last ${Math.floor((hours + 12) / 24)} days`;
}

/** "Failure report — CI-Main · last 4 h". */
export function reportTitle(report: Pick<PipelineDigest, "pipeline_name" | "period">): string {
  return `Failure report — ${report.pipeline_name} · ${report.period}`;
}

/** "5 of 12 failed". */
export function digestCounts(digest: Pick<PipelineDigest, "failed" | "total">): string {
  return `${digest.failed} of ${digest.total} failed`;
}

export function digestStateLabel(state: PipelineDigest["state"]): string {
  return state === "passed_since" ? "Passed since" : "Still failing";
}

/** What an expanded run says about its failing step. */
export function stepLabel(run: Pick<DigestRun, "step" | "step_state">): string {
  if (run.step) return run.step;
  if (run.step_state === "not_fetched") return "step not fetched";
  if (run.step_state === "pending") return "step not known yet";
  return "no failing step reported";
}
