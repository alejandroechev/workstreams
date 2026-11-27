/**
 * Pipeline investigations (ADR 038 amendment, ADR 045), as far as they remain:
 * new ones are no longer made, headless triage replaced them (ADR 047), but
 * existing investigation workstreams stay linked from their entries. What
 * triage shares with them lives here: ADO text is data, bounded and fenced.
 */

/** The longest ADO-sourced value an investigation prompt carries. */
export const MAX_FIELD = 120;

/**
 * ADO-sourced text as one bounded line that can't leave the fenced data block
 * (mirror of pipeline_investigate::untrusted): invisible formatting characters
 * go, control characters and whitespace collapse to one space, backticks and
 * double quotes become single quotes, at most MAX_FIELD characters.
 */
export function untrusted(text: string): string {
  let out = "";
  for (const raw of text) {
    if (/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/.test(raw)) continue;
    const c = raw === "`" || raw === '"' ? "'" : /[\p{Cc}\s]/u.test(raw) ? " " : raw;
    if (c === " " && (out === "" || out.endsWith(" "))) continue;
    out += c;
  }
  out = out.trimEnd();
  const chars = [...out];
  return chars.length > MAX_FIELD ? `${chars.slice(0, MAX_FIELD - 1).join("")}…` : out;
}

