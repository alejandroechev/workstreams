import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileHeader, FileSwitcher, filterFiles, readBaseline, readMarkMode } from "../FileHeader";
import type { Chapter } from "../../../domain/pair-pilot/timeline";

afterEach(cleanup);

const chapter = { index: 4, title: "Handle 15 first", file: "src/fizzbuzz.js" } as Chapter;

function header(over: Partial<Parameters<typeof FileHeader>[0]> = {}) {
  const p = {
    path: "src/fizzbuzz.js",
    chapter,
    total: 7,
    marker: null,
    stat: { added: 4, removed: 4, modified: 1 },
    marks: "marks" as const,
    baseline: "session" as const,
    follow: true,
    followScroll: true,
    canOpenExplorer: true,
    shortcut: "⌘P",
    onMarks: vi.fn(),
    onBaseline: vi.fn(),
    onChange: vi.fn(),
    onFollow: vi.fn(),
    onFollowScroll: vi.fn(),
    onOpenSwitcher: vi.fn(),
    onOpenExplorer: vi.fn(),
    ...over,
  };
  render(<FileHeader {...p} />);
  return p;
}

describe("FileHeader (ADR 054)", () => {
  it("shows the file, its edit and title, and its marks' +/−/~ since the baseline", () => {
    header();
    expect(screen.getByTestId("pp-file-path").textContent).toBe("src/fizzbuzz.js");
    expect(screen.getByTestId("pp-file-edit").textContent).toBe("· edit 4 of 7 · Handle 15 first");
    expect(screen.getByTestId("pp-file-stat").textContent).toBe("+3 −3 ~1 since session start");
    expect(screen.queryByTestId("pp-tab")).toBeNull();
  });

  it("switches marks mode and baseline, and steps between changes", () => {
    const p = header();
    expect(screen.getByTestId("pp-marks-marks").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("pp-marks-inline"));
    expect(p.onMarks).toHaveBeenCalledWith("inline");
    fireEvent.change(screen.getByTestId("pp-baseline"), { target: { value: "edit" } });
    expect(p.onBaseline).toHaveBeenCalledWith("edit");
    fireEvent.click(screen.getByTestId("pp-next-change"));
    fireEvent.click(screen.getByTestId("pp-prev-change"));
    expect((p.onChange as ReturnType<typeof vi.fn>).mock.calls).toEqual([[1], [-1]]);
  });

  it("is two rows: the file, its edit and title; then the toggles and actions", () => {
    header();
    const title = screen.getByTestId("pp-file-header-title");
    const actions = screen.getByTestId("pp-file-header-actions");
    expect(title.contains(screen.getByTestId("pp-file-path"))).toBe(true);
    expect(title.contains(screen.getByTestId("pp-file-edit"))).toBe(true);
    for (const id of ["pp-follow", "pp-follow-scroll", "pp-marks-marks", "pp-baseline", "pp-next-change", "pp-prev-change", "pp-open-switcher"]) expect(actions.contains(screen.getByTestId(id)), id).toBe(true);
    expect(actions.style.flexWrap).toBe("wrap");
    expect(screen.getByTestId("pp-follow").textContent).toContain("Follow file");
  });

  it("toggles Follow scroll", () => {
    const p = header({ followScroll: false });
    expect(screen.getByTestId("pp-follow-scroll").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("pp-follow-scroll").querySelector("svg")).not.toBeNull();
    fireEvent.click(screen.getByTestId("pp-follow-scroll"));
    expect(p.onFollowScroll).toHaveBeenCalledWith(true);
  });

  it("has the Follow pin, Open file… with its shortcut, and Open in Repo Explorer", () => {
    const p = header({ follow: false });
    fireEvent.click(screen.getByTestId("pp-follow"));
    expect(p.onFollow).toHaveBeenCalledWith(true);
    expect(screen.getByTestId("pp-open-switcher").textContent).toContain("⌘P");
    fireEvent.click(screen.getByTestId("pp-open-switcher"));
    expect(p.onOpenSwitcher).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("pp-open-explorer"));
    expect(p.onOpenExplorer).toHaveBeenCalled();
  });

  it("with no file yet, no edit and marks off, says so and hides the stat", () => {
    header({ path: null, chapter: null, stat: null, canOpenExplorer: false, marker: "typing" });
    expect(screen.getByTestId("pp-file-path").textContent).toBe("No file yet");
    expect(screen.queryByTestId("pp-file-edit")).toBeNull();
    expect(screen.queryByTestId("pp-file-stat")).toBeNull();
    expect(screen.getByTestId("pp-marker").getAttribute("aria-label")).toBe("typing");
    expect((screen.getByTestId("pp-open-explorer") as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    header({ marks: "off", marker: "unfinished" });
    expect(screen.queryByTestId("pp-file-stat")).toBeNull();
    expect(screen.getByTestId("pp-marker").getAttribute("aria-label")).toBe("unfinished");
  });

  it("reads persisted marks and baseline, defaulting to marks since the session start", () => {
    expect([readMarkMode("inline"), readMarkMode("off"), readMarkMode(undefined), readMarkMode("x")]).toEqual(["inline", "off", "marks", "marks"]);
    expect([readBaseline("message"), readBaseline("edit"), readBaseline(null)]).toEqual(["message", "edit", "session"]);
  });
});

describe("FileSwitcher", () => {
  const files = [
    { path: "src/fizzbuzz.js", marker: "typing" as const },
    { path: "test/fizzbuzz.test.js", marker: null },
    { path: "README.md", marker: "unfinished" as const },
  ];

  it("filters by fragments in order", () => {
    expect(filterFiles(files, "fizz test").map((f) => f.path)).toEqual(["test/fizzbuzz.test.js"]);
    expect(filterFiles(files, "").map((f) => f.path)).toHaveLength(3);
    expect(filterFiles(files, "js fizz")).toEqual([]);
  });

  it("opens the picked file with the keyboard or a click, and closes on Escape", () => {
    const onOpen = vi.fn();
    const onClose = vi.fn();
    render(<FileSwitcher files={files} onOpen={onOpen} onClose={onClose} />);
    const input = screen.getByTestId("pp-switcher-input");
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: "fizz" } });
    expect(screen.getAllByTestId("pp-switcher-item").map((i) => i.getAttribute("data-path"))).toEqual(["src/fizzbuzz.js", "test/fizzbuzz.test.js"]);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith("test/fizzbuzz.test.js");
    expect(onClose).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getAllByTestId("pp-switcher-item")[0]!);
    expect(onOpen).toHaveBeenLastCalledWith("src/fizzbuzz.js");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(3);
    fireEvent.change(input, { target: { value: "nothing" } });
    expect(screen.getByTestId("pp-switcher").textContent).toContain("No file matches.");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onOpen).toHaveBeenCalledTimes(2);
  });
});
