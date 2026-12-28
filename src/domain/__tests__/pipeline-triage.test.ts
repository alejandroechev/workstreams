import { describe, expect, it } from "vitest";
import { fixOptions, triageTitle, type TriageEntry } from "../pipeline-triage";

const entry = (over: Partial<TriageEntry>): Pick<TriageEntry, "thread_id" | "pipeline_name" | "summary" | "reason" | "status"> => ({
  status: "issue", pipeline_name: "CI-Main", summary: "The build script broke in abc123; start at build.sh.", reason: null, thread_id: "thread-1", ...over,
});

describe("triage entries", () => {
  it("are titled by what the triage found", () => {
    expect(triageTitle({ status: "issue", pipeline_name: "CI-Main" })).toBe("Issue found — CI-Main");
    expect(triageTitle({ status: "inconclusive", pipeline_name: "CI-Main" })).toBe("Triage inconclusive — CI-Main");
  });

  it("start a fix as a branch-off from the thread, with the triage's answer as the brief", () => {
    expect(fixOptions(entry({}))).toEqual({
      goal: "Fix what broke the CI-Main pipeline",
      name: "Fix CI-Main",
      mode: "brief",
      brief: "The triage of the CI-Main pipeline found an issue:\n\nThe build script broke in abc123; start at build.sh.",
      parentWorkstreamId: "thread-1",
      workMode: "conversation",
    });
    expect(fixOptions(entry({ status: "inconclusive", reason: "No verdict", summary: "I couldn't read the logs." }))?.brief)
      .toBe("The triage of the CI-Main pipeline couldn't tell whether this needs fixing (No verdict):\n\nI couldn't read the logs.");
    expect(fixOptions(entry({ thread_id: null }))).toBeNull();
  });
});
