import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { fakeMonaco, type FakeEditor } from "./fake-monaco";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AskBox, type EditorSelection, FileTabs, ModelSelect, Pane, PairEditor, Rail, SELECTION_SETTLE_MS, SettingsPane, StartScreen, TerminalPanel, ToolsPane, Transcript, minimalEdit } from "../PairPanels";
import type { PairSnapshot } from "../../../domain/pair-pilot/controller";

vi.mock("@monaco-editor/react", async () => ({ default: (await import("./fake-monaco")).FakeMonacoEditor }));

afterEach(cleanup);

const snapshot = (over: Partial<PairSnapshot> = {}): PairSnapshot => ({
  status: "typing",
  paused: false,
  turnActive: true,
  stopping: false,
  started: true,
  model: "claude-opus-5.5",
  sessionId: "s",
  switchedIn: false,
  task: "t",
  transcript: [],
  editing: null,
  unfinished: [],
  liveDoc: null,
  terminal: [],
  waitingQuestion: null,
  settings: { speed: 30, muted: false },
  filesVersion: 0,
  files: [],
  playback: { behind: false, behindMs: 0, position: 0, live: 0, speed: 1, direction: 1, markers: [], pending: null },
  view: { doc: null, subtitle: null, command: null },
  toolCalls: [],
  ...over,
});

describe("FileTabs", () => {
  function tabs(over: Partial<Parameters<typeof FileTabs>[0]> = {}) {
    const p = {
      tabs: [
        { path: "a.js", marker: "unfinished" as const },
        { path: "new.js", marker: "typing" as const },
        { path: "b.js", marker: null },
      ],
      shown: "new.js",
      follow: true,
      files: ["a.js", "notes.md"],
      canOpenExplorer: true,
      onOpen: vi.fn(),
      onFollow: vi.fn(),
      onOpenExplorer: vi.fn(),
      ...over,
    };
    render(<FileTabs {...p} />);
    return p;
  }

  it("marks the typing and unfinished files and the shown one, and opens a tab", () => {
    const p = tabs();
    const items = screen.getAllByTestId("pp-tab");
    expect(items.map((i) => [i.getAttribute("data-path"), i.getAttribute("data-marker"), i.getAttribute("data-active")])).toEqual([
      ["a.js", "unfinished", "false"],
      ["new.js", "typing", "true"],
      ["b.js", "", "false"],
    ]);
    expect(items[1]!.querySelector("svg")).not.toBeNull();
    fireEvent.click(items[0]!);
    expect(p.onOpen).toHaveBeenCalledWith("a.js");
  });

  it("pins Follow agent on the bar", () => {
    const p = tabs({ follow: false });
    expect(screen.getByTestId("pp-follow").getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(screen.getByTestId("pp-follow"));
    expect(p.onFollow).toHaveBeenCalledWith(true);
  });

  it("has Open in Repo Explorer and the workspace's files in its ⋯ menu", () => {
    const p = tabs();
    expect(screen.queryByTestId("pp-menu")).toBeNull();
    fireEvent.click(screen.getByTestId("pp-tabs-menu"));
    fireEvent.click(screen.getByTestId("pp-open-explorer"));
    expect(p.onOpenExplorer).toHaveBeenCalled();
    expect(screen.queryByTestId("pp-menu")).toBeNull();
    fireEvent.click(screen.getByTestId("pp-tabs-menu"));
    const files = screen.getAllByTestId("pp-open-file");
    expect(files.map((f) => f.getAttribute("data-path"))).toEqual(["a.js", "notes.md"]);
    fireEvent.click(files[1]!);
    expect(p.onOpen).toHaveBeenCalledWith("notes.md");
  });

  it("disables Open in Repo Explorer with nothing shown, and lists no files when there are none", () => {
    tabs({ canOpenExplorer: false, files: [], tabs: [] });
    fireEvent.click(screen.getByTestId("pp-tabs-menu"));
    expect((screen.getByTestId("pp-open-explorer") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryAllByTestId("pp-open-file")).toHaveLength(0);
  });
});

describe("Rail and panes", () => {
  it("has Chat, Tools and Settings icons and marks the open one", () => {
    const onToggle = vi.fn();
    render(<Rail open="tools" onToggle={onToggle} />);
    expect(["chat", "tools", "settings"].map((id) => screen.getByTestId(`pp-rail-${id}`).getAttribute("aria-pressed"))).toEqual(["false", "true", "false"]);
    expect(screen.getByTestId("pp-rail-chat").querySelector("svg")).not.toBeNull();
    fireEvent.click(screen.getByTestId("pp-rail-settings"));
    expect(onToggle).toHaveBeenCalledWith("settings");
  });

  it("a pane sits in the row, or overlays the editor in a narrow tile", () => {
    const { rerender } = render(<Pane id="chat" overlay={false}>body</Pane>);
    const pane = () => screen.getByTestId("pp-pane");
    expect([pane().getAttribute("data-pane"), pane().getAttribute("data-overlay"), pane().style.position]).toEqual(["chat", "false", ""]);
    expect(pane().textContent).toContain("Chat");
    rerender(<Pane id="tools" overlay>body</Pane>);
    expect([pane().getAttribute("data-overlay"), pane().style.position]).toEqual(["true", "absolute"]);
  });

  it("Settings has voice, speech rate, mute, base typing speed and model", () => {
    const p = {
      snapshot: snapshot(),
      models: ["claude-opus-5.5", "gpt-6.2-sol"],
      voices: ["Samantha", "Daniel"],
      voice: "Daniel",
      rate: 1.2,
      onSpeed: vi.fn(),
      onMute: vi.fn(),
      onVoice: vi.fn(),
      onRate: vi.fn(),
      onModel: vi.fn(),
    };
    render(<SettingsPane {...p} />);
    fireEvent.change(screen.getByTestId("pp-voice"), { target: { value: "Samantha" } });
    expect(p.onVoice).toHaveBeenCalledWith("Samantha");
    const rate = screen.getByTestId("pp-rate") as HTMLInputElement;
    expect([rate.min, rate.max]).toEqual(["0.7", "1.6"]);
    fireEvent.change(rate, { target: { value: "0.9" } });
    expect(p.onRate).toHaveBeenCalledWith(0.9);
    fireEvent.click(screen.getByTestId("pp-mute"));
    expect(p.onMute).toHaveBeenCalledWith(true);
    fireEvent.change(screen.getByTestId("pp-base-speed"), { target: { value: "40" } });
    expect(p.onSpeed).toHaveBeenCalledWith(40);
    expect(screen.getByTestId("pp-base-speed-value").textContent).toBe("30");
    fireEvent.change(screen.getByTestId("pp-settings-model"), { target: { value: "gpt-6.2-sol" } });
    expect(p.onModel).toHaveBeenCalledWith("gpt-6.2-sol");
    expect(screen.queryByTestId("pp-instant")).toBeNull();
    expect(screen.queryByTestId("pp-speed")).toBeNull();
  });

  it("Settings shows Muted and a default voice when there are none", () => {
    render(<SettingsPane snapshot={snapshot({ settings: { speed: 0, muted: true } })} models={[]} voices={[]} voice={null} rate={1} onSpeed={vi.fn()} onMute={vi.fn()} onVoice={vi.fn()} onRate={vi.fn()} onModel={vi.fn()} />);
    expect(screen.getByTestId("pp-mute").textContent).toContain("Muted");
    expect(screen.getByTestId("pp-voice").textContent).toBe("Default voice");
    // v1's Instant (0) shows as the fastest base speed.
    expect((screen.getByTestId("pp-base-speed") as HTMLInputElement).value).toBe("80");
  });

  it("Tools lists the terminal and the tool calls with their results", () => {
    const { rerender } = render(<ToolsPane runs={[]} calls={[]} />);
    expect(screen.getByTestId("pp-tools").textContent).toMatch(/tool calls show here/);
    rerender(
      <ToolsPane
        runs={[{ id: "t1", command: "node f.js", output: "FizzBuzz\n", code: 0, done: true, timedOut: false, killed: false }]}
        calls={[
          { id: 1, tool: "type_code", target: "f.js", result: "typed 3 chars into f.js" },
          { id: 2, tool: "run_command", target: "node f.js", result: "Command finished\nOutput" },
          { id: 3, tool: "note", result: "view f.js" },
        ]}
      />,
    );
    expect(screen.getByTestId("pp-terminal").textContent).toContain("[exit 0]");
    expect(screen.getAllByTestId("pp-tool-call").map((c) => c.textContent)).toEqual(["type_code f.js → typed 3 chars into f.js", "run_command node f.js → Command finished", "note → view f.js"]);
  });
});

describe("PairEditor (v2)", () => {
  const ed = () => fakeMonaco.editor as FakeEditor;
  const sel = (sl: number, sc: number, el: number, ec: number) => ({ startLineNumber: sl, startColumn: sc, endLineNumber: el, endColumn: ec, isEmpty: () => sl === el && sc === ec });

  it("applies the agent's typing as one minimal edit, so a selection survives it", () => {
    const { rerender } = render(<PairEditor path="a.js" content="abc" live={null} />);
    expect(ed().model.getValue()).toBe("abc");
    // Offsets and selections are in "\n" text, whatever Monaco's default end of line.
    expect(ed().model.getEOL()).toBe("\n");
    rerender(<PairEditor path="a.js" content="abXc" live={null} />);
    expect(ed().model.getValue()).toBe("abXc");
    expect(ed().model.edits).toEqual([{ text: "X" }]);
  });

  it("scrolls the agent's caret clear of the subtitles", () => {
    const live = (content: string) => ({ path: "a.js", content, caret: content.length, highlight: null });
    const { rerender } = render(<PairEditor path="a.js" content="ab" live={live("ab")} obscuredBottom={60} />);
    expect(ed().options.padding).toEqual({ bottom: 60 });
    ed().visible = { top: 280, height: 18 };
    rerender(<PairEditor path="a.js" content="abc" live={live("abc")} obscuredBottom={60} />);
    expect(ed().scrollTop).toBe(62);
    ed().visible = { top: 100, height: 18 };
    rerender(<PairEditor path="a.js" content="abcd" live={live("abcd")} obscuredBottom={60} />);
    expect(ed().scrollTop).toBe(62);
  });

  it("reports a settled, non-empty selection with its lines and text; not the agent's typing", () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      render(<PairEditor path="a.js" content={"l1\nl2\nl3\nfour\nfive\nsix\n"} live={null} onSelect={onSelect} />);
      act(() => {
        ed().handlers.mousedown!({});
        ed().handlers.selection!({ source: "mouse", selection: sel(4, 1, 4, 3) });
        ed().handlers.selection!({ source: "mouse", selection: sel(4, 1, 6, 1) });
        vi.advanceTimersByTime(SELECTION_SETTLE_MS * 2);
      });
      expect(onSelect).not.toHaveBeenCalled();
      act(() => {
        window.dispatchEvent(new MouseEvent("mouseup"));
        vi.advanceTimersByTime(SELECTION_SETTLE_MS);
      });
      expect(onSelect).toHaveBeenCalledWith({ startLine: 4, endLine: 5, text: "four\nfive\n" });
      act(() => {
        ed().handlers.selection!({ source: "modelChange", selection: sel(1, 1, 1, 3) });
        ed().handlers.selection!({ source: "mouse", selection: sel(2, 2, 2, 2) });
        window.dispatchEvent(new MouseEvent("mouseup"));
        vi.advanceTimersByTime(SELECTION_SETTLE_MS);
      });
      expect(onSelect).toHaveBeenCalledTimes(1);
      act(() => {
        ed().handlers.selection!({ source: "keyboard", selection: sel(6, 1, 6, 4) });
        vi.advanceTimersByTime(SELECTION_SETTLE_MS);
      });
      expect(onSelect).toHaveBeenLastCalledWith({ startLine: 6, endLine: 6, text: "six" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a fresh click right after a drag keeps that drag's selection; a double or triple click does not", () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      render(<PairEditor path="a.js" content={"one\ntwo\nthree\n"} live={null} onSelect={onSelect} />);
      act(() => {
        ed().handlers.mousedown!({ event: { detail: 1 } });
        ed().handlers.selection!({ source: "mouse", selection: sel(1, 1, 2, 1) });
        window.dispatchEvent(new MouseEvent("mouseup"));
        // A new drag starts at once: the first selection is kept.
        ed().handlers.mousedown!({ event: { detail: 1 } });
      });
      expect(onSelect).toHaveBeenCalledWith({ startLine: 1, endLine: 1, text: "one\n" });
      act(() => {
        ed().handlers.selection!({ source: "mouse", selection: sel(3, 1, 3, 4) });
        window.dispatchEvent(new MouseEvent("mouseup"));
        // The second click of a double click: the word it selects replaces nothing yet.
        ed().handlers.mousedown!({ event: { detail: 2 } });
        ed().handlers.selection!({ source: "mouse", selection: sel(3, 1, 3, 6) });
        window.dispatchEvent(new MouseEvent("mouseup"));
        vi.advanceTimersByTime(SELECTION_SETTLE_MS);
      });
      expect(onSelect.mock.calls.map((c) => c[0].text)).toEqual(["one\n", "three"]);
      // Monaco may collapse the selection before reporting the mouse down: the drag's selection is kept too.
      act(() => {
        ed().handlers.selection!({ source: "mouse", selection: sel(1, 1, 1, 4) });
        window.dispatchEvent(new MouseEvent("mouseup"));
        ed().handlers.selection!({ source: "mouse", selection: sel(2, 1, 2, 1) });
      });
      expect(onSelect.mock.calls.map((c) => c[0].text)).toEqual(["one\n", "three", "one"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("review #5: a selection is captured when made (text, path, playhead), not when its chip appears", () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      let context = { path: "a.js", agoMs: 4000 };
      const { rerender } = render(<PairEditor path="a.js" content={"one\ntwo\n"} live={null} onSelect={onSelect} selectionContext={() => context} />);
      act(() => ed().select(1, 1, 1, 4));
      // Within the settle window the agent edits, the file switches and the player moves.
      context = { path: "b.js", agoMs: 0 };
      rerender(<PairEditor path="a.js" content={"ONE\ntwo\n"} live={null} onSelect={onSelect} selectionContext={() => context} />);
      act(() => {
        vi.advanceTimersByTime(SELECTION_SETTLE_MS);
      });
      expect(onSelect).toHaveBeenCalledWith({ startLine: 1, endLine: 1, text: "one", path: "a.js", agoMs: 4000 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("review #5: a selection not yet published can be flushed at once (for a send)", () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      const flush: { current: (() => EditorSelection | null) | null } = { current: null };
      render(<PairEditor path="a.js" content={"one\ntwo\n"} live={null} onSelect={onSelect} selectionContext={() => ({ path: "a.js", agoMs: 0 })} flushSelectionRef={flush} />);
      act(() => ed().select(2, 1, 2, 4));
      expect(flush.current?.()).toEqual({ startLine: 2, endLine: 2, text: "two", path: "a.js", agoMs: 0 });
      expect(flush.current?.()).toBeNull();
      act(() => {
        vi.advanceTimersByTime(SELECTION_SETTLE_MS);
      });
      expect(onSelect).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("review #6: a CRLF file shows without phantom lines, offsets translated, selections cut from the raw text", () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      const live = (content: string, caret: number) => ({ path: "w.js", content, caret, highlight: { from: 0, to: 3 } });
      const { rerender } = render(<PairEditor path="w.js" content={"ab\r\ncd\r\n"} live={live("ab\r\ncd\r\n", 6)} onSelect={onSelect} selectionContext={() => ({ path: "w.js", agoMs: 0 })} />);
      expect(ed().model.getValue()).toBe("ab\ncd\n");
      rerender(<PairEditor path="w.js" content={"ab\r\ncdX\r\n"} live={live("ab\r\ncdX\r\n", 7)} onSelect={onSelect} selectionContext={() => ({ path: "w.js", agoMs: 0 })} />);
      expect(ed().model.getValue()).toBe("ab\ncdX\n");
      expect(ed().model.edits.slice(-1)).toEqual([{ text: "X" }]);
      // Caret after "cdX" (raw offset 7) is line 2, column 4; the highlight "ab\r" ends at line 1 column 3.
      expect(ed().decorations.map((d) => d.range)).toEqual([
        { startLineNumber: 2, startColumn: 4, endLineNumber: 2, endColumn: 4 },
        { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 3 },
      ]);
      act(() => {
        ed().select(1, 1, 2, 1);
        vi.advanceTimersByTime(SELECTION_SETTLE_MS);
      });
      expect(onSelect).toHaveBeenCalledWith({ startLine: 1, endLine: 1, text: "ab\r\n", path: "w.js", agoMs: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("round 2 #6: only selections the user makes count; Monaco restoring a tab's selection does not", () => {
    vi.useFakeTimers();
    try {
      const onSelect = vi.fn();
      render(<PairEditor path="a.js" content={"one\ntwo\n"} live={null} onSelect={onSelect} selectionContext={() => ({ path: "a.js", agoMs: 0 })} />);
      act(() => {
        ed().select(1, 1, 1, 4);
        // A tab switch restores a saved selection, and an API call sets one: neither is the user's.
        ed().handlers.selection!({ source: "restoreState", selection: sel(2, 1, 2, 4) });
        ed().handlers.selection!({ source: "api", selection: sel(2, 1, 2, 2) });
        vi.advanceTimersByTime(SELECTION_SETTLE_MS);
      });
      expect(onSelect.mock.calls.map((c) => c[0].text)).toEqual(["one"]);
      act(() => {
        ed().handlers.selection!({ source: "restoreState", selection: sel(1, 1, 2, 1) });
        vi.advanceTimersByTime(SELECTION_SETTLE_MS);
      });
      expect(onSelect).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads its visible lines while mounted", () => {
    const visibleLines: { current: (() => { start: number; end: number } | null) | null } = { current: null };
    const { unmount } = render(<PairEditor path="a.js" content="abc" live={null} visibleLinesRef={visibleLines} />);
    expect(visibleLines.current?.()).toEqual({ start: 2, end: 9 });
    unmount();
    expect(visibleLines.current).toBeNull();
  });

  it("finds the minimal edit between two texts", () => {
    expect(minimalEdit("abc", "abc")).toBeNull();
    expect(minimalEdit("abc", "abXc")).toEqual({ start: 2, end: 2, text: "X" });
    expect(minimalEdit("aaa", "aa")).toEqual({ start: 2, end: 3, text: "" });
    expect(minimalEdit("", "new")).toEqual({ start: 0, end: 0, text: "new" });
  });
});

describe("PairEditor", () => {
  it("shows a placeholder until the agent opens a file, then the content", () => {
    const { rerender } = render(<PairEditor path={null} content="" live={null} />);
    expect(screen.queryByTestId("monaco")).toBeNull();
    rerender(<PairEditor path="a.js" content="abc" live={{ path: "a.js", content: "abc", caret: 3, highlight: { from: 0, to: 1 } }} />);
    expect(screen.getByTestId("monaco").textContent).toBe("abc");
    expect(screen.getByTestId("pp-editor").getAttribute("data-length")).toBe("3");
    expect(screen.getByTestId("pp-editor-text").textContent).toBe("abc");
  });
});

describe("Transcript and terminal", () => {
  it("labels who said what", () => {
    render(
      <Transcript
        entries={[
          { id: 1, role: "navigator", text: "Build it", ts: 1 },
          { id: 2, role: "agent", text: "On it.", ts: 2 },
          { id: 3, role: "tool", text: "✎ typing a.js", ts: 3 },
        ]}
      />,
    );
    const entries = screen.getAllByTestId("pp-entry");
    expect(entries.map((e) => e.getAttribute("data-role"))).toEqual(["navigator", "agent", "tool"]);
    expect(entries[0]!.textContent).toBe("You: Build it");
  });

  it("shows a warning as a chip with an icon (a refused command, files a command changed)", () => {
    render(<Transcript entries={[{ id: 1, role: "warning", text: "The command changed files: a.js", ts: 1 }]} />);
    const chip = screen.getByTestId("pp-warning");
    expect(chip.textContent).toBe("The command changed files: a.js");
    expect(chip.querySelector("svg")).not.toBeNull();
  });

  it("prints each command, its output and its exit code", () => {
    render(
      <TerminalPanel
        runs={[
          { id: "t1", command: "node f.js", output: "FizzBuzz\n", code: 0, done: true, timedOut: false, killed: false },
          { id: "t2", command: "sleep 9", output: "", code: null, done: true, timedOut: true, killed: true },
          { id: "t3", command: "ls", output: "", code: null, done: false, timedOut: false, killed: false },
        ]}
      />,
    );
    expect(screen.getByTestId("pp-terminal").textContent).toBe("$ node f.js\nFizzBuzz\n[exit 0]\n$ sleep 9\n[exit ?] (timed out) (killed)\n$ ls\n");
  });

  it("says where commands will show when there are none", () => {
    render(<TerminalPanel runs={[]} />);
    expect(screen.getByTestId("pp-terminal").textContent).toMatch(/Commands the agent runs/);
  });
});

describe("StartScreen, ModelSelect and AskBox", () => {
  it("starts with Cmd/Ctrl+Enter or Start, and reports a model error", () => {
    const onStart = vi.fn();
    render(<StartScreen workspace="/w" models={[]} model="claude-opus-5.5" modelsError="no CLI" task="x" onTask={vi.fn()} onModel={vi.fn()} onStart={onStart} />);
    fireEvent.keyDown(screen.getByTestId("pp-task"), { key: "Enter", metaKey: true });
    fireEvent.click(screen.getByTestId("pp-start"));
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId("pp-models-error").textContent).toContain("no CLI");
    expect((screen.getByTestId("pp-model") as HTMLSelectElement).value).toBe("claude-opus-5.5");
  });

  it("keeps a model that is not in the list selectable", () => {
    render(<ModelSelect testId="m" models={["a"]} value="b" onChange={vi.fn()} />);
    expect([...screen.getByTestId("m").querySelectorAll("option")].map((o) => o.textContent)).toEqual(["b", "a"]);
  });

  it("shows selection chips, each removable", () => {
    const onRemoveChip = vi.fn();
    render(<AskBox value="" waiting={false} chips={[{ id: 1, label: "a.js:4–5" }, { id: 2, label: "b.js:6 (0:30 ago)" }]} onRemoveChip={onRemoveChip} onChange={vi.fn()} onSubmit={vi.fn()} />);
    expect(screen.getAllByTestId("pp-chip").map((c) => c.getAttribute("data-label"))).toEqual(["a.js:4–5", "b.js:6 (0:30 ago)"]);
    fireEvent.click(screen.getAllByTestId("pp-chip-remove")[1]!);
    expect(onRemoveChip).toHaveBeenCalledWith(2);
  });

  it("submits on Enter, hinting an answer while the agent waits", () => {
    const onSubmit = vi.fn();
    render(<AskBox value="yes" waiting onChange={vi.fn()} onSubmit={onSubmit} />);
    fireEvent.keyDown(screen.getByTestId("pp-ask"), { key: "Enter" });
    fireEvent.keyDown(screen.getByTestId("pp-ask"), { key: "a" });
    expect(onSubmit).toHaveBeenCalledWith("yes");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("pp-ask").getAttribute("placeholder")).toMatch(/answer/);
  });
});
