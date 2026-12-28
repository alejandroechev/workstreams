import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it } from "vitest";
import { useSidebarHidden } from "../useSidebarHidden";

beforeEach(() => localStorage.clear());

it("hides and shows the pane, and remembers it", () => {
  const first = renderHook(() => useSidebarHidden());
  expect(first.result.current.hidden).toBe(false);
  act(() => first.result.current.toggle());
  expect(first.result.current.hidden).toBe(true);
  first.unmount();
  const second = renderHook(() => useSidebarHidden());
  expect(second.result.current.hidden).toBe(true);
  act(() => second.result.current.show());
  act(() => second.result.current.show());
  expect(second.result.current.hidden).toBe(false);
});
