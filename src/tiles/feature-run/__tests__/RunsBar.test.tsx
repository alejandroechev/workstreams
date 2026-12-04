import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { RunsBar } from "../RunsBar";
import { defaultConfig } from "../../../domain/feature-runs";
import { newEngine, type FeatureRun } from "../../../domain/feature-run-engine";

afterEach(cleanup);

const run = (name: string, child: string | null, status: FeatureRun["status"]): FeatureRun => ({
  id: `id-${name}`, name, originWorkstreamId: "w1", childWorkstreamId: child, planTileId: null, where: child ? "new_worktree" : "folder",
  directory: "/x", branch: null, baseBranch: null, baseCommit: null, sessionId: "S", config: { ...defaultConfig(), idea: "x", name }, engine: newEngine(), status,
  createdAt: 0, updatedAt: 0,
});

describe("the Plan tile's runs bar", () => {
  it("links new-worktree runs to their workstream with a badge (AT-3)", () => {
    const onOpen = vi.fn();
    const onNew = vi.fn();
    render(<RunsBar runs={[run("demo-run", "w2", "running")]} shown={null} onShow={vi.fn()} onOpenWorkstream={onOpen} onNewRun={onNew} />);
    expect(screen.getByTestId("feature-run-item-demo-run").textContent).toContain("running");
    fireEvent.click(screen.getByTestId("feature-run-link-demo-run"));
    expect(onOpen).toHaveBeenCalledWith("w2");
    expect(screen.queryByTestId("feature-run-switcher")).toBeNull();
    fireEvent.click(screen.getByTestId("new-feature-run"));
    expect(onNew).toHaveBeenCalled();
  });

  it("switches between the session's features and in-place runs (AT-4)", () => {
    const onShow = vi.fn();
    render(<RunsBar runs={[run("here", null, "waiting")]} shown="id-here" onShow={onShow} onOpenWorkstream={vi.fn()} onNewRun={vi.fn()} />);
    expect(screen.getByTestId("feature-run-switch-here").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("feature-run-switch-here").textContent).toContain("needs you");
    fireEvent.click(screen.getByTestId("feature-run-switch-session"));
    expect(onShow).toHaveBeenCalledWith(null);
    fireEvent.click(screen.getByTestId("feature-run-switch-here"));
    expect(onShow).toHaveBeenCalledWith("id-here");
  });
});
