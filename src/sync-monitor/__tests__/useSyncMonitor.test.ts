import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend } from "../../backend/memory-backend";
import { useSyncMonitor } from "../useSyncMonitor";
import { emit } from "../../test-shims/tauri-event-shim";
import { cpu, vitals } from "./fixtures";
import { muteFor, type PipelineConfig } from "../../domain/pipelines";

vi.mock("@tauri-apps/api/event", () => import("../../test-shims/tauri-event-shim"));

const TWO_MIN = 2 * 60_000;
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-10-30T12:00:00Z")); });
afterEach(() => vi.useRealTimers());

async function tick(ms = TWO_MIN) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

/** The Sync server thread, as the Start dialog makes it (Pipeline mode, On an event). */
async function syncThread(b: MemoryBackend, key = ""): Promise<string> {
  const started = await b.topics().start({
    goal: "Watch the sync server", name: "Sync server", workMode: "pipeline", place: "folder",
    pipeline: { templateId: "sync-server", inputs: { key }, when: "event" },
  });
  return started.workstreamId;
}

/** Changes the thread's saved settings, as its settings form does. */
async function configure(b: MemoryBackend, ws: string, change: (c: PipelineConfig) => PipelineConfig) {
  const p = b.pipelines();
  await p.setSettings(ws, change((await p.settings(ws))!.config));
}

describe("useSyncMonitor", () => {
  it("does nothing without a sync server", async () => {
    const b = new MemoryBackend();
    await syncThread(b);
    const { result } = renderHook(() => useSyncMonitor(b));
    await tick(0);
    expect(result.current.state?.configured).toBe(false);
    expect((await b.syncMonitorState()).checks).toEqual([]);
  });

  it("checks nothing without a Sync server thread, and starts once one is made", async () => {
    const b = new MemoryBackend();
    b.seedSyncServer({ url: "https://sync.example" });
    const { result } = renderHook(() => useSyncMonitor(b));
    await tick(0);
    expect(result.current.state).toMatchObject({ configured: false, workstream_id: null, checks: [] });
    const ws = await syncThread(b);
    await act(async () => { await emit("state-changed", { entity: "workstream", id: ws }); });
    await tick(0);
    expect(result.current.state).toMatchObject({ configured: true, workstream_id: ws });
    expect(result.current.state?.checks).toHaveLength(1);
    await b.pipelines().pauseSchedule(ws, true);
    await tick();
    expect(result.current.state?.configured).toBe(false);
    expect(result.current.state?.checks).toHaveLength(1);
  });

  it("checks every two minutes, alerts once when the server is down twice, and once when it's back", async () => {
    const b = new MemoryBackend();
    b.seedSyncServer({ url: "https://sync.example" });
    const ws = await syncThread(b);
    const { result } = renderHook(() => useSyncMonitor(b));
    await tick(0);
    expect(result.current.state?.checks).toHaveLength(1);
    b.setSyncHealth("down");
    await tick();
    expect(b.syncNotifications()).toEqual([]);
    await tick();
    expect(b.syncNotifications().map((e) => [e.kind, e.event])).toEqual([["unreachable", "started"]]);
    await tick(3 * TWO_MIN);
    expect(b.syncNotifications()).toHaveLength(1);
    expect(result.current.state?.problems.map((p) => p.kind)).toEqual(["unreachable"]);
    b.setSyncHealth("ok");
    await tick();
    expect(b.syncNotifications().map((e) => e.event)).toEqual(["started", "resolved"]);
    expect((await b.pipelines().events(ws)).map((e) => e.title)).toEqual([
      "Resolved: Sync server unreachable (No answer within 10 s)", "Sync server unreachable (No answer within 10 s)",
    ]);
    expect(result.current.state?.problems).toEqual([]);
  });

  it("reads vitals with the thread's key, applies its thresholds, and respects its mutes", async () => {
    const b = new MemoryBackend();
    b.seedSyncServer({ url: "https://sync.example", monitorKey: "m", vitals: cpu(85) });
    const ws = await syncThread(b, "m");
    const { result } = renderHook(() => useSyncMonitor(b));
    await tick(0);
    expect(result.current.state?.has_key).toBe(true);
    await tick();
    await tick();
    expect(b.syncNotifications().map((e) => e.kind)).toEqual(["cpu"]);
    await configure(b, ws, (c) => ({ ...c, thresholds: { cpuPercent: 90 } }));
    await tick();
    expect(b.syncNotifications().map((e) => e.event)).toEqual(["started", "resolved"]);
    await configure(b, ws, (c) => muteFor(c, "cpu", Date.now()));
    b.setSyncVitals(cpu(95));
    await tick(3 * TWO_MIN);
    expect(b.syncNotifications()).toHaveLength(2);
    expect(result.current.state?.problems.map((p) => p.kind)).toEqual(["cpu"]);
    expect(Object.keys(result.current.state?.mutes ?? {})).toEqual(["cpu"]);
  });

  it("never alerts twice when a change and a check overlap", async () => {
    const b = new MemoryBackend();
    b.seedSyncServer({ url: "https://sync.example", monitorKey: "m", vitals: vitals({ disk: { freeBytes: 2 ** 30, totalBytes: 2 ** 34 } }) });
    const ws = await syncThread(b, "m");
    renderHook(() => useSyncMonitor(b));
    await act(async () => {
      await Promise.all([emit("state-changed", { entity: "workstream", id: ws }), vi.advanceTimersByTimeAsync(0), emit("state-changed", { entity: "workstream", id: ws })]);
    });
    await tick(0);
    expect(b.syncNotifications().map((e) => e.kind)).toEqual(["disk"]);
    expect(await b.pipelines().events(ws)).toHaveLength(1);
  });

  it("doesn't alert for a kind muted while the evaluation was running", async () => {
    const b = new MemoryBackend();
    b.seedSyncServer({ url: "https://sync.example", monitorKey: "m", vitals: vitals({ disk: { freeBytes: 2 ** 30, totalBytes: 2 ** 34 } }) });
    const ws = await syncThread(b, "m");
    const read = b.syncMonitorState.bind(b);
    vi.spyOn(b, "syncMonitorState").mockImplementationOnce(async () => {
      const snapshot = await read();
      await configure(b, ws, (c) => muteFor(c, "disk", Date.now()));
      return snapshot;
    });
    renderHook(() => useSyncMonitor(b));
    await tick(0);
    expect(b.syncNotifications()).toEqual([]);
    expect(await b.pipelines().events(ws)).toEqual([]);
  });

  it("delivers nothing while the Inbox is muted", async () => {
    const b = new MemoryBackend();
    b.seedSyncServer({ url: "https://sync.example" });
    const ws = await syncThread(b);
    await b.setInboxMute(true);
    renderHook(() => useSyncMonitor(b));
    b.setSyncHealth("down");
    await tick(0);
    await tick();
    expect((await b.syncMonitorState()).problems.map((p) => p.kind)).toEqual(["unreachable"]);
    expect(b.syncNotifications()).toEqual([]);
    expect(await b.pipelines().events(ws)).toEqual([]);
  });

  it("rereads when the thread's settings change", async () => {
    const b = new MemoryBackend();
    b.seedSyncServer({ url: "https://sync.example" });
    const ws = await syncThread(b);
    const { result } = renderHook(() => useSyncMonitor(b));
    await tick(0);
    await configure(b, ws, (c) => muteFor(c, "disk", Date.now()));
    await act(async () => { await emit("state-changed", { entity: "workstream", id: ws }); });
    await tick(0);
    expect(Object.keys(result.current.state?.mutes ?? {})).toEqual(["disk"]);
  });

  it("names the phone companion's current and retired documents from this laptop's settings", async () => {
    const b = new MemoryBackend();
    const docs = [
      { docId: "3VX8", appName: null, sizeBytes: 27_000, growthBytes24h: 0, modifiedAt: "" },
      { docId: "2kBad", appName: "Workstreams Companion", sizeBytes: 3_400_000, growthBytes24h: 0, modifiedAt: "" },
    ];
    b.seedSyncServer({ url: "https://sync.example", monitorKey: "m", vitals: vitals({ docs }) });
    await syncThread(b, "m");
    const companionDocs = vi.fn(async () => ({ current: "automerge:3VX8", retired: ["automerge:2kBad"] }));
    const { result } = renderHook(() => useSyncMonitor(b, { companionDocs }));
    await tick(0);
    expect(result.current.state?.checks[result.current.state.checks.length - 1]?.vitals?.docs.map((d) => d.appName)).toEqual([
      "Workstreams Companion", "Workstreams Companion (retired)",
    ]);
  });
});

