import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FinishDialog } from "../FinishDialog";

afterEach(cleanup);

describe("FinishDialog", () => {
  const proposal = { outcome: "Booked", brief: "Fares rise in January.", links: [{ title: "Tracker", url: "https://t.test" }] };

  it("keeps the whole brief, as you left it, or nothing", async () => {
    const onSave = vi.fn(async () => {});
    const { unmount } = render(<FinishDialog workstreamName="Flights" topicName="Madrid" proposal={proposal} isWorktree onSave={onSave} onCancel={vi.fn()} />);
    expect(screen.getByTestId("finish-links")).toHaveTextContent("Tracker");
    fireEvent.change(screen.getByTestId("finish-brief"), { target: { value: " Fares rise in February. " } });
    fireEvent.click(screen.getByTestId("finish-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ outcome: "Booked", brief: "Fares rise in February.", links: proposal.links }, true));
    unmount();
    render(<FinishDialog workstreamName="Flights" topicName="Madrid" proposal={proposal} isWorktree={false} onSave={onSave} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId("finish-forget"));
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith({ outcome: "", brief: "", links: [] }, false));
  });

  it("says why nothing was proposed", () => {
    render(<FinishDialog workstreamName="F" topicName="M" note="Its agent hasn't run yet." proposal={{ outcome: "", brief: "", links: [] }} isWorktree={false} onSave={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByTestId("finish-note")).toHaveTextContent("Its agent hasn't run yet.");
    expect(screen.getByTestId("finish-save")).toBeDisabled();
  });

  it("stays open with the reason when saving fails", async () => {
    const onCancel = vi.fn();
    render(<FinishDialog workstreamName="F" topicName="M" proposal={{ outcome: "", brief: "", links: [] }} isWorktree={false} onSave={async () => { throw new Error("disk full"); }} onCancel={onCancel} />);
    expect(screen.queryByTestId("finish-delete-worktree")).toBeNull();
    fireEvent.click(screen.getByTestId("finish-forget"));
    expect(await screen.findByTestId("finish-error")).toHaveTextContent("disk full");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalled();
  });
});
