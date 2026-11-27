import type { Backend } from "../backend/types";
import type { Tile } from "../domain/types";
import { parseCopilotSessionConfig } from "../domain/tile-config";

export interface OpenTriageDeps {
  backend: Pick<Backend, "openTriageWorkstream" | "listTiles" | "createTile">;
  /** Re-reads the workstream list, so the new one is in the sidebar. */
  refreshWorkstreams(): Promise<void>;
  onTileCreated(tile: Tile): void;
  /** Switches to the workstream (mounting it starts the tile on its session). */
  select(workstreamId: string): void;
}

/**
 * Open in new workstream (ADR 047): the triage's workstream, made once on
 * its hidden worktree (or standalone at home), with an ordinary Copilot tile
 * resuming the triage's session; then switches to it. A second click finds
 * the same workstream and its tile, and makes nothing.
 */
export async function openTriage(deps: OpenTriageDeps, triageId: string): Promise<string> {
  const opened = await deps.backend.openTriageWorkstream(triageId);
  await deps.refreshWorkstreams();
  const tiles = await deps.backend.listTiles(opened.workstream_id);
  const resuming = tiles.some((tile) => {
    if (tile.tile_type !== "copilot_session") return false;
    const config = parseCopilotSessionConfig(tile.config_json) as { copilot_session_id?: string | null; resume_by_id?: string | null };
    return config.copilot_session_id === opened.session_id || config.resume_by_id === opened.session_id;
  });
  if (!resuming) {
    const config = JSON.stringify({
      session_name: opened.name, copilot_session_id: opened.session_id, cwd: opened.directory,
      is_resumed: true, resume_by_id: opened.session_id, created_at: new Date().toISOString(),
    });
    deps.onTileCreated(await deps.backend.createTile(opened.workstream_id, "copilot_session", opened.name, config));
  }
  deps.select(opened.workstream_id);
  return opened.workstream_id;
}
