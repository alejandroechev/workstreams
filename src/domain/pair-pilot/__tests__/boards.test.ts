import { describe, it, expect } from "vitest";
import { BoardLive, boardListNote, boardNameOf, boardNameProblem, exportPath, isBoardPath } from "../boards";

describe("board paths", () => {
  it("recognises board:<name> paths", () => {
    expect(isBoardPath("board:plan")).toBe(true);
    expect(isBoardPath("src/board:plan")).toBe(false);
    expect(boardNameOf("board: Login sketch ")).toBe("Login sketch");
    expect(boardNameOf("a.ts")).toBeNull();
  });
  it("checks names", () => {
    expect(boardNameProblem("plan")).toBeNull();
    expect(boardNameProblem("")).toMatch(/needs a name/);
    expect(boardNameProblem("a/b")).toMatch(/can't contain/);
    expect(boardNameProblem("x".repeat(61))).toMatch(/at most 60/);
  });
  it("lists boards for a prompt", () => {
    expect(boardListNote([], 0)).toBe("");
    expect(boardListNote([{ id: "1", name: "checkout", type: "sketch", createdAt: 0, updatedAt: 0 }], 120_000)).toBe("[Boards] checkout (sketch, changed 2 min ago). Address one as board:<name>.");
  });
  it("builds safe export paths", () => {
    expect(exportPath("Login sketch", "svg")).toBe("design/login-sketch.svg");
    expect(exportPath("plan", "md", "docs/")).toBe("docs/plan.md");
    expect(exportPath("plan", "md", ".")).toBe("plan.md");
    expect(exportPath("plan", "md", "../x")).toBeNull();
    expect(exportPath("plan", "md", "/etc")).toBeNull();
    expect(exportPath("plan", "md", ".git/hooks")).toBeNull();
  });
});


const meta = (id: string, name: string) => ({ id, name, type: "notes" as const, createdAt: 0, updatedAt: 0 });

describe("review r3 f3: live board content belongs to a board (its id), not a name", () => {
  it("content of the board listed under that name is current; before it's known, it isn't", () => {
    const live = new BoardLive();
    expect(live.current("board:plan", [meta("a", "plan")])).toBe(false);
    live.bind("board:plan", "a");
    expect(live.current("board:plan", [meta("a", "plan")])).toBe(true);
    expect(live.idOf("board:plan")).toBe("a");
  });

  it("deleted and made again under the same name: the old content is stale (unbound), the new board's isn't known yet", () => {
    const live = new BoardLive();
    live.bind("board:plan", "a");
    live.bind("board:ui", "u");
    const boards = [meta("b", "plan"), meta("u", "ui")];
    expect(live.invalidate(boards)).toEqual(["board:plan"]);
    expect(live.current("board:plan", boards)).toBe(false);
    expect(live.idOf("board:plan")).toBeUndefined();
    expect(live.invalidate(boards)).toEqual([]);
    live.bind("board:plan", "b");
    expect(live.current("board:plan", boards)).toBe(true);
  });

  it("a board that's gone is stale too; a rename keeps the content with the board (its new path rebinds)", () => {
    const live = new BoardLive();
    live.bind("board:plan", "a");
    expect(live.invalidate([meta("a", "roadmap")])).toEqual(["board:plan"]);
    expect(live.invalidate([])).toEqual([]);
  });

  it("content from a board that isn't the one listed now is never bound as the listed one's", () => {
    const live = new BoardLive();
    live.bind("board:plan", "a");
    expect(live.current("board:plan", [meta("b", "plan")])).toBe(false);
  });
});

describe("rich tool results (read_board's PNG for the Copilot SDK)", () => {
  it("wraps a text and a picture in one marked string the engine unwraps; plain text stays plain", async () => {
    const { RICH_RESULT_PREFIX, parseRichToolResult, richToolResult } = await import("../boards");
    expect(richToolResult("hello")).toBe("hello");
    const wrapped = richToolResult("A sketch.", { data: "iVBORw0KGgo=", mimeType: "image/png" });
    expect(wrapped.startsWith(RICH_RESULT_PREFIX)).toBe(true);
    expect(parseRichToolResult(wrapped)).toEqual({ text: "A sketch.", images: [{ data: "iVBORw0KGgo=", mimeType: "image/png" }] });
    expect(parseRichToolResult("hello")).toBeNull();
    expect(parseRichToolResult(`${RICH_RESULT_PREFIX}not json`)).toBeNull();
  });
});
