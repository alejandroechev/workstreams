import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigPersister } from "../persist";

afterEach(() => vi.useRealTimers());

describe("ConfigPersister (f9)", () => {
  it("coalesces saves, and writes an urgent one at once", () => {
    vi.useFakeTimers();
    const writes: unknown[] = [];
    const p = new ConfigPersister((c) => writes.push(c), 400);
    p.save({ model: "a" });
    p.save({ model: "b" });
    expect(writes).toEqual([]);
    vi.advanceTimersByTime(400);
    expect(writes).toEqual([{ model: "b" }]);
    p.save({ model: "c" });
    p.save({ sessionId: "s1" }, true);
    expect(writes).toEqual([{ model: "b" }, { sessionId: "s1" }]);
    vi.advanceTimersByTime(1000);
    expect(writes).toHaveLength(2);
    p.flush();
    expect(writes).toHaveLength(2);
    p.save({ model: "d" });
    p.flush();
    expect(writes.slice(-1)[0]).toEqual({ model: "d" });
  });
});
