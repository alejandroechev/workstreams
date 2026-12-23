import { describe, expect, it, vi } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { pipelineGates, pipelineHeadlines, usePipelineHeadlines } from "../usePipelineHeadlines";
import type { PipelineRun } from "../../domain/pipeline-engine";
import { BUILTIN_TEMPLATES, defaultConfig } from "../../domain/pipelines";

vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn(async () => () => {}) }));

const config = defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "feature")!, { idea: "x" });
const run = (workstreamId: string, status: PipelineRun["status"], createdAt: number, steps: Record<string, string> = {}): PipelineRun =>
  ({ id: `${workstreamId}-${createdAt}`, workstreamId, directory: "/w", sessionId: "s", trigger: "manual", config, status, createdAt, updatedAt: createdAt,
    engine: { status, steps, queue: [], gate: null, running: null, sessionStarted: true, gateSeq: 0, execution: 0, activations: {}, activationSeq: 0 } }) as unknown as PipelineRun;

describe("pipelineGates", () => {
  it("gives each live run and its open gate", () => {
    const waiting = run("a", "waiting", 2);
    (waiting.engine as unknown as { gate: { id: string } }).gate = { id: "g4" };
    expect([...pipelineGates([waiting, run("b", "running", 1), run("c", "done", 3)])]).toEqual([
      ["a", { runId: "a-2", gateId: "g4" }],
      ["b", { runId: "b-1", gateId: null }],
    ]);
  });
});

describe("pipelineHeadlines", () => {
  it("names each workstream's current run, and nothing once it ended", () => {
    const out = pipelineHeadlines([
      run("a", "waiting", 2),
      run("a", "done", 1),
      run("b", "running", 1, { grill: "done", spec: "running" }),
      run("c", "done", 5),
      run("d", "stopped", 3),
    ]);
    expect([...out]).toEqual([["a", "Waiting for you"], ["b", "Step 3/10: Spec · Acceptance"]]);
  });

  it("loads them from the backend", async () => {
    const port = { runs: vi.fn(async () => [run("a", "failed", 1)]) };
    const { result } = renderHook(() => usePipelineHeadlines(port));
    await waitFor(() => expect(result.current.headlines.get("a")).toBe("Failed"));
    expect(result.current.gates.get("a")).toEqual({ runId: "a-1", gateId: null });
  });
});
