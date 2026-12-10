import { describe, expect, it } from "vitest";
import { LiveEdit, applyReplace, findExactlyOnce } from "../edits";

describe("findExactlyOnce / applyReplace", () => {
  it("replaces a snippet that occurs exactly once", () => {
    const r = applyReplace("a\nb\nc\n", "b\n", "B\nB2\n");
    expect(r).toEqual({ ok: true, index: 2, content: "a\nB\nB2\nc\n" });
  });
  it("rejects a missing snippet", () => {
    const r = findExactlyOnce("hello", "bye");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/not found/);
  });
  it("rejects an ambiguous snippet and reports the count", () => {
    const r = applyReplace("x x x", "x", "y");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/3 times/);
  });
  it("counts overlapping occurrences as ambiguous", () => {
    expect(findExactlyOnce("aaa", "aa").ok).toBe(false);
  });
  it("rejects an empty snippet", () => {
    expect(findExactlyOnce("abc", "").ok).toBe(false);
  });
});

describe("LiveEdit", () => {
  it("applies inserts/deletes progressively and rolls back to the original", () => {
    const e = new LiveEdit("f.js", "const a = 1;\n");
    e.insert(13, "const b");
    e.insert(20, " = 2;\n");
    expect(e.current).toBe("const a = 1;\nconst b = 2;\n");
    e.delete(0, 13);
    expect(e.current).toBe("const b = 2;\n");
    expect(e.rollback()).toBe("const a = 1;\n");
    expect(e.current).toBe("const a = 1;\n");
  });
  it("overwrite mode starts from an empty base but rolls back to the file on disk", () => {
    const e = new LiveEdit("f.js", "old");
    e.setBase("");
    e.insert(0, "new");
    expect(e.current).toBe("new");
    expect(e.rollback()).toBe("old");
  });
});

describe("uniqueSpan (f8)", () => {
  it("keeps a span that is already unique, and widens by lines until it is", async () => {
    const { uniqueSpan } = await import("../edits");
    expect(uniqueSpan("a\nxyz\n", 2, 5)).toEqual({ from: 2, to: 5 });
    const content = "ab\nab\n";
    const span = uniqueSpan(content, 3, 5)!;
    expect(content.slice(span.from, span.to).split("").length).toBeGreaterThan(2);
    expect(content.split(content.slice(span.from, span.to)).length - 1).toBe(1);
    expect(uniqueSpan("aaaa", 1, 2)).toEqual({ from: 0, to: 4 });
    expect(uniqueSpan("", 0, 0)).toBeNull();
  });
});

describe("uniqueSpan always terminates (round 2 f8)", () => {
  it("falls back to the whole file when widening cannot move a boundary", async () => {
    const { uniqueSpan } = await import("../edits");
    expect(uniqueSpan("\n\n", 1, 1)).toEqual({ from: 0, to: 2 });
    expect(uniqueSpan("\n\n\n", 1, 2)).toEqual({ from: 0, to: 3 });
    expect(uniqueSpan("x\n\nx\n\n", 2, 2)).not.toBeNull();
  });
});
