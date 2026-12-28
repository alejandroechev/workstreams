import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { PipelineConfigForm } from "../PipelineConfigForm";
import { BUILTIN_TEMPLATES, defaultConfig, FOREVER, type PipelineConfig } from "../../../domain/pipelines";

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

describe("PipelineConfigForm for a thread that runs on events", () => {
  const watch = () => defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "ado-pipeline-watch")!, { pipeline: "https://dev.azure.com/o/p/_build?definitionId=5" });

  it("shows and edits the trigger, the limits with today's defaults, and a step's notify-when", () => {
    const { last } = show(watch());
    expect(screen.getByTestId("pipeline-config-trigger")).toBeChecked();
    expect(screen.getByTestId("pipeline-config-cap")).toHaveValue(10);
    expect(screen.getByTestId("pipeline-config-timeout")).toHaveValue(60);
    expect(screen.getByTestId("pipeline-config-keep")).toHaveValue(10);
    expect(screen.getByTestId("pipeline-config-limits").textContent).toMatch(/One run at a time/);
    fireEvent.change(screen.getByTestId("pipeline-config-cap"), { target: { value: "2" } });
    expect(last().limits).toEqual({ cap24h: 2, timeoutMinutes: 60, keepRuns: 10 });
    expect(screen.getByTestId("pipeline-config-notify-triage")).toHaveValue("marker");
    expect(screen.getByTestId("pipeline-config-notify-marker-triage")).toHaveValue("ISSUE:");
    fireEvent.change(screen.getByTestId("pipeline-config-notify-quiet-triage"), { target: { value: "FINE:" } });
    expect(last().stepNotify?.triage).toEqual({ when: "marker", marker: "ISSUE:", quiet: "FINE:" });
    fireEvent.change(screen.getByTestId("pipeline-config-notify-triage"), { target: { value: "" } });
    expect(last().stepNotify).toEqual({});
    fireEvent.click(screen.getByTestId("pipeline-config-trigger"));
    expect(last().trigger).toBeNull();
  });

  it("shows no trigger, limits or notify for One task", () => {
    show(defaultConfig(BUILTIN_TEMPLATES[0], { prompt: "x" }));
    expect(screen.queryByTestId("pipeline-config-trigger")).toBeNull();
    expect(screen.queryByTestId("pipeline-config-limits")).toBeNull();
    expect(screen.queryByTestId("pipeline-config-notify-task")).toBeNull();
    expect(screen.queryByTestId("pipeline-config-mutes")).toBeNull();
    expect(screen.queryByTestId("pipeline-config-thresholds")).toBeNull();
  });

  it("mutes and unmutes a sync problem kind for 24 hours, and sets a threshold (C3)", () => {
    let current = defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "sync-server")!);
    function Harness() {
      const [config, setConfig] = useState(current);
      return <PipelineConfigForm config={config} onChange={(next) => { current = next; setConfig(next); }} />;
    }
    render(<Harness />);
    expect(screen.queryByTestId("pipeline-config-muted-doc_size")).toBeNull();
    fireEvent.click(screen.getByTestId("pipeline-config-mute-doc_size"));
    expect((current.mutes?.doc_size ?? 0) - Date.now()).toBeGreaterThan(23.9 * 3_600_000);
    expect(screen.getByTestId("pipeline-config-muted-doc_size")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("pipeline-config-mute-doc_size"));
    expect(current.mutes).toEqual({});
    expect(screen.getByTestId("pipeline-config-mute-doc_size")).toHaveTextContent("Mute 24 h");
    fireEvent.change(screen.getByTestId("pipeline-config-threshold-cpuPercent"), { target: { value: "90" } });
    expect(current.thresholds).toEqual({ cpuPercent: 90 });
    fireEvent.change(screen.getByTestId("pipeline-config-threshold-cpuPercent"), { target: { value: "" } });
    expect(current.thresholds).toEqual({});
  });

  it("mutes a PR reviews thread's kinds until unmuted, and lists and lifts a narrower mute (C3)", () => {
    let current: PipelineConfig = { ...defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "pr-reviews")!, { repository: "p" }), mutes: { "policy:Comment requirements:approved": FOREVER } };
    function Harness() {
      const [config, setConfig] = useState(current);
      return <PipelineConfigForm config={config} onChange={(next) => { current = next; setConfig(next); }} />;
    }
    render(<Harness />);
    expect(screen.queryByTestId("pipeline-config-thresholds")).toBeNull();
    fireEvent.click(screen.getByTestId("pipeline-config-mute-vote"));
    expect(current.mutes).toEqual({ "policy:Comment requirements:approved": FOREVER, vote: FOREVER });
    expect(screen.getByTestId("pipeline-config-muted-vote")).toHaveTextContent(/^muted$/);
    const rule = screen.getByTestId("pipeline-config-muted-policy:Comment requirements:approved");
    expect(rule.previousSibling).toHaveTextContent('Build gate "Comment requirements" passed');
    fireEvent.click(screen.getByTestId("pipeline-config-mute-policy:Comment requirements:approved"));
    expect(current.mutes).toEqual({ vote: FOREVER });
    expect(screen.getByTestId("pipeline-config-mute-comment")).toHaveTextContent(/^Mute$/);
  });

  it("says at once when no step would run, and what would change that", () => {
    const config = defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "ado-pipeline-watch")!, { pipeline: "o/p/1", triage: "on" });
    show(config);
    expect(screen.queryByTestId("pipeline-config-no-step")).toBeNull();
    show({ ...config, skip: { triage: true } });
    expect(screen.getByRole("alert")).toHaveTextContent("No step would run with these settings: turn on “Triage”, or set “Triage” to “Off: just tell me”.");
  });
});
