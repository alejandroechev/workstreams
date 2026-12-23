import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { PipelineGateBanner } from "../PipelineGateBanner";
import type { Gate } from "../../../domain/pipeline-engine";

const gate = (over: Partial<Gate>): Gate => ({ id: "g1", kind: "approve", step: "plan-gate", title: "Plan", text: "Review the plan", continuation: [], ...over }) as Gate;

function handlers() {
  return {
    onApprove: vi.fn(async () => {}),
    onRequestChanges: vi.fn(async () => {}),
    onAnswer: vi.fn(async () => {}),
    onRetry: vi.fn(async () => {}),
    onResume: vi.fn(async () => {}),
    onStop: vi.fn(async () => {}),
    onOpenReview: vi.fn(),
  };
}

describe("PipelineGateBanner", () => {
  it("approves, sends changes and opens what the gate reviews", async () => {
    const h = handlers();
    render(<PipelineGateBanner gate={gate({ review: "plan" })} {...h} />);
    expect(screen.getByTestId("pipeline-gate-title").textContent).toBe("Waiting for you: Plan");
    fireEvent.click(screen.getByTestId("pipeline-open-review"));
    expect(h.onOpenReview).toHaveBeenCalledWith("plan");
    fireEvent.click(screen.getByTestId("pipeline-approve"));
    await waitFor(() => expect(h.onApprove).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId("pipeline-request-changes"));
    fireEvent.change(screen.getByTestId("pipeline-banner-text"), { target: { value: "Split todo 3" } });
    fireEvent.click(screen.getByTestId("pipeline-request-changes"));
    await waitFor(() => expect(h.onRequestChanges).toHaveBeenCalledWith("Split todo 3"));
  });

  it("answers a question and shows the error of a refused action", async () => {
    const h = handlers();
    h.onAnswer.mockRejectedValueOnce(new Error("Write an answer."));
    render(<PipelineGateBanner gate={gate({ kind: "question", question: "Which palette?" })} {...h} />);
    expect(screen.getByText("Which palette?")).toBeTruthy();
    fireEvent.click(screen.getByTestId("pipeline-answer"));
    expect((await screen.findByRole("alert")).textContent).toBe("Write an answer.");
    fireEvent.change(screen.getByTestId("pipeline-banner-text"), { target: { value: "Dark" } });
    fireEvent.click(screen.getByTestId("pipeline-answer"));
    await waitFor(() => expect(h.onAnswer).toHaveBeenLastCalledWith("Dark"));
  });

  it("offers Retry, Resume and Stop on a failure", async () => {
    const h = handlers();
    render(<PipelineGateBanner gate={gate({ kind: "failure", title: "Implement failed" })} {...h} />);
    expect(screen.getByTestId("pipeline-gate-title").textContent).toBe("Implement failed");
    fireEvent.click(screen.getByTestId("pipeline-retry"));
    fireEvent.change(screen.getByTestId("pipeline-banner-text"), { target: { value: "Use npm ci" } });
    fireEvent.click(screen.getByTestId("pipeline-resume"));
    fireEvent.click(screen.getByTestId("pipeline-stop"));
    await waitFor(() => expect(h.onStop).toHaveBeenCalled());
    expect(h.onRetry).toHaveBeenCalled();
    expect(h.onResume).toHaveBeenCalledWith("Use npm ci");
  });
});
