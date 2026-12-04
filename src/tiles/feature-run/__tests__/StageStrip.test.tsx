import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StageStrip } from "../StageStrip";
import type { StageKey, StripStage } from "../../../domain/feature-runs";

afterEach(cleanup);

const stages = (over: Partial<Record<StageKey, StripStage>>): Record<StageKey, StripStage> => ({
  idea: { state: "done" }, grill: { state: "done" }, plan: { state: "waiting" }, implement: { state: "not_started" },
  review: { state: "not_started" }, validate: { state: "not_started" }, ship: { state: "not_started" }, ...over,
});

describe("the stage strip", () => {
  it("shows each stage's state, the gate marks and opens a stage (AT-18)", () => {
    const onSelect = vi.fn();
    render(<StageStrip stages={stages({})} marks={new Set<StageKey>(["ship"])} onSelect={onSelect} />);
    expect(screen.getByTestId("stage-state-plan").textContent).toBe("waiting for you");
    expect(screen.getByTestId("stage-state-implement").textContent).toBe("not started");
    expect(screen.getByTestId("stage-gate-mark-ship")).toBeTruthy();
    expect(screen.queryByTestId("stage-gate-mark-plan")).toBeNull();
    expect(screen.queryByTestId("feature-run-kill")).toBeNull();
    fireEvent.click(screen.getByTestId("stage-implement"));
    expect(onSelect).toHaveBeenCalledWith("implement");
  });

  it("shows Kill stage while a stage runs, and progress for an interactive feature", () => {
    const onKill = vi.fn();
    const { rerender } = render(<StageStrip stages={stages({ implement: { state: "running" } })} onSelect={vi.fn()} onKill={onKill} />);
    fireEvent.click(screen.getByTestId("feature-run-kill"));
    expect(onKill).toHaveBeenCalled();
    rerender(<StageStrip stages={stages({ implement: { state: "running", progress: "14/23" } })} onSelect={vi.fn()} interactive />);
    expect(screen.getByTestId("stage-state-implement").textContent).toBe("in progress · 14/23");
  });
});
