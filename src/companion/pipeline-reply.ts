/**
 * Phone replies to a Pipeline workstream (ADR 064, D11). Each one has a
 * thread, `pipeline:<workstream id>`, published as a session the phone may
 * message: "run now" starts its pipeline, and while a run is going a message
 * answers the agent's question, or "approve" / "stop" the gate it waits at.
 * The thread's link names the current run and its open gate, so a reply the
 * phone sent before the run moved on (or before another run started, whose
 * gate ids start again at g1) is refused rather than acting on it.
 */
import type { Tile, Workstream } from "../domain/types";
import { linkRevision } from "./link-revision";

const PREFIX = "pipeline:";

/** Where a workstream's pipeline is: its current run and the gate it waits at. */
export interface PipelinePosition {
  runId: string;
  gateId: string | null;
}

function threadLink(threadId: string, at: PipelinePosition | null): string {
  return at ? `${threadId}#${at.runId}#${at.gateId ?? "none"}` : `${threadId}#idle`;
}

export function workstreamOfThread(tileId: string): string | null {
  return tileId.startsWith(PREFIX) && tileId.length > PREFIX.length ? tileId.slice(PREFIX.length) : null;
}

/** One thread per Pipeline workstream, shaped as the session tiles the publisher reads. */
export function pipelineThreadTiles(workstreams: Workstream[], gates: ReadonlyMap<string, PipelinePosition>): Map<string, Tile[]> {
  const out = new Map<string, Tile[]>();
  for (const ws of workstreams) {
    if (ws.mode !== "pipeline" || ws.status === "archived") continue;
    const id = `${PREFIX}${ws.id}`;
    out.set(ws.id, [{
      id, workstream_id: ws.id, tile_type: "copilot_session", title: `Pipeline: ${ws.name}`,
      config_json: JSON.stringify({ copilot_session_id: threadLink(id, gates.get(ws.id) ?? null) }),
      created_at: ws.created_at, updated_at: ws.updated_at,
    }]);
  }
  return out;
}

export async function replyToPipeline(
  deps: {
    /** Acts on `runId` (refused if another run is current now), or, with none, may start one. */
    reply(workstreamId: string, text: string, gateId: string | null, runId: string | null): Promise<unknown>;
    /** Its current run and the gate it waits at, or null when none is going. */
    position(workstreamId: string): Promise<PipelinePosition | null>;
  },
  target: { tileId: string; linkRevision: string; prompt: string },
  guard: () => void,
): Promise<void> {
  const workstreamId = workstreamOfThread(target.tileId);
  if (!workstreamId) throw new Error("That isn't a pipeline.");
  const at = await deps.position(workstreamId);
  if ((await linkRevision(target.tileId, threadLink(target.tileId, at))) !== target.linkRevision) {
    throw new Error("That pipeline has moved on since the phone saw it. Look at it again.");
  }
  guard();
  await deps.reply(workstreamId, target.prompt, at?.gateId ?? null, at?.runId ?? null);
}
