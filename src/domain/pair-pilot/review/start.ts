/** Starting a PR's review (ADR 069). */
import type { ReviewerModels } from "./types";

/**
 * The background review's two models, one of each family. Named here because
 * nobody can be asked in the background; the same as in `pr_review.rs`.
 */
export const DEFAULT_REVIEWERS: ReviewerModels = { gpt: "gpt-6.3-astra", claude: "claude-opus-5.6" };

/** What a start sends: the PR's link, and whether to run the background review. */
export interface ReviewStart {
  url: string;
  background: boolean;
  models: ReviewerModels;
}

const LINK = /^https:\/\/(github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+|(dev\.azure\.com\/[^/\s]+|[^./\s]+\.visualstudio\.com)\/[^/\s]+\/_git\/[^/\s]+\/pullrequest\/\d+)(?=[/?#]|$)/i;

export function isPrLink(text: string): boolean {
  return LINK.test(text.trim());
}

/** The repository a refused start would need, when it isn't one of yours. */
export function notImported(error: string): string | null {
  return /NOT_IMPORTED: (.+)$/.exec(error.trim())?.[1] ?? null;
}
