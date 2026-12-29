import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { FinishDialog } from "../FinishDialog";

afterEach(cleanup);

describe("FinishDialog", () => {
  const proposal = { outcome: "Booked", entries: [{ text: "By January", replaces: 2 }, { text: "Checked sites" }], links: [{ title: "Tracker", url: "https://t.test" }] };

  it("saves only what is kept", async () => {
    const onSave = vi.fn(async () => {});
    render(<FinishDialog workstreamName="Flights" topicName="Madrid" proposal={proposal} isWorktree onSave={onSave} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId("finish-entry-1"));
    fireEvent.click(screen.getByTestId("finish-link-0"));
    fireEvent.change(screen.getByLabelText("Entry 1"), { target: { value: " Before January " } });
    fireEvent.click(screen.getByTestId("finish-save"));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({ outcome: "Booked", entries: [{ text: "Before January", replaces: 2 }], links: [] }, true));
  });

  it("says why nothing was proposed", () => {
    render(<FinishDialog workstreamName="F" topicName="M" note="Its agent hasn't run yet." proposal={{ outcome: "", entries: [], links: [] }} isWorktree={false} onSave={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByTestId("finish-note")).toHaveTextContent("Its agent hasn't run yet.");
  });

  it("stays open with the reason when saving fails", async () => {
    const onCancel = vi.fn();
    render(<FinishDialog workstreamName="F" topicName="M" proposal={{ outcome: "", entries: [], links: [] }} isWorktree={false} onSave={async () => { throw new Error("disk full"); }} onCancel={onCancel} />);
    expect(screen.queryByTestId("finish-delete-worktree")).toBeNull();
    fireEvent.click(screen.getByTestId("finish-save"));
    expect(await screen.findByTestId("finish-error")).toHaveTextContent("disk full");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalled();
  });
});
