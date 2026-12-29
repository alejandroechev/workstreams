/** A review's comments (ADR 069): where each goes, and the exact text you approve. */
import type { ChangeSet } from "./changes";
import type { CommentPlacement, LineAnchor, PrProvider, ReviewComment } from "./types";

/** The backend's refusal of a comment on a line the PR's diff doesn't show. */
export const LINE_REFUSED = "LINE_REFUSED";

/**
 * Azure DevOps takes a comment on any line. GitHub takes one only on lines its
 * diff shows: others go on the file, or on the PR when it doesn't change that file.
 */
export function placementFor(provider: PrProvider, set: ChangeSet, path: string, at: LineAnchor): CommentPlacement {
  if (provider === "ado") return "line";
  const lines = Array.from({ length: at.endLine - at.startLine + 1 }, (_, i) => at.startLine + i);
  if (lines.every((l) => set.inDiff(path, at.side, l))) return "line";
  return set.file(path) ? "file" : "pr";
}

/** The text with where it is about, when the comment can't sit on its line. */
export function withPlace(text: string, path: string, at: LineAnchor, placement: CommentPlacement): string {
  if (placement === "line") return text;
  const lines = `${at.side === "old" ? "old " : ""}${at.startLine === at.endLine ? `line ${at.startLine}` : `lines ${at.startLine}–${at.endLine}`}`;
  return placement === "file" ? `${lines[0]!.toUpperCase()}${lines.slice(1)}: ${text}` : `\`${path}\`, ${lines}: ${text}`;
}

export function placementNote(c: Pick<ReviewComment, "placement">): string | null {
  if (c.placement === "file") return "Goes on the file: GitHub doesn't take comments on this line.";
  if (c.placement === "pr") return "Goes on the PR: this file isn't part of it.";
  return null;
}

/** After a restart: a comment that was being posted may be on the PR already. */
export function recoverComments(comments: readonly ReviewComment[]): ReviewComment[] {
  return comments.map((c) =>
    c.status === "posting" ? { ...c, status: "failed", approved: false, error: "Workstreams closed while posting it. Check the PR before you post it again." } : c,
  );
}
