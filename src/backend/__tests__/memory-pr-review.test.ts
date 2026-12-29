import { describe, expect, it, vi } from "vitest";
import { DEMO_PR_URL, MemoryPrReview } from "../memory-pr-review";

const make = () => new MemoryPrReview({ projectNamed: (n) => (n === "Demo" ? "p1" : null) });

describe("MemoryPrReview", () => {
  it("knows its PR's repository, and which one to import", () => {
    expect(make().lookup(DEMO_PR_URL)).toMatchObject({ projectId: "p1", target: { provider: "ado", prId: 42 } });
    expect(() => make().lookup("https://github.com/me/other/pull/3")).toThrow("NOT_IMPORTED: other");
    expect(() => make().lookup("nope")).toThrow(/Paste the link/);
  });

  it("keeps findings back until the tour ends and the review is ready, as natively", async () => {
    vi.useFakeTimers();
    try {
      const r = make();
      const seen = vi.fn();
      r.onRunChanged("t", seen);
      await r.startRun("t");
      await expect(r.findings("t")).rejects.toThrow("tour hasn't ended");
      await r.tourEnded("t");
      await expect(r.findings("t")).rejects.toThrow("isn't ready");
      vi.advanceTimersByTime(2_000);
      expect(await r.run("t")).toEqual({ status: "ready", error: null });
      expect((await r.findings("t")).length).toBe(2);
      expect(seen).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
