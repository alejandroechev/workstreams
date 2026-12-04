import { describe, expect, it, vi } from "vitest";
import { featureRunThreadTiles, replyToFeatureRun, runIdOfThread } from "../feature-run-reply";
import { linkRevision } from "../link-revision";
import { defaultConfig } from "../../domain/feature-runs";
import { newEngine, type FeatureRun } from "../../domain/feature-run-engine";

const run = (id: string, status: FeatureRun["status"], phone: FeatureRun["config"]["phone"] = "every"): FeatureRun => ({
  id, name: `run-${id}`, originWorkstreamId: "w1", childWorkstreamId: null, planTileId: null, where: "folder", directory: "/x",
  branch: null, baseBranch: null, baseCommit: null, sessionId: "S", config: { ...defaultConfig(), idea: "x", name: `run-${id}`, phone }, engine: newEngine(),
  status, createdAt: 0, updatedAt: 0,
});

describe("phone replies to feature runs", () => {
  it("knows a run's thread", () => {
    expect(runIdOfThread("feature-run:r1")).toBe("r1");
    expect(runIdOfThread("tile-1")).toBeNull();
  });

  it("publishes a reply target for each live run that messages the phone", () => {
    const tiles = featureRunThreadTiles([run("a", "waiting"), run("b", "done"), run("c", "running", "none"), run("d", "failed")]);
    expect([...tiles.keys()]).toEqual(["w1"]);
    expect(tiles.get("w1")!.map((t) => [t.id, t.title])).toEqual([["feature-run:a", "Feature run: run-a"], ["feature-run:d", "Feature run: run-d"]]);
    // The link names the gate the phone was told about (f8).
    expect(JSON.parse(tiles.get("w1")![0].config_json)).toEqual({ copilot_session_id: "feature-run:a#none" });
    const gated = run("g", "waiting");
    gated.engine = { ...gated.engine, gate: { id: "g3", kind: "grill", stage: "grill", title: "t", text: "x" } as FeatureRun["engine"]["gate"] };
    expect(JSON.parse(featureRunThreadTiles([gated]).get("w1")![0].config_json)).toEqual({ copilot_session_id: "feature-run:g#g3" });
  });

  it("routes a reply to the gate the phone saw, and refuses one sent after the run moved on", async () => {
    const reply = vi.fn(async () => {});
    let gate: string | null = "g3";
    const deps = { reply, currentGate: async () => gate };
    const target = { workstreamId: "w1", tileId: "feature-run:a", linkRevision: await linkRevision("feature-run:a", "feature-run:a#g3"), prompt: "approve" };
    await replyToFeatureRun(deps, target, () => {});
    expect(reply).toHaveBeenCalledWith("a", "approve", "g3");
    await expect(replyToFeatureRun(deps, { ...target, linkRevision: "stale" }, () => {})).rejects.toThrow("moved on");
    gate = "g4";
    await expect(replyToFeatureRun(deps, target, () => {})).rejects.toThrow("moved on");
    expect(reply).toHaveBeenCalledTimes(1);
  });
});
