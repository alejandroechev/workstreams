/**
 * Schedule rules (ADR 044, kept for pipelines by ADR 064): frequencies, the
 * next due time, and how they read. Times are ms epoch; calendar presets are
 * in the laptop's local time, so `Date`'s local constructors keep them
 * DST-correct. The same rules as `pipeline_schedule.rs`.
 */

export type ScheduleFrequency =
  | { kind: "interval"; minutes: number }
  | { kind: "daily"; time: string }
  | { kind: "weekly"; day: number; time: string };

export const MIN_INTERVAL_MINUTES = 5;
export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Why a frequency is refused, or null. */
export function validateFrequency(frequency: ScheduleFrequency): string | null {
  switch (frequency.kind) {
    case "interval":
      if (frequency.minutes < MIN_INTERVAL_MINUTES) {
        return `A schedule can't run more often than every ${MIN_INTERVAL_MINUTES} minutes.`;
      }
      return Number.isInteger(frequency.minutes) ? null : "The interval must be a whole number of minutes.";
    case "daily":
      return TIME.test(frequency.time) ? null : "The time must be HH:MM (24-hour).";
    case "weekly":
      if (!Number.isInteger(frequency.day) || frequency.day < 0 || frequency.day > 6) return "The day must be 0 (Sunday) to 6 (Saturday).";
      return TIME.test(frequency.time) ? null : "The time must be HH:MM (24-hour).";
    default:
      return `Unknown frequency: ${(frequency as { kind?: string }).kind}`;
  }
}

/** The interval in minutes, or null for calendar presets. */
export function frequencyMinutes(frequency: ScheduleFrequency): number | null {
  return frequency.kind === "interval" ? frequency.minutes : null;
}

const hm = (time: string) => time.split(":").map(Number) as [number, number];

/**
 * The first run strictly after `now`. Intervals follow the series
 * `anchor + k·interval` (k ≥ 1), so missed slots are skipped rather than
 * caught up; daily and weekly presets use local wall-clock time.
 */
export function nextRunAfter(frequency: ScheduleFrequency, anchor: number, now: number): number {
  if (frequency.kind === "interval") {
    const step = frequency.minutes * 60_000;
    // Floor also extends the series backwards when the clock moved before the anchor.
    const k = Math.floor((now - anchor) / step) + 1;
    return anchor + k * step;
  }
  const [hours, minutes] = hm(frequency.time);
  const today = new Date(now);
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset, hours, minutes, 0, 0);
    if (frequency.kind === "weekly" && candidate.getDay() !== frequency.day) continue;
    if (candidate.getTime() > now) return candidate.getTime();
  }
  /* c8 ignore next */
  throw new Error("unreachable: a weekly time always occurs within 8 days");
}

export function describeFrequency(frequency: ScheduleFrequency): string {
  switch (frequency.kind) {
    case "interval":
      if (frequency.minutes === 60) return "Hourly";
      if (frequency.minutes % 60 === 0) return `Every ${frequency.minutes / 60} hours`;
      return `Every ${frequency.minutes} minutes`;
    case "daily":
      return `Daily at ${frequency.time}`;
    case "weekly":
      return `Weekly on ${DAY_NAMES[frequency.day]} at ${frequency.time}`;
  }
}

const pad = (n: number) => String(n).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "today 18:05", "tomorrow 09:00", or "Mon 30 Nov 09:00". */
export function formatNextRun(nextRunAt: number | null, now: number): string {
  if (nextRunAt === null) return "not planned";
  const when = new Date(nextRunAt);
  const clock = `${pad(when.getHours())}:${pad(when.getMinutes())}`;
  const today = new Date(now);
  const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((dayStart(when) - dayStart(today)) / 86_400_000);
  if (days === 0) return `today ${clock}`;
  if (days === 1) return `tomorrow ${clock}`;
  return `${DAY_NAMES[when.getDay()].slice(0, 3)} ${when.getDate()} ${MONTHS[when.getMonth()]} ${clock}`;
}


/** Three runs in a row that can't start pause a schedule. */
export const MAX_CONSECUTIVE_FAILURES = 3;
/** Ticks further apart than this mean the scheduler wasn't running in between (asleep, closed). */
export const MAX_TICK_GAP_MS = 2 * 60 * 1000;

export type DueDecision = { action: "wait" } | { action: "plan" } | { action: "missed" } | { action: "skip"; why: string } | { action: "run" };

/** Why a due run can't start now (`Busy` in `pipeline_schedule.rs`). */
export interface DueBusy {
  archived: boolean;
  /** The workstream is in Conversation or Pairing. */
  otherMode: boolean;
  /** A run of it is under way. */
  running: boolean;
  /** Its session is open in another process. */
  sessionOpen: boolean;
}

export const SKIP_REASONS = {
  otherMode: "Skipped: the workstream was in another mode.",
  running: "Skipped: the previous run was still going.",
  sessionOpen: "Skipped: the session was open in another tile.",
} as const;

/**
 * What the scheduler does with a pipeline now (`decide` in Rust). A slot that
 * fell while the scheduler wasn't running (`activeSince` null, or after it) is
 * missed: planned afresh, never caught up.
 */
export function decidePipelineDue(
  schedule: { frequency: ScheduleFrequency | null; paused: boolean; nextRunAt: number | null },
  now: number,
  activeSince: number | null,
  busy: DueBusy,
): DueDecision {
  if (!schedule.frequency || schedule.paused || busy.archived) return { action: "wait" };
  if (schedule.nextRunAt === null) return { action: "plan" };
  if (now < schedule.nextRunAt) return { action: "wait" };
  if (activeSince === null || schedule.nextRunAt <= activeSince) return { action: "missed" };
  if (busy.otherMode) return { action: "skip", why: SKIP_REASONS.otherMode };
  if (busy.running) return { action: "skip", why: SKIP_REASONS.running };
  if (busy.sessionOpen) return { action: "skip", why: SKIP_REASONS.sessionOpen };
  return { action: "run" };
}
