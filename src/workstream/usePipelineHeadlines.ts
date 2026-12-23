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

/** Kept current from the backend's `pipeline-run` events. */
export function usePipelineHeadlines(port: Pick<PipelinesPort, "runs">): Map<string, string> {
  const [headlines, setHeadlines] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    let live = true;
    const load = () => port.runs().then((runs) => live && setHeadlines(pipelineHeadlines(runs))).catch(() => undefined);
    void load();
    const off = listen("pipeline-run", () => void load());
    return () => {
      live = false;
      void off.then((u) => u());
    };
  }, [port]);
  return headlines;
}
