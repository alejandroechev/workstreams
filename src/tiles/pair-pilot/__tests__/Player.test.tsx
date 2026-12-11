import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BehindChip, PlayerBar, Subtitles, commandChipText } from "../Player";
import type { PairPlayback } from "../../../domain/pair-pilot/controller";

afterEach(cleanup);

const cmd = { id: "t1", command: "node f.js", output: "", code: 0, done: true, timedOut: false, killed: false };

describe("Subtitles", () => {
  it("shows the subtitle with its role, at most two lines", () => {
    render(<Subtitles subtitle={{ role: "agent", text: "I'm writing it." }} command={null} onCommand={vi.fn()} />);
    const sub = screen.getByTestId("pp-subtitle");
    expect([sub.getAttribute("data-role"), sub.textContent]).toEqual(["agent", "I'm writing it."]);
    expect(sub.style.webkitLineClamp).toBe("2");
    expect(screen.queryByTestId("pp-chip-command")).toBeNull();
  });

  it("highlights the agent's question and colours my message blue", () => {
    const { rerender } = render(<Subtitles subtitle={{ role: "question", text: "Add a runner?" }} command={null} onCommand={vi.fn()} />);
    expect(screen.getByTestId("pp-subtitle").style.border).toContain("solid");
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

describe("PlayerBar", () => {
  const playback = (over: Partial<PairPlayback> = {}): PairPlayback => ({
    behind: true,
    behindMs: 30_000,
    position: 90_000,
    live: 120_000,
    speed: 1,
    direction: 1,
    markers: [
      { t: 10_000, kind: "edit", label: "a.js" },
      { t: 60_000, kind: "command", label: "node a.js → exit 0" },
      { t: 80_000, kind: "question", label: "why?" },
    ],
    pending: null,
    ...over,
  });
  function bar(over: Partial<Parameters<typeof PlayerBar>[0]> = {}) {
    const p = {
      playback: playback(),
      paused: false,
      label: "1× · Replaying",
      status: "typing",
      onRewind: vi.fn(),
      onStepBack: vi.fn(),
      onPlayPause: vi.fn(),
      onStepForward: vi.fn(),
      onForward: vi.fn(),
      onSeek: vi.fn(),
      ...over,
    };
    render(<PlayerBar {...p} />);
    return p;
  }

  it("has five icon buttons and no Stop, each wired", () => {
    const p = bar();
    const buttons = screen.getByTestId("pp-player-buttons").querySelectorAll("button");
    expect([...buttons].map((b) => b.getAttribute("data-testid"))).toEqual(["pp-rewind", "pp-step-back", "pp-play", "pp-step-forward", "pp-forward"]);
    for (const b of buttons) {
      expect(b.querySelector("svg")).not.toBeNull();
      expect(b.textContent).toBe("");
    }
    expect(screen.queryByTestId("pp-stop")).toBeNull();
    for (const [id, fn] of [
      ["pp-rewind", p.onRewind],
      ["pp-step-back", p.onStepBack],
      ["pp-play", p.onPlayPause],
      ["pp-step-forward", p.onStepForward],
      ["pp-forward", p.onForward],
    ] as const) {
      fireEvent.click(screen.getByTestId(id));
      expect(fn).toHaveBeenCalledTimes(1);
    }
    expect(screen.getByTestId("pp-play").getAttribute("aria-label")).toBe("Pause");
  });

  it("shows the status, the live time and the playhead", () => {
    bar({ paused: true, label: "Paused" });
    expect(screen.getByTestId("pp-status").textContent).toBe("Paused");
    expect(screen.getByTestId("pp-play").getAttribute("aria-label")).toBe("Play");
    expect(screen.getByTestId("pp-live-time").textContent).toBe("1:30 / live 2:00");
    expect(screen.getByTestId("pp-player").getAttribute("data-playhead")).toBe("90000");
    expect(screen.getByTestId("pp-playhead").style.left).toBe("75%");
  });

  it("marks edits, commands and questions in their own colours, and jumps on click", () => {
    const p = bar();
    const markers = screen.getAllByTestId("pp-tl-marker");
    expect(markers.map((m) => m.getAttribute("data-kind"))).toEqual(["edit", "command", "question"]);
    expect(new Set(markers.map((m) => m.style.background)).size).toBe(3);
    fireEvent.click(markers[1]!);
    expect(p.onSeek).toHaveBeenCalledWith(60_000);
  });

  it("seeks where the track is clicked", () => {
    const p = bar();
    const track = screen.getByTestId("pp-timeline");
    track.getBoundingClientRect = () => ({ left: 0, width: 200, top: 0, height: 6, right: 200, bottom: 6, x: 0, y: 0, toJSON: () => ({}) });
    fireEvent.click(track, { clientX: 50 });
    expect(p.onSeek).toHaveBeenCalledWith(30_000);
  });

  it("at live shows only the live time; an empty timeline has its playhead at the end", () => {
    bar({ playback: playback({ behind: false, behindMs: 0, position: 0, live: 0, markers: [] }) });
    expect(screen.getByTestId("pp-live-time").textContent).toBe("live 0:00");
    expect(screen.getByTestId("pp-playhead").style.left).toBe("100%");
  });
});

describe("BehindChip", () => {
  it("says how far behind and goes back to live", () => {
    const onLive = vi.fn();
    render(<BehindChip behindMs={72_000} onLive={onLive} />);
    expect(screen.getByTestId("pp-behind").textContent).toBe("1:12 behind — back to live");
    fireEvent.click(screen.getByTestId("pp-behind"));
    expect(onLive).toHaveBeenCalled();
  });
});
