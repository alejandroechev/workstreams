import { beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryBackend } from "../memory-backend";
import { autoName } from "../memory-topics";
import type { TopicsPort } from "../topics-port";
import { BUILTIN_TEMPLATES, defaultConfig } from "../../domain/pipelines";

let backend: MemoryBackend;
let topics: TopicsPort;
beforeEach(() => {
  backend = new MemoryBackend();
  topics = backend.topics();
});
const session = (id: string) => JSON.stringify({ copilot_session_id: id });

describe("topics follow their workstreams", () => {
  it("gives each workstream its own topic, or the one it was made in", async () => {
    const repo = await backend.createProject("App", "/app");
    const one = await backend.createWorkstream("One", "/w", { projectId: repo.id });
    const two = await backend.createWorkstream("Two", "/x", { topicId: one.topic_id });
    expect(two.topic_id).toBe(one.topic_id);
    expect(await topics.list()).toMatchObject([{ name: "One", default_project_id: repo.id, project_ids: [repo.id], status: "active" }]);
  });

  it("removes an emptied topic unless it has a log, and archives a quiet one", async () => {
    const [a, b, c] = await Promise.all(["A", "B", "C"].map((n) => backend.createWorkstream(n, "/w")));
    await topics.addLog(b.topic_id, "known");
    await topics.moveWorkstream(a.id, c.topic_id);
    await topics.moveWorkstream(b.id, c.topic_id);
    expect((await topics.list()).map((t) => t.name)).toEqual(["B", "C"]);
    for (const ws of [a, b, c]) await backend.updateWorkstream(ws.id, { status: "archived" });
    expect((await topics.list()).map((t) => t.status)).toEqual(["active", "archived"]);
    await expect(topics.setArchived(b.topic_id, true)).resolves.toBeUndefined();
    await backend.updateWorkstream(a.id, { status: "active" });
    await expect(topics.setArchived(c.topic_id, true)).rejects.toThrow(/Archive its workstreams first/);
    await expect(topics.moveWorkstream(a.id, "nope")).rejects.toThrow(/No topic/);
  });

  it("archives a topic with its last workstream even when it has a log", async () => {
    const ws = await backend.createWorkstream("Madrid", "/w");
    await topics.addLog(ws.topic_id, "Hotel booked");
    await backend.updateWorkstream(ws.id, { status: "archived" });
    expect((await topics.list()).find((t) => t.id === ws.topic_id)?.status).toBe("archived");
    await backend.updateWorkstream(ws.id, { status: "active" });
    expect((await topics.list()).find((t) => t.id === ws.topic_id)?.status).toBe("active");
  });

  it("renames a topic with its only workstream until you name it yourself", async () => {
    const ws = await backend.createWorkstream("Old", "/w");
    await backend.updateWorkstream(ws.id, { name: "New" });
    expect((await topics.list())[0].name).toBe("New");
    await topics.rename(ws.topic_id, "Mine");
    await backend.updateWorkstream(ws.id, { name: "Newer" });
    expect((await topics.list())[0].name).toBe("Mine");
  });
});

it("keeps a log that only grows, with one way to erase", async () => {
  const topic = await topics.create("Madrid");
  await topics.addLog(topic.id, " February ");
  await topics.addLog(topic.id, "March", 1);
  await expect(topics.addLog(topic.id, "x", 9)).rejects.toThrow(/no entry #9/);
  await expect(topics.addLog(topic.id, "  ")).rejects.toThrow(/needs some text/);
  expect((await topics.listLog(topic.id)).map((e) => [e.number, e.text, e.replaced_by])).toEqual([[1, "February", 2], [2, "March", null]]);
  await topics.eraseLog(topic.id, 2);
  expect((await topics.listLog(topic.id))[1]).toMatchObject({ number: 2, text: null, erased: true });
  expect((await topics.listLog(topic.id))[0].replaced_by).toBeNull();
  await expect(topics.eraseLog(topic.id, 2)).rejects.toThrow(/to erase/);
});

it("keeps tags, repos and links on a topic", async () => {
  const topic = await topics.create("Kaksin");
  const [p, q] = [await backend.createProject("P", "/p"), await backend.createProject("Q", "/q")];
  const tag = await topics.createTag("Équipe");
  expect((await topics.createTag(" équipe ")).id).toBe(tag.id);
  const other = await topics.createTag("Other");
  await expect(topics.renameTag(other.id, "ÉQUIPE")).rejects.toThrow(/already exists/);
  await topics.renameTag(other.id, "Tools");
  await topics.setTags(topic.id, [tag.id, other.id]);
  await topics.deleteTag(tag.id);
  await topics.setDefaultRepo(topic.id, p.id);
  await topics.setRepos(topic.id, [q.id]);
  const link = await topics.addLink(topic.id, "", "https://x.test");
  await expect(topics.addLink(topic.id, "", "javascript:x")).rejects.toThrow(/http/);
  expect(await topics.list()).toMatchObject([{ tag_ids: [other.id], project_ids: [q.id], default_project_id: null, links: [{ title: "https://x.test" }] }]);
  await topics.removeLink(link.id);
  expect((await topics.list())[0].links).toEqual([]);
  await expect(topics.create(" ")).rejects.toThrow(/needs a name/);
});

describe("starting", () => {
  const parentOf = async () => {
    const repo = await backend.createProject("App", "/app");
    const parent = await backend.createWorkstream("Parent", "/app-wt", { projectId: repo.id });
    const tile = await backend.createTile(parent.id, "copilot_session", "s", session("s1"));
    return { repo, parent, from: { goal: "Rename it", parentWorkstreamId: parent.id, parentTileId: tile.id } };
  };

  it("starts a one-off on its text, once", async () => {
    const started = await topics.start({ goal: "compare e-readers" });
    expect(started).toMatchObject({ name: "Compare e-readers", topic: "Compare e-readers" });
    expect(await topics.waitingToStart()).toEqual([started.workstreamId]);
    expect(backend.memoryTopics.takeStartPrompt(started.tileId)).toBe("compare e-readers");
    expect(await topics.waitingToStart()).toEqual([]);
    await expect(topics.start({ goal: " " })).rejects.toThrow();
  });

  it("works in a worktree of the parent's repo, another repo as it is, or a folder", async () => {
    const { parent, from } = await parentOf();
    const other = await backend.createProject("Kaksin", "/kaksin");
    backend.memoryTopics.uncommitted.set("/app-wt", 3);
    expect(await topics.preview(from)).toEqual({ place: "worktree", projectId: parent.project_id, topicId: parent.topic_id, leftBehind: 3 });
    expect(await topics.preview({ ...from, newTopic: "kaksin" })).toMatchObject({ place: "repo", projectId: other.id, topicId: null });
    const madrid = await topics.create("Madrid");
    expect(await topics.preview({ ...from, topicId: madrid.id })).toMatchObject({ place: "folder", projectId: null });
    await expect(topics.preview({ ...from, topicId: madrid.id, place: "worktree" })).rejects.toThrow(/Choose a repository/);
  });

  it("starts from a brief once, whoever gets there first", async () => {
    const { from } = await parentOf();
    const ask = await topics.askForBrief(from);
    await topics.markSending(ask.id);
    await expect(topics.markSending(ask.id)).rejects.toThrow(/already handled/);
    await topics.markAsked(ask.id);
    await expect(topics.markAsked(ask.id)).rejects.toThrow(/already handled/);
    const started = await topics.startWithoutBrief(ask.id);
    expect(backend.memoryTopics.takeStartPrompt(started.tileId)).not.toContain("Brief");
    await expect(backend.memoryTopics.startAsked(ask.id, "late")).rejects.toThrow(/already handled/);
    expect(await topics.listAsks()).toEqual([]);
  });

  it("says why a full fork failed, and leaves nothing", async () => {
    const { from } = await parentOf();
    backend.memoryTopics.forkError = "unreadable";
    await expect(topics.start({ ...from, mode: "fork" })).rejects.toThrow("unreadable");
    expect(await topics.listAsks()).toEqual([]);
    expect(await backend.listWorkstreams()).toHaveLength(1);
    backend.memoryTopics.forkError = null;
    const { workstreamId } = await topics.start({ ...from, mode: "fork" });
    const [tile] = await backend.listTiles(workstreamId);
    expect(JSON.parse(tile.config_json).copilot_session_id).not.toBe("s1");
  });

  it("passes on the current log, newest first and within the limit", async () => {
    const topic = await topics.create("Big");
    for (let i = 1; i <= 30; i += 1) await topics.addLog(topic.id, `fact${i} ${"word ".repeat(95)}`);
    const { tileId } = await topics.start({ goal: "Go", topicId: topic.id });
    const prompt = backend.memoryTopics.takeStartPrompt(tileId)!;
    expect(prompt.indexOf("fact30 ")).toBeLessThan(prompt.indexOf("fact29 "));
    expect(prompt).not.toContain("fact10 ");
    expect(prompt).toMatch(/\d+ older entries are not shown.*topic\.log before=\d+`/);
  });
});

it("finishes with what was kept", async () => {
  const ws = await backend.createWorkstream("Flights", "/w");
  const ask = await topics.askToFinish(ws.id, "t");
  expect((await topics.askToFinish(ws.id, "t")).id).toBe(ask.id);
  const proposal = { outcome: "Booked", entries: [{ text: "By January" }], links: [{ title: "T", url: "https://t.test" }] };
  backend.memoryTopics.propose(ask.id, proposal);
  await expect(topics.finish(ws.id, { ...proposal, links: [{ title: "", url: "ftp://x" }] })).rejects.toThrow();
  expect(await topics.listLog(ws.topic_id)).toEqual([]);
  await topics.finish(ws.id, proposal);
  expect(await topics.listLog(ws.topic_id)).toMatchObject([{ text: "Finished: Booked", author_name: "Flights" }, { text: "By January", author_name: "Flights" }]);
  expect(await topics.listAsks()).toEqual([]);
  expect((await backend.listWorkstreams())[0].outcome).toBe("Booked");
});

it("finishing a Pipeline workstream pauses its schedule and stops its run", async () => {
  const ws = await backend.createWorkstream("Digest", "/w");
  await backend.createTile(ws.id, "pipeline", "Pipeline", "{}");
  await backend.updateWorkstream(ws.id, { mode: "pipeline" });
  const p = backend.pipelines();
  const config = defaultConfig(BUILTIN_TEMPLATES[0], { prompt: "Summarise" });
  await p.configure(ws.id, config, { kind: "interval", minutes: 30 });
  p.setScript([{ step: "task", outcome: "hold" }]);
  const run = await p.start(ws.id, config);
  const ask = await topics.askToFinish(ws.id, "t");
  const proposal = { outcome: "Done", entries: [], links: [] };
  backend.memoryTopics.propose(ask.id, proposal);
  await topics.finish(ws.id, proposal);
  await vi.waitFor(async () => expect((await p.run(run.id)).run.status).toBe("stopped"));
  expect((await p.settings(ws.id))!.paused).toBe(true);
});

it("names from the first words", () => {
  expect(autoName("  fix it. ")).toBe("Fix it");
  expect(autoName("...")).toBe("New workstream");
  expect(autoName("x".repeat(90))).toHaveLength(48);
});

describe("starting in a mode (ADR 064)", () => {
  it("opens Pair Pilot for a pairing, and a pipeline that runs now, waits or is scheduled", async () => {
    const pairing = await topics.start({ goal: "Sketch the board", workMode: "pairing" });
    const [pairTile] = await backend.listTiles(pairing.workstreamId);
    expect(pairTile.tile_type).toBe("pair_pilot");
    expect(JSON.parse(pairTile.config_json).pair.task).toBe("Sketch the board");
    expect((await backend.listWorkstreams()).find((w) => w.id === pairing.workstreamId)!.mode).toBe("pairing");
    const p = backend.pipelines();
    p.delayMs = 1;
    const now = await topics.start({ goal: "Summarise", workMode: "pipeline" });
    expect((await backend.listTiles(now.workstreamId))[0].tile_type).toBe("pipeline");
    expect(await p.runs(now.workstreamId)).toHaveLength(1);
    const manual = await topics.start({ goal: "Later", workMode: "pipeline", pipeline: { templateId: "feature", when: "manual" } });
    expect(await p.runs(manual.workstreamId)).toHaveLength(0);
    expect((await p.settings(manual.workstreamId))!.config.inputs).toEqual({ idea: "Later" });
    const scheduled = await topics.start({ goal: "Daily", workMode: "pipeline", pipeline: { templateId: "one-task", when: "schedule", frequency: { kind: "daily", time: "09:00" } } });
    expect((await p.settings(scheduled.workstreamId))!.frequency).toEqual({ kind: "daily", time: "09:00" });
    await expect(topics.start({ goal: "x", workMode: "drawing" as never })).rejects.toThrow(/Unknown mode/);
    await expect(topics.start({ goal: "x", workMode: "pipeline", pipeline: { templateId: "nope" } })).rejects.toThrow(/nope/);
  });
});

it("starts in one of the repository's existing worktrees, as it is", async () => {
  const repo = await backend.createProject("App", "/app");
  backend.memoryTopics.worktrees.set("/app", [{ path: "/app-wt/dark-mode", branch: "alejandroe/dark-mode" }]);
  expect(await topics.repoWorktrees(repo.id)).toEqual([{ path: "/app-wt/dark-mode", branch: "alejandroe/dark-mode" }]);
  const start = { goal: "Finish dark mode", projectId: repo.id, place: "existing" as const };
  await expect(topics.preview(start)).rejects.toThrow("Choose one of the repository's worktrees.");
  await expect(topics.start({ ...start, worktreePath: "/elsewhere" })).rejects.toThrow("/elsewhere isn't one of App's worktrees.");
  const started = await topics.start({ ...start, worktreePath: "/app-wt/dark-mode" });
  const ws = (await backend.listWorkstreams()).find((w) => w.id === started.workstreamId)!;
  expect(ws).toMatchObject({ directory: "/app-wt/dark-mode", worktree_branch: "alejandroe/dark-mode", workstream_type: "import_worktree", project_id: repo.id });
});
