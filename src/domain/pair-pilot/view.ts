/** Pure view helpers for the Pair Pilot tile (ADR 051, ADR 052). */
import { DEFAULT_SPEED, MAX_SPEED, MIN_SPEED } from "./pacing";
import type { PairStatus } from "./types";
import { lineChanges, splitLines } from "./diff";

/** Below this tile width an open pane overlays the editor instead of narrowing it. */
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

/** The right rail's panes; at most one is open. Changes is open by default (ADR 054). */
export type PaneId = "changes" | "chat" | "tools" | "settings";
const PANES: readonly PaneId[] = ["changes", "chat", "tools", "settings"];

/** Clicking a rail icon: opens its pane, replacing another, or closes it when already open. */
export function togglePane(open: PaneId | null, clicked: PaneId): PaneId | null {
  return open === clicked ? null : clicked;
}

/** A persisted pane; never set means Changes (open by default), null means closed. */
export function readPane(value: unknown): PaneId | null {
  if (value === undefined) return "changes";
  return PANES.includes(value as PaneId) ? (value as PaneId) : null;
}

/** "1×", "0.75×". */
export function speedLabel(speed: number): string {
  return `${speed}×`;
}

/** The player bar's label: "Paused", or the speed and what is happening ("1× · Speaking"). */
export function playerStatus(p: { paused: boolean; stopping: boolean; status: PairStatus; behind: boolean; speed: number; pending?: "command" | "write" | null }): string {
  if (p.stopping) return "Stopping";
  // A rewind waits for a command or a save to finish (ADR 052).
  if (p.pending === "command") return "Rewind after command finishes…";
  if (p.pending === "write") return "Rewind after save…";
  if (p.paused) return "Paused";
  return `${speedLabel(p.speed)} · ${p.behind ? "Replaying" : LABELS[p.status]}`;
}

/** The base typing speed (what 1× means), in the slider's range; v1's Instant (0) is the fastest. */
export function baseSpeed(stored: number | undefined): number {
  if (stored === undefined || !Number.isFinite(stored)) return DEFAULT_SPEED;
  if (stored <= 0) return MAX_SPEED;
  return Math.min(MAX_SPEED, Math.max(MIN_SPEED, stored));
}

export type PlayerKeyAction =
  | { kind: "playPause" }
  | { kind: "speed"; delta: 1 | -1 }
  | { kind: "restartEdit" }
  | { kind: "nextEdit" }
  | { kind: "live" }
  | { kind: "change"; dir: 1 | -1 }
  /** Take the wheel, take it now, or hand back (ADR 055). */
  | { kind: "wheel" }
  | { kind: "none" };

type KeyLike = { code: string; altKey: boolean; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean };

/**
 * The player's keys while the tile is focused (ADR 054; they win over the ask
 * box's word jumps and the app's Alt+arrow tile navigation): Option+Space
 * plays or pauses, Option+−/= slower/faster, Option+← the start of this edit
 * (twice: the previous one), Option+→ the next edit, Option+L live,
 * Option+↓/↑ the next or previous change mark, Option+H take the wheel
 * (ADR 055). Matched on the physical key,
 * since Option changes `key` on macOS. A held key is swallowed ("none"),
 * except the change jumps. Null: not a player key.
 */
export function playerKey(e: KeyLike & { repeat: boolean }): PlayerKeyAction | null {
  if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return null;
  let action: PlayerKeyAction;
  switch (e.code) {
    case "Space":
      action = { kind: "playPause" };
      break;
    case "Minus":
      action = { kind: "speed", delta: -1 };
      break;
    case "Equal":
      action = { kind: "speed", delta: 1 };
      break;
    case "ArrowLeft":
      action = { kind: "restartEdit" };
      break;
    case "ArrowRight":
      action = { kind: "nextEdit" };
      break;
    case "KeyL":
      action = { kind: "live" };
      break;
    case "KeyH":
      action = { kind: "wheel" };
      break;
    case "ArrowDown":
      return { kind: "change", dir: 1 };
    case "ArrowUp":
      return { kind: "change", dir: -1 };
    default:
      return null;
  }
  return e.repeat ? { kind: "none" } : action;
}

/** The tile's "Open file…" switcher: Cmd+P on macOS, Ctrl+P elsewhere (ADR 054). */
export function quickOpenKey(e: KeyLike, mac: boolean): boolean {
  if (e.code !== "KeyP" || e.altKey || e.shiftKey) return false;
  return mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/** What a built-in tool is doing, from its tool note ("view a.js"), for the thinking card. */
export function waitLabel(note: string): string {
  const [tool = "", ...rest] = note.trim().split(/\s+/);
  const target = rest.join(" ");
  if (tool === "view") return target ? `Reading ${target}…` : "Reading a file…";
  if (tool === "grep") return target ? `Searching for \`${target}\`…` : "Searching…";
  if (tool === "glob") return target ? `Finding \`${target}\`…` : "Finding files…";
  // The opened tool set (ADR 057).
  if (tool === "web_search") return "Searching the web…";
  if (tool === "web_fetch") return target ? `Fetching ${target}…` : "Fetching a page…";
  if (tool === "mcp") return target ? `Calling ${target}…` : "Calling a tool…";
  if (tool === "task" || tool.endsWith("_agent") || tool === "list_agents") return "Running a sub-agent…";
  if (tool === "bash" || tool === "powershell") return target ? `Running \`${target}\`…` : "Running a command…";
  return "Waiting for a tool…";
}

/** What the agent did last, for the thinking card's "after: …" (ADR 054). */
export function lastActionLabel(tool: string, target: string | undefined, result: string): string {
  if (/^(INTERRUPTED|SKIPPED)/.test(result)) return "your interruption";
  switch (tool) {
    case "run_command": {
      const code = /finished: exit code (-?\d+|null)/.exec(result)?.[1];
      return `${target ?? "command"} → ${/TIMED OUT/.test(result) ? "timed out" : `exit ${code ?? "?"}`}`;
    }
    case "type_code":
      return `typed ${target ?? "a file"}`;
    case "replace_code":
      return `edited ${target ?? "a file"}`;
    case "say":
      return "spoke";
    case "ask_navigator":
      return "your answer";
    default:
      return target ? `${tool} ${target}` : result.split("\n")[0]!;
  }
}

/** The latest line of the model's reasoning summary, without markdown, at most 120 chars; null when empty. */
export function latestReasoningLine(text: string): string | null {
  const lines = text
    .split("\n")
    .map((l) => l.replace(/[*_`#>]+/g, "").trim())
    .filter(Boolean);
  const last = lines[lines.length - 1];
  if (!last) return null;
  return last.length > 120 ? `${last.slice(0, 119)}…` : last;
}

/** One segment of the chapter timeline: its span and the chapters merged into it (none: before the first edit). */
export interface ChapterSegment {
  from: number;
  to: number;
  chapters: number[];
}

/**
 * The timeline as chapter segments (ADR 054), YouTube-style: before the first
 * edit, then one per edit until the next. A segment narrower than `minFrac`
 * of the timeline merges into the next (the last one into the previous).
 */
export function chapterSegments(chapters: ReadonlyArray<{ index: number; t: number }>, live: number, minFrac = 0.015): ChapterSegment[] {
  if (live <= 0) return [];
  const out: ChapterSegment[] = [];
  const first = chapters[0];
  if (!first || first.t > 0) out.push({ from: 0, to: first ? Math.min(first.t, live) : live, chapters: [] });
  let acc: ChapterSegment | null = null;
  chapters.forEach((c, i) => {
    const to = Math.min(chapters[i + 1]?.t ?? live, live);
    acc = acc ? { from: acc.from, to, chapters: [...acc.chapters, c.index] } : { from: Math.min(c.t, live), to, chapters: [c.index] };
    if ((acc.to - acc.from) / live >= minFrac) {
      out.push(acc);
      acc = null;
    }
  });
  const rest = acc as ChapterSegment | null;
  if (rest) {
    const prev = out[out.length - 1];
    if (prev && prev.chapters.length > 0) out[out.length - 1] = { from: prev.from, to: rest.to, chapters: [...prev.chapters, ...rest.chapters] };
    else out.push(rest);
  }
  return out;
}

/** How much of a beat (the card's pause, the narration) has been shown at `now`: 0..1. */
export function ringProgress(since: number, now: number, ms: number): number {
  if (ms <= 0) return 1;
  return Math.min(1, Math.max(0, (now - since) / ms));
}

/** The first `max` lines an edit changed, as they read after it: a chapter's code preview. */
export function chapterPreview(before: string, after: string, max = 3): string[] {
  const lines = splitLines(after).map((l) => l.replace(/\r?\n$/, ""));
  const out: string[] = [];
  for (const c of lineChanges(before, after)) {
    for (let n = c.startLine; n <= c.endLine && out.length < max; n++) out.push(lines[n - 1] ?? "");
    if (out.length >= max) break;
  }
  return out;
}

/** An edit's changes as a small diff: + added, ~ changed, − removed lines (at most `max`). */
export function miniDiff(before: string, after: string, max = 4): Array<{ sign: "+" | "~" | "−"; text: string }> {
  const lines = splitLines(after).map((l) => l.replace(/\r?\n$/, ""));
  const out: Array<{ sign: "+" | "~" | "−"; text: string }> = [];
  for (const c of lineChanges(before, after)) {
    if (c.kind === "deleted") for (const r of c.removed) out.push({ sign: "−", text: r });
    // Changed in place as far as there were old lines; past them, added.
    else for (let n = c.startLine; n <= c.endLine; n++) out.push({ sign: n - c.startLine < c.removed.length ? "~" : "+", text: lines[n - 1] ?? "" });
    if (out.length >= max) break;
  }
  return out.slice(0, max);
}
