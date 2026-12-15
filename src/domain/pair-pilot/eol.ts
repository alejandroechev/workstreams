/**
 * One newline form for the editor (ADR 052): Monaco's model is kept in LF, so
 * a file with CRLF (or CR) newlines is shown normalized, offsets from the raw
 * text (the agent's caret, a highlight) are translated in, and a selection is
 * cut from the raw text, newlines as they were.
 */

import { lineHunks, splitLines } from "./diff";

export function toLf(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** A raw offset in the LF text (an offset between \r and \n lands on the newline). */
export function lfOffset(raw: string, offset: number): number {
  let removed = 0;
  for (let i = 0; i < offset && i < raw.length; i++) if (raw[i] === "\r" && raw[i + 1] === "\n") removed++;
  return offset - removed;
}

/** An LF-text offset in the raw text. */
export function rawOffset(raw: string, lf: number): number {
  let i = 0;
  for (let l = 0; l < lf && i < raw.length; l++) i += raw[i] === "\r" && raw[i + 1] === "\n" ? 2 : 1;
  return i;
}

/** The raw text between two LF-text offsets. */
export function rawSlice(raw: string, from: number, to: number): string {
  return raw.slice(rawOffset(raw, from), rawOffset(raw, to));
}

/** The file's newline: CRLF when it has any, else LF (ADR 055). */
export function eolOf(text: string): "\n" | "\r\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

/** The editor's LF text in a file's newline form. */
export function fromLf(text: string, eol: "\n" | "\r\n"): string {
  return eol === "\n" ? text : text.replace(/\n/g, eol);
}

/**
 * The editor's LF text `lf` back in the newlines of `raw`, the file's text
 * before it (ADR 055 review #8): unchanged lines keep theirs exactly, a
 * changed line keeps its own, and new lines take the file's most common one
 * — so an edit that is undone is byte-identical again, even in a file with
 * mixed newlines.
 */
export function restoreEol(raw: string, lf: string): string {
  const old: Array<{ text: string; eol: string }> = [];
  for (const m of raw.matchAll(/([^\r\n]*)(\r\n|\n|\r|$)/g)) {
    if (m[0] === "" && m.index === raw.length) break;
    old.push({ text: m[1]!, eol: m[2]! });
  }
  let crlf = 0;
  let plain = 0;
  for (const l of old) {
    if (l.eol === "\r\n") crlf++;
    else if (l.eol === "\n") plain++;
  }
  const common = crlf > plain ? "\r\n" : "\n";
  const lines = splitLines(lf);
  const out: string[] = [];
  let oi = 0;
  const same = (count: number) => {
    for (let k = 0; k < count; k++) out.push(old[oi + k]!.text + old[oi + k]!.eol);
    oi += count;
  };
  for (const h of lineHunks(toLf(raw), lf)) {
    same(h.oldStart - oi);
    for (let k = 0; k < h.newCount; k++) {
      const line = lines[h.newStart + k]!;
      const body = line.endsWith("\n") ? line.slice(0, -1) : line;
      const own = k < h.oldCount ? old[h.oldStart + k]!.eol : "";
      out.push(line.endsWith("\n") ? body + (own || common) : body);
    }
    oi = h.oldStart + h.oldCount;
  }
  same(old.length - oi);
  return out.join("");
}
