import { describe, expect, it, vi } from "vitest";
import { pipelineThreadTiles, replyToPipeline, workstreamOfThread } from "../pipeline-reply";
import { linkRevision } from "../link-revision";
import type { Workstream } from "../../domain/types";

const ws = (id: string, mode: Workstream["mode"], status = "active"): Workstream =>
  ({ id, name: `WS ${id}`, mode, status, created_at: "c", updated_at: "u" }) as Workstream;

describe("pipeline phone threads (ADR 064, D11)", () => {
  it("publishes one thread per live Pipeline workstream, linked to its current run and open gate", () => {
    const tiles = pipelineThreadTiles([ws("a", "pipeline"), ws("b", "conversation"), ws("c", "pipeline", "archived"), ws("d", "pipeline")], new Map([["a", { runId: "r1", gateId: "g2" }]]));
    expect([...tiles.keys()]).toEqual(["a", "d"]);
    expect(tiles.get("a")![0]).toMatchObject({ id: "pipeline:a", title: "Pipeline: WS a" });
    expect(JSON.parse(tiles.get("a")![0].config_json)).toEqual({ copilot_session_id: "pipeline:a#r1#g2" });
    expect(JSON.parse(tiles.get("d")![0].config_json)).toEqual({ copilot_session_id: "pipeline:d#idle" });
    expect(workstreamOfThread("pipeline:a")).toBe("a");
    expect(workstreamOfThread("pipeline:")).toBeNull();
    expect(workstreamOfThread("t1")).toBeNull();
  });

  it("replies against the run and gate the phone saw, and refuses once either moved on", async () => {
    const reply = vi.fn(async () => {});
    const guard = vi.fn();
    const seen = await linkRevision("pipeline:a", "pipeline:a#r1#g1");
    const target = { tileId: "pipeline:a", linkRevision: seen, prompt: "approve" };
    await replyToPipeline({ reply, position: async () => ({ runId: "r1", gateId: "g1" }) }, target, guard);
    expect(reply).toHaveBeenCalledWith("a", "approve", "g1", "r1");
    expect(guard).toHaveBeenCalled();
    await expect(replyToPipeline({ reply, position: async () => ({ runId: "r1", gateId: "g2" }) }, target, guard)).rejects.toThrow(/moved on/);
    // A later run waits at its own g1: the approval meant for r1 doesn't reach it.
    await expect(replyToPipeline({ reply, position: async () => ({ runId: "r2", gateId: "g1" }) }, target, guard)).rejects.toThrow(/moved on/);
    expect(reply).toHaveBeenCalledTimes(1);
    const idle = await linkRevision("pipeline:a", "pipeline:a#idle");
    await replyToPipeline({ reply, position: async () => null }, { ...target, linkRevision: idle, prompt: "run now" }, guard);
    expect(reply).toHaveBeenLastCalledWith("a", "run now", null, null);
    await expect(replyToPipeline({ reply, position: async () => null }, { tileId: "t1", linkRevision: seen, prompt: "x" }, guard)).rejects.toThrow(/isn't a pipeline/);
  });
});
