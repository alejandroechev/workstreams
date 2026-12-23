import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { runHeadline, type PipelineRun } from "../domain/pipeline-engine";
import type { PipelinesPort } from "../backend/types";

/** Each workstream's current pipeline run as the sidebar names it (E1): its step, "Waiting for you", "Paused" or "Failed". */
export function pipelineHeadlines(runs: PipelineRun[]): Map<string, string> {
  const out = new Map<string, string>();
  const newest = [...runs].sort((a, b) => b.createdAt - a.createdAt);
  for (const run of newest) {
    if (out.has(run.workstreamId) || run.status === "done" || run.status === "stopped") continue;
    out.set(run.workstreamId, runHeadline(run));
  }
  return out;
}

/** Each workstream's current run's open gate, for its phone thread's link. */
export function pipelineGates(runs: PipelineRun[]): Map<string, string | null> {
  const out = new Map<string, string | null>();
  for (const run of [...runs].sort((a, b) => b.createdAt - a.createdAt)) {
    if (out.has(run.workstreamId) || run.status === "done" || run.status === "stopped") continue;
    out.set(run.workstreamId, run.engine.gate?.id ?? null);
  }
  return out;
}

export interface PipelineState {
  headlines: Map<string, string>;
  gates: Map<string, string | null>;
}

/** Kept current from the backend's `pipeline-run` events. */
export function usePipelineHeadlines(port: Pick<PipelinesPort, "runs">): PipelineState {
  const [state, setState] = useState<PipelineState>({ headlines: new Map(), gates: new Map() });
  useEffect(() => {
    let live = true;
    const load = () => port.runs().then((runs) => live && setState({ headlines: pipelineHeadlines(runs), gates: pipelineGates(runs) })).catch(() => undefined);
    void load();
    const off = listen("pipeline-run", () => void load());
    return () => {
      live = false;
      void off.then((u) => u());
    };
  }, [port]);
  return state;
}
