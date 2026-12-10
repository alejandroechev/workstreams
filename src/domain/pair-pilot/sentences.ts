// Sentence splitting for the WebView voice (ADR 051), from the PairPilot prototype.
/**
 * Split text into speakable sentences. Chrome's speechSynthesis silently cuts off long
 * utterances (~15 s), so we speak one sentence at a time and further split very long
 * sentences at commas / word boundaries.
 */
export function splitSentences(text: string, maxLen = 220): string[] {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  const raw: string[] = [];
  const boundary = /[.!?…]+["')\]]*(?=\s|$)/g;
  let last = 0;
  for (let m = boundary.exec(cleaned); m; m = boundary.exec(cleaned)) {
    const end = m.index + m[0].length;
    raw.push(cleaned.slice(last, end));
    last = end;
  }
  if (last < cleaned.length) raw.push(cleaned.slice(last));
  const out: string[] = [];
  for (const piece of raw) {
    const s = piece.trim();
    if (!s) continue;
    if (s.length <= maxLen) {
      out.push(s);
      continue;
    }
    out.push(...splitLong(s, maxLen));
  }
  return mergeTiny(out);
}

function splitLong(s: string, maxLen: number): string[] {
  const parts: string[] = [];
  let rest = s;
  while (rest.length > maxLen) {
    const window = rest.slice(0, maxLen);
    let cut = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "), window.lastIndexOf(": "));
    if (cut < maxLen / 3) cut = window.lastIndexOf(" ");
    if (cut <= 0) cut = maxLen;
    else cut += 1;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Merge fragments like "e.g." or "1." into the following sentence so speech flows. */
function mergeTiny(parts: string[]): string[] {
  const out: string[] = [];
  for (const p of parts) {
    const prev = out[out.length - 1];
    if (prev !== undefined && (prev.length < 6 || /(^|[\s.])[A-Za-z0-9]\.$/.test(prev))) out[out.length - 1] = `${prev} ${p}`;
    else out.push(p);
  }
  return out;
}

/** Reading time at ~200 words per minute, with a small floor. */
export function readingTimeMs(text: string, wpm = 200): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.max(400, Math.round((words / wpm) * 60_000));
}
