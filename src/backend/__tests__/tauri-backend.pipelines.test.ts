import { describe, it, expect, vi, beforeEach } from "vitest";
import { TauriBackend } from "../tauri-backend";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invoke(...args),
}));

describe("TauriBackend Inbox (pipelines are configured in their threads now)", () => {
  let backend: TauriBackend;
  beforeEach(() => { invoke.mockReset(); backend = new TauriBackend(); });

  it("has no Pipelines dialog commands any more", () => {
    for (const gone of ["addPipelineWatch", "setPipelineWatchMode", "setPipelineTriage", "triagePipelineNow", "openTriageWorkstream"]) {
      expect((backend as unknown as Record<string, unknown>)[gone]).toBeUndefined();
    }
  });

  it("mutes and unmutes the Inbox through the native command", async () => {
    invoke.mockResolvedValue({ muted: true, until: null });
    await backend.setInboxMute(true, "2026-12-01T08:00:00Z");
    await backend.setInboxMute(false);
    expect(invoke.mock.calls).toEqual([
      ["set_inbox_mute", { muted: true, until: "2026-12-01T08:00:00Z" }],
      ["set_inbox_mute", { muted: false, until: null }],
    ]);
  });
});
