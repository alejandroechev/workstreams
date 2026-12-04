import { describe, expect, it } from "vitest";
import { turnAnswer } from "../turn-answer";

const sub = "4e410521-1d89-45cc-b584-af80aaf38df2";

describe("turnAnswer (mirror of RunParser's answer rule)", () => {
  it("is the main agent's: its task_complete summary, else its final answer, else its last message; never a subagent's", () => {
    const events = [
      { type: "assistant.message", data: { content: "Asking a reviewer." } },
      { type: "subagent.started", data: { agentName: "code-review" } },
      { type: "assistant.message", data: { content: "**Verdict: pass**", phase: "final_answer" }, agentId: sub },
      { type: "subagent.completed", data: { agentName: "code-review" } },
      { type: "session.task_complete", data: { summary: "NEEDS INPUT: Do you accept it?" } },
    ];
    expect(turnAnswer(events)).toEqual({ answer: "NEEDS INPUT: Do you accept it?", messages: ["Asking a reviewer.", "NEEDS INPUT: Do you accept it?"] });
    expect(turnAnswer(events.slice(0, 4)).answer).toBe("Asking a reviewer.");
    expect(turnAnswer([
      { type: "assistant.message", data: { content: "Draft" } },
      { type: "assistant.message", data: { content: "Final", phase: "final_answer" } },
      { type: "assistant.message", data: { content: "Later" } },
    ]).answer).toBe("Final");
    expect(turnAnswer([{ type: "session.task_complete", data: { summary: "Sub" }, agentId: sub }]).answer).toBeNull();
  });

  it("skips empty messages and summaries, and doesn't repeat a summary the agent also said", () => {
    expect(turnAnswer([
      { type: "assistant.message", data: {} },
      { type: "assistant.message", data: { content: "  " } },
      { type: "session.task_complete", data: { summary: " " } },
    ])).toEqual({ answer: null, messages: [] });
    expect(turnAnswer([
      { type: "assistant.message", data: { content: "Done." } },
      { type: "session.task_complete", data: {} },
      { type: "session.task_complete", data: { summary: "Done." } },
    ])).toEqual({ answer: "Done.", messages: ["Done."] });
  });
});
