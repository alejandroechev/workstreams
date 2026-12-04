import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import FeatureGraph from "../FeatureGraph";
import type { SessionTodo, SessionTodoDep } from "../../../backend/types";

// React Flow measures the DOM; jsdom has no layout engine.
beforeAll(() => {
  class RO { observe() {} unobserve() {} disconnect() {} }
  (globalThis as unknown as { ResizeObserver: typeof RO }).ResizeObserver = RO;
  class Matrix { m22 = 1; constructor(_t?: string) {} }
  (globalThis as unknown as { DOMMatrixReadOnly: typeof Matrix }).DOMMatrixReadOnly = Matrix;
  Object.defineProperties(HTMLElement.prototype, {
    offsetWidth: { get() { return 800; }, configurable: true },
    offsetHeight: { get() { return 400; }, configurable: true },
  });
});
afterEach(cleanup);

const todo = (id: string, status: string): SessionTodo => ({ id, title: `${id} title`, status, description: null, plan_id: "p" });
const todos = [todo("a", "done"), todo("b", "in_progress"), todo("c", "pending"), todo("d", "blocked")];
const deps: SessionTodoDep[] = [{ todo_id: "b", depends_on: "a" }, { todo_id: "c", depends_on: "b" }];

describe("FeatureGraph", () => {
  it("draws a node per todo with its id, title and status", () => {
    render(<FeatureGraph todos={todos} deps={deps} />);
    for (const t of todos) {
      const node = screen.getByTestId(`graph-node-${t.id}`);
      expect(node.getAttribute("data-status")).toBe(t.status);
      expect(node.textContent).toContain(t.id);
      expect(node.textContent).toContain(`${t.id} title`);
    }
    expect(screen.getByTestId("graph-node-b").textContent).toContain("in progress");
    expect(screen.getByTestId("graph-node-b").querySelector(".plan-graph-pulse")).toBeTruthy();
    expect(screen.getByTestId("graph-done-count").textContent).toBe("1/4 done");
  });

  it("highlights the edges whose dependency is done", () => {
    render(<FeatureGraph todos={todos} deps={deps} />);
    expect(screen.getByTestId("rf__edge-a->b").getAttribute("class")).toContain("plan-graph-edge-done");
    expect(screen.getByTestId("rf__edge-b->c").getAttribute("class")).not.toContain("plan-graph-edge-done");
  });

  it("updates a node's status in place when the todos change", () => {
    const { rerender } = render(<FeatureGraph todos={todos} deps={deps} />);
    rerender(<FeatureGraph todos={[todos[0], todo("b", "done"), todos[2], todos[3]]} deps={deps} />);
    expect(screen.getByTestId("graph-node-b").getAttribute("data-status")).toBe("done");
    expect(screen.getByTestId("rf__edge-b->c").getAttribute("class")).toContain("plan-graph-edge-done");
  });

  it("selects a node on click and marks the selected one", () => {
    const onSelect = vi.fn();
    const { rerender } = render(<FeatureGraph todos={todos} deps={deps} onSelect={onSelect} />);
    fireEvent.click(screen.getByTestId("graph-node-c"));
    expect(onSelect).toHaveBeenCalledWith("c");
    rerender(<FeatureGraph todos={todos} deps={deps} onSelect={onSelect} selected="c" />);
    expect(screen.getByTestId("graph-node-c").getAttribute("data-selected")).toBe("true");
    expect(screen.getByTestId("graph-node-a").getAttribute("data-selected")).toBe("false");
  });

  it("has zoom and fit-to-view controls and shows its hint", async () => {
    render(<FeatureGraph todos={todos} deps={deps} hint="Live from the run" />);
    expect(screen.getByText("Live from the run")).toBeTruthy();
    for (const id of ["graph-fit", "graph-zoom-in", "graph-zoom-out"]) {
      await act(async () => { fireEvent.click(screen.getByTestId(id)); });
    }
  });

  it("says so when the plan has no todos", () => {
    render(<FeatureGraph todos={[]} deps={[]} />);
    expect(screen.getByTestId("plan-graph").textContent).toContain("No todos yet");
  });
});
