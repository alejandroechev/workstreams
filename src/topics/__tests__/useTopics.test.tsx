import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MemoryBackend } from "../../backend/memory-backend";
import type { AgentAsk, AgentState } from "../../domain/start-workstream";
import { useAgentAsks, useTopics } from "../useTopics";

const listeners = new Map<string, Array<(e: { payload: unknown }) => void>>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (e: { payload: unknown }) => void) => {
    listeners.set(name, [...(listeners.get(name) ?? []), handler]);
    return () => {};
  }),
}));
const emit = (name: string, payload?: unknown) => act(async () => { for (const l of listeners.get(name) ?? []) l({ payload }); });

let backend: MemoryBackend;
beforeEach(() => { backend = new MemoryBackend(); listeners.clear(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

it("reloads topics when an agent changes one", async () => {
  const { result } = renderHook(() => useTopics(backend.topics()));
  await waitFor(() => expect(listeners.has("state-changed")).toBe(true));
  await backend.topics().create("Madrid");
  await emit("state-changed", { entity: "agent_message" });
  expect(result.current.topics).toEqual([]);
  await emit("state-changed", { entity: "topic" });
  await waitFor(() => expect(result.current.topics.map((t) => t.name)).toEqual(["Madrid"]));
});

it("asks an agent once it is free, exactly once", async () => {
  const ws = await backend.createWorkstream("Parent", "/w");
  let state: AgentState = "busy";
  let free = false;
  const port = backend.topics();
  const delivery = { stateOf: vi.fn(async () => state), type: vi.fn(async (ask: AgentAsk) => { if (free) { await port.markSending(ask.id); await port.markAsked(ask.id); } }), startWith: vi.fn(async (ask: AgentAsk) => { await port.queueAsk(ask.id, ask.tileId!); }) };
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { result } = renderHook(() => useAgentAsks(backend.topics(), delivery));
  await backend.topics().askForBrief({ goal: "x", parentWorkstreamId: ws.id, parentTileId: "t" });
  await act(() => result.current.refresh());
  await waitFor(() => expect(delivery.stateOf).toHaveBeenCalled());
  expect(delivery.type).not.toHaveBeenCalled();
  state = "idle";
  await act(() => vi.advanceTimersByTimeAsync(2600));
  expect(result.current.asks[0].status, "you started typing meanwhile: asked again later").toBe("waiting");
  free = true;
  delivery.type.mockClear();
  await act(() => vi.advanceTimersByTimeAsync(6000));
  expect(delivery.type).toHaveBeenCalledTimes(1);
  expect(result.current.asks[0].status).toBe("asked");

  state = "stopped";
  await backend.topics().askToFinish(ws.id, "other");
  await emit("agent-asks");
  await waitFor(() => expect(delivery.startWith).toHaveBeenCalledTimes(1));
});

it("says when one request can't be delivered, and still delivers the others", async () => {
  const [gone, fine] = [await backend.createWorkstream("Gone", "/g"), await backend.createWorkstream("Fine", "/f")];
  const port = backend.topics();
  const delivery = {
    stateOf: async (): Promise<AgentState> => "stopped",
    type: async () => {},
    startWith: async (ask: AgentAsk) => { if (ask.tileId === "gone") throw new Error("No longer open."); await port.queueAsk(ask.id, ask.tileId!); },
  };
  await port.askForBrief({ goal: "x", parentWorkstreamId: gone.id, parentTileId: "gone" });
  await port.askForBrief({ goal: "y", parentWorkstreamId: fine.id, parentTileId: "fine" });
  const { result } = renderHook(() => useAgentAsks(port, delivery));
  await waitFor(() => expect(result.current.asks.map((a) => [a.status, a.error ?? null])).toEqual([["failed", "No longer open."], ["asked", null]]));
});
