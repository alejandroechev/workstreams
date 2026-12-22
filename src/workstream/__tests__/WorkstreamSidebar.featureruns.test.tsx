import { describe, it, expect, vi } from "vitest";
import { render, cleanup } from "@testing-library/react";
import WorkstreamSidebar from "../WorkstreamSidebar";
import type { Workstream } from "../../domain/types";

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn().mockResolvedValue(() => {}),
}));

const now = new Date().toISOString();
const mk = (id: string, name: string): Workstream => ({
  id, name, description: null, directory: `/repos/${id}`, git_repo: null, git_branch: null, status: "active",
  project_id: null, workstream_type: "base_repo", worktree_branch: null, topic_id: "t", created_at: now, updated_at: now,
});

describe("WorkstreamSidebar feature runs (ADR 049)", () => {
  it("nests a run's child workstream under its origin, with the run's badge", () => {
    const { getAllByTestId, getByTestId } = render(
      <WorkstreamSidebar
        projects={[]}
        workstreams={[mk("child", "feature: demo-run"), mk("a", "workstreams"), mk("b", "other")]}
        activeWsId="a"
        featureRunBadges={new Map([["child", "running"], ["b", "needs you"]])}
        childOf={new Map([["child", "a"]])}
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
    const ids = getAllByTestId("workstream-item").map((el) => el.getAttribute("data-workstream-id"));
    expect(ids.indexOf("child")).toBe(ids.indexOf("a") + 1);
    expect(getAllByTestId("workstream-item").find((el) => el.getAttribute("data-workstream-id") === "child")!.getAttribute("data-parent-id")).toBe("a");
    expect(getByTestId("ws-run-badge-child").textContent).toBe("running");
    expect(getByTestId("ws-run-badge-b").textContent).toBe("needs you");
    cleanup();
  });
});
