import { describe, it, expect } from "vitest";
import { MemoryBackend } from "../memory-backend";
import type { PrInboxItem } from "../../domain/pr-inbox";

const comment = (id: string, over: Partial<PrInboxItem> = {}): PrInboxItem => ({
  id, project_id: "", repo_name: "Repo", pr_id: 42, kind: "comment", title: "Fix race", author: "Ana", summary: "Dev commented: looks good",
  url: "https://dev.azure.com/o/p/_git/r/pullrequest/42", is_read: false, discovered_at: "2100-03-01T12:00:00Z", subject: "Dev", outcome: "", ...over,
});

async function setup() {
  const b = new MemoryBackend();
  let now = new Date(2100, 2, 1, 9, 30);
  b.setDigestClock(() => now);
  const repo = await b.createProject("Repo", "/repo");
  const ws = await b.createWorkstream("Bench", "/b");
  const tile = await b.createTile(ws.id, "copilot_session", "S", "{}");
  b.seedPipelineDefinition({ organization: "skype", project: "SCC", definition_id: 1, name: "CI" });
  b.seedPipelineDefinition({ organization: "skype", project: "SCC", definition_id: 2, name: "Daily" });
  const ci = "https://dev.azure.com/skype/SCC/_build?definitionId=1";
  const daily = "https://dev.azure.com/skype/SCC/_build?definitionId=2";
  await b.startAdoPipelineWatch(ci, { mode: "failures", triage: "off" });
  await b.startAdoPipelineWatch(daily, { mode: "failure_report", triage: "off" });
  // The poller sees the threads now: they take runs from here on.
  await b.pollPipelines();
  await b.startPrReviewsThread(repo.id);
  await b.recordPrInboxEvent(comment("before", { project_id: repo.id }));
  return { b, repo, ws, tile, ci, daily, setNow: (d: Date) => { now = d; } };
}

const count = async (b: MemoryBackend) => {
  const s = await b.getPrInbox();
  return s.items.length + s.pipeline_items!.length + s.pipeline_digests!.length + s.agent_messages!.length;
};

describe("MemoryBackend Mute all", () => {
  it("drops every source while muted and replays nothing after (AT-9)", async () => {
    const { b, repo, ws, tile, ci, daily, setNow } = await setup();
    expect(await count(b)).toBe(1);
    expect(await b.setInboxMute(true)).toEqual({ muted: true, until: null });
    await b.recordPrInboxEvent(comment("muted-comment", { project_id: repo.id, summary: "Dev commented: muted" }));
    await b.finishPipelineRun(ci, { id: 1, number: "1", result: "failed", branch: "main", finished_at: new Date(2100, 2, 1, 10).toISOString() });
    await b.finishPipelineRun(daily, { id: 2, number: "2", result: "failed", branch: "main", finished_at: new Date(2100, 2, 1, 10).toISOString() });
    expect(b.postAgentMessage(ws.id, tile.id, "done", "Finished")).toBeNull();
    await b.postAppInboxMessage(ws.id, tile.id, "error", "Schedule paused", "");
    await b.syncMonitorApply([], [{ id: "cpu-1", kind: "cpu", event: "started", at: 1, message: "m", hint: "h", is_read: false }], []);
    setNow(new Date(2100, 2, 2, 9, 0));
    expect(await b.runDigestPass()).toEqual([]);
    expect(await count(b)).toBe(1);
    expect((await b.syncMonitorState()).events).toEqual([]);
    expect((await b.getPrInbox()).mute).toEqual({ muted: true, until: null });

    await b.setInboxMute(false);
    await b.recordPrInboxEvent(comment("muted-comment-again", { project_id: repo.id, summary: "Dev commented: muted" }));
    await b.finishPipelineRun(ci, { id: 1, number: "1", result: "failed", branch: "main", finished_at: new Date(2100, 2, 1, 10).toISOString() });
    setNow(new Date(2100, 2, 3, 9, 0));
    await b.runDigestPass();
    expect(await count(b)).toBe(1);
    await b.recordPrInboxEvent(comment("new", { project_id: repo.id, summary: "Dev commented: new", discovered_at: new Date(2100, 2, 3, 9, 30).toISOString() }));
    expect(await count(b)).toBe(2);
  });

  it("ends a mute by itself at its time, across a reload (AT-10)", async () => {
    const saved = new Map<string, string>();
    const store = { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => { saved.set(k, v); } };
    const { b, setNow } = await setup();
    b.useInboxSettingsStore(store);
    const until = new Date(2100, 2, 2, 8, 0).toISOString();
    await expect(b.setInboxMute(true, new Date(2000, 0, 1).toISOString())).rejects.toThrow("future");
    expect(await b.setInboxMute(true, until)).toEqual({ muted: true, until });
    const reloaded = new MemoryBackend();
    let now = new Date(2100, 2, 1, 22, 0);
    reloaded.setDigestClock(() => now);
    reloaded.useInboxSettingsStore(store);
    expect((await reloaded.getPrInbox()).mute).toEqual({ muted: true, until });
    now = new Date(2100, 2, 2, 8, 0);
    expect((await reloaded.getPrInbox()).mute).toEqual({ muted: false, until: null });
    setNow(new Date(2100, 2, 1, 23, 0));
    expect(b.isInboxMuted()).toBe(true);
  });

  it("ends an expired mute at its until, so runs after it still count after a restart (f3)", async () => {
    const { b, ci, daily, setNow } = await setup();
    await b.setInboxMute(true, new Date(2100, 2, 2, 8, 0).toISOString());
    setNow(new Date(2100, 2, 2, 10, 0));
    await b.finishPipelineRun(ci, { id: 5, number: "5", result: "failed", branch: "main", finished_at: new Date(2100, 2, 2, 8, 30).toISOString() });
    await b.finishPipelineRun(daily, { id: 6, number: "6", result: "failed", branch: "main", finished_at: new Date(2100, 2, 2, 8, 30).toISOString() });
    expect((await b.getPrInbox()).pipeline_items!.map((i) => i.run_id)).toEqual([5]);
    await b.runDigestPass();
    expect((await b.getPrInbox()).pipeline_digests!.map((d) => d.runs.map((r) => r.run_id))).toEqual([[6]]);
  });

  it("drops a PR event timed inside a past mute even when first seen after it (f8)", async () => {
    const { b, repo, setNow } = await setup();
    setNow(new Date(2100, 2, 1, 10, 0));
    await b.setInboxMute(true);
    setNow(new Date(2100, 2, 2, 10, 0));
    await b.setInboxMute(false);
    await b.recordPrInboxEvent(comment("during", { project_id: repo.id, summary: "Dev commented: during", discovered_at: new Date(2100, 2, 1, 12).toISOString() }));
    await b.recordPrInboxEvent(comment("after", { project_id: repo.id, summary: "Dev commented: after", discovered_at: new Date(2100, 2, 2, 11).toISOString() }));
    expect((await b.getPrInbox()).items.map((i) => i.id).sort()).toEqual(["after", "before"]);
  });

  it("AT-13: the problems one sync check finds run as one batch, each notified once", async () => {
    const b = new MemoryBackend();
    const { workstreamId } = await b.topics().start({
      goal: "Watch the sync server", name: "Sync server", workMode: "pipeline", place: "folder",
      pipeline: { templateId: "sync-server", inputs: {}, when: "event" },
    });
    const found = ["cpu", "disk"].map((kind) => ({ id: `${kind}-1-started`, kind, event: "started" as const, at: 1, message: kind, hint: "h", is_read: false }));
    await b.syncMonitorApply([], found, found);
    await b.syncMonitorApply([], found, found);
    expect((await b.pipelines().runs(workstreamId)).map((r) => r.config.batch?.length)).toEqual([2]);
    expect(b.syncNotifications().map((e) => e.kind)).toEqual(["cpu", "disk"]);
  });

  it("silences a monitor's notice on the phone too when muted after its event came, but not another pipeline's result", async () => {
    const b = new MemoryBackend();
    const pipes = b.pipelines();
    pipes.delayMs = 1;
    const start = async (name: string, templateId: string, inputs: Record<string, string>, when: "event" | "manual") =>
      (await b.topics().start({ goal: name, name, workMode: "pipeline", place: "folder", pipeline: { templateId, inputs, when } })).workstreamId;
    const sync = await start("Sync", "sync-server", {}, "event");
    const task = await start("Task", "one-task", { prompt: "Go" }, "manual");
    await b.setWorkstreamMode(sync, (await b.listTiles(sync))[0].id, "conversation", "{}");
    await pipes.deliverEvent({ source: "sync_problem", subject: "server", dedupKey: "c", title: "CPU", payload: {}, at: Date.now() });
    await b.setInboxMute(true);
    await b.setWorkstreamMode(sync, (await b.listTiles(sync))[0].id, "pipeline", "{}");
    await pipes.runNow(task);
    await new Promise((r) => setTimeout(r, 60));
    expect((await pipes.runs()).map((r) => r.status)).toEqual(["done", "done"]);
    const threads = (await b.companionListSessions()).filter((s) => s.messages.length > 0).map((s) => s.tileId);
    expect(threads).toEqual([`pipeline:${task}`]);
  });
});
