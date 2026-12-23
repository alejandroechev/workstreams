/**
 * Opening a file in a workstream's Repo Explorer from another tile.
 *
 * A tile that wants a file shown does not own an editor. It asks a Repo
 * Explorer tile to open it by firing an event the explorer filters by its own
 * tile id, so the other explorers stay where the user left them. When the
 * workstream has no explorer yet, a new one is created already pointing at the
 * file through its persisted view state (the same `viewState` the explorer
 * restores on mount).
 */

import type { TileType } from "./types";

export const EXPLORER_NAVIGATE_EVENT = "workstreams:explorer-navigate";

export interface ExplorerNavigatePayload {
  /** Which Repo Explorer should react. Others ignore the event. */
  readonly explorerTileId: string;
  /** Absolute path of the file to open. */
  readonly path: string;
}

export function dispatchExplorerNavigate(payload: ExplorerNavigatePayload): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<ExplorerNavigatePayload>(EXPLORER_NAVIGATE_EVENT, { detail: payload }),
  );
}

/** Subscribe to navigation requests. Returns an unsubscribe function. */
export function subscribeExplorerNavigate(
  handler: (payload: ExplorerNavigatePayload) => void,
): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (e: Event) => {
    const detail = (e as CustomEvent<ExplorerNavigatePayload>).detail;
    if (detail) handler(detail);
  };
  window.addEventListener(EXPLORER_NAVIGATE_EVENT, listener);
  return () => window.removeEventListener(EXPLORER_NAVIGATE_EVENT, listener);
}

/**
 * The Repo Explorer that should open a file: the focused tile when it is an
 * explorer, otherwise the workstream's first one in tile order. Null when the
 * workstream has none, and a new explorer must be added.
 */
export function explorerTileFor(
  tiles: ReadonlyArray<{ id: string; tile_type: TileType }>,
  tileOrder: ReadonlyArray<string>,
  focusedTileId: string | null,
): string | null {
  const explorers = new Set(tiles.filter((t) => t.tile_type === "file_explorer").map((t) => t.id));
  if (focusedTileId && explorers.has(focusedTileId)) return focusedTileId;
  return tileOrder.find((id) => explorers.has(id)) ?? tiles.find((t) => explorers.has(t.id))?.id ?? null;
}

/** `config_json` for a new Repo Explorer that opens on `path`. */
export function explorerConfigOpening(path: string): string {
  return JSON.stringify({ viewState: { activeTab: "files", filePath: path } });
}
