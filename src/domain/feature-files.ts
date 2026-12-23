/**
 * A feature's stage strip, read from the files its session wrote (grill-me.md,
 * acceptance.md, plan.md, the plan's todos and acceptance results). No UI here.
 */

export type StageKey = "idea" | "grill" | "plan" | "implement" | "review" | "validate" | "ship";
export type StageState = "not_started" | "running" | "waiting" | "done" | "failed" | "skipped";
/** The Plan tile tab a stage opens. */
export type StageTab = "overview" | "grill" | "acceptance" | "graph";

export interface StageInfo {
  key: StageKey;
  label: string;
}

export const STAGES: readonly StageInfo[] = [
  { key: "idea", label: "Idea" },
  { key: "grill", label: "Grill" },
  { key: "plan", label: "Spec · Acceptance · Plan" },
  { key: "implement", label: "Implement" },
  { key: "review", label: "Review" },
  { key: "validate", label: "Validate" },
  { key: "ship", label: "Ship" },
];

export const STAGE_TAB: Record<StageKey, StageTab> = {
  idea: "overview",
  grill: "grill",
  plan: "acceptance",
  implement: "graph",
  review: "overview",
  validate: "acceptance",
  ship: "overview",
};

export const STAGE_STATE_LABELS: Record<StageState, string> = {
  not_started: "not started",
  running: "running",
  waiting: "waiting for you",
  done: "done",
  failed: "failed",
  skipped: "skipped",
};

export interface StripStage {
  state: StageState;
  /** "14/23" while implementing, when known. */
  progress?: string;
}

export interface InteractiveFeatureFacts {
  /** The grill's Status line; null without a grill-me.md. */
  grillStatus: string | null;
  acceptance: "none" | "draft" | "approved";
  todos: { total: number; done: number; inProgress: number };
  /** plan.md's `review_status` front matter; null when absent. */
  reviewStatus: string | null;
  /** Acceptance test results: how many were run and how many failed. */
  validation: { total: number; run: number; failed: number };
  planCompleted: boolean;
}

export function inferStages(facts: InteractiveFeatureFacts): Record<StageKey, StripStage> {
  const grillDone = facts.grillStatus !== null && /converged/i.test(facts.grillStatus);
  const grill: StripStage = { state: facts.grillStatus === null ? "not_started" : grillDone ? "done" : "running" };
  const hasPlan = facts.todos.total > 0;
  let plan: StripStage;
  if (hasPlan && facts.acceptance !== "draft") plan = { state: "done" };
  else if (facts.acceptance === "draft" || grillDone) plan = { state: "running" };
  else plan = { state: "not_started" };
  const { total, done, inProgress } = facts.todos;
  let implement: StripStage;
  if (total === 0) implement = { state: "not_started" };
  else if (done === total) implement = { state: "done" };
  else if (done > 0 || inProgress > 0) implement = { state: "running", progress: `${done}/${total}` };
  else implement = { state: "not_started" };
  const status = (facts.reviewStatus ?? "").trim().toLowerCase();
  let review: StripStage;
  if (status === "pass" || status === "passed") review = { state: "done" };
  else if (status === "fail" || status === "failed" || status === "escalated") review = { state: "failed" };
  else if (status && status !== "pending") review = { state: "running" };
  else review = { state: "not_started" };
  const v = facts.validation;
  let validate: StripStage;
  if (v.run === 0) validate = { state: "not_started" };
  else if (v.failed > 0) validate = { state: "failed" };
  else if (v.run >= v.total) validate = { state: "done" };
  else validate = { state: "running" };
  return {
    idea: { state: "done" },
    grill,
    plan,
    implement,
    review,
    validate,
    ship: { state: facts.planCompleted ? "done" : "not_started" },
  };
}

/** The grill's `**Status:**` line, or "" when it has none. */
export function grillStatus(text: string): string {
  return /\*\*Status:\*\*\s*(.+)/.exec(text)?.[1]?.trim() ?? "";
}

function frontMatterValue(text: string, key: string): string | null {
  if (!text.startsWith("---")) return null;
  const end = text.indexOf("\n---", 3);
  const block = end < 0 ? text : text.slice(0, end);
  const match = new RegExp(`^${key}\\s*:\\s*(.+)$`, "m").exec(block);
  return match ? match[1].trim() : null;
}

/** plan.md's `review_status`, or null without one. */
export function planReviewStatus(text: string): string | null {
  return frontMatterValue(text, "review_status");
}

/** Whether acceptance.md is approved, a draft, or absent. */
export function acceptanceApproval(text: string | null): InteractiveFeatureFacts["acceptance"] {
  if (text === null) return "none";
  return frontMatterValue(text, "status")?.toLowerCase() === "approved" ? "approved" : "draft";
}
