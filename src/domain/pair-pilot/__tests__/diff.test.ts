import { describe, expect, it } from "vitest";
import { applySteps, diffStat, editSteps, lineChanges, lineHunks, splitLines, statOf } from "../diff";

/** A small deterministic PRNG, so the fuzz cases are reproducible. */
function prng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

function randomText(rng: () => number, lines: number): string {
  const words = ["a", "b", "if (x)", "return y;", "  }", "", "const z = 1;", "foo()", "bar"];
  const out: string[] = [];
  for (let i = 0; i < lines; i++) out.push(words[Math.floor(rng() * words.length)]!);
  return out.join("\n") + (rng() < 0.5 ? "\n" : "");
}

function mutate(rng: () => number, text: string): string {
  const lines = text.split("\n");
  const n = Math.floor(rng() * 4);
  for (let i = 0; i < n; i++) {
    const at = Math.floor(rng() * (lines.length + 1));
    const op = rng();
    if (op < 0.33) lines.splice(at, 0, `new ${Math.floor(rng() * 9)}`);
    else if (op < 0.66) lines.splice(at, 1);
    else if (lines[at] !== undefined) lines[at] = `${lines[at]}!`;
  }
  return lines.join("\n");
}

describe("splitLines", () => {
  it("keeps each line's terminator, the last one may have none", () => {
    expect(splitLines("a\nb\r\nc")).toEqual(["a\n", "b\r\n", "c"]);
    expect(splitLines("a\n")).toEqual(["a\n"]);
    expect(splitLines("")).toEqual([]);
  });
});

describe("lineHunks", () => {
  it("is empty for equal texts", () => {
    expect(lineHunks("a\nb\n", "a\nb\n")).toEqual([]);
  });

  it("finds an inserted, a removed and a changed line by LCS", () => {
    expect(lineHunks("a\nb\nc\n", "a\nx\nb\nc\n")).toEqual([{ oldStart: 1, oldCount: 0, newStart: 1, newCount: 1 }]);
    expect(lineHunks("a\nb\nc\n", "a\nc\n")).toEqual([{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 0 }]);
    expect(lineHunks("a\nb\nc\n", "a\nB\nc\n")).toEqual([{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 1 }]);
  });

  it("keeps lines that move around an edit unchanged", () => {
    // "keep" stays: only the line before it changes and one after it is added.
    expect(lineHunks("x\nkeep\n", "y\nkeep\nz\n")).toEqual([
      { oldStart: 0, oldCount: 1, newStart: 0, newCount: 1 },
      { oldStart: 2, oldCount: 0, newStart: 2, newCount: 1 },
    ]);
  });
});

describe("editSteps", () => {
  it("never touches unchanged lines (a line deleted and re-added as is stays)", () => {
    const old = "function f() {\n  a();\n  b();\n  c();\n}\n";
    const next = "function f() {\n  a();\n  b2();\n  c();\n}\n";
    const steps = editSteps(old, next);
    expect(steps).toEqual([{ at: old.indexOf("b();") + 1, remove: 0, insert: "2" }]);
    expect(applySteps(old, steps)).toBe(next);
  });

  it("orders the steps bottom-up so earlier offsets stay valid", () => {
    const steps = editSteps("a\nb\nc\nd\n", "A\nb\nc\nD\n");
    expect(steps.map((s) => s.at)).toEqual([6, 0]);
    expect(applySteps("a\nb\nc\nd\n", steps)).toBe("A\nb\nc\nD\n");
  });

  it("trims a block of changed lines of unequal size to its differing middle", () => {
    const old = "x = 1;\nreturn x;\n";
    const next = "x = 1;\nlog(x);\nreturn x;\n";
    expect(editSteps(old, next)).toEqual([{ at: 7, remove: 0, insert: "log(x);\n" }]);
  });

  it("handles empty sides and whole rewrites", () => {
    expect(applySteps("", editSteps("", "abc\n"))).toBe("abc\n");
    expect(applySteps("abc\n", editSteps("abc\n", ""))).toBe("");
    expect(editSteps("same", "same")).toEqual([]);
  });

  it("is byte-identical and minimal on random edits", () => {
    for (let seed = 1; seed <= 400; seed++) {
      const rng = prng(seed);
      const old = randomText(rng, Math.floor(rng() * 12));
      const next = rng() < 0.15 ? randomText(rng, Math.floor(rng() * 12)) : mutate(rng, old);
      const steps = editSteps(old, next);
      expect(applySteps(old, steps), `seed ${seed}`).toBe(next);
      for (let i = 1; i < steps.length; i++) expect(steps[i]!.at + steps[i]!.remove, `seed ${seed} order`).toBeLessThanOrEqual(steps[i - 1]!.at);
      // Never more than a full retype, and nothing at all when equal.
      const cost = steps.reduce((n, s) => n + s.remove + s.insert.length, 0);
      expect(cost, `seed ${seed} cost`).toBeLessThanOrEqual(old.length + next.length);
      if (old === next) expect(steps).toEqual([]);
    }
  });
});

describe("lineChanges", () => {
  it("marks added, modified and deleted lines (1-based, in the current text)", () => {
    const base = "a\nb\nc\nd\n";
    const cur = "a\nB\nc\nnew\n";
    // b→B modified (line 2); d→new modified (line 4).
    expect(lineChanges(base, cur)).toEqual([
      { kind: "modified", startLine: 2, endLine: 2, removed: ["b"] },
      { kind: "modified", startLine: 4, endLine: 4, removed: ["d"] },
    ]);
  });

  it("puts a deletion between lines, with the removed text", () => {
    expect(lineChanges("a\nb\nc\n", "a\nc\n")).toEqual([{ kind: "deleted", startLine: 2, endLine: 1, removed: ["b"] }]);
    expect(lineChanges("a\nb\n", "b\n")).toEqual([{ kind: "deleted", startLine: 1, endLine: 0, removed: ["a"] }]);
  });

  it("marks pure additions", () => {
    expect(lineChanges("a\n", "a\nb\nc\n")).toEqual([{ kind: "added", startLine: 2, endLine: 3, removed: [] }]);
    expect(lineChanges("", "x\n")).toEqual([{ kind: "added", startLine: 1, endLine: 1, removed: [] }]);
  });
});

describe("diffStat", () => {
  it("counts lines added, removed and modified", () => {
    expect(diffStat("a\nb\nc\n", "a\nB\nc\nd\ne\n")).toEqual({ added: 3, removed: 1, modified: 1 });
    expect(diffStat("x\n", "x\n")).toEqual({ added: 0, removed: 0, modified: 0 });
  });
});

describe("statOf", () => {
  it("counts the same as diffStat, from changes already computed", () => {
    for (const [a, b] of [
      ["a\nb\nc\n", "a\nB\nc\nd\ne\n"],
      ["a\nb\nc\n", "a\nc\n"],
      ["", "x\ny\n"],
      ["x\n", "x\n"],
    ] as const) {
      expect(statOf(lineChanges(a, b))).toEqual(diffStat(a, b));
    }
  });
});

/** A UTF-16 string with a lone surrogate cannot cross into Rust as a String. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("review round 1 (ADR 054)", () => {
  it("#1 trims on code points, never splitting a surrogate pair", () => {
    const steps = editSteps("x😀y\n", "x😁y\n");
    expect(steps).toEqual([{ at: 1, remove: 2, insert: "😁" }]);
    // Removing it, or typing it, never leaves half an emoji.
    const s = steps[0]!;
    expect("x😀y\n".slice(0, s.at)).not.toMatch(LONE_SURROGATE);
    expect("x😀y\n".slice(s.at + s.remove)).not.toMatch(LONE_SURROGATE);
    for (const [a, b] of [
      ["😀😀\n", "😀😁\n"],
      ["a😀\n", "b😀\n"],
      ["🎉x🎉\n", "🎉y🎉\n"],
      ["😀\n", "😁😀\n"],
    ] as const) {
      for (const st of editSteps(a, b)) {
        expect(a.slice(0, st.at), `${a}→${b}`).not.toMatch(LONE_SURROGATE);
        expect(a.slice(st.at + st.remove), `${a}→${b}`).not.toMatch(LONE_SURROGATE);
        expect(st.insert, `${a}→${b}`).not.toMatch(LONE_SURROGATE);
      }
      expect(applySteps(a, editSteps(a, b))).toBe(b);
    }
  });

  it("#4 a big file with changes at both ends and one in the middle types only those lines", () => {
    const lines = Array.from({ length: 2100 }, (_, i) => `  const value${i} = compute(${i}); // line ${i}\n`);
    const a = lines.join("");
    const b = ["// first\n", ...lines.slice(1, 1050), "  inserted();\n", ...lines.slice(1050, 2099), "// last\n"].join("");
    const steps = editSteps(a, b);
    expect(applySteps(a, steps)).toBe(b);
    const cost = steps.reduce((n, s) => n + s.remove + s.insert.length, 0);
    expect(cost).toBeLessThan(200);
    expect(steps.every((s) => !s.atomic)).toBe(true);
  });

  it("#4 a region still over the budget is one atomic step, never a delete-then-retype of untouched lines", () => {
    const body = "a\nb\n".repeat(1100);
    const a = `Z\n${body}Z\n`;
    const b = `Y\n${"a\nb\n".repeat(550)}c\n${"a\nb\n".repeat(550)}Y\n`;
    const steps = editSteps(a, b);
    expect(applySteps(a, steps)).toBe(b);
    const big = steps.filter((s) => s.remove + s.insert.length > 1000);
    expect(big.length).toBeGreaterThan(0);
    expect(big.every((s) => s.atomic === true)).toBe(true);
  });
});

describe("CRLF (review addendum d)", () => {
  it("never keeps or removes half of a CRLF pair", () => {
    for (const [a, b] of [
      ["ab\r", "ab\r\nc"],
      ["x\r\ny", "x\ry"],
      ["one\r\ntwo\r\n", "one\r\n2\r\n"],
      ["a\r\n", "a\n"],
    ] as const) {
      const steps = editSteps(a, b);
      expect(applySteps(a, steps)).toBe(b);
      for (const s of steps) {
        const head = a.slice(0, s.at);
        const tail = a.slice(s.at + s.remove);
        expect(head.endsWith("\r") && (tail.startsWith("\n") || s.insert.startsWith("\n")), `${JSON.stringify(a)}→${JSON.stringify(b)}`).toBe(false);
        expect(s.insert.endsWith("\r") && tail.startsWith("\n"), `${JSON.stringify(a)}→${JSON.stringify(b)}`).toBe(false);
      }
    }
  });
});
