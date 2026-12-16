/**
 * Which Pair Pilot tiles are mid-turn, for the workstream list's green
 * "pairing" dot. The tiles report it; the sidebar subscribes.
 */
export interface PairRunning {
  set(tileId: string, running: boolean): void;
  /** The running tile ids; a new set after each change. */
  ids(): ReadonlySet<string>;
  subscribe(listener: () => void): () => void;
}

export function createPairRunning(): PairRunning {
  let current: ReadonlySet<string> = new Set();
  const listeners = new Set<() => void>();
  return {
    set(tileId, running) {
      if (current.has(tileId) === running) return;
      const next = new Set(current);
      if (running) next.add(tileId);
      else next.delete(tileId);
      current = next;
      for (const l of [...listeners]) l();
    },
    ids: () => current,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export const pairRunning = createPairRunning();

/** Workstreams with a Pair Pilot tile, and those whose pairing is mid-turn. */
export function runningWorkstreams(
  tilesByWs: ReadonlyMap<string, ReadonlyArray<{ id: string; tile_type: string }>>,
  runningTiles: ReadonlySet<string>,
): { pairing: Set<string>; running: Set<string> } {
  const pairing = new Set<string>();
  const running = new Set<string>();
  for (const [wsId, tiles] of tilesByWs) {
    for (const t of tiles) {
      if (t.tile_type !== "pair_pilot") continue;
      pairing.add(wsId);
      if (runningTiles.has(t.id)) running.add(wsId);
    }
  }
  return { pairing, running };
}
