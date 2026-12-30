import { useEffect, useMemo, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import type { Workstream } from "../domain/types";

const ACTIVE = new Set(["thinking", "tool_use", "responding"]);

export interface WorkstreamActivity {
  /** Workstreams whose session is in a turn of its own. */
  working: ReadonlySet<string>;
  /** Ones whose session finished its turn, with a background agent it started still at work. */
  background: ReadonlySet<string>;
  /** Ones whose agent finished while you were elsewhere, background agents included. */
  finished: ReadonlySet<string>;
}

function withMember(set: ReadonlySet<string>, id: string, member: boolean): ReadonlySet<string> {
  if (set.has(id) === member) return set;
  const next = new Set(set);
  if (member) next.add(id);
  else next.delete(id);
  return next;
}

/**
 * What each workstream's agents are doing, from the session poller and the
 * terminals' own bell. Shared by the sidebar and the topic page, so the two
 * never disagree.
 */
export function useWorkstreamActivity(workstreams: readonly Pick<Workstream, "id">[], activeWsId: string | null): WorkstreamActivity {
  const [working, setWorking] = useState<ReadonlySet<string>>(new Set());
  const [background, setBackground] = useState<ReadonlySet<string>>(new Set());
  const [rung, setRung] = useState<ReadonlySet<string>>(new Set());
  const previous = useRef<Record<string, string>>({});
  const activeRef = useRef(activeWsId);
  useEffect(() => { activeRef.current = activeWsId; }, [activeWsId]);

  const ring = (id: string) => setRung((prev) => withMember(prev, id, true));

  // Focusing a workstream answers its bell.
  useEffect(() => {
    if (!activeWsId) return;
    setRung((prev) => withMember(prev, activeWsId, false));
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
        setWorking((prev) => withMember(prev, id, ACTIVE.has(status)));
        setBackground((prev) => withMember(prev, id, status === "background_task"));
        if (status === "idle" && (ACTIVE.has(before) || before === "background_task") && id !== activeRef.current) ring(id);
      }));
    return () => { for (const stop of stops) void stop.then((dispose) => dispose()); };
  }, [ids]);

  // The terminal rings when the session's own turn ends; with a background
  // agent still at work, that bell waits for it.
  const finished = useMemo(() => new Set([...rung].filter((id) => !background.has(id))), [rung, background]);
  return { working, background, finished };
}
