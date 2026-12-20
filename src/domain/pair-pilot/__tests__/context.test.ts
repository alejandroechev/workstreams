import { describe, expect, it } from "vitest";
import { chipLabel, lineCount, lineRange, sliceLines, stripContext, withContext, type SelectionChip } from "../context";

const chip = (over: Partial<SelectionChip> = {}): SelectionChip => ({ id: 1, path: "fizzbuzz.js", startLine: 4, endLine: 5, text: "    if (a)\n    else b\n", agoMs: 0, ...over });

describe("selection chips", () => {
  it("labels a chip with its file and lines, and how long ago when rewound", () => {
    expect(lineRange(4, 5)).toBe("4–5");
    expect(lineRange(6, 6)).toBe("6");
    expect(chipLabel(chip())).toBe("fizzbuzz.js:4–5");
    expect(chipLabel(chip({ startLine: 4, endLine: 4, agoMs: 72_000 }))).toBe("fizzbuzz.js:4 (1:12 ago)");
  });

  it("counts lines, a trailing newline not starting one", () => {
    expect([lineCount(""), lineCount("a"), lineCount("a\n"), lineCount("a\nb")]).toEqual([1, 1, 1, 2]);
  });

  it("slices a file's lines, clamped", () => {
    expect(sliceLines("a\nb\nc\n", 2, 3)).toBe("b\nc");
    expect(sliceLines("a\nb", 0, 9)).toBe("a\nb");
  });
});

describe("withContext", () => {
  it("is just the words without context", () => {
    expect(withContext("why?", {})).toBe("why?");
    expect(withContext("why?", { selections: [] })).toBe("why?");
  });

  it("adds what the navigator was looking at while rewound", () => {
    const text = withContext("why this order?", { viewing: { path: "fizzbuzz.js", startLine: 1, endLine: 12, agoMs: 65_000, content: "OLD\n", changed: true } });
    expect(text.startsWith("why this order?\n\n[Navigator context]\n")).toBe(true);
    expect(text).toContain("They were looking at fizzbuzz.js, lines 1–12, as it was 1:05 ago (it has changed since). That version of the file:");
    expect(text).toContain("<<<VIEWING fizzbuzz.js\nOLD\nVIEWING>>>");
  });

  it("says when the rewound moment had no file open", () => {
    expect(withContext("hm", { viewing: { path: null, startLine: 0, endLine: 0, agoMs: 3000, content: "", changed: false } })).toContain("They were looking at the pairing as it was 0:03 ago, before any file was open.");
  });

  it("adds each selection's file, lines and exact text, past ones marked", () => {
    const text = withContext("are these consistent?", { selections: [chip(), chip({ id: 2, path: "fizzbuzz.test.js", startLine: 6, endLine: 6, text: "assert(x)", agoMs: 30_000 })] });
    expect(text).toContain("They selected fizzbuzz.js lines 4–5:\n<<<SELECTION fizzbuzz.js:4–5\n    if (a)\n    else b\nSELECTION>>>");
    expect(text).toContain("They selected fizzbuzz.test.js line 6, as it was 0:30 ago:\n<<<SELECTION fizzbuzz.test.js:6\nassert(x)\nSELECTION>>>");
  });

  it("strips the context back off, leaving the words", () => {
    expect(stripContext(withContext("why?", { selections: [chip()] }))).toBe("why?");
    expect(stripContext("plain")).toBe("plain");
  });
});

describe("today's version while rewound (review #4)", () => {
  it("labels a chip and a viewing block with no history as the current version", () => {
    const now = chip({ startLine: 2, endLine: 2, text: "x", agoMs: 0, current: true });
    expect(chipLabel(now)).toBe("fizzbuzz.js:2 (now)");
    expect(withContext("hm", { selections: [now] })).toContain("They selected fizzbuzz.js line 2, as it is now (no earlier version is known):");
    expect(withContext("hm", { viewing: { path: "n.md", startLine: 1, endLine: 2, agoMs: 5000, content: "N", changed: false, current: true } })).toContain(
      "They were looking at the pairing as it was 0:05 ago, with n.md open at lines 1–2; no earlier version of it is known, so this is how it is now:\n<<<VIEWING n.md\nN\nVIEWING>>>",
    );
  });
});

describe("lines by the editor's newline rules (review round 2 #9)", () => {
  it("slices CR-only and CRLF files by line, keeping their own newlines inside", () => {
    expect(sliceLines("a\rb\rc\r", 2, 3)).toBe("b\rc");
    expect(sliceLines("a\r\nb\r\nc\r\n", 2, 2)).toBe("b");
    expect(sliceLines("a\r\nb\r\nc", 1, 2)).toBe("a\r\nb");
    expect(lineCount("a\rb\r")).toBe(2);
    expect(lineCount("a\r\nb")).toBe(2);
  });
});

describe("selections on boards (ADR 062)", () => {
  const els = [
    { id: "email", type: "rectangle", label: "Email" },
    { id: "pw", type: "rectangle", label: "Pass\nword" },
  ];
  it("elements selected on a sketch make one chip naming the count and the board; the message lists their ids and labels", () => {
    const chip = { id: 1, path: "board:login", startLine: 0, endLine: 0, text: "", agoMs: 0, elements: els };
    expect(chipLabel(chip)).toBe("2 elements · login");
    expect(chipLabel({ ...chip, elements: [els[0]!], agoMs: 65_000 })).toBe("1 element · login (1:05 ago)");
    const msg = withContext("make these wider", { selections: [chip] });
    expect(msg).toContain("They selected 2 elements on board:login:\n- email: rectangle \"Email\"\n- pw: rectangle \"Pass word\"");
  });
  it("text selected on a note is a chip like code's", () => {
    const chip = { id: 2, path: "board:plan", startLine: 2, endLine: 3, text: "- b\n- c", agoMs: 0 };
    expect(chipLabel(chip)).toBe("board:plan:2–3");
    expect(withContext("shorten", { selections: [chip] })).toContain("<<<SELECTION board:plan:2–3\n- b\n- c\nSELECTION>>>");
  });
});
