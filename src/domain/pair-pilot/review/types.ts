// @test-skip: Type-only module; behaviour is covered by the change set, session and port tests.
/** Reviewing a PR in Pairing (ADR 069): what the tile, the narrator's tools and the backend share. */

export type PrProvider = "ado" | "github";

/** One changed file, exactly as git has it on both sides. */
export interface ReviewFile {
  path: string;
  /** Its path before a rename. */
  oldPath: string | null;
  status: "added" | "modified" | "deleted" | "renamed";
  /** Null: it did not exist, or its text isn't available (binary, too big). */
  before: string | null;
  after: string | null;
  binary: boolean;
  tooBig: boolean;
  /** Marked `linguist-generated` in .gitattributes. */
  generated: boolean;
}

/** The PR a review is of, fixed when it starts (a new push needs a new review). */
export interface ReviewTarget {
  provider: PrProvider;
  prId: number;
  url: string;
  title: string;
  author: string;
  /** The commit the diff starts from, and the PR's own commit. */
  base: string;
  head: string;
}

export interface ReviewerModels {
  gpt: string;
  claude: string;
}

export type Severity = "critical" | "high" | "medium" | "low";

/** One finding of the background review, in the PR's own version of the file. */
export interface Finding {
  id: string;
  title: string;
  path: string;
  startLine: number;
  endLine: number;
  severity: Severity;
  problem: string;
  suggestion: string;
  foundBy: Array<"gpt" | "claude">;
}

export interface ReviewedFinding extends Finding {
  /** The narrator's own check; null until its chapter. */
  verdict: "confirmed" | "doubted" | null;
  reason: string;
  /** The narrator's draft for a comment. */
  draft: string;
  decision: "comment" | "dismissed" | null;
}

export type CommentSide = "new" | "old";

export interface LineAnchor {
  side: CommentSide;
  startLine: number;
  endLine: number;
}

/** Where a comment goes: its line, its file (a line GitHub's diff doesn't show), or the PR itself. */
export type CommentPlacement = "line" | "file" | "pr";

export interface ReviewComment extends LineAnchor {
  id: string;
  /** A finding's id; null: your own note. */
  findingId: string | null;
  path: string;
  /** What you see is what is posted. */
  text: string;
  placement: CommentPlacement;
  /** You approved this exact text. Editing it clears it. */
  approved: boolean;
  status: "draft" | "posting" | "posted" | "failed";
  error: string | null;
  url: string | null;
}

export interface TourChapter {
  title: string;
  key: string[];
  routine: string[];
}

export interface TourPlan {
  chapters: TourChapter[];
  /** What it leaves out, in the agent's words. */
  summary: string;
  minutes: number;
  accepted: boolean;
}

/** new → tour → toured → findings → done. */
export type ReviewPhase = "new" | "tour" | "toured" | "findings" | "done";

/** What a review keeps in its tile's config. */
export interface ReviewState {
  phase: ReviewPhase;
  plan: TourPlan | null;
  shown: string[];
  findings: ReviewedFinding[];
  comments: ReviewComment[];
}

/** `pair.review` in the tile's config. */
export interface ReviewConfig {
  target: ReviewTarget;
  /** Run the background review, by these models. */
  background: boolean;
  models: ReviewerModels;
  state?: ReviewState;
}

/** The background review, without a word about what it found. */
export interface ReviewRun {
  status: "none" | "running" | "ready" | "failed";
  error: string | null;
}

export interface PrText {
  title: string;
  description: string;
  comments: Array<{ author: string; path: string | null; line: number | null; text: string }>;
}

export type HistoryRequest =
  | { action: "log"; path?: string; count?: number }
  | { action: "show"; rev: string; path?: string }
  | { action: "blame"; path: string; startLine?: number; endLine?: number };

export interface PostComment extends LineAnchor {
  path: string;
  text: string;
  placement: CommentPlacement;
}

/** A PR to pick in the Start dialog. */
export interface WatchedPrOption {
  projectId: string;
  repoName: string;
  prId: number;
  title: string;
  author: string;
  url: string;
}

export interface PrReviewPort {
  /** Open PRs the Inbox watches, newest first. */
  watched(): Promise<WatchedPrOption[]>;
  changes(root: string, base: string, head: string): Promise<ReviewFile[]>;
  text(root: string, target: ReviewTarget): Promise<PrText>;
  history(root: string, req: HistoryRequest): Promise<string>;
  /** Starts the background review of a tile (again, after a failure); one already running goes on. */
  startRun(tileId: string, req: { root: string; target: ReviewTarget; models: ReviewerModels; cliCommand: string | null }): Promise<void>;
  run(tileId: string): Promise<ReviewRun>;
  onRunChanged(tileId: string, handler: () => void): () => void;
  /** The first tour ended: findings may be read, and a notice says when they are ready. */
  tourEnded(tileId: string): Promise<void>;
  /** Refused before {@link tourEnded}. */
  findings(tileId: string): Promise<Finding[]>;
  /** Posts one comment, in your name, with exactly this text. Resolves with its link, if known. */
  post(root: string, target: ReviewTarget, comment: PostComment): Promise<string | null>;
}
