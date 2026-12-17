import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangesPane, groupByFile } from "../ChangesPane";
import type { Chapter } from "../../../domain/pair-pilot/timeline";

afterEach(cleanup);

const ch = (index: number, file: string, added: number, removed: number, over: Partial<Chapter> = {}): Chapter =>
  ({ index, file, title: `Edit ${index}`, t: index * 30_000, end: null, mode: "replace", startLine: 1, endLine: 1, switched: false, previous: null, explanation: "", before: "a\nb\n", after: "a\nB\nc\n", added, removed, ...over }) as Chapter;

const chapters = [ch(1, "src/fizzbuzz.js", 8, 0), ch(2, "src/fizzbuzz.js", 2, 0), ch(3, "test/fizzbuzz.test.js", 5, 0), ch(4, "src/fizzbuzz.js", 3, 1, { title: "Handle 15 first" })];

describe("ChangesPane (ADR 054)", () => {
  it("groups the edits by file, in first-edit order, with +/− totals", () => {
    expect(groupByFile(chapters).map((g) => [g.file, g.chapters.map((c) => c.index), g.added, g.removed])).toEqual([
      ["src/fizzbuzz.js", [1, 2, 4], 13, 1],
      ["test/fizzbuzz.test.js", [3], 5, 0],
    ]);
  });

  it("lists the edits in time order by default (user-requested), each naming its file", () => {
    render(<ChangesPane chapters={chapters} current={4} onChapter={vi.fn()} />);
    expect(screen.getByTestId("pp-changes-group").getAttribute("aria-pressed")).toBe("false");
    expect(screen.queryAllByTestId("pp-changes-file")).toEqual([]);
    const rows = screen.getAllByTestId("pp-change");
    expect(rows.map((r) => r.getAttribute("data-index"))).toEqual(["1", "2", "3", "4"]);
    expect(rows[2]!.querySelector('[data-testid="pp-change-file"]')!.textContent).toBe("test/fizzbuzz.test.js");
    expect(rows[3]!.textContent).toContain("4. Handle 15 first");
    expect(rows[3]!.getAttribute("data-current")).toBe("true");
  });

  it("Group by file lists each file's edits with title, time and +/−, highlighting the current one with a small diff", () => {
    render(<ChangesPane chapters={chapters} current={4} onChapter={vi.fn()} />);
    fireEvent.click(screen.getByTestId("pp-changes-group"));
    expect(screen.getByTestId("pp-changes-group").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("pp-changes-summary").textContent).toBe("4 edits · 2 files");
    const rows = screen.getAllByTestId("pp-change");
    expect(rows.map((r) => [r.getAttribute("data-index"), r.getAttribute("data-current")])).toEqual([
      ["1", "false"],
      ["2", "false"],
      ["4", "true"],
      ["3", "false"],
    ]);
    expect(rows[2]!.textContent).toContain("4. Handle 15 first");
    expect(rows[2]!.textContent).toContain("2:00 · +3 −1");
    expect(screen.getByTestId("pp-change-diff").textContent).toBe("~ B+ c");
    expect(screen.getAllByTestId("pp-changes-file")[0]!.textContent).toContain("+13−1");
  });

  it("plays from an edit on click, and (grouped) collapses a file", () => {
    const onChapter = vi.fn();
    render(<ChangesPane chapters={chapters} current={null} onChapter={onChapter} />);
    fireEvent.click(screen.getAllByTestId("pp-change")[1]!);
    expect(onChapter).toHaveBeenCalledWith(2);
    fireEvent.click(screen.getByTestId("pp-changes-group"));
    fireEvent.click(screen.getAllByTestId("pp-changes-file-toggle")[0]!);
    expect(screen.getAllByTestId("pp-change").map((r) => r.getAttribute("data-index"))).toEqual(["3"]);
    expect(screen.getAllByTestId("pp-changes-file-toggle")[0]!.getAttribute("aria-expanded")).toBe("false");
  });

  it("shows no diff for the current edit before it has changed anything", () => {
    render(<ChangesPane chapters={[ch(1, "a.js", 0, 0, { before: "x\n", after: "x\n" })]} current={1} onChapter={vi.fn()} />);
    expect(screen.queryByTestId("pp-change-diff")).toBeNull();
  });

  it("says where edits will show before there are any", () => {
    render(<ChangesPane chapters={[]} current={null} onChapter={vi.fn()} />);
    expect(screen.getByTestId("pp-changes").textContent).toContain("The agent's edits show here");
    expect(screen.getByTestId("pp-changes-summary").textContent).toBe("0 edits · 0 files");
  });
});

describe("ChangesPane: the navigator's edits (ADR 055)", () => {
  it("marks them as yours", () => {
    render(<ChangesPane chapters={[ch(1, "a.js", 1, 0), ch(2, "a.js", 1, 1, { author: "navigator", title: "Your edit" })]} current={null} onChapter={vi.fn()} />);
    const rows = screen.getAllByTestId("pp-change");
    expect(rows[0]!.getAttribute("data-author")).toBe("agent");
    expect(rows[1]!.getAttribute("data-author")).toBe("navigator");
    expect(rows[1]!.textContent).toContain("You");
    expect(rows[0]!.textContent).not.toContain("You");
  });
});
