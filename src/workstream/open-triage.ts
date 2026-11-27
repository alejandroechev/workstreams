import type { Backend } from "../backend/types";
import type { Tile } from "../domain/types";

export interface OpenTriageDeps {
  backend: Pick<Backend, "openTriageWorkstream" | "listTiles">;
  /** Re-reads the workstream list, so the new one is in the sidebar. */
  refreshWorkstreams(): Promise<void>;
  onTileCreated(tile: Tile): void;
  /** Switches to the workstream (mounting it starts the tile on its session). */
  select(workstreamId: string): void;
}

/**
 * Open in new workstream (ADR 047): the backend makes, once and atomically,
 * the triage's workstream (on its hidden worktree, or standalone at home)
 * with an ordinary Copilot tile resuming the triage's session; this switches
 * to it. A second click finds the same workstream and tile.
 */
export async function openTriage(deps: OpenTriageDeps, triageId: string): Promise<string> {
  const opened = await deps.backend.openTriageWorkstream(triageId);
  await deps.refreshWorkstreams();
  if (opened.created) {
    const tile = (await deps.backend.listTiles(opened.workstream_id)).find((t) => t.id === opened.tile_id);
    if (tile) deps.onTileCreated(tile);
  }
  deps.select(opened.workstream_id);
  return opened.workstream_id;
}
