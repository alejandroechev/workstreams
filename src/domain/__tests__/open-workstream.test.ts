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
