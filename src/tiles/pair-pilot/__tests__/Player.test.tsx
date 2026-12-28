import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AGENT_STRIP_HEIGHT, AgentStrip, PlayerBar, Subtitles, commandChipText } from "../Player";
import type { PairPlayback } from "../../../domain/pair-pilot/controller";
import type { Chapter } from "../../../domain/pair-pilot/timeline";

afterEach(cleanup);

const cmd = { id: "t1", command: "node f.js", output: "", code: 0, done: true, timedOut: false, killed: false };

describe("Subtitles", () => {
  it("shows the agent's sentence in the strip, with a speaker icon, in full with its own scroll (user-requested)", () => {
    render(<AgentStrip><Subtitles subtitle={{ role: "agent", text: "I'm writing it." }} command={null} onCommand={vi.fn()} /></AgentStrip>);
    const strip = screen.getByTestId("pp-agent-strip");
    expect(strip.style.height).toBe(`${AGENT_STRIP_HEIGHT}px`);
    const card = screen.getByTestId("pp-speech-card");
    expect(card.parentElement).toBe(strip);
    expect(card.getAttribute("data-role")).toBe("agent");
    expect(card.querySelector('[data-testid="pp-speech-icon"]')!.getAttribute("data-icon")).toBe("speaking");
    const sub = screen.getByTestId("pp-subtitle");
    expect([sub.getAttribute("data-role"), sub.textContent]).toEqual(["agent", "I'm writing it."]);
    expect(sub.style.color).toBe("rgb(245, 245, 245)");
    expect(sub.style.webkitLineClamp).toBe("");
    expect(sub.style.overflowY).toBe("auto");
    expect(sub.style.fontSize).toBe("15px");
    expect(screen.queryByTestId("pp-chip-command")).toBeNull();
  });

  it("uses the font size from Settings for what is said and asked", () => {
    const { rerender } = render(<Subtitles subtitle={{ role: "agent", text: "Hi." }} fontSize={22} command={null} onCommand={vi.fn()} />);
    expect(screen.getByTestId("pp-subtitle").style.fontSize).toBe("22px");
    rerender(<Subtitles subtitle={{ role: "question", text: "Ok?" }} fontSize={12} command={null} onCommand={vi.fn()} />);
    expect(screen.getByTestId("pp-subtitle").style.fontSize).toBe("12px");
  });

  it("my message shows there too, as You, in blue", () => {
    render(<Subtitles subtitle={{ role: "navigator", text: "why fifteen first?" }} command={null} onCommand={vi.fn()} />);
    const card = screen.getByTestId("pp-speech-card");
    expect(card.getAttribute("data-role")).toBe("navigator");
    expect(card.querySelector('[data-testid="pp-speech-icon"]')!.getAttribute("data-icon")).toBe("you");
    expect(card.textContent).toContain("You");
    expect(screen.getByTestId("pp-subtitle").style.color).toBe("rgb(137, 180, 250)");
  });

  it("hidden: nothing in the middle (my message goes on the Thinking card instead); chips still show", () => {
    render(<Subtitles subtitle={{ role: "navigator", text: "why?" }} hideCenter command={cmd} onCommand={vi.fn()} />);
    expect(screen.queryByTestId("pp-speech-card")).toBeNull();
    expect(screen.getByTestId("pp-chip-command")).toBeTruthy();
  });

  it("highlights the agent's question and colours my message blue", () => {
    const { rerender } = render(<Subtitles subtitle={{ role: "question", text: "Add a runner?" }} command={null} onCommand={vi.fn()} />);
    expect(screen.getByTestId("pp-question-card").style.border).toContain("solid");
    rerender(<Subtitles subtitle={{ role: "navigator", text: "why?" }} command={null} onCommand={vi.fn()} />);
    expect(screen.getByTestId("pp-subtitle").style.color).toBe("rgb(137, 180, 250)");
  });

  it("shows a command as a chip that opens the Tools pane", () => {
    const onCommand = vi.fn();
    render(<Subtitles subtitle={null} command={cmd} onCommand={onCommand} />);
    expect(screen.queryByTestId("pp-subtitle")).toBeNull();
    const chip = screen.getByTestId("pp-chip-command");
    expect(chip.textContent).toBe("node f.js → exit 0");
    expect(chip.querySelector("svg")).not.toBeNull();
    fireEvent.click(chip);
    expect(onCommand).toHaveBeenCalled();
  });

  it("words a running, timed-out or killed command", () => {
    expect(commandChipText({ ...cmd, done: false, code: null })).toBe("node f.js …");
    expect(commandChipText({ ...cmd, code: null, timedOut: true, killed: true })).toBe("node f.js → timed out");
    expect(commandChipText({ ...cmd, code: null, killed: true })).toBe("node f.js → exit ? (killed)");
  });
});

const chapter = (index: number, t: number, over: Partial<Chapter> = {}): Chapter => ({
  index,
  t,
  end: null,
  file: "a.js",
  title: `Edit ${index}`,
  mode: "replace",
  startLine: 1,
  endLine: 1,
  switched: false,
  previous: null,
  explanation: "",
  before: "a\n",
  after: "a\nb\n",
  added: 1,
  removed: 0,
  ...over,
});

describe("PlayerBar (ADR 054)", () => {
  const playback = (over: Partial<PairPlayback> = {}): PairPlayback => ({
    behind: true,
    behindMs: 30_000,
    position: 90_000,
    live: 120_000,
    speed: 1,
    markers: [
      { t: 10_000, kind: "edit", label: "a.js" },
      { t: 60_000, kind: "command", label: "node a.js → exit 0" },
      { t: 80_000, kind: "question", label: "why?" },
    ],
    pending: null,
    chapters: [chapter(1, 10_000), chapter(2, 60_000, { title: "Handle 15 first", file: "b.js", added: 3, removed: 1, before: "x\n", after: "if (15)\nx\n" })],
    chapter: chapter(2, 60_000),
    ...over,
  });
  function bar(over: Partial<Parameters<typeof PlayerBar>[0]> = {}) {
    const p = {
      playback: playback(),
      paused: false,
      label: "1× · Replaying",
      status: "typing",
      onPlayPause: vi.fn(),
      onNormalSpeed: vi.fn(),
      onSlower: vi.fn(),
      onFaster: vi.fn(),
      onRestart: vi.fn(),
      onNextEdit: vi.fn(),
      onLive: vi.fn(),
      onSeek: vi.fn(),
      ...over,
    };
    render(<PlayerBar {...p} />);
    return p;
  }

  it("has play/pause, the −/+ speed stepper, start of this edit and next edit, with no reverse or step buttons", () => {
    const p = bar();
    for (const [id, fn] of [
      ["pp-play", p.onPlayPause],
      ["pp-slower", p.onSlower],
      ["pp-faster", p.onFaster],
      ["pp-restart", p.onRestart],
      ["pp-next-edit", p.onNextEdit],
    ] as const) {
      expect(screen.getByTestId(id).querySelector("svg")).not.toBeNull();
      fireEvent.click(screen.getByTestId(id));
      expect(fn).toHaveBeenCalledTimes(1);
    }
    expect(screen.getByTestId("pp-speed-value").textContent).toBe("1×");
    for (const gone of ["pp-rewind", "pp-forward", "pp-step-back", "pp-step-forward", "pp-stop"]) expect(screen.queryByTestId(gone)).toBeNull();
    expect(screen.getByTestId("pp-play").getAttribute("aria-label")).toBe("Pause");
  });

  it("disables the stepper at its ends, next edit at live, and start of edit with no edits", () => {
    bar({ playback: playback({ speed: 0.5, behind: false, chapters: [], chapter: null }) });
    expect((screen.getByTestId("pp-slower") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("pp-faster") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId("pp-next-edit") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("pp-restart") as HTMLButtonElement).disabled).toBe(true);
    cleanup();
    bar({ playback: playback({ speed: 4 }) });
    expect((screen.getByTestId("pp-faster") as HTMLButtonElement).disabled).toBe(false);
    cleanup();
    bar({ playback: playback({ speed: 16 }) });
    expect((screen.getByTestId("pp-faster") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("pp-speed-value").textContent).toBe("16×");
  });

  it("away from 1×: a 1× button goes back, and a badge says the voice only plays at 1×; at 1× neither shows", () => {
    const p = bar({ playback: playback({ speed: 2 }) });
    const back = screen.getByTestId("pp-normal-speed");
    expect(back.textContent).toBe("1×");
    fireEvent.click(back);
    expect(p.onNormalSpeed).toHaveBeenCalledTimes(1);
    const badge = screen.getByTestId("pp-voice-off");
    expect(badge.textContent).toBe("Voice off · 1× only");
    expect(badge.getAttribute("title")).toMatch(/voice only plays at 1×/i);
    expect(badge.querySelector("svg")).not.toBeNull();
    expect(screen.getByTestId("pp-speed").getAttribute("title")).toMatch(/voice only plays at 1×/i);
    cleanup();
    bar({ playback: playback({ speed: 1 }) });
    expect(screen.queryByTestId("pp-normal-speed")).toBeNull();
    expect(screen.queryByTestId("pp-voice-off")).toBeNull();
  });

  it("handing over (disabled, but the speed stays): only the speed stepper works", () => {
    const p = bar({ disabled: true, speedEnabled: true, playback: playback({ speed: 1 }) });
    expect((screen.getByTestId("pp-play") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("pp-restart") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("pp-faster"));
    expect(p.onFaster).toHaveBeenCalledTimes(1);
    expect((screen.getByTestId("pp-slower") as HTMLButtonElement).disabled).toBe(false);
  });

  it("splits the timeline into chapter segments, the current one raised; a click on one seeks where it lands", () => {
    const p = bar();
    const segs = screen.getAllByTestId("pp-chapter-seg");
    expect(segs.map((s) => [s.getAttribute("data-chapters"), s.getAttribute("data-current")])).toEqual([
      ["", "false"],
      ["1", "false"],
      ["2", "true"],
    ]);
    const track = screen.getByTestId("pp-timeline");
    track.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 6, right: 200, bottom: 6, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.click(segs[1]!, { clientX: 100 });
    expect(p.onSeek).toHaveBeenCalledWith(60_000);
  });

  it("shows a chapter's card on hover: time, edit number, title, file, +/− and a code preview", () => {
    bar();
    fireEvent.mouseEnter(screen.getAllByTestId("pp-chapter-seg")[2]!);
    const card = screen.getByTestId("pp-chapter-hover");
    expect(card.getAttribute("data-index")).toBe("2");
    expect(card.textContent).toContain("1:00 · edit 2");
    expect(card.textContent).toContain("Handle 15 first");
    expect(card.textContent).toContain("b.js +3 −1");
    expect(card.textContent).toContain("if (15)");
    fireEvent.mouseLeave(screen.getByTestId("pp-timeline"));
    expect(screen.queryByTestId("pp-chapter-hover")).toBeNull();
  });

  it("marks commands and questions (edits are segments) and jumps to one on click", () => {
    const p = bar();
    const markers = screen.getAllByTestId("pp-tl-marker");
    expect(markers.map((m) => m.getAttribute("data-kind"))).toEqual(["command", "question"]);
    fireEvent.click(markers[0]!);
    expect(p.onSeek).toHaveBeenCalledWith(60_000);
  });

  it("seeks where the track is clicked", () => {
    const p = bar();
    const track = screen.getByTestId("pp-timeline");
    track.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 6, right: 200, bottom: 6, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.click(track, { clientX: 50 });
    expect(p.onSeek).toHaveBeenCalledWith(30_000);
  });

  it("behind live: \"N behind · Back to live\"; at live: the live chip", () => {
    const p = bar({ paused: true, label: "Paused" });
    expect(screen.getByTestId("pp-status").textContent).toBe("Paused");
    expect(screen.getByTestId("pp-behind").textContent).toBe("0:30 behind · Back to live");
    fireEvent.click(screen.getByTestId("pp-behind"));
    expect(p.onLive).toHaveBeenCalled();
    expect(screen.getByTestId("pp-playhead").style.left).toBe("75%");
    cleanup();
    bar({ playback: playback({ behind: false, behindMs: 0, position: 0, live: 0, markers: [], chapters: [], chapter: null }) });
    expect(screen.getByTestId("pp-live-time").textContent).toBe("live 0:00");
    expect(screen.queryByTestId("pp-behind")).toBeNull();
    expect(screen.getByTestId("pp-playhead").style.left).toBe("100%");
  });
});

describe("PlayerBar while the navigator drives (ADR 055)", () => {
  const live = (over: Partial<PairPlayback> = {}): PairPlayback => ({
    behind: false,
    behindMs: 0,
    position: 120_000,
    live: 120_000,
    speed: 1,
    markers: [],
    pending: null,
    chapters: [chapter(1, 10_000), chapter(2, 60_000, { author: "navigator", title: "Your edit", file: "b.js" })],
    chapter: chapter(2, 60_000, { author: "navigator" }),
    ...over,
  });
  const props = (over: Partial<Parameters<typeof PlayerBar>[0]> = {}) => ({
    playback: live(),
    paused: true,
    label: "You're driving",
    status: "paused",
    onPlayPause: vi.fn(),
    onSlower: vi.fn(),
    onFaster: vi.fn(),
    onNormalSpeed: vi.fn(),
    onRestart: vi.fn(),
    onNextEdit: vi.fn(),
    onLive: vi.fn(),
    onSeek: vi.fn(),
    ...over,
  });

  it("disables every control and the timeline", () => {
    const p = props({ disabled: true });
    render(<PlayerBar {...p} />);
    for (const id of ["pp-play", "pp-slower", "pp-faster", "pp-restart", "pp-next-edit"]) expect((screen.getByTestId(id) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("pp-player").getAttribute("data-disabled")).toBe("true");
    fireEvent.click(screen.getByTestId("pp-timeline"), { clientX: 10 });
    expect(p.onSeek).not.toHaveBeenCalled();
    expect(screen.getByTestId("pp-status").textContent).toBe("You're driving");
  });

  it("colours the navigator's chapters, and their hover card says You", () => {
    render(<PlayerBar {...props()} />);
    const segs = screen.getAllByTestId("pp-chapter-seg");
    const nav = segs.find((s) => s.getAttribute("data-chapters") === "2")!;
    expect(nav.getAttribute("data-author")).toBe("navigator");
    expect(segs.find((s) => s.getAttribute("data-chapters") === "1")!.getAttribute("data-author")).toBe("agent");
    fireEvent.mouseEnter(nav);
    expect(screen.getByTestId("pp-chapter-hover").textContent).toContain("You");
  });
});

describe("the agent's question: a Needs-your-input card in the strip (user-reported)", () => {
  const long = "Should I add a runner that prints the first fifteen values? Run `node fizzbuzz.js` and tell me what it prints. Or would you rather keep the module pure and add a separate script?";

  it("sits in the strip: white text, a yellow border, an icon, wrapping in full with its own scroll", () => {
    render(<AgentStrip><Subtitles subtitle={{ role: "question", text: long }} command={null} onCommand={vi.fn()} /></AgentStrip>);
    const card = screen.getByTestId("pp-question-card");
    expect(card.parentElement).toBe(screen.getByTestId("pp-agent-strip"));
    expect(card.style.border).toBe("1px solid rgb(249, 226, 175)");
    expect(card.querySelector('[data-testid="pp-question-icon"]')).not.toBeNull();
    const q = screen.getByTestId("pp-subtitle");
    expect(q.getAttribute("data-role")).toBe("question");
    expect(q.textContent).toBe(long);
    expect(q.style.color).toBe("rgb(245, 245, 245)");
    expect(q.style.webkitLineClamp).toBe("");
    expect(q.style.overflowY).toBe("auto");
  });

  it("Copy copies the agent's message", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    render(<Subtitles subtitle={{ role: "question", text: long }} command={null} onCommand={vi.fn()} />);
    fireEvent.click(screen.getByTestId("pp-question-copy"));
    expect(writeText).toHaveBeenCalledWith(long);
    await screen.findByText("Copied");
  });

  it("the agent's sentences use the speech card, in full", () => {
    render(<Subtitles subtitle={{ role: "agent", text: long }} command={null} onCommand={vi.fn()} />);
    expect(screen.queryByTestId("pp-question-card")).toBeNull();
    expect(screen.getByTestId("pp-speech-card")).toBeTruthy();
    expect(screen.getByTestId("pp-subtitle").textContent).toBe(long);
  });
});

describe("reasoning subtitles (user-reported)", () => {
  it("are prefixed Thinking:, italic and dimmer", () => {
    render(<Subtitles subtitle={{ role: "reasoning", text: "Deciding how to test it." }} command={null} onCommand={vi.fn()} />);
    const sub = screen.getByTestId("pp-subtitle");
    expect(sub.getAttribute("data-role")).toBe("reasoning");
    expect(sub.textContent).toBe("Thinking: Deciding how to test it.");
    expect(sub.style.fontStyle).toBe("italic");
    expect(sub.style.overflowY).toBe("auto");
  });
});

describe("tool steps (ADR 057)", () => {
  const step = { id: "w1", tool: "web_fetch", text: "web_fetch https://example.com", args: '{"url":"https://example.com"}', result: "Example Domain. This domain is for use in examples.", done: true, success: true };

  it("shows the agent's web/MCP/sub-agent step as a chip; with its args and result when replayed", () => {
    const onCommand = vi.fn();
    const { rerender } = render(<Subtitles subtitle={null} command={null} tool={{ ...step, done: false, result: null, success: null }} onCommand={onCommand} />);
    expect(screen.getByTestId("pp-chip-tool").textContent).toBe("web_fetch https://example.com …");
    expect(screen.queryByTestId("pp-tool-step")).toBeNull();
    rerender(<Subtitles subtitle={null} command={null} tool={step} toolDetail onCommand={onCommand} />);
    expect(screen.getByTestId("pp-chip-tool").textContent).toBe("web_fetch https://example.com → done");
    expect(screen.getByTestId("pp-tool-step-args").textContent).toBe('{"url":"https://example.com"}');
    expect(screen.getByTestId("pp-tool-step-result").textContent).toBe("Example Domain. This domain is for use in examples.");
    fireEvent.click(screen.getByTestId("pp-chip-tool"));
    expect(onCommand).toHaveBeenCalled();
    rerender(<Subtitles subtitle={null} command={null} tool={{ ...step, success: false }} onCommand={onCommand} />);
    expect(screen.getByTestId("pp-chip-tool").textContent).toBe("web_fetch https://example.com → failed");
  });
});
