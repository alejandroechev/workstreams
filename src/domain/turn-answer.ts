/**
 * The answer of a headless Copilot turn from its JSONL events: the TS mirror
 * of `RunParser`'s rule (periodic_runner.rs), used by the fake Copilot so it
 * answers the way the real parser reads a run. Only the main agent counts: a
 * subagent's events carry its `agentId`. The main agent's `task_complete`
 * summary is the answer, else its final-answer message, else its last message.
 */
export interface TurnEvent {
  type: string;
  data: { content?: string; phase?: string; summary?: string; [key: string]: unknown };
  agentId?: string;
}

export function turnAnswer(events: TurnEvent[]): { answer: string | null; messages: string[] } {
  const messages: string[] = [];
  let answer: string | null = null;
  let final = false;
  for (const event of events) {
    if (event.agentId) continue;
    if (event.type === "assistant.message") {
      const content = (event.data.content ?? "").trim() ? event.data.content! : "";
      if (!content) continue;
      messages.push(content);
      if (!final) {
        final = event.data.phase === "final_answer";
        answer = content;
      }
    } else if (event.type === "session.task_complete") {
      const summary = (event.data.summary ?? "").trim();
      if (!summary) continue;
      final = true;
      answer = summary;
      if (messages[messages.length - 1] !== summary) messages.push(summary);
    }
  }
  return { answer, messages };
}
