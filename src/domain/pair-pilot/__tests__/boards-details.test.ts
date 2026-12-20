import { describe, it, expect } from "vitest";
import { ago, BoardLive, boardListNote, boardNameProblem, exportPath, parseRichToolResult, RICH_RESULT_PREFIX, richToolResult, type BoardMeta } from "../boards";

const meta = (name: string, id = name, updatedAt = 0): BoardMeta => ({ id, name, type: "notes", updatedAt }) as BoardMeta;

describe("board names", () => {
  it("refuses a non-string, control characters, and . or ..", () => {
    expect(boardNameProblem(42)).toBe("A board needs a name.");
    expect(boardNameProblem("a\tb")).toBe("A board name can't contain control characters.");
    expect(boardNameProblem("a\u007fb")).toBe("A board name can't contain control characters.");
    expect(boardNameProblem("..")).toBe("That name isn't allowed.");
    expect(boardNameProblem(" . ")).toBe("That name isn't allowed.");
    expect(boardNameProblem("Login flow")).toBeNull();
  });
});

describe("ago", () => {
  it("just now, minutes, hours up to two days, then days; a time in the future is just now", () => {
    const now = 1_000_000_000;
    expect(ago(now + 5000, now)).toBe("just now");
    expect(ago(now - 5 * 60_000, now)).toBe("5 min ago");
    expect(ago(now - 3 * 3_600_000, now)).toBe("3 h ago");
    expect(ago(now - 47 * 3_600_000, now)).toBe("47 h ago");
    expect(ago(now - 4 * 86_400_000, now)).toBe("4 d ago");
  });
});

describe("boardListNote", () => {
  it("lists at most 20 boards and says how many more there are", () => {
    const boards = Array.from({ length: 23 }, (_, i) => meta(`b${i}`));
    const note = boardListNote(boards, 0);
    expect(note).toContain("b19 (notes, changed just now)");
    expect(note).not.toContain("b20 ");
    expect(note).toContain("; … 3 more (list_boards). Address one as board:<name>.");
    expect(boardListNote(boards.slice(0, 2), 0)).not.toContain("more");
  });
});

describe("exportPath", () => {
  it("normalises the folder (backslashes, ./, trailing /); '.' or empty is the workspace root", () => {
    expect(exportPath("Login", "md", ".\\docs\\design\\")).toBe("docs/design/login.md");
    expect(exportPath("Login", "md", "./")).toBe("login.md");
    expect(exportPath("Login", "md", "")).toBe("login.md");
  });

  it("refuses absolute folders, drive letters, .. and .git", () => {
    for (const f of ["/etc", "C:/x", "a/../../b", ".git/hooks"]) expect(exportPath("x", "md", f)).toBeNull();
  });

  it("a name with nothing usable exports as 'board'", () => {
    expect(exportPath("¡¡¡", "svg")).toBe("design/board.svg");
  });
});

describe("BoardLive", () => {
  it("binds a path to the board its content came from; nothing bound without an id", () => {
    const live = new BoardLive();
    live.bind("board:a", undefined);
    expect(live.idOf("board:a")).toBeUndefined();
    expect(live.current("board:a", [meta("a", "id-1")])).toBe(false);
    live.bind("board:a", "id-1");
    expect(live.current("board:a", [meta("A", "id-1")])).toBe(true);
    // Replaced under the same name: no longer current, and unbound on invalidate.
    expect(live.current("board:a", [meta("a", "id-2")])).toBe(false);
    expect(live.invalidate([meta("a", "id-2")])).toEqual(["board:a"]);
    expect(live.idOf("board:a")).toBeUndefined();
  });

  it("a path that isn't a board has no listed id", () => {
    expect(BoardLive.listedId("src/a.ts", [meta("a")])).toBeUndefined();
  });
});

describe("rich tool results", () => {
  it("plain text without an image; a marked result with one, read back", () => {
    expect(richToolResult("hello")).toBe("hello");
    const r = richToolResult("a sketch", { data: "AAAA", mimeType: "image/png" });
    expect(parseRichToolResult(r)).toEqual({ text: "a sketch", images: [{ data: "AAAA", mimeType: "image/png" }] });
    expect(parseRichToolResult("hello")).toBeNull();
  });

  it("a marked result that's broken or malformed isn't one", () => {
    expect(parseRichToolResult(`${RICH_RESULT_PREFIX}{oops`)).toBeNull();
    expect(parseRichToolResult(`${RICH_RESULT_PREFIX}${JSON.stringify({ text: 1, images: [] })}`)).toBeNull();
    expect(parseRichToolResult(`${RICH_RESULT_PREFIX}${JSON.stringify({ text: "t" })}`)).toBeNull();
  });
});
