import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { PipelineConfigForm } from "../PipelineConfigForm";
import { BUILTIN_TEMPLATES, defaultConfig, type PipelineConfig } from "../../../domain/pipelines";

const feature = () => defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "feature")!, { idea: "x" });

function show(config: PipelineConfig, stepStates = {}) {
  let current = config;
  const onChange = vi.fn((next: PipelineConfig) => (current = next));
  const view = render(<PipelineConfigForm config={config} onChange={onChange} stepStates={stepStates} />);
  return { onChange, last: () => current, view };
}

describe("PipelineConfigForm", () => {
  it("turns steps and gates on and off, never the always-on gate or a started step", () => {
    const { last } = show(feature(), { grill: "done" });
    expect(screen.getByTestId("pipeline-config-on-plan-gate")).not.toBeChecked();
    expect(screen.getByTestId("pipeline-config-on-ship-gate")).toBeDisabled();
    expect(screen.getByTestId("pipeline-config-on-grill")).toBeDisabled();
    fireEvent.click(screen.getByTestId("pipeline-config-on-plan-gate"));
    expect(last().skip["plan-gate"]).toBe(false);
  });

  it("sets models, asking and the phone", () => {
    const { last } = show(feature());
    fireEvent.change(screen.getByLabelText("Model for Implement"), { target: { value: "gpt-6.2-sol" } });
    expect(last().stepModels.implement).toBe("gpt-6.2-sol");
    fireEvent.change(screen.getByTestId("pipeline-config-model"), { target: { value: "claude-opus-5.5" } });
    expect(last().model).toBe("claude-opus-5.5");
    fireEvent.click(screen.getByTestId("pipeline-config-may-ask"));
    expect(last().agentMayAsk).toBe(false);
    fireEvent.click(screen.getByTestId("pipeline-config-phone-none"));
    expect(last().phone).toBe("none");
  });

  it("adds, edits and removes event prompts, with the template's quick adds", () => {
    const config = { ...feature(), events: [{ id: "notify", when: "after:implement" as const, text: "Tell me" }] };
    const { last } = show(config);
    expect(screen.getByTestId("pipeline-config-quick-draft-pr")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("When"), { target: { value: "run:finish" } });
    expect(last().events[0].when).toBe("run:finish");
    fireEvent.change(screen.getByLabelText("Prompt"), { target: { value: "Ping" } });
    fireEvent.change(screen.getByLabelText("Event prompt id"), { target: { value: "ping" } });
    expect(last().events[0].id).toBe("ping");
    fireEvent.click(screen.getByTestId("pipeline-config-quick-push"));
    expect(last().events.map((e) => e.id)).toContain("push");
    fireEvent.click(screen.getByTestId("pipeline-config-add-event"));
    expect(last().events[last().events.length - 1].id).toBe("prompt-2");
    fireEvent.click(screen.getByLabelText("Remove notify"));
    expect(last().events).toHaveLength(0);
  });
});
