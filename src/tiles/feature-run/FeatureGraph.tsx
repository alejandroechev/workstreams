/**
 * The Plan tile's Graph tab (ADR 050): a plan's todos and their dependencies
 * as a React Flow graph with an automatic (dagre) layout, pan, zoom and a
 * fit-to-view control. Loaded lazily by the Plan tile, so React Flow and
 * dagre only load when the graph is shown.
 */
import { memo, useEffect, useMemo } from "react";
import {
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { MinusIcon, PlusIcon, ViewfinderCircleIcon } from "@heroicons/react/24/outline";
import type { SessionTodo, SessionTodoDep } from "../../backend/types";
import { buildPlanGraph, type GraphStatus } from "../../domain/plan-graph";
import { NODE_HEIGHT, NODE_WIDTH, layoutPlanGraph } from "../../domain/plan-graph-layout";

interface Props {
  todos: SessionTodo[];
  deps: SessionTodoDep[];
  selected?: string | null;
  onSelect?: (id: string) => void;
  /** Where the graph's data comes from, shown in the toolbar. */
  hint?: string;
}

type TodoNodeData = { id: string; title: string; status: GraphStatus; selected: boolean };

const STATUS_LABEL: Record<GraphStatus, string> = {
  pending: "pending",
  in_progress: "in progress",
  done: "done",
  blocked: "blocked",
};

export const STATUS_COLOR: Record<GraphStatus, string> = {
  pending: "#6c7086",
  in_progress: "#89b4fa",
  done: "#a6e3a1",
  blocked: "#f38ba8",
};

const DONE_EDGE = "#a6e3a1";
const EDGE = "#585b70";

const TodoNode = memo(function TodoNode({ data }: NodeProps<Node<TodoNodeData>>) {
  const color = STATUS_COLOR[data.status];
  return (
    <div
      data-testid={`graph-node-${data.id}`}
      data-status={data.status}
      data-selected={data.selected ? "true" : "false"}
      className={`plan-graph-node plan-graph-node-${data.status}`}
      style={{
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
        boxSizing: "border-box",
        padding: "6px 9px",
        borderRadius: 6,
        background: data.status === "in_progress" ? "#89b4fa18" : "#1e1e2e",
        border: `1px solid ${data.status === "pending" ? "#45475a" : `${color}aa`}`,
        boxShadow: data.selected ? "0 0 0 2px #f5c2e7" : undefined,
        color: "#cdd6f4",
        fontSize: 12,
        cursor: "pointer",
        overflow: "hidden",
        transition: "border-color .3s, background .3s",
      }}
    >
      <Handle type="target" position={Position.Left} style={{ opacity: 0 }} isConnectable={false} />
      <div style={{ fontSize: 10, color: "#7f849c", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{data.id}</div>
      <div style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{data.title}</div>
      <div style={{ fontSize: 10, marginTop: 2, color, display: "flex", alignItems: "center", gap: 4 }}>
        {data.status === "in_progress" && <span className="plan-graph-pulse" />}
        {STATUS_LABEL[data.status]}
      </div>
      <Handle type="source" position={Position.Right} style={{ opacity: 0 }} isConnectable={false} />
    </div>
  );
});

const nodeTypes = { todo: TodoNode };

const CSS = `
.plan-graph-pulse { width: 7px; height: 7px; border-radius: 50%; background: #89b4fa; display: inline-block; animation: plan-graph-pulse 1.2s ease-in-out infinite; }
@keyframes plan-graph-pulse { 50% { opacity: .25; } }
.plan-graph .react-flow__node { padding: 0; border: none; background: transparent; }
.plan-graph-edge-done .react-flow__edge-path { stroke: ${DONE_EDGE}; }
`;

function Graph({ todos, deps, selected, onSelect }: Props) {
  const graph = useMemo(() => buildPlanGraph(todos, deps), [todos, deps]);
  // Re-layout only when the shape changes, so a status change doesn't move nodes.
  const shape = `${graph.nodes.map((n) => n.id).join(",")}|${graph.edges.map((e) => e.id).join(",")}`;
  const positions = useMemo(
    () => new Map(layoutPlanGraph(graph).map((n) => [n.id, n.position])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [shape],
  );
  const nodes: Node<TodoNodeData>[] = useMemo(() => graph.nodes.map((n) => ({
    id: n.id,
    type: "todo",
    position: positions.get(n.id) ?? { x: 0, y: 0 },
    data: { ...n, selected: n.id === selected },
    width: NODE_WIDTH,
    height: NODE_HEIGHT,
    handles: [
      { type: "target" as const, position: Position.Left, x: 0, y: NODE_HEIGHT / 2, width: 1, height: 1 },
      { type: "source" as const, position: Position.Right, x: NODE_WIDTH - 1, y: NODE_HEIGHT / 2, width: 1, height: 1 },
    ],
    draggable: false,
    connectable: false,
  })), [graph, positions, selected]);
  const edges: Edge[] = useMemo(() => graph.edges.map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
    className: e.done ? "plan-graph-edge plan-graph-edge-done" : "plan-graph-edge",
    style: { stroke: e.done ? DONE_EDGE : EDGE, strokeWidth: e.done ? 2 : 1.5 },
    markerEnd: { type: MarkerType.ArrowClosed, color: e.done ? DONE_EDGE : EDGE },
    focusable: false,
  })), [graph]);

  const flow = useReactFlow();
  // A new shape (todos added) fits again.
  useEffect(() => {
    const handle = setTimeout(() => void flow.fitView({ padding: 0.15 }), 0);
    return () => clearTimeout(handle);
  }, [flow, shape]);

  const done = graph.nodes.filter((n) => n.status === "done").length;
  return (
    <>
      <div style={{ position: "absolute", top: 6, right: 8, zIndex: 5, display: "flex", alignItems: "center", gap: 4 }}>
        <span data-testid="graph-done-count" style={{ fontSize: 11, color: "#7f849c", marginRight: 6 }}>{done}/{graph.nodes.length} done</span>
        <ToolButton testId="graph-fit" title="Fit to view" onClick={() => void flow.fitView({ padding: 0.15, duration: 200 })}><ViewfinderCircleIcon style={{ width: 14, height: 14 }} /></ToolButton>
        <ToolButton testId="graph-zoom-out" title="Zoom out" onClick={() => void flow.zoomOut({ duration: 150 })}><MinusIcon style={{ width: 14, height: 14 }} /></ToolButton>
        <ToolButton testId="graph-zoom-in" title="Zoom in" onClick={() => void flow.zoomIn({ duration: 150 })}><PlusIcon style={{ width: 14, height: 14 }} /></ToolButton>
      </div>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodeClick={(_, node) => onSelect?.(node.id)}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        fitView
        fitViewOptions={{ padding: 0.15 }}
        minZoom={0.2}
        maxZoom={2.5}
        proOptions={{ hideAttribution: true }}
        colorMode="dark"
        style={{ background: "transparent" }}
      />
    </>
  );
}

function ToolButton({ testId, title, onClick, children }: { testId: string; title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      data-testid={testId}
      title={title}
      aria-label={title}
      onClick={onClick}
      style={{ background: "#313244", border: "1px solid #45475a", color: "#cdd6f4", borderRadius: 4, padding: "2px 5px", cursor: "pointer", display: "flex" }}
    >
      {children}
    </button>
  );
}

export default function FeatureGraph(props: Props) {
  return (
    <div data-testid="plan-graph" className="plan-graph" style={{ position: "relative", flex: 1, height: "100%", minWidth: 0, display: "flex", flexDirection: "column" }}>
      <style>{CSS}</style>
      {props.hint && (
        <div style={{ padding: "6px 12px", fontSize: 11, color: "#6c7086", borderBottom: "1px solid #2a2a2a", paddingRight: 200 }}>{props.hint}</div>
      )}
      {props.todos.length === 0 ? (
        <div style={{ padding: 12, opacity: 0.6, fontSize: 12 }}>No todos yet.</div>
      ) : (
        <div style={{ position: "relative", flex: 1, minHeight: 0 }}>
          <ReactFlowProvider>
            <Graph {...props} />
          </ReactFlowProvider>
        </div>
      )}
    </div>
  );
}
