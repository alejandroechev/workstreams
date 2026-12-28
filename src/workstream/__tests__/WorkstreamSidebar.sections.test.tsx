import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent, cleanup, screen } from "@testing-library/react";
import WorkstreamSidebar from "../WorkstreamSidebar";
import type { Project, Workstream } from "../../domain/types";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

const now = new Date().toISOString();

const mkWs = (id: string, over: Partial<Workstream> = {}): Workstream => ({
  id,
  name: id,
  description: null,
  directory: null,
  git_repo: null,
  git_branch: null,
  status: "active",
  project_id: null,
  workstream_type: "standalone",
  worktree_branch: null, topic_id: "t",
  created_at: now,
  updated_at: now,
  ...over,
});

const mkProject = (id: string, name: string, over: Partial<Project> = {}): Project => ({
  id,
  name,
  directory: `/repos/${name}`,
  git_remote: null,
  color: "#89b4fa",
  copilot_command: null,
  archived: false,
  created_at: now,
  updated_at: now,
  ...over,
});

function renderSidebar(
  workstreams: Workstream[],
  loadedWsIds?: Set<string>,
  over: Partial<React.ComponentProps<typeof WorkstreamSidebar>> = {},
) {
  return render(
    <WorkstreamSidebar
      projects={[mkProject("p1", "App")]}
      workstreams={workstreams}
      loadedWsIds={loadedWsIds}
      activeWsId={null}
      onSelectWorkstream={vi.fn()}
      onCreateProject={vi.fn()}
      onImportProject={vi.fn()}
      onCreateWorkstream={vi.fn()}
      onArchiveWorkstream={vi.fn()}
      onRenameWorkstream={vi.fn()}
      onUpdateProject={vi.fn()}
      onChangeStatus={vi.fn()}
      {...over}
    />,
  );
}

const auto = (...entries: [string, "schedule" | "event"][]) => new Map(entries.map(([id, by]) => [id, { workstreamId: id, by, paused: false }]));
const shown = () => screen.queryAllByTestId("workstream-item").map((e) => e.getAttribute("data-workstream-id"));
const openFilters = () => fireEvent.click(screen.getByTestId("ws-filter-toggle"));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("WorkstreamSidebar unified list", () => {
  it("shows every non-archived workstream by default, whatever is loaded", () => {
    // The old Live/Idle split hid unloaded rows behind a collapsed section.
    renderSidebar([mkWs("a"), mkWs("b"), mkWs("c")], new Set(["a"]));

    for (const name of ["a", "b", "c"]) {
      expect(screen.getByText(name)).toBeInTheDocument();
    }
  });

  it("always offers All, Loaded and Automatic, and remembers the choice", () => {
    const { unmount } = renderSidebar([mkWs("a"), mkWs("b"), mkWs("c")], new Set(["a"]), { automations: auto(["a", "event"], ["b", "schedule"]) });
    const pressed = () => ["all", "loaded", "automatic"].filter((v) => screen.getByTestId(`ws-view-${v}`).getAttribute("aria-pressed") === "true");
    expect(pressed()).toEqual(["all"]);
    fireEvent.click(screen.getByTestId("ws-view-loaded"));
    expect(shown()).toEqual(["a"]);
    // Loaded or not; the loaded one shows in both.
    fireEvent.click(screen.getByTestId("ws-view-automatic"));
    expect(shown()).toEqual(["a", "b"]);
    expect(pressed()).toEqual(["automatic"]);
    // The view isn't one of the filters behind the funnel.
    expect(screen.getByTestId("ws-filter-toggle")).toHaveAttribute("data-filtering", "false");
    unmount();
    renderSidebar([mkWs("c")], new Set(), { automations: auto() });
    expect(pressed()).toEqual(["automatic"]);
    expect(screen.getByTestId("ws-view-empty")).toHaveTextContent("No pipeline runs on a schedule or on events");
  });

  it("carries the old Loaded chip over", () => {
    localStorage.setItem("ws-sidebar-loaded-only", "1");
    renderSidebar([mkWs("a"), mkWs("b")], new Set(["a"]));
    expect(screen.getByTestId("ws-view-loaded")).toHaveAttribute("aria-pressed", "true");
    expect(shown()).toEqual(["a"]);
  });

  it("marks a pipeline that runs on its own, and a paused one", () => {
    renderSidebar([mkWs("a", { mode: "pipeline" }), mkWs("b", { mode: "pipeline" }), mkWs("c", { mode: "pipeline" })], new Set(), {
      automations: new Map([["a", { workstreamId: "a", by: "schedule", paused: false }], ["b", { workstreamId: "b", by: "event", paused: true }]]),
    });
    expect(screen.getByTestId("ws-mode-a")).toHaveAccessibleName("Pipeline mode, runs on a schedule");
    expect(screen.getByTestId("ws-mode-b")).toHaveAccessibleName("Pipeline mode, runs on events (paused)");
    expect(screen.getByTestId("ws-mode-c")).toHaveAccessibleName("Pipeline mode");
    expect(screen.getByTestId("ws-automation-paused-b")).toBeInTheDocument();
    expect(screen.queryByTestId("ws-automation-paused-a")).not.toBeInTheDocument();
    expect(screen.getAllByTestId("ws-indicator-stopped").map((e) => e.title)).toEqual([
      "Not loaded; its pipeline still runs on its own", "Stopped (not loaded)", "Stopped (not loaded)",
    ]);
  });

  it("shows a pipeline at work with its own dot, loaded or not", () => {
    renderSidebar([mkWs("a"), mkWs("b")], new Set(), { pipelineRunningWsIds: new Set(["a"]) });
    expect(screen.getAllByTestId("ws-indicator-pipeline")).toHaveLength(1);
    expect(screen.getAllByTestId("ws-indicator-stopped")).toHaveLength(1);
  });

  it("says closing doesn't stop a pipeline that runs on its own or is at work, unless paused", () => {
    const names = ["auto", "busy", "paused", "plain"];
    renderSidebar(names.map((n) => mkWs(n)), new Set(names), {
      onCloseWorkstream: vi.fn(),
      pipelineRunningWsIds: new Set(["busy"]),
      automations: new Map([["auto", { workstreamId: "auto", by: "event", paused: false }], ["paused", { workstreamId: "paused", by: "event", paused: true }]]),
    });
    const labels = names.map((n) => {
      fireEvent.click(screen.getByTestId(`ws-actions-${n}`));
      const label = screen.getByText(/^Close \(/).textContent;
      fireEvent.click(screen.getByTestId(`ws-actions-${n}`));
      return label;
    });
    const keeps = "Close (its pipeline keeps running)";
    expect(labels).toEqual([keeps, keeps, "Close (stop processes)", "Close (stop processes)"]);
  });

  it("collapses the whole pane to a strip that brings it back and still shows unread", () => {
    const onToggleCollapsed = vi.fn();
    const onOpenInbox = vi.fn();
    const { unmount } = renderSidebar([mkWs("a")], new Set(), { onToggleCollapsed, onOpenInbox });
    fireEvent.click(screen.getByTestId("sidebar-collapse"));
    unmount();
    renderSidebar([mkWs("a")], new Set(), { collapsed: true, onToggleCollapsed, onOpenInbox, inboxUnread: 3 });
    expect(screen.queryByTestId("workstream-item")).not.toBeInTheDocument();
    expect(screen.queryByTestId("repo-manager-button")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Inbox, 3 unread" }));
    expect(onOpenInbox).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByTestId("sidebar-expand"));
    expect(onToggleCollapsed).toHaveBeenCalledTimes(2);
  });

  it("never shows an archived workstream", () => {
    renderSidebar([mkWs("a"), mkWs("b", { status: "archived" })], new Set());
    expect(screen.queryByText("b")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ws-view-loaded"));
    expect(screen.queryByText("b")).not.toBeInTheDocument();
  });

  /**
   * `create_failed` has no other signal in the UI, so a filter that hid it
   * would make a broken workstream silently vanish.
   */
  it("never hides a failed creation, even under the narrowest filter", () => {
    renderSidebar([mkWs("a"), mkWs("broken", { status: "create_failed" })], new Set());

    fireEvent.click(screen.getByTestId("ws-view-loaded"));
    expect(screen.getByText("broken")).toBeInTheDocument();
    expect(screen.queryByText("a")).not.toBeInTheDocument();
  });

  it("collapses the search and tags by default, remembers opening them, and flags a hidden filter", () => {
    const { unmount } = renderSidebar([mkWs("a"), mkWs("b")]);
    const toggle = screen.getByTestId("ws-filter-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByTestId("ws-search-input")).not.toBeInTheDocument();
    openFilters();
    expect(localStorage.getItem("ws-sidebar-filter-open")).toBe("1");
    unmount();

    renderSidebar([mkWs("a"), mkWs("b")]);
    fireEvent.change(screen.getByTestId("ws-search-input"), { target: { value: "a" } });
    openFilters();
    // Still filtering with the section closed: the rows stay narrowed and the toggle says so.
    expect(shown()).toEqual(["a"]);
    expect(screen.getByTestId("ws-filter-toggle")).toHaveAttribute("data-filtering", "true");
  });

  it("Alt+K opens the filter section and focuses the box, once a hidden pane is back", () => {
    const props = { projects: [], workstreams: [mkWs("a")], activeWsId: null, onSelectWorkstream: vi.fn(), onCreateProject: vi.fn(), onImportProject: vi.fn(), onCreateWorkstream: vi.fn(), onArchiveWorkstream: vi.fn(), onRenameWorkstream: vi.fn(), onUpdateProject: vi.fn(), onChangeStatus: vi.fn() };
    const { rerender } = render(<WorkstreamSidebar {...props} collapsed searchFocusToken={0} />);
    rerender(<WorkstreamSidebar {...props} searchFocusToken={1} />);
    expect(screen.getByTestId("ws-search-input")).toHaveFocus();
  });

  it("keeps a workstream whose worktree is being created visible", () => {
    renderSidebar([mkWs("a", { status: "creating" })], new Set());

    expect(screen.getByText("a")).toBeInTheDocument();
  });

  it("replaces the repo list with a single footer control", () => {
    renderSidebar([mkWs("a")], new Set(["a"]));

    const footer = screen.getByTestId("repo-manager-button");
    expect(footer).toHaveTextContent("1 repo");
    // The old always-visible repo list is gone from the sidebar body.
    expect(screen.queryByTestId("repo-manager-panel")).not.toBeInTheDocument();
  });

  it("opens the Repo Manager and closes it again", () => {
    renderSidebar([mkWs("a")], new Set(["a"]));

    fireEvent.click(screen.getByTestId("repo-manager-button"));
    expect(screen.getByTestId("repo-manager-panel")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("repo-manager-close"));
    expect(screen.queryByTestId("repo-manager-panel")).not.toBeInTheDocument();
  });

  it("counts repos with no active workstreams as dormant", () => {
    renderSidebar([mkWs("a", { project_id: null })], new Set(["a"]));

    expect(screen.getByTestId("repo-dormant-count")).toHaveTextContent("1 dormant");
  });

  it("excludes archived repos from the footer count and dormant badge", () => {
    renderSidebar([], new Set(), {
      projects: [
        mkProject("p1", "App"),
        mkProject("p2", "Old", { archived: true }),
      ],
    });

    expect(screen.getByTestId("repo-manager-button")).toHaveTextContent("1 repo");
    expect(screen.getByTestId("repo-dormant-count")).toHaveTextContent("1 dormant");
  });

  it("does not call a repo dormant when it has active work", () => {
    renderSidebar([mkWs("a", { project_id: "p1" })], new Set(["a"]));

    expect(screen.queryByTestId("repo-dormant-count")).not.toBeInTheDocument();
  });

  it("routes import and create through the manager", () => {
    const onImportProject = vi.fn();
    const onCreateProject = vi.fn();
    renderSidebar([mkWs("a")], new Set(["a"]), { onImportProject, onCreateProject });

    fireEvent.click(screen.getByTestId("repo-manager-button"));
    fireEvent.click(screen.getByTestId("repo-manager-import"));
    expect(onImportProject).toHaveBeenCalled();
    // Choosing an action dismisses the manager so the flow it opens is visible.
    expect(screen.queryByTestId("repo-manager-panel")).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId("repo-manager-button"));
    fireEvent.click(screen.getByTestId("repo-manager-create"));
    expect(onCreateProject).toHaveBeenCalled();
  });
});
