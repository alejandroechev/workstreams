/** Pure text-edit helpers behind Pair Pilot's paced editing tools (ADR 051). */

export type FindResult = { ok: true; index: number } | { ok: false; error: string; count: number };

/** Locates `find` in `content`, requiring exactly one occurrence (overlaps count). */
export function findExactlyOnce(content: string, find: string): FindResult {
  if (find.length === 0) return { ok: false, error: "`find` must not be empty.", count: 0 };
  let count = 0;
  let first = -1;
  let from = 0;
  for (;;) {
    const idx = content.indexOf(find, from);
    if (idx === -1) break;
    if (first === -1) first = idx;
    count++;
    from = idx + 1;
  }
  if (count === 1) return { ok: true, index: first };
  if (count === 0) {
    return { ok: false, count, error: "`find` text was not found in the file. Use view to read the current content and copy the snippet exactly (including whitespace)." };
  }
  return { ok: false, count, error: `\`find\` text occurs ${count} times; include more surrounding lines so it matches exactly once.` };
}

export function applyReplace(content: string, find: string, replace: string): { ok: true; content: string; index: number } | { ok: false; error: string } {
  const r = findExactlyOnce(content, find);
  if (!r.ok) return r;
  return { ok: true, index: r.index, content: content.slice(0, r.index) + replace + content.slice(r.index + find.length) };
}

/**
 * Mirror of a file being edited live. Mutations are applied progressively;
 * `rollback()` restores the original (what is on disk), and `current` is what
 * gets saved when the edit completes.
 */
export class LiveEdit {
  private text: string;

  constructor(
    readonly path: string,
    readonly original: string,
  ) {
    this.text = original;
  }

  get current(): string {
    return this.text;
  }

  setBase(base: string): void {
    this.text = base;
  }

  insert(at: number, chunk: string): void {
    this.text = this.text.slice(0, at) + chunk + this.text.slice(at);
  }

  delete(from: number, to: number): void {
    this.text = this.text.slice(0, from) + this.text.slice(to);
  }

  rollback(): string {
    this.text = this.original;
    return this.original;
  }
}

/**
 * The smallest span around `from..to`, widened a line at a time on both
 * sides, whose text occurs exactly once in `content`; null for empty content.
 * Lets an interrupted replacement name a `find` that will match.
 */
export function uniqueSpan(content: string, from: number, to: number): { from: number; to: number } | null {
  if (content.length === 0) return null;
  let a = from;
  let b = to;
  for (;;) {
    if (b > a && findExactlyOnce(content, content.slice(a, b)).ok) return { from: a, to: b };
    if (a === 0 && b === content.length) return { from: 0, to: content.length };
    const na = a === 0 ? 0 : Math.max(0, content.lastIndexOf("\n", a - 2) + 1);
    const nl = content.indexOf("\n", content[b] === "\n" ? b + 1 : b);
    const nb = nl === -1 ? content.length : nl;
    // Every step must widen; when neither boundary can move, take the whole file.
    if (na === a && nb === b) return { from: 0, to: content.length };
    a = na;
    b = nb;
  }
}
