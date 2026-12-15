/**
 * One newline form for the editor (ADR 052): Monaco's model is kept in LF, so
 * a file with CRLF (or CR) newlines is shown normalized, offsets from the raw
 * text (the agent's caret, a highlight) are translated in, and a selection is
 * cut from the raw text, newlines as they were.
 */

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
