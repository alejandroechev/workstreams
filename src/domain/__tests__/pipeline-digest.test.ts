import { afterEach, describe, it, expect } from "vitest";
import {
  digestCounts, digestStateLabel, localDay, maxWindowMs, nextSlot, parseSchedule, periodLabel, reportTitle, scheduleLabel, stepLabel,
} from "../pipeline-digest";

describe("pipeline digest", () => {
  it("names local days as YYYY-MM-DD", () => {
    expect(localDay(new Date(2026, 2, 1, 23, 59))).toBe("2026-03-01");
    expect(localDay(new Date(2026, 11, 31, 0, 0))).toBe("2026-12-31");
  });

  it("parses schedules from their stored and short forms, refusing out-of-range values", () => {
    expect(parseSchedule("4h")).toEqual({ ok: true, value: "hours:4" });
    expect(parseSchedule("hours:23")).toEqual({ ok: true, value: "hours:23" });
    expect(parseSchedule("2d@9:30")).toEqual({ ok: true, value: "days:2@09:30" });
    expect(parseSchedule("weekly:thu,MON,thu@09:00")).toEqual({ ok: true, value: "weekly:mon,thu@09:00" });
    const error = (text: string) => { const r = parseSchedule(text); return r.ok ? "" : r.error; };
    expect(error("30h")).toContain("1 to 23");
    expect(error("20d@09:00")).toContain("1 to 14");
    expect(error("2d")).toContain("HH:MM");
    expect(error("weekly:@09:00")).toContain("weekday");
    expect(error("weekly:mon,xyz@09:00")).toContain("xyz");
    expect(error("monthly")).toContain("4h, 2d@09:00 or weekly:mon,thu@09:00");
  });

  it("refuses malformed times and parts, and reads an unknown stored schedule as the default", () => {
    const error = (text: string) => { const r = parseSchedule(text); return r.ok ? "" : r.error; };
    expect(error("weekly:mon")).toContain("needs a time");
    expect(error("weekly:mon@24:00")).toContain("HH:MM");
    expect(error("weekly:mon@9:60")).toContain("HH:MM");
    expect(error("4h@09:00")).toContain("no time of day");
    expect(error("2d@nine")).toContain("HH:MM");
    expect(error("xh")).toContain("1 to 23");
    expect(scheduleLabel("garbage")).toBe("every day at 09:00");
    expect(maxWindowMs("weekly:mon@09:00")).toBe(7 * 24 * 60 * 60 * 1000);
    expect(maxWindowMs("hours:23")).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it("labels schedules the way the pipeline row shows them", () => {
    expect(scheduleLabel("hours:4")).toBe("every 4 h");
    expect(scheduleLabel("days:2@09:00")).toBe("every 2 days at 09:00");
    expect(scheduleLabel("days:1@08:30")).toBe("every day at 08:30");
    expect(scheduleLabel("weekly:mon,thu@09:00")).toBe("Mon, Thu at 09:00");
  });

  it("finds each schedule's next slot after its window began, in local time", () => {
    // 2026-03-02 is a Monday.
    const at = (d: number, h: number, m = 0) => new Date(2026, 2, d, h, m);
    expect(nextSlot("hours:4", at(2, 8))).toEqual(at(2, 12));
    expect(nextSlot("days:2@09:00", at(2, 0))).toEqual(at(2, 9));
    expect(nextSlot("days:2@09:00", at(2, 9))).toEqual(at(4, 9));
    expect(nextSlot("weekly:thu@09:00", at(2, 0))).toEqual(at(5, 9));
    expect(nextSlot("weekly:mon,thu@09:00", at(5, 9))).toEqual(at(9, 9));
  });

  it("caps catch-up at the larger of 7 days and the period, and titles a report with its period", () => {
    const day = 24 * 60 * 60 * 1000;
    expect(maxWindowMs("hours:4")).toBe(7 * day);
    expect(maxWindowMs("days:14@09:00")).toBe(14 * day);
    expect(periodLabel("2026-03-01T08:00:00Z", "2026-03-01T12:00:01Z")).toBe("last 4 h");
    expect(periodLabel("2026-03-01T08:00:00Z", "2026-03-02T14:00:00Z")).toBe("last 30 h");
    expect(periodLabel("2026-03-01T08:00:00Z", "2026-03-08T08:00:00Z")).toBe("last 7 days");
    expect(reportTitle({ pipeline_name: "CI-Main", period: "last 4 h" })).toBe("Failure report — CI-Main · last 4 h");
  });

  it("words counts, states and steps the way the Inbox shows them", () => {
    expect(digestCounts({ failed: 5, total: 12 })).toBe("5 of 12 failed");
    expect([digestStateLabel("still_failing"), digestStateLabel("passed_since")]).toEqual(["Still failing", "Passed since"]);
    expect([
      stepLabel({ step: "Run tests", step_state: "fetched" }),
      stepLabel({ step: null, step_state: "not_fetched" }),
      stepLabel({ step: null, step_state: "pending" }),
      stepLabel({ step: null, step_state: "fetched" }),
    ]).toEqual(["Run tests", "step not fetched", "step not known yet", "no failing step reported"]);
  });

  describe("across DST changes, as the native side resolves them (f9)", () => {
    const original = process.env.TZ;
    afterEach(() => { process.env.TZ = original; });
    const utc = (text: string) => new Date(text);

    it("a time skipped by spring-forward is the first valid minute after the gap", () => {
      process.env.TZ = "America/New_York"; // 2026-03-08 02:00 EST -> 03:00 EDT
      expect(nextSlot("days:1@02:30", utc("2026-03-07T08:00:00Z")).toISOString()).toBe("2026-03-08T07:00:00.000Z");
      expect(nextSlot("days:1@09:00", utc("2026-03-07T15:00:00Z")).toISOString()).toBe("2026-03-08T13:00:00.000Z");
      expect(nextSlot("weekly:sun@09:00", utc("2026-03-02T15:00:00Z")).toISOString()).toBe("2026-03-08T13:00:00.000Z");
    });

    it("a time repeated by fall-back is its earlier instant, once", () => {
      process.env.TZ = "America/New_York"; // 2026-11-01 02:00 EDT -> 01:00 EST
      expect(nextSlot("days:1@01:30", utc("2026-10-31T06:00:00Z")).toISOString()).toBe("2026-11-01T05:30:00.000Z");
      // Reported at the earlier 01:30: the repeated one isn't another slot.
      expect(nextSlot("days:1@01:30", utc("2026-11-01T05:30:00Z")).toISOString()).toBe("2026-11-02T06:30:00.000Z");
    });
  });
});
