import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useAppClosing } from "../useAppClosing";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

let report: (payload: { closed: number; total: number }) => void;
beforeEach(() => {
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  vi.mocked(listen).mockImplementation(async (_name, handler) => {
    report = (payload) => (handler as (event: { payload: unknown }) => void)({ payload });
    return () => {};
  });
});

it("shows it is closing at once, quits in the background once, and never counts back", async () => {
  const destroy = vi.fn(async () => {});
  const { result } = renderHook(() => useAppClosing(destroy));
  expect(result.current.closing).toBeNull();
  expect(result.current.isClosing()).toBe(false);
  await act(async () => { await Promise.all([result.current.closeApp(), result.current.closeApp()]); });
  expect(result.current.isClosing()).toBe(true);
  expect(result.current.closing).toEqual({ closed: 0, total: 0 });
  expect(vi.mocked(invoke).mock.calls).toEqual([["quit_app"]]);
  act(() => { report({ closed: 3, total: 5 }); report({ closed: 2, total: 5 }); });
  expect(result.current.closing).toEqual({ closed: 3, total: 5 });
  expect(destroy).not.toHaveBeenCalled();
});

it("closes the window itself when the backend can't quit", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.mocked(invoke).mockRejectedValue(new Error("no command"));
  const destroy = vi.fn(async () => {});
  const { result } = renderHook(() => useAppClosing(destroy));
  await act(() => result.current.closeApp());
  expect(destroy).toHaveBeenCalledOnce();
});
