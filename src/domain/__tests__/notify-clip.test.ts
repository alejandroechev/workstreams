import { describe, expect, it } from "vitest";
import { clip, NOTIFY_MAX } from "../notify-clip";

describe("clip", () => {
  it("keeps short text and cuts long text with an ellipsis, well under the 20 000 limit (f15)", () => {
    expect(clip("short", 10)).toBe("short");
    const cut = clip("x".repeat(30_000), NOTIFY_MAX);
    expect([...cut]).toHaveLength(NOTIFY_MAX);
    expect(cut.endsWith("…")).toBe(true);
    expect(NOTIFY_MAX).toBeLessThan(20_000);
  });
});
