import { describe, expect, it } from "vitest";
import { AuthorMemo, LIVE_MARKS_THROTTLE_MS, LiveMarks, attributeChanges, lineAt, navigatorLines } from "../marks";
import { lineChanges } from "../diff";

const base = "one\ntwo\nthree\n";
const input = (content: string, now: number, over: Partial<Parameters<LiveMarks["update"]>[0]> = {}) => ({
  key: "a.js|session",
  baseText: base,
  content,
  typing: true,
  enabled: true,
  now,
  ...over,
});

describe("LiveMarks: change marks while the agent types (ADR 054)", () => {
  it("shows added and modified lines mid-edit, before the file is saved", () => {
    const m = new LiveMarks();
    expect(m.update(input(base, 0))).toEqual([]);
    // The agent is still typing: a line changed in place and a new one.
    const mid = "one\nTWO\nthree\nfour\n";
    const changes = m.update(input(mid, LIVE_MARKS_THROTTLE_MS));
    expect(changes).toEqual([
      { kind: "modified", startLine: 2, endLine: 2, removed: ["two"] },
      { kind: "added", startLine: 4, endLine: 4, removed: [] },
    ]);
  });

  it("is throttled while typing, with a trailing compute so the last state is always shown", () => {
    const m = new LiveMarks();
    m.update(input(base, 0));
    m.update(input("one\ntwo\nthree\nf\n", 250));
    // Within the throttle: the previous marks stand, and a trailing compute is due.
    const held = m.update(input("one\ntwo\nthree\nfo\n", 300));
    expect(held).toEqual([{ kind: "added", startLine: 4, endLine: 4, removed: [] }]);
    expect(m.computes).toBe(2);
    expect(m.dueIn(300)).toBe(150);
    // The trailing edge: the same content, once the throttle has passed, is computed.
    m.update(input("one\ntwo\nthree\nfo\n", 450));
    expect(m.computes).toBe(3);
    expect(m.dueIn(450)).toBeNull();
  });

  it("computes exactly at once when the file settles, and when the file or baseline changes", () => {
    const m = new LiveMarks();
    m.update(input(base, 0));
    m.update(input("one\nx\n", 10));
    const settled = m.update(input("one\nx\nthree\n", 20, { typing: false }));
    expect(settled).toEqual(lineChanges(base, "one\nx\nthree\n"));
    const other = m.update(input("z\n", 30, { key: "b.js|session", baseText: "y\n" }));
    expect(other).toEqual(lineChanges("y\n", "z\n"));
    expect(m.update(input("z\n", 40, { key: "b.js|session", baseText: null }))).toBeNull();
  });

  it("does nothing at all when the marks are Off", () => {
    const m = new LiveMarks();
    expect(m.update(input("one\nTWO\n", 0, { enabled: false }))).toBeNull();
    expect(m.update(input("one\nTWO\n", 1000, { enabled: false, typing: false }))).toBeNull();
    expect(m.computes).toBe(0);
    expect(m.dueIn(1000)).toBeNull();
  });

  it("keeps a long edit within the frame budget with live marks on", () => {
    const old = Array.from({ length: 1750 }, (_, i) => `  line(${i}); // ${"x".repeat(20)}\n`).join("");
    const m = new LiveMarks();
    m.update(input("", 0, { baseText: old }));
    let typed = "";
    const durations: number[] = [];
    const started = performance.now();
    const frames = 600;
    for (let i = 0; i < frames; i++) {
      typed += `  fresh(${i}); // ${"y".repeat(20)}\n`;
      const t0 = performance.now();
      m.update(input(typed, i * 30, { baseText: old }));
      durations.push(performance.now() - t0);
    }
    const perFrame = (performance.now() - started) / frames;
    expect(perFrame).toBeLessThan(5);
    // The 95th percentile, not the single worst frame: one GC pause or a busy
    // machine (e.g. a coverage run beside other suites) must not fail the
    // budget, while sustained slow frames still do.
    const p95 = [...durations].sort((a, b) => a - b)[Math.floor(frames * 0.95)]!;
    expect(p95).toBeLessThan(30);
    // About one compute per throttle window, not per frame.
    expect(m.computes).toBeLessThanOrEqual(Math.ceil((frames * 30) / LIVE_MARKS_THROTTLE_MS) + 2);
    // Settled: the exact diff.
    expect(m.update(input(typed, frames * 30, { baseText: old, typing: false }))).toEqual(lineChanges(old, typed));
  });
});

describe("lineAt", () => {
  it("is the 1-based line of an offset", () => {
    expect(lineAt("ab\ncd\n", 0)).toBe(1);
    expect(lineAt("ab\ncd\n", 3)).toBe(2);
    expect(lineAt("ab\ncd\n", 6)).toBe(3);
    expect(lineAt("ab", 99)).toBe(1);
  });
});

describe("LiveMarks clock", () => {
  it("uses its injected clock when no time is given", () => {
    let t = 0;
    const m = new LiveMarks({ now: () => t });
    m.update({ key: "k", baseText: "a\n", content: "a\n", typing: true, enabled: true });
    t = 50;
    m.update({ key: "k", baseText: "a\n", content: "b\n", typing: true, enabled: true });
    expect(m.dueIn()).toBe(150);
    t = 250;
    expect(m.update({ key: "k", baseText: "a\n", content: "b\n", typing: true, enabled: true })).toEqual(lineChanges("a\n", "b\n"));
  });
});

describe("LiveMarks at 16×", () => {
  it("a long edit typed at 16× (a big chunk per frame) stays within the frame budget", () => {
    const old = Array.from({ length: 1750 }, (_, i) => `  line(${i}); // ${"x".repeat(20)}\n`).join("");
    const m = new LiveMarks();
    m.update(input("", 0, { baseText: old }));
    let typed = "";
    const durations: number[] = [];
    const started = performance.now();
    const frames = 150;
    for (let i = 0; i < frames; i++) {
      // About 38 chars per 30 ms frame at 1,280 chars/s: about one new line per frame, several here.
      for (let k = 0; k < 4; k++) typed += `  fresh(${i}_${k}); // ${"y".repeat(20)}\n`;
      const t0 = performance.now();
      m.update(input(typed, i * 30, { baseText: old }));
      durations.push(performance.now() - t0);
    }
    expect((performance.now() - started) / frames).toBeLessThan(5);
    // 95th percentile, not the single worst frame (see the 1× budget test above).
    const p95 = [...durations].sort((a, b) => a - b)[Math.floor(frames * 0.95)]!;
    expect(p95).toBeLessThan(30);
    expect(m.computes).toBeLessThanOrEqual(Math.ceil((frames * 30) / LIVE_MARKS_THROTTLE_MS) + 2);
  });
});

describe("who made a change (ADR 055)", () => {
  it("marks the lines the navigator changed as theirs, carried through later edits", () => {
    const before = "a\nb\nc\nd\n";
    const navAfter = "a\nB\nc\nd\n";
    // The agent then added a line at the top.
    const current = "top\na\nB\nc\nd\nend\n";
    const lines = navigatorLines([{ before, after: navAfter }], current);
    expect([...lines].sort()).toEqual([3]);
    const changes = attributeChanges(lineChanges(before, current), lines);
    expect(changes).toEqual([
      { kind: "added", startLine: 1, endLine: 1, removed: [] },
      { kind: "modified", startLine: 3, endLine: 3, removed: ["b"], author: "navigator" },
      { kind: "added", startLine: 6, endLine: 6, removed: [] },
    ]);
  });

  it("a line the agent changed again after the navigator is the agent's; nothing driven, nothing attributed", () => {
    const lines = navigatorLines([{ before: "a\nb\n", after: "a\nB\n" }], "a\nBB\n");
    expect(lines.size).toBe(0);
    expect(navigatorLines([], "x\n").size).toBe(0);
    const changes = lineChanges("a\n", "b\n");
    expect(attributeChanges(changes, new Set())).toBe(changes);
  });

  it("a deletion the navigator made is theirs", () => {
    const lines = navigatorLines([{ before: "a\nb\nc\n", after: "a\nc\n" }], "a\nc\n");
    const changes = attributeChanges(lineChanges("a\nb\nc\n", "a\nc\n"), lines);
    expect(changes).toEqual([{ kind: "deleted", startLine: 2, endLine: 1, removed: ["b"], author: "navigator" }]);
  });
});

describe("AuthorMemo (ADR 055)", () => {
  it("attributes only when the marks or the navigator's edits change, not on every frame", () => {
    const memo = new AuthorMemo();
    const edits = [{ before: "a\nb\n", after: "a\nB\n" }];
    const changes = lineChanges("a\nb\n", "a\nB\n");
    const first = memo.get(changes, edits, "a\nB\n");
    expect(first).toEqual([{ kind: "modified", startLine: 2, endLine: 2, removed: ["b"], author: "navigator" }]);
    expect(memo.get(changes, [...edits], "a\nB\nmore typed\n")).toBe(first);
    expect(memo.computes).toBe(1);
    const next = lineChanges("a\nb\n", "a\nB\nc\n");
    expect(memo.get(next, edits, "a\nB\nc\n")).not.toBe(first);
    expect(memo.computes).toBe(2);
    // Nothing driven, or no marks: as they are.
    expect(memo.get(changes, [], "x")).toBe(changes);
    expect(memo.get(null, edits, "x")).toBeNull();
  });
});

describe("marks split at author boundaries (ADR 055 review #9)", () => {
  it("adjacent insertions by you and the agent are two marks, each with its author", () => {
    const base = "a\nz\n";
    const nav = "a\nyours\nz\n";
    const current = "a\nyours\nagent\nz\n";
    const changes = lineChanges(base, current);
    expect(changes).toHaveLength(1);
    expect(attributeChanges(changes, navigatorLines([{ before: base, after: nav }], current))).toEqual([
      { kind: "added", startLine: 2, endLine: 2, removed: [], author: "navigator" },
      { kind: "added", startLine: 3, endLine: 3, removed: [] },
    ]);
  });

  it("a modified run split in two keeps what it replaced on its first part", () => {
    const changes = [{ kind: "modified" as const, startLine: 2, endLine: 4, removed: ["old"] }];
    expect(attributeChanges(changes, new Set([3, 4]))).toEqual([
      { kind: "modified", startLine: 2, endLine: 2, removed: ["old"] },
      { kind: "modified", startLine: 3, endLine: 4, removed: [], author: "navigator" },
    ]);
  });
});
