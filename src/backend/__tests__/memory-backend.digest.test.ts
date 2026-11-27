import { afterEach, describe, it, expect } from "vitest";
import { MemoryBackend } from "../memory-backend";

const local = (d: number, h: number, m = 0) => new Date(2100, 2, d, h, m);

async function setup() {
  const b = new MemoryBackend();
  let now = local(1, 9, 30);
  b.setDigestClock(() => now);
  const ids: Record<string, string> = {};
  for (const [n, name] of [[1, "CI-Main"], [2, "Deploy-PPE"], [3, "Docs"]] as const) {
    b.seedPipelineDefinition({ organization: "skype", project: "SCC", definition_id: n, name });
    ids[name] = (await b.addPipelineWatch(`https://dev.azure.com/skype/SCC/_build?definitionId=${n}`, "failure_report")).id;
  }
  const at = (minute: number) => new Date(local(1, 10).getTime() + minute * 60_000).toISOString();
  const run = (id: number, result: string) => ({ id, number: `${id}`, result, branch: "main", finished_at: at(id), commit: `sha${id}`, step: `Step ${id}` });
  for (let i = 1; i <= 12; i++) b.finishPipelineRun(ids["CI-Main"], run(i, [3, 5, 8, 10, 12].includes(i) ? "failed" : "succeeded"));
  for (let i = 21; i <= 26; i++) b.finishPipelineRun(ids["Deploy-PPE"], run(i, i === 22 ? "failed" : "succeeded"));
  for (let i = 31; i <= 34; i++) b.finishPipelineRun(ids["Docs"], run(i, "succeeded"));
  return { b, ids, setNow: (d: Date) => { now = d; } };
}

describe("MemoryBackend daily digest", () => {
  it("posts one digest per failing pipeline at the digest time, once (AT-2)", async () => {
    const { b, setNow } = await setup();
    setNow(local(2, 8, 59));
    b.runDigestPass();
    expect((await b.getPrInbox()).pipeline_digests).toEqual([]);
    setNow(local(2, 9, 0));
    b.runDigestPass();
    const digests = (await b.getPrInbox()).pipeline_digests!;
    expect(digests.map((d) => [d.pipeline_name, d.failed, d.total, d.state]).sort()).toEqual([
      ["CI-Main", 5, 12, "still_failing"],
      ["Deploy-PPE", 1, 6, "passed_since"],
    ]);
    const ci = digests.find((d) => d.pipeline_name === "CI-Main")!;
    expect(ci.runs.map((r) => [r.run_id, r.step, r.commit])).toEqual([
      [12, "Step 12", "sha12"], [10, "Step 10", "sha10"], [8, "Step 8", "sha8"], [5, "Step 5", "sha5"], [3, "Step 3", "sha3"],
    ]);
    expect(ci.runs[0].url).toBe("https://dev.azure.com/skype/SCC/_build/results?buildId=12");
    setNow(local(2, 15, 0));
    b.runDigestPass();
    expect((await b.getPrInbox()).pipeline_digests).toHaveLength(2);
    await b.setPrInboxRead(ci.id, true);
    expect((await b.getPrInbox()).pipeline_digests!.find((d) => d.id === ci.id)!.is_read).toBe(true);
  });

  it("follows each pipeline's schedule and covers a missed gap once, capped (US-1, US-2)", async () => {
    const { b, setNow, ids } = await setup();
    await b.setPipelineReportSchedule(ids["CI-Main"], "1d@17:30");
    await b.setPipelineReportSchedule(ids["Deploy-PPE"], "1d@17:30");
    await expect(b.setPipelineReportSchedule(ids["CI-Main"], "30h")).rejects.toThrow("1 to 23");
    expect((await b.getPrInbox()).pipelines!.find((p) => p.id === ids["CI-Main"])!.schedule_label).toBe("every day at 17:30");
    setNow(local(1, 17, 29));
    b.runDigestPass();
    expect((await b.getPrInbox()).pipeline_digests).toEqual([]);
    setNow(local(1, 17, 30));
    b.runDigestPass();
    expect((await b.getPrInbox()).pipeline_digests).toHaveLength(2);
    // Closed from day 1 18:00 until day 12: one entry, only the last 7 days.
    b.finishPipelineRun(ids["CI-Main"], { id: 98, number: "98", result: "failed", branch: "main", finished_at: local(3, 12).toISOString() });
    b.finishPipelineRun(ids["CI-Main"], { id: 99, number: "99", result: "failed", branch: "main", finished_at: local(10, 12).toISOString() });
    setNow(local(12, 10, 0));
    b.runDigestPass();
    b.runDigestPass();
    const digests = (await b.getPrInbox()).pipeline_digests!;
    expect(digests.map((d) => [d.pipeline_name, d.runs.map((r) => r.run_id), d.period])[0]).toEqual(["CI-Main", [99], "last 7 days"]);
    expect(digests).toHaveLength(3);
    // Every 4 hours from entering the mode.
    await b.setPipelineWatchMode(ids["Docs"], "failure_report", "4h");
    b.finishPipelineRun(ids["Docs"], { id: 120, number: "120", result: "failed", branch: "main", finished_at: local(12, 11).toISOString() });
    setNow(local(12, 13, 59));
    b.runDigestPass();
    expect((await b.getPrInbox()).pipeline_digests).toHaveLength(3);
    setNow(local(12, 14, 0));
    b.runDigestPass();
    expect((await b.getPrInbox()).pipeline_digests![0]).toMatchObject({ pipeline_name: "Docs", period: "last 4 h" });
  });

  it("still links a report's investigation made before triage (US-7)", async () => {
    const { b, setNow } = await setup();
    setNow(local(2, 9, 0));
    b.runDigestPass();
    const ci = (await b.getPrInbox()).pipeline_digests!.find((d) => d.pipeline_name === "CI-Main")!;
    const ws = await b.createWorkstream("Investigate CI-Main failures", "/x");
    b.seedInvestigation(ci.id, ws.id);
    b.seedInvestigation(`drun:${ci.id}:12`, ws.id);
    const again = (await b.getPrInbox()).pipeline_digests!.find((d) => d.id === ci.id)!;
    expect([again.investigation, again.runs[0].investigation, again.runs[1].investigation]).toEqual([ws.id, ws.id, null]);
  });

  it("never counts a consumed run again after retention expires its digest (f2)", async () => {
    const { b, ids, setNow } = await setup();
    setNow(local(2, 9, 0));
    b.runDigestPass();
    const ci = (await b.getPrInbox()).pipeline_digests!.find((d) => d.pipeline_name === "CI-Main")!;
    await b.setPrInboxRead(ci.id, true);
    b.expireReadEntries(local(7, 13, 0));
    expect((await b.getPrInbox()).pipeline_digests!.some((d) => d.id === ci.id)).toBe(false);
    // The poller sees the same runs again.
    b.finishPipelineRun(ids["CI-Main"], { id: 3, number: "3", result: "failed", branch: "main", finished_at: new Date(local(1, 10).getTime() + 3 * 60_000).toISOString() });
    setNow(local(8, 9, 0));
    b.runDigestPass();
    expect((await b.getPrInbox()).pipeline_digests!.filter((d) => d.pipeline_name === "CI-Main")).toEqual([]);
  });
});

describe("MemoryBackend catch-up cap only for missed slots (r1-f2)", () => {
  const original = process.env.TZ;
  afterEach(() => { process.env.TZ = original; });

  it("keeps the first hour of a weekly window across a fall-back (169 h)", async () => {
    process.env.TZ = "America/New_York"; // 2100-11-07 02:00 EDT -> 01:00 EST
    const b = new MemoryBackend();
    let now = new Date(2100, 10, 1, 9, 0); // Monday
    b.setDigestClock(() => now);
    b.seedPipelineDefinition({ organization: "o", project: "P", definition_id: 1, name: "W" });
    const { id } = await b.addPipelineWatch("https://dev.azure.com/o/P/_build?definitionId=1", "failure_report");
    await b.setPipelineReportSchedule(id, "weekly:mon@09:00");
    b.finishPipelineRun(id, { id: 1, number: "1", result: "failed", branch: "main", finished_at: new Date(2100, 10, 1, 9, 20).toISOString() });
    now = new Date(2100, 10, 8, 9, 0);
    expect(now.getTime() - new Date(2100, 10, 1, 9, 0).getTime()).toBe(169 * 60 * 60 * 1000);
    b.runDigestPass();
    expect((await b.getPrInbox()).pipeline_digests!.map((d) => d.runs.map((r) => r.run_id))).toEqual([[1]]);
  });

  it("reports runs held while a triage ran at a later slot, however old", async () => {
    const b = new MemoryBackend();
    let now = new Date(2100, 2, 1, 9, 0);
    b.setDigestClock(() => now);
    b.seedPipelineDefinition({ organization: "o", project: "P", definition_id: 1, name: "W" });
    const { id } = await b.addPipelineWatch("https://dev.azure.com/o/P/_build?definitionId=1", "failure_report");
    await b.setPipelineReportSchedule(id, "weekly:mon@09:00");
    b.finishPipelineRun(id, { id: 1, number: "1", result: "failed", branch: "main", finished_at: new Date(2100, 2, 1, 10).toISOString() });
    const manual = await b.triagePipelineNow(id);
    now = new Date(2100, 2, 8, 9, 0);
    expect(b.runDigestPass()).toEqual([]);
    b.finishTriage(manual, { answer: "VERDICT: NO_ISSUE\nok" });
    now = new Date(2100, 2, 15, 9, 0);
    b.runDigestPass();
    expect((await b.getPrInbox()).pipeline_digests!.map((d) => d.runs.map((r) => r.run_id))).toEqual([[1]]);
  });
});
