import type { Tile } from "../types";
import { describe, expect, it } from "vitest";
import { agentTile, askLabel, asksToSend, pipelineStartConfig, waitReasons, type AgentAsk, type AgentState, type PipelineStart } from "../start-workstream";
import { BUILTIN_TEMPLATES, type TemplateEntry } from "../pipelines";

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

it("says why a waiting ask hasn't gone out, and nothing for one that is going", () => {
  const states: Record<string, AgentState> = { t1: "busy", t2: "typing", t3: "idle" };
  const asks = [ask("a"), ask("b", { tileId: "t2" }), ask("c", { tileId: "t3" }), ask("d", { tileId: "t3" }), ask("e", { status: "asked", tileId: "t4" })];
  expect(waitReasons(asks, (a) => states[a.tileId!])).toEqual({
    a: "Goes out when its agent finishes its turn",
    b: "Goes out when you send or clear what you are typing there",
    d: "Goes out after another request to the same agent",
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

describe("pipelineStartConfig (mirror of handoff::pipeline_config)", () => {
  const entries: TemplateEntry[] = [
    ...BUILTIN_TEMPLATES.map((t) => ({ id: t.id, name: t.name, builtin: true, path: null, template: t, errors: [] })),
    { id: "broken", name: "broken", builtin: false, path: "x", template: null, errors: ["steps: required"] },
  ];

  it("is null outside Pipeline, and fills the main input from the goal and brief", () => {
    expect(pipelineStartConfig({ goal: "x" }, entries)).toBeNull();
    expect(pipelineStartConfig({ goal: " Summarise ", workMode: "pipeline" }, entries)!.inputs).toEqual({ prompt: "Summarise" });
    const feature = pipelineStartConfig({ goal: "Dark mode", brief: "Use the board.", workMode: "pipeline", pipeline: { templateId: "feature" } }, entries)!;
    expect(feature.inputs.idea).toBe("Dark mode\n\nUse the board.");
    expect(pipelineStartConfig({ goal: "x", workMode: "pipeline", pipeline: { templateId: "one-task", inputs: { prompt: "own" } } }, entries)!.inputs.prompt).toBe("own");
  });

  it("subscribes a monitor template's thread only when it runs on events", () => {
    const watch = (when: "event" | "manual") => pipelineStartConfig({ goal: "Watch", workMode: "pipeline", pipeline: { templateId: "pr-reviews", inputs: { repository: "repo-1" }, when } }, entries)!;
    expect(watch("event").trigger).toEqual({ source: "pr_event", subject: "repo-1" });
    expect(watch("manual").trigger).toBeUndefined();
    expect(() => pipelineStartConfig({ goal: "x", workMode: "pipeline", pipeline: { templateId: "one-task", when: "event" } }, entries)).toThrow("Choose the event that starts it, and what to watch.");
  });

  it("subscribes any other template's thread to the event picked for it", () => {
    const start = (pipeline: Partial<PipelineStart>) => pipelineStartConfig({ goal: "Look into it", workMode: "pipeline", pipeline: { templateId: "one-task", when: "event", ...pipeline } }, entries)!;
    const config = start({ trigger: { source: "ado_run_failed", subject: "https://dev.azure.com/O/P/_build?definitionId=3" } });
    expect(config.trigger).toEqual({ source: "ado_run_failed", subject: "o/p/3" });
    expect(config.inputs).toEqual({ prompt: "Look into it" });
    expect(() => start({ trigger: { source: "sync_problem", subject: "server" } })).toThrow(/Sync server template/);
    expect(() => start({ when: "now", trigger: { source: "pr_event", subject: "r" } })).toThrow("An event starts it only when it runs on an event.");
    expect(() => start({ templateId: "pr-reviews", inputs: { repository: "r" }, trigger: { source: "ado_run_failed", subject: "o/p/3" } })).toThrow("This template has its own event: set what it watches in its inputs.");
  });

  it("refuses an unknown or broken template, a missing step and a bad schedule", () => {
    const start = (pipeline: Record<string, unknown>) => () => pipelineStartConfig({ goal: "x", workMode: "pipeline", pipeline: { templateId: "one-task", ...pipeline } }, entries);
    expect(start({ templateId: "nope" })).toThrow(/nope/);
    expect(start({ templateId: "broken" })).toThrow(/can't be used/);
    expect(start({ startAt: "nope" })).toThrow(/nope/);
    expect(start({ startAt: "task", when: "manual" })).toThrow("Starting from a later step needs the run to start now.");
    expect(start({ when: "schedule" })).toThrow("Choose how often it runs.");
    expect(start({ when: "schedule", frequency: { kind: "interval", minutes: 1 } })).toThrow(/5 minutes/);
  });
});

describe("agentTile", () => {
  const tile = (id: string, tile_type: Tile["tile_type"], config: object) => ({ id, tile_type, config_json: JSON.stringify(config) }) as Tile;

  it("finds the agent in every mode, and says which can be typed to", () => {
    expect(agentTile([tile("a", "copilot_session", { resume_by_id: "s1", cwd: "/x" })])).toMatchObject({ sessionId: "s1", cwd: "/x", terminal: true });
    expect(agentTile([tile("b", "pipeline", { copilot_session_id: "s2" })])).toMatchObject({ sessionId: "s2", terminal: false });
    expect(agentTile([tile("c", "pair_pilot", { pair: { sessionId: "s3" } })])).toMatchObject({ sessionId: "s3", terminal: false });
  });

  it("prefers the pipeline's own agent to a helper, but not one that never ran", () => {
    const helper = tile("h", "copilot_session", { copilot_session_id: "s1" });
    expect(agentTile([helper, tile("p", "pipeline", { copilot_session_id: "s2" })])?.tile.id).toBe("p");
    expect(agentTile([helper, tile("p", "pipeline", {})])?.tile.id).toBe("h");
  });

  it("finds nobody without a conversation, except the tile that was named", () => {
    const tiles = [tile("t", "terminal", { copilot_session_id: "s" }), tile("p", "pipeline", {})];
    expect(agentTile(tiles)).toBeNull();
    expect(agentTile(tiles, "p")).toMatchObject({ sessionId: null });
    expect(agentTile(tiles, "t")).toBeNull();
  });
});
