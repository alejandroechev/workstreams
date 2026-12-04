import { describe, it, expect } from "vitest";
import { buildPlanGraph, graphStatus, todoLinks } from "../plan-graph";
import type { SessionTodo, SessionTodoDep } from "../../backend/types";

const todo = (id: string, status = "pending", title = `${id} title`): SessionTodo => ({
  id, title, status, description: null, plan_id: "p",
});
const dep = (todo_id: string, depends_on: string): SessionTodoDep => ({ todo_id, depends_on });

describe("graphStatus", () => {
  it("keeps the four statuses and reads anything else as pending", () => {
    expect(["pending", "in_progress", "done", "blocked"].map(graphStatus)).toEqual(["pending", "in_progress", "done", "blocked"]);
    expect(graphStatus("archived")).toBe("pending");
    expect(graphStatus("")).toBe("pending");
  });
});

describe("buildPlanGraph", () => {
  it("makes a node per todo and an edge per dependency, from the dependency to the todo", () => {
    const graph = buildPlanGraph([todo("a", "done"), todo("b", "in_progress"), todo("c")], [dep("b", "a"), dep("c", "b")]);
    expect(graph.nodes).toEqual([
      { id: "a", title: "a title", status: "done" },
      { id: "b", title: "b title", status: "in_progress" },
      { id: "c", title: "c title", status: "pending" },
    ]);
    expect(graph.edges).toEqual([
      { id: "a->b", source: "a", target: "b", done: true },
      { id: "b->c", source: "b", target: "c", done: false },
    ]);
  });

  it("drops edges to todos outside the plan and duplicate edges", () => {
    const graph = buildPlanGraph([todo("a"), todo("b")], [dep("b", "a"), dep("b", "a"), dep("b", "elsewhere"), dep("x", "a")]);
    expect(graph.edges.map((e) => e.id)).toEqual(["a->b"]);
  });
});

describe("todoLinks", () => {
  it("lists what a todo depends on and what needs it, within the plan", () => {
    const todos = [todo("a"), todo("b"), todo("c"), todo("d")];
    const deps = [dep("b", "a"), dep("c", "b"), dep("d", "b"), dep("b", "gone")];
    expect(todoLinks("b", todos, deps)).toEqual({ dependsOn: ["a"], neededBy: ["c", "d"] });
    expect(todoLinks("a", todos, deps)).toEqual({ dependsOn: [], neededBy: ["b"] });
  });
});
