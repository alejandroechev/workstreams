import { useEffect, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { runHeadline, type PipelineRun } from "../domain/pipeline-engine";
import type { PipelineAutomation } from "../domain/pipelines";
import type { PipelinesPort } from "../backend/types";
import type { PipelinePosition } from "../companion/pipeline-reply";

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

/** Each workstream's current run and its open gate, for its phone thread's link. */
export function pipelineGates(runs: PipelineRun[]): Map<string, PipelinePosition> {
  const out = new Map<string, PipelinePosition>();
  for (const run of [...runs].sort((a, b) => b.createdAt - a.createdAt)) {
    if (out.has(run.workstreamId) || run.status === "done" || run.status === "stopped") continue;
    out.set(run.workstreamId, { runId: run.id, gateId: run.engine.gate?.id ?? null });
  }
  return out;
}

/** Workstreams whose run is at work now: not waiting for you, paused or over. */
export function pipelinesRunning(runs: PipelineRun[]): Set<string> {
  return new Set(runs.filter((r) => r.status === "running" && !r.engine.paused).map((r) => r.workstreamId));
}

export interface PipelineState {
  headlines: Map<string, string>;
  gates: Map<string, PipelinePosition>;
  running: Set<string>;
}

/** Kept current from the backend's `pipeline-run` events. */
export function usePipelineHeadlines(port: Pick<PipelinesPort, "runs">): PipelineState {
  const [state, setState] = useState<PipelineState>({ headlines: new Map(), gates: new Map(), running: new Set() });
  useEffect(() => {
    let live = true;
    const load = () => port.runs().then((runs) => live && setState({ headlines: pipelineHeadlines(runs), gates: pipelineGates(runs), running: pipelinesRunning(runs) })).catch(() => undefined);
    void load();
    const off = listen("pipeline-run", () => void load());
    return () => {
      live = false;
      void off.then((u) => u());
    };
  }, [port]);
  return state;
}

/** The workstreams whose pipeline runs on its own, by id. */
export function useAutomations(port: Pick<PipelinesPort, "automations">): ReadonlyMap<string, PipelineAutomation> {
  const [automations, setAutomations] = useState<ReadonlyMap<string, PipelineAutomation>>(new Map());
  useEffect(() => {
    let live = true;
    const load = () => port.automations().then((all) => live && setAutomations(new Map(all.map((a) => [a.workstreamId, a])))).catch(() => undefined);
    void load();
    // A schedule or trigger changes with its workstream; one that failed too often pauses itself with an Inbox message.
    const offs = [
      listen<{ entity?: string }>("state-changed", (e) => { if (["workstream", "agent_message"].includes(e.payload?.entity ?? "")) void load(); }),
      listen("pipeline-run", () => void load()),
    ];
    return () => {
      live = false;
      for (const off of offs) void off.then((u) => u());
    };
  }, [port]);
  return automations;
}
