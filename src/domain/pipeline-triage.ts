/**
 * Triage entries in the Inbox (monitors as pipelines, Phase 4). An ADO
 * pipeline watch thread with triage on triages its failures in its one
 * session and its own worktree; its triage step posts an entry only for an
 * ISSUE, or when it can't tell. The native side
 * (`src-tauri/src/pipeline_triage.rs`, `ado_monitor.rs`) is the source of
 * truth; this holds what the Inbox shows and what its buttons start.
 */
import type { PipelineDigest } from "./pipeline-digest";
import type { StartOptions } from "./start-workstream";

export type TriageStatus = "running" | "no_issue" | "issue" | "inconclusive";

/** One triage, as its Inbox entry shows it. */
export interface TriageBrief {
  id: string;
  status: TriageStatus;
  verdict: "ISSUE" | "NO_ISSUE" | null;
  reason: string | null;
  question: string | null;
  summary: string | null;
  automatic: boolean;
  started_at: string;
  ended_at: string | null;
  /** Its Inbox entry was posted. */
  in_inbox: boolean;
  /** The workstream an old (ADR 047) triage was opened in, while that exists. */
  workstream_id: string | null;
}

/** An Issue found / Triage inconclusive entry in the Inbox. */
export interface TriageEntry extends TriageBrief {
  pipeline_id: string;
  pipeline_name: string;
  session_id: string;
  is_read: boolean;
  /** The report (or runs) it triaged. */
  report: PipelineDigest;
  /** The ADO pipeline watch thread it ran in, while that exists. */
  thread_id?: string | null;
}

/** "Issue found — CI-Main" / "Triage inconclusive — CI-Main". */
export function triageTitle(entry: Pick<TriageEntry, "status" | "pipeline_name">): string {
  return `${entry.status === "issue" ? "Issue found" : "Triage inconclusive"} — ${entry.pipeline_name}`;
}

/**
 * Fix in a new workstream: a branch-off from the triage's thread (its brief
 * the triage's answer), which works in a new worktree of the thread's repo
 * (or a folder of its own when the thread has none). Null without a thread.
 */
export function fixOptions(entry: Pick<TriageEntry, "thread_id" | "pipeline_name" | "summary" | "reason" | "status">): StartOptions | null {
  if (!entry.thread_id) return null;
  const answer = (entry.summary ?? "").trim();
  const brief = entry.status === "issue"
    ? `The triage of the ${entry.pipeline_name} pipeline found an issue:\n\n${answer}`
    : `The triage of the ${entry.pipeline_name} pipeline couldn't tell whether this needs fixing (${entry.reason ?? "no verdict"}):\n\n${answer}`;
  return {
    goal: `Fix what broke the ${entry.pipeline_name} pipeline`,
    name: `Fix ${entry.pipeline_name}`,
    mode: "brief",
    brief,
    parentWorkstreamId: entry.thread_id,
    workMode: "conversation",
  };
}
