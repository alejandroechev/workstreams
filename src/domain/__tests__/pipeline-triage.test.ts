import { describe, expect, it } from "vitest";
import { parseVerdict, triageBranch, triageChip, triagePrompt, triageTitle, VERDICT_RULE, type TriageBrief } from "../pipeline-triage";
import type { PipelineDigest } from "../pipeline-digest";

const brief = (over: Partial<TriageBrief>): TriageBrief => ({
  id: "t1", status: "running", verdict: null, reason: null, question: null, summary: null, automatic: true,
  started_at: "2026-03-02T12:00:00Z", ended_at: null, in_inbox: false, workstream_id: null, ...over,
});

describe("pipeline triage", () => {
  it("reads the verdict after whitespace and emphasis, as natively", () => {
    expect(parseVerdict("VERDICT: NO_ISSUE\nAll three failures were the agent pool outage; passed since."))
      .toEqual({ ok: true, verdict: "NO_ISSUE", summary: "All three failures were the agent pool outage; passed since." });
    expect(parseVerdict("\n  **VERDICT: ISSUE** — Unit test FooTest broke in commit abc123"))
      .toEqual({ ok: true, verdict: "ISSUE", summary: "Unit test FooTest broke in commit abc123" });
    expect(parseVerdict("_verdict:_ no_issue")).toMatchObject({ ok: true, verdict: "NO_ISSUE" });
    expect(parseVerdict("The pool was down.")).toEqual({ ok: false, reason: "The reply didn't start with VERDICT: ISSUE or VERDICT: NO_ISSUE" });
    expect(parseVerdict("VERDICT: MAYBE\nNot sure.")).toEqual({ ok: false, reason: "Unknown verdict 'MAYBE'" });
    expect(parseVerdict("VERDICT: ISSUES")).toEqual({ ok: false, reason: "Unknown verdict 'ISSUES'" });
    expect(parseVerdict("VERDICT:")).toEqual({ ok: false, reason: "Unknown verdict ''" });
  });

  it("names a triage's branch, chip and Inbox title", () => {
    expect(triageBranch("CI Main!", "0a1b2c3d-4e5f")).toBe("triage/CI-Main-0a1b2c3d");
    expect(triageBranch("a..b  c", "x")).toBe("triage/a.b-c-x");
    const time = (iso: string) => iso.slice(11, 16);
    expect(triageChip(null, time)).toBeNull();
    expect(triageChip(brief({}), time)).toEqual({ label: "Triaging…", tone: "running" });
    expect(triageChip(brief({ status: "no_issue", ended_at: "2026-03-02T13:05:00Z" }), time)).toEqual({ label: "No issue · 13:05", tone: "green" });
    expect(triageChip(brief({ status: "issue", ended_at: "2026-03-02T13:05:00Z" }), time)).toEqual({ label: "Issue found · 13:05", tone: "red" });
    expect(triageChip(brief({ status: "inconclusive" }), time)).toEqual({ label: "Inconclusive", tone: "amber" });
    expect(triageTitle({ status: "issue", pipeline_name: "CI-Main" })).toBe("Issue found — CI-Main");
    expect(triageTitle({ status: "inconclusive", pipeline_name: "CI-Main" })).toBe("Triage inconclusive — CI-Main");
  });

  it("asks for a verdict on the fenced runs, with the previous one, changing nothing", () => {
    const report = {
      id: "d", pipeline_id: "p", pipeline_name: "CI-Main", project: "SCC", organization: "skype", repo: null,
      window_start: "a", window_end: "b", period: "last 4 h", total: 5, failed: 3, state: "still_failing",
      runs: [1, 2, 3].map((n) => ({ run_id: n, run_number: `${n}`, branch: "main", trigger: "x", finished_at: "t", commit: "", url: "u", step: null, step_state: "none", investigation: null })),
      is_read: false, created_at: "c", investigation: null, auto_pending: false,
    } as PipelineDigest;
    const prompt = triagePrompt(report, { status: "no_issue", summary: "agent pool outage", reason: null, ended_at: "e" }, "- Checkout: none (repo none linked)");
    const fence = prompt.slice(prompt.indexOf("```text"), prompt.lastIndexOf("```"));
    for (const n of [1, 2, 3]) expect(fence).toContain(`(id ${n})`);
    expect(fence).toContain("3 of 5 runs failed");
    expect(fence).toContain("VERDICT: NO_ISSUE. Its summary: agent pool outage");
    expect(prompt).toContain("VERDICT: ISSUE\nVERDICT: NO_ISSUE");
    expect(prompt).toContain(VERDICT_RULE);
    expect(prompt).toContain("Change nothing");
    expect(triagePrompt(report, null, "")).toContain("Previous triage of this pipeline: none");
    const passed = triagePrompt({ ...report, state: "passed_since", runs: [] }, { status: "inconclusive", summary: null, reason: null, ended_at: null }, "");
    expect(passed).toContain("the newest run passed since");
    expect(passed).toContain("inconclusive (no reason)");
    expect(passed).toContain("(unknown time)");
    expect(passed).toContain("Its summary: none");
    expect(passed).toContain("--id 0");
    expect(triagePrompt(report, { status: "issue", summary: "x", reason: null, ended_at: "e" }, "")).toContain("VERDICT: ISSUE. Its summary: x");
    expect(triagePrompt({ ...report, runs: [{ ...report.runs[0], commit: "abc", step: "Run tests" }] }, null, "")).toContain("commit abc, finished t, failing step 'Run tests'");
  });
});
