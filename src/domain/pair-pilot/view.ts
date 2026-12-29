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

/** How many recent files the file explorer lists first. */
export const RECENT_MAX = 8;

/** `path` moved to the front of the recent files (opened by you, or worked on by the agent). */
export function touchRecent(recent: readonly string[], path: string): string[] {
  return [path, ...recent.filter((p) => p !== path)].slice(0, RECENT_MAX);
}

/** The entries split for the file explorer: the recent ones that still exist (newest first), then the rest. */
export function recentFirst<T extends { path: string }>(entries: readonly T[], recent: readonly string[]): { recent: T[]; rest: T[] } {
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const first = recent.map((p) => byPath.get(p)).filter((e): e is T => e !== undefined);
  const taken = new Set(first.map((e) => e.path));
  return { recent: first, rest: entries.filter((e) => !taken.has(e.path)) };
}

/** A path matches when it contains every typed fragment, in order (case-insensitive). */
export function matchPath(path: string, query: string): boolean {
  const parts = query.toLowerCase().split(/\s+/).filter(Boolean);
  const p = path.toLowerCase();
  let at = 0;
  for (const part of parts) {
    const i = p.indexOf(part, at);
    if (i === -1) return false;
    at = i + part.length;
  }
  return true;
}

/** At the wheel, the search offers "Create <path>" for a typed path that is not a file yet. */
export function createCandidate(query: string, files: readonly string[]): string | null {
  const typed = query.trim();
  return typed && !files.includes(typed) ? typed : null;
}

/** One row of the file explorer (ADR 061): a group heading, a folder, a file, or (at the wheel) "Create <path>". */
export interface ExplorerRow {
  kind: "group" | "dir" | "file" | "create";
  /** The folder's or file's path ("" for a group heading); the new path for "create". */
  path: string;
  name: string;
  depth: number;
  open?: boolean;
  recent?: boolean;
  /** The file the editor shows. */
  current?: boolean;
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" }) || (a < b ? -1 : a > b ? 1 : 0);
const baseName = (x: string) => x.slice(x.lastIndexOf("/") + 1);
const ancestors = (f: string) => f.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

/**
 * The explorer's rows (ADR 061, ported from Kaksin): with no query, the recent
 * files that still exist under "Recent", then "All files" as a tree — folders
 * first, then files, alphabetically; a folder is open when expanded, or on the
 * way to the shown file (unless closed by hand). Searching: only the matching
 * files, every folder on their way open; at the wheel, "Create <path>".
 */
export function explorerRows(p: {
  files: readonly string[];
  recent: readonly string[];
  query: string;
  expanded: ReadonlySet<string>;
  current: string | null;
  create: string | null;
  collapsed?: ReadonlySet<string>;
}): ExplorerRow[] {
  const q = p.query.trim();
  const shown = q ? p.files.filter((f) => matchPath(f, q)) : [...p.files];
  const open = new Set(p.expanded);
  if (p.current) for (const a of ancestors(p.current)) if (!p.collapsed?.has(a)) open.add(a);
  if (q) for (const f of shown) for (const a of ancestors(f)) open.add(a);
  const out: ExplorerRow[] = [];
  if (!q) {
    const recent = recentFirst(p.files.map((path) => ({ path })), p.recent).recent.map((e) => e.path);
    if (recent.length) {
      out.push({ kind: "group", path: "", name: "Recent", depth: 0 });
      for (const r of recent) out.push({ kind: "file", path: r, name: r, depth: 0, recent: true, ...(r === p.current ? { current: true } : {}) });
      out.push({ kind: "group", path: "", name: "All files", depth: 0 });
    }
  }
  const dirs = new Map<string, Set<string>>();
  const filesIn = new Map<string, string[]>();
  for (const f of shown) {
    const parts = f.split("/");
    for (let i = 0; i < parts.length - 1; i++) {
      const parent = parts.slice(0, i).join("/");
      const set = dirs.get(parent) ?? new Set<string>();
      set.add(parts.slice(0, i + 1).join("/"));
      dirs.set(parent, set);
    }
    const dir = parts.slice(0, -1).join("/");
    filesIn.set(dir, [...(filesIn.get(dir) ?? []), f]);
  }
  const walk = (dir: string, depth: number) => {
    for (const d of [...(dirs.get(dir) ?? [])].sort((a, b) => byName(baseName(a), baseName(b)))) {
      const isOpen = open.has(d);
      out.push({ kind: "dir", path: d, name: baseName(d), depth, open: isOpen });
      if (isOpen) walk(d, depth + 1);
    }
    for (const f of (filesIn.get(dir) ?? []).sort((a, b) => byName(baseName(a), baseName(b)))) out.push({ kind: "file", path: f, name: baseName(f), depth, ...(f === p.current ? { current: true } : {}) });
  };
  walk("", 0);
  if (q && p.create) out.push({ kind: "create", path: p.create, name: `Create ${p.create}`, depth: 0 });
  return out;
}

/** The whole explorer tree as indented text (folders end in "/"), optionally filtered like its search: `pair.files`. */
export function explorerTreeText(files: readonly string[], query = ""): string {
  const all = new Set(files.flatMap(ancestors));
  return explorerRows({ files, recent: [], query, expanded: all, current: null, create: null })
    .map((r) => `${"  ".repeat(r.depth)}${r.name}${r.kind === "dir" ? "/" : ""}`)
    .join("\n");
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
export type PaneId = "changes" | "files" | "boards" | "chat" | "tools" | "settings" | "shortcuts" | "review";
const PANES: readonly PaneId[] = ["review", "changes", "files", "boards", "chat", "tools", "settings", "shortcuts"];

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

/** The agent strip's font size (px): its range and default. */
export const MIN_CAPTION_SIZE = 11;
export const MAX_CAPTION_SIZE = 28;
export const DEFAULT_CAPTION_SIZE = 15;

/** A stored font size for the agent strip, whole and in range; the default when unset or invalid. */
export function captionSize(stored: number | undefined): number {
  if (stored === undefined || !Number.isFinite(stored)) return DEFAULT_CAPTION_SIZE;
  return Math.min(MAX_CAPTION_SIZE, Math.max(MIN_CAPTION_SIZE, Math.round(stored)));
}

/** What a built-in tool is doing, from its tool note ("view a.js"), for the thinking card. */
export function waitLabel(note: string): { label: string; detail?: string } {
  const [tool = "", ...rest] = note.trim().split(/\s+/);
  const target = rest.join(" ");
  const withDetail = (label: string) => (target ? { label, detail: target } : { label });
  if (tool === "view") return withDetail("Reading a file…");
  if (tool === "grep") return withDetail("Searching…");
  if (tool === "glob") return withDetail("Finding files…");
  // The opened tool set (ADR 057).
  if (tool === "web_search") return withDetail("Searching the web…");
  if (tool === "web_fetch") return withDetail("Fetching a page…");
  if (tool === "mcp") return withDetail("Calling a tool…");
  if (tool === "task" || tool.endsWith("_agent") || tool === "list_agents") return { label: "Running a sub-agent…" };
  if (tool === "bash" || tool === "powershell") return withDetail("Running a command…");
  return { label: "Waiting for a tool…" };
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
    case "show_file":
      return `showed ${target ?? "a file"}`;
    default:
      return target ? `${tool} ${target}` : result.split("\n")[0]!;
  }
}

/** The agent's reasoning for the thinking card: in full (user-requested), plain, blank lines dropped; null when empty. */
export function reasoningText(text: string): string | null {
  const lines = text
    .split("\n")
    .map((l) => l.replace(/[*_`#>]+/g, "").trim())
    .filter(Boolean);
  return lines.length > 0 ? lines.join("\n") : null;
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
