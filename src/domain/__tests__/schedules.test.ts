import { afterAll, describe, expect, it } from "vitest";
import { decidePipelineDue, describeFrequency, formatNextRun, frequencyMinutes, nextRunAfter, SKIP_REASONS, validateFrequency } from "../schedules";

// DST cases need a zone with a change; Santiago springs forward at midnight.
const originalTz = process.env.TZ;
process.env.TZ = "America/Santiago";
afterAll(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

const at = (y: number, m: number, d: number, h = 0, min = 0) => new Date(y, m - 1, d, h, min).getTime();

describe("validateFrequency", () => {
  it("accepts every preset at or above five minutes", () => {
    expect(validateFrequency({ kind: "interval", minutes: 60 })).toBeNull();
    expect(validateFrequency({ kind: "interval", minutes: 5 })).toBeNull();
    expect(validateFrequency({ kind: "daily", time: "09:00" })).toBeNull();
    expect(validateFrequency({ kind: "weekly", day: 1, time: "23:59" })).toBeNull();
  });

  it("refuses anything more frequent than every 5 minutes, naming the minimum", () => {
    expect(validateFrequency({ kind: "interval", minutes: 1 })).toMatch(/5 minutes/);
    expect(validateFrequency({ kind: "interval", minutes: 4.5 })).toMatch(/5 minutes/);
  });

  it("refuses malformed times, days and intervals", () => {
    expect(validateFrequency({ kind: "daily", time: "9am" })).toMatch(/HH:MM/);
    expect(validateFrequency({ kind: "daily", time: "24:00" })).toMatch(/HH:MM/);
    expect(validateFrequency({ kind: "weekly", day: 7, time: "09:00" })).toMatch(/day/);
    expect(validateFrequency({ kind: "interval", minutes: Number.NaN })).toMatch(/whole number/);
    expect(validateFrequency({ kind: "interval", minutes: 7.5 })).toMatch(/whole number/);
    expect(validateFrequency({ kind: "monthly" } as never)).toMatch(/Unknown/);
  });
});

describe("nextRunAfter", () => {
  it("runs daily at the next HH:MM strictly after now", () => {
    const freq = { kind: "daily", time: "09:00" } as const;
    expect(nextRunAfter(freq, 0, at(2026, 11, 23, 8, 0))).toBe(at(2026, 11, 23, 9, 0));
    expect(nextRunAfter(freq, 0, at(2026, 11, 23, 9, 0))).toBe(at(2026, 11, 24, 9, 0));
    expect(nextRunAfter(freq, 0, at(2026, 11, 23, 16, 42))).toBe(at(2026, 11, 24, 9, 0));
  });

  it("runs weekly on the given day (0 = Sunday)", () => {
    const freq = { kind: "weekly", day: 1, time: "10:30" } as const; // Monday
    // 2026-11-23 is a Monday.
    expect(nextRunAfter(freq, 0, at(2026, 11, 23, 10, 0))).toBe(at(2026, 11, 23, 10, 30));
    expect(nextRunAfter(freq, 0, at(2026, 11, 23, 11, 0))).toBe(at(2026, 11, 30, 10, 30));
    expect(nextRunAfter(freq, 0, at(2026, 11, 25, 9, 0))).toBe(at(2026, 11, 30, 10, 30));
  });

  it("runs intervals on the series anchored at the anchor, skipping missed slots", () => {
    const freq = { kind: "interval", minutes: 120 } as const;
    const anchor = at(2026, 11, 23, 8, 0);
    expect(nextRunAfter(freq, anchor, anchor)).toBe(at(2026, 11, 23, 10, 0));
    expect(nextRunAfter(freq, anchor, at(2026, 11, 23, 10, 0))).toBe(at(2026, 11, 23, 12, 0));
    // Asleep from 10:30 to 17:10: the next slot after waking, no catch-up.
    expect(nextRunAfter(freq, anchor, at(2026, 11, 23, 17, 10))).toBe(at(2026, 11, 23, 18, 0));
    // An anchor in the future (clock moved back) still yields the first slot after now.
    expect(nextRunAfter(freq, at(2026, 11, 24, 0, 0), anchor)).toBe(at(2026, 11, 23, 10, 0));
  });

  it("follows DST: daily 09:00 stays 09:00 local across a change (America/Santiago)", () => {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const freq = { kind: "daily", time: "09:00" } as const;
    // Chile springs forward on the first Sunday of September (2026-09-06, 00:00 → 01:00).
    const before = at(2026, 9, 5, 10, 0);
    const run = nextRunAfter(freq, 0, before);
    const local = new Date(run);
    expect([local.getFullYear(), local.getMonth() + 1, local.getDate(), local.getHours(), local.getMinutes()])
      .toEqual([2026, 9, 6, 9, 0]);
    expect(zone).toBe("America/Santiago");
    {
      // 23 hours after the previous day's 09:00, not 24.
      expect(run - at(2026, 9, 5, 9, 0)).toBe(23 * 60 * 60 * 1000);
    }
  });
});

describe("descriptions", () => {
  it("describes each preset", () => {
    expect(describeFrequency({ kind: "interval", minutes: 60 })).toBe("Hourly");
    expect(describeFrequency({ kind: "interval", minutes: 120 })).toBe("Every 2 hours");
    expect(describeFrequency({ kind: "interval", minutes: 30 })).toBe("Every 30 minutes");
    expect(describeFrequency({ kind: "interval", minutes: 90 })).toBe("Every 90 minutes");
    expect(describeFrequency({ kind: "daily", time: "09:00" })).toBe("Daily at 09:00");
    expect(describeFrequency({ kind: "weekly", day: 1, time: "09:00" })).toBe("Weekly on Monday at 09:00");
  });

  it("gives the interval in minutes, null for calendar presets", () => {
    expect(frequencyMinutes({ kind: "interval", minutes: 120 })).toBe(120);
    expect(frequencyMinutes({ kind: "daily", time: "09:00" })).toBeNull();
  });

  it("formats the next run relative to today", () => {
    const now = at(2026, 11, 23, 16, 0);
    expect(formatNextRun(at(2026, 11, 23, 18, 5), now)).toBe("today 18:05");
    expect(formatNextRun(at(2026, 11, 24, 9, 0), now)).toBe("tomorrow 09:00");
    expect(formatNextRun(at(2026, 11, 30, 9, 0), now)).toMatch(/^Mon 30 Nov 09:00$/);
    expect(formatNextRun(null, now)).toBe("not planned");
  });
});

describe("decidePipelineDue (mirror of pipeline_schedule.rs)", () => {
  const idle = { archived: false, otherMode: false, running: false, sessionOpen: false };
  const every10 = { frequency: { kind: "interval", minutes: 10 } as const, paused: false, nextRunAt: 1000 };

  it("waits without a schedule, while paused or archived, and before the due time", () => {
    expect(decidePipelineDue({ ...every10, frequency: null }, 2000, 900, idle).action).toBe("wait");
    expect(decidePipelineDue({ ...every10, paused: true }, 2000, 900, idle).action).toBe("wait");
    expect(decidePipelineDue(every10, 2000, 900, { ...idle, archived: true }).action).toBe("wait");
    expect(decidePipelineDue(every10, 999, 900, idle).action).toBe("wait");
  });

  it("plans a schedule with no next time, and never catches up a missed one", () => {
    expect(decidePipelineDue({ ...every10, nextRunAt: null }, 2000, 900, idle).action).toBe("plan");
    expect(decidePipelineDue(every10, 2000, null, idle).action).toBe("missed");
    expect(decidePipelineDue(every10, 2000, 1000, idle).action).toBe("missed");
  });

  it("runs when due and idle, and records why a busy one was skipped", () => {
    expect(decidePipelineDue(every10, 2000, 900, idle)).toEqual({ action: "run" });
    expect(decidePipelineDue(every10, 2000, 900, { ...idle, otherMode: true })).toEqual({ action: "skip", why: SKIP_REASONS.otherMode });
    expect(decidePipelineDue(every10, 2000, 900, { ...idle, running: true })).toEqual({ action: "skip", why: SKIP_REASONS.running });
    expect(decidePipelineDue(every10, 2000, 900, { ...idle, sessionOpen: true })).toEqual({ action: "skip", why: SKIP_REASONS.sessionOpen });
  });
});
