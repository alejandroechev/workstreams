/**
 * PRs to review without a host, git or Copilot (ADR 069), for dev and E2E: a
 * small PR on the demo repository, a background review that ends when told
 * (or after a moment), and comments kept in memory.
 */
import type { Finding, HistoryRequest, PostComment, PrReviewPort, PrText, ReviewFile, ReviewRun, ReviewTarget, WatchedPrOption } from "../domain/pair-pilot/review/types";

export const DEMO_PR_URL = "https://dev.azure.com/demo/Demo/_git/Demo/pullrequest/42";

const BEFORE = `export async function fetchUser(id: string) {
  const res = await fetch("/users/" + id);
  return res.json();
}

export function userName(user: User) {
  return user.first + " " + user.last;
}

export function isAdmin(user: User) {
  return user.role === "admin";
}
`;

const AFTER = `import { retry } from "./retry";

export async function fetchUser(id: string) {
  const res = await retry(() => fetch("/users/" + id), 3);
  if (!res.ok) throw new Error("No such user");
  return res.json();
}

export function userName(user: User) {
  return user.first + " " + user.last;
}

export function isAdmin(user: User) {
  return user.role === "admin" || user.role === "owner";
}
`;

const RETRY = `export async function retry<T>(work: () => Promise<T>, times: number): Promise<T> {
  for (let i = 1; i < times; i++) {
    try {
      return await work();
    } catch {
      // try again
    }
  }
  return work();
}
`;

const base = { oldPath: null, binary: false, tooBig: false, generated: false };

export const DEMO_FILES: ReviewFile[] = [
  { ...base, path: "package-lock.json", status: "modified", before: '{\n  "version": 1\n}\n', after: '{\n  "version": 2\n}\n' },
  { ...base, path: "src/retry.ts", status: "added", before: null, after: RETRY },
  { ...base, path: "src/user.ts", status: "modified", before: BEFORE, after: AFTER },
  { ...base, path: "src/legacy.ts", status: "deleted", before: "export const old = true;\n", after: null },
];

export const DEMO_FINDINGS: Finding[] = [
  { id: "r1", title: "Owners become admins", path: "src/user.ts", startLine: 14, endLine: 14, severity: "medium", problem: "isAdmin is now true for owners, which the description doesn't mention.", suggestion: "Add a separate check for owners.", foundBy: ["claude"] },
  { id: "r2", title: "Retries hide every error", path: "src/retry.ts", startLine: 5, endLine: 7, severity: "high", problem: "The catch drops the error, so a bug is retried like a lost connection.", suggestion: "Retry network errors only.", foundBy: ["claude", "gpt"] },
];

export const DEMO_TARGET: ReviewTarget = {
  provider: "ado", prId: 42, url: DEMO_PR_URL, title: "Retry fetching users", author: "Ana", base: "b".repeat(40), head: "a".repeat(40),
};

type Win = { __WS_REVIEW_MS__?: number };

export class MemoryPrReview implements PrReviewPort {
  /** What was posted, for tests. */
  readonly posted: PostComment[] = [];
  files = DEMO_FILES;
  found = DEMO_FINDINGS;
  /** What the next run (or post) fails with. */
  runError: string | null = null;
  postError: string | null = null;
  private readonly runs = new Map<string, ReviewRun & { ended: boolean }>();
  private readonly handlers = new Map<string, Set<() => void>>();

  constructor(private readonly host: { projectNamed(name: string): string | null }) {}

  async watched(): Promise<WatchedPrOption[]> {
    const projectId = this.host.projectNamed("Demo");
    return projectId ? [{ projectId, repoName: "Demo", prId: 42, title: DEMO_TARGET.title, author: DEMO_TARGET.author, url: DEMO_PR_URL }] : [];
  }

  /** As `pr_review.rs`: the PR a link names, when its repository is one of yours. */
  lookup(url: string): { projectId: string; target: ReviewTarget } {
    const m = /(?:_git\/|github\.com\/[^/]+\/)([^/]+)\/pull(?:request)?\/(\d+)/i.exec(url);
    if (!m) throw new Error("Paste the link of an Azure DevOps or GitHub pull request, as in the browser.");
    const projectId = this.host.projectNamed(m[1]!);
    if (!projectId) throw new Error(`NOT_IMPORTED: ${m[1]}`);
    return { projectId, target: { ...DEMO_TARGET, provider: url.includes("github.com") ? "github" : "ado", prId: Number(m[2]), url } };
  }

  async changes(): Promise<ReviewFile[]> {
    return structuredClone(this.files);
  }

  async text(_root: string, target: ReviewTarget): Promise<PrText> {
    return { title: target.title, description: "Fetching a user now survives a lost connection.", comments: [] };
  }

  async history(_root: string, req: HistoryRequest): Promise<string> {
    return `${req.action}: abc1234 2026-12-01 Ana: Retry fetching users`;
  }

  private changed(tileId: string): void {
    for (const h of this.handlers.get(tileId) ?? []) h();
  }

  async startRun(tileId: string): Promise<void> {
    const now = this.runs.get(tileId);
    if (now?.status === "running" || now?.status === "ready") return;
    this.runs.set(tileId, { status: "running", error: null, ended: now?.ended ?? false });
    this.changed(tileId);
    const ms = typeof window === "undefined" ? undefined : (window as unknown as Win).__WS_REVIEW_MS__;
    setTimeout(() => this.finishRun(tileId), ms ?? 2_000);
  }

  finishRun(tileId: string): void {
    const run = this.runs.get(tileId);
    if (run?.status !== "running") return;
    const error = this.runError;
    this.runError = null;
    this.runs.set(tileId, { ...run, status: error ? "failed" : "ready", error });
    this.changed(tileId);
  }

  async run(tileId: string): Promise<ReviewRun> {
    const r = this.runs.get(tileId);
    return { status: r?.status ?? "none", error: r?.error ?? null };
  }

  onRunChanged(tileId: string, handler: () => void): () => void {
    const set = this.handlers.get(tileId) ?? new Set();
    this.handlers.set(tileId, set.add(handler));
    return () => void set.delete(handler);
  }

  async tourEnded(tileId: string): Promise<void> {
    const run = this.runs.get(tileId);
    if (run) run.ended = true;
  }

  async findings(tileId: string): Promise<Finding[]> {
    const run = this.runs.get(tileId);
    if (!run?.ended) throw new Error("The tour hasn't ended yet.");
    if (run.status !== "ready") throw new Error("The review isn't ready.");
    return structuredClone(this.found);
  }

  async post(_root: string, target: ReviewTarget, comment: PostComment): Promise<string | null> {
    if (this.postError) throw new Error(this.postError);
    this.posted.push({ ...comment });
    return `${target.url}?discussionId=${this.posted.length}`;
  }
}
