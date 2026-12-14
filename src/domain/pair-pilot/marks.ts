/**
 * The agent's change marks while it types (ADR 054): recomputed against the
 * live text at most every {@link LIVE_MARKS_THROTTLE_MS}, with a trailing
 * compute so the last state is always shown, and a bounded diff; exact, at
 * once, when the file settles or the file or baseline changes. Off: nothing.
 */
import { lineChanges, type LineChange } from "./diff";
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
