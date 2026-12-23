import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { PipelineRunLog } from "../PipelineRunLog";
import { BUILTIN_TEMPLATES, defaultConfig } from "../../../domain/pipelines";

const config = defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "feature")!, { idea: "x" });

describe("PipelineRunLog", () => {
  it("groups entries by step in template order, folds tool calls and keeps unknown steps", () => {
    render(
      <PipelineRunLog config={config} working entries={[
        { seq: 2, step: "spec", kind: "message", text: "Wrote the spec.", tools: ["edit", "bash"], at: 2 },
        { seq: 1, step: "grill", kind: "assumption", text: "Dark is default", tools: [], at: 1 },
        { seq: 3, step: "gone", kind: "error", text: "Old step", tools: [], at: 3 },
      ]} />,
    );
    const sections = screen.getAllByTestId(/^pipeline-log-step-/).map((s) => s.getAttribute("data-testid"));
    expect(sections).toEqual(["pipeline-log-step-grill", "pipeline-log-step-spec", "pipeline-log-step-run"]);
    expect(screen.getByText("Assumption: Dark is default")).toBeTruthy();
    expect(screen.getByText("2 tool calls")).toBeTruthy();
    expect(screen.getByText("working…")).toBeTruthy();
  });

  it("says when there is nothing yet", () => {
    render(<PipelineRunLog config={config} working={false} entries={[]} />);
    expect(screen.getByText("Nothing yet.")).toBeTruthy();
  });
});
