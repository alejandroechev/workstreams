/**
 * Phone replies to a Pipeline workstream (ADR 064, D11). Each one has a
 * thread, `pipeline:<workstream id>`, published as a session the phone may
 * message: "run now" starts its pipeline, and while a run is going a message
 * answers the agent's question, or "approve" / "stop" the gate it waits at.
 * The thread's link names the open gate, so a reply the phone sent before the
 * run moved on is refused rather than acting on another gate.
 */
import type { Tile, Workstream } from "../domain/types";
import { linkRevision } from "./link-revision";

const PREFIX = "pipeline:";

function threadLink(threadId: string, gateId: string | null): string {
  return `${threadId}#${gateId ?? "none"}`;
}

export function workstreamOfThread(tileId: string): string | null {
  return tileId.startsWith(PREFIX) && tileId.length > PREFIX.length ? tileId.slice(PREFIX.length) : null;
}

/** One thread per Pipeline workstream, shaped as the session tiles the publisher reads. */
export function pipelineThreadTiles(workstreams: Workstream[], gates: ReadonlyMap<string, string | null>): Map<string, Tile[]> {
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
    reply(workstreamId: string, text: string, gateId: string | null): Promise<unknown>;
    /** The id of the gate its run waits at now, or null. */
    currentGate(workstreamId: string): Promise<string | null>;
  },
  target: { tileId: string; linkRevision: string; prompt: string },
  guard: () => void,
): Promise<void> {
  const workstreamId = workstreamOfThread(target.tileId);
  if (!workstreamId) throw new Error("That isn't a pipeline.");
  const gate = await deps.currentGate(workstreamId);
  // "run now" acts on no gate, so a reply made before a gate opened still starts nothing it shouldn't.
  if ((await linkRevision(target.tileId, threadLink(target.tileId, gate))) !== target.linkRevision) {
    throw new Error("That pipeline has moved on since the phone saw it. Look at it again.");
  }
  guard();
  await deps.reply(workstreamId, target.prompt, gate);
}
