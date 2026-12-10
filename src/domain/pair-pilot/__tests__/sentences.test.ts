import { describe, expect, it } from "vitest";
import { readingTimeMs, splitSentences } from "../sentences";

describe("splitSentences", () => {
  it("splits on sentence punctuation and trims", () => {
    expect(splitSentences("Hello there. How are you? Great!  ")).toEqual(["Hello there.", "How are you?", "Great!"]);
  });
  it("keeps trailing text without punctuation", () => {
    expect(splitSentences("First one. and then some")).toEqual(["First one.", "and then some"]);
  });
  it("collapses whitespace and returns [] for empty text", () => {
    expect(splitSentences("  \n ")).toEqual([]);
    expect(splitSentences("a\n\nb.")).toEqual(["a b."]);
  });
  it("splits very long sentences at commas or spaces under the limit", () => {
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(", ") + ".";
    const parts = splitSentences(long, 100);
    expect(parts.length).toBeGreaterThan(3);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(100);
    expect(parts.join(" ").replace(/\s+/g, " ")).toBe(long);
  });
  it("merges tiny fragments into the next sentence", () => {
    expect(splitSentences("Use e.g. a map.")).toEqual(["Use e.g. a map."]);
    expect(splitSentences("1. Write it.")).toEqual(["1. Write it."]);
  });
});

describe("readingTimeMs", () => {
  it("is ~200 wpm with a floor", () => {
    expect(readingTimeMs("one two three four five six seven eight nine ten".repeat(2))).toBeGreaterThan(400);
    expect(readingTimeMs(Array(200).fill("w").join(" "))).toBe(60_000);
    expect(readingTimeMs("hi")).toBe(400);
  });
});

describe("splitSentences long words", () => {
  it("cuts at spaces when there is no comma, and hard-cuts one long word", () => {
    const spaced = Array.from({ length: 40 }, (_, i) => `w${i}`).join(" ");
    for (const p of splitSentences(spaced, 30)) expect(p.length).toBeLessThanOrEqual(30);
    const word = "x".repeat(70);
    expect(splitSentences(word, 30)).toEqual(["x".repeat(30), "x".repeat(30), "x".repeat(10)]);
    expect(splitSentences("Hi. . Ok")).toEqual(["Hi. . Ok"]);
  });
});
