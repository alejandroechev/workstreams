import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend } from "../../backend/memory-backend";
import { usePrInbox } from "../usePrInbox";

afterEach(() => vi.useRealTimers());

describe("global inbox snapshot subscription", () => {
  it("loads without an open inbox, observes later native/CLI changes and stops on unmount", async () => {
    vi.useFakeTimers();
    const backend = new MemoryBackend();
    const read = vi.spyOn(backend, "getPrInbox");
    const { result, unmount } = renderHook(() => usePrInbox(backend));
    await act(async () => {});
    expect(read).toHaveBeenCalledTimes(1);
    expect(result.current.loading).toBe(false);
    backend.seedPrInboxItems([]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(read).toHaveBeenCalledTimes(2);
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("surfaces read errors, retries and refreshes after configuration", async () => {
    vi.useFakeTimers();
    const backend = new MemoryBackend();
    const project = await backend.createProject("Repo", "/repo");
    await backend.updateProject(project.id, { git_remote: "https://dev.azure.com/o/p/_git/r" });
    vi.spyOn(backend, "getPrInbox").mockRejectedValueOnce(new Error("Database unavailable"));
    const { result } = renderHook(() => usePrInbox(backend));
    await act(async () => {});
    expect(result.current.error).toBe("Database unavailable");
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(result.current.error).toBeNull();
    await act(async () => { await result.current.configure(project.id, "both"); });
    expect(result.current.snapshot.repos[0].enabled).toBe(true);
    expect(result.current.snapshot.repos[0].mode).toBe("both");
    await expect(result.current.setRead("missing", true)).rejects.toThrow("not found");
    await expect(result.current.mute("missing")).rejects.toThrow("not found");
    await act(async () => { expect(await result.current.resetMutes()).toBe(0); });
  });

  it("does not overlap reads or apply a response after unmount", async () => {
    vi.useFakeTimers();
    const backend = new MemoryBackend();
    let resolve!: (value: { items: []; repos: []; mutes: [] }) => void;
    const read = vi.spyOn(backend, "getPrInbox").mockImplementation(() => new Promise((r) => { resolve = r; }));
    const { unmount } = renderHook(() => usePrInbox(backend));
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(read).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => { resolve({ items: [], repos: [], mutes: [] }); });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("pipelines through the inbox hook", () => {
  it("adds, re-modes and removes pipelines, refreshing the snapshot each time", async () => {
    const backend = new MemoryBackend();
    backend.seedPipelineDefinition({ organization: "o", project: "P", definition_id: 1, name: "Nightly" });
    const { result } = renderHook(() => usePrInbox(backend));
    await act(async () => {});
    let id = "";
    await act(async () => { id = (await result.current.addPipeline("https://dev.azure.com/o/P/_build?definitionId=1")).id; });
    expect(result.current.snapshot.pipelines).toEqual([expect.objectContaining({ id, name: "Nightly", mode: "failures" })]);
    await act(async () => { await result.current.setPipelineMode(id, "both"); });
    expect(result.current.snapshot.pipelines![0].mode).toBe("both");
    await act(async () => { await result.current.setPipelineRepo(id, "none"); });
    expect(result.current.snapshot.pipelines![0].repo_source).toBe("manual");
    await act(async () => { await result.current.removePipeline(id); });
    expect(result.current.snapshot.pipelines).toEqual([]);
  });

  it("triages a failed run now and shows the pipeline as triaging right away", async () => {
    const backend = new MemoryBackend();
    backend.seedPipelineDefinition({ organization: "o", project: "P", definition_id: 1, name: "Nightly" });
    const watch = await backend.addPipelineWatch("https://dev.azure.com/o/P/_build?definitionId=1", "failures");
    backend.finishPipelineRun(watch.id, { id: 3, number: "3", result: "failed", finished_at: "2100-01-01T00:00:00Z" });
    const { result } = renderHook(() => usePrInbox(backend));
    await act(async () => {});
    const item = result.current.snapshot.pipeline_items![0];
    let id = "";
    await act(async () => { id = await result.current.triageNow(item.id); });
    expect(result.current.snapshot.pipelines![0].last_triage).toMatchObject({ id, status: "running" });
    expect(result.current.snapshot.pipeline_items![0].is_read).toBe(false);
  });

  it("re-reads the snapshot on demand, so an agent's message shows at once", async () => {
    const backend = new MemoryBackend();
    const { result } = renderHook(() => usePrInbox(backend));
    await act(async () => {});
    backend.postAgentMessage("w", "t", "done", "Benchmarks finished");
    expect(result.current.snapshot.agent_messages ?? []).toEqual([]);
    await act(async () => { result.current.refresh(); });
    await act(async () => {});
    expect(result.current.snapshot.agent_messages!.map((m) => m.title)).toEqual(["Benchmarks finished"]);
  });

  it("sets a pipeline's report schedule and re-reads", async () => {
    const backend = new MemoryBackend();
    backend.seedPipelineDefinition({ organization: "o", project: "P", definition_id: 1, name: "CI" });
    const { id } = await backend.addPipelineWatch("https://dev.azure.com/o/P/_build?definitionId=1", "failure_report");
    const { result } = renderHook(() => usePrInbox(backend));
    await act(async () => {});
    await act(async () => { await result.current.setPipelineSchedule(id, "4h"); });
    expect(result.current.snapshot.pipelines![0].schedule_label).toBe("every 4 h");
  });

  it("mutes and unmutes the Inbox and re-reads", async () => {
    const backend = new MemoryBackend();
    const { result } = renderHook(() => usePrInbox(backend));
    await act(async () => {});
    await act(async () => { await result.current.setMute(true, null); });
    expect(result.current.snapshot.mute).toEqual({ muted: true, until: null });
    await act(async () => { await result.current.setMute(false); });
    expect(result.current.snapshot.mute?.muted).toBe(false);
  });

  it("sets a pipeline's triage and the triage cap, and re-reads", async () => {
    const backend = new MemoryBackend();
    backend.seedPipelineDefinition({ organization: "o", project: "P", definition_id: 1, name: "CI" });
    const p = await backend.addPipelineWatch("https://dev.azure.com/o/P/_build?definitionId=1", "failure_report");
    const { result } = renderHook(() => usePrInbox(backend));
    await act(async () => {});
    await act(async () => { await result.current.setPipelineTriage(p.id, "on"); });
    expect(result.current.snapshot.pipelines![0].triage).toBe("on");
    await act(async () => { await result.current.setTriageCap(3); });
    expect(result.current.snapshot.triage_cap).toBe(3);
  });
});
