/**
 * The agent's change marks while it types (ADR 054): recomputed against the
 * live text at most every {@link LIVE_MARKS_THROTTLE_MS}, with a trailing
 * compute so the last state is always shown, and a bounded diff; exact, at
 * once, when the file settles or the file or baseline changes. Off: nothing.
 */
import { lineChanges, lineHunks, splitLines, type LineChange } from "./diff";
import { realClock, type Clock } from "./pacing";

export const LIVE_MARKS_THROTTLE_MS = 200;
/** LCS cells for a live compute (the settled one uses the full budget). */
export const LIVE_MARKS_BUDGET = 250_000;

export interface LiveMarksInput {
  /** The file and baseline mode: a new key computes at once. */
  key: string;
  baseText: string | null;
  content: string;
  /** The agent is typing this file. */
  typing: boolean;
  enabled: boolean;
  /** When this update happens; the injected clock's time by default. */
  now?: number;
}

export class LiveMarks {
  private key: string | null = null;
  private baseText: string | null = null;
  /** The text the shown marks were computed from, and the latest text seen. */
  private content: string | null = null;
  private seen: string | null = null;
  private exact = false;
  private at = -Infinity;
  private changes: LineChange[] | null = null;
  /** How many diffs were computed (for tests). */
  computes = 0;

  constructor(private readonly clock: Pick<Clock, "now"> = realClock) {}

  update(i: LiveMarksInput): LineChange[] | null {
    const now = i.now ?? this.clock.now();
    if (!i.enabled || i.baseText === null) {
      this.key = null;
      this.seen = null;
      this.changes = null;
      return null;
    }
    this.seen = i.content;
    const sameBase = i.key === this.key && i.baseText === this.baseText;
    const stale = !sameBase || this.content !== i.content || (!i.typing && !this.exact);
    if (!stale) return this.changes;
    // While typing, at most once per throttle window; settled or rebased, at once.
    if (sameBase && i.typing && now - this.at < LIVE_MARKS_THROTTLE_MS) return this.changes;
    this.key = i.key;
    this.baseText = i.baseText;
    this.content = i.content;
    this.exact = !i.typing;
    this.at = now;
    this.computes++;
    this.changes = lineChanges(i.baseText, i.content, i.typing ? LIVE_MARKS_BUDGET : undefined);
    return this.changes;
  }

  /** Milliseconds until the trailing compute is due (the shown marks lag the latest text), or null. */
  dueIn(now: number = this.clock.now()): number | null {
    if (this.key === null || this.seen === this.content) return null;
    return Math.max(0, LIVE_MARKS_THROTTLE_MS - (now - this.at));
  }
}

/** The 1-based line of offset `at` in `text`. */
export function lineAt(text: string, at: number): number {
  let n = 1;
  const end = Math.min(at, text.length);
  for (let i = text.indexOf("\n"); i !== -1 && i < end; i = text.indexOf("\n", i + 1)) n++;
  return n;
}

/** Where each line of `a` (0-based) is in `b`, or null when it changed. */
function lineMap(a: string, b: string): Array<number | null> {
  const count = splitLines(a).length;
  const map: Array<number | null> = new Array(count).fill(null);
  let oi = 0;
  let ni = 0;
  for (const h of lineHunks(a, b)) {
    while (oi < h.oldStart) map[oi++] = ni++;
    oi += h.oldCount;
    ni += h.newCount;
  }
  while (oi < count) map[oi++] = ni++;
  return map;
}

/**
 * The lines of `current` (1-based) the navigator changed while driving
 * (ADR 055), carried through any later edits; a deletion they made before
 * line L is stored as −L. A line changed again since is no longer theirs.
 */
export function navigatorLines(edits: ReadonlyArray<{ before: string; after: string }>, current: string): Set<number> {
  const out = new Set<number>();
  for (const e of edits) {
    const map = e.after === current ? null : lineMap(e.after, current);
    const carry = (line: number): number | null => (map ? (map[line - 1] ?? null) === null ? null : map[line - 1]! + 1 : line);
    for (const c of lineChanges(e.before, e.after)) {
      if (c.kind === "deleted") {
        const total = splitLines(e.after).length;
        // Anchored to the line after the deletion (or, at the end, the one before it).
        const after = c.startLine <= total ? carry(c.startLine) : null;
        const before = after === null && c.startLine > 1 ? carry(c.startLine - 1) : null;
        const at = after ?? (before === null ? null : before + 1);
        if (at !== null) out.add(-at);
        continue;
      }
      for (let l = c.startLine; l <= c.endLine; l++) {
        const to = carry(l);
        if (to !== null) out.add(to);
      }
    }
  }
  return out;
}

/** The changes, those the navigator made marked as theirs. */
export function attributeChanges(changes: LineChange[], lines: ReadonlySet<number>): LineChange[] {
  if (lines.size === 0) return changes;
  return changes.flatMap((c): LineChange[] => {
    if (c.kind === "deleted") return lines.has(-c.startLine) ? [{ ...c, author: "navigator" }] : [c];
    // Split at author boundaries (review #9): the first part keeps what the run replaced.
    const parts: LineChange[] = [];
    for (let l = c.startLine; l <= c.endLine; l++) {
      const theirs = lines.has(l);
      const prev = parts[parts.length - 1];
      if (prev && (prev.author === "navigator") === theirs) prev.endLine = l;
      else parts.push({ kind: c.kind, startLine: l, endLine: l, removed: parts.length === 0 ? c.removed : [], ...(theirs ? { author: "navigator" as const } : {}) });
    }
    return parts.length === 1 && parts[0]!.author === undefined ? [c] : parts;
  });
}

/** {@link attributeChanges}, recomputed only when the marks or the navigator's edits change (not per typed frame). */
export class AuthorMemo {
  private changes: LineChange[] | null = null;
  private edits: ReadonlyArray<{ before: string; after: string }> = [];
  private out: LineChange[] | null = null;
  /** How many attributions were computed (for tests). */
  computes = 0;

  get(changes: LineChange[] | null, edits: ReadonlyArray<{ before: string; after: string }>, content: string): LineChange[] | null {
    if (changes === null || edits.length === 0) return changes;
    const same = changes === this.changes && edits.length === this.edits.length && edits.every((e, i) => e.before === this.edits[i]!.before && e.after === this.edits[i]!.after);
    if (!same) {
      this.changes = changes;
      this.edits = edits;
      this.computes++;
      this.out = attributeChanges(changes, navigatorLines(edits, content));
    }
    return this.out;
  }
}
