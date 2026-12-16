import { describe, expect, it } from "vitest";
import { REASONING_PER_UPDATE, ReasoningNarrator } from "../reasoning";

describe("ReasoningNarrator: the agent's reasoning, spoken once, a sentence at a time (user-reported)", () => {
  it("streams only complete sentences, each once; a partial one waits for its end", () => {
    const n = new ReasoningNarrator();
    expect(n.push("r1", "Deciding how", true)).toEqual([]);
    expect(n.push("r1", " to test it. Then the", true)).toEqual(["Deciding how to test it."]);
    expect(n.push("r1", " edge cases.", true)).toEqual(["Then the edge cases."]);
    // The final block repeats the deltas: nothing is read again.
    expect(n.push("r1", "Deciding how to test it. Then the edge cases.", false)).toEqual([]);
  });

  it("a full block is complete as it is; bold headings are not read; a sentence already said in another block is not repeated", () => {
    const n = new ReasoningNarrator();
    expect(n.push("a", "**Planning the test**\n\nI will cover three and five", false)).toEqual(["I will cover three and five"]);
    expect(n.push("b", "I will cover three and five. And fifteen.", false)).toEqual(["And fifteen."]);
  });

  it("caps a long update at a couple of sentences, dropping the rest", () => {
    const n = new ReasoningNarrator();
    const out = n.push("x", "One is here. Two is here. Three is here. Four is here.", false);
    expect(out).toEqual(["One is here.", "Two is here."]);
    expect(REASONING_PER_UPDATE).toBe(2);
    expect(n.push("x", "One is here. Two is here. Three is here. Four is here. Five is here.", false)).toEqual(["Five is here."]);
  });
});
