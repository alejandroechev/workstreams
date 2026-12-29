import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ReviewBar, ReviewPane, type ReviewActions } from "../ReviewPane";
import type { ReviewSnapshot } from "../../../domain/pair-pilot/review/session";
import type { ReviewComment, ReviewedFinding } from "../../../domain/pair-pilot/review/types";

afterEach(cleanup);

const actions = () => Object.fromEntries(["onRetryLoad", "onStart", "onResize", "onResume", "onEndTour", "onFindings", "onRunAgain", "onCommand", "onDecide", "onGoTo", "onEdit", "onApprove", "onRemove", "onPost", "onOpenUrl", "onOpenPane"].map((k) => [k, vi.fn()])) as unknown as { [K in keyof ReviewActions]: Mock<ReviewActions[K]> };
const finding: ReviewedFinding = { id: "r1", title: "Lost error", path: "a.ts", startLine: 3, endLine: 4, severity: "high", problem: "It is dropped.", suggestion: "Return it.", foundBy: ["claude", "gpt"], verdict: "doubted", reason: "It's logged.", draft: "Could this return the error?", decision: null };
const comment: ReviewComment = { id: "c1", findingId: null, path: "a.ts", side: "new", startLine: 3, endLine: 3, text: "Why?", placement: "line", approved: false, status: "draft", error: null, url: null };
const snap = (over: Partial<ReviewSnapshot> = {}): ReviewSnapshot => ({
  target: { provider: "ado", prId: 7, url: "https://pr", title: "Better", author: "Ana", base: "b", head: "h" },
  background: true, models: { gpt: "g", claude: "c" }, phase: "tour", loading: false, loadError: null,
  plan: { chapters: [{ title: "The change", key: ["f1.1"], routine: [] }], summary: "", minutes: 4, accepted: true },
  coverage: { shownLines: 340, totalLines: 1750, shownChanges: 1, totalChanges: 2, skipped: [{ path: "x.lock", ids: ["f2.1"], lines: 1410, generated: true }] },
  run: { status: "running", error: null }, findings: [], current: null, comments: [], posting: false, command: null, ...over,
});
const bar = (over: Partial<ReviewSnapshot>, props: { turnActive?: boolean; asking?: boolean; paneOpen?: boolean } = {}) => {
  const a = actions();
  const { container } = render(<ReviewBar r={snap(over)} turnActive={props.turnActive ?? true} asking={props.asking ?? false} paneOpen={props.paneOpen ?? false} a={a} />);
  return { a, container };
};

describe("ReviewBar", () => {
  it("says nothing while the tour plays, not even that the review is ready", () => {
    expect(bar({ run: { status: "ready", error: null } }).container).toBeEmptyDOMElement();
  });

  it("offers to go on when the tour stopped", () => {
    const { a } = bar({}, { turnActive: false });
    fireEvent.click(screen.getByTestId("pp-review-resume"));
    expect(a.onResume).toHaveBeenCalled();
  });

  it("after the tour, says how the background review is going", () => {
    bar({ phase: "toured" });
    expect(screen.getByTestId("pp-review-bar")).toHaveTextContent("still running");
    cleanup();
    const ready = bar({ phase: "toured", run: { status: "ready", error: null } });
    fireEvent.click(screen.getByTestId("pp-review-findings"));
    expect(ready.a.onFindings).toHaveBeenCalled();
    cleanup();
    const failed = bar({ phase: "toured", run: { status: "failed", error: "No model." } });
    expect(screen.getByTestId("pp-review-bar")).toHaveTextContent("failed: No model.");
    fireEvent.click(screen.getByTestId("pp-review-again"));
    expect(failed.a.onRunAgain).toHaveBeenCalled();
  });

  it("shows a finding with who found it and the narrator's doubt, and sends the edited comment", () => {
    const { a } = bar({ phase: "findings", findings: [finding], current: "r1" }, { asking: true });
    const card = screen.getByTestId("pp-review-finding");
    expect(card).toHaveTextContent("Found by GPT and Claude");
    expect(card).toHaveTextContent("The narrator doubts it: It's logged.");
    fireEvent.change(screen.getByTestId("pp-review-draft"), { target: { value: "Please return it." } });
    fireEvent.click(screen.getByTestId("pp-review-comment"));
    expect(a.onDecide).toHaveBeenCalledWith("r1", "comment", "Please return it.");
    fireEvent.click(screen.getByTestId("pp-review-dismiss"));
    expect(a.onDecide).toHaveBeenLastCalledWith("r1", "dismissed");
  });

  it("asks before a command, and tells when the PR couldn't be read", () => {
    const { a } = bar({ command: "npm test" });
    fireEvent.click(screen.getByTestId("pp-review-run"));
    fireEvent.click(screen.getByTestId("pp-review-dont-run"));
    expect(a.onCommand.mock.calls).toEqual([[true], [false]]);
    cleanup();
    const failed = bar({ loadError: "no such commit" });
    fireEvent.click(screen.getByTestId("pp-review-reload"));
    expect(failed.a.onRetryLoad).toHaveBeenCalled();
  });

  it("leads to the comments left to post, unless their pane is open", () => {
    const { a } = bar({ phase: "done", comments: [comment] });
    fireEvent.click(screen.getByTestId("pp-review-open-comments"));
    expect(a.onOpenPane).toHaveBeenCalled();
    cleanup();
    expect(bar({ phase: "done", comments: [comment] }, { paneOpen: true }).container).toBeEmptyDOMElement();
  });
});

describe("ReviewPane", () => {
  const pane = (over: Partial<ReviewSnapshot>) => {
    const a = actions();
    render(<ReviewPane r={snap(over)} a={a} />);
    return a;
  };

  it("counts what was shown, and lists what was skipped once the tour is over", () => {
    const a = pane({});
    expect(screen.getByTestId("pp-review-coverage")).toHaveTextContent("340 of 1,750 changed lines");
    expect(screen.queryByTestId("pp-review-skipped")).toBeNull();
    fireEvent.click(screen.getByTestId("pp-review-end-tour"));
    expect(a.onEndTour).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("pp-review-open-pr"));
    expect(a.onOpenUrl).toHaveBeenCalledWith("https://pr");
    cleanup();
    pane({ phase: "toured" });
    expect(screen.getByTestId("pp-review-skipped")).toHaveTextContent("x.lock1,410 lines, generated");
  });

  it("posts nothing during the tour, and only ticked comments after", () => {
    pane({ comments: [{ ...comment, approved: true }] });
    expect(screen.getByTestId("pp-review-post")).toBeDisabled();
    cleanup();
    const a = pane({ phase: "done", comments: [{ ...comment, approved: true }, { ...comment, id: "c2" }] });
    expect(screen.getByTestId("pp-review-post")).toHaveTextContent("Post 1 comment");
    fireEvent.click(screen.getByTestId("pp-review-post"));
    expect(a.onPost).toHaveBeenCalled();
    fireEvent.click(screen.getAllByTestId("pp-review-approve")[1]!);
    expect(a.onApprove).toHaveBeenCalledWith("c2", true);
    fireEvent.change(screen.getAllByTestId("pp-review-comment-text")[0]!, { target: { value: "Why so?" } });
    expect(a.onEdit).toHaveBeenCalledWith("c1", "Why so?");
    fireEvent.click(screen.getAllByTestId("pp-review-remove")[0]!);
    expect(a.onRemove).toHaveBeenCalledWith("c1");
  });

  it("a posted comment can't be changed, and links to the PR; one off the diff says where it goes", () => {
    const a = pane({ phase: "done", comments: [{ ...comment, status: "posted", url: "https://c" }, { ...comment, id: "c2", placement: "file", error: "No access." }] });
    expect(screen.getAllByTestId("pp-review-comment-text")).toHaveLength(1);
    fireEvent.click(screen.getByText("Posted"));
    expect(a.onOpenUrl).toHaveBeenCalledWith("https://c");
    expect(screen.getByTestId("pp-review-placement")).toHaveTextContent("Goes on the file");
    expect(screen.getByTestId("pp-review-comment-error")).toHaveTextContent("No access.");
  });

  it("a dismissed finding can still become a comment", () => {
    const a = pane({ phase: "done", findings: [{ ...finding, decision: "dismissed" }] });
    fireEvent.click(screen.getByText("Comment after all"));
    expect(a.onDecide).toHaveBeenCalledWith("r1", "comment");
  });
});
