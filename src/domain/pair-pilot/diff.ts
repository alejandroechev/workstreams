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
}

/** One animated edit: at `at` (an offset in the old text) remove `remove` chars, then type `insert`. */
export interface EditStep {
  at: number;
  remove: number;
  insert: string;
}

/** A change mark, in the current text's 1-based lines. A deletion sits before `startLine` (`endLine` = `startLine` − 1). */
export interface LineChange {
  kind: "added" | "modified" | "deleted";
  startLine: number;
  endLine: number;
  /** The removed lines, without their line breaks. */
  removed: string[];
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
export function lineHunks(a: string, b: string): LineHunk[] {
  return hunksOf(splitLines(a), splitLines(b));
}

function hunksOf(x: string[], y: string[]): LineHunk[] {
  let pre = 0;
  while (pre < x.length && pre < y.length && x[pre] === y[pre]) pre++;
  let suf = 0;
  while (suf < x.length - pre && suf < y.length - pre && x[x.length - 1 - suf] === y[y.length - 1 - suf]) suf++;
  const n = x.length - pre - suf;
  const m = y.length - pre - suf;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0 || n * m > LCS_LIMIT) return [{ oldStart: pre, oldCount: n, newStart: pre, newCount: m }];
  // lcs[i][j]: the LCS length of x[pre+i..] and y[pre+j..], flattened.
  const w = m + 1;
  const lcs = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = x[pre + i] === y[pre + j] ? lcs[(i + 1) * w + j + 1]! + 1 : Math.max(lcs[(i + 1) * w + j]!, lcs[i * w + j + 1]!);
    }
  }
  const out: LineHunk[] = [];
  let i = 0;
  let j = 0;
  let open: LineHunk | null = null;
  const close = () => {
    if (open && (open.oldCount > 0 || open.newCount > 0)) out.push(open);
    open = null;
  };
  while (i < n || j < m) {
    if (i < n && j < m && x[pre + i] === y[pre + j]) {
      close();
      i++;
      j++;
    } else {
      open ??= { oldStart: pre + i, oldCount: 0, newStart: pre + j, newCount: 0 };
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
  return out;
}

/** The step turning `a` into `b` at offset `at`, trimmed to what differs. */
function trimmed(a: string, b: string, at: number): EditStep | null {
  if (a === b) return null;
  let p = 0;
  const max = Math.min(a.length, b.length);
  while (p < max && a[p] === b[p]) p++;
  let s = 0;
  while (s < max - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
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
    if (h.oldCount === h.newCount) {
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

/** What changed from `base` to `current`, as editor marks. */
export function lineChanges(base: string, current: string): LineChange[] {
  const x = splitLines(base);
  return lineHunks(base, current).map((h) => {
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
