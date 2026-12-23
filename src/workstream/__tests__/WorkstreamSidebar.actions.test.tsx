import { describe, it, expect, vi } from "vitest";
import { render, fireEvent, cleanup, within } from "@testing-library/react";
import WorkstreamSidebar from "../WorkstreamSidebar";
import type { Workstream } from "../../domain/types";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

const now = new Date().toISOString();
const mk = (id: string, name: string): Workstream => ({
  id,
  name,
  description: null,
  directory: `C:\\repos\\${id}`,
  git_repo: null,
  git_branch: null,
  status: "active",
  project_id: null,
  workstream_type: "base_repo",
  worktree_branch: null, topic_id: "t",
  created_at: now,
  updated_at: now,
});

function renderWith(handlers: Partial<React.ComponentProps<typeof WorkstreamSidebar>> = {}) {
  return render(
    <WorkstreamSidebar
      projects={[]}
      workstreams={[mk("a", "Alpha"), mk("b", "Beta")]}
      activeWsId="a"
      onSelectWorkstream={vi.fn()}
      onCreateProject={vi.fn()}
      onImportProject={vi.fn()}
      onCreateWorkstream={vi.fn()}
      onArchiveWorkstream={vi.fn()}
      onRenameWorkstream={vi.fn()}
      onUpdateProject={vi.fn()}
      onChangeStatus={vi.fn()}
      {...handlers}
    />,
  );
}

describe("WorkstreamSidebar Start button", () => {
  it("opens the Start dialog, and is hidden when there is nothing to open", () => {
    const onStartWorkstream = vi.fn();
    const { getByTestId } = renderWith({ onStartWorkstream });
    fireEvent.click(getByTestId("start-workstream-button"));
    expect(onStartWorkstream).toHaveBeenCalledTimes(1);
    cleanup();
    expect(renderWith().queryByTestId("start-workstream-button")).toBeNull();
    cleanup();
  });
});

describe("WorkstreamSidebar actions menu (non-active workstreams)", () => {
  it("renders the actions button for every workstream, not just the active one", () => {
    const { getByTestId } = renderWith();
    // 'b' is not the active workstream but still has an actions button.
    expect(getByTestId("ws-actions-b")).toBeTruthy();
    expect(getByTestId("ws-actions-a")).toBeTruthy();
    cleanup();
  });

  it("opens the action menu for a non-active workstream without selecting it", () => {
    const onSelectWorkstream = vi.fn();
    const { getByTestId } = renderWith({ onSelectWorkstream });

    fireEvent.click(getByTestId("ws-actions-b"));

    // Clicking the actions button must not select/open the workstream.
    expect(onSelectWorkstream).not.toHaveBeenCalled();
    // The menu is open (archive action is available).
    expect(getByTestId("action-archive")).toBeTruthy();
    cleanup();
  });

  it("archives a non-active workstream from its action menu", () => {
    const onArchiveWorkstream = vi.fn();
    const { getByTestId } = renderWith({ onArchiveWorkstream });

    fireEvent.click(getByTestId("ws-actions-b"));
    fireEvent.click(getByTestId("action-archive"));

    expect(onArchiveWorkstream).toHaveBeenCalledWith("b");
    cleanup();
  });

  it("hides the actions button on inactive rows until hovered", () => {
    const { getByTestId } = renderWith();
    const inactiveBtn = getByTestId("ws-actions-b");
    expect(inactiveBtn.style.visibility).toBe("hidden");

    const row = getByTestId("ws-actions-a"); // active row button is visible
    expect(row.style.visibility).toBe("visible");

    // Hovering the inactive row reveals its button.
    const bRow = document.querySelector('[data-workstream-id="b"]') as HTMLElement;
    fireEvent.mouseEnter(bRow);
    expect(within(bRow).getByTestId("ws-actions-b").style.visibility).toBe("visible");
    cleanup();
  });
});

describe("WorkstreamSidebar workstreams collapse", () => {
  it("hides the workstream list when the header toggle is clicked", () => {
    const { getByTestId, queryByTestId, getAllByTestId } = renderWith();
    // Expanded by default: both workstream rows visible.
    expect(getAllByTestId("workstream-item").length).toBe(2);

    fireEvent.click(getByTestId("workstreams-toggle"));
    expect(queryByTestId("workstream-item")).toBeNull();

    // Toggling again restores the list.
    fireEvent.click(getByTestId("workstreams-toggle"));
    expect(getAllByTestId("workstream-item").length).toBe(2);
    cleanup();
  });
});

describe("WorkstreamSidebar without a pairing shortcut (ADR 064)", () => {
  it("offers only New workstream: Pairing is a mode of the Start dialog", () => {
    const { queryByTestId, getByTestId } = renderWith({});
    expect(queryByTestId("new-pairing-workstream-button")).toBeNull();
    expect(getByTestId("new-workstream-button")).toBeTruthy();
  });
});

describe("WorkstreamSidebar modes (ADR 064, E1)", () => {
  it("shows each row's mode, and a pipeline's step or that it waits for you", () => {
    const { getByTestId, queryByTestId } = renderWith({
      workstreams: [{ ...mk("a", "Alpha"), mode: "pipeline" }, { ...mk("b", "Beta"), mode: "pairing" }, mk("c", "Gamma")],
      pipelineHeadlines: new Map([["a", "Waiting for you"]]),
    });
    expect(getByTestId("ws-mode-a").getAttribute("aria-label")).toBe("Pipeline mode");
    expect(getByTestId("ws-mode-b").getAttribute("aria-label")).toBe("Pairing mode");
    expect(getByTestId("ws-mode-c").getAttribute("aria-label")).toBe("Conversation mode");
    expect(getByTestId("ws-pipeline-a").textContent).toBe("Waiting for you");
    expect(queryByTestId("ws-pipeline-b")).toBeNull();
    cleanup();
  });
});
