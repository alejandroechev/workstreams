import { describe, expect, it } from "vitest";
import { eolOf, fromLf, lfOffset, rawOffset, rawSlice, toLf } from "../eol";

describe("one newline form for the editor (review #6)", () => {
  const raw = "a\r\nbc\rd\ne";
  it("normalizes CRLF and CR to LF", () => {
    expect(toLf(raw)).toBe("a\nbc\nd\ne");
    expect(toLf("plain\n")).toBe("plain\n");
  });

  it("maps offsets both ways", () => {
    // raw:  a \r \n b c \r d \n e   ->  lf: a \n b c \n d \n e
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((o) => lfOffset(raw, o))).toEqual([0, 1, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map((o) => rawOffset(raw, o))).toEqual([0, 1, 3, 4, 5, 6, 7, 8, 9]);
  });

  it("slices the original text, newlines as they were", () => {
    expect(rawSlice(raw, 0, 2)).toBe("a\r\n");
    expect(rawSlice(raw, 2, 5)).toBe("bc\r");
  });
});

describe("writing the navigator's edits back (ADR 055)", () => {
  it("keeps a file's newline form: the editor's LF text goes back as CRLF in a CRLF file", () => {
    expect(eolOf("a\r\nb\r\n")).toBe("\r\n");
    expect(eolOf("a\nb")).toBe("\n");
    expect(eolOf("")).toBe("\n");
    expect(fromLf("a\nb\n", "\r\n")).toBe("a\r\nb\r\n");
    expect(fromLf("a\nb\n", "\n")).toBe("a\nb\n");
  });
});
