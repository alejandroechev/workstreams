import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { RunOverview } from "../RunOverview";
import { defaultConfig } from "../../../domain/feature-runs";
import { newEngine, type FeatureRun } from "../../../domain/feature-run-engine";

afterEach(cleanup);

const run: FeatureRun = {
  id: "r1", name: "demo-run", originWorkstreamId: "w1", childWorkstreamId: "w2", planTileId: "t", where: "new_worktree",
  directory: "/wt/demo", branch: "feature/demo-run", baseBranch: "master", baseCommit: null, sessionId: "S1",
  config: { ...defaultConfig(), idea: "Add a CONTRIBUTING.md", name: "demo-run", events: [{ id: "draft-pr", when: "after:plan", text: "Draft PR." }] },
  engine: { ...newEngine(), stages: { ...newEngine().stages, review: "done" } }, status: "done", createdAt: 0, updatedAt: 0,
};

describe("the run overview", () => {
  it("shows the idea, where, model, session, progress, gates and event prompts (AT-20)", () => {
    render(<RunOverview run={run} progress={{ todosDone: 3, todosTotal: 9, acceptancePass: 7, acceptanceFail: 1, acceptanceTotal: 8, commits: 5 }} />);
    expect(screen.getByTestId("run-field-idea").textContent).toBe("Add a CONTRIBUTING.md");
    expect(screen.getByTestId("run-field-code").textContent).toContain("feature/demo-run");
    expect(screen.getByTestId("run-field-model").textContent).toBe("Project default");
    expect(screen.getByTestId("run-field-session").textContent).toContain("S1");
    expect(screen.getByTestId("run-field-todos").textContent).toBe("3/9");
    expect(screen.getByTestId("run-field-review").textContent).toBe("passed");
    expect(screen.getByTestId("run-field-acceptance").textContent).toBe("7 pass · 1 fail · 8 tests");
    expect(screen.getByTestId("run-field-commits").textContent).toBe("5");
    expect(screen.getByTestId("run-field-before-ship").textContent).toBe("waits for you");
    expect(screen.getByTestId("run-overview-event-prompts").textContent).toContain("draft-pr");
  });

  it("shows dashes before there is progress", () => {
    render(<RunOverview run={{ ...run, config: { ...run.config, events: [] }, engine: newEngine() }} progress={{ todosDone: 0, todosTotal: 0, acceptancePass: 0, acceptanceFail: 0, acceptanceTotal: 0, commits: 0 }} />);
    expect(screen.getByTestId("run-field-todos").textContent).toBe("—");
    expect(screen.getByTestId("run-field-review").textContent).toBe("—");
    expect(screen.getByText("None.")).toBeTruthy();
  });
});
