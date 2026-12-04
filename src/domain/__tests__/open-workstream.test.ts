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
    expect(takeFocusRun((id) => id === "other")).toBeNull();
    expect(takeFocusRun((id) => id === "r1")).toBe("r1");
    expect(takeFocusRun(() => true)).toBeNull();
  });
});
