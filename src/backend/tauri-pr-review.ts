/** Reviewing PRs in the native app (ADR 069): `pr_review.rs` and `pr_review_run.rs`. */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { Finding, HistoryRequest, PostComment, PrReviewPort, PrText, ReviewerModels, ReviewFile, ReviewRun, ReviewTarget, WatchedPrOption } from "../domain/pair-pilot/review/types";

export const PR_REVIEW_EVENT = "pr-review-changed";

export class TauriPrReview implements PrReviewPort {
  watched = () => invoke<WatchedPrOption[]>("pr_review_watched");
  changes = (root: string, base: string, head: string) => invoke<ReviewFile[]>("pr_review_changes", { root, base, head });
  text = (root: string, target: ReviewTarget) => invoke<PrText>("pr_review_text", { root, prId: target.prId });
  history = (root: string, request: HistoryRequest) => invoke<string>("pr_review_history", { root, request });

  async startRun(tileId: string, { root, target, models, cliCommand }: { root: string; target: ReviewTarget; models: ReviewerModels; cliCommand: string | null }): Promise<void> {
    await invoke("pr_review_start_run", { tileId, spec: { root, prId: target.prId, title: target.title, base: target.base, head: target.head, models, cliCommand } });
  }

  run = (tileId: string) => invoke<ReviewRun>("pr_review_run", { tileId });

  onRunChanged(tileId: string, handler: () => void): () => void {
    let off: UnlistenFn | null = null;
    let cancelled = false;
    void listen<{ tileId: string }>(PR_REVIEW_EVENT, (e) => {
      if (!cancelled && e.payload.tileId === tileId) handler();
    }).then((fn) => {
      if (cancelled) fn();
      else off = fn;
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }

  tourEnded = (tileId: string) => invoke<void>("pr_review_tour_ended", { tileId });
  findings = (tileId: string) => invoke<Finding[]>("pr_review_findings", { tileId });
  post = (root: string, target: ReviewTarget, comment: PostComment) => invoke<string | null>("pr_review_post", { root, prId: target.prId, base: target.base, head: target.head, comment });
}
