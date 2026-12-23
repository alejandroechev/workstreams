import { describe, it, expect, vi, afterEach } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { TodoDrawer } from "../TodoDrawer";
import type { SessionTodo } from "../../../backend/types";

afterEach(cleanup);

const todo: SessionTodo = { id: "queue-payload", title: "Queue payload", description: "Carry the quality in the queue.", status: "done", plan_id: "p" };
const commit = { hash: "abc1234567", short_hash: "abc1234", message: "feat: queue payload\n\nTodo: queue-payload", author: "Dev", date: "1 hour ago" };

function renderDrawer(over: Partial<Parameters<typeof TodoDrawer>[0]> = {}) {
  const props = {
    todo,
    links: { dependsOn: ["rust-quality-enum"], neededBy: ["agent-cmd", "backends"] },
    statusOf: (id: string) => (id === "rust-quality-enum" ? "done" : "pending"),
    commits: [commit],
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onOpenDiff: vi.fn(),
    ...over,
  };
  render(<TodoDrawer {...props} />);
  return props;
}

describe("TodoDrawer", () => {
  it("shows a todo's description, links and commits", () => {
    renderDrawer();
    const drawer = screen.getByTestId("todo-drawer");
    expect(within(drawer).getByRole("heading", { name: "Queue payload" })).toBeTruthy();
    expect(screen.getByTestId("drawer-status").textContent).toBe("done");
    expect(screen.getByTestId("drawer-description").textContent).toBe("Carry the quality in the queue.");
    expect(within(screen.getByTestId("drawer-depends-on")).getAllByRole("button").map((b) => b.textContent)).toEqual(["rust-quality-enum ✓"]);
    expect(within(screen.getByTestId("drawer-needed-by")).getAllByRole("button").map((b) => b.textContent)).toEqual(["agent-cmd", "backends"]);
    expect(screen.getByTestId("drawer-commit-abc1234").textContent).toContain("feat: queue payload");
  });

  it("selects a linked todo, opens a commit's diff and closes", () => {
    const props = renderDrawer();
    fireEvent.click(screen.getByTestId("drawer-link-rust-quality-enum"));
    expect(props.onSelect).toHaveBeenCalledWith("rust-quality-enum");
    fireEvent.click(screen.getByTestId("drawer-link-backends"));
    expect(props.onSelect).toHaveBeenCalledWith("backends");
    fireEvent.click(screen.getByTestId("drawer-commit-diff-abc1234"));
    expect(props.onOpenDiff).toHaveBeenCalledWith("abc1234567");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(props.onClose).toHaveBeenCalled();
  });

  it("says when a section is empty", () => {
    renderDrawer({ todo: { ...todo, description: null }, links: { dependsOn: [], neededBy: [] }, commits: [] });
    expect(screen.getByTestId("drawer-description").textContent).toBe("No description.");
    expect(screen.getByTestId("drawer-depends-on").textContent).toContain("nothing");
    expect(screen.getByTestId("drawer-commits").textContent).toContain("none");
  });
});
