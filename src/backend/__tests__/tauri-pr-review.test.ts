import { beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn();
let emit: ((e: { payload: { tileId: string } }) => void) | null = null;
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("@tauri-apps/api/event", () => ({ listen: async (_: string, h: typeof emit) => ((emit = h), () => (emit = null)) }));
import { TauriPrReview } from "../tauri-pr-review";

const target = { provider: "ado" as const, prId: 7, url: "u", title: "T", author: "A", base: "b", head: "h" };

describe("TauriPrReview", () => {
  beforeEach(() => invoke.mockReset().mockResolvedValue(null));

  it("sends the native commands what they take", async () => {
    const r = new TauriPrReview();
    await r.startRun("t", { root: "/w", target, models: { gpt: "g", claude: "c" }, cliCommand: null });
    expect(invoke).toHaveBeenLastCalledWith("pr_review_start_run", { tileId: "t", spec: { root: "/w", prId: 7, title: "T", base: "b", head: "h", models: { gpt: "g", claude: "c" }, cliCommand: null } });
    const comment = { path: "a", side: "new" as const, startLine: 1, endLine: 1, placement: "line" as const, text: "x" };
    await r.post("/w", target, comment);
    expect(invoke).toHaveBeenLastCalledWith("pr_review_post", { root: "/w", prId: 7, base: "b", head: "h", comment });
    await r.text("/w", target);
    expect(invoke).toHaveBeenLastCalledWith("pr_review_text", { root: "/w", prId: 7 });
  });

  it("tells only the tile whose review changed", async () => {
    const seen = vi.fn();
    const off = new TauriPrReview().onRunChanged("t", seen);
    await Promise.resolve();
    emit?.({ payload: { tileId: "other" } });
    emit?.({ payload: { tileId: "t" } });
    expect(seen).toHaveBeenCalledTimes(1);
    off();
    expect(emit).toBeNull();
  });
});
