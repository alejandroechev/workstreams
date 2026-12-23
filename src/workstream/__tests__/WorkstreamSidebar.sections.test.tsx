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

  it("the Loaded chip shows loaded workstreams only, and remembers it", () => {
    renderSidebar([mkWs("a"), mkWs("b")], new Set(["a"]));
    expect(screen.queryByTestId("ws-list-filter")).not.toBeInTheDocument();
    const chip = screen.getByTestId("ws-filter-loaded");
    expect(chip).toHaveAttribute("aria-pressed", "false");

    fireEvent.click(chip);
    expect(chip).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("a")).toBeInTheDocument();
    expect(screen.queryByText("b")).not.toBeInTheDocument();
    expect(localStorage.getItem("ws-sidebar-loaded-only")).toBe("1");

    fireEvent.click(chip);
    expect(screen.getByText("b")).toBeInTheDocument();
  });

  it("carries the old Loaded stop over to the chip", () => {
    localStorage.setItem("ws-sidebar-list-filter", "loaded");
    renderSidebar([mkWs("a"), mkWs("b")], new Set(["a"]));
    expect(screen.getByTestId("ws-filter-loaded")).toHaveAttribute("aria-pressed", "true");
    localStorage.clear();
  });

  it("never shows an archived workstream", () => {
    renderSidebar([mkWs("a"), mkWs("b", { status: "archived" })], new Set());
    expect(screen.queryByText("b")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ws-filter-loaded"));
    expect(screen.queryByText("b")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ws-filter-loaded"));
  });

  /**
   * `create_failed` has no other signal in the UI, so a filter that hid it
   * would make a broken workstream silently vanish.
   */
  it("never hides a failed creation, even under the narrowest filter", () => {
    renderSidebar([mkWs("a"), mkWs("broken", { status: "create_failed" })], new Set());

    fireEvent.click(screen.getByTestId("ws-filter-loaded"));
    expect(screen.getByText("broken")).toBeInTheDocument();
    expect(screen.queryByText("a")).not.toBeInTheDocument();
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
