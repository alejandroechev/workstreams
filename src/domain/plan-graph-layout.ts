/**
 * The automatic layout of the plan graph (ADR 050): dagre, left to right, so
 * dependencies sit left of the todos that need them. Kept apart from
 * `plan-graph.ts` so dagre only loads with the lazily loaded graph.
 */
import dagre from "@dagrejs/dagre";
import type { PlanGraph, PlanGraphNode } from "./plan-graph";

export const NODE_WIDTH = 190;
export const NODE_HEIGHT = 64;

export interface PositionedNode extends PlanGraphNode {
  /** Top-left corner, as React Flow places nodes. */
  position: { x: number; y: number };
}

export function layoutPlanGraph(graph: PlanGraph): PositionedNode[] {
  if (graph.nodes.length === 0) return [];
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "LR", nodesep: 20, ranksep: 50, marginx: 10, marginy: 10 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const node of graph.nodes) g.setNode(node.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  for (const edge of graph.edges) g.setEdge(edge.source, edge.target);
  dagre.layout(g);
  return graph.nodes.map((node) => {
    const { x, y } = g.node(node.id);
    return { ...node, position: { x: x - NODE_WIDTH / 2, y: y - NODE_HEIGHT / 2 } };
  });
}
