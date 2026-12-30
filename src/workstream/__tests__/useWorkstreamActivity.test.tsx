import { beforeEach, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";

const listeners = vi.hoisted(() => new Map<string, (event: { payload: string }) => void>());
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: string }) => void) => {
    listeners.set(name, handler);
    return () => { listeners.delete(name); };
  }),
}));

import { useWorkstreamActivity } from "../useWorkstreamActivity";

const status = (id: string, payload: string) => act(() => listeners.get(`workstream-activity-${id}`)!({ payload }));
const bell = (workstreamId: string) => act(() => { window.dispatchEvent(new CustomEvent("workstream-bell", { detail: { workstreamId } })); });

beforeEach(() => listeners.clear());

it("tells who is working, and who finished while you were elsewhere", () => {
  const { result, rerender, unmount } = renderHook(({ active }) => useWorkstreamActivity([{ id: "a" }, { id: "b" }], active), { initialProps: { active: "a" as string | null } });
  status("a", "thinking");
  status("b", "tool_use");
  expect([...result.current.working]).toEqual(["a", "b"]);
  status("a", "idle");
  status("b", "idle");
  expect(result.current.working.size).toBe(0);
  expect([...result.current.finished], "you were looking at a").toEqual(["b"]);
  rerender({ active: "b" });
  expect(result.current.finished.size).toBe(0);
  bell("b");
  bell("a");
  expect([...result.current.finished]).toEqual(["a"]);
  unmount();
});

it("tells a background agent from the session's own turn, and rings once both are over", () => {
  const { result, unmount } = renderHook(() => useWorkstreamActivity([{ id: "a" }], null));
  status("a", "thinking");
  status("a", "background_task");
  bell("a");
  expect([...result.current.background]).toEqual(["a"]);
  expect(result.current.working.size).toBe(0);
  expect(result.current.finished.size, "an agent is still at work").toBe(0);
  status("a", "responding");
  expect(result.current.background.size).toBe(0);
  expect([...result.current.working]).toEqual(["a"]);
  status("a", "background_task");
  status("a", "idle");
  expect(result.current.background.size).toBe(0);
  expect([...result.current.finished]).toEqual(["a"]);
  unmount();
});
