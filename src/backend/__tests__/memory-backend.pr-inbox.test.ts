import { describe, it, expect } from "vitest";
import { MemoryBackend } from "../memory-backend";
import type { PrInboxItem } from "../../domain/pr-inbox";

const EMPTY = { problems: [], items: [], repos: [], pipelines: [], pipeline_items: [], agent_messages: [], pipeline_digests: [], pipeline_triages: [], mute: { muted: false, until: null } };

const event = (id: string, projectId: string, over: Partial<PrInboxItem> = {}): PrInboxItem => ({
  id, project_id: projectId, repo_name: "Repo", pr_id: 3, kind: "comment", title: "Review this", summary: "Ana commented: nit",
  author: "Author", url: "https://dev.azure.com/org/proj/_git/repo/pullrequest/3",
  is_read: false, discovered_at: "2026-01-01T00:00:00Z", subject: "Ana", outcome: "", ...over,
});

async function repo(backend: MemoryBackend, name: string) {
  const project = await backend.createProject(name, `/${name}`);
  await backend.updateProject(project.id, { git_remote: `https://dev.azure.com/org/proj/_git/${name}` });
  return project;
}

describe("PR inbox offline backend, through PR reviews threads", () => {
  it("lists the repos threads watch, keeps read state, and lists a repo no thread watches any more as off", async () => {
    const backend = new MemoryBackend();
    const r = await repo(backend, "repo");
    expect(await backend.getPrInbox()).toEqual(EMPTY);
    await backend.recordPrInboxEvent(event("ignored", r.id));
    expect((await backend.getPrInbox()).items).toEqual([]);
    const thread = await backend.startPrReviewsThread(r.id);
    expect((await backend.getPrInbox()).repos).toEqual([expect.objectContaining({ project_id: r.id, enabled: true, mode: "both", workstream_id: thread })]);
    await backend.recordPrInboxEvent(event("n", r.id));
    await backend.recordPrInboxEvent(event("n-again", r.id));
    expect((await backend.getPrInbox()).items.map((i) => i.id)).toEqual(["n"]);
    await backend.setPrInboxRead("n", true);
    expect((await backend.getPrInbox()).items[0].is_read).toBe(true);
    await backend.pipelines().pauseSchedule(thread, true);
    expect((await backend.getPrInbox()).repos[0]).toMatchObject({ enabled: false, mode: "off", workstream_id: thread });
    await backend.setPrInboxRead("n", false);
    expect((await backend.getPrInbox()).items[0].is_read).toBe(false);
    await expect(backend.setPrInboxRead("missing", true)).rejects.toThrow("not found");
    backend.failPrPoll(r.id, "ADO access denied");
    expect((await backend.getPrInbox()).repos[0].error).toBe("ADO access denied");
    await backend.deleteProject(r.id);
    expect((await backend.getPrInbox()).items).toEqual([]);
    expect((await backend.getPrInbox()).repos).toEqual([]);
  });

  it("AT-8: each repo's thread mutes its own kinds, and Mute all silences every repo, with no Copilot turn", async () => {
    const backend = new MemoryBackend();
    const a = await repo(backend, "alpha");
    const b = await repo(backend, "beta");
    const ta = await backend.startPrReviewsThread(a.id);
    await backend.startPrReviewsThread(b.id);
    const settings = (await backend.pipelines().settings(ta))!;
    await backend.pipelines().setSettings(ta, { ...settings.config, mutes: { vote: 253_402_300_799_999 } });
    const vote = (id: string, project: string) => event(id, project, { kind: "vote", summary: "Dev approved", subject: "Dev", outcome: "10" });
    await backend.recordPrInboxEvent(vote("a-vote", a.id));
    await backend.recordPrInboxEvent(event("a-comment", a.id));
    await backend.recordPrInboxEvent(vote("b-vote", b.id));
    const ids = (await backend.getPrInbox()).items.map((i) => i.id).sort();
    expect(ids).toEqual(["a-comment", "b-vote"]);
    await backend.setInboxMute(true);
    await backend.recordPrInboxEvent(event("b-comment", b.id, { summary: "Ana commented: while muted" }));
    expect((await backend.getPrInbox()).items).toHaveLength(2);
    expect(backend.pipelines().spawnLog()).toEqual([]);
  });

  it("AT-13: the events one poll finds run as one batch", async () => {
    const backend = new MemoryBackend();
    const r = await repo(backend, "repo");
    const thread = await backend.startPrReviewsThread(r.id);
    await backend.recordPrInboxEvents([event("a", r.id), event("again", r.id), event("b", r.id, { summary: "Ana commented: another" })]);
    const runs = await backend.pipelines().runs(thread);
    expect(runs.map((x) => x.config.batch?.length)).toEqual([2]);
    expect((await backend.getPrInbox()).items.map((i) => i.id).sort()).toEqual(["a", "b"]);
  });

  it("gives a thread nothing that happened while it was paused, whoever kept the repo polled", async () => {
    const backend = new MemoryBackend();
    let now = Date.parse("2026-03-02T10:00:00Z");
    backend.setDigestClock(() => new Date(now));
    const r = await repo(backend, "repo");
    const [a, b] = [await backend.startPrReviewsThread(r.id), await backend.startPrReviewsThread(r.id)];
    await backend.pipelines().pauseSchedule(a, true);
    now += 3_600_000;
    await backend.pipelines().pauseSchedule(a, false);
    await backend.recordPrInboxEvents([
      event("during", r.id, { discovered_at: "2026-03-02T10:30:00Z" }),
      event("after", r.id, { discovered_at: "2026-03-02T11:30:00Z", summary: "Ana commented: later" }),
    ]);
    const took = async (ws: string) => (await backend.pipelines().events(ws)).length;
    expect([await took(a), await took(b)]).toEqual([1, 2]);
  });

  it("says which source isn't working, next to what the others found", async () => {
    const backend = new MemoryBackend();
    backend.setInboxProblem("ADO pipelines", "Couldn't be moved to threads.");
    expect((await backend.getPrInbox()).problems).toEqual([{ source: "ADO pipelines", message: "Couldn't be moved to threads." }]);
    backend.setInboxProblem("ADO pipelines", null);
    expect((await backend.getPrInbox()).problems).toEqual([]);
  });

  it("gives each of a repo's threads only the PRs of the role it watches", async () => {
    const backend = new MemoryBackend();
    const r = await repo(backend, "repo");
    const reviewing = await backend.startPrReviewsThread(r.id, "reviewer");
    const mine = await backend.startPrReviewsThread(r.id, "author");
    await backend.recordPrInboxEvents([
      { ...event("a", r.id, { pr_id: 1 }), roles: ["reviewer"] },
      { ...event("b", r.id, { pr_id: 2 }), roles: ["author"] },
      { ...event("c", r.id, { pr_id: 3 }), roles: ["author", "reviewer"] },
    ]);
    const taken = async (ws: string) => (await backend.pipelines().events(ws)).map((e) => (e.payload as { pr: number }).pr).sort();
    expect(await taken(reviewing)).toEqual([1, 3]);
    expect(await taken(mine)).toEqual([2, 3]);
    expect((await backend.getPrInbox()).items).toHaveLength(3);
  });

  it("Stop tracking mutes events like one in its repo's thread, reading the matching ones", async () => {
    const backend = new MemoryBackend();
    const r = await repo(backend, "repo");
    const other = await repo(backend, "other");
    const gate = (id: string, project: string, subject: string, outcome: string) =>
      event(id, project, { kind: "policy", summary: `${subject} passed`, subject, outcome });
    backend.seedPrInboxItems([gate("a", r.id, "CI", "approved"), gate("b", r.id, "ci", "approved"), gate("c", r.id, "CI", "rejected"), gate("d", other.id, "CI", "approved")]);
    await expect(backend.mutePrInboxEvent("a")).rejects.toThrow("No PR reviews thread");
    const thread = await backend.startPrReviewsThread(r.id);
    const rule = await backend.mutePrInboxEvent("a");
    expect(rule).toEqual({ kind: "policy", subject: "CI", outcome: "approved", key: "policy:CI:approved", workstream_ids: [thread] });
    expect(Object.keys((await backend.pipelines().settings(thread))!.config.mutes ?? {})).toEqual(["policy:CI:approved"]);
    const after = await backend.getPrInbox();
    expect(after.items.map((i) => [i.id, i.is_read])).toEqual([["a", true], ["b", true], ["c", false], ["d", false]]);
    await backend.recordPrInboxEvent(gate("e", r.id, "CI", "approved"));
    expect((await backend.getPrInbox()).items.some((i) => i.id === "e")).toBe(false);
    await expect(backend.mutePrInboxEvent("missing")).rejects.toThrow("not found");
  });

  it("a picked event on another template: any role, whatever its inputs are called, and the run tells you, not the Inbox's PR list", async () => {
    const backend = new MemoryBackend();
    const r = await repo(backend, "repo");
    const pipelines = backend.pipelines();
    await pipelines.saveTemplate({
      id: "helper", name: "Helper", inputs: [{ id: "task", label: "Task" }, { id: "watch", label: "Watch", default: "author" }],
      steps: [{ id: "do", type: "prompt", label: "Do", prompt: "{{inputs.task}}" }],
    });
    const started = await backend.topics().start({
      goal: "Answer reviewers", workMode: "pipeline", place: "folder",
      pipeline: { templateId: "helper", when: "event", trigger: { source: "pr_event", subject: r.id } },
    });
    expect((await backend.getPrInbox()).repos).toEqual([expect.objectContaining({ project_id: r.id, enabled: true, mode: "both" })]);
    await backend.recordPrInboxEvents([{ ...event("n", r.id), roles: ["reviewer"] }]);
    expect((await pipelines.events(started.workstreamId)).map((e) => e.title)).toEqual(["PR #3 Review this"]);
    expect((await backend.getPrInbox()).items).toEqual([]);
  });
});
