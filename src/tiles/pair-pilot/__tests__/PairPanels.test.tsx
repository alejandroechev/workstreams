import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AskBox, FileList, ModelSelect, PairEditor, StartScreen, TerminalPanel, TopBar, Transcript, type TopBarProps } from "../PairPanels";
import type { PairSnapshot } from "../../../domain/pair-pilot/controller";

vi.mock("@monaco-editor/react", () => ({
  default: ({ value, path }: { value: string; path: string }) => <div data-testid="monaco" data-path={path}>{value}</div>,
}));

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
  ...over,
});

function topBar(over: Partial<TopBarProps> = {}) {
  const p: TopBarProps = {
    snapshot: snapshot(),
    models: ["claude-opus-5.5", "gpt-6.2-sol"],
    voices: ["Samantha", "Daniel"],
    voice: "Daniel",
    rate: 1.2,
    narrow: false,
    canOpenExplorer: true,
    onSpeed: vi.fn(),
    onInstant: vi.fn(),
    onMute: vi.fn(),
    onVoice: vi.fn(),
    onRate: vi.fn(),
    onModel: vi.fn(),
    onOpenExplorer: vi.fn(),
    onToggleTranscript: vi.fn(),
    ...over,
  };
  render(<TopBar {...p} />);
  return p;
}

describe("TopBar", () => {
  it("shows the status and wires every control", () => {
    const p = topBar();
    expect(screen.getByTestId("pp-status").textContent).toBe("Typing");
    fireEvent.change(screen.getByTestId("pp-speed"), { target: { value: "40" } });
    expect(p.onSpeed).toHaveBeenCalledWith(40);
    fireEvent.click(screen.getByTestId("pp-instant"));
    expect(p.onInstant).toHaveBeenCalledWith(true);
    fireEvent.click(screen.getByTestId("pp-mute"));
    expect(p.onMute).toHaveBeenCalledWith(true);
    fireEvent.change(screen.getByTestId("pp-voice"), { target: { value: "Samantha" } });
    expect(p.onVoice).toHaveBeenCalledWith("Samantha");
    const rate = screen.getByTestId("pp-rate") as HTMLInputElement;
    expect([rate.min, rate.max]).toEqual(["0.7", "1.6"]);
    fireEvent.change(rate, { target: { value: "0.9" } });
    expect(p.onRate).toHaveBeenCalledWith(0.9);
    fireEvent.change(screen.getByTestId("pp-model-bar"), { target: { value: "gpt-6.2-sol" } });
    expect(p.onModel).toHaveBeenCalledWith("gpt-6.2-sol");
    fireEvent.click(screen.getByTestId("pp-open-explorer"));
    expect(p.onOpenExplorer).toHaveBeenCalled();
    expect(screen.queryByTestId("pp-transcript-toggle")).toBeNull();
  });

  it("has no Pause, Resume or Stop button: typing in the ask box is the only control", () => {
    topBar({ snapshot: snapshot({ paused: true }) });
    expect(screen.queryByTestId("pp-pause")).toBeNull();
    expect(screen.queryByTestId("pp-stop")).toBeNull();
    expect(screen.getByTestId("pp-top-bar").textContent).not.toMatch(/\b(Pause|Resume|Stop)\b/);
  });

  it("offers the transcript drawer when narrow, and shows Paused", () => {
    const p = topBar({ narrow: true, snapshot: snapshot({ paused: true, settings: { speed: 0, muted: true } }), voices: [] });
    expect(screen.getByTestId("pp-status").textContent).toBe("Paused");
    expect(screen.getByTestId("pp-mute").textContent).toContain("Muted");
    expect((screen.getByTestId("pp-speed") as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByTestId("pp-voice").textContent).toBe("Default voice");
    fireEvent.click(screen.getByTestId("pp-transcript-toggle"));
    expect(p.onToggleTranscript).toHaveBeenCalled();
  });
});

describe("FileList", () => {
  it("marks typing and unfinished files and opens a file", () => {
    const onOpen = vi.fn();
    const onFollow = vi.fn();
    render(<FileList files={["a.js"]} editing="new.js" unfinished={["a.js"]} shown="a.js" follow onOpen={onOpen} onFollow={onFollow} />);
    const items = screen.getAllByTestId("pp-file");
    expect(items.map((i) => [i.getAttribute("data-path"), i.getAttribute("data-marker")])).toEqual([
      ["a.js", "unfinished"],
      ["new.js", "typing"],
    ]);
    expect(items[1]!.textContent).toContain("typing");
    fireEvent.click(items[1]!);
    expect(onOpen).toHaveBeenCalledWith("new.js");
    fireEvent.click(screen.getByTestId("pp-follow"));
    expect(onFollow).toHaveBeenCalledWith(false);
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
  it("labels who said what and shows the live caption", () => {
    render(
      <Transcript
        entries={[
          { id: 1, role: "navigator", text: "Build it", ts: 1 },
          { id: 2, role: "agent", text: "On it.", ts: 2 },
          { id: 3, role: "tool", text: "✎ typing a.js", ts: 3 },
        ]}
        caption="On it."
      />,
    );
    const entries = screen.getAllByTestId("pp-entry");
    expect(entries.map((e) => e.getAttribute("data-role"))).toEqual(["navigator", "agent", "tool"]);
    expect(entries[0]!.textContent).toBe("You: Build it");
    expect(screen.getByTestId("pp-caption-text").textContent).toBe("On it.");
  });

  it("shows a warning as a chip with an icon (a refused command, files a command changed)", () => {
    render(<Transcript entries={[{ id: 1, role: "warning", text: "The command changed files: a.js", ts: 1 }]} caption={null} />);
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

  it("submits on Enter and shows the agent's question", () => {
    const onSubmit = vi.fn();
    render(<AskBox value="yes" waiting="Add a runner?" onChange={vi.fn()} onSubmit={onSubmit} />);
    fireEvent.keyDown(screen.getByTestId("pp-ask"), { key: "Enter" });
    fireEvent.keyDown(screen.getByTestId("pp-ask"), { key: "a" });
    expect(onSubmit).toHaveBeenCalledWith("yes");
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("pp-question").textContent).toBe("Add a runner?");
  });
});
