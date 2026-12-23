import { describe, expect, it, vi } from "vitest";
import { pipelineThreadTiles, replyToPipeline, workstreamOfThread } from "../pipeline-reply";
import { linkRevision } from "../link-revision";
import type { Workstream } from "../../domain/types";

const ws = (id: string, mode: Workstream["mode"], status = "active"): Workstream =>
  ({ id, name: `WS ${id}`, mode, status, created_at: "c", updated_at: "u" }) as Workstream;

describe("pipeline phone threads (ADR 064, D11)", () => {
  it("publishes one thread per live Pipeline workstream, linked to its open gate", () => {
    const tiles = pipelineThreadTiles([ws("a", "pipeline"), ws("b", "conversation"), ws("c", "pipeline", "archived"), ws("d", "pipeline")], new Map([["a", "g2"]]));
    expect([...tiles.keys()]).toEqual(["a", "d"]);
    expect(tiles.get("a")![0]).toMatchObject({ id: "pipeline:a", title: "Pipeline: WS a" });
    expect(JSON.parse(tiles.get("a")![0].config_json)).toEqual({ copilot_session_id: "pipeline:a#g2" });
    expect(JSON.parse(tiles.get("d")![0].config_json)).toEqual({ copilot_session_id: "pipeline:d#none" });
    expect(workstreamOfThread("pipeline:a")).toBe("a");
    expect(workstreamOfThread("pipeline:")).toBeNull();
    expect(workstreamOfThread("t1")).toBeNull();
  });

  it("replies against the gate the phone saw, and refuses once the run moved on", async () => {
    const reply = vi.fn(async () => {});
    const guard = vi.fn();
    const seen = await linkRevision("pipeline:a", "pipeline:a#g2");
    await replyToPipeline({ reply, currentGate: async () => "g2" }, { tileId: "pipeline:a", linkRevision: seen, prompt: "approve" }, guard);
    expect(reply).toHaveBeenCalledWith("a", "approve", "g2");
    expect(guard).toHaveBeenCalled();
    await expect(replyToPipeline({ reply, currentGate: async () => "g3" }, { tileId: "pipeline:a", linkRevision: seen, prompt: "approve" }, guard)).rejects.toThrow(/moved on/);
    await expect(replyToPipeline({ reply, currentGate: async () => null }, { tileId: "t1", linkRevision: seen, prompt: "x" }, guard)).rejects.toThrow(/isn't a pipeline/);
  });
});
