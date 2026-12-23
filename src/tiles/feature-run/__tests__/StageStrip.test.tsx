import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { StageStrip } from "../StageStrip";
import type { StageKey, StripStage } from "../../../domain/feature-files";

afterEach(cleanup);

const stages = (over: Partial<Record<StageKey, StripStage>>): Record<StageKey, StripStage> => ({
  idea: { state: "done" }, grill: { state: "done" }, plan: { state: "waiting" }, implement: { state: "not_started" },
  review: { state: "not_started" }, validate: { state: "not_started" }, ship: { state: "not_started" }, ...over,
});

describe("the stage strip", () => {
  it("shows each stage's state and opens a stage", () => {
    const onSelect = vi.fn();
    render(<StageStrip stages={stages({})} onSelect={onSelect} />);
    expect(screen.getByTestId("stage-state-plan").textContent).toBe("waiting for you");
    expect(screen.getByTestId("stage-state-implement").textContent).toBe("not started");
    fireEvent.click(screen.getByTestId("stage-implement"));
    expect(onSelect).toHaveBeenCalledWith("implement");
  });

  it("shows a running stage as in progress, with its progress", () => {
    render(<StageStrip stages={stages({ implement: { state: "running", progress: "14/23" } })} onSelect={vi.fn()} />);
    expect(screen.getByTestId("stage-state-implement").textContent).toBe("in progress · 14/23");
  });
});
