import { describe, expect, it } from "vitest";
import { ChangeSet, MAX_CHANGE_LINES, isGenerated } from "../changes";
import type { ReviewFile } from "../types";

const file = (over: Partial<ReviewFile> & { path: string }): ReviewFile => ({ oldPath: null, status: "modified", before: "", after: "", binary: false, tooBig: false, generated: false, ...over });
const lines = (n: number, tag = "l") => Array.from({ length: n }, (_, i) => `${tag}${i + 1}\n`).join("");

describe("ChangeSet", () => {
  const before = lines(40);
  const after = before.replace("l3\n", "L3\n").replace("l30\n", "L30\nextra\n");
  const set = () => new ChangeSet([file({ path: "a.ts", before, after })]);

  it("splits a file into numbered changes far apart, and joins near ones", () => {
    expect(set().changes.map((c) => c.id)).toEqual(["f1.1", "f1.2"]);
    const near = new ChangeSet([file({ path: "a.ts", before: "a\nb\nc\n", after: "A\nb\nC\n" })]);
    expect(near.changes).toHaveLength(1);
  });

  it("plays the changes in any order and ends exactly at the after", () => {
    const s = set();
    expect(s.content("a.ts")).toBe(before);
    s.markShown(["f1.2"]);
    expect(s.content("a.ts")).toBe(before.replace("l30\n", "L30\nextra\n"));
    s.markShown(["f1.1"]);
    expect(s.content("a.ts")).toBe(after);
  });

  it("splits a long new file into pieces that still add up to it", () => {
    const text = Array.from({ length: 300 }, (_, i) => (i % 20 === 19 ? "\n" : `x${i}\n`)).join("");
    const s = new ChangeSet([file({ path: "new.ts", status: "added", before: null, after: text })]);
    expect(s.changes.length).toBeGreaterThan(4);
    expect(Math.max(...s.changes.map((c) => c.added))).toBeLessThanOrEqual(MAX_CHANGE_LINES);
    for (const c of [...s.changes].reverse()) s.markShown([c.id]);
    expect(s.content("new.ts")).toBe(text);
  });

  it("splits a long rewrite without losing a line either way", () => {
    const s = new ChangeSet([file({ path: "r.ts", before: lines(150, "old"), after: lines(200, "new") })]);
    expect(s.changes.reduce((n, c) => n + c.added, 0)).toBe(200);
    expect(s.changes.reduce((n, c) => n + c.removed, 0)).toBe(150);
    s.markShown(s.changes.map((c) => c.id));
    expect(s.content("r.ts")).toBe(lines(200, "new"));
  });

  it("keeps CRLF and a missing last newline as git has them", () => {
    const s = new ChangeSet([file({ path: "w.txt", before: "a\r\nb", after: "a\r\nc\r\nd" })]);
    s.markShown(["f1.1"]);
    expect(s.content("w.txt")).toBe("a\r\nc\r\nd");
  });

  it("gives renames, deletions and binaries one change each", () => {
    const s = new ChangeSet([
      file({ path: "b.ts", oldPath: "a.ts", status: "renamed", before: "x\n", after: "x\n" }),
      file({ path: "gone.ts", status: "deleted", before: "1\n2\n", after: null }),
      file({ path: "p.png", binary: true, before: null, after: null }),
    ]);
    expect(s.changes.map((c) => [c.id, c.kind, c.removed])).toEqual([["f1.1", "rename", 0], ["f2.1", "delete", 2], ["f3.1", "opaque", 0]]);
  });

  it("takes a file's id for all its changes, and names unknown ids", () => {
    const s = set();
    expect(s.resolve(["f1"])).toEqual({ ids: ["f1.1", "f1.2"], unknown: [] });
    expect(s.resolve(["f1.2", "f1.2", "f9", "zz"])).toEqual({ ids: ["f1.2"], unknown: ["f9", "zz"] });
  });

  it("counts what was shown and lists what was not", () => {
    const s = set();
    s.markShown(["f1.1"]);
    expect(s.coverage()).toEqual({ shownLines: 2, totalLines: 5, shownChanges: 1, totalChanges: 2, skipped: [{ path: "a.ts", ids: ["f1.2"], lines: 3, generated: false }] });
  });

  it("restores what an earlier session showed", () => {
    const s = new ChangeSet([file({ path: "a.ts", before, after })], ["f1.1", "nope"]);
    expect(s.shown).toEqual(["f1.1"]);
  });

  it("anchors lines on the side of the PR they belong to", () => {
    const s = set();
    s.markShown(["f1.2"]);
    const shown = s.content("a.ts");
    // Line 3 is still the old one; line 31 is the added one; line 35 sits one lower than before.
    expect(s.anchor("a.ts", shown, 3, 3)).toEqual({ side: "old", startLine: 3, endLine: 3 });
    expect(s.anchor("a.ts", shown, 31, 31)).toEqual({ side: "new", startLine: 31, endLine: 31 });
    s.markShown(["f1.1"]);
    expect(s.anchor("a.ts", before, 33, 34)).toEqual({ side: "new", startLine: 34, endLine: 35 });
    expect(s.anchor("other.ts", "x\ny\n", 2, 2)).toEqual({ side: "new", startLine: 2, endLine: 2 });
  });

  it("knows which lines a diff shows, with three lines around each change", () => {
    const s = set();
    expect(s.inDiff("a.ts", "new", 6)).toBe(true);
    expect(s.inDiff("a.ts", "new", 7)).toBe(false);
    expect(s.inDiff("a.ts", "old", 27)).toBe(true);
    expect(s.inDiff("b.ts", "new", 1)).toBe(false);
  });
});

describe("isGenerated", () => {
  it("finds lockfiles, generated names, marked files and headers", () => {
    for (const p of ["package-lock.json", "x/Cargo.lock", "yarn.lock", "a/b.g.cs", "api.pb.go", "lib/app.min.js", "Foo.Designer.cs", "__snapshots__/a.snap"]) expect(isGenerated(p, "", false), p).toBe(true);
    expect(isGenerated("a.ts", "// Code generated by protoc. DO NOT EDIT.\n", false)).toBe(true);
    expect(isGenerated("a.cs", "// <auto-generated>\n", false)).toBe(true);
    expect(isGenerated("a.ts", "", true)).toBe(true);
  });
  it("leaves hand-written files alone", () => {
    expect(isGenerated("src/generate.ts", "export const a = 1;\n", false)).toBe(false);
    expect(isGenerated("a.ts", `${"x\n".repeat(30)}// @generated\n`, false)).toBe(false);
  });
});
