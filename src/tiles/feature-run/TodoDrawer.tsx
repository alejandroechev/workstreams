import type { CSSProperties, ReactNode } from "react";
import { XMarkIcon } from "@heroicons/react/24/outline";
import type { SessionTodo } from "../../backend/types";
import { STATUS_COLOR, graphStatus } from "../../domain/plan-graph";
import type { GitCommit } from "../../domain/todo-history";

interface Props {
  todo: SessionTodo;
  links: { dependsOn: string[]; neededBy: string[] };
  statusOf: (id: string) => string | undefined;
  commits: GitCommit[];
  onSelect: (id: string) => void;
  onClose: () => void;
  onOpenDiff: (hash: string) => void;
}

const label = (status: string) => status.replace("_", " ");
/**
 * A todo's drill-down beside the plan graph (ADR 050): its description, its
 * dependencies as links and the commits naming it.
 */
export function TodoDrawer({ todo, links, statusOf, commits, onSelect, onClose, onOpenDiff }: Props) {
  const status = graphStatus(todo.status);
  const linkList = (ids: string[], testId: string) => (
    <div data-testid={testId}>
      {ids.length === 0 ? <span style={dim}>nothing</span> : ids.map((id) => (
        <button key={id} type="button" data-testid={`drawer-link-${id}`} onClick={() => onSelect(id)} style={linkStyle}>
          {statusOf(id) === "done" ? `${id} ✓` : id}
        </button>
      ))}
    </div>
  );
  return (
    <aside data-testid="todo-drawer" data-todo-id={todo.id} aria-label={`Todo ${todo.id}`} style={drawerStyle}>
      <button type="button" aria-label="Close" title="Close" onClick={onClose} style={closeStyle}>
        <XMarkIcon style={{ width: 14, height: 14 }} />
      </button>
      <h3 style={{ margin: "0 22px 2px 0", fontSize: 14 }}>{todo.title}</h3>
      <div style={{ fontSize: 11, color: "#7f849c" }}>
        {todo.id} · <span data-testid="drawer-status" style={{ color: STATUS_COLOR[status] }}>{label(todo.status)}</span>
      </div>

      <Section title="Description">
        <div data-testid="drawer-description" style={{ whiteSpace: "pre-wrap", color: todo.description ? "#cdd6f4" : "#6c7086" }}>
          {todo.description || "No description."}
        </div>
      </Section>
      <Section title="Depends on">{linkList(links.dependsOn, "drawer-depends-on")}</Section>
      <Section title="Needed by">{linkList(links.neededBy, "drawer-needed-by")}</Section>

      <Section title="Commits">
        <div data-testid="drawer-commits">
          {commits.length === 0 ? <span style={dim}>none</span> : commits.map((commit) => (
            <div key={commit.hash} data-testid={`drawer-commit-${commit.short_hash}`} style={{ display: "flex", gap: 6, alignItems: "baseline", margin: "3px 0" }}>
              <code style={{ color: "#f9e2af", fontSize: 11 }}>{commit.short_hash}</code>
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={commit.message}>
                {commit.message.split("\n")[0]}
              </span>
              <button type="button" data-testid={`drawer-commit-diff-${commit.short_hash}`} onClick={() => onOpenDiff(commit.hash)} style={{ ...linkStyle, margin: 0 }}>
                diff
              </button>
            </div>
          ))}
        </div>
      </Section>

    </aside>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h4 style={sectionTitle}>{title}</h4>
      {children}
    </section>
  );
}

const dim: CSSProperties = { color: "#6c7086" };
const drawerStyle: CSSProperties = {
  position: "relative", flex: "0 1 360px", maxWidth: "60%", minWidth: 0, boxSizing: "border-box", borderLeft: "1px solid #2a2a2a", background: "#181825",
  overflow: "auto", padding: 12, fontSize: 12, color: "#cdd6f4",
};
const closeStyle: CSSProperties = {
  position: "absolute", top: 8, right: 8, background: "transparent", border: "none", color: "#7f849c", cursor: "pointer", padding: 2, display: "flex",
};
const sectionTitle: CSSProperties = {
  margin: "12px 0 4px", fontSize: 10, color: "#a6adc8", textTransform: "uppercase", letterSpacing: "0.05em", fontWeight: 600,
};
const linkStyle: CSSProperties = {
  display: "inline-block", margin: 2, padding: "1px 8px", borderRadius: 10, border: "1px solid #45475a",
  background: "#313244", color: "#89b4fa", cursor: "pointer", font: "inherit", fontSize: 11,
};
