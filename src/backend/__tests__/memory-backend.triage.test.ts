import { describe, it, expect } from "vitest";
import { MemoryBackend } from "../memory-backend";

const local = (d: number, h: number, m = 0) => new Date(2100, 2, d, h, m);

/** Failure-report pipelines every 4 hours from day 1 08:00, with Triage on unless said. */
async function setup(names: string[] = ["CI-Main"], triage = true) {
  const b = new MemoryBackend();
  let now = local(1, 8);
  b.setDigestClock(() => now);
  const ids: string[] = [];
  for (const [n, name] of names.entries()) {
    b.seedPipelineDefinition({ organization: "skype", project: "SCC", definition_id: n + 1, name, default_branch: "main" });
    const { id } = await b.addPipelineWatch(`https://dev.azure.com/skype/SCC/_build?definitionId=${n + 1}`, "failure_report");
    await b.setPipelineReportSchedule(id, "4h");
    if (triage) await b.setPipelineTriage(id, "on");
    ids.push(id);
  }
  let runId = 0;
  const fail = (id: string, count = 1) => {
    for (let i = 0; i < count; i++) {
      runId += 1;
      b.finishPipelineRun(id, { id: runId, number: `${runId}`, result: "failed", branch: "main", finished_at: new Date(now.getTime() + 60_000).toISOString() });
    }
  };
  return { b, ids, fail, setNow: (d: Date) => { now = d; } };
}

const snapshot = (b: MemoryBackend) => b.getPrInbox();

describe("MemoryBackend triage (ADR 047)", () => {
  it("turns a due report into one headless run in a hidden worktree, and NO_ISSUE leaves no trace (AT-4, AT-5)", async () => {
    const { b, ids, fail, setNow } = await setup();
    const repo = await b.createProject("media", "/repos/media");
    await b.setPipelineWatchRepo(ids[0], repo.id);
    fail(ids[0], 3);
    setNow(local(1, 12));
    b.runDigestPass();
    const before = await snapshot(b);
    expect(before.pipeline_digests).toEqual([]);
    expect(before.pipeline_triages).toEqual([]);
    expect(before.pipelines![0].last_triage!.status).toBe("running");
    const [spawn] = b.triageSpawns();
    expect(b.triageSpawns()).toHaveLength(1);
    expect(spawn.args.slice(-4)).toEqual([expect.stringMatching(/^--session-id=/), "--no-ask-user", "--output-format", "json"]);
    expect(spawn.args[spawn.args.indexOf("-p") + 1]).toContain("VERDICT: ISSUE\nVERDICT: NO_ISSUE");
    expect(spawn.cwd).toBe(`${b.triageRoot}/${spawn.id}`);
    expect(b.triageWorktreeRequests()).toEqual([expect.objectContaining({ repo: "/repos/media", base: "origin/main" })]);
    const workstreams = (await b.listWorkstreams()).length;
    b.finishTriage(spawn.id, { answer: "VERDICT: NO_ISSUE\nAll three failures were the agent pool outage; passed since." });
    const after = await snapshot(b);
    expect(after.pipeline_triages).toEqual([]);
    expect(after.pipeline_digests).toEqual([]);
    expect((await b.listWorkstreams()).length).toBe(workstreams);
    expect(b.triageWorktreeRemovals()).toEqual([spawn.cwd]);
    // r1-f8: a NO_ISSUE triage never opens.
    await expect(b.openTriageWorkstream(spawn.id)).rejects.toThrow("issue or was inconclusive");
    expect((await b.listWorkstreams()).length).toBe(workstreams);
    expect(after.pipelines![0].last_triage).toMatchObject({ status: "no_issue", summary: "All three failures were the agent pool outage; passed since." });
    expect(after.pipelines![0].triages).toHaveLength(1);
  });

  it("posts ISSUE and inconclusive triages to the Inbox and opens one as a workstream once (AT-6)", async () => {
    const { b, ids, fail, setNow } = await setup();
    const answers = [
      { answer: "VERDICT: ISSUE\nUnit test FooTest broke in commit abc123" },
      { exitCode: 1 },
      { answer: "The pool was flaky, probably." },
    ];
    for (const [n, outcome] of answers.entries()) {
      fail(ids[0]);
      setNow(local(1, 12 + n * 4));
      b.runDigestPass();
      b.finishTriage(b.triageSpawns()[n].id, outcome);
    }
    const entries = (await snapshot(b)).pipeline_triages!;
    expect(entries.map((e) => [e.status, e.is_read])).toEqual([["inconclusive", false], ["inconclusive", false], ["issue", false]]);
    expect(entries[2].summary).toBe("Unit test FooTest broke in commit abc123");
    expect(entries[1].reason).toContain("exit code 1");
    expect(entries[0].reason).toContain("didn't start with VERDICT");
    const issue = entries[2];
    const first = await b.openTriageWorkstream(issue.id);
    const again = await b.openTriageWorkstream(issue.id);
    expect(first).toMatchObject({ created: true, session_id: issue.session_id, directory: b.investigationHome });
    expect(again).toMatchObject({ created: false, workstream_id: first.workstream_id });
    expect((await snapshot(b)).pipeline_triages!.find((e) => e.id === issue.id)!.workstream_id).toBe(first.workstream_id);
    await b.setPrInboxRead(issue.id, true);
    expect((await snapshot(b)).pipeline_triages!.find((e) => e.id === issue.id)!.is_read).toBe(true);
  });

  it("starts at most the cap, one per pipeline, nothing while muted (AT-8)", async () => {
    const names = Array.from({ length: 12 }, (_, i) => `P${String(i + 1).padStart(2, "0")}`);
    const { b, ids, fail, setNow } = await setup(names);
    for (const id of ids) fail(id);
    setNow(local(1, 12));
    b.runDigestPass();
    expect(b.triageSpawns()).toHaveLength(10);
    expect((await snapshot(b)).pipeline_digests).toHaveLength(2);
    // A slot while its triage runs: nothing; the run waits for the next window.
    const running = b.triageSpawns()[0];
    const owner = (await snapshot(b)).pipelines!.find((p) => p.last_triage?.id === running.id)!.id;
    fail(owner);
    setNow(local(1, 16));
    b.runDigestPass();
    expect(b.triageSpawns()).toHaveLength(10);
    expect(b.digestRunsFor(owner)).toHaveLength(1);
    b.finishTriage(running.id, { answer: "VERDICT: NO_ISSUE\nflake" });
    expect(await b.setPipelineTriageCap(11)).toBe(11);
    setNow(local(1, 20));
    b.runDigestPass();
    expect(b.triageSpawns()).toHaveLength(11);
    expect(b.triageSpawns()[10].args.join(" ")).toContain("VERDICT: NO_ISSUE. Its summary: flake");
    await expect(b.setPipelineTriageCap(101)).rejects.toThrow("0 to 100");
    await b.setInboxMute(true);
    fail(owner);
    setNow(local(2, 0));
    b.runDigestPass();
    expect(b.triageSpawns()).toHaveLength(11);
    await expect(b.triagePipelineNow(owner)).rejects.toThrow("muted");
  });

  it("triages now from a run, a report or a pipeline, uncapped; keeps ten; cleans up and interrupts (AT-7, AT-8)", async () => {
    const { b, ids, fail, setNow } = await setup(["Row", "Report"], false);
    await b.setPipelineTriageCap(0);
    b.seedPipelineDefinition({ organization: "skype", project: "SCC", definition_id: 9, name: "Runs" });
    const runs = await b.addPipelineWatch("https://dev.azure.com/skype/SCC/_build?definitionId=9", "failures");
    b.finishPipelineRun(runs.id, { id: 900, number: "900", result: "failed", branch: "main", finished_at: local(1, 9).toISOString() });
    fail(ids[1]);
    setNow(local(1, 12));
    b.runDigestPass();
    fail(ids[0], 2);
    const s = await snapshot(b);
    const sources = [s.pipeline_items![0].id, s.pipeline_digests![0].id, ids[0]];
    for (const source of sources) await b.triagePipelineNow(source);
    expect(b.triageSpawns().map((x) => x.args.join(" ")).map((a) => a.includes("(id 900)") || a.includes("(id 1)") || a.includes("(id 2)"))).toEqual([true, true, true]);
    await expect(b.triagePipelineNow(ids[0])).rejects.toThrow("already running");
    await expect(b.setPipelineTriage(runs.id, "on")).rejects.toThrow("Failure report");
    expect((await b.listWorkstreams()).length).toBe(0);
    // Interrupted by a restart: inconclusive, in the Inbox.
    expect(b.interruptRunningTriages()).toBe(3);
    expect((await snapshot(b)).pipeline_triages!.every((e) => e.reason!.startsWith("Interrupted"))).toBe(true);
    // History keeps ten.
    for (let n = 0; n < 11; n++) {
      setNow(local(2, n));
      await b.triagePipelineNow(ids[0]);
      b.finishTriage(b.triageSpawns()[b.triageSpawns().length - 1].id, { answer: "VERDICT: NO_ISSUE\nok" });
    }
    expect((await snapshot(b)).pipelines!.find((p) => p.id === ids[0])!.triages).toHaveLength(10);
  });

  it("removes a hidden worktree left unopened for 7 days, never an opened one", async () => {
    const { b, ids, fail, setNow } = await setup(["CI-Main"]);
    const repo = await b.createProject("media", "/repos/media");
    await b.setPipelineWatchRepo(ids[0], repo.id);
    fail(ids[0]);
    setNow(local(1, 12));
    b.runDigestPass();
    b.finishTriage(b.triageSpawns()[0].id, { answer: "VERDICT: ISSUE\nbroken" });
    fail(ids[0]);
    setNow(local(1, 16));
    b.runDigestPass();
    b.finishTriage(b.triageSpawns()[1].id, { answer: "VERDICT: ISSUE\nbroken" });
    const opened = await b.openTriageWorkstream(b.triageSpawns()[1].id);
    expect((await b.listWorkstreams()).find((w) => w.id === opened.workstream_id)).toMatchObject({ workstream_type: "worktree", directory: b.triageSpawns()[1].cwd });
    setNow(local(8, 11));
    b.cleanStaleTriageWorktrees();
    expect(b.triageWorktreeRemovals()).toEqual([]);
    setNow(local(9, 13));
    b.cleanStaleTriageWorktrees();
    expect(b.triageWorktreeRemovals()).toEqual([b.triageSpawns()[0].cwd]);
  });
});

describe("MemoryBackend triage edges", () => {
  it("refuses bad settings and sources, and reads every kind of outcome", async () => {
    const { b, ids, fail, setNow } = await setup(["CI-Main"], false);
    await expect(b.setPipelineTriage(ids[0], "maybe" as never)).rejects.toThrow("on or off");
    await expect(b.setPipelineTriage("nope", "on")).rejects.toThrow("isn't watched");
    await expect(b.setPipelineReportSchedule("nope", "4h")).rejects.toThrow("isn't watched");
    await expect(b.setPipelineWatchMode(ids[0], "failure_report", "30h")).rejects.toThrow("1 to 23");
    await expect(b.triagePipelineNow("nope")).rejects.toThrow("No pipeline, report or run notification");
    await expect(b.triagePipelineNow(ids[0])).rejects.toThrow("No failed runs of CI-Main");
    await expect(b.openTriageWorkstream("nope")).rejects.toThrow("No triage");
    expect(() => b.finishTriage("nope", {})).toThrow("No running triage");
    // A failing worktree: the triage runs at home and says why.
    const repo = await b.createProject("media", "/repos/media");
    await b.setPipelineWatchRepo(ids[0], repo.id);
    b.failTriageWorktree("fatal: not a git repository");
    const outcomes = [{ spawnError: "ENOENT" }, { timedOut: true }, { answer: "NEEDS INPUT: Is FooTest Linux-only?" }];
    for (const [n, outcome] of outcomes.entries()) {
      fail(ids[0]);
      const id = await b.triagePipelineNow(ids[0]);
      const spawn = b.triageSpawns()[n];
      expect(spawn.cwd).toBe(b.investigationHome);
      expect(spawn.args.join(" ")).toContain("creating a worktree of media failed (fatal: not a git repository)");
      await expect(b.openTriageWorkstream(id)).rejects.toThrow("still running");
      setNow(new Date(2100, 2, 1, 9 + n));
      b.finishTriage(id, outcome);
    }
    const entries = (await b.getPrInbox()).pipeline_triages!;
    expect(entries.map((e) => e.reason)).toEqual([
      "The agent needs input to decide",
      "The triage timed out: still going after 60 minutes, so it was stopped",
      "The Copilot command could not start: ENOENT",
    ]);
    expect(entries[0].question).toBe("Is FooTest Linux-only?");
    // Leaving Failure report turns triage off; a pipeline row with only per-run failures triages its latest one.
    await b.setPipelineTriage(ids[0], "on");
    await b.setPipelineWatchMode(ids[0], "failures");
    expect((await b.getPrInbox()).pipelines![0].triage).toBe("off");
    await expect(b.setPipelineReportSchedule(ids[0], "4h")).rejects.toThrow("Failure report");
    b.finishPipelineRun(ids[0], { id: 77, number: "77", result: "failed", branch: "main", finished_at: new Date(2100, 2, 1, 12).toISOString() });
    b.finishPipelineRun(ids[0], { id: 78, number: "78", result: "succeeded", branch: "main", finished_at: new Date(2100, 2, 1, 13).toISOString() });
    await b.setPipelineWatchMode(ids[0], "both");
    b.finishPipelineRun(ids[0], { id: 79, number: "79", result: "succeeded", branch: "main", finished_at: new Date(2100, 2, 1, 14).toISOString() });
    const ok = (await b.getPrInbox()).pipeline_items!.find((i) => i.result === "succeeded");
    if (ok) await expect(b.triagePipelineNow(ok.id)).rejects.toThrow("Only failed runs");
    b.failTriageWorktree(null);
    const id = await b.triagePipelineNow(ids[0]);
    expect(b.triageSpawns().pop()!.args.join(" ")).toContain("(id 77)");
    b.finishTriage(id, { answer: "VERDICT: ISSUE\nbroken" });
    await b.removePipelineWatch(ids[0]);
    expect((await b.getPrInbox()).pipeline_triages).toEqual([]);
  });
});

describe("MemoryBackend one triage per ADO pipeline (r1-f6)", () => {
  it("holds a plain report while a manual triage runs, and across re-adding the pipeline", async () => {
    const { b, ids, fail, setNow } = await setup(["CI-Main"], false);
    fail(ids[0], 2);
    const manual = await b.triagePipelineNow(ids[0]);
    setNow(new Date(2100, 2, 1, 12));
    expect(b.runDigestPass()).toEqual([]);
    expect(b.digestRunsFor(ids[0])).toHaveLength(2);
    await b.removePipelineWatch(ids[0]);
    const again = (await b.addPipelineWatch("https://dev.azure.com/skype/SCC/_build?definitionId=1", "failure_report")).id;
    b.finishPipelineRun(again, { id: 50, number: "50", result: "failed", branch: "main", finished_at: new Date(2100, 2, 1, 12, 1).toISOString() });
    await expect(b.triagePipelineNow(again)).rejects.toThrow("already running");
    b.finishTriage(manual, { answer: "VERDICT: NO_ISSUE\nok" });
    await b.triagePipelineNow(again);
  });
});
