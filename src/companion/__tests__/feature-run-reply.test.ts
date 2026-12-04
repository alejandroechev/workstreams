import { describe, expect, it, vi } from "vitest";
import { featureRunThreadTiles, replyToFeatureRun, runIdOfThread } from "../feature-run-reply";
import { linkRevision } from "../link-revision";
import { defaultConfig } from "../../domain/feature-runs";
import { newEngine, type FeatureRun } from "../../domain/feature-run-engine";

const run = (id: string, status: FeatureRun["status"], phone: FeatureRun["config"]["phone"] = "every"): FeatureRun => ({
  id, name: `run-${id}`, originWorkstreamId: "w1", childWorkstreamId: null, planTileId: null, where: "folder", directory: "/x",
  branch: null, baseBranch: null, sessionId: "S", config: { ...defaultConfig(), idea: "x", name: `run-${id}`, phone }, engine: newEngine(),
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
    expect(JSON.parse(tiles.get("w1")![0].config_json)).toEqual({ copilot_session_id: "feature-run:a" });
  });

  it("routes a reply to its run once the link still matches", async () => {
    const reply = vi.fn(async () => {});
    const target = { workstreamId: "w1", tileId: "feature-run:a", linkRevision: await linkRevision("feature-run:a", "feature-run:a"), prompt: "approve" };
    await replyToFeatureRun({ reply }, target, () => {});
    expect(reply).toHaveBeenCalledWith("a", "approve");
    await expect(replyToFeatureRun({ reply }, { ...target, linkRevision: "stale" }, () => {})).rejects.toThrow("no longer");
  });
});
