import { describe, it, expect } from "vitest";
import { MemoryBackend, type MemoryPipelineRun } from "../memory-backend";
import { fixOptions } from "../../domain/pipeline-triage";

const local = (d: number, h: number, m = 0) => new Date(2100, 2, d, h, m);
const link = (n: number) => `https://dev.azure.com/skype/SCC/_build?definitionId=${n}`;
const run = (id: number, result: string, at: Date, over: Partial<MemoryPipelineRun> = {}): MemoryPipelineRun =>
  ({ id, number: `${id}`, result, branch: "main", finished_at: at.toISOString(), commit: `sha${id}`, step: `Step ${id}`, ...over });

async function setup() {
  const b = new MemoryBackend();
  let now = local(1, 9, 30);
  b.setDigestClock(() => now);
  b.pipelines().delayMs = 1;
  const settle = () => new Promise((r) => setTimeout(r, 30));
  return { b, settle, setNow: (d: Date) => { now = d; } };
}

const runsOf = async (b: MemoryBackend, ws: string) => b.pipelines().runs(ws);

describe("MemoryBackend ADO pipeline watch threads (monitors as pipelines, Phase 4)", () => {
  it("polls each watched pipeline once and hands a Failures thread a poll's failures as one batch (AT-1, AT-9)", async () => {
    const { b, settle } = await setup();
    b.seedPipelineDefinition({ organization: "skype", project: "SCC", definition_id: 1, name: "CI-Main", default_branch: "main" });
    const x = await b.startAdoPipelineWatch(link(1), { triage: "off" });
    const x2 = await b.startAdoPipelineWatch(link(1), { mode: "failure_report", triage: "off" });
    const y = await b.startAdoPipelineWatch(link(2), { triage: "off" });
    await b.pollPipelines();
    expect(b.adoRequestCount()).toBe(2);
    await b.pollPipelines([
      { pipeline: link(1), run: run(7, "failed", local(1, 10)) },
      { pipeline: link(1), run: run(8, "succeeded", local(1, 10, 30)) },
      { pipeline: link(1), run: run(9, "failed", local(1, 11), { branch: "feature/x" }) },
      { pipeline: link(1), run: run(10, "failed", local(1, 11, 30)) },
    ]);
    await settle();
    const xs = await runsOf(b, x);
    expect(xs).toHaveLength(1);
    expect(xs[0].config.batch?.map((e) => e.title)).toEqual(["Run 7 failed on main", "Run 10 failed on main"]);
    expect(xs[0].config.batch?.[0].payload).toMatchObject({ detail: expect.stringContaining("Branch: main"), url: "https://dev.azure.com/skype/SCC/_build/results?buildId=7" });
    expect(await runsOf(b, y)).toEqual([]);
    expect(await runsOf(b, x2), "a report thread waits for its slot").toEqual([]);
    const inbox = await b.getPrInbox();
    expect(inbox.pipeline_items!.map((i) => i.run_id)).toEqual([10, 7]);
    expect(inbox.pipelines!.find((p) => p.name === "CI-Main")).toMatchObject({ last_result: "failed", threads: [x, x2] });
    // Seen again: nothing doubles.
    await b.pollPipelines([{ pipeline: link(1), run: run(7, "failed", local(1, 10)) }]);
    expect((await b.getPrInbox()).pipeline_items).toHaveLength(2);
  });

  it("a picked failed-run event on another template: failures on the default branch, in the run's prompt and not the Inbox's list", async () => {
    const { b, settle } = await setup();
    await b.pipelines().saveTemplate({
      id: "helper", name: "Helper", inputs: [{ id: "task", label: "Task" }, { id: "mode", label: "Mode", default: "failure_report" }, { id: "branches", label: "Branches", default: "all" }],
      steps: [{ id: "do", type: "prompt", label: "Do", prompt: "{{inputs.task}}" }],
    });
    const started = await b.topics().start({
      goal: "Find who broke it", workMode: "pipeline", place: "folder",
      pipeline: { templateId: "helper", when: "event", trigger: { source: "ado_run_failed", subject: link(1) } },
    });
    await b.pollPipelines();
    await b.pollPipelines([
      { pipeline: link(1), run: run(7, "failed", local(1, 10)) },
      { pipeline: link(1), run: run(8, "failed", local(1, 11), { branch: "feature/x" }) },
    ]);
    await settle();
    const [only, ...rest] = await runsOf(b, started.workstreamId);
    expect(rest).toEqual([]);
    expect(only.config.batch?.map((e) => e.title)).toEqual(["Run 7 failed on main"]);
    expect(b.pipelines().spawnLog(only.id)[0].prompt).toMatch(/^Find who broke it\n\nWorkstreams adds: 1 event started this run [^]*> 1\. Run 7 failed on main/);
    expect((await b.getPrInbox()).pipeline_items).toEqual([]);
  });

  it("keeps no Inbox entry for a run a triaging thread takes, and posts its ISSUE as a triage entry", async () => {
    const { b, settle } = await setup();
    const x = await b.startAdoPipelineWatch(link(1), { triage: "on" }, { name: "Nightly" });
    await b.pollPipelines();
    b.pipelines().setScript([{ outcome: "ok", times: 1, text: "NO_ISSUE: a flaky agent" }, { outcome: "ok", text: "ISSUE: the build script broke" }]);
    await b.finishPipelineRun(link(1), run(1, "failed", local(1, 10)));
    await settle();
    let inbox = await b.getPrInbox();
    expect(inbox.pipeline_items).toEqual([]);
    expect(inbox.pipeline_triages).toEqual([]);
    expect(inbox.agent_messages).toEqual([]);
    await b.finishPipelineRun(link(1), run(2, "failed", local(1, 11)));
    await settle();
    inbox = await b.getPrInbox();
    expect(inbox.pipeline_triages).toHaveLength(1);
    const entry = inbox.pipeline_triages![0];
    expect(entry).toMatchObject({ status: "issue", verdict: "ISSUE", summary: "the build script broke", thread_id: x, is_read: false });
    expect(entry.report.runs.map((r) => r.run_id)).toEqual([2]);
    expect(entry.session_id).toBe((await runsOf(b, x))[0].sessionId);
    expect(inbox.agent_messages).toEqual([]);
    // Both triages ran on the thread's one session.
    const spawns = b.pipelines().spawnLog();
    expect(new Set(spawns.map((s) => s.sessionId)).size).toBe(1);
    expect(fixOptions(entry)).toMatchObject({ parentWorkstreamId: x, mode: "brief", brief: expect.stringContaining("the build script broke") });
    await b.setPrInboxRead(entry.id, true);
    expect((await b.getPrInbox()).pipeline_triages![0].is_read).toBe(true);
  });

  it("runs a thread's triages in its own worktree, made once and brought to the tip, saying when it has changes (AT-10)", async () => {
    const { b, settle } = await setup();
    const repo = await b.createProject("App", "/code/app");
    const x = await b.startAdoPipelineWatch(link(1), { triage: "on" }, { name: "Nightly", projectId: repo.id });
    await b.pollPipelines();
    b.pipelines().setScript([{ outcome: "ok", text: "NO_ISSUE: fine" }]);
    await b.finishPipelineRun(link(1), run(1, "failed", local(1, 10)));
    await settle();
    b.setAdoWorktreeState(x, "behind");
    await b.finishPipelineRun(link(1), run(2, "failed", local(1, 11)));
    await settle();
    b.setAdoWorktreeState(x, "dirty");
    await b.finishPipelineRun(link(1), run(3, "failed", local(1, 12)));
    await settle();
    const spawns = b.pipelines().spawnLog();
    expect(spawns).toHaveLength(3);
    expect(b.adoWorktreeRequests()).toEqual([{ workstreamId: x, repo: "/code/app", path: "/code/app-nightly", branch: "monitor/nightly", base: "origin/main" }]);
    expect(spawns.map((s) => s.cwd)).toEqual(["/code/app-nightly", "/code/app-nightly", "/code/app-nightly"]);
    expect(new Set(spawns.map((s) => s.sessionId)).size).toBe(1);
    expect(spawns[2].prompt).toMatch(/^\[Workstreams: This thread's worktree at \/code\/app-nightly has local changes/);
    expect((await b.listWorkstreams()).find((w) => w.id === x)).toMatchObject({ directory: "/code/app-nightly", workstream_type: "worktree", worktree_branch: "monitor/nightly" });
    const logs = await Promise.all((await runsOf(b, x)).map((r) => b.pipelines().run(r.id)));
    const texts = logs.flatMap((d) => d.log.map((l) => l.text));
    expect(texts).toEqual(expect.arrayContaining([
      "Made this thread's worktree of App at /code/app-nightly, on monitor/nightly from origin/main.",
      "Brought the worktree to origin/main's tip.",
      expect.stringContaining("has local changes"),
    ]));
  });

  it("reports on the thread's own schedule, titled with its period, and catches up a missed slot once, capped (AT-9, AT-13)", async () => {
    const { b, setNow, settle } = await setup();
    b.seedPipelineDefinition({ organization: "skype", project: "SCC", definition_id: 3, name: "Nightly" });
    const y = await b.startAdoPipelineWatch(link(3), { mode: "failure_report", schedule: "4h", triage: "off" });
    await b.pollPipelines();
    await b.pollPipelines([1, 2, 3].map((n) => ({ pipeline: link(3), run: run(n, "failed", local(1, 10, n)) })));
    setNow(local(1, 13, 29));
    expect(await b.runDigestPass()).toEqual([]);
    expect(await runsOf(b, y)).toEqual([]);
    setNow(local(1, 13, 30));
    const [made] = await b.runDigestPass();
    await settle();
    const inbox = await b.getPrInbox();
    const report = inbox.pipeline_digests!.find((d) => d.id === made)!;
    expect([report.pipeline_name, report.period, report.failed, report.runs.map((r) => r.step)]).toEqual(["Nightly", "last 4 h", 3, ["Step 3", "Step 2", "Step 1"]]);
    const ys = await runsOf(b, y);
    expect(ys).toHaveLength(1);
    expect(ys[0].config.batch?.[0].title).toBe("Failure report — Nightly · last 4 h");
    expect(ys[0].config.batch?.[0].payload).toMatchObject({ detail: expect.stringContaining("- Run 3 on main (Scheduled)") });
    // Closed for ten days: one report, of the last 7 days only.
    await b.pollPipelines([
      { pipeline: link(3), run: run(4, "failed", local(2, 10)) },
      { pipeline: link(3), run: run(5, "failed", local(9, 10)) },
    ]);
    setNow(local(11, 13, 30));
    expect(await b.runDigestPass()).toHaveLength(1);
    expect(await b.runDigestPass()).toEqual([]);
    const caught = (await b.getPrInbox()).pipeline_digests![0];
    expect(caught.runs.map((r) => r.run_id)).toEqual([5]);
    expect(caught.period).toBe("last 7 days");
  });

  it("hides a report a triaging thread takes, and closes the window of a pipeline no report thread watches", async () => {
    const { b, setNow } = await setup();
    const y = await b.startAdoPipelineWatch(link(4), { mode: "failure_report", schedule: "4h", triage: "on" });
    await b.pollPipelines();
    await b.pollPipelines([{ pipeline: link(4), run: run(1, "failed", local(1, 10)) }]);
    setNow(local(1, 13, 30));
    expect(await b.runDigestPass()).toHaveLength(1);
    expect((await b.getPrInbox()).pipeline_digests).toEqual([]);
    expect(await runsOf(b, y)).toHaveLength(1);
    await b.pipelines().pauseSchedule(y, true);
    await b.pollPipelines([{ pipeline: link(4), run: run(2, "failed", local(1, 14)) }]);
    expect(b.adoRequestCount(), "a paused thread's pipeline isn't polled").toBe(2);
    expect(b.digestRunsFor((await b.getPrInbox()).pipelines![0].id)).toEqual([]);
  });

  it("starts a new report window when a report thread is resumed after a pause", async () => {
    const { b, setNow } = await setup();
    const ws = await b.startAdoPipelineWatch(link(1), { mode: "failure_report", schedule: "4h", triage: "off" });
    await b.pollPipelines();
    await b.pipelines().pauseSchedule(ws, true);
    await b.pollPipelines();
    setNow(local(3, 9, 30));
    await b.pipelines().pauseSchedule(ws, false);
    await b.pollPipelines();
    setNow(local(3, 13, 0));
    expect(await b.runDigestPass()).toEqual([]);
    await b.pollPipelines([{ pipeline: link(1), run: run(2, "failed", local(3, 13)) }]);
    setNow(local(3, 13, 30));
    expect(await b.runDigestPass()).toHaveLength(1);
    expect((await b.getPrInbox()).pipeline_digests![0].period).toBe("last 4 h");
  });

  it("keeps each report thread's own schedule, branches and reported runs, polled once", async () => {
    const { b, setNow } = await setup();
    b.seedPipelineDefinition({ organization: "skype", project: "SCC", definition_id: 1, name: "CI", default_branch: "main" });
    const a = await b.startAdoPipelineWatch(link(1), { mode: "failure_report", schedule: "4h", triage: "off" });
    const all = await b.startAdoPipelineWatch(link(1), { mode: "failure_report", schedule: "8h", branches: "all", triage: "off" });
    await b.pollPipelines();
    expect(b.adoRequestCount()).toBe(1);
    const listed = (runs: MemoryPipelineRun[]) => b.pollPipelines(runs.map((r) => ({ pipeline: link(1), run: r })));
    await listed([run(1, "failed", local(1, 10)), run(2, "failed", local(1, 11), { branch: "feature/x" })]);
    setNow(local(1, 13, 30));
    expect(await b.runDigestPass()).toHaveLength(1);
    await listed([run(1, "failed", local(1, 10)), run(3, "failed", local(1, 15))]);
    setNow(local(1, 17, 30));
    expect(await b.runDigestPass()).toHaveLength(2);
    const reported = async (ws: string) => (await runsOf(b, ws)).flatMap((r) => r.config.batch ?? []).map((e) => (e.payload as { detail: string }).detail.split("\n")[0]);
    await new Promise((r) => setTimeout(r, 30));
    expect((await reported(a)).every((d) => d.startsWith("1 of 1 runs failed"))).toBe(true);
    expect(await reported(all)).toEqual(["3 of 3 runs failed in the last 8 h; still failing."]);
  });

  it("never reports what finished while its thread was paused, nor a run again months later", async () => {
    const { b, setNow } = await setup();
    const ws = await b.startAdoPipelineWatch(link(1), { mode: "failure_report", schedule: "4h", triage: "off" });
    await b.pollPipelines();
    await b.pipelines().pauseSchedule(ws, true);
    await b.pollPipelines();
    setNow(local(3, 9, 30));
    await b.pipelines().pauseSchedule(ws, false);
    await b.pollPipelines([{ pipeline: link(1), run: run(1, "failed", local(2, 10)) }, { pipeline: link(1), run: run(2, "failed", local(3, 10)) }]);
    setNow(local(3, 13, 30));
    expect(await b.runDigestPass()).toHaveLength(1);
    expect((await b.getPrInbox()).pipeline_digests![0].runs.map((r) => r.run_id)).toEqual([2]);
    for (const day of [20, 31]) {
      setNow(local(day, 9));
      await b.pollPipelines([{ pipeline: link(1), run: run(2, "failed", local(3, 10)) }]);
      setNow(local(day, 14));
      expect(await b.runDigestPass()).toEqual([]);
    }
  });

  it("shows a failed check on its pipeline, and an expired read run goes", async () => {
    const { b } = await setup();
    await b.startAdoPipelineWatch(link(5), { triage: "off" });
    await b.pollPipelines();
    b.setPipelineAuthError(true);
    await b.pollPipelines();
    expect((await b.getPrInbox()).pipelines![0].error).toContain("az login");
    b.setPipelineAuthError(false);
    b.failPipelineCheck(link(5), "boom");
    expect((await b.getPrInbox()).pipelines![0].error).toBe("boom");
    await b.finishPipelineRun(link(5), run(1, "failed", local(1, 10)));
    const item = (await b.getPrInbox()).pipeline_items![0];
    await b.setPrInboxRead(item.id, true);
    b.expireReadEntries(local(9, 10));
    expect((await b.getPrInbox()).pipeline_items).toEqual([]);
  });

  // ── Review round 2 ──
  const failure = (id: number, at: Date, over: Partial<MemoryPipelineRun> = {}) => ({ pipeline: link(1), run: run(id, "failed", at, over) });

  it("drops only what failed during a pause no poll saw, and takes nothing from before a restore", async () => {
    const { b, setNow, settle } = await setup();
    const x = await b.startAdoPipelineWatch(link(1), { triage: "off" });
    setNow(local(1, 10));
    await b.pipelines().pauseSchedule(x, true);
    setNow(local(1, 12));
    await b.pipelines().pauseSchedule(x, false);
    setNow(local(1, 13));
    await b.pollPipelines([failure(1, local(1, 11)), failure(2, local(1, 12, 5))]);
    await settle();
    const titles = async () => (await runsOf(b, x)).flatMap((r) => r.config.batch ?? []).map((e) => e.title);
    expect(await titles()).toEqual(["Run 2 failed on main"]);
    await b.updateWorkstream(x, { status: "archived" });
    setNow(local(1, 15));
    await b.updateWorkstream(x, { status: "active" });
    await b.pollPipelines([failure(3, local(1, 14))]);
    await settle();
    expect(await titles()).toEqual(["Run 2 failed on main"]);
  });

  it("knows a pipeline by its short form in any case", async () => {
    const { b, settle } = await setup();
    const x = await b.startAdoPipelineWatch("Skype/SCC/1", { triage: "off" });
    await b.startAdoPipelineWatch(link(1), { triage: "off" });
    await b.pollPipelines([failure(1, local(1, 10))]);
    await settle();
    expect(b.adoRequestCount()).toBe(1);
    expect(await runsOf(b, x)).toHaveLength(1);
  });

  it("keeps what a report said when a run is retried, and shows a later report how it is now", async () => {
    const { b, setNow } = await setup();
    await b.startAdoPipelineWatch(link(1), { mode: "failure_report", schedule: "4h", triage: "off" });
    await b.startAdoPipelineWatch(link(1), { mode: "failure_report", schedule: "8h", triage: "off" });
    await b.pollPipelines([failure(1, local(1, 10)), failure(2, local(1, 11))]);
    setNow(local(1, 13, 30));
    expect(await b.runDigestPass()).toHaveLength(1);
    const [first] = (await b.getPrInbox()).pipeline_digests!;
    await b.pollPipelines([{ pipeline: link(1), run: run(1, "succeeded", local(1, 14)) }, failure(2, local(1, 15), { step: "Another step" })]);
    setNow(local(1, 17, 30));
    expect(await b.runDigestPass()).toHaveLength(1);
    const [second, again] = (await b.getPrInbox()).pipeline_digests!;
    expect(again).toEqual(first);
    expect(second).toMatchObject({ failed: 1, total: 2 });
    expect(second.runs.map((r) => [r.run_id, r.step])).toEqual([[2, "Another step"]]);
  });

  it("reaches back at most 7 days for one missed weekly slot, and all the way when on time", async () => {
    for (const [late, ids] of [[local(8, 9, 32), [2, 1]], [local(13, 9, 30), [2]]] as const) {
      const { b, setNow } = await setup();
      await b.startAdoPipelineWatch(link(1), { mode: "failure_report", schedule: "7d@09:30", triage: "off" });
      await b.pollPipelines([failure(1, local(1, 10)), failure(2, local(7, 10))]);
      setNow(late);
      expect(await b.runDigestPass()).toHaveLength(1);
      expect((await b.getPrInbox()).pipeline_digests![0].runs.map((r) => r.run_id)).toEqual(ids);
    }
  });

  it("keeps a report until the run that triages it is over", async () => {
    const { b, setNow, settle } = await setup();
    const y = await b.startAdoPipelineWatch(link(1), { mode: "failure_report", schedule: "4h", triage: "on" });
    b.pipelines().setScript([{ outcome: "hold", text: "ISSUE: broken" }]);
    await b.pollPipelines([failure(1, local(1, 10))]);
    setNow(local(1, 13, 30));
    await b.runDigestPass();
    b.expireReadEntries(local(20, 9));
    await settle();
    b.pipelines().release((await runsOf(b, y))[0].id);
    await settle();
    // "Done." has neither marker: an inconclusive entry, with the report it looked at.
    expect((await b.getPrInbox()).pipeline_triages![0].report.runs.map((r) => r.run_id)).toEqual([1]);
  });

  // ── Review round 3 ──
  it("puts what waited for triage in the Inbox, once, when triage is turned off", async () => {
    const { b, setNow, settle } = await setup();
    const x = await b.startAdoPipelineWatch(link(1), { triage: "on" });
    const y = await b.startAdoPipelineWatch(link(1), { mode: "failure_report", schedule: "4h", triage: "on" });
    const workstreams = await b.listWorkstreams();
    for (const ws of workstreams) ws.mode = "conversation";
    await b.pollPipelines([failure(1, local(1, 10))]);
    setNow(local(1, 13, 30));
    await b.runDigestPass();
    const shown = async () => {
      const inbox = await b.getPrInbox();
      return [inbox.pipeline_items!.map((i) => i.run_id), inbox.pipeline_digests!.map((d) => d.is_read)];
    };
    expect(await shown()).toEqual([[], []]);
    const triage = async (value: string) => {
      for (const ws of [x, y]) {
        const { config } = (await b.pipelines().settings(ws))!;
        await b.pipelines().setSettings(ws, { ...config, inputs: { ...config.inputs, triage: value } });
      }
    };
    await b.setInboxMute(true);
    await triage("off");
    expect(await shown(), "muted").toEqual([[], []]);
    await b.setInboxMute(false);
    await triage("on");
    await triage("off");
    expect(await shown()).toEqual([[1], [false]]);
    await triage("on");
    await triage("off");
    for (const ws of workstreams) ws.mode = "pipeline";
    await b.pipelines().tick(Date.now());
    await settle();
    expect(await shown()).toEqual([[1], [false]]);
    expect(b.pipelines().spawnLog()).toEqual([]);
  });
});
