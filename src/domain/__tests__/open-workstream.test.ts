import { describe, expect, it, vi } from "vitest";
import { onOpenWorkstream, requestOpenWorkstream } from "../open-workstream";

describe("open-workstream requests", () => {
  it("reach every listener until it unsubscribes", () => {
    const handler = vi.fn();
    const off = onOpenWorkstream(handler);
    requestOpenWorkstream("w1");
    off();
    requestOpenWorkstream("w2");
    expect(handler.mock.calls).toEqual([["w1"]]);
  });
});

describe("focus-run requests (f14)", () => {
  it("parse the run marker of an Inbox body", async () => {
    const { featureRunInBody } = await import("../open-workstream");
    expect(featureRunInBody("Grill · /repo\n\nWhy?\n\n(feature-run:r-42)")).toBe("r-42");
    expect(featureRunInBody("nothing here")).toBeNull();
  });

  it("reach a mounted Plan tile, and wait for one that mounts later", async () => {
    const { onFocusRun, requestFocusRun, takeFocusRun } = await import("../open-workstream");
    const handler = vi.fn();
    const off = onFocusRun(handler);
    requestFocusRun("r1");
    expect(handler.mock.calls).toEqual([["r1"]]);
    off();
    // Taken by the tile whose runs include it, once.
    expect(takeFocusRun("t", (id) => id === "other")).toBeNull();
    expect(takeFocusRun("t", (id) => id === "r1")).toBe("r1");
    expect(takeFocusRun("t", () => true)).toBeNull();
  });
});

describe("a run's Inbox item (f11, round 2)", () => {
  const tile = (id: string, ws: string, type = "plan") => ({ id, workstream_id: ws, tile_type: type, title: id, config_json: "{}", created_at: "", updated_at: "" });
  const deps = (tiles: ReturnType<typeof tile>[], run: { originWorkstreamId: string; childWorkstreamId: string | null; planTileId: string | null }) => {
    const created: string[] = [];
    return {
      created,
      deps: {
        getRun: async () => run,
        listTiles: async (ws: string) => tiles.filter((t) => t.workstream_id === ws),
        createPlanTile: async (ws: string) => { created.push(ws); return tile("new", ws); },
      },
    };
  };

  it("opens the run's own Plan tile, another Plan tile of its workstream, or a new one", async () => {
    const { runInboxTarget } = await import("../open-workstream");
    let d = deps([tile("p1", "child"), tile("p0", "child")], { originWorkstreamId: "w", childWorkstreamId: "child", planTileId: "p1" });
    expect(await runInboxTarget(d.deps, "r")).toEqual({ workstreamId: "child", tileId: "p1", created: null });
    d = deps([tile("x", "w", "terminal"), tile("p2", "w")], { originWorkstreamId: "w", childWorkstreamId: null, planTileId: null });
    expect(await runInboxTarget(d.deps, "r")).toEqual({ workstreamId: "w", tileId: "p2", created: null });
    d = deps([tile("x", "w", "terminal")], { originWorkstreamId: "w", childWorkstreamId: null, planTileId: "gone" });
    const made = await runInboxTarget(d.deps, "r");
    expect(made).toMatchObject({ workstreamId: "w", tileId: "new" });
    expect(made.created?.id).toBe("new");
    expect(d.created).toEqual(["w"]);
  });
});

describe("a run's Inbox item never opens another run's Plan tile (f6, round 3)", () => {
  const tile = (id: string, ws: string, config: Record<string, unknown> = {}) => ({ id, workstream_id: ws, tile_type: "plan", title: id, config_json: JSON.stringify(config), created_at: "", updated_at: "" });
  it("skips tiles bound to other runs, reuses one bound to this run or unbound, else makes one", async () => {
    const { runInboxTarget } = await import("../open-workstream");
    const created: string[] = [];
    const deps = (tiles: ReturnType<typeof tile>[]) => ({
      getRun: async () => ({ originWorkstreamId: "w", childWorkstreamId: null, planTileId: null }),
      listTiles: async () => tiles,
      createPlanTile: async (ws: string) => { created.push(ws); return tile("new", ws); },
    });
    expect((await runInboxTarget(deps([tile("other", "w", { featureRunId: "r2" })]), "r1")).tileId).toBe("new");
    expect((await runInboxTarget(deps([tile("other", "w", { featureRunId: "r2" }), tile("mine", "w", { featureRunId: "r1" })]), "r1")).tileId).toBe("mine");
    expect((await runInboxTarget(deps([tile("other", "w", { featureRunId: "r2" }), tile("free", "w")]), "r1")).tileId).toBe("free");
    expect(created).toEqual(["w"]);
  });
});

describe("a focus request names its Plan tile (f6, round 3)", () => {
  it("is taken only by that tile, even when another lists the run", async () => {
    const { requestFocusRun, takeFocusRun } = await import("../open-workstream");
    requestFocusRun("r1", "child-plan");
    expect(takeFocusRun("origin-plan", () => true)).toBeNull();
    expect(takeFocusRun("child-plan", () => false)).toBe("r1");
    expect(takeFocusRun("child-plan", () => true)).toBeNull();
  });
});
