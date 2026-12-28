import { describe, expect, it } from "vitest";
import { MemoryBackend } from "../memory-backend";
import { pipelineNote, SESSION_BUSY, GATE_REQUIRED, STALE_RUN } from "../memory-pipelines";
import { BUILTIN_TEMPLATES, defaultConfig, type PipelineConfig } from "../../domain/pipelines";
import { STALE_GATE } from "../../domain/pipeline-engine";

const oneTask = (prompt = "Summarise the PRs"): PipelineConfig => defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "one-task")!, { prompt });
const feature = (): PipelineConfig => defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "feature")!, { idea: "Dark mode" });

async function setup(mode: "conversation" | "pipeline" = "pipeline", tileType = "pipeline") {
  const backend = new MemoryBackend();
  const ws = await backend.createWorkstream("research", "/work");
  const tile = await backend.createTile(ws.id, tileType as never, "Main", "{}");
  if (mode === "pipeline") (await backend.listWorkstreams()).find((w) => w.id === ws.id)!.mode = mode;
  const p = backend.pipelines();
  p.delayMs = 1;
  return { backend, ws, tile, p };
}

async function until<T>(read: () => Promise<T> | T, ok: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = await read();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("timed out");
}

const runOf = (p: ReturnType<MemoryBackend["pipelines"]>, id: string) => p.run(id).then((d) => d.run);

describe("memory pipelines (mirror of pipelines.rs)", () => {
  it("runs One task on the workstream's own session and puts its answer in the Inbox and on the phone", async () => {
    const { backend, ws, tile, p } = await setup();
    p.setScript([{ step: "task", outcome: "ok", text: "Three PRs need you." }]);
    const run = await p.start(ws.id, oneTask());
    const config = JSON.parse((await backend.listTiles(ws.id)).find((t) => t.id === tile.id)!.config_json);
    expect(config.copilot_session_id).toBe(run.sessionId);
    const done = await until(() => runOf(p, run.id), (r) => r.status === "done");
    expect(done.engine.answer).toBe("Three PRs need you.");
    const inbox = (await backend.getPrInbox()).agent_messages ?? [];
    expect(inbox.some((m) => m.body.includes("Three PRs need you.") && m.tile_id === tile.id)).toBe(true);
    expect(p.spawnLog(run.id)[0]).toMatchObject({ first: true, sessionId: run.sessionId, cwd: "/work" });
    expect(await p.runs(ws.id)).toHaveLength(1);
    expect((await p.settings(ws.id))?.config.template.id).toBe("one-task");
  });

  it("refuses a second run, an unknown start step, and a workstream with no folder", async () => {
    const { ws, p } = await setup();
    p.setScript([{ outcome: "hold" }]);
    const run = await p.start(ws.id, oneTask());
    await expect(p.start(ws.id, oneTask())).rejects.toThrow(/already running/);
    await p.stop(run.id);
    await expect(p.start(ws.id, feature(), "nope")).rejects.toThrow(/nope/);
    const { backend: b2, ws: w2, p: p2 } = await setup();
    await b2.updateWorkstream(w2.id, { directory: "" } as never).catch(() => undefined);
    const stored = (await b2.listWorkstreams()).find((w) => w.id === w2.id)!;
    stored.directory = "";
    await expect(p2.start(w2.id, oneTask())).rejects.toThrow(/no folder/);
  });

  it("starts from a later step, skipping the earlier ones and naming their files", async () => {
    const { ws, p } = await setup();
    const session = p.sessionOf(ws.id, true)!;
    p.seedSessionFile(session, "files/features/dark-mode/grill-me.md");
    expect(await p.existingFiles(ws.id, feature())).toEqual({ grill: ["files/features/dark-mode/grill-me.md"] });
    p.setScript([{ outcome: "hold" }]);
    const run = await p.start(ws.id, feature(), "spec");
    expect(run.engine.steps.grill).toBe("skipped");
    const detail = await p.run(run.id);
    expect(detail.log.some((e) => e.text.includes("grill-me.md"))).toBe(true);
    const spawned = await until(() => p.spawnLog(run.id), (s) => s.length > 0);
    expect(spawned[0]).toMatchObject({ step: "spec", first: false });
  });

  it("acts on gates by id, asks for changes, answers questions and replies from the phone", async () => {
    const { ws, p } = await setup();
    const config = feature();
    config.skip = { grill: true, "grill-gate": true };
    p.setScript([{ step: "spec", times: 1, outcome: "needs_input" }]);
    const run = await p.start(ws.id, config);
    const asked = await until(() => runOf(p, run.id), (r) => r.engine.gate?.kind === "question");
    await expect(p.answer(run.id, "Use the dark palette", "")).rejects.toThrow(GATE_REQUIRED);
    await p.phoneReplyToRun(run.id, "Use the dark palette", asked.engine.gate!.id);
    const gated = await until(() => runOf(p, run.id), (r) => r.engine.gate?.kind === "approve");
    expect(p.spawnLog(run.id).map((s) => s.prompt).some((pr) => pr.includes("Use the dark palette"))).toBe(true);
    await expect(p.phoneReplyToRun(run.id, "maybe", gated.engine.gate!.id)).rejects.toThrow(/approve/);
    await p.requestChanges(run.id, "Add a test for contrast", gated.engine.gate!.id);
    const again = await until(() => runOf(p, run.id), (r) => r.engine.gate?.kind === "approve" && r.engine.gate.id !== gated.engine.gate!.id);
    expect(again.engine.gate!.step).toBe(gated.engine.gate!.step);
    await expect(p.approve(run.id, gated.engine.gate!.id)).rejects.toThrow(STALE_GATE);
    await p.phoneReplyToRun(run.id, "approve", again.engine.gate!.id);
    await until(() => runOf(p, run.id), (r) => r.engine.steps.plan !== "not_started");
    await expect(p.phoneReplyToRun(run.id, "hi", null)).rejects.toThrow(/which gate/);
  });

  it("retries a failing step once, then stops at a failure gate offering Retry", async () => {
    const { ws, p } = await setup();
    p.setScript([{ step: "task", times: 2, outcome: "crash" }]);
    const run = await p.start(ws.id, oneTask());
    const failed = await until(() => runOf(p, run.id), (r) => r.engine.gate?.kind === "failure");
    expect(p.spawnLog(run.id)).toHaveLength(2);
    await p.retry(run.id, failed.engine.gate!.id);
    await until(() => runOf(p, run.id), (r) => r.status === "done");
  });

  it("stops at the gate when the agent reports its step's fail marker", async () => {
    const { ws, p } = await setup();
    const config = feature();
    config.skip = Object.fromEntries(config.template.steps.filter((s) => s.id !== "review" && s.id !== "ship-gate").map((s) => [s.id, true]));
    p.setScript([{ step: "review", outcome: "fail_marker" }]);
    const run = await p.start(ws.id, config, "review");
    const failed = await until(() => runOf(p, run.id), (r) => r.engine.gate?.kind === "failure");
    expect(failed.engine.gate!.step).toBe("review");
  });

  it("pauses for another mode, refuses a switch mid-step, and goes on with a note when back", async () => {
    const { backend, ws, tile, p } = await setup();
    p.setScript([{ outcome: "hold" }]);
    const run = await p.start(ws.id, feature());
    await until(() => p.spawnLog(run.id), (s) => s.length === 1);
    await expect(backend.setWorkstreamMode(ws.id, tile.id, "conversation", "{}")).rejects.toThrow(/finish its turn/);
    p.release(run.id);
    const gate = await until(() => runOf(p, run.id), (r) => r.engine.gate?.kind === "approve");
    await backend.setWorkstreamMode(ws.id, tile.id, "conversation", (await backend.listTiles(ws.id))[0].config_json);
    expect((await runOf(p, run.id)).engine.paused).toBe(true);
    await p.approve(run.id, gate.engine.gate!.id);
    await backend.setWorkstreamMode(ws.id, tile.id, "pairing", (await backend.listTiles(ws.id))[0].config_json).catch(() => undefined);
    const ws2 = (await backend.listWorkstreams()).find((w) => w.id === ws.id)!;
    expect(ws2.mode).toBe("pairing");
    const before = p.spawnLog(run.id).length;
    await new Promise((r) => setTimeout(r, 20));
    expect(p.spawnLog(run.id)).toHaveLength(before);
    await backend.setWorkstreamMode(ws.id, tile.id, "pipeline", (await backend.listTiles(ws.id))[0].config_json);
    const next = await until(() => p.spawnLog(run.id), (s) => s.length > before);
    expect(next[before].prompt.startsWith(pipelineNote((await runOf(p, run.id)).config, next[before].step))).toBe(true);
    await expect(backend.setWorkstreamMode(ws.id, tile.id, "pipeline", "{}")).rejects.toThrow(/already/);
    await expect(backend.setWorkstreamMode(ws.id, "nope", "conversation", "{}")).rejects.toThrow(/isn't in this workstream/);
  });

  it("refuses a mode switch for an unknown workstream or mode, or a tile that isn't a main tile", async () => {
    const { backend, ws, tile } = await setup();
    const terminal = await backend.createTile(ws.id, "terminal", "Shell", "{}");
    await expect(backend.setWorkstreamMode("nope", tile.id, "conversation", "{}")).rejects.toThrow(/No workstream/);
    await expect(backend.setWorkstreamMode(ws.id, tile.id, "bogus" as never, "{}")).rejects.toThrow(/Unknown mode/);
    await expect(backend.setWorkstreamMode(ws.id, terminal.id, "conversation", "{}")).rejects.toThrow(/can't switch/);
    // A helper Copilot tile doesn't carry the mode: switching it would leave the run going.
    const helper = await backend.createTile(ws.id, "copilot_session", "Helper", "{}");
    await expect(backend.setWorkstreamMode(ws.id, helper.id, "pairing", "{}")).rejects.toThrow(/main tile/);
  });

  it("pauses instead of spawning while the session is open in another tile", async () => {
    const { ws, p } = await setup();
    const session = p.sessionOf(ws.id, true)!;
    p.setSessionOpen(session, true);
    const run = await p.start(ws.id, oneTask());
    const paused = await until(() => p.run(run.id), (d) => !!d.run.engine.paused);
    expect(paused.log.some((e) => e.text === SESSION_BUSY)).toBe(true);
    expect(p.spawnLog(run.id)).toHaveLength(0);
  });

  it("logs config changes, kills a step and stops a run left mid-step at startup", async () => {
    const { ws, p } = await setup();
    p.setScript([{ outcome: "hang" }]);
    const run = await p.start(ws.id, oneTask());
    const running = await until(() => runOf(p, run.id), (r) => !!r.engine.running);
    await p.updateConfig(run.id, { ...running.config, phone: "none" });
    expect((await p.run(run.id)).log.some((e) => e.text.startsWith("Phone notifications"))).toBe(true);
    await p.killStep(run.id, running.engine.execution ?? 0);
    expect(p.killLog()).toHaveLength(1);
    await until(() => runOf(p, run.id), (r) => r.engine.gate?.kind === "failure");
    await expect(p.killStep(run.id, 1)).rejects.toThrow(/No step/);
    const { ws: w2, p: p2 } = await setup();
    p2.setScript([{ outcome: "hang" }]);
    const stale = await p2.start(w2.id, oneTask());
    await until(() => runOf(p2, stale.id), (r) => !!r.engine.running);
    await p2.interruptAll();
    expect((await runOf(p2, stale.id)).engine.gate?.kind).toBe("failure");
  });

  it("AT-13: at a restart, queued events run once as one batch, a cut turn waits at a failure gate, and an event run between turns goes on", async () => {
    const { ws, p } = await setup();
    const sync = BUILTIN_TEMPLATES.find((t) => t.id === "sync-server")!;
    const ask = (id: string) => ({ id, type: "prompt" as const, label: id, prompt: "Look at {{events}}" });
    await p.setSettings(ws.id, defaultConfig({ ...sync, steps: [ask("one"), ask("two")] }, {}));
    const event = (n: number) => ({ source: "sync_problem" as const, subject: "server", dedupKey: `e${n}`, title: `Problem ${n}`, payload: {}, at: Date.now() });

    p.gapMs = 60;
    const between = (await p.deliverEvent(event(1))).started[0];
    await until(() => runOf(p, between), (r) => r.engine.steps.one === "done" && !r.engine.running);
    expect(await p.restart()).toEqual([]);
    expect((await runOf(p, between)).engine.gate).toBeNull();
    await until(() => runOf(p, between), (r) => r.status === "done");

    p.gapMs = 0;
    p.setScript([{ outcome: "hold", times: 1 }]);
    const cut = (await p.deliverEvent(event(2))).started[0];
    await until(() => runOf(p, cut), (r) => !!r.engine.running);
    await p.deliverBatch([event(3), event(4)]);
    expect(await p.restart()).toEqual([]);
    const gate = (await runOf(p, cut)).engine.gate!;
    expect(gate.kind).toBe("failure");
    await p.retry(cut, gate.id);
    await until(() => runOf(p, cut), (r) => r.status === "done");
    const all = await until(() => p.runs(ws.id), (r) => r.length === 3 && r.every((x) => x.status === "done"));
    expect(all.map((r) => r.config.batch?.length).sort()).toEqual([1, 1, 2]);
  });

  it("pointed elsewhere, a thread skips what waited from before, with the reason; a pause outlives a change of inputs", async () => {
    const { ws, p } = await setup();
    const watch = (id: number) => defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "ado-pipeline-watch")!, { pipeline: `https://dev.azure.com/o/p/_build?definitionId=${id}` });
    await p.configure(ws.id, watch(1), null);
    p.setScript([{ outcome: "hold", times: 1 }]);
    const event = (n: number) => ({ source: "ado_run_failed" as const, subject: "o/p/1", dedupKey: `e${n}`, title: `Run ${n}`, payload: {}, at: Date.now() });
    const first = (await p.deliverEvent(event(1))).started[0];
    await until(() => p.spawnLog(first), (s) => s.length > 0);
    await p.deliverEvent(event(2));
    await p.pauseSchedule(ws.id, true);
    await p.configure(ws.id, watch(2), null);
    expect((await p.settings(ws.id))!.paused).toBe(true);
    const [waited] = await p.events(ws.id);
    expect(waited.skipped).toBe("Skipped: this thread now watches o/p/2, and this was about o/p/1.");
    p.release(first);
    await until(() => runOf(p, first), (r) => r.status === "done");
    await p.pauseSchedule(ws.id, false);
    expect(await p.restart()).toEqual([]);
    await p.configure(ws.id, oneTask(), null);
    expect((await p.settings(ws.id))!.paused).toBe(false);
  });

  it("schedules: runs when due in the same session, skips while busy, never catches up, pauses after 3 failures", async () => {
    const { backend, ws, p } = await setup();
    await expect(p.setSchedule(ws.id, { kind: "interval", minutes: 10 })).rejects.toThrow(/template/);
    await p.setSettings(ws.id, oneTask());
    await expect(p.setSchedule(ws.id, { kind: "interval", minutes: 1 })).rejects.toThrow("A schedule can't run more often than every 5 minutes.");
    const t0 = Date.now();
    await p.setSchedule(ws.id, { kind: "interval", minutes: 10 });
    const settings = (await p.settings(ws.id))!;
    const due = settings.nextRunAt!;
    expect(await p.tick(due - 1, t0)).toEqual([]);
    const [first] = await p.tick(due, due - 1);
    await until(() => runOf(p, first), (r) => r.status === "done");
    const [second] = await p.tick(due + 600_000, due + 599_000);
    await until(() => runOf(p, second), (r) => r.status === "done");
    expect((await runOf(p, first)).sessionId).toBe((await runOf(p, second)).sessionId);
    expect((await runOf(p, second)).trigger).toBe("schedule");
    expect(await p.tick(due + 3_600_000, null)).toEqual([]);
    const session = p.sessionOf(ws.id, false)!;
    p.setSessionOpen(session, true);
    const next = (await p.settings(ws.id))!.nextRunAt!;
    expect(await p.tick(next, next - 1)).toEqual([]);
    expect((await p.settings(ws.id))!.lastResult).toBe("skipped");
    p.setSessionOpen(session, false);
    (await backend.listWorkstreams()).find((w) => w.id === ws.id)!.directory = "";
    for (let k = 0; k < 3; k++) {
      const at = (await p.settings(ws.id))!.nextRunAt!;
      await p.tick(at, at - 1);
    }
    const paused = (await p.settings(ws.id))!;
    expect([paused.paused, paused.failures]).toEqual([true, 3]);
    await p.pauseSchedule(ws.id, false);
    expect((await p.settings(ws.id))!.failures).toBe(0);
    (await backend.listWorkstreams()).find((w) => w.id === ws.id)!.directory = "/work";
    const now = await p.runNow(ws.id);
    expect(now.trigger).toBe("manual");
  });

  it("lists built-in and file templates, refuses invalid ones and saves new ones", async () => {
    const { p } = await setup();
    p.seedTemplateFile({ id: "broken", name: "broken", builtin: false, path: "~/.workstreams/pipelines/broken.yaml", template: null, errors: ["steps[0].type: must be prompt or gate"] });
    p.seedTemplateFile({ id: "feature", name: "Feature copy", builtin: false, path: "x", template: BUILTIN_TEMPLATES[1], errors: [] });
    const list = await p.templates();
    expect(list.filter((t) => t.builtin).map((t) => t.id)).toEqual(["one-task", "feature", "ado-pipeline-watch", "pr-reviews", "sync-server"]);
    expect(list.find((t) => t.id === "broken")!.errors[0]).toMatch(/type/);
    expect(list.find((t) => !t.builtin && t.id === "feature")!.template).toBeNull();
    const mine = { ...BUILTIN_TEMPLATES[0], id: "digest", name: "Digest", builtin: undefined, path: undefined };
    expect(await p.saveTemplate(mine)).toBe("~/.workstreams/pipelines/digest.yaml");
    await expect(p.saveTemplate(mine)).rejects.toThrow(/already exists/);
    await expect(p.saveTemplate({ ...mine, id: "one-task" })).rejects.toThrow(/built-in/);
    await expect(p.saveTemplate({ ...mine, id: "x2", steps: [] })).rejects.toThrow();
  });

  it("gives a Pair Pilot tile's session to the run", async () => {
    const { backend, ws, p } = await setup("conversation", "pair_pilot");
    const tile = (await backend.listTiles(ws.id))[0];
    await backend.updateTileConfig(tile.id, JSON.stringify({ pair: { sessionId: "11111111-1111-4111-8111-111111111111" } }));
    expect(p.sessionOf(ws.id, true)).toBe("11111111-1111-4111-8111-111111111111");
  });
});

describe("memory pipelines: mode, archive and settings guards", () => {
  it("runs and goes on only in Pipeline mode, and never for an archived workstream", async () => {
    const { backend, ws, p } = await setup("conversation", "copilot_session");
    await expect(p.start(ws.id, oneTask())).rejects.toThrow(/Conversation mode/);
    (await backend.listWorkstreams()).find((w) => w.id === ws.id)!.mode = "pipeline";
    p.setScript([{ step: "task", outcome: "hold" }]);
    const run = await p.start(ws.id, oneTask());
    await until(() => p.spawnLog(run.id).length, (n) => n === 1);
    p.release(run.id);
    await until(() => runOf(p, run.id), (r) => r.status === "done");
    const second = await p.start(ws.id, oneTask("Again"));
    await backend.updateWorkstream(ws.id, { status: "archived" });
    expect((await runOf(p, second.id)).status).toBe("stopped");
    await expect(p.start(ws.id, oneTask())).rejects.toThrow(/archived/);
  });

  it("refuses to go on with a paused run while the workstream is in another mode", async () => {
    const { backend, ws, p } = await setup();
    p.setScript([{ step: "task", outcome: "hold" }]);
    const run = await p.start(ws.id, oneTask());
    await until(() => p.spawnLog(run.id).length, (n) => n === 1);
    p.release(run.id);
    await p.pauseForSwitch(ws.id).catch(() => false);
    (await backend.listWorkstreams()).find((w) => w.id === ws.id)!.mode = "conversation";
    await expect(p.continueRun(run.id)).rejects.toThrow(/another mode/);
  });

  it("saves settings and schedule together, or neither", async () => {
    const { ws, p } = await setup();
    await p.configure(ws.id, oneTask(), { kind: "interval", minutes: 30 });
    await expect(p.configure(ws.id, oneTask("Other"), { kind: "interval", minutes: 1 })).rejects.toThrow(/5 minutes/);
    const kept = (await p.settings(ws.id))!;
    expect(kept.config.inputs.prompt).toBe("Summarise the PRs");
    expect(kept.frequency).toEqual({ kind: "interval", minutes: 30 });
    expect((await p.configure(ws.id, oneTask("Other"), null)).frequency).toBeNull();
  });

  it("stops a run mid-turn from the phone, and refuses a reply meant for another run", async () => {
    const { ws, p } = await setup();
    p.setScript([{ step: "task", outcome: "hold" }]);
    const run = await p.start(ws.id, oneTask());
    await until(() => p.spawnLog(run.id).length, (n) => n === 1);
    await expect(p.phoneReply(ws.id, "stop", null, "an-older-run")).rejects.toThrow(STALE_RUN);
    await expect(p.phoneReply(ws.id, "approve", "g1", null)).rejects.toThrow(STALE_RUN);
    expect((await p.phoneReply(ws.id, "Stop.", null, run.id)).status).toBe("stopped");
  });
});

describe("memory pipelines on the phone (D11)", () => {
  it("runs now from the workstream's thread, and acts on its run", async () => {
    const { ws, p } = await setup();
    await expect(p.phoneReply(ws.id, "run now", null)).rejects.toThrow(/no pipeline/);
    await p.setSettings(ws.id, oneTask());
    await expect(p.phoneReply(ws.id, "approve", "g1")).rejects.toThrow(/run now/);
    p.setScript([{ outcome: "hold" }]);
    const run = await p.phoneReply(ws.id, "Run now.", null);
    await until(() => p.spawnLog(run.id), (s) => s.length === 1);
    await expect(p.phoneReply(ws.id, "run now", null)).rejects.toThrow(/already running/);
    await expect(p.phoneReply(ws.id, "stop", "g9")).rejects.toThrow();
  });
});

describe("monitor events (mirror of pipeline_events.rs)", () => {
  const X = "https://dev.azure.com/contoso/app/_build?definitionId=11";
  const watch = (link = X, triage = "on") => ({ ...defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "ado-pipeline-watch")!, { pipeline: link, triage }) });
  const prs = () => defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "pr-reviews")!, { repository: "repo-1" });
  const failed = (n: number, at = Date.now()) => ({ source: "ado_run_failed" as const, subject: "contoso/app/11", dedupKey: `11:${n}`, title: `Run ${n} failed on main`, payload: { detail: "Branch: main" }, at });
  const inbox = async (backend: MemoryBackend) => (await backend.getPrInbox()).agent_messages ?? [];

  async function thread(config: PipelineConfig) {
    const s = await setup();
    await s.p.setSettings(s.ws.id, config);
    return s;
  }

  it("runs only the thread that watches the event, with the event in its first prompt, and ignores a repeat", async () => {
    const { backend, ws, p } = await thread(watch());
    const other = await backend.createWorkstream("other", "/other");
    await backend.createTile(other.id, "pipeline" as never, "Main", "{}");
    (await backend.listWorkstreams()).find((w) => w.id === other.id)!.mode = "pipeline";
    await p.setSettings(other.id, watch("https://dev.azure.com/contoso/app/_build?definitionId=22"));
    p.setScript([{ outcome: "hold" }]);
    const delivery = await p.deliverEvent(failed(7));
    expect(delivery).toMatchObject({ queued: [ws.id], skipped: [], duplicates: [] });
    expect(await p.runs(other.id)).toEqual([]);
    const spawned = await until(() => p.spawnLog(delivery.started[0]), (s) => s.length > 0);
    expect(spawned[0].prompt).toContain("1. Run 7 failed on main\n   Branch: main");
    expect((await p.deliverEvent(failed(7))).duplicates).toEqual([ws.id]);
    expect((await p.events(ws.id))[0]).toMatchObject({ runId: delivery.started[0], skipped: null });
    await expect(p.deliverEvent({ ...failed(8), source: "mail" as never })).rejects.toThrow(/Unknown event source/);
  });

  it("batches events that arrive during a run, and those that arrive in another mode, into one run each", async () => {
    const { backend, ws, tile, p } = await thread(watch());
    p.setScript([{ outcome: "hold" }]);
    const first = (await p.deliverEvent(failed(1))).started[0];
    await until(() => p.spawnLog(first), (s) => s.length > 0);
    for (const n of [2, 3, 4]) expect((await p.deliverEvent(failed(n))).started).toEqual([]);
    p.setScript([{ outcome: "ok", text: "NO_ISSUE: flaky" }]);
    p.release(first);
    const runs = await until(() => p.runs(ws.id), (r) => r.length === 2 && r.every((x) => x.status === "done"));
    expect(runs[0].config.batch?.map((e) => e.title)).toEqual(["Run 2 failed on main", "Run 3 failed on main", "Run 4 failed on main"]);
    const config = (await backend.listTiles(ws.id)).find((t) => t.id === tile.id)!.config_json;
    await backend.setWorkstreamMode(ws.id, tile.id, "conversation", config);
    for (const n of [5, 6]) expect((await p.deliverEvent(failed(n))).started).toEqual([]);
    expect(await p.runs(ws.id)).toHaveLength(2);
    const back = (await backend.listTiles(ws.id)).find((t) => t.id === tile.id)!.config_json;
    await backend.setWorkstreamMode(ws.id, tile.id, "pipeline", back);
    const all = await until(() => p.runs(ws.id), (r) => r.length === 3);
    expect(all[0].config.batch).toHaveLength(2);
    expect(all[0].trigger).toBe("event");
  });

  it("posts a NO_ISSUE triage nowhere and an ISSUE once, as a triage entry, with no finish notice", async () => {
    const { backend, p } = await thread(watch());
    p.setScript([{ outcome: "ok", times: 1, text: "NO_ISSUE: flaky network" }, { outcome: "ok", text: "ISSUE: the build script broke" }]);
    const quiet = (await p.deliverEvent(failed(1))).started[0];
    await until(() => runOf(p, quiet), (r) => r.status === "done");
    expect(await inbox(backend)).toHaveLength(0);
    const loud = (await p.deliverEvent(failed(2))).started[0];
    await until(() => runOf(p, loud), (r) => r.status === "done");
    // An ADO pipeline watch's ISSUE is the Inbox's triage entry, not a message (Phase 4).
    expect(await inbox(backend)).toHaveLength(0);
    const entries = (await backend.getPrInbox()).pipeline_triages!;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ status: "issue", summary: "the build script broke" });
  });

  it("runs a Notify-only thread without spawning Copilot", async () => {
    const { backend, ws, p } = await thread(defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "sync-server")!));
    const run = (await p.deliverEvent({ source: "sync_problem", subject: "server", dedupKey: "cpu-1", title: "CPU at 95%", payload: { kind: "cpu", detail: "Look at the box." }, at: Date.now() })).started[0];
    await until(() => runOf(p, run), (r) => r.status === "done");
    expect(p.spawnLog(run)).toEqual([]);
    const items = (await inbox(backend)).filter((m) => m.workstream_id === ws.id);
    expect(items).toHaveLength(1);
    expect(items[0].body).toContain("1. CPU at 95%\n   Look at the box.");
  });

  it("sends a PR reviews thread's notice to the phone only, once turned on: the PR inbox keeps the Inbox entry", async () => {
    expect(prs().phone).toBe("none");
    const { backend, ws, p } = await thread({ ...prs(), phone: "every" });
    const run = (await p.deliverEvent({ source: "pr_event", subject: "repo-1", dedupKey: "c1", title: "New comment on PR 9", payload: { detail: "One nit." }, at: Date.now() })).started[0];
    await until(() => runOf(p, run), (r) => r.status === "done");
    expect(p.spawnLog(run)).toEqual([]);
    expect((await inbox(backend)).filter((m) => m.workstream_id === ws.id)).toEqual([]);
    const phone = (await backend.companionListSessions()).find((t) => t.tileId === `pipeline:${ws.id}`);
    expect(phone?.messages.map((m) => m.text)).toEqual([expect.stringContaining("1. New comment on PR 9\n   One nit.")]);
  });

  it("skips an event over the 24-hour cap with the reason, trims old runs, and stops a step at the timeout", async () => {
    const { ws, p } = await thread({ ...watch(), limits: { cap24h: 2, timeoutMinutes: 1, keepRuns: 10 } });
    p.setScript([{ outcome: "ok", text: "NO_ISSUE: fine" }]);
    const hour = 60 * 60 * 1000;
    const t0 = Date.now();
    for (const n of [1, 2]) {
      const run = (await p.deliverEvent(failed(n, t0 + n * hour))).started[0];
      await until(() => runOf(p, run), (r) => r.status === "done");
    }
    const third = await p.deliverEvent(failed(3, t0 + 3 * hour));
    expect(third).toMatchObject({ started: [], skipped: [ws.id] });
    expect((await p.events(ws.id))[0].skipped).toMatch(/cap of 2 event-triggered runs/);
    expect((await p.settings(ws.id))?.lastError).toMatch(/cap of 2/);
    const { ws: w2, p: p2 } = await thread({ ...prs(), limits: { cap24h: 100, timeoutMinutes: 60, keepRuns: 2 } });
    for (const n of [1, 2, 3, 4]) {
      const run = (await p2.deliverEvent({ source: "pr_event", subject: "repo-1", dedupKey: `c${n}`, title: `C${n}`, at: Date.now() + n })).started[0];
      await until(() => runOf(p2, run), (r) => r.status === "done");
    }
    expect(await p2.runs(w2.id)).toHaveLength(2);
    const { p: p3 } = await thread({ ...watch(), limits: { cap24h: 10, timeoutMinutes: 1, keepRuns: 10 } });
    p3.minuteMs = 20;
    p3.setScript([{ outcome: "hang" }]);
    const hung = (await p3.deliverEvent(failed(1))).started[0];
    const failedRun = await until(() => runOf(p3, hung), (r) => r.status === "failed");
    expect(failedRun.engine.gate?.text).toMatch(/after 1 minute, its thread's timeout/);
    expect(p3.killLog().map((k) => k.runId)).toEqual([hung]);
  });

  it("lists the pipelines that run on their own, in Pipeline mode only", async () => {
    const { ws, p } = await thread(watch());
    expect(await p.automations()).toEqual([{ workstreamId: ws.id, by: "event", paused: false }]);
    await p.pauseSchedule(ws.id, true);
    expect((await p.automations())[0].paused).toBe(true);
    await p.configure(ws.id, { ...watch(), trigger: undefined }, { kind: "interval", minutes: 30 });
    expect((await p.automations())[0].by).toBe("schedule");
    await p.configure(ws.id, { ...watch(), trigger: undefined }, null);
    expect(await p.automations()).toEqual([]);
  });

  it("counts trimmed runs toward the 24-hour cap", async () => {
    const { ws, p } = await thread({ ...prs(), limits: { cap24h: 3, timeoutMinutes: 60, keepRuns: 1 } });
    const hour = 60 * 60 * 1000;
    const t0 = Date.now();
    const send = async (n: number, at: number) => {
      const { started } = await p.deliverEvent({ source: "pr_event", subject: "repo-1", dedupKey: `c${n}`, title: `C${n}`, at });
      for (const run of started) await until(() => runOf(p, run), (r) => r.status === "done");
      return started.length;
    };
    const started: number[] = [];
    for (const n of [0, 1, 2, 3]) started.push(await send(n, t0 + n * hour));
    expect(started).toEqual([1, 1, 1, 0]);
    expect(await send(4, t0 + 24 * hour)).toBe(1);
    expect(await p.runs(ws.id)).toHaveLength(1);
  });

  it("starts a monitor thread in its template's topic from the Start dialog's options", async () => {
    const backend = new MemoryBackend();
    const started = await backend.topics().start({
      goal: "Watch the build", workMode: "pipeline", place: "folder",
      pipeline: { templateId: "ado-pipeline-watch", inputs: { pipeline: X }, when: "event" },
    });
    expect(started.topic).toBe("ADO pipelines");
    const again = await backend.topics().start({ goal: "Watch PRs", workMode: "pipeline", place: "folder", pipeline: { templateId: "pr-reviews", inputs: { repository: "repo-1" } } });
    expect(again.topic).toBe("PR reviews");
    expect((await backend.pipelines().settings(started.workstreamId))?.config.trigger).toEqual({ source: "ado_run_failed", subject: "contoso/app/11" });
    expect((await backend.pipelines().settings(again.workstreamId))?.config.trigger).toBeUndefined();
    expect(await backend.pipelines().runs(again.workstreamId)).toHaveLength(1);
  });

  it("a kind muted in a thread's settings delivers nothing to it, until the mute ends (C3)", async () => {
    const t0 = Date.now();
    const sync = { ...defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "sync-server")!), mutes: { doc_size: t0 + 1000 } };
    const { ws, p } = await thread(sync);
    p.setScript([{ outcome: "hold" }]);
    const problem = (kind: string, key: string, at: number) => ({ source: "sync_problem" as const, subject: "server", dedupKey: key, title: `Sync ${kind}`, payload: { kind }, at });
    expect(await p.deliverEvent(problem("doc_size:abc", "d1", t0))).toMatchObject({ queued: [], muted: [ws.id] });
    expect(await p.events(ws.id)).toEqual([]);
    expect((await p.deliverEvent(problem("cpu", "c1", t0))).queued).toEqual([ws.id]);
    expect((await p.deliverEvent(problem("doc_size:abc", "d2", t0 + 2000))).queued).toEqual([ws.id]);
  });

  it("a run keeps its own trigger when its settings change, and settings with no step to run are refused", async () => {
    const { backend, ws, p } = await setup();
    const config = defaultConfig(BUILTIN_TEMPLATES.find((t) => t.id === "ado-pipeline-watch")!, { pipeline: "o/p/1", triage: "on" });
    p.setScript([{ outcome: "hold" }]);
    const run = await p.start(ws.id, config);
    const updated = await p.updateConfig(run.id, { ...config, trigger: null, phone: "none" });
    expect(updated.config).toMatchObject({ phone: "none", trigger: { subject: "o/p/1" } });
    const idle = { ...config, skip: { triage: true } };
    await expect(p.updateConfig(run.id, idle)).rejects.toThrow("No step would run with these settings");
    await expect(p.setSettings(ws.id, idle)).rejects.toThrow("No step would run with these settings");
    // With triage off its Notify step runs; this run, triaging, keeps its own step.
    const off = { ...idle, inputs: { ...config.inputs, triage: "off" } };
    await p.setSettings(ws.id, off);
    expect((await p.updateConfig(run.id, off)).config.skip).toEqual({});
    await backend.updateWorkstream(ws.id, { status: "archived" });
  });
});
