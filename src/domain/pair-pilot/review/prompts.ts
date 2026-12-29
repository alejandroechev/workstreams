/** What a review tells its narrator (ADR 069). The standing rules are the engine's REVIEW_PROMPT. */
import type { ChangeSet } from "./changes";
import type { ReviewComment, ReviewedFinding, ReviewTarget, Severity } from "./types";

const FILES_LISTED = 80;
const SEVERITY: Severity[] = ["critical", "high", "medium", "low"];

export function tourPrompt(target: ReviewTarget, set: ChangeSet): string {
  const total = set.coverage();
  const files = set.files.map((f) => {
    const own = total.skipped.find((s) => s.path === f.path);
    return `- ${f.path} (${f.status}, ${own?.lines ?? 0} lines${own?.generated ? ", generated" : ""})`;
  });
  const more = files.length > FILES_LISTED ? [`- … and ${files.length - FILES_LISTED} more; list_changes has them all`] : [];
  return [
    `New review. The user wants a tour of PR ${target.prId}, "${target.title}", by ${target.author}. Your working directory is the PR's own worktree, at ${target.head.slice(0, 12)}; its base is ${target.base.slice(0, 12)}.`,
    `It changes ${set.files.length} files, ${total.totalLines} lines, in ${total.totalChanges} changes:`,
    [...files.slice(0, FILES_LISTED), ...more].join("\n"),
    "Read the PR (read_pr) and its changes (list_changes, read_changes), then call propose_tour. Don't show anything before the user starts it.",
  ].join("\n\n");
}

/** Most serious first; the reviewers' own order within a severity. */
export function sortFindings<T extends { severity: Severity }>(findings: readonly T[]): T[] {
  return [...findings].sort((a, b) => SEVERITY.indexOf(a.severity) - SEVERITY.indexOf(b.severity));
}

export function findingsPrompt(findings: readonly ReviewedFinding[], notes: readonly ReviewComment[]): string {
  const own = notes.length > 0 ? `The user's own notes come at the end, in their list: ${notes.length}.` : "The user took no notes of their own.";
  if (findings.length === 0) return `The tour of the changes is over, and the background review found nothing to report. Say so in one sentence, then call finish_findings. ${own}`;
  const list = findings.map((f) => ({ id: f.id, title: f.title, file: f.path, lines: [f.startLine, f.endLine], severity: f.severity, found_by: f.foundBy, problem: f.problem, suggestion: f.suggestion }));
  return [
    `The tour of the changes is over. Another session reviewed the PR meanwhile and found ${findings.length} ${findings.length === 1 ? "problem" : "problems"}, most serious first:`,
    JSON.stringify(list, null, 1),
    "Go through them in this order. Check each one against the code yourself first, then call show_finding with your verdict. Mark the ones you doubt and say why; never leave one out. When all are done, call finish_findings.",
    own,
  ].join("\n\n");
}
