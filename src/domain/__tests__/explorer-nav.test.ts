import { describe, it, expect, vi } from "vitest";

import {
  EXPLORER_NAVIGATE_EVENT,
  dispatchExplorerNavigate,
  explorerConfigOpening,
  explorerTileFor,
  subscribeExplorerNavigate,
  type ExplorerNavigatePayload,
} from "../explorer-nav";
import { parseViewState } from "../tile-view-state";

const payload: ExplorerNavigatePayload = {
  explorerTileId: "explorer-1",
  path: "/repo/src/a.rs",
};

describe("explorer navigation events", () => {
  it("delivers a payload to a subscriber", () => {
    const seen: ExplorerNavigatePayload[] = [];
    const unsubscribe = subscribeExplorerNavigate((p) => seen.push(p));

    dispatchExplorerNavigate(payload);

    expect(seen).toEqual([payload]);
    unsubscribe();
  });

  it("stops delivering after unsubscribe", () => {
    const seen: ExplorerNavigatePayload[] = [];
    const unsubscribe = subscribeExplorerNavigate((p) => seen.push(p));
    unsubscribe();

    dispatchExplorerNavigate(payload);

    expect(seen).toEqual([]);
  });

  it("uses a namespaced event name", () => {
    expect(EXPLORER_NAVIGATE_EVENT).toMatch(/^workstreams:/);
  });

  it("delivers to every listener", () => {
    // Several Repo Explorers can be mounted; each filters by tile id itself.
    const a = vi.fn();
    const b = vi.fn();
    const ua = subscribeExplorerNavigate(a);
    const ub = subscribeExplorerNavigate(b);

    dispatchExplorerNavigate(payload);

    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    ua();
    ub();
  });
});

describe("explorerTileFor", () => {
  const tiles = [
    { id: "term", tile_type: "terminal" as const },
    { id: "e1", tile_type: "file_explorer" as const },
    { id: "e2", tile_type: "file_explorer" as const },
  ];

  it("prefers the focused explorer", () => {
    expect(explorerTileFor(tiles, ["term", "e1", "e2"], "e2")).toBe("e2");
  });

  it("falls back to the first explorer in tile order when another tile is focused", () => {
    expect(explorerTileFor(tiles, ["term", "e2", "e1"], "term")).toBe("e2");
  });

  it("uses an explorer missing from the order rather than adding another", () => {
    expect(explorerTileFor(tiles, [], null)).toBe("e1");
  });

  it("is null when the workstream has no explorer", () => {
    expect(explorerTileFor([tiles[0]], ["term"], "term")).toBeNull();
  });
});

describe("explorerConfigOpening", () => {
  it("is a view state the Repo Explorer restores onto the file", () => {
    expect(parseViewState(explorerConfigOpening("/home/me/.workstreams/pipelines/p.yaml"), "repo_explorer")).toEqual({
      activeTab: "files",
      filePath: "/home/me/.workstreams/pipelines/p.yaml",
    });
  });
});
