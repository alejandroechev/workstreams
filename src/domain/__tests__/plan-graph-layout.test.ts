import { describe, it, expect } from "vitest";
import { buildPlanGraph } from "../plan-graph";
import { layoutPlanGraph } from "../plan-graph-layout";
import type { SessionTodo, SessionTodoDep } from "../../backend/types";

const todo = (id: string): SessionTodo => ({ id, title: id, status: "pending", description: null, plan_id: "p" });
const dep = (todo_id: string, depends_on: string): SessionTodoDep => ({ todo_id, depends_on });

describe("layoutPlanGraph", () => {
  it("places dependencies left of the todos that need them, and siblings apart", () => {
    const graph = buildPlanGraph([todo("a"), todo("b"), todo("c")], [dep("b", "a"), dep("c", "a")]);
    const laid = layoutPlanGraph(graph);
    const pos = Object.fromEntries(laid.map((n) => [n.id, n.position]));
    expect(pos.a.x).toBeLessThan(pos.b.x);
    expect(pos.b.x).toBe(pos.c.x);
    expect(pos.b.y).not.toBe(pos.c.y);
    expect(laid.map((n) => n.id)).toEqual(["a", "b", "c"]);
  });

  it("lays out an empty graph as nothing", () => {
    expect(layoutPlanGraph({ nodes: [], edges: [] })).toEqual([]);
  });
});
