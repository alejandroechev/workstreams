import { describe, expect, it } from "vitest";
import { eolOf, fromLf, lfOffset, rawOffset, rawSlice, restoreEol, toLf } from "../eol";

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

describe("restoreEol: the navigator's LF text back in the file's own newlines (ADR 055 review #8)", () => {
  it("keeps every unchanged line's newline, a changed line's own, and gives new lines the file's most common one", () => {
    const raw = "a\r\nb\nc\n";
    expect(restoreEol(raw, "a\nb\nc\n")).toBe(raw);
    expect(restoreEol(raw, "a\nbX\nc\n")).toBe("a\r\nbX\nc\n");
    expect(restoreEol(raw, "a\nb\nnew\nc\n")).toBe("a\r\nb\nnew\nc\n");
    expect(restoreEol("x\r\ny\r\n", "x\r\nz\ny\n".replace(/\r/g, ""))).toBe("x\r\nz\r\ny\r\n");
    expect(restoreEol("no newline", "no newline!")).toBe("no newline!");
    expect(restoreEol("", "fresh\n")).toBe("fresh\n");
  });
});
