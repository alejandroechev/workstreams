/**
 * The Pair Pilot timeline (ADR 052): everything the tile showed, stamped with
 * a timeline clock, so a playhead can replay any moment. The live edge is the
 * timeline's "now"; the clock stands still while the live agent is held
 * (paused, or the navigator is rewound), so catching up is always possible.
 * In memory for the tile's lifetime. Pure and clock-injected.
 */
import type { Clock } from "./pacing";
import { diffStat, lineChanges } from "./diff";
import { parseScene, setLabelInScene } from "./sketch";
import { sceneChanges } from "./sketch-draw";
import type { BoardType } from "./boards";

export type TimelineInput =
  /** An edit starts: `content` is what it types over; `original` the file before it (null: it did not exist), when that differs. */
  | { kind: "open"; path: string; content: string; original?: string | null; boardType?: BoardType }
  | { kind: "saved" | "rollback"; path: string; content: string }
  | { kind: "insert"; path: string; at: number; text: string }
  | { kind: "delete"; path: string; from: number; to: number }
  | { kind: "highlight"; path: string; from: number; to: number }
  /** The file was deleted (the delete_file tool): absent from here on. */
  | { kind: "removed"; path: string }
  /** show_file (user-requested): the agent points at these lines (null: the file, no outline). */
  | { kind: "focus"; path: string; startLine: number | null; endLine: number | null }
  /** A Sketch board's scene as it is drawn (ADR 062), and a label being typed in it. */
  | { kind: "scene"; path: string; content: string; focus?: string[] }
  | { kind: "label"; path: string; id: string; text: string }
  /** show_board: elements (or a region) of a Sketch board pointed at; it ends like show_file's outline. */
  | { kind: "point"; path: string; ids?: string[]; region?: { x: number; y: number; width: number; height: number } }
  /** `reasoning`: the agent's reasoning summary, read as narration (shown "Thinking: …"). */
  | { kind: "sentence"; text: string; reasoning?: boolean }
  | { kind: "sentence_end" }
  | { kind: "command"; id: string; command: string }
  | { kind: "output"; id: string; data: string }
  | { kind: "exit"; id: string; code: number | null; timedOut: boolean; killed: boolean }
  | { kind: "navigator"; text: string }
  | { kind: "question"; text: string }
  /** An edit begins (ADR 054): its chapter card. `previous`: the file of the edit before it. */
  | ({ kind: "chapter" } & ChapterInfo)
  /** The edit's beat: its card (the pause), its narration, then its typing. `ms`: the beat's expected length. */
  | { kind: "phase"; phase: EditPhase; ms?: number }
  /** One of the agent's other tools (ADR 057): web, MCP, a sub-agent — what it was asked, then its (truncated) result. */
  | { kind: "tool"; id: string; tool: string; text: string; args: string }
  | { kind: "tool_end"; id: string; success: boolean; result: string };

/** "end": the edit stopped before typing (an interruption, a Stop, an error). */
export type EditPhase = "card" | "narrate" | "type" | "end";
/** What the change marks compare against (ADR 054). */
export type ChangeBaseline = "session" | "message" | "edit";
/** `draw`, `change`, `erase`: a step on a Sketch board (ADR 062). */
/** `show`: a review's finding (ADR 069): lines pointed at, nothing changed. */
export type EditMode = "replace" | "new" | "overwrite" | "append" | "delete" | "draw" | "change" | "erase" | "show";

/** What a chapter card says about an edit. */
export interface ChapterInfo {
  file: string;
  title: string;
  mode: EditMode;
  /** The target lines (1-based) in the file as the edit starts. */
  startLine: number;
  endLine: number;
  /** The previous edit was in another file: the card is a file switch. */
  switched: boolean;
  previous: string | null;
  explanation: string;
  /** The lines it will add, remove and change in place, for the card. */
  plan?: { added: number; removed: number; modified: number };
  /** The navigator's edit while driving (ADR 055); unset: the agent's. */
  author?: "navigator";
}

/** One edit as a chapter of the timeline: when it starts and ends, and what it changed. */
export interface Chapter extends ChapterInfo {
  /** 1-based. */
  index: number;
  t: number;
  /** When the next chapter starts; null for the last one. */
  end: number | null;
  /** The file as the edit started, and as it left it (or as it is so far). */
  before: string;
  after: string;
  added: number;
  removed: number;
}

/** The card or narration of the edit at a moment, with when that beat began. */
export interface EditStage {
  chapter: Chapter;
  phase: "card" | "narrate";
  since: number;
  ms: number;
}

export type TimelineEvent = TimelineInput & { t: number };

type EditorEvent = Exclude<Extract<TimelineEvent, { path: string }>, { kind: "point" }>;
/** An editor event, with or without its time. */
export type EditorInput = Exclude<Extract<TimelineInput, { path: string }>, { kind: "point" }>;

export interface TimelineDoc {
  path: string;
  content: string;
  /** The agent's caret, or null when it is not typing. */
  caret: number | null;
  highlight: { from: number; to: number } | null;
  /** A Sketch board: the elements being drawn (the view follows them). */
  focus?: string[];
}

/** A file at a moment: a known version, known not to exist yet, or no history for it (never edited this lifetime). */
export type FileVersion = { state: "known"; content: string } | { state: "absent" } | { state: "unknown" };

export type SubtitleRole = "agent" | "navigator" | "question" | "reasoning";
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

export type MarkerKind = "edit" | "command" | "question" | "tool";

/** One of the agent's other tools at a moment (ADR 057). */
export interface ToolStep {
  id: string;
  tool: string;
  text: string;
  args: string;
  result: string | null;
  done: boolean;
  success: boolean | null;
}
export interface TimelineMarker {
  t: number;
  kind: MarkerKind;
  label: string;
}

const EDITOR_KINDS = new Set(["open", "saved", "rollback", "insert", "delete", "highlight", "removed", "scene", "label"]);
const SNAPSHOT_KINDS = new Set(["open", "saved", "rollback", "removed", "scene"]);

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
  /** The navigator's messages: their times and indexes in `all`. */
  private readonly navigators: Array<{ t: number; i: number }> = [];
  /** Where each chapter event is in `all`. */
  private readonly chapterAt_: number[] = [];
  /** Chapters that have ended (a later one started), built once. */
  private readonly finished: Chapter[] = [];
  /** The last chapter, kept up to date frame by frame (review #5). */
  private active: ActiveChapter | null = null;
  /** The navigator's chapter of each file in each drive (ADR 055): drive and path → chapter index. */
  private readonly navChapters = new Map<string, number>();
  /** Each board path's type as its frames last had it (ADR 062): a board renamed or deleted since replays as what it was. */
  private readonly boardTypes = new Map<string, BoardType>();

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
    if (e.kind === "chapter") {
      this.chapterAt_.push(this.all.length);
      if (this.active) this.finished.push(this.chapterOf(this.active, e.t, true));
      this.active = { head: e, index: this.chapterAt_.length, before: null, doc: null, stat: null, statAt: -Infinity, dirty: true, cached: null, cachedLength: -1 };
    }
    if (e.kind === "navigator") this.navigators.push({ t: e.t, i: this.all.length });
    this.all.push(e);
    const a = this.active;
    if (a && isEditor(e) && e.path === a.head.file) {
      if (a.doc === null && e.kind === "open") a.before = e.content;
      if (a.doc !== null || e.kind === "open") a.doc = applyEditor(a.doc ?? { path: e.path, content: "", caret: null, highlight: null }, e);
      // A settled file gets exact stats at once.
      if (e.kind === "saved" || e.kind === "rollback" || e.kind === "removed") a.dirty = true;
    }
    if (isEditor(e)) {
      if (e.kind === "open" && e.boardType) this.boardTypes.set(e.path, e.boardType);
      else if (e.kind === "scene" || e.kind === "label") this.boardTypes.set(e.path, "sketch");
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

  /**
   * The navigator saved a file while driving (ADR 055): the first save of a
   * file in a drive starts its navigator chapter (`before` is the file as
   * the drive found it, null: created); later saves update that chapter.
   */
  recordNavigatorSave(drive: number, path: string, before: string | null, content: string, boardType?: BoardType): void {
    const key = `${drive}\u0000${path}`;
    const lines = boardType === "sketch" ? { startLine: 1, endLine: 1 } : changedLines(before ?? "", content);
    const index = this.navChapters.get(key);
    if (index === undefined) {
      this.record({ kind: "chapter", author: "navigator", file: path, title: "Your edit", mode: before === null ? "new" : "overwrite", ...lines, switched: false, previous: null, explanation: "" });
      this.navChapters.set(key, this.chapterAt_.length);
      const board = boardType ? { boardType } : {};
      this.record(before === null ? { kind: "open", path, content: "", original: null, ...board } : { kind: "open", path, content: before, ...board });
      this.record({ kind: "saved", path, content });
      return;
    }
    this.record({ kind: "saved", path, content });
    if (this.active?.index === index) {
      this.active.lines = lines;
      return;
    }
    const ch = this.finished[index - 1];
    if (!ch) return;
    const stat = changeStat(ch.before, content);
    this.finished[index - 1] = { ...ch, ...lines, after: content, added: stat.added, removed: stat.removed };
  }

  /** The navigator's edits of `path` (its chapters) up to `t`, for the change marks' author. */
  navigatorEdits(path: string, t: number): Array<{ before: string; after: string }> {
    const out: Array<{ before: string; after: string }> = [];
    for (const c of this.chapters()) {
      if (c.t > t) break;
      if (c.author === "navigator" && c.file === path) out.push({ before: c.before, after: c.after });
    }
    return out;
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
      else if (e.kind === "tool") out.push({ t: e.t, kind: "tool", label: e.text });
      else if (e.kind === "focus") {
        // show_file's open is not an edit: one "Showed" marker instead.
        const last = out[out.length - 1];
        if (last?.kind === "edit" && last.label === e.path && last.t === e.t) out.pop();
        out.push({ t: e.t, kind: "tool", label: `Showed ${e.path}${linesLabel(e.startLine, e.endLine, " · ")}` });
      }
      else if (e.kind === "point") {
        // show_board's open is not an edit either.
        const last = out[out.length - 1];
        if (last?.kind === "edit" && last.label === e.path && last.t === e.t) out.pop();
        const what = e.ids?.length ? `${e.ids.length} element${e.ids.length === 1 ? "" : "s"}` : "a region";
        out.push({ t: e.t, kind: "tool", label: `Showed ${e.path} · ${what}` });
      } else if (e.kind === "command") commands.set(e.id, e.command);
      else if (e.kind === "exit") out.push({ t: e.t, kind: "command", label: `${commands.get(e.id) ?? ""} → exit ${e.code ?? "?"}` });
    }
    return out;
  }

  /** Every edit as a chapter (ADR 054), in order. */
  chapters(): Chapter[] {
    const a = this.active;
    if (!a) return [...this.finished];
    if (a.cachedLength !== this.all.length || !a.cached) {
      a.cached = this.chapterOf(a, null, false);
      a.cachedLength = this.all.length;
    }
    return [...this.finished, a.cached];
  }

  /**
   * A chapter from its running state. Its +/− lines are exact when it ends or
   * its file settles; while it is typed they are refreshed at most every
   * {@link STATS_THROTTLE_MS} (a full line diff per frame is too slow, review #5).
   */
  private chapterOf(a: ActiveChapter, end: number | null, final: boolean): Chapter {
    const before = a.before ?? "";
    const after = a.doc?.content ?? before;
    const now = this.clock.now();
    if (final || a.dirty || a.stat === null || now - a.statAt >= STATS_THROTTLE_MS) {
      const stat = changeStat(before, after);
      a.stat = { added: stat.added, removed: stat.removed };
      a.statAt = now;
      a.dirty = false;
    }
    const { kind: _kind, t, ...info } = a.head;
    return { ...info, ...(a.lines ?? {}), index: a.index, t, end, before, after, added: a.stat.added, removed: a.stat.removed };
  }

  /** The chapter the playhead is in: the latest one starting at or before `t`. */
  chapterAt(t: number): Chapter | null {
    const all = this.chapters();
    let found: Chapter | null = null;
    for (const c of all) {
      if (c.t > t) break;
      found = c;
    }
    return found;
  }

  /** The edit's card or narration showing at `t`; null once it types (or outside any edit). */
  editStageAt(t: number): EditStage | null {
    const end = upTo(this.all, t);
    for (let i = end - 1; i >= 0; i--) {
      const e = this.all[i]!;
      // An edit that was rolled back or saved before typing (Enter, Stop) has ended its stage (review #3).
      if (e.kind === "rollback" || e.kind === "saved") return null;
      if (e.kind === "chapter") {
        // At the very start of a chapter its card may be stamped a moment later: it shows already.
        for (let k = i + 1; k < this.all.length && this.all[k]!.kind !== "chapter"; k++) {
          const p = this.all[k]!;
          if (p.kind !== "phase") continue;
          const chapter = this.chapterAt(e.t);
          return p.phase === "card" && chapter ? { chapter, phase: "card", since: p.t, ms: p.ms ?? 0 } : null;
        }
        return null;
      }
      if (e.kind !== "phase") continue;
      if (e.phase === "type" || e.phase === "end") return null;
      const chapter = this.chapterAt(t);
      return chapter ? { chapter, phase: e.phase, since: e.t, ms: e.ms ?? 0 } : null;
    }
    return null;
  }

  /**
   * What the change marks compare `path` against at `t` (ADR 054): the file
   * before the agent first touched it ("session"), as it was at my last
   * message ("message"), or as the edit at `t` — or the file's latest edit
   * before it — started ("edit"). "" when it did not exist; null when there
   * is no history to compare with.
   */
  baselineFor(path: string, t: number, mode: ChangeBaseline): string | null {
    const session = (): string | null => {
      if (!this.baselines.has(path)) return null;
      return this.baselines.get(path) ?? "";
    };
    if (mode === "session") return session();
    if (mode === "message") {
      for (let i = upTo(this.all, t) - 1; i >= 0; i--) {
        const e = this.all[i]!;
        if (e.kind !== "navigator") continue;
        const v = this.versionAt(path, e.t);
        return v.state === "known" ? v.content : v.state === "absent" ? "" : null;
      }
      return session();
    }
    let found: Chapter | null = null;
    for (const c of this.chapters()) {
      if (c.t > t) break;
      if (c.file === path) found = c;
    }
    return found ? found.before : null;
  }

  /**
   * Which event `baselineFor(path, t, mode)` resolves to, as a key: the same
   * key means the same baseline (review #7), so it can be cached by it rather
   * than by a time bucket.
   */
  baselineKey(path: string, t: number, mode: ChangeBaseline): string {
    const session = `session:${path}:${this.baselines.has(path) ? 1 : 0}`;
    if (mode === "session") return session;
    if (mode === "message") {
      const k = upTo(this.navigators, t) - 1;
      return k < 0 ? session : `message:${path}:${this.navigators[k]!.i}`;
    }
    let found: Chapter | null = null;
    for (const c of this.chapters()) {
      if (c.t > t) break;
      if (c.file === path) found = c;
    }
    return found ? `edit:${path}:${found.index}:${found.before.length}` : `edit:${path}:none`;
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
    const list = this.byPath.get(path);
    const k = list ? upTo(list, t) : 0;
    if (list && k > 0 && list[k - 1]!.kind === "removed") return { state: "absent" };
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
    if (sentence && !sentenceOver) return { role: sentence.reasoning ? "reasoning" : "agent", text: sentence.text };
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

  /** What show_file points at, at `t`: until the agent's next editor step, edit, command, tool or question. */
  focusAt(t: number): { path: string; startLine: number | null; endLine: number | null } | null {
    const end = upTo(this.all, t);
    let asked = false;
    for (let i = end - 1; i >= 0; i--) {
      const e = this.all[i]!;
      // A review's finding stays outlined while you decide on it (ADR 069).
      if (e.kind === "focus") return asked && this.chapterAt(e.t)?.mode !== "show" ? null : { path: e.path, startLine: e.startLine, endLine: e.endLine };
      if (e.kind === "question") {
        asked = true;
        continue;
      }
      if (FOCUS_ENDS.has(e.kind)) return null;
    }
    return null;
  }

  /** show_board's outline at `t` (null: none): until the next editor step, edit, command, tool or question, like show_file's. */
  pointAt(t: number): { path: string; ids?: string[]; region?: { x: number; y: number; width: number; height: number } } | null {
    const end = upTo(this.all, t);
    for (let i = end - 1; i >= 0; i--) {
      const e = this.all[i]!;
      if (e.kind === "point") return { path: e.path, ...(e.ids ? { ids: e.ids } : {}), ...(e.region ? { region: e.region } : {}) };
      if (e.kind === "focus" || FOCUS_ENDS.has(e.kind)) return null;
    }
    return null;
  }

  /** A board path's type at `t`: from its latest frame at or before `t` that says (a name reused for another type replays right). */
  boardTypeAt(path: string, t: number): BoardType | undefined {
    const list = this.byPath.get(path) ?? [];
    for (let i = upTo(list, t) - 1; i >= 0; i--) {
      const e = list[i]!;
      if (e.kind === "scene" || e.kind === "label") return "sketch";
      if (e.kind === "open" && e.boardType) return e.boardType;
    }
    return undefined;
  }

  /** A board path's type as its frames last had it (undefined: none seen). */
  boardType(path: string): BoardType | undefined {
    return this.boardTypes.get(path);
  }

  /** The latest tool step at `t` (ADR 057), until the agent edits or runs a command again. */
  toolAt(t: number): ToolStep | null {
    const end = upTo(this.all, t);
    for (let i = end - 1; i >= 0; i--) {
      const e = this.all[i]!;
      if (e.kind === "open" || e.kind === "command") return null;
      if (e.kind !== "tool") continue;
      const step: ToolStep = { id: e.id, tool: e.tool, text: e.text, args: e.args, result: null, done: false, success: null };
      // Its result, once known (replayed, it shows from the step's start); done only from its end.
      for (let k = i + 1; k < this.all.length; k++) {
        const x = this.all[k]!;
        if (x.kind === "tool_end" && x.id === e.id) {
          Object.assign(step, { result: x.result, success: x.success, done: k < end });
          break;
        }
      }
      return step;
    }
    return null;
  }

  /**
   * A file the agent changed outside the shared editor (a shell command,
   * ADR 057): its own step — a chapter with the file before (null: it did
   * not exist) and after, no typing — so it is marked and replays.
   */
  /** A file the agent deleted (delete_file): a "Deleted" chapter removing every line it held (`before`; null: unknown). */
  recordFileDelete(path: string, before: string | null, title: string): void {
    const lines = Math.max(1, (before ?? "").split("\n").length - ((before ?? "").endsWith("\n") ? 1 : 0));
    const removed = before ? lines : 0;
    this.record({ kind: "chapter", file: path, title, mode: "delete", startLine: 1, endLine: lines, plan: { added: 0, removed, modified: 0 }, switched: false, previous: null, explanation: "" });
    this.record({ kind: "open", path, content: before ?? "" });
    this.record({ kind: "removed", path });
  }

  /** The file of the chapter just opened (a delete's card) is now gone. */
  recordRemoved(path: string): void {
    this.record({ kind: "removed", path });
  }

  recordFileChange(path: string, before: string | null, after: string, title: string): void {
    this.record({ kind: "chapter", file: path, title, mode: before === null ? "new" : "overwrite", ...changedLines(before ?? "", after), switched: false, previous: null, explanation: "" });
    this.record(before === null ? { kind: "open", path, content: "", original: null } : { kind: "open", path, content: before });
    this.record({ kind: "saved", path, content: after });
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

/** How long an edit's running +/− lines may lag while it is typed. */
export const STATS_THROTTLE_MS = 500;

interface ActiveChapter {
  head: Extract<TimelineEvent, { kind: "chapter" }>;
  index: number;
  before: string | null;
  doc: TimelineDoc | null;
  stat: { added: number; removed: number } | null;
  statAt: number;
  dirty: boolean;
  cached: Chapter | null;
  cachedLength: number;
  /** A navigator chapter's target lines, as its latest save left them (ADR 055). */
  lines?: { startLine: number; endLine: number };
}

/** The first to last line a change touches in `after` (1-based); line 1 when nothing changed. */
function changedLines(before: string, after: string): { startLine: number; endLine: number } {
  const changes = lineChanges(before, after);
  if (changes.length === 0) return { startLine: 1, endLine: 1 };
  const startLine = Math.max(1, changes[0]!.startLine);
  const last = changes[changes.length - 1]!;
  return { startLine, endLine: Math.max(startLine, last.endLine) };
}

/**
 * The one reducer of an editor event onto a document, shared by the live
 * view and replay (review #8): typing or deleting clears the target highlight.
 */
export function applyEditor(doc: TimelineDoc, e: EditorInput): TimelineDoc {
  const c = doc.content;
  switch (e.kind) {
    // No caret until the agent types: one at the end made Follow scroll jump there first.
    case "open":
      return { path: e.path, content: e.content, caret: null, highlight: null };
    case "saved":
    case "rollback":
      return { path: e.path, content: e.content, caret: null, highlight: null };
    case "insert":
      return { ...doc, content: c.slice(0, e.at) + e.text + c.slice(e.at), caret: e.at + e.text.length, highlight: null };
    case "delete":
      return { ...doc, content: c.slice(0, e.from) + c.slice(e.to), caret: e.from, highlight: null };
    case "highlight":
      return { ...doc, highlight: { from: e.from, to: e.to } };
    case "removed":
      return { path: e.path, content: "", caret: null, highlight: null };
    case "focus":
      return doc;
    case "scene":
      return { path: e.path, content: e.content, caret: null, highlight: null, ...(e.focus?.length ? { focus: e.focus } : {}) };
    case "label":
      return { ...doc, content: setLabelInScene(c, e.id, e.text) };
  }
}

/** An Excalidraw scene's text (a Sketch board's content). */
function looksLikeScene(text: string): boolean {
  return /^\s*\{/.test(text) && /"type"\s*:\s*"excalidraw"/.test(text);
}

/** A change's +/−: lines for text, elements (added and changed; removed) for a Sketch board (ADR 062). */
function changeStat(before: string, after: string): { added: number; removed: number } {
  if (looksLikeScene(after) && (before === "" || looksLikeScene(before))) {
    const c = sceneChanges(parseScene(before), parseScene(after));
    return { added: c.added + c.changed, removed: c.removed };
  }
  const s = diffStat(before, after);
  return { added: s.added, removed: s.removed };
}

const FOCUS_ENDS = new Set<TimelineEvent["kind"]>(["open", "saved", "rollback", "insert", "delete", "highlight", "removed", "scene", "label", "point", "chapter", "phase", "command", "tool", "question"]);

/** " lines 2–3" / " line 2" / "" (no lines), after `sep`. */
export function linesLabel(start: number | null, end: number | null, sep = " "): string {
  if (start === null) return "";
  return end === null || end === start ? `${sep}line ${start}` : `${sep}lines ${start}–${end}`;
}

/** The player's speeds (ADR 054): the −/+ stepper walks this list. */
export const PLAY_SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6, 8, 12, 16] as const;
export type PlaySpeed = (typeof PLAY_SPEEDS)[number];

/**
 * The playhead: live (following the edge) or at a past time, and the speed
 * the player runs at — replaying, and live (ADR 054: the speed paces the live
 * agent too). Forward only. Positions are timeline times; `live` is the edge.
 */
export class Playback {
  private at: number | null = null;
  speed: PlaySpeed = 1;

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

  /** The next speed up (+1) or down (−1) the list, clamped at its ends; returns it. */
  stepSpeed(delta: 1 | -1): PlaySpeed {
    const i = PLAY_SPEEDS.indexOf(this.speed);
    this.speed = PLAY_SPEEDS[Math.min(PLAY_SPEEDS.length - 1, Math.max(0, i + delta))]!;
    return this.speed;
  }

  /** Sets one of {@link PLAY_SPEEDS}; false (unchanged) for any other value. */
  setSpeed(speed: number): boolean {
    const found = PLAY_SPEEDS.find((s) => s === speed);
    if (found === undefined) return false;
    this.speed = found;
    return true;
  }

  live(): void {
    this.at = null;
  }

  /** Moves by `realMs` of playing at the current speed; stops at live. */
  tick(realMs: number, live: number): { from: number; to: number; reachedLive: boolean } {
    if (this.at === null) return { from: live, to: live, reachedLive: false };
    const from = this.position(live);
    const to = from + realMs * this.speed;
    if (to >= live) {
      this.live();
      return { from, to: live, reachedLive: true };
    }
    this.at = to;
    return { from, to, reachedLive: false };
  }
}

/** The change marks' baseline, cached by the event it resolves to (review #7). */
export class BaselineMemo {
  private key: string | null = null;
  private text: string | null = null;

  get(timeline: Timeline, path: string, t: number, mode: ChangeBaseline): string | null {
    const key = timeline.baselineKey(path, t, mode);
    if (key !== this.key) {
      this.key = key;
      this.text = timeline.baselineFor(path, t, mode);
    }
    return this.text;
  }
}
