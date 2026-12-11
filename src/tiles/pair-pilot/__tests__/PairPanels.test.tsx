import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AskBox, FileTabs, ModelSelect, Pane, PairEditor, Rail, SELECTION_SETTLE_MS, SettingsPane, StartScreen, TerminalPanel, ToolsPane, Transcript, minimalEdit } from "../PairPanels";
import type { PairSnapshot } from "../../../domain/pair-pilot/controller";

/** A fake Monaco editor: enough model and editor for PairEditor's edits, caret and selections. */
class FakeModel {
  constructor(public value: string) {}
  edits: Array<{ text: string }> = [];
  getValue() {
    return this.value;
  }
  setValue(v: string) {
    this.value = v;
  }
  getPositionAt(offset: number) {
    const before = this.value.slice(0, offset).split("\n");
    return { lineNumber: before.length, column: before[before.length - 1]!.length + 1 };
  }
  offsetAt(line: number, column: number) {
    const lines = this.value.split("\n");
    let o = 0;
    for (let i = 0; i < line - 1; i++) o += lines[i]!.length + 1;
    return o + column - 1;
  }
  getValueInRange(r: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }) {
    return this.value.slice(this.offsetAt(r.startLineNumber, r.startColumn), this.offsetAt(r.endLineNumber, r.endColumn));
  }
  applyEdits(edits: Array<{ range: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number }; text: string }>) {
    for (const e of edits) {
      this.edits.push({ text: e.text });
      const a = this.offsetAt(e.range.startLineNumber, e.range.startColumn);
      const b = this.offsetAt(e.range.endLineNumber, e.range.endColumn);
      this.value = this.value.slice(0, a) + e.text + this.value.slice(b);
    }
  }
}
const fake = vi.hoisted(() => ({ editor: null as null | Record<string, unknown> }));
vi.mock("@monaco-editor/react", async () => {
  const { useEffect } = await import("react");
  class Range {
    constructor(
      public startLineNumber: number,
      public startColumn: number,
      public endLineNumber: number,
      public endColumn: number,
    ) {}
  }
  function FakeMonaco({ defaultValue, path, onMount }: { defaultValue: string; path: string; onMount?: (e: unknown, m: unknown) => void }) {
      useEffect(() => {
        const model = new FakeModel("");
        const handlers: Record<string, (e: unknown) => void> = {};
        const editor = {
          model,
          handlers,
          scrollTop: 0,
          visible: null as null | { top: number; height: number },
          options: {} as Record<string, unknown>,
          getModel: () => model,
          deltaDecorations: (_old: string[], next: unknown[]) => next.map((_, i) => `d${i}`),
          revealPositionInCenterIfOutsideViewport: () => {},
          getScrolledVisiblePosition: () => editor.visible,
          getLayoutInfo: () => ({ height: 300 }),
          getScrollTop: () => editor.scrollTop,
          setScrollTop: (v: number) => (editor.scrollTop = v),
          updateOptions: (o: Record<string, unknown>) => Object.assign(editor.options, o),
          onMouseDown: (fn: (e: unknown) => void) => ((handlers.mousedown = fn), { dispose: () => delete handlers.mousedown }),
          onDidChangeCursorSelection: (fn: (e: unknown) => void) => ((handlers.selection = fn), { dispose: () => delete handlers.selection }),
        };
        fake.editor = editor;
        onMount?.(editor, { Range });
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, []);
      return (
        <div data-testid="monaco" data-path={path}>
          {defaultValue}
        </div>
      );
  }
  return { default: FakeMonaco };
});

afterEach(cleanup);

const snapshot = (over: Partial<PairSnapshot> = {}): PairSnapshot => ({
  status: "typing",
  paused: false,
  turnActive: true,
  stopping: false,
  started: true,
  model: "claude-opus-5.5",
  sessionId: "s",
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
  playback: { behind: false, behindMs: 0, position: 0, live: 0, speed: 1, direction: 1, markers: [] },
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
    expect((screen.getByTestId("pp-base-speed") as HTMLInputElement).value).toBe("5");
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
  type FakeEditor = { model: FakeModel; handlers: Record<string, (e: unknown) => void>; scrollTop: number; visible: { top: number; height: number } | null; options: Record<string, unknown> };
  const ed = () => fake.editor as unknown as FakeEditor;
  const sel = (sl: number, sc: number, el: number, ec: number) => ({ startLineNumber: sl, startColumn: sc, endLineNumber: el, endColumn: ec, isEmpty: () => sl === el && sc === ec });

  it("applies the agent's typing as one minimal edit, so a selection survives it", () => {
    const { rerender } = render(<PairEditor path="a.js" content="abc" live={null} />);
    expect(ed().model.getValue()).toBe("abc");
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
