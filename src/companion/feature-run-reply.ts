/**
 * Phone replies to a feature run's notifications (ADR 049, US-8). Each live
 * run that messages the phone has a thread, `feature-run:<id>`, published as
 * a session the phone may message; a message to it answers the agent's
 * question, or "approve" / "stop" the gate it waits at. The thread's link
 * names the open gate, so a reply the phone sent before the run moved on is
 * refused rather than acting on another gate.
 */
import type { Tile } from "../domain/types";
import type { FeatureRun } from "../domain/feature-run-engine";
import { linkRevision } from "./link-revision";

const PREFIX = "feature-run:";

function threadLink(run: FeatureRun | null, threadId: string, gateId: string | null): string {
  return `${threadId}#${gateId ?? run?.engine.gate?.id ?? "none"}`;
}

export function runIdOfThread(tileId: string): string | null {
  return tileId.startsWith(PREFIX) ? tileId.slice(PREFIX.length) : null;
}

/** Reply targets per origin workstream, shaped as the session tiles the publisher reads. */
export function featureRunThreadTiles(runs: FeatureRun[]): Map<string, Tile[]> {
  const out = new Map<string, Tile[]>();
  for (const run of runs) {
    if (run.status === "done" || run.status === "stopped" || run.config.phone === "none") continue;
    const id = `${PREFIX}${run.id}`;
    const tile: Tile = {
      id, workstream_id: run.originWorkstreamId, tile_type: "copilot_session", title: `Feature run: ${run.name}`,
      config_json: JSON.stringify({ copilot_session_id: threadLink(run, id, null) }), created_at: new Date(run.createdAt).toISOString(),
      updated_at: new Date(run.updatedAt).toISOString(),
    };
    out.set(run.originWorkstreamId, [...(out.get(run.originWorkstreamId) ?? []), tile]);
  }
  return out;
}

export async function replyToFeatureRun(
  deps: {
    reply(runId: string, text: string, gateId: string | null): Promise<unknown>;
    /** The id of the gate the run waits at now, or null. */
    currentGate(runId: string): Promise<string | null>;
  },
  target: { tileId: string; linkRevision: string; prompt: string },
  guard: () => void,
): Promise<void> {
  const runId = runIdOfThread(target.tileId);
  if (!runId) throw new Error("That isn't a feature run.");
  const gate = await deps.currentGate(runId);
  if ((await linkRevision(target.tileId, threadLink(null, target.tileId, gate))) !== target.linkRevision) {
    throw new Error("That feature run has moved on since the phone saw it. Look at it again.");
  }
  guard();
  await deps.reply(runId, target.prompt, gate);
}
