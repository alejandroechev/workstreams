/**
 * The plan graph of the Plan tile (ADR 050): a plan's todos as nodes and
 * their dependencies as edges, drawn by React Flow in `FeatureGraph`.
 */
import type { SessionTodo, SessionTodoDep } from "../backend/types";

export type GraphStatus = "pending" | "in_progress" | "done" | "blocked";

export interface PlanGraphNode {
  id: string;
  title: string;
  status: GraphStatus;
}

/** From the dependency (`source`) to the todo that needs it (`target`). */
export interface PlanGraphEdge {
  id: string;
  source: string;
  target: string;
  /** The dependency is done: the edge is highlighted. */
  done: boolean;
}

export interface PlanGraph {
  nodes: PlanGraphNode[];
  edges: PlanGraphEdge[];
}

export const STATUS_COLOR: Record<GraphStatus, string> = {
  pending: "#6c7086",
  in_progress: "#89b4fa",
  done: "#a6e3a1",
  blocked: "#f38ba8",
};

const STATUSES: GraphStatus[] = ["pending", "in_progress", "done", "blocked"];

export function graphStatus(status: string): GraphStatus {
  return (STATUSES as string[]).includes(status) ? (status as GraphStatus) : "pending";
}

export function buildPlanGraph(todos: SessionTodo[], deps: SessionTodoDep[]): PlanGraph {
  const byId = new Map(todos.map((t) => [t.id, t]));
  const nodes = todos.map((t) => ({ id: t.id, title: t.title, status: graphStatus(t.status) }));
  const seen = new Set<string>();
  const edges: PlanGraphEdge[] = [];
  for (const d of deps) {
    const source = byId.get(d.depends_on);
    if (!source || !byId.has(d.todo_id)) continue;
    const id = `${d.depends_on}->${d.todo_id}`;
    if (seen.has(id)) continue;
    seen.add(id);
    edges.push({ id, source: d.depends_on, target: d.todo_id, done: source.status === "done" });
  }
  return { nodes, edges };
}

/** What a todo depends on and what needs it, within the plan's todos. */
export function todoLinks(
  id: string,
  todos: SessionTodo[],
  deps: SessionTodoDep[],
): { dependsOn: string[]; neededBy: string[] } {
  const inPlan = new Set(todos.map((t) => t.id));
  const unique = (ids: string[]) => [...new Set(ids)].filter((x) => inPlan.has(x));
  return {
    dependsOn: unique(deps.filter((d) => d.todo_id === id).map((d) => d.depends_on)),
    neededBy: unique(deps.filter((d) => d.depends_on === id).map((d) => d.todo_id)),
  };
}
