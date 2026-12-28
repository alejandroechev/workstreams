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

const project: Project = {
  id: "p1",
  name: "waimea",
  directory: "/repos/waimea",
  git_remote: null,
  color: "#89b4fa",
  copilot_command: null,
  created_at: now,
  updated_at: now,
};


function renderSidebar(
  workstreams: Workstream[],
  over: Partial<React.ComponentProps<typeof WorkstreamSidebar>> = {},
) {
  render(
    <WorkstreamSidebar
      projects={[project]}
      workstreams={workstreams}
      loadedWsIds={new Set()}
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
  // The filter section starts collapsed.
  fireEvent.click(screen.getByTestId("ws-filter-toggle"));
}

function type(text: string) {
  fireEvent.change(screen.getByTestId("ws-search-input"), { target: { value: text } });
}

function visibleNames(): string[] {
  return screen
    .queryAllByTestId("workstream-item")
    .map((node) => node.getAttribute("data-workstream-id") ?? "");
}

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("workstream list search", () => {
  it("shows everything when the box is empty", () => {
    renderSidebar([mkWs("media store"), mkWs("encoder")]);
    expect(visibleNames().sort()).toEqual(["encoder", "media store"]);
  });

  it("narrows to the rows whose name matches", () => {
    renderSidebar([mkWs("media store"), mkWs("encoder")]);
    type("media");
    expect(visibleNames()).toEqual(["media store"]);
  });

  it("ignores case", () => {
    renderSidebar([mkWs("Media Store"), mkWs("encoder")]);
    type("MEDIA");
    expect(visibleNames()).toEqual(["Media Store"]);
  });

  it("matches on the repo name as well as the workstream name", () => {
    renderSidebar([mkWs("fix encoder", { project_id: "p1" }), mkWs("unrelated")]);
    type("waimea");
    expect(visibleNames()).toEqual(["fix encoder"]);
  });

  it("clears on Escape", () => {
    renderSidebar([mkWs("media store"), mkWs("encoder")]);
    type("media");
    expect(visibleNames()).toEqual(["media store"]);
    fireEvent.keyDown(screen.getByTestId("ws-search-input"), { key: "Escape" });
    expect(visibleNames().sort()).toEqual(["encoder", "media store"]);
  });

  /**
   * The row that must never vanish. `create_failed` has no other signal in the
   * UI, so a search that hides it hides the only evidence something is broken.
   */
  it("keeps a failed creation visible even when it does not match", () => {
    renderSidebar([
      mkWs("media store"),
      mkWs("broken one", { status: "create_failed" }),
    ]);
    type("media");
    expect(visibleNames().sort()).toEqual(["broken one", "media store"]);
  });

  it("does not extend that courtesy to a workstream merely being created", () => {
    renderSidebar([
      mkWs("media store"),
      mkWs("pending one", { status: "creating" }),
    ]);
    type("media");
    expect(visibleNames()).toEqual(["media store"]);
  });
});

describe("workstream list search across filter stops", () => {
  /**
   * The search looks broken otherwise: you are on Loaded, you type the name of
   * something archived, and the list empties with no clue that changing the
   * stop would find it.
   */
  it("says so when the only matches aren't loaded, and never counts archived ones", () => {
    renderSidebar([
      mkWs("media store"),
      mkWs("media archive", { status: "archived" }),
      mkWs("encoder"),
    ]);
    fireEvent.click(screen.getByTestId("ws-filter-loaded"));
    type("media");
    expect(visibleNames()).toEqual([]);
    expect(screen.getByTestId("ws-search-elsewhere")).toHaveTextContent("1 not loaded");
    fireEvent.click(screen.getByTestId("ws-filter-loaded"));
  });

  it("stays quiet when nothing matches anywhere", () => {
    renderSidebar([mkWs("encoder")]);
    type("zzz");
    expect(screen.queryByTestId("ws-search-elsewhere")).not.toBeInTheDocument();
  });

  it("stays quiet when the matches are on screen", () => {
    renderSidebar([mkWs("media store"), mkWs("encoder")]);
    type("media");
    expect(screen.queryByTestId("ws-search-elsewhere")).not.toBeInTheDocument();
  });
});

/**
 * The hidden-count badge means "the stop you picked is holding rows back".
 * Folding the text query into it made every lane sprout a "2 hidden" badge
 * mid-search, announcing that a search hides non-matches.
 */
