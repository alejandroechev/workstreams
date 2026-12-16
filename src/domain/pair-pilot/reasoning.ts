/**
 * The agent's reasoning summary as narration (user-reported): the complete
 * sentences of each block, each read once — never a partial streaming
 * delta, never a sentence already said, at most a couple per update. Pure.
 */
import { splitSentences } from "./sentences";

/** The most sentences one update reads; the rest of it is skipped. */
export const REASONING_PER_UPDATE = 2;

/** The block as plain prose: bold headings (a line that is only **…**) dropped, markers removed. */
function prose(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*\*\*[^*]+\*\*\s*$/.test(line))
    .join(" ")
    .replace(/\*\*|__|`/g, "");
}

const normal = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/[.!?…"')\]]+$/, "").trim();

export class ReasoningNarrator {
  private readonly blocks = new Map<string, { text: string; read: number }>();
  private readonly said = new Set<string>();

  /** A reasoning event (a delta extends block `id`; otherwise it replaces it): the sentences to read now. */
  push(id: string, text: string, delta: boolean): string[] {
    const block = this.blocks.get(id) ?? { text: "", read: 0 };
    block.text = delta ? block.text + text : text;
    this.blocks.set(id, block);
    const clean = prose(block.text);
    const sentences = splitSentences(clean);
    // While streaming, the last sentence is complete only once it has ended.
    const complete = delta && !/[.!?…]["')\]]*\s*$/.test(clean) ? sentences.slice(0, -1) : sentences;
    const fresh = complete.slice(block.read).filter((s) => !this.said.has(normal(s)));
    block.read = Math.max(block.read, complete.length);
    for (const s of fresh) this.said.add(normal(s));
    return fresh.slice(0, REASONING_PER_UPDATE);
  }
}
