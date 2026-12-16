import { describe, it, expect, vi } from "vitest";
import { createPairRunning, runningWorkstreams } from "../running";

describe("pairRunning", () => {
  it("tracks which Pair Pilot tiles are mid-turn and notifies only on a change", () => {
    const store = createPairRunning();
    const seen = vi.fn();
    const off = store.subscribe(seen);
    store.set("t1", true);
    store.set("t1", true);
    expect(store.ids()).toEqual(new Set(["t1"]));
    expect(seen).toHaveBeenCalledTimes(1);
    store.set("t1", false);
    expect(store.ids().size).toBe(0);
    expect(seen).toHaveBeenCalledTimes(2);
    off();
    store.set("t2", true);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("gives a new set on each change, so React sees it", () => {
    const store = createPairRunning();
    const before = store.ids();
    store.set("t1", true);
    expect(store.ids()).not.toBe(before);
    expect(store.ids()).toBe(store.ids());
  });
});

describe("runningWorkstreams", () => {
  it("maps running tiles to their workstreams, and lists workstreams with any Pair Pilot tile", () => {
    const tiles = new Map([
      ["w1", [{ id: "t1", tile_type: "pair_pilot" }, { id: "s1", tile_type: "copilot_session" }]],
      ["w2", [{ id: "t2", tile_type: "pair_pilot" }]],
      ["w3", [{ id: "s3", tile_type: "copilot_session" }]],
    ]);
    const out = runningWorkstreams(tiles, new Set(["t2"]));
    expect(out.pairing).toEqual(new Set(["w1", "w2"]));
    expect(out.running).toEqual(new Set(["w2"]));
  });
});
