import { describe, expect, it } from "vitest";
import { askLabel, asksToSend, type AgentAsk, type AgentState } from "../start-workstream";

const ask = (id: string, over: Partial<AgentAsk> = {}): AgentAsk => ({
  id, kind: "brief", workstreamId: "w", tileId: "t1", status: "waiting", data: {}, error: null, ...over,
});
const send = (asks: AgentAsk[], states: Record<string, AgentState> = {}) =>
  asksToSend(asks, (a) => states[a.tileId!] ?? "idle").map((a) => a.id);

describe("asksToSend", () => {
  it("waits for a busy agent and for a message being typed", () => {
    expect(send([ask("a")])).toEqual(["a"]);
    expect(send([ask("a")], { t1: "stopped" })).toEqual(["a"]);
    expect(send([ask("a")], { t1: "busy" })).toEqual([]);
    expect(send([ask("a")], { t1: "typing" })).toEqual([]);
  });

  it("gives an agent one at a time, in order, without holding up others", () => {
    expect(send([ask("a"), ask("b"), ask("c", { tileId: "t2" })])).toEqual(["a", "c"]);
    expect(send([ask("a", { status: "asked" }), ask("b")])).toEqual([]);
    expect(send([ask("a", { status: "failed" }), ask("b", { tileId: null })])).toEqual([]);
  });
});

it("says what each ask is waiting for", () => {
  expect(askLabel(ask("a"))).toBe("Brief pending");
  expect(askLabel(ask("a", { status: "asked" }))).toBe("Brief pending");
  expect(askLabel(ask("a", { status: "working" }))).toBe("Starting");
  expect(askLabel(ask("a", { kind: "fork", status: "opening" }))).toBe("Copying the conversation");
  expect(askLabel(ask("a", { kind: "finish", status: "ready" }))).toBe("Ready to finish");
  expect(askLabel(ask("a", { status: "failed", error: "git said no" }))).toBe("git said no");
});
