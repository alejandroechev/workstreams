import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FilesPane, type FilesPaneProps } from "../FilesPane";
import type { FileMarker } from "../../../domain/pair-pilot/view";

afterEach(cleanup);

const entry = (path: string, marker: FileMarker = null) => ({ path, marker });
const files = [entry("src/b.js"), entry("src/a.js", "typing"), entry("src/lib/deep.js"), entry("README.md"), entry("test/a.test.js", "unfinished")];

/** The pane with its folder state held like the tile holds it. */
function Harness(p: Partial<FilesPaneProps>) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  return (
    <FilesPane
      files={files}
      recent={[]}
      current={null}
      expanded={expanded}
      collapsed={collapsed}
      onToggleDir={(path, open) => {
        setExpanded((s) => {
          const n = new Set(s);
          if (open) n.add(path);
          else n.delete(path);
          return n;
        });
        setCollapsed((s) => {
          const n = new Set(s);
          if (open) n.delete(path);
          else n.add(path);
          return n;
        });
      }}
      onOpen={vi.fn()}
      onEscape={vi.fn()}
      focusSignal={0}
      takeFocus={() => false}
      {...p}
    />
  );
}

const rows = () => screen.queryAllByTestId("pp-files-row").map((r) => `${r.getAttribute("data-kind")}:${r.getAttribute("data-path")}`);
const search = () => screen.getByTestId("pp-files-search") as HTMLInputElement;

describe("FilesPane (ADR 061)", () => {
  it("shows the workspace as a tree: folders collapsed, folders first; clicking a folder opens and closes it", () => {
    render(<Harness />);
    expect(rows()).toEqual(["dir:src", "dir:test", "file:README.md"]);
    fireEvent.click(screen.getByText("src"));
    expect(rows()).toEqual(["dir:src", "dir:src/lib", "file:src/a.js", "file:src/b.js", "dir:test", "file:README.md"]);
    expect(screen.getAllByTestId("pp-files-row")[0]!.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByText("src"));
    expect(rows()).toEqual(["dir:src", "dir:test", "file:README.md"]);
  });

  it("opens the way to the shown file and highlights it; recent files are listed first", () => {
    render(<Harness current="src/lib/deep.js" recent={["README.md", "gone.js"]} />);
    expect(screen.getAllByTestId("pp-files-group").map((g) => g.textContent)).toEqual(["Recent", "All files"]);
    expect(rows()).toEqual(["file:README.md", "dir:src", "dir:src/lib", "file:src/lib/deep.js", "file:src/a.js", "file:src/b.js", "dir:test", "file:README.md"]);
    const current = screen.getAllByTestId("pp-files-row").filter((r) => r.getAttribute("data-current") === "true");
    expect(current.map((r) => r.getAttribute("data-path"))).toEqual(["src/lib/deep.js"]);
    expect(screen.getAllByTestId("pp-files-row")[0]!.getAttribute("data-recent")).toBe("true");
  });

  it("marks the file being typed and unfinished files", () => {
    render(<Harness current="src/a.js" />);
    expect(screen.getByLabelText("typing")).toBeTruthy();
    fireEvent.click(screen.getByText("test"));
    expect(screen.getByLabelText("unfinished")).toBeTruthy();
  });

  it("clicking a file opens it", () => {
    const onOpen = vi.fn();
    render(<Harness onOpen={onOpen} />);
    fireEvent.click(screen.getByText("README.md"));
    expect(onOpen).toHaveBeenCalledWith("README.md");
  });

  it("searching filters by name and path with the folders open; ↑/↓ move, Enter opens", () => {
    const onOpen = vi.fn();
    render(<Harness onOpen={onOpen} />);
    fireEvent.change(search(), { target: { value: "a." } });
    expect(rows()).toEqual(["dir:src", "file:src/a.js", "dir:test", "file:test/a.test.js"]);
    expect(screen.queryAllByTestId("pp-files-group")).toEqual([]);
    const selected = () => screen.getAllByTestId("pp-files-row").find((r) => r.getAttribute("data-selected") === "true")?.getAttribute("data-path");
    expect(selected()).toBe("src/a.js");
    fireEvent.keyDown(search(), { key: "ArrowDown" });
    expect(selected()).toBe("test/a.test.js");
    fireEvent.keyDown(search(), { key: "ArrowDown" });
    expect(selected()).toBe("src/a.js");
    fireEvent.keyDown(search(), { key: "ArrowUp" });
    expect(selected()).toBe("test/a.test.js");
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith("test/a.test.js");
    fireEvent.change(search(), { target: { value: "zzz" } });
    expect(screen.getByTestId("pp-files-empty").textContent).toBe("No matching files");
  });

  it("Esc clears the search, then hands the focus back (to the ask box)", () => {
    const onEscape = vi.fn();
    render(<Harness onEscape={onEscape} />);
    fireEvent.change(search(), { target: { value: "deep" } });
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(search().value).toBe("");
    expect(onEscape).not.toHaveBeenCalled();
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(onEscape).toHaveBeenCalledTimes(1);
  });

  it("at the wheel, offers Create <path> for a new path (click or Enter)", () => {
    const onCreate = vi.fn();
    render(<Harness onCreate={onCreate} />);
    fireEvent.change(search(), { target: { value: "README.md" } });
    expect(rows()).toEqual(["file:README.md"]);
    fireEvent.change(search(), { target: { value: "notes/todo.md" } });
    expect(rows()).toEqual(["create:notes/todo.md"]);
    expect(screen.getByTestId("pp-files-row").textContent).toBe("Create notes/todo.md");
    fireEvent.keyDown(search(), { key: "Enter" });
    expect(onCreate).toHaveBeenCalledWith("notes/todo.md");
    fireEvent.click(screen.getByTestId("pp-files-row"));
    expect(onCreate).toHaveBeenCalledTimes(2);
  });

  it("not driving, there is no Create row", () => {
    render(<Harness />);
    fireEvent.change(search(), { target: { value: "notes/todo.md" } });
    expect(rows()).toEqual([]);
  });

  it("a focus request clears and focuses the search, also on mount", () => {
    let pending = true;
    const take = () => {
      const was = pending;
      pending = false;
      return was;
    };
    const { rerender } = render(<Harness focusSignal={1} takeFocus={take} />);
    expect(document.activeElement).toBe(search());
    fireEvent.change(search(), { target: { value: "x" } });
    search().blur();
    rerender(<Harness focusSignal={1} takeFocus={take} />);
    expect(document.activeElement).not.toBe(search());
    pending = true;
    rerender(<Harness focusSignal={2} takeFocus={take} />);
    expect(document.activeElement).toBe(search());
    expect(search().value).toBe("");
  });
});
