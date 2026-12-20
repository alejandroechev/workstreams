import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BoardsPane } from "../BoardsPane";
import type { BoardMeta } from "../../../domain/pair-pilot/boards";

afterEach(cleanup);

const boards: BoardMeta[] = [
  { id: "1", name: "login", type: "sketch", createdAt: 0, updatedAt: 0 },
  { id: "2", name: "plan", type: "notes", createdAt: 0, updatedAt: 0 },
];

function pane(over: Partial<Parameters<typeof BoardsPane>[0]> = {}) {
  const props = { boards, current: "board:plan", onOpen: vi.fn(), onCreate: vi.fn(async () => {}), onRename: vi.fn(async () => {}), onDelete: vi.fn(async () => {}), ...over };
  render(<BoardsPane {...props} />);
  return props;
}

describe("BoardsPane (ADR 062)", () => {
  it("lists the boards with their type, the shown one current; a row opens its board", () => {
    const p = pane();
    const rows = screen.getAllByTestId("pp-board-row");
    expect(rows.map((r) => [r.getAttribute("data-name"), r.getAttribute("data-type"), r.getAttribute("aria-current")])).toEqual([
      ["login", "sketch", "false"],
      ["plan", "notes", "true"],
    ]);
    fireEvent.click(screen.getAllByTestId("pp-board-open")[0]!);
    expect(p.onOpen).toHaveBeenCalledWith("board:login");
  });

  it("says when there are none", () => {
    pane({ boards: [] });
    expect(screen.getByTestId("pp-boards-empty").textContent).toMatch(/No boards yet/);
  });

  it("New board: pick Notes or Sketch and a name; a bad name is said, not created", async () => {
    const p = pane();
    fireEvent.click(screen.getByTestId("pp-board-new"));
    expect(screen.getByTestId("pp-board-type-notes").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("pp-board-type-sketch"));
    fireEvent.change(screen.getByTestId("pp-board-name"), { target: { value: "a/b" } });
    fireEvent.click(screen.getByTestId("pp-board-create"));
    expect(screen.getByTestId("pp-boards-error").textContent).toMatch(/can't contain/);
    expect(p.onCreate).not.toHaveBeenCalled();
    fireEvent.change(screen.getByTestId("pp-board-name"), { target: { value: " checkout " } });
    await act(async () => {
      fireEvent.submit(screen.getByTestId("pp-board-form"));
    });
    expect(p.onCreate).toHaveBeenCalledWith("checkout", "sketch");
    expect(screen.queryByTestId("pp-board-form")).toBeNull();
  });

  it("a refused create keeps the form and says why", async () => {
    pane({ onCreate: vi.fn(async () => Promise.reject(new Error('A board named "plan" already exists.'))) });
    fireEvent.click(screen.getByTestId("pp-board-new"));
    fireEvent.change(screen.getByTestId("pp-board-name"), { target: { value: "plan" } });
    await act(async () => {
      fireEvent.submit(screen.getByTestId("pp-board-form"));
    });
    expect(screen.getByTestId("pp-boards-error").textContent).toMatch(/already exists/);
    expect(screen.getByTestId("pp-board-form")).toBeTruthy();
  });

  it("renames inline (Enter) and deletes after a confirmation", async () => {
    const p = pane();
    fireEvent.click(screen.getAllByTestId("pp-board-rename")[1]!);
    const input = screen.getByTestId("pp-board-rename-input");
    fireEvent.change(input, { target: { value: "roadmap" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(p.onRename).toHaveBeenCalledWith("board:plan", "roadmap");
    fireEvent.click(screen.getAllByTestId("pp-board-delete")[0]!);
    expect(p.onDelete).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByTestId("pp-board-delete-confirm"));
    });
    expect(p.onDelete).toHaveBeenCalledWith("board:login");
  });
});
