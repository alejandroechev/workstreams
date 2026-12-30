import "@testing-library/jest-dom/vitest";
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, fireEvent, cleanup, screen, within } from "@testing-library/react";
import WorkstreamSidebar from "../WorkstreamSidebar";
import type { Topic } from "../../domain/topics";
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
  name: "App",
  directory: "/repos/app",
  git_remote: null,
  color: "#89b4fa",
  copilot_command: null,
  created_at: now,
  updated_at: now,
};

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe("archive cleanup in the unified list", () => {
  /**
   * Regression: merging the archived section into the main list dropped the
   * removal warning and its Retry, leaving a failed worktree deletion with no
   * visible signal and no recovery.
   */
  it("shows a failed worktree removal and offers a retry", () => {
    const onRetryRemove = vi.fn();
    render(
      <WorkstreamSidebar
        projects={[project]}
        workstreams={[mkWs("a", { status: "archived" })]}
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
        onRetryRemove={onRetryRemove}
        provisioning={
          new Map([["a", { op: "archive", phase: "remove-failed", warning: "git said no" }]]) as never
        }
      />,
    );

    // Archived rows are hidden, but not one whose worktree removal failed.
    expect(screen.getByTestId("ws-remove-warning-a")).toHaveTextContent("git said no");
    fireEvent.click(screen.getByTestId("ws-retry-remove-a"));
    expect(onRetryRemove).toHaveBeenCalledWith("a");
  });

  it("shows cleanup progress while a worktree is being removed", () => {
    render(
      <WorkstreamSidebar
        projects={[project]}
        workstreams={[mkWs("a", { status: "archiving" })]}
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
      />,
    );

    expect(screen.getByTestId("ws-archiving-a")).toBeInTheDocument();
  });
});

describe("topics in the sidebar", () => {
  const topic = (id: string, name: string, over: Partial<Topic> = {}): Topic => ({
    id, name, status: "active", default_project_id: null, tag_ids: [], project_ids: [], links: [], log_count: 0, ...over,
  });
  const tags = [{ id: "g1", name: "Tools" }, { id: "g2", name: "Personal" }];
  const madrid = topic("m", "Madrid", { tag_ids: ["g2"] });
  const clock = topic("c", "Clock", { tag_ids: ["g1", "g2"] });
  const list = [mkWs("Flights", { topic_id: "m" }), mkWs("Airbnb", { topic_id: "m" }), mkWs("Clock", { topic_id: "c" })];
  const show = (over: Partial<React.ComponentProps<typeof WorkstreamSidebar>> = {}) => {
    const handlers = { onSelectWorkstream: vi.fn(), onMoveWorkstream: vi.fn(), onOpenTopic: vi.fn(), onMoveToTopic: vi.fn(), onBranchOff: vi.fn(), onFinishWorkstream: vi.fn(), onCreateWorkstream: vi.fn() };
    render(
      <WorkstreamSidebar
        projects={[]} workstreams={list} topics={[madrid, clock]} tags={tags} loadedWsIds={new Set()} activeWsId={null}
        onCreateProject={vi.fn()} onImportProject={vi.fn()} onArchiveWorkstream={vi.fn()}
        onRenameWorkstream={vi.fn()} onUpdateProject={vi.fn()} onChangeStatus={vi.fn()} {...handlers} {...over}
      />,
    );
    return handlers;
  };
  const names = () => screen.queryAllByTestId("workstream-item").map((e) => e.getAttribute("data-workstream-id"));
  afterEach(() => localStorage.clear());

  it("shows every topic's header, a topic with one workstream too, and each expands and collapses", () => {
    const { onSelectWorkstream } = show();
    fireEvent.click(within(screen.getByTestId("ws-topic-c")).getByTestId("workstream-item"));
    expect(onSelectWorkstream).toHaveBeenCalledWith("Clock");
    expect(screen.getByTestId("ws-topic-toggle-c")).toHaveAttribute("aria-expanded", "true");
    expect(names()).toEqual(["Clock", "Airbnb", "Flights"]);
    fireEvent.click(screen.getByTestId("ws-topic-toggle-m"));
    expect(names()).toEqual(["Clock"]);
    fireEvent.click(screen.getByTestId("ws-topic-toggle-c"));
    expect(names()).toEqual([]);
    expect(localStorage.getItem("ws-sidebar-collapsed-sections")).toContain('"m":true');
  });

  it("shows a one-off's topic name as its header and the workstream's own name under it", () => {
    show({ topics: [topic("c", "Time tools")], workstreams: [list[2]] });
    expect(within(screen.getByTestId("ws-topic-toggle-c")).getByText("Time tools")).toBeInTheDocument();
    expect(within(screen.getByTestId("workstream-item")).getByText("Clock")).toBeInTheDocument();
  });

  it("shows a workstream whose topic isn't loaded as a bare row, with no header", () => {
    show({ topics: [], workstreams: [list[2]] });
    expect(names()).toEqual(["Clock"]);
    expect(screen.queryAllByTestId("topic-item")).toHaveLength(0);
  });

  it("filters by tag, listing a topic with two tags once, and never says lane", () => {
    show();
    fireEvent.click(screen.getByTestId("ws-filter-toggle"));
    fireEvent.click(screen.getByTestId("ws-tag-filter-g1"));
    expect(names()).toEqual(["Clock"]);
    expect(screen.getByTestId("ws-tag-filter-g1")).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByTestId("ws-tag-filter-all"));
    expect(names()).toHaveLength(3);
    expect(document.body.textContent).not.toMatch(/lane/i);
  });

  it("forgets a filter whose tag is gone", () => {
    localStorage.setItem("ws-sidebar-tag", "deleted");
    show();
    expect(names()).toHaveLength(3);
  });

  it("moves a workstream by dropping it on another topic, not on its own", () => {
    const { onMoveWorkstream } = show();
    const flights = screen.getByText("Flights").closest("[data-testid=workstream-item]")!;
    const data = { setData: vi.fn(), effectAllowed: "" };
    fireEvent.dragStart(flights, { dataTransfer: data });
    fireEvent.drop(screen.getByTestId("ws-topic-m"), { dataTransfer: data });
    expect(onMoveWorkstream).not.toHaveBeenCalled();
    fireEvent.dragStart(flights, { dataTransfer: data });
    fireEvent.dragOver(screen.getByTestId("ws-topic-c"), { dataTransfer: data });
    fireEvent.drop(screen.getByTestId("ws-topic-c"), { dataTransfer: data });
    expect(onMoveWorkstream).toHaveBeenCalledWith("Flights", "c");
  });

  it("offers starting, moving, finishing and the topic page from a workstream's menu", () => {
    const handlers = show({ workstreams: [...list, mkWs("Old", { topic_id: "c", status: "archived" })] });
    const pick = (action: string) => {
      fireEvent.click(screen.getByTestId("ws-actions-Clock"));
      fireEvent.click(screen.getByTestId(action));
    };
    pick("action-branch-off");
    expect(handlers.onBranchOff).toHaveBeenCalledWith("Clock");
    pick("action-move-topic");
    expect(handlers.onMoveToTopic).toHaveBeenCalledWith("Clock");
    pick("action-finish");
    expect(handlers.onFinishWorkstream).toHaveBeenCalledWith("Clock");
    pick("action-open-topic");
    expect(handlers.onOpenTopic).toHaveBeenLastCalledWith("c");
    fireEvent.click(screen.getByTestId("ws-topic-archived-c"));
    expect(handlers.onOpenTopic).toHaveBeenLastCalledWith("c", true);
  });

  it("keeps an active topic with no workstreams left, and opens its page; an archived topic isn't listed", () => {
    const { onOpenTopic } = show({
      topics: [topic("m", "Madrid", { log_count: 1 }), topic("o", "Old", { status: "archived", log_count: 3 })],
      workstreams: [mkWs("Gone", { topic_id: "o", status: "archived" })],
    });
    expect(screen.queryByTestId("ws-topic-o")).not.toBeInTheDocument();
    expect(screen.queryByText("Gone")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ws-topic-toggle-m"));
    expect(onOpenTopic).toHaveBeenCalledWith("m");
  });

  it("shows on a collapsed topic that one of its agents is waiting", () => {
    show({ activity: { working: new Set(), background: new Set(), finished: new Set(["Flights"]) } });
    fireEvent.click(screen.getByTestId("ws-topic-toggle-m"));
    expect(within(screen.getByTestId("ws-topic-m")).getByTestId("ws-indicator-bell")).toBeInTheDocument();
  });

  it("shows a background agent at work, on its row and on its collapsed topic", () => {
    show({ activity: { working: new Set(), background: new Set(["Flights"]), finished: new Set() } });
    const madrid = within(screen.getByTestId("ws-topic-m"));
    expect(madrid.getByTestId("ws-indicator-background")).toHaveAttribute("title", "Background agent running");
    expect(madrid.queryByTestId("ws-indicator-working")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ws-topic-toggle-m"));
    expect(madrid.getByTestId("ws-indicator-background")).toBeInTheDocument();
  });

  it("starts a workstream in a topic from its header, without folding it", () => {
    const { onCreateWorkstream } = show();
    fireEvent.click(screen.getByTestId("ws-topic-new-m"));
    expect(onCreateWorkstream).toHaveBeenLastCalledWith("m");
    expect(screen.getByText("Flights")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("new-workstream-button"));
    expect(onCreateWorkstream).toHaveBeenLastCalledWith();
  });
});
