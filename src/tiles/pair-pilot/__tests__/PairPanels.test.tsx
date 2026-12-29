import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { fakeMonaco, type FakeEditor } from "./fake-monaco";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ASK_MAX_LINES, ASK_MIN_LINES, AskBox, type EditorSelection, ModelSelect, Pane, PairEditor, Rail, SELECTION_SETTLE_MS, SettingsPane, StartScreen, TerminalPanel, ToolsPane, Transcript, minimalEdit } from "../PairPanels";
import type { PairSnapshot } from "../../../domain/pair-pilot/controller";
import type { LineChange } from "../../../domain/pair-pilot/diff";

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
  playback: { behind: false, behindMs: 0, position: 0, live: 0, speed: 1, markers: [], pending: null, chapters: [], chapter: null },
  view: { doc: null, subtitle: null, command: null, stage: null, tool: null, focus: null, point: null },
  toolCalls: [],
  thinking: null,
  wheel: { state: "agent", files: {}, saving: false, savedAt: null, error: null, finishing: false, conflicts: [] },
  boards: [],
  boardDrafts: {},
  boardNotice: null,
  docBoard: null,
  review: null,
  ...over,
});

describe("Rail and panes", () => {
  it("has Changes, Files, Boards, Chat, Tools, Settings and Shortcuts icons, in that order, and marks the open one", () => {
    const onToggle = vi.fn();
    render(<Rail open="tools" onToggle={onToggle} />);
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("data-testid"))).toEqual(["pp-rail-changes", "pp-rail-files", "pp-rail-boards", "pp-rail-chat", "pp-rail-tools", "pp-rail-settings", "pp-rail-shortcuts"]);
    expect(screen.getByTestId("pp-rail-boards").getAttribute("aria-label")).toBe("Boards");
    expect(["changes", "files", "chat", "tools", "settings"].map((id) => screen.getByTestId(`pp-rail-${id}`).getAttribute("aria-pressed"))).toEqual(["false", "false", "false", "true", "false"]);
    expect(screen.getByTestId("pp-rail-files").getAttribute("aria-label")).toBe("Files");
    expect(screen.getByTestId("pp-rail-chat").querySelector("svg")).not.toBeNull();
    fireEvent.click(screen.getByTestId("pp-rail-settings"));
    expect(onToggle).toHaveBeenCalledWith("settings");
  });

  it("a pane sits in the row, or overlays the editor in a narrow tile", () => {
    const { rerender } = render(<Pane id="chat" overlay={false}>body</Pane>);
    const pane = () => screen.getByTestId("pp-pane");
    expect([pane().getAttribute("data-pane"), pane().getAttribute("data-overlay"), pane().style.position]).toEqual(["chat", "false", ""]);
    expect(pane().textContent).toContain("Chat");
    rerender(<Pane id="files" overlay={false}>body</Pane>);
    expect(pane().textContent).toContain("Files");
    rerender(<Pane id="tools" overlay>body</Pane>);
    expect([pane().getAttribute("data-overlay"), pane().style.position]).toEqual(["true", "absolute"]);
  });

  const settingsProps = (over: Partial<Parameters<typeof SettingsPane>[0]> = {}) => ({
    snapshot: snapshot(),
    models: ["claude-opus-5.5", "gpt-6.2-sol"],
    voices: [
      { id: "ava", name: "Ava (Premium)", lang: "en-US" },
      { id: "zoe", name: "Zoe (Enhanced)", lang: "en-US" },
      { id: "samantha", name: "Samantha", lang: "en-US" },
      { id: "amelie", name: "Amélie", lang: "fr-CA" },
    ],
    voice: "zoe",
    rate: 1.2,
    engine: "native" as const,
    onSpeed: vi.fn(),
    onMute: vi.fn(),
    onVoice: vi.fn(),
    onRate: vi.fn(),
    captionSize: 15,
    onCaptionSize: vi.fn(),
    onModel: vi.fn(),
    onPauseMs: vi.fn(),
    onChangePauseMs: vi.fn(),
    onCommandTimeoutMs: vi.fn(),
    onNarrateFirst: vi.fn(),
    onLabPlay: vi.fn(),
    onLabStop: vi.fn(),
    labPlaying: null,
    ...over,
  });

  it("Settings sets the agent strip's text size, 11 to 28 px", () => {
    const p = settingsProps();
    render(<SettingsPane {...p} />);
    const size = screen.getByTestId("pp-caption-size") as HTMLInputElement;
    expect([size.min, size.max, size.value]).toEqual(["11", "28", "15"]);
    expect(screen.getByTestId("pp-caption-size-value").textContent).toBe("15");
    fireEvent.change(size, { target: { value: "20" } });
    expect(p.onCaptionSize).toHaveBeenCalledWith(20);
  });

  it("Settings has voice, speech rate, mute, base typing speed and model", () => {
    const p = settingsProps();
    render(<SettingsPane {...p} />);
    fireEvent.change(screen.getByTestId("pp-voice"), { target: { value: "samantha" } });
    expect(p.onVoice).toHaveBeenCalledWith("samantha");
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
    render(<SettingsPane {...settingsProps({ snapshot: snapshot({ settings: { speed: 0, muted: true } }), models: [], voices: [], voice: null, rate: 1, engine: "webview" })} />);
    expect(screen.getByTestId("pp-voice-engine").textContent).toBe("(browser voices)");
    expect(screen.getByTestId("pp-mute").textContent).toContain("Muted");
    expect(screen.getByTestId("pp-voice").textContent).toBe("Default voice");
    // v1's Instant (0) shows as the fastest base speed.
    expect((screen.getByTestId("pp-base-speed") as HTMLInputElement).value).toBe("80");
  });

  it("Settings sets the pauses between edits and between changes (0–10 s each) and narrating before typing (ADR 054)", () => {
    const p = settingsProps({ snapshot: snapshot({ settings: { speed: 30, muted: false, pauseMs: 1200, changePauseMs: 800, narrateFirst: true } }) });
    render(<SettingsPane {...p} />);
    expect(screen.getByTestId("pp-pause-value").textContent).toBe("1.2");
    const pause = screen.getByTestId("pp-pause") as HTMLInputElement;
    expect([pause.min, pause.max]).toEqual(["0", "10000"]);
    fireEvent.change(pause, { target: { value: "7500" } });
    expect(p.onPauseMs).toHaveBeenCalledWith(7500);
    expect(screen.getByTestId("pp-change-pause-value").textContent).toBe("0.8");
    const change = screen.getByTestId("pp-change-pause") as HTMLInputElement;
    expect([change.min, change.max]).toEqual(["0", "10000"]);
    fireEvent.change(change, { target: { value: "3000" } });
    expect(p.onChangePauseMs).toHaveBeenCalledWith(3000);
    // The command time limit, in seconds (user-requested): 2 min by default.
    expect(screen.getByTestId("pp-command-timeout-value").textContent).toBe("2:00");
    const limit = screen.getByTestId("pp-command-timeout") as HTMLInputElement;
    expect([limit.min, limit.max, limit.value]).toEqual(["10", "1800", "120"]);
    fireEvent.change(limit, { target: { value: "600" } });
    expect(p.onCommandTimeoutMs).toHaveBeenCalledWith(600_000);
    const narrate = screen.getByTestId("pp-narrate-first") as HTMLInputElement;
    expect(narrate.checked).toBe(true);
    fireEvent.click(narrate);
    expect(p.onNarrateFirst).toHaveBeenCalledWith(false);
    expect(screen.getByTestId("pp-voice-engine").textContent).toBe("(macOS voices)");
  });

  it("the voice lab plays the same sentence in each voice, labelled by quality, and stops", () => {
    const p = settingsProps({ labPlaying: "ava" });
    render(<SettingsPane {...p} />);
    const rows = screen.getAllByTestId("pp-lab-voice");
    expect(rows.map((r) => [r.getAttribute("data-voice"), r.getAttribute("data-quality")])).toEqual([
      ["ava", "premium"],
      ["zoe", "enhanced"],
      ["samantha", "default"],
    ]);
    expect(rows[0]!.textContent).toContain("Premium");
    fireEvent.change(screen.getByTestId("pp-lab-text"), { target: { value: "Hello there." } });
    fireEvent.change(screen.getByTestId("pp-lab-rate"), { target: { value: "1.3" } });
    fireEvent.click(screen.getAllByTestId("pp-lab-play")[1]!);
    expect(p.onLabPlay).toHaveBeenCalledWith("zoe", "Hello there.", 1.3);
    fireEvent.click(screen.getByTestId("pp-lab-stop"));
    expect(p.onLabStop).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("pp-lab-english"));
    expect(screen.getAllByTestId("pp-lab-voice")).toHaveLength(4);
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

  it("scrolls the agent's caret clear of the card in the middle: above it, or below when there's no room above", () => {
    const live = (content: string) => ({ path: "a.js", content, caret: content.length, highlight: null });
    const { rerender } = render(<PairEditor path="a.js" content="ab" live={live("ab")} obscuredBand={{ top: 120, bottom: 180 }} />);
    ed().scrollTop = 0;
    ed().visible = { top: 140, height: 18 };
    rerender(<PairEditor path="a.js" content="abc" live={live("abc")} obscuredBand={{ top: 120, bottom: 180 }} />);
    // Moved up so its line ends 8 px above the card: 140 − (120 − 18 − 8).
    expect(ed().scrollTop).toBe(46);
    // Clear of it already: nothing moves.
    ed().visible = { top: 40, height: 18 };
    rerender(<PairEditor path="a.js" content="abcd" live={live("abcd")} obscuredBand={{ top: 120, bottom: 180 }} />);
    expect(ed().scrollTop).toBe(46);
    // A card at the very top: below it instead.
    ed().scrollTop = 100;
    ed().visible = { top: 10, height: 18 };
    rerender(<PairEditor path="a.js" content="abcde" live={live("abcde")} obscuredBand={{ top: 0, bottom: 60 }} />);
    expect(ed().scrollTop).toBe(100 + 10 - 68);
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
      const caretAndHighlight = [...ed().collections.values()].find((c) => c.some((d) => d.options?.beforeContentClassName === "pp-agent-caret"))!;
      expect(caretAndHighlight.map((d) => d.range)).toEqual([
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

  it("a growing text box (ADR 054): chips on their own row above it, mic and Send on the right", () => {
    const onSubmit = vi.fn();
    const onChange = vi.fn();
    render(<AskBox value="why?" waiting={false} chips={[{ id: 1, label: "a.js:4–5" }]} onChange={onChange} onSubmit={onSubmit} />);
    const ask = screen.getByTestId("pp-ask");
    expect(ask.tagName).toBe("TEXTAREA");
    expect(ask.getAttribute("rows")).toBe(String(ASK_MIN_LINES));
    // The chips' row comes before the text box, not beside it.
    const box = screen.getByTestId("pp-ask-box");
    expect(box.firstElementChild).toBe(screen.getByTestId("pp-chips"));
    // Shift+Enter is a new line (the browser's own); Enter sends.
    fireEvent.keyDown(ask, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("pp-send"));
    expect(onSubmit).toHaveBeenCalledWith("why?");
  });

  it("grows from 3 to 8 lines with its content", () => {
    const { rerender } = render(<AskBox value="" waiting={false} onChange={vi.fn()} onSubmit={vi.fn()} />);
    const ask = screen.getByTestId("pp-ask") as HTMLTextAreaElement;
    Object.defineProperty(ask, "scrollHeight", { configurable: true, get: () => 20 });
    rerender(<AskBox value="a" waiting={false} onChange={vi.fn()} onSubmit={vi.fn()} />);
    expect(ask.style.height).toBe(`${ASK_MIN_LINES * 18 + 10}px`);
    Object.defineProperty(ask, "scrollHeight", { configurable: true, get: () => 5000 });
    rerender(<AskBox value={"a\n".repeat(40)} waiting={false} onChange={vi.fn()} onSubmit={vi.fn()} />);
    expect(ask.style.height).toBe(`${ASK_MAX_LINES * 18 + 10}px`);
  });

  it("has no in-app dictation: an external dictation tool types into the box like a keyboard (it still pauses)", () => {
    const onChange = vi.fn();
    (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition = class {};
    try {
      render(<AskBox value="" waiting={false} onChange={onChange} onSubmit={vi.fn()} />);
      expect(screen.queryByTestId("pp-mic")).toBeNull();
      expect(screen.queryByTestId("pp-dictation-hint")).toBeNull();
      expect(screen.queryByLabelText("Dictate")).toBeNull();
      fireEvent.change(screen.getByTestId("pp-ask"), { target: { value: "why fifteen" } });
      expect(onChange).toHaveBeenCalledWith("why fifteen");
    } finally {
      delete (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition;
    }
  });
});

describe("PairEditor change marks (ADR 054)", () => {
  const ed = () => fakeMonaco.editor as FakeEditor;
  const marksOf = () => [...ed().collections.values()].find((c) => c.some((d) => String(d.options?.linesDecorationsClassName ?? d.options?.glyphMarginClassName ?? "").includes("pp-mark"))) ?? [];
  const changes: LineChange[] = [
    { kind: "added", startLine: 2, endLine: 3, removed: [] },
    { kind: "modified", startLine: 5, endLine: 5, removed: ["old five"] },
    { kind: "deleted", startLine: 7, endLine: 6, removed: ["gone a", "gone b"] },
  ];
  const content = "1\n2\n3\n4\n5\n6\n7\n8\n";

  it("marks added and modified lines in the gutter, tints them, rules them, and marks a deletion with its text on hover", () => {
    render(<PairEditor path="a.js" content={content} live={null} changes={changes} />);
    const marks = marksOf();
    expect(marks.map((d) => [d.range.startLineNumber, d.range.endLineNumber, d.options?.linesDecorationsClassName ?? d.options?.glyphMarginClassName])).toEqual([
      [2, 3, "pp-mark pp-mark-added"],
      [5, 5, "pp-mark pp-mark-modified"],
      [7, 7, "pp-mark-deleted"],
    ]);
    expect(marks[0]!.options).toMatchObject({ className: "pp-tint-added", overviewRuler: { color: "#a6e3a1" } });
    expect((marks[2]!.options!.glyphMarginHoverMessage as { value: string }).value).toContain("gone a\ngone b");
    expect((marks[1]!.options!.glyphMarginHoverMessage as { value: string }).value).toContain("old five");
    expect(ed().options.glyphMargin).toBe(true);
    expect(ed().zones).toHaveLength(0);
  });

  it("the inline diff shows removed lines struck through, between the current ones; Off shows nothing", () => {
    const { rerender } = render(<PairEditor path="a.js" content={content} live={null} changes={changes} markMode="inline" />);
    expect(ed().zones.map((z) => [z.afterLineNumber, z.heightInLines, z.domNode.textContent])).toEqual([
      [4, 1, "old five"],
      [6, 2, "gone agone b"],
    ]);
    rerender(<PairEditor path="a.js" content={content} live={null} changes={changes} markMode="off" />);
    expect(ed().zones).toHaveLength(0);
    expect(marksOf()).toHaveLength(0);
    expect(ed().options.glyphMargin).toBe(false);
  });

  it("keeps the marks while the agent types (Monaco moves them), and redraws them when they are recomputed", () => {
    const { rerender } = render(<PairEditor path="a.js" content={content} live={null} changes={changes} />);
    const before = ed().seq;
    rerender(<PairEditor path="a.js" content={`${content}9\n`} live={null} changes={changes} />);
    // Same changes: the marks collection was not replaced.
    expect(marksOf()).toHaveLength(3);
    const ids = [...ed().collections.keys()];
    rerender(<PairEditor path="a.js" content={`${content}9\n`} live={null} changes={[changes[0]!]} />);
    expect(marksOf()).toHaveLength(1);
    expect([...ed().collections.keys()]).toEqual(ids);
    expect(ed().seq).toBeGreaterThanOrEqual(before);
  });

  it("keeps bringing an off-screen outline into view for a moment (the editor may not have its content or layout yet)", async () => {
    vi.useFakeTimers();
    try {
      const long = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
      render(<PairEditor path="a.js" content={long} live={null} outline={{ startLine: 20, endLine: 22 }} />);
      const first = ed().revealed.filter((r) => r.start === 20).length;
      await vi.advanceTimersByTimeAsync(400);
      expect(ed().revealed.filter((r) => r.start === 20).length).toBeGreaterThan(first);
      // Bounded: it stops retrying.
      await vi.advanceTimersByTimeAsync(5000);
      const settled = ed().revealed.length;
      await vi.advanceTimersByTimeAsync(2000);
      expect(ed().revealed.length).toBe(settled);
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-reveals the outlined lines when the content changes under them and they are off screen (no extra move when visible)", () => {
    const long = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
    const { rerender } = render(<PairEditor path="a.js" content={long} live={null} outline={{ startLine: 20, endLine: 22 }} />);
    ed().revealed.length = 0;
    rerender(<PairEditor path="a.js" content={`${long}more\n`} live={null} outline={{ startLine: 20, endLine: 22 }} />);
    expect(ed().revealed).toContainEqual({ start: 20, end: 22 });
    rerender(<PairEditor path="a.js" content={long} live={null} outline={{ startLine: 4, endLine: 6 }} />);
    ed().revealed.length = 0;
    rerender(<PairEditor path="a.js" content={`${long}x\n`} live={null} outline={{ startLine: 4, endLine: 6 }} />);
    expect(ed().revealed).toEqual([]);
  });

  it("outlines an edit's target as one box (top on its first line, bottom on its last) and moves the camera to it", () => {
    const { rerender } = render(<PairEditor path="a.js" content={content} live={null} outline={{ startLine: 4, endLine: 6 }} />);
    const all = () => [...ed().collections.values()].flat();
    const box = () =>
      all()
        .filter((d) => String(d.options?.className ?? "").includes("pp-target-outline"))
        .map((d) => [d.range.startLineNumber, d.options?.className]);
    expect(box()).toEqual([
      [4, "pp-target-outline pp-target-first"],
      [5, "pp-target-outline"],
      [6, "pp-target-outline pp-target-last"],
    ]);
    expect(ed().revealed).toContainEqual({ start: 4, end: 6 });
    rerender(<PairEditor path="a.js" content={content} live={null} outline={{ startLine: 2, endLine: 2 }} />);
    expect(box()).toEqual([[2, "pp-target-outline pp-target-first pp-target-last"]]);
    rerender(<PairEditor path="a.js" content={content} live={null} outline={null} />);
    expect(box()).toEqual([]);
  });

  it("goes to the next and previous change", () => {
    const nav: { current: ((dir: 1 | -1) => boolean) | null } = { current: null };
    render(<PairEditor path="a.js" content={content} live={null} changes={changes} changeNavRef={nav} />);
    // The visible range starts at line 2 in the fake editor.
    expect(nav.current!(1)).toBe(true);
    expect(ed().revealed.slice(-1)).toEqual([{ start: 2, end: 2 }]);
    expect(nav.current!(1)).toBe(true);
    expect(ed().revealed.slice(-1)).toEqual([{ start: 5, end: 5 }]);
    expect(nav.current!(1)).toBe(true);
    expect(nav.current!(1)).toBe(false);
    expect(nav.current!(-1)).toBe(true);
    expect(ed().revealed.slice(-1)).toEqual([{ start: 5, end: 5 }]);
  });
});

describe("PairEditor: the line being typed (live marks)", () => {
  const ed = () => fakeMonaco.editor as FakeEditor;
  const typingMarks = () => [...ed().collections.values()].flat().filter((d) => d.options?.linesDecorationsClassName === "pp-mark pp-mark-typing");

  it("marks the agent's line with a pulsing bar, apart from the change marks, until it saves; none when Off", () => {
    const content = "a\nb\nc\n";
    const { rerender } = render(<PairEditor path="a.js" content={content} live={null} changes={[]} typingLine={2} />);
    expect(typingMarks().map((d) => d.range.startLineNumber)).toEqual([2]);
    rerender(<PairEditor path="a.js" content={content} live={null} changes={[]} typingLine={3} />);
    expect(typingMarks().map((d) => d.range.startLineNumber)).toEqual([3]);
    rerender(<PairEditor path="a.js" content={content} live={null} changes={[]} typingLine={null} />);
    expect(typingMarks()).toEqual([]);
    rerender(<PairEditor path="a.js" content={content} live={null} changes={[]} typingLine={2} markMode="off" />);
    expect(typingMarks()).toEqual([]);
  });
});

describe("PairEditor: Follow scroll", () => {
  const ed = () => fakeMonaco.editor as FakeEditor;
  const live = (content: string) => ({ path: "a.js", content, caret: content.length, highlight: null });
  const text = Array.from({ length: 80 }, (_, i) => `line ${i}`).join("\n");

  it("with auto-scroll off, the agent's typing, the caret clearance and the camera never move the editor", () => {
    const { rerender } = render(<PairEditor path="a.js" content={text} live={live(text)} obscuredBottom={60} autoScroll={false} outline={{ startLine: 40, endLine: 41 }} />);
    ed().scrollTop = 333;
    ed().visible = { top: 290, height: 18 };
    rerender(<PairEditor path="a.js" content={`${text}x`} live={live(`${text}x`)} obscuredBottom={60} autoScroll={false} outline={{ startLine: 50, endLine: 51 }} />);
    expect(ed().revealed).toEqual([]);
    expect(ed().scrollTop).toBe(333);
  });

  it("turning it back on jumps to the agent", () => {
    const { rerender } = render(<PairEditor path="a.js" content={text} live={live(text)} autoScroll={false} />);
    expect(ed().revealed).toEqual([]);
    rerender(<PairEditor path="a.js" content={text} live={live(text)} autoScroll />);
    expect(ed().revealed.slice(-1)).toEqual([{ start: 80, end: 80 }]);
  });

  it("reports scrolling by hand (wheel, scrollbar, navigation keys), never its own reveals", () => {
    const onUserScroll = vi.fn();
    const { rerender } = render(<PairEditor path="a.js" content={text} live={live(text)} autoScroll onUserScroll={onUserScroll} />);
    rerender(<PairEditor path="a.js" content={`${text}y`} live={live(`${text}y`)} autoScroll onUserScroll={onUserScroll} />);
    expect(onUserScroll).not.toHaveBeenCalled();
    fireEvent.wheel(screen.getByTestId("pp-editor"), { deltaY: 120 });
    expect(onUserScroll).toHaveBeenCalledTimes(1);
    act(() => ed().handlers.keydown?.({ browserEvent: { key: "PageDown" } }));
    expect(onUserScroll).toHaveBeenCalledTimes(2);
    act(() => ed().handlers.keydown?.({ browserEvent: { key: "a" } }));
    expect(onUserScroll).toHaveBeenCalledTimes(2);
    const bar = document.createElement("div");
    bar.className = "scrollbar vertical";
    screen.getByTestId("pp-editor").appendChild(bar);
    fireEvent.mouseDown(bar);
    expect(onUserScroll).toHaveBeenCalledTimes(3);
  });
});

describe("PairEditor: your scroll position survives a seek's text change", () => {
  const ed = () => fakeMonaco.editor as FakeEditor;
  it("not following, a text change keeps the held position; following, it does not hold", () => {
    const long = Array.from({ length: 80 }, (_, i) => `l${i}`).join("\n");
    const { rerender } = render(<PairEditor path="a.js" content={long} live={null} autoScroll={false} />);
    ed().scrollTop = 500;
    rerender(<PairEditor path="a.js" content="short" live={null} autoScroll={false} />);
    // (A real editor clamps it here.)
    ed().scrollTop = 0;
    rerender(<PairEditor path="a.js" content={long} live={null} autoScroll={false} />);
    expect(ed().scrollTop).toBe(500);
    rerender(<PairEditor path="a.js" content={`${long}!`} live={null} autoScroll />);
    ed().scrollTop = 10;
    rerender(<PairEditor path="a.js" content={`${long}!!`} live={null} autoScroll />);
    expect(ed().scrollTop).toBe(10);
  });
});

describe("PairEditor while the navigator drives (ADR 055)", () => {
  const ed = () => fakeMonaco.editor as FakeEditor;

  it("is editable, and reports your edits (as LF text), never the text it applies itself", () => {
    const onEdit = vi.fn();
    const { rerender } = render(<PairEditor path="a.js" content={"a\n"} live={null} editable onEdit={onEdit} />);
    expect(ed().options.readOnly).toBe(false);
    expect(screen.getByTestId("pp-editor").getAttribute("data-editable")).toBe("true");
    ed().type("a\nb\n");
    expect(onEdit).toHaveBeenCalledWith("a\nb\n");
    onEdit.mockClear();
    // A text the tile hands it (the save echo, another file) is not an edit of yours.
    rerender(<PairEditor path="a.js" content={"a\nb\nc\n"} live={null} editable onEdit={onEdit} />);
    expect(onEdit).not.toHaveBeenCalled();
    rerender(<PairEditor path="a.js" content={"a\nb\nc\n"} live={null} onEdit={onEdit} />);
    expect(ed().options.readOnly).toBe(true);
    ed().type("x");
    expect(onEdit).not.toHaveBeenCalled();
  });

  it("marks your changes in your colour, their hover saying You", () => {
    render(
      <PairEditor
        path="a.js"
        content={"1\n2\n3\n"}
        live={null}
        changes={[
          { kind: "modified", startLine: 2, endLine: 2, removed: ["two"], author: "navigator" },
          { kind: "deleted", startLine: 3, endLine: 2, removed: ["gone"], author: "navigator" },
          { kind: "added", startLine: 1, endLine: 1, removed: [] },
        ]}
      />,
    );
    const marks = [...ed().collections.values()].find((c) => c.some((d) => String(d.options?.linesDecorationsClassName ?? d.options?.glyphMarginClassName ?? "").includes("pp-mark"))) ?? [];
    expect(marks.map((d) => d.options?.linesDecorationsClassName ?? d.options?.glyphMarginClassName)).toEqual(["pp-mark pp-mark-nav", "pp-mark-deleted pp-mark-deleted-nav", "pp-mark pp-mark-added"]);
    expect(marks[0]!.options).toMatchObject({ className: "pp-tint-nav", overviewRuler: { color: "#94e2d5" } });
    expect((marks[0]!.options!.hoverMessage as { value: string }).value).toContain("You");
    expect((marks[1]!.options!.glyphMarginHoverMessage as { value: string }).value).toMatch(/^You removed 1 line/);
    expect(marks[2]!.options!.hoverMessage).toBeUndefined();
  });
});

describe("AskBox as the hand-back note (ADR 055)", () => {
  it("Enter is a new line; ⌘/Ctrl+Enter hands back with the note; the button says Hand back", () => {
    const onSubmit = vi.fn();
    render(<AskBox value="" waiting={false} mode="note" onChange={vi.fn()} onSubmit={onSubmit} />);
    const ask = screen.getByTestId("pp-ask") as HTMLTextAreaElement;
    expect(ask.placeholder).toBe("Note for the agent (sent when you hand back)…");
    fireEvent.keyDown(ask, { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(ask, { key: "Enter", metaKey: true });
    fireEvent.keyDown(ask, { key: "Enter", ctrlKey: true });
    expect(onSubmit).toHaveBeenCalledTimes(2);
    const send = screen.getByTestId("pp-send") as HTMLButtonElement;
    expect(send.textContent).toBe("Hand back");
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    expect(onSubmit).toHaveBeenCalledTimes(3);
  });
});
