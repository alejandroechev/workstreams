/**
 * Whether you have typed something into a session's terminal and not sent it.
 * The app types into the same prompt when it asks an agent for a brief, and
 * must never do that in the middle of your message.
 */
interface Draft {
  /** How much was typed, or `UNKNOWN` once an edit can't be followed. */
  length: number;
  /** The last word, to tell a picked suggestion from a sent message. */
  word: string;
}

const drafts = new Map<string, Draft>();
const lastInput = new Map<string, number>();
/** What you typed while the app was typing, per tile. */
const held = new Map<string, Array<() => void>>();

const PASTE = "\u001b[200~";
/** Up, down, Ctrl+P, Ctrl+N, Ctrl+R and Ctrl+Y can bring text into the prompt. */
const RECALLS = new Set(["\u001b[A", "\u001b[B", "\u001bOA", "\u001bOB", "\u0010", "\u000e", "\u0012", "\u0019"]);
/** Mouse and focus reports, and a terminal's answers: nobody typed them. */
// eslint-disable-next-line no-control-regex
const REPORTS = /^\u001b(?:\[(?:<|M|I$|O$|\?|>|\d+;\d+R$)|\]|P|_)/;
const UNKNOWN = Infinity;
/** A message sent this recently may not be in the session's history yet. */
const SETTLE_MS = 2_000;

/**
 * Notes keystrokes on their way to a tile's process. Only what surely emptied
 * the prompt counts as empty: after moving the cursor or completing a word, that
 * is sending it or Ctrl+C.
 */
export function noteInput(tileId: string, data: string): void {
  if (REPORTS.test(data)) return;
  lastInput.set(tileId, Date.now());
  let { length, word } = drafts.get(tileId) ?? { length: 0, word: "" };
  const pasted = data.startsWith(PASTE);
  if (RECALLS.has(data)) length = UNKNOWN;
  else if (data.startsWith("\u001b") && !pasted) length = length > 0 ? UNKNOWN : 0;
  else {
    const text = pasted ? data.slice(PASTE.length).split("\u001b[201~")[0].replace(/\r/g, "\n") : data;
    for (const char of text) {
      if (char === "\r") {
        // Enter in the list of files or commands picks one and sends nothing.
        length = /^[@/#]/.test(word) ? UNKNOWN : 0;
        word = "";
      } else if (char === "\u0003") {
        length = 0;
        word = "";
      } else if (char === "\u0015") length = length === UNKNOWN ? UNKNOWN : 0;
      else if (char === "\u007f" || char === "\b") {
        length = Math.max(0, length - 1);
        word = word.slice(0, -1);
      } else if (char >= " " || char === "\n") {
        length += 1;
        word = /\s/.test(char) ? "" : word + char;
      } else if (length > 0) length = UNKNOWN;
    }
  }
  if (length === 0) drafts.delete(tileId);
  else drafts.set(tileId, { length, word });
}

/** Sends your keystrokes on, after the app's own message if it is typing one. */
export function sendInput(tileId: string, data: string, write: (data: string) => void): void {
  const send = () => { noteInput(tileId, data); write(data); };
  const queue = held.get(tileId);
  if (queue) queue.push(send);
  else send();
}

/** Holds your keystrokes back while `work` types into the tile, then sends them. */
export async function whileHoldingInput<T>(tileId: string, work: () => Promise<T>): Promise<T> {
  const queue: Array<() => void> = [];
  held.set(tileId, queue);
  try {
    return await work();
  } finally {
    held.delete(tileId);
    for (const send of queue) send();
  }
}

export function hasDraft(tileId: string): boolean {
  return drafts.has(tileId) || Date.now() - (lastInput.get(tileId) ?? -SETTLE_MS) < SETTLE_MS;
}

export function forgetDraft(tileId: string): void {
  drafts.delete(tileId);
  lastInput.delete(tileId);
}
