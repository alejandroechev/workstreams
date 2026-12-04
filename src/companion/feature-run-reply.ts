/**
 * Phone replies to a feature run's notifications (ADR 049, US-8). Each live
 * run that messages the phone has a thread, `feature-run:<id>`, published as
 * a session the phone may message; a message to it answers the agent's
 * question, or "approve" / "stop" the gate it waits at.
 */
import type { Tile } from "../domain/types";
import type { FeatureRun } from "../domain/feature-run-engine";
import { linkRevision } from "./link-revision";

const PREFIX = "feature-run:";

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
      config_json: JSON.stringify({ copilot_session_id: id }), created_at: new Date(run.createdAt).toISOString(),
      updated_at: new Date(run.updatedAt).toISOString(),
    };
    out.set(run.originWorkstreamId, [...(out.get(run.originWorkstreamId) ?? []), tile]);
  }
  return out;
}

export async function replyToFeatureRun(
  deps: { reply(runId: string, text: string): Promise<unknown> },
  target: { tileId: string; linkRevision: string; prompt: string },
  guard: () => void,
): Promise<void> {
  const runId = runIdOfThread(target.tileId);
  if (!runId) throw new Error("That isn't a feature run.");
  if ((await linkRevision(target.tileId, target.tileId)) !== target.linkRevision) {
    throw new Error("That feature run is no longer the one the phone saw.");
  }
  guard();
  await deps.reply(runId, target.prompt);
}
