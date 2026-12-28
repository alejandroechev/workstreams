import { useCallback, useState } from "react";

const KEY = "ws-sidebar-hidden";

/** Whether the left pane is hidden to give the workspace its room; remembered. */
export function useSidebarHidden() {
  const [hidden, setHidden] = useState(() => {
    try { return localStorage.getItem(KEY) === "1"; } catch { return false; }
  });
  const set = useCallback((next: (was: boolean) => boolean) => setHidden((was) => {
    const now = next(was);
    try { localStorage.setItem(KEY, now ? "1" : "0"); } catch { /* persistence is best-effort */ }
    return now;
  }), []);
  return { hidden, toggle: useCallback(() => set((was) => !was), [set]), show: useCallback(() => set(() => false), [set]) };
}
