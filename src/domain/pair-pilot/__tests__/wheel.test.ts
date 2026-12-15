import { describe, expect, it } from "vitest";
import { HANDBACK_DIFF_LINES, TAKE_WHEEL_WORDS, driveReport, handBackPrompt, notRunResult, summarizeDrive } from "../wheel";

describe("summarizeDrive (ADR 055)", () => {
  it("lists the files the navigator changed or created, with +/− lines, and skips unchanged ones", () => {
    const s = summarizeDrive([
      { path: "a.js", before: "one\ntwo\nthree\n", after: "one\nTWO\nthree\nfour\n" },
      { path: "same.js", before: "x\n", after: "x\n" },
      { path: "new.md", before: null, after: "# Notes\nhi\n" },
    ]);
    expect(s.files).toEqual([
      { path: "a.js", change: "modified", added: 2, removed: 1 },
      { path: "new.md", change: "created", added: 2, removed: 0 },
    ]);
    expect(s.diff).toBe(["--- a.js", "+++ a.js", "@@ -2,1 +2,1 @@", "-two", "+TWO", "@@ -3,0 +4,1 @@", "+four", "--- /dev/null", "+++ new.md", "@@ -0,0 +1,2 @@", "+# Notes", "+hi"].join("\n"));
    expect(s.truncated).toBe(false);
  });

  it("caps the diffs at a total number of lines, saying it was truncated", () => {
    const big = Array.from({ length: 500 }, (_, i) => `line ${i}\n`).join("");
    const s = summarizeDrive([{ path: "big.txt", before: "", after: big }], 50);
    expect(s.diff.split("\n")).toHaveLength(51);
    expect(s.diff.endsWith("(truncated)")).toBe(true);
    expect(s.truncated).toBe(true);
    expect(s.files[0]).toMatchObject({ added: 500 });
    expect(HANDBACK_DIFF_LINES).toBe(200);
  });

  it("diffs a CRLF file by its lines, without carriage returns in the diff", () => {
    const before = "a\r\nb\r\nc\r\n";
    const after = "a\r\nB\r\nc\r\n";
    const s = summarizeDrive([{ path: "win.txt", before, after }]);
    expect(s.files[0]).toEqual({ path: "win.txt", change: "modified", added: 1, removed: 1 });
    expect(s.diff).toBe(["--- win.txt", "+++ win.txt", "@@ -2,1 +2,1 @@", "-b", "+B"].join("\n"));
    expect(s.diff).not.toContain("\r");
  });

  it("marks a line that lost its final newline", () => {
    const s = summarizeDrive([{ path: "a", before: "x\n", after: "x" }]);
    expect(s.files[0]).toMatchObject({ change: "modified" });
    expect(s.diff).toContain("\\ No newline at end of file");
  });
});

describe("the hand-back texts (ADR 055)", () => {
  const changes = [{ path: "a.js", before: "one\n", after: "uno\n" }];

  it("a report names the files, shows the diffs and quotes the note; empty when nothing changed and no note", () => {
    const r = driveReport(changes, "  renamed it  ");
    expect(r).toContain("a.js (modified, +1 −1)");
    expect(r).toContain("-one\n+uno");
    expect(r).toContain('Their note: "renamed it"');
    expect(driveReport([], "")).toBe("");
    expect(driveReport([{ path: "x", before: "s", after: "s" }], " ")).toBe("");
    expect(driveReport([], "carry on")).toBe('The navigator changed no files. Their note: "carry on"');
  });

  it("a held call's result says it was NOT RUN and asks to re-read before editing", () => {
    const r = notRunResult(driveReport(changes, "ok"));
    expect(r.startsWith("NOT RUN: the navigator took the wheel and changed files.")).toBe(true);
    expect(r).toContain("a.js (modified, +1 −1)");
    expect(r).toContain("Re-read files before editing");
    expect(r).toContain("acknowledge");
    expect(notRunResult(driveReport([], "go on"))).toMatch(/^NOT RUN: the navigator took the wheel but changed no files\./);
  });

  it("an idle agent gets a new prompt", () => {
    const p = handBackPrompt(driveReport(changes, ""));
    expect(p.startsWith("The navigator drove and changed:")).toBe(true);
    expect(p).toContain("a.js (modified, +1 −1)");
    expect(p.endsWith("Continue.")).toBe(true);
    expect(TAKE_WHEEL_WORDS).toMatch(/taking the wheel/i);
  });
});

describe("summarizeDrive: raw bytes decide (ADR 055 review #8)", () => {
  it("a change of newlines only is a change, said so", () => {
    const s = summarizeDrive([{ path: "m.txt", before: "a\r\nb\n", after: "a\nb\n" }]);
    expect(s.files).toEqual([{ path: "m.txt", change: "modified", added: 0, removed: 0 }]);
    expect(s.diff).toContain("(line endings changed)");
    expect(driveReport([{ path: "m.txt", before: "a\r\nb\n", after: "a\nb\n" }], "")).not.toBe("");
  });
});
