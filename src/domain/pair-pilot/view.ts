/** Pure view helpers for the Pair Pilot tile (ADR 051). */
import type { PairStatus } from "./types";

/** Below this tile width the transcript collapses into a drawer. */
export const NARROW_WIDTH = 760;

export type FileMarker = "typing" | "unfinished" | null;

/** The file list: workspace files plus files mid-work, which may not exist on disk yet. */
export function fileListEntries(files: readonly string[], editing: string | null, unfinished: readonly string[]): Array<{ path: string; marker: FileMarker }> {
  const all = new Set(files);
  if (editing) all.add(editing);
  for (const f of unfinished) all.add(f);
  return [...all].sort().map((path) => ({
    path,
    marker: path === editing ? "typing" : unfinished.includes(path) ? "unfinished" : null,
  }));
}

const LABELS: Record<PairStatus, string> = {
  idle: "Idle",
  thinking: "Thinking",
  speaking: "Speaking",
  typing: "Typing",
  running: "Running",
  waiting: "Waiting for you",
};

export function statusLabel(status: PairStatus, paused: boolean, stopping = false): string {
  if (stopping) return "Stopping";
  return paused ? "Paused" : LABELS[status];
}

/** A measured width of 0 means "not laid out yet", which is not narrow. */
export function isNarrow(width: number): boolean {
  return width > 0 && width < NARROW_WIDTH;
}
