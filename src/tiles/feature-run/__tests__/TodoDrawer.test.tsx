import { describe, it, expect, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { TodoDrawer } from "../TodoDrawer";
import type { SessionTodo } from "../../../backend/types";

afterEach(cleanup);

const todo: SessionTodo = { id: "queue-payload", title: "Queue payload", description: "Carry the quality in the queue.", status: "done", plan_id: "p" };
const commit = { hash: "abc1234567", short_hash: "abc1234", message: "feat: queue payload\n\nTodo: queue-payload", author: "Dev", date: "1 hour ago" };
const finding = { id: "f1", plan_id: "p", severity: "high", file: "src/queue.ts", line: 12, body: "queue-payload drops the quality", status: "open", todo_id: "queue-payload" };

function renderRun(over: Partial<Parameters<typeof TodoDrawer>[0]> = {}) {
  const props = {
    todo,
    links: { dependsOn: ["rust-quality-enum"], neededBy: ["agent-cmd", "backends"] },
    statusOf: (id: string) => (id === "rust-quality-enum" ? "done" : "pending"),
    history: [
      { todoId: "queue-payload", status: "pending", at: Date.UTC(2026, 11, 4, 10, 0) },
      { todoId: "queue-payload", status: "in_progress", at: Date.UTC(2026, 11, 4, 10, 5) },
      { todoId: "queue-payload", status: "done", at: Date.UTC(2026, 11, 4, 10, 20) },
    ],
    activity: [{ seq: 1, stage: "implement" as const, kind: "message" as const, text: "Writing the queue test.", tools: ["sql", "edit"], at: Date.UTC(2026, 11, 4, 10, 6) }],
    commits: [commit],
    findings: [finding],
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onOpenDiff: vi.fn(),
    ...over,
  };
  render(<TodoDrawer {...props} />);
  return props;
}

describe("TodoDrawer", () => {
  it("shows a run's todo: description, links, history, activity, commits and findings", () => {
    renderRun();
    const drawer = screen.getByTestId("todo-drawer");
    expect(within(drawer).getByRole("heading", { name: "Queue payload" })).toBeTruthy();
    expect(screen.getByTestId("drawer-status").textContent).toBe("done");
    expect(screen.getByTestId("drawer-description").textContent).toBe("Carry the quality in the queue.");
    expect(within(screen.getByTestId("drawer-depends-on")).getAllByRole("button").map((b) => b.textContent)).toEqual(["rust-quality-enum ✓"]);
    expect(within(screen.getByTestId("drawer-needed-by")).getAllByRole("button").map((b) => b.textContent)).toEqual(["agent-cmd", "backends"]);
    const history = screen.getAllByTestId("drawer-history-entry");
    expect(history.map((h) => h.getAttribute("data-status"))).toEqual(["pending", "in_progress", "done"]);
    expect(history[1].textContent).toMatch(/\d{2}:\d{2}.*in progress/);
    const activity = screen.getByTestId("drawer-activity");
    expect(activity.textContent).toContain("Writing the queue test.");
    expect(activity.textContent).toContain("2 tool calls");
    expect(screen.getByTestId("drawer-commit-abc1234").textContent).toContain("feat: queue payload");
    expect(screen.getByTestId("drawer-finding-f1").textContent).toContain("queue-payload drops the quality");
    expect(screen.getByTestId("drawer-finding-f1").textContent).toContain("src/queue.ts:12");
    expect(screen.queryByTestId("drawer-activity-note")).toBeNull();
  });

  it("selects a linked todo, opens a commit's diff and closes", () => {
    const props = renderRun();
    fireEvent.click(screen.getByTestId("drawer-link-rust-quality-enum"));
    expect(props.onSelect).toHaveBeenCalledWith("rust-quality-enum");
    fireEvent.click(screen.getByTestId("drawer-link-backends"));
    expect(props.onSelect).toHaveBeenCalledWith("backends");
    fireEvent.click(screen.getByTestId("drawer-commit-diff-abc1234"));
    expect(props.onOpenDiff).toHaveBeenCalledWith("abc1234567");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(props.onClose).toHaveBeenCalled();
  });

  it("for an interactive session shows what's there and says the activity log needs a run", () => {
    renderRun({ history: null, activity: null, findings: null });
    expect(screen.getByTestId("drawer-description")).toBeTruthy();
    expect(screen.getByTestId("drawer-depends-on")).toBeTruthy();
    expect(screen.getByTestId("drawer-status").textContent).toBe("done");
    expect(screen.getByTestId("drawer-commit-abc1234")).toBeTruthy();
    expect(screen.getByTestId("drawer-activity-note").textContent).toMatch(/needs a feature run/);
    expect(screen.queryByTestId("drawer-history")).toBeNull();
    expect(screen.queryByTestId("drawer-activity")).toBeNull();
    expect(screen.queryByTestId("drawer-findings")).toBeNull();
  });

  it("says when a section is empty", () => {
    renderRun({ todo: { ...todo, description: null }, links: { dependsOn: [], neededBy: [] }, history: [], activity: [], commits: [], findings: [] });
    expect(screen.getByTestId("drawer-description").textContent).toBe("No description.");
    expect(screen.getByTestId("drawer-depends-on").textContent).toContain("nothing");
    expect(screen.getByTestId("drawer-history").textContent).toContain("not seen yet");
    expect(screen.getByTestId("drawer-activity").textContent).toContain("none");
    expect(screen.getByTestId("drawer-commits").textContent).toContain("none");
    expect(screen.getByTestId("drawer-findings").textContent).toContain("none");
  });
});
