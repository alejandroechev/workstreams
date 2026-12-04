import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RunConfigTab } from "../RunConfigTab";
import { defaultConfig } from "../../../domain/feature-runs";
import { newEngine, type FeatureRun } from "../../../domain/feature-run-engine";

afterEach(cleanup);

const run: FeatureRun = {
  id: "r1", name: "demo", originWorkstreamId: "w1", childWorkstreamId: null, planTileId: null, where: "folder", directory: "/repo",
  branch: null, baseBranch: null, baseCommit: null, sessionId: "S", config: { ...defaultConfig(), idea: "x", name: "demo" },
  engine: { ...newEngine(), stages: { ...newEngine().stages, grill: "done", plan: "done", implement: "running" } }, status: "running", createdAt: 0, updatedAt: 0,
};

describe("the run's Config tab", () => {
  it("saves edits to what hasn't started; started stages can't be skipped (AT-17)", async () => {
    const onSave = vi.fn(async () => {});
    render(<RunConfigTab run={run} onSave={onSave} />);
    expect((screen.getByRole("checkbox", { name: "Skip Implement" }) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole("checkbox", { name: "Skip Review" }) as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByTestId("run-config-save") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("switch", { name: "Before ship — I approve the result" }));
    fireEvent.click(screen.getByTestId("feature-run-add-event"));
    fireEvent.change(screen.getByLabelText("Event prompt id"), { target: { value: "review-note" } });
    fireEvent.change(screen.getByLabelText("When"), { target: { value: "after:review" } });
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Note the review." } });
    fireEvent.click(screen.getByTestId("run-config-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const saved = (onSave.mock.calls[0] as unknown[])[0] as FeatureRun["config"];
    expect(saved.gates.ship).toBe(false);
    expect(saved.events).toEqual([{ id: "review-note", when: "after:review", text: "Note the review." }]);
  });

  it("won't save a cycle and shows a refused save", async () => {
    const onSave = vi.fn(async () => { throw new Error("Refused"); });
    render(<RunConfigTab run={run} onSave={onSave} />);
    fireEvent.click(screen.getByTestId("feature-run-add-event"));
    fireEvent.change(screen.getByLabelText("Event prompt id"), { target: { value: "a" } });
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "x" } });
    fireEvent.change(screen.getByLabelText("When"), { target: { value: "event:a" } });
    expect(screen.queryByTestId("feature-run-config-errors")).toBeNull();
    fireEvent.change(screen.getByLabelText("When"), { target: { value: "run:finish" } });
    fireEvent.click(screen.getByTestId("run-config-save"));
    expect((await screen.findByRole("alert")).textContent).toBe("Refused");
  });
});
