import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { WorkstreamActionMenu } from "../WorkstreamActionMenu";
import type { Workstream } from "../../domain/types";

const now = new Date().toISOString();
const baseWs: Workstream = {
  id: "ws-1",
  name: "Demo",
  description: null,
  directory: "C:\\repo",
  git_repo: null,
  git_branch: null,
  status: "active",
  project_id: null,
  workstream_type: "base_repo",
  worktree_branch: null, topic_id: "t",
  created_at: now,
  updated_at: now,
};

function renderMenu(overrides: Partial<Parameters<typeof WorkstreamActionMenu>[0]> = {}) {
  const handlers = {
    onClose: vi.fn(),
    onRename: vi.fn(),
    onChangeStatus: vi.fn(),
    onChangeWorktree: vi.fn(),
    onBranchOff: vi.fn(),
    onArchive: vi.fn(),
  };
  render(
    <WorkstreamActionMenu
      workstream={baseWs}
      anchor={{ top: 10, left: 10 }}
      {...handlers}
      {...overrides}
    />,
  );
  return handlers;
}

describe("WorkstreamActionMenu", () => {
  it("renders all action entries when the start + change-worktree handlers are provided", () => {
    renderMenu();
    expect(screen.getByTestId("action-rename")).toBeTruthy();
    expect(screen.getByTestId("action-change-worktree")).toBeTruthy();
    expect(screen.getByTestId("action-branch-off")).toBeTruthy();
    expect(screen.getByTestId("action-archive")).toBeTruthy();
  });

  it("hides start + change-worktree when handlers are not provided", () => {
    renderMenu({ onBranchOff: undefined, onChangeWorktree: undefined });
    expect(screen.queryByTestId("action-branch-off")).toBeNull();
    expect(screen.queryByTestId("action-change-worktree")).toBeNull();
  });

  it("has no fork to a worktree any more", () => {
    renderMenu();
    expect(screen.getByTestId("workstream-action-menu").textContent).not.toMatch(/fork/i);
  });

  it("does not surface status options (status UI removed)", () => {
    renderMenu();
    expect(screen.queryByTestId("action-status-active")).toBeNull();
    expect(screen.queryByTestId("action-status-working")).toBeNull();
    expect(screen.queryByTestId("action-status-in_review")).toBeNull();
    expect(screen.queryByTestId("action-status-blocked")).toBeNull();
  });

  it("fires Rename + Close on click", () => {
    const handlers = renderMenu();
    fireEvent.click(screen.getByTestId("action-rename"));
    expect(handlers.onRename).toHaveBeenCalledOnce();
    expect(handlers.onClose).toHaveBeenCalledOnce();
  });

  it("fires Archive + Close on click", () => {
    const handlers = renderMenu();
    fireEvent.click(screen.getByTestId("action-archive"));
    expect(handlers.onArchive).toHaveBeenCalledOnce();
    expect(handlers.onClose).toHaveBeenCalledOnce();
  });

  it("surfaces the Close item only when the workstream is loaded", () => {
    // Not loaded → no Close item.
    const { unmount } = render(
      <WorkstreamActionMenu
        workstream={baseWs}
        anchor={{ top: 10, left: 10 }}
        onClose={vi.fn()}
        onRename={vi.fn()}
        onArchive={vi.fn()}
        onCloseWorkstream={vi.fn()}
        isLoaded={false}
      />,
    );
    expect(screen.queryByTestId("action-close")).toBeNull();
    unmount();

    // Loaded → Close item present.
    renderMenu({ isLoaded: true, onCloseWorkstream: vi.fn() });
    expect(screen.getByTestId("action-close")).toBeTruthy();
  });

  it("hides the Close item when no onCloseWorkstream handler is provided", () => {
    renderMenu({ isLoaded: true });
    expect(screen.queryByTestId("action-close")).toBeNull();
  });

  it("fires Close-workstream + menu Close on click", () => {
    const onCloseWorkstream = vi.fn();
    const handlers = renderMenu({ isLoaded: true, onCloseWorkstream });
    fireEvent.click(screen.getByTestId("action-close"));
    expect(onCloseWorkstream).toHaveBeenCalledOnce();
    expect(handlers.onClose).toHaveBeenCalledOnce();
  });

  it("stops action clicks from bubbling to an ancestor (row select) handler", () => {
    const onAncestorClick = vi.fn();
    const handlers = {
      onClose: vi.fn(),
      onRename: vi.fn(),
      onChangeStatus: vi.fn(),
      onChangeWorktree: vi.fn(),
      onBranchOff: vi.fn(),
      onArchive: vi.fn(),
    };
    render(
      <div onClick={onAncestorClick} data-testid="row">
        <WorkstreamActionMenu
          workstream={baseWs}
          anchor={{ top: 10, left: 10 }}
          {...handlers}
        />
      </div>,
    );
    fireEvent.click(screen.getByTestId("action-archive"));
    expect(handlers.onArchive).toHaveBeenCalledOnce();
    // The row's select handler must NOT fire — invoking an action on a
    // non-loaded workstream should not open/load it.
    expect(onAncestorClick).not.toHaveBeenCalled();
  });

  it("closes on Escape", () => {
    const handlers = renderMenu();
    // Wait for the deferred listener install.
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        fireEvent.keyDown(document, { key: "Escape" });
        expect(handlers.onClose).toHaveBeenCalled();
        resolve();
      }, 5);
    });
  });
});

describe("closing by clicking elsewhere", () => {
  const settle = () => new Promise((r) => setTimeout(r, 5));

  it("closes even when the clicked element stops the event (a terminal)", async () => {
    const terminal = document.createElement("div");
    terminal.addEventListener("mousedown", (e) => e.stopPropagation());
    document.body.appendChild(terminal);
    const handlers = renderMenu();
    await settle();
    fireEvent.mouseDown(terminal);
    expect(handlers.onClose).toHaveBeenCalled();
    terminal.remove();
  });

  it("closes when the window loses focus (a click into an embedded frame)", async () => {
    const handlers = renderMenu();
    await settle();
    fireEvent.blur(window);
    expect(handlers.onClose).toHaveBeenCalled();
  });

  it("leaves a click on its own trigger to the trigger, so it toggles closed", async () => {
    const trigger = document.createElement("button");
    trigger.setAttribute("data-action-menu-trigger", "");
    document.body.appendChild(trigger);
    const handlers = renderMenu();
    await settle();
    fireEvent.mouseDown(trigger);
    expect(handlers.onClose).not.toHaveBeenCalled();
    trigger.remove();
  });
});
