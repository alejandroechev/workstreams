/**
 * What a navigator's message carries besides their words (ADR 052): the
 * moment they were looking at while rewound, and the code they selected.
 * Pure formatting; the controller attaches it to the message it routes.
 */
import { formatClock } from "./timeline";

/** A selection in the ask box: its file, 1-based lines and the exact text when selected. */
export interface SelectionChip {
  id: number;
  path: string;
  startLine: number;
  endLine: number;
  text: string;
  /** How far behind live the editor was when selected; 0 at live. */
  agoMs: number;
  /** Selected while rewound in a file with no history: this is today's version. */
  current?: boolean;
  /** Elements selected on a Sketch board (ADR 062), instead of lines of text. */
  elements?: Array<{ id: string; type: string; label: string }>;
}

/** The file shown while rewound, as it was then. `path` null: no file was open at that moment. */
export interface ViewingContext {
  path: string | null;
  startLine: number;
  endLine: number;
  agoMs: number;
  content: string;
  /** The live file differs from this version. */
  changed: boolean;
  /** No history for that moment: this is today's version. */
  current?: boolean;
}

export const CONTEXT_MARK = "\n\n[Navigator context]\n";

export function lineRange(start: number, end: number): string {
  return start === end ? `${start}` : `${start}–${end}`;
}

export function chipLabel(c: SelectionChip): string {
  if (c.elements) return `${c.elements.length} element${c.elements.length === 1 ? "" : "s"} · ${c.path.replace(/^board:/, "")}${c.agoMs > 0 ? ` (${formatClock(c.agoMs)} ago)` : ""}`;
  return `${c.path}:${lineRange(c.startLine, c.endLine)}${c.current ? " (now)" : c.agoMs > 0 ? ` (${formatClock(c.agoMs)} ago)` : ""}`;
}

/** Line terminators as the editor counts them: CRLF, LF, or a lone CR. */
const NEWLINE = /\r\n|\r|\n/g;

/** How many lines `text` has (a trailing newline does not start one). */
export function lineCount(text: string): number {
  if (text === "") return 1;
  const breaks = text.match(NEWLINE)?.length ?? 0;
  return breaks + 1 - (/(\r\n|\r|\n)$/.test(text) ? 1 : 0);
}

/** Lines `start`..`end` (1-based, inclusive) of `text`, clamped, with the file's own newlines between them. */
export function sliceLines(text: string, start: number, end: number): string {
  const starts = [0];
  for (const m of text.matchAll(NEWLINE)) starts.push(m.index! + m[0].length);
  const from = starts[Math.max(0, start - 1)];
  if (from === undefined) return "";
  // Up to the end of line `end`, without its terminator.
  const next = starts[end];
  let to = next === undefined ? text.length : next;
  if (next !== undefined) to -= text.slice(0, next).endsWith("\r\n") ? 2 : 1;
  return text.slice(from, Math.max(from, to));
}

/** The navigator's words plus a structured block with what they were looking at and selected. */
export function withContext(words: string, ctx: { viewing?: ViewingContext; selections?: readonly SelectionChip[] }): string {
  const parts: string[] = [];
  const v = ctx.viewing;
  if (v && v.path === null) parts.push(`They were looking at the pairing as it was ${formatClock(v.agoMs)} ago, before any file was open.`);
  else if (v && v.path !== null) {
    const lines = `${v.startLine === v.endLine ? "line" : "lines"} ${lineRange(v.startLine, v.endLine)}`;
    parts.push(
      v.current
        ? `They were looking at the pairing as it was ${formatClock(v.agoMs)} ago, with ${v.path} open at ${lines}; no earlier version of it is known, so this is how it is now:\n<<<VIEWING ${v.path}\n${chomp(v.content)}\nVIEWING>>>`
        : `They were looking at ${v.path}, ${lines}, as it was ${formatClock(v.agoMs)} ago${v.changed ? " (it has changed since)" : ""}. That version of the file:\n<<<VIEWING ${v.path}\n${chomp(v.content)}\nVIEWING>>>`,
    );
  }
  for (const s of ctx.selections ?? []) {
    if (s.elements) {
      const ago = s.agoMs > 0 ? `, as it was ${formatClock(s.agoMs)} ago` : "";
      parts.push(`They selected ${s.elements.length} element${s.elements.length === 1 ? "" : "s"} on ${s.path}${ago}:\n${s.elements.map((e) => `- ${e.id}: ${e.type}${e.label ? ` "${e.label.replace(/\n/g, " ")}"` : ""}`).join("\n")}`);
      continue;
    }
    const lines = s.startLine === s.endLine ? `line ${s.startLine}` : `lines ${lineRange(s.startLine, s.endLine)}`;
    const ago = s.current ? ", as it is now (no earlier version is known)" : s.agoMs > 0 ? `, as it was ${formatClock(s.agoMs)} ago` : "";
    parts.push(`They selected ${s.path} ${lines}${ago}:\n<<<SELECTION ${s.path}:${lineRange(s.startLine, s.endLine)}\n${chomp(s.text)}\nSELECTION>>>`);
  }
  return parts.length === 0 ? words : `${words}${CONTEXT_MARK}${parts.join("\n")}`;
}

function chomp(text: string): string {
  return text.endsWith("\n") ? text.slice(0, -1) : text;
}

/** The words alone, without a context block. */
export function stripContext(message: string): string {
  const at = message.indexOf(CONTEXT_MARK);
  return at < 0 ? message : message.slice(0, at);
}
