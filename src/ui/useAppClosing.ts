import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

export interface ClosingProgress {
  closed: number;
  total: number;
}

/**
 * Closing the app: the backend stops the sessions in the background, says how
 * far it got (`app-closing`), and exits. `closing` is null until then.
 */
export function useAppClosing(destroyWindow: () => Promise<void>) {
  const [closing, setClosing] = useState<ClosingProgress | null>(null);
  const begun = useRef(false);

  useEffect(() => {
    // Also when the quit began elsewhere, not from this window.
    const off = listen<ClosingProgress>("app-closing", (event) => {
      begun.current = true;
      // Sessions end in any order and so do their events: never go back.
      setClosing((now) => ({ total: event.payload.total, closed: Math.max(now?.closed ?? 0, event.payload.closed) }));
    });
    return () => void off.then((stop) => stop());
  }, []);

  const closeApp = useCallback(async () => {
    if (begun.current) return;
    begun.current = true;
    setClosing({ closed: 0, total: 0 });
    try {
      await invoke("quit_app");
    } catch (error) {
      console.error("quit_app failed, closing the window instead:", error);
      await destroyWindow().catch((e) => console.error("window.destroy failed:", e));
    }
  }, [destroyWindow]);

  return { closing, closeApp, isClosing: useCallback(() => begun.current, []) };
}
