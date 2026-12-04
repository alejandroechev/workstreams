import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { RunLog } from "../RunLog";
import type { FeatureRunLogEntry } from "../../../domain/feature-run-engine";

afterEach(cleanup);

const e = (seq: number, stage: FeatureRunLogEntry["stage"], kind: FeatureRunLogEntry["kind"], text: string, tools: string[] = []): FeatureRunLogEntry => ({ seq, stage, kind, text, tools, at: 0 });

describe("the run log", () => {
  it("has one heading per stage in stage order, folded tool calls and typed entries (AT-20)", () => {
    render(<RunLog working={false} entries={[
      e(1, "idea", "config", "Started."),
      e(2, "grill", "message", "Wrote the grill.", ["view", "create"]),
      e(3, "grill", "gate", "You approved: Grill."),
      e(4, "plan", "event", "Event prompt “draft-pr”"),
      e(5, "implement", "error", "Crashed. Retrying once."),
      e(6, "grill", "config", "Gate “Before ship” turned off."),
      e(7, "implement", "assumption", "It decided."),
    ]} />);
    expect(screen.getAllByTestId("run-log-heading").map((h) => h.textContent)).toEqual(["Idea", "Grill", "Spec · Acceptance · Plan", "Implement"]);
    const details = screen.getByTestId("run-log-tools") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("2 tool calls");
    const kinds = screen.getAllByTestId("run-log-entry").map((x) => x.getAttribute("data-kind"));
    expect(new Set(kinds)).toEqual(new Set(["config", "message", "gate", "event", "error", "assumption"]));
    expect(screen.getByText("Assumption: It decided.")).toBeTruthy();
  });

  it("says when there's nothing yet and when it's working", () => {
    render(<RunLog working entries={[]} />);
    expect(screen.getByText("Nothing yet.")).toBeTruthy();
    expect(screen.getByText("working…")).toBeTruthy();
  });
});
