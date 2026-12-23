import { beforeEach, describe, expect, it, vi } from "vitest";
import { TauriPipelines } from "../tauri-pipelines";
import { BUILTIN_TEMPLATES, defaultConfig } from "../../domain/pipelines";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

describe("TauriPipelines (ADR 064)", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
  });

  it("maps every pipeline operation to its command", async () => {
    const port = new TauriPipelines();
    const config = defaultConfig(BUILTIN_TEMPLATES[0], { prompt: "Go" });
    const frequency = { kind: "interval", minutes: 10 } as const;
    await port.templates();
    await port.saveTemplate(BUILTIN_TEMPLATES[0]);
    expect(await port.settings("w")).toBeNull();
    await port.setSettings("w", config);
    await port.existingFiles("w", config);
    await port.start("w", config);
    await port.start("w", config, "spec");
    await port.runs();
    await port.runs("w");
    await port.run("r");
    await port.approve("r", "g");
    await port.requestChanges("r", "more", "g");
    await port.answer("r", "yes", "g");
    await port.retry("r", "g");
    await port.resume("r", "go", "g");
    await port.stop("r");
    await port.continueRun("r");
    await port.updateConfig("r", config);
    await port.killStep("r", 3);
    await port.setSchedule("w", frequency);
    await port.pauseSchedule("w", true);
    await port.runNow("w");
    await port.phoneReply("w", "approve", "g");
    await port.events("w");
    expect(invoke.mock.calls).toEqual([
      ["pipeline_templates"],
      ["pipeline_template_save", { template: BUILTIN_TEMPLATES[0] }],
      ["pipeline_settings", { workstreamId: "w" }],
      ["pipeline_set_settings", { workstreamId: "w", config }],
      ["pipeline_existing_files", { workstreamId: "w", config }],
      ["pipeline_start", { workstreamId: "w", config, startAt: null }],
      ["pipeline_start", { workstreamId: "w", config, startAt: "spec" }],
      ["pipeline_runs", { workstreamId: null }],
      ["pipeline_runs", { workstreamId: "w" }],
      ["pipeline_run", { id: "r" }],
      ["pipeline_approve", { id: "r", gateId: "g" }],
      ["pipeline_request_changes", { id: "r", text: "more", gateId: "g" }],
      ["pipeline_answer", { id: "r", text: "yes", gateId: "g" }],
      ["pipeline_retry", { id: "r", gateId: "g" }],
      ["pipeline_resume", { id: "r", text: "go", gateId: "g" }],
      ["pipeline_stop", { id: "r" }],
      ["pipeline_continue", { id: "r" }],
      ["pipeline_update_config", { id: "r", config }],
      ["pipeline_kill_step", { id: "r", execution: 3 }],
      ["pipeline_set_schedule", { workstreamId: "w", frequency }],
      ["pipeline_pause_schedule", { workstreamId: "w", paused: true }],
      ["pipeline_run_now", { workstreamId: "w" }],
      ["pipeline_phone_reply", { workstreamId: "w", text: "approve", gateId: "g" }],
      ["pipeline_events", { workstreamId: "w" }],
    ]);
  });
});
