import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Subtitles, commandChipText } from "../Player";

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
