/**
 * The Pair Pilot timeline (ADR 052): everything the tile showed, stamped with
 * a timeline clock, so a playhead can replay any moment. The live edge is the
 * timeline's "now"; the clock stands still while the live agent is held
 * (paused, or the navigator is rewound), so catching up is always possible.
 * In memory for the tile's lifetime. Pure and clock-injected.
 */
import type { Clock } from "./pacing";

export type TimelineInput =
  /** An edit starts: `content` is what it types over; `original` the file before it (null: it did not exist), when that differs. */
  | { kind: "open"; path: string; content: string; original?: string | null }
  | { kind: "saved" | "rollback"; path: string; content: string }
  | { kind: "insert"; path: string; at: number; text: string }
  | { kind: "delete"; path: string; from: number; to: number }
  | { kind: "highlight"; path: string; from: number; to: number }
  | { kind: "sentence"; text: string }
  | { kind: "sentence_end" }
  | { kind: "command"; id: string; command: string }
  | { kind: "output"; id: string; data: string }
  | { kind: "exit"; id: string; code: number | null; timedOut: boolean; killed: boolean }
  | { kind: "navigator"; text: string }
  | { kind: "question"; text: string };

export type TimelineEvent = TimelineInput & { t: number };

type EditorEvent = Extract<TimelineEvent, { path: string }>;

export interface TimelineDoc {
  path: string;
  content: string;
  /** The agent's caret, or null when it is not typing. */
  caret: number | null;
  highlight: { from: number; to: number } | null;
}

/** A file at a moment: a known version, known not to exist yet, or no history for it (never edited this lifetime). */
export type FileVersion = { state: "known"; content: string } | { state: "absent" } | { state: "unknown" };

export type SubtitleRole = "agent" | "navigator" | "question";
export interface Subtitle {
  role: SubtitleRole;
  text: string;
}

export interface CommandState {
  id: string;
  command: string;
  output: string;
  code: number | null;
  done: boolean;
  timedOut: boolean;
  killed: boolean;
}

export type MarkerKind = "edit" | "command" | "question";
export interface TimelineMarker {
  t: number;
  kind: MarkerKind;
  label: string;
}

const EDITOR_KINDS = new Set(["open", "saved", "rollback", "insert", "delete", "highlight"]);
const SNAPSHOT_KINDS = new Set(["open", "saved", "rollback"]);

function isEditor(e: TimelineEvent): e is EditorEvent {
  return EDITOR_KINDS.has(e.kind);
}

/** m:ss of a duration. */
export function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** The index just past the last event at or before `t` (events are in time order). */
function upTo<T extends { t: number }>(events: readonly T[], t: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (events[mid]!.t <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export class Timeline {
  private readonly origin: number;
  private frozenMs = 0;
  private frozenSince: number | null = null;
  private readonly all: TimelineEvent[] = [];
  private readonly editor: EditorEvent[] = [];
  private readonly byPath = new Map<string, EditorEvent[]>();
  /** Each file as it was before the agent first touched it (null: it did not exist). */
  private readonly baselines = new Map<string, string | null>();

  constructor(private readonly clock: Clock) {
    this.origin = clock.now();
  }

  /** The live edge: timeline time, which stands still while frozen. */
  now(): number {
    const frozen = this.frozenMs + (this.frozenSince === null ? 0 : this.clock.now() - this.frozenSince);
    return this.clock.now() - this.origin - frozen;
  }

  freeze(): void {
    if (this.frozenSince === null) this.frozenSince = this.clock.now();
  }

  unfreeze(): void {
    if (this.frozenSince === null) return;
    this.frozenMs += this.clock.now() - this.frozenSince;
    this.frozenSince = null;
  }

  get events(): readonly TimelineEvent[] {
    return this.all;
  }

  /** Records an event at the live edge; returns its time. */
  record(input: TimelineInput): number {
    const e = { ...input, t: this.now() } as TimelineEvent;
    this.all.push(e);
    if (isEditor(e)) {
      this.editor.push(e);
      let list = this.byPath.get(e.path);
      if (!list) {
        this.byPath.set(e.path, (list = []));
        if (e.kind === "open") this.baselines.set(e.path, e.original !== undefined ? e.original : e.content);
      }
      list.push(e);
    }
    return e.t;
  }

  /** Beat times: a sentence starts, an edit starts, a command ends. */
  beats(): number[] {
    const out: number[] = [];
    for (const e of this.all) {
      if (e.kind !== "sentence" && e.kind !== "open" && e.kind !== "exit") continue;
      if (out[out.length - 1] !== e.t) out.push(e.t);
    }
    return out;
  }

  markers(): TimelineMarker[] {
    const commands = new Map<string, string>();
    const out: TimelineMarker[] = [];
    for (const e of this.all) {
      if (e.kind === "open") out.push({ t: e.t, kind: "edit", label: e.path });
      else if (e.kind === "navigator") out.push({ t: e.t, kind: "question", label: e.text });
      else if (e.kind === "command") commands.set(e.id, e.command);
      else if (e.kind === "exit") out.push({ t: e.t, kind: "command", label: `${commands.get(e.id) ?? ""} → exit ${e.code ?? "?"}` });
    }
    return out;
  }

  /** Every file the agent showed. */
  paths(): string[] {
    return [...this.byPath.keys()].sort();
  }

  hasFile(path: string): boolean {
    return this.byPath.has(path);
  }

  /** The agent's file at `t` (or `path`'s), rebuilt from the latest snapshot before it. */
  docAt(t: number, path?: string): TimelineDoc | null {
    const events = path === undefined ? this.editor : this.byPath.get(path);
    if (!events) return null;
    const end = upTo(events, t);
    if (end === 0) return null;
    const target = events[end - 1]!.path;
    const list = this.byPath.get(target)!;
    const last = upTo(list, t);
    let start = last - 1;
    while (start > 0 && !SNAPSHOT_KINDS.has(list[start]!.kind)) start--;
    let doc: TimelineDoc = { path: target, content: "", caret: null, highlight: null };
    for (let i = start; i < last; i++) doc = applyEditor(doc, list[i]!);
    return doc;
  }

  /** `path` at `t`: before its first edit, what it was then (or that it did not exist); never touched: unknown. */
  versionAt(path: string, t: number): FileVersion {
    const doc = this.docAt(t, path);
    if (doc) return { state: "known", content: doc.content };
    if (!this.baselines.has(path)) return { state: "unknown" };
    const before = this.baselines.get(path)!;
    return before === null ? { state: "absent" } : { state: "known", content: before };
  }

  fileAt(path: string, t: number): string | null {
    return this.docAt(t, path)?.content ?? null;
  }

  subtitleAt(t: number): Subtitle | null {
    const end = upTo(this.all, t);
    let sentence: Extract<TimelineEvent, { kind: "sentence" }> | null = null;
    let sentenceOver = false;
    let navigator: Extract<TimelineEvent, { kind: "navigator" }> | null = null;
    // Scanning back, whichever is met first is the later event (times can tie while the clock stands still).
    let navigatorLater = false;
    for (let i = end - 1; i >= 0; i--) {
      const e = this.all[i]!;
      if (e.kind === "question" && !navigator) return { role: "question", text: e.text };
      if (e.kind === "navigator" && !navigator) {
        navigator = e;
        navigatorLater = !sentence;
      }
      if (e.kind === "sentence_end" && !sentence) sentenceOver = true;
      if (e.kind === "sentence" && !sentence) sentence = e;
      if (navigator && sentence) break;
    }
    if (navigator && navigatorLater) return { role: "navigator", text: navigator.text };
    if (sentence && !sentenceOver) return { role: "agent", text: sentence.text };
    return null;
  }

  /** The latest command at `t`, until the agent starts editing again. */
  commandAt(t: number): CommandState | null {
    const end = upTo(this.all, t);
    let start = -1;
    for (let i = end - 1; i >= 0; i--) {
      const e = this.all[i]!;
      if (e.kind === "open") return null;
      if (e.kind === "command") {
        start = i;
        break;
      }
    }
    if (start < 0) return null;
    const first = this.all[start] as Extract<TimelineEvent, { kind: "command" }>;
    const cmd: CommandState = { id: first.id, command: first.command, output: "", code: null, done: false, timedOut: false, killed: false };
    for (let i = start + 1; i < end; i++) {
      const e = this.all[i]!;
      if (e.kind === "output" && e.id === cmd.id) cmd.output += e.data;
      else if (e.kind === "exit" && e.id === cmd.id) Object.assign(cmd, { code: e.code, done: true, timedOut: e.timedOut, killed: e.killed });
    }
    return cmd;
  }

  /** Sentences that start after `from` and at or before `to`. */
  sentencesIn(from: number, to: number): Array<Extract<TimelineEvent, { kind: "sentence" }>> {
    const out: Array<Extract<TimelineEvent, { kind: "sentence" }>> = [];
    for (let i = upTo(this.all, from); i < this.all.length && this.all[i]!.t <= to; i++) {
      const e = this.all[i]!;
      if (e.kind === "sentence") out.push(e);
    }
    return out;
  }
}

function applyEditor(doc: TimelineDoc, e: EditorEvent): TimelineDoc {
  const c = doc.content;
  switch (e.kind) {
    case "open":
      return { path: e.path, content: e.content, caret: e.content.length, highlight: null };
    case "saved":
    case "rollback":
      return { path: e.path, content: e.content, caret: null, highlight: null };
    case "insert":
      return { ...doc, content: c.slice(0, e.at) + e.text + c.slice(e.at), caret: e.at + e.text.length, highlight: null };
    case "delete":
      return { ...doc, content: c.slice(0, e.from) + c.slice(e.to), caret: e.from };
    case "highlight":
      return { ...doc, highlight: { from: e.from, to: e.to } };
  }
}

export type Direction = 1 | -1;
export type PlaySpeed = 1 | 2 | 4 | 8;

/**
 * The playhead: live (following the edge) or at a past time, with a speed
 * and a direction. Positions are timeline times; `live` is the current edge.
 */
export class Playback {
  private at: number | null = null;
  speed: PlaySpeed = 1;
  direction: Direction = 1;

  get behind(): boolean {
    return this.at !== null;
  }

  position(live: number): number {
    return this.at === null ? live : Math.min(this.at, live);
  }

  behindMs(live: number): number {
    return live - this.position(live);
  }

  seek(t: number, live: number): void {
    if (t >= live) this.live();
    else this.at = Math.max(0, t);
  }

  /**
   * `n` beats back (negative) or forward, in one move: back past the first
   * beat is the start, forward past the last is live.
   */
  step(timeline: Timeline, n: number, live: number): void {
    if (n === 0 || (n > 0 && this.at === null)) return;
    const here = this.position(live);
    const beats = timeline.beats();
    // Index of the first beat after `here` (binary search).
    let lo = 0;
    let hi = beats.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (beats[mid]! <= here) lo = mid + 1;
      else hi = mid;
    }
    if (n < 0) {
      // The last beat strictly before `here`.
      const prev = beats[lo - 1] === here ? lo - 2 : lo - 1;
      const target = prev + n + 1;
      this.seek(target < 0 ? 0 : beats[target]!, live);
    } else {
      const target = lo + n - 1;
      this.seek(target >= beats.length ? live : beats[target]!, live);
    }
  }

  /** Fast forward / rewind: 2x, 4x, 8x in that direction, round again. */
  cycle(dir: Direction, live: number): void {
    if (dir > 0 && this.at === null) return this.live();
    if (this.at === null) this.at = live;
    this.speed = this.direction === dir && this.speed !== 1 ? (this.speed === 8 ? 2 : ((this.speed * 2) as PlaySpeed)) : 2;
    this.direction = dir;
  }

  /** A speed and direction directly; forward at live stays live at 1x. */
  set(speed: PlaySpeed, dir: Direction, live: number): void {
    if (dir > 0 && this.at === null) return this.normal();
    if (this.at === null) this.at = live;
    this.speed = speed;
    this.direction = dir;
  }

  /** Play: 1x forward. */
  normal(): void {
    this.speed = 1;
    this.direction = 1;
  }

  live(): void {
    this.at = null;
    this.normal();
  }

  /** Moves by `realMs` of playing at the current speed; forward stops at live (1x), reverse at 0. */
  tick(realMs: number, live: number): { from: number; to: number; reachedLive: boolean; reachedStart: boolean } {
    if (this.at === null) return { from: live, to: live, reachedLive: false, reachedStart: false };
    const from = this.position(live);
    const to = from + realMs * this.speed * this.direction;
    if (to >= live) {
      this.live();
      return { from, to: live, reachedLive: true, reachedStart: false };
    }
    if (to <= 0) {
      this.at = 0;
      return { from, to: 0, reachedLive: false, reachedStart: true };
    }
    this.at = to;
    return { from, to, reachedLive: false, reachedStart: false };
  }
}
