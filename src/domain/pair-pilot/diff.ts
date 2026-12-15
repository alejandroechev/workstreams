/**
 * Pure text diffs for Pair Pilot (ADR 054): the minimal steps that animate a
 * replacement without re-typing unchanged text, and the line changes the
 * editor marks (gutter bars, deletions, inline diff, the Changes pane).
 */

/** A run of changed lines: `oldCount` lines at `oldStart` became `newCount` lines at `newStart` (0-based). */
export interface LineHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Too big to diff further: applied in one go, never deleted and retyped (review #4). */
  atomic?: boolean;
}

/** One animated edit: at `at` (an offset in the old text) remove `remove` chars, then type `insert`. */
export interface EditStep {
  at: number;
  remove: number;
  insert: string;
  /** Applied in one go (a region too big to diff), not animated (review #4). */
  atomic?: boolean;
}

/** A change mark, in the current text's 1-based lines. A deletion sits before `startLine` (`endLine` = `startLine` − 1). */
export interface LineChange {
  kind: "added" | "modified" | "deleted";
  startLine: number;
  endLine: number;
  /** The removed lines, without their line breaks. */
  removed: string[];
  /** Made by the navigator while driving (ADR 055); unset: the agent. */
  author?: "navigator";
}

/** Above this many cells the LCS is skipped and the differing middle is one hunk. */
const LCS_LIMIT = 4_000_000;

/** The text's lines, each with its own line break (the last may have none). */
export function splitLines(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") {
      out.push(text.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < text.length) out.push(text.slice(start));
  return out;
}

/** Changed line runs between two texts, by longest common subsequence of lines. */
export function lineHunks(a: string, b: string, budget = LCS_LIMIT): LineHunk[] {
  return hunksOf(splitLines(a), splitLines(b), budget);
}

function hunksOf(x: string[], y: string[], budget = LCS_LIMIT): LineHunk[] {
  const out: LineHunk[] = [];
  diffRange(x, 0, x.length, y, 0, y.length, out, budget);
  return out;
}

/**
 * The hunks between x[xs..xe) and y[ys..ye). Common ends are trimmed; a
 * middle too big for the LCS is split at the lines that occur exactly once on
 * both sides, in order (patience-style anchors); a region still too big is one
 * atomic hunk (review #4).
 */
function diffRange(x: string[], xs: number, xe: number, y: string[], ys: number, ye: number, out: LineHunk[], budget: number): void {
  while (xs < xe && ys < ye && x[xs] === y[ys]) {
    xs++;
    ys++;
  }
  while (xe > xs && ye > ys && x[xe - 1] === y[ye - 1]) {
    xe--;
    ye--;
  }
  const n = xe - xs;
  const m = ye - ys;
  if (n === 0 && m === 0) return;
  if (n === 0 || m === 0) {
    out.push({ oldStart: xs, oldCount: n, newStart: ys, newCount: m });
    return;
  }
  if (n * m > budget) {
    const anchors = uniqueAnchors(x, xs, xe, y, ys, ye);
    if (anchors.length === 0) {
      out.push({ oldStart: xs, oldCount: n, newStart: ys, newCount: m, atomic: true });
      return;
    }
    let px = xs;
    let py = ys;
    for (const [ax, ay] of anchors) {
      diffRange(x, px, ax, y, py, ay, out, budget);
      px = ax + 1;
      py = ay + 1;
    }
    diffRange(x, px, xe, y, py, ye, out, budget);
    return;
  }
  // lcs[i][j]: the LCS length of x[xs+i..xe) and y[ys+j..ye), flattened.
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = x[xs + i] === y[ys + j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  let open: LineHunk | null = null;
  const close = () => {
    if (open && (open.oldCount > 0 || open.newCount > 0)) out.push(open);
    open = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && x[xs + i] === y[ys + j]) {
      close();
      i++;
      j++;
    } else {
      open ??= { oldStart: xs + i, oldCount: 0, newStart: ys + j, newCount: 0 };
      if (j < m && (i === n || lcs[i * w + j + 1]! >= lcs[(i + 1) * w + j]!)) {
        open.newCount++;
        j++;
      } else {
        open.oldCount++;
        i++;
      }
    }
  }
  close();
}

/** Lines that occur once in each range, paired in increasing order on both sides (the longest such chain). */
function uniqueAnchors(x: string[], xs: number, xe: number, y: string[], ys: number, ye: number): Array<[number, number]> {
  const seen = new Map<string, { cx: number; px: number; cy: number; py: number }>();
  for (let i = xs; i < xe; i++) {
    const e = seen.get(x[i]!);
    if (e) e.cx++;
    else seen.set(x[i]!, { cx: 1, px: i, cy: 0, py: -1 });
  }
  for (let j = ys; j < ye; j++) {
    const e = seen.get(y[j]!);
    if (!e) continue;
    e.cy++;
    e.py = j;
  }
  const pairs: Array<[number, number]> = [];
  for (const e of seen.values()) if (e.cx === 1 && e.cy === 1) pairs.push([e.px, e.py]);
  pairs.sort((p, q) => p[0] - q[0]);
  // Longest increasing subsequence of the y positions (patience sorting).
  const tails: number[] = [];
  const prev = new Array<number>(pairs.length).fill(-1);
  for (let k = 0; k < pairs.length; k++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (pairs[tails[mid]!]![1] < pairs[k]![1]) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) prev[k] = tails[lo - 1]!;
    tails[lo] = k;
  }
  const chain: Array<[number, number]> = [];
  for (let k = tails.length ? tails[tails.length - 1]! : -1; k >= 0; k = prev[k]!) chain.push(pairs[k]!);
  return chain.reverse();
}

const isHigh = (c: number) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;

/** The step turning `a` into `b` at offset `at`, trimmed to what differs. */
function trimmed(a: string, b: string, at: number): EditStep | null {
  if (a === b) return null;
  let p = 0;
  const max = Math.min(a.length, b.length);
  while (p < max && a[p] === b[p]) p++;
  // On code points (review #1): never keep half of a surrogate pair as common.
  if (p > 0 && isHigh(a.charCodeAt(p - 1))) p--;
  // Nor half of a CRLF (review addendum d).
  if (p > 0 && a[p - 1] === "\r" && (a[p] === "\n" || b[p] === "\n")) p--;
  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  if (s > 0 && isLow(a.charCodeAt(a.length - s))) s--;
  const splitsCrlf = (t: string) => t[t.length - s] === "\n" && t[t.length - s - 1] === "\r";
  if (s > 0 && (splitsCrlf(a) || splitsCrlf(b))) s--;
  return { at: at + p, remove: a.length - p - s, insert: b.slice(p, b.length - s) };
}

/**
 * The minimal steps from `a` to `b` (ADR 054): changed lines by LCS, then
 * only the differing characters within them. Bottom-up (descending `at`), so
 * applying them in order keeps every earlier offset valid. Unchanged lines
 * are never touched, so `applySteps(a, steps) === b` with nothing re-typed.
 */
export function editSteps(a: string, b: string): EditStep[] {
  if (a === b) return [];
  const x = splitLines(a);
  const y = splitLines(b);
  const offsets = [0];
  for (const line of x) offsets.push(offsets[offsets.length - 1]! + line.length);
  const steps: EditStep[] = [];
  for (const h of hunksOf(x, y)) {
    const at = offsets[h.oldStart]!;
    const oldLines = x.slice(h.oldStart, h.oldStart + h.oldCount);
    const newLines = y.slice(h.newStart, h.newStart + h.newCount);
    if (h.atomic) {
      const step = trimmed(oldLines.join(""), newLines.join(""), at);
      if (step) steps.push({ ...step, atomic: true });
    } else if (h.oldCount === h.newCount) {
      // Line by line: only the characters that differ in each.
      let off = at;
      for (let k = 0; k < oldLines.length; k++) {
        const step = trimmed(oldLines[k]!, newLines[k]!, off);
        if (step) steps.push(step);
        off += oldLines[k]!.length;
      }
    } else {
      const step = trimmed(oldLines.join(""), newLines.join(""), at);
      if (step) steps.push(step);
    }
  }
  return steps.reverse();
}

/** Applies bottom-up steps to `text`. */
export function applySteps(text: string, steps: readonly EditStep[]): string {
  let out = text;
  for (const s of steps) out = out.slice(0, s.at) + s.insert + out.slice(s.at + s.remove);
  return out;
}

const bare = (line: string) => line.replace(/\r?\n$/, "");

/**
 * What changed from `base` to `current`, as editor marks. A smaller `budget`
 * (LCS cells) bounds the work for marks shown while the agent types; regions
 * over it show as one change until the file settles.
 */
export function lineChanges(base: string, current: string, budget = LCS_LIMIT): LineChange[] {
  const x = splitLines(base);
  return lineHunks(base, current, budget).map((h) => {
    const removed = x.slice(h.oldStart, h.oldStart + h.oldCount).map(bare);
    if (h.newCount === 0) return { kind: "deleted", startLine: h.newStart + 1, endLine: h.newStart, removed };
    return { kind: h.oldCount === 0 ? "added" : "modified", startLine: h.newStart + 1, endLine: h.newStart + h.newCount, removed };
  });
}

/** Lines added (+) and removed (−), git-style, and how many were changed in place (~). */
export function diffStat(base: string, current: string): { added: number; removed: number; modified: number } {
  let added = 0;
  let removed = 0;
  let modified = 0;
  for (const h of lineHunks(base, current)) {
    added += h.newCount;
    removed += h.oldCount;
    modified += Math.min(h.oldCount, h.newCount);
  }
  return { added, removed, modified };
}

/** {@link diffStat} of changes already computed. */
export function statOf(changes: readonly LineChange[]): { added: number; removed: number; modified: number } {
  let added = 0;
  let removed = 0;
  let modified = 0;
  for (const c of changes) {
    const lines = c.endLine - c.startLine + 1;
    added += lines;
    removed += c.removed.length;
    modified += Math.min(lines, c.removed.length);
  }
  return { added, removed, modified };
}
