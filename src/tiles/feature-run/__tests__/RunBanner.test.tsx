import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RunBanner } from "../RunBanner";
import type { Gate } from "../../../domain/feature-run-engine";

afterEach(cleanup);

const gate = (over: Partial<Gate>): Gate => ({ id: "g1", kind: "grill", stage: "grill", phase: "main", title: "Grill", text: "Answer it.", continuation: [], ...over });

function setup(g: Gate) {
  const handlers = {
    onOpenTab: vi.fn(), onApprove: vi.fn(async () => {}), onRequestChanges: vi.fn(async () => {}), onAnswer: vi.fn(async () => {}),
    onRetry: vi.fn(async () => {}), onResume: vi.fn(async () => {}), onStop: vi.fn(async () => {}),
  };
  render(<RunBanner gate={g} {...handlers} />);
  return handlers;
}

describe("the run banner", () => {
  it("points the grill gate to Answer mode, and requests changes with text (AT-7, AT-8)", async () => {
    const h = setup(gate({}));
    expect(screen.getByTestId("feature-run-banner-title").textContent).toBe("Waiting for you: Grill");
    fireEvent.click(screen.getByText("Open Answer mode"));
    expect(h.onOpenTab).toHaveBeenCalledWith("grill");
    fireEvent.click(screen.getByText("Request changes"));
    fireEvent.change(screen.getByLabelText("What should change?"), { target: { value: "More" } });
    fireEvent.click(screen.getByText("Send changes"));
    await waitFor(() => expect(h.onRequestChanges).toHaveBeenCalledWith("More"));
    fireEvent.click(screen.getByText("Stop run"));
    await waitFor(() => expect(h.onStop).toHaveBeenCalled());
  });

  it("approves a plan or ship gate and opens Acceptance Review for acceptance", async () => {
    const h = setup(gate({ kind: "ship", title: "Before ship" }));
    fireEvent.click(screen.getByText("Approve"));
    await waitFor(() => expect(h.onApprove).toHaveBeenCalled());
    cleanup();
    const a = setup(gate({ kind: "acceptance", title: "Acceptance tests" }));
    fireEvent.click(screen.getByText("Open Acceptance Review"));
    expect(a.onOpenTab).toHaveBeenCalledWith("acceptance");
  });

  it("answers a question and shows an action's error (AT-10)", async () => {
    const h = setup(gate({ kind: "question", title: "The agent is asking", text: "Reuse?", question: "Reuse?" }));
    expect(screen.getByTestId("feature-run-banner-text-shown").textContent).toBe("Reuse?");
    fireEvent.change(screen.getByLabelText("Your answer"), { target: { value: "Reuse it" } });
    fireEvent.click(screen.getByText("Send answer"));
    await waitFor(() => expect(h.onAnswer).toHaveBeenCalledWith("Reuse it"));
    h.onAnswer.mockRejectedValueOnce(new Error("Write an answer."));
    fireEvent.click(screen.getByText("Send answer"));
    expect((await screen.findByRole("alert")).textContent).toBe("Write an answer.");
  });

  it("offers Retry stage, Resume with instructions and Stop run at a failure (AT-11, AT-12)", async () => {
    const h = setup(gate({ kind: "failure", stage: "implement", title: "You killed the Implement stage", text: "Its process was stopped." }));
    expect(screen.getByTestId("feature-run-failure-banner")).toBeTruthy();
    expect(screen.getByTestId("feature-run-banner-title").textContent).toBe("You killed the Implement stage");
    fireEvent.change(screen.getByLabelText("Instructions for the agent"), { target: { value: "Use the smaller fixture" } });
    fireEvent.click(screen.getByText("Resume with instructions"));
    await waitFor(() => expect(h.onResume).toHaveBeenCalledWith("Use the smaller fixture"));
    fireEvent.click(screen.getByText("Retry stage"));
    await waitFor(() => expect(h.onRetry).toHaveBeenCalled());
  });
});
