import { useEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { Workstream } from "../domain/types";

const ACTIVE = new Set(["thinking", "tool_use", "responding", "background_task"]);

export interface WorkstreamActivity {
  /** Workstreams with an agent at work. */
  working: ReadonlySet<string>;
  /** Ones whose agent finished while you were elsewhere. */
  finished: ReadonlySet<string>;
}

/**
 * What each workstream's agents are doing, from the session poller and the
 * terminals' own bell. Shared by the sidebar and the topic page, so the two
 * never disagree.
 */
export function useWorkstreamActivity(workstreams: readonly Pick<Workstream, "id">[], activeWsId: string | null): WorkstreamActivity {
  const [working, setWorking] = useState<ReadonlySet<string>>(new Set());
  const [finished, setFinished] = useState<ReadonlySet<string>>(new Set());
  const previous = useRef<Record<string, string>>({});
  const activeRef = useRef(activeWsId);
  useEffect(() => { activeRef.current = activeWsId; }, [activeWsId]);

  const ring = (id: string) => setFinished((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));

  // Focusing a workstream answers its bell.
  useEffect(() => {
    if (!activeWsId) return;
    setFinished((prev) => {
      if (!prev.has(activeWsId)) return prev;
      const next = new Set(prev);
      next.delete(activeWsId);
      return next;
    });
  }, [activeWsId]);

  // Two triggers coexist: the terminal's BEL fires at once, and the poller's
  // active-to-idle change catches a turn that ended without one.
  useEffect(() => {
    const onBell = (event: Event) => {
      const id = (event as CustomEvent<{ workstreamId?: string }>).detail?.workstreamId;
      if (id && id !== activeRef.current) ring(id);
    };
    window.addEventListener("workstream-bell", onBell);
    return () => window.removeEventListener("workstream-bell", onBell);
  }, []);

  const ids = workstreams.map((w) => w.id).join(",");
  useEffect(() => {
    if (!ids) return;
    const stops = ids.split(",").map((id) =>
      listen<string>(`workstream-activity-${id}`, (event) => {
        const status = event.payload;
        const before = previous.current[id];
        previous.current[id] = status;
        setWorking((prev) => {
          if (prev.has(id) === ACTIVE.has(status)) return prev;
          const next = new Set(prev);
          if (ACTIVE.has(status)) next.add(id);
          else next.delete(id);
          return next;
        });
        if (status === "idle" && ["thinking", "tool_use", "responding"].includes(before) && id !== activeRef.current) ring(id);
      }));
    return () => { for (const stop of stops) void stop.then((dispose) => dispose()); };
  }, [ids]);

  return { working, finished };
}
