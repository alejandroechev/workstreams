import type { CSSProperties, ReactNode } from "react";
import { XMarkIcon } from "@heroicons/react/24/outline";
import type { SessionReviewFinding, SessionTodo } from "../../backend/types";
import type { FeatureRunLogEntry } from "../../domain/feature-run-engine";
import { STATUS_COLOR, graphStatus } from "../../domain/plan-graph";
import type { GitCommit, TodoTransition } from "../../domain/todo-history";

interface Props {
  todo: SessionTodo;
  links: { dependsOn: string[]; neededBy: string[] };
  statusOf: (id: string) => string | undefined;
  /** The run's status history for the todo; null outside a run. */
  history: TodoTransition[] | null;
  /** The agent's messages while the todo was in progress; null outside a run. */
  activity: FeatureRunLogEntry[] | null;
  commits: GitCommit[];
  /** Review findings about the todo; null outside a run. */
  findings: SessionReviewFinding[] | null;
  onSelect: (id: string) => void;
  onClose: () => void;
  onOpenDiff: (hash: string) => void;
}

const label = (status: string) => status.replace("_", " ");
const stamp = (at: number) => {
  const d = new Date(at);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};

/**
 * A todo's drill-down beside the plan graph (ADR 050): its description, its
 * dependencies as links, and — for a run — its status history, the agent's
 * activity while it was in progress and the review findings about it; the
 * commits naming it in either case.
 */
export function TodoDrawer({ todo, links, statusOf, history, activity, commits, findings, onSelect, onClose, onOpenDiff }: Props) {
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

      {history && (
        <Section title="Status history">
          <div data-testid="drawer-history">
            {history.length === 0 ? <span style={dim}>not seen yet</span> : history.map((entry, i) => (
              <div key={i} data-testid="drawer-history-entry" data-status={entry.status}>
                <span style={{ color: "#6c7086", marginRight: 6 }}>{stamp(entry.at)}</span>
                <span style={{ color: STATUS_COLOR[graphStatus(entry.status)] }}>{label(entry.status)}</span>
              </div>
            ))}
          </div>
        </Section>
      )}

      <Section title="Agent activity while in progress">
        {activity ? (
          <div data-testid="drawer-activity">
            {activity.length === 0 ? <span style={dim}>none</span> : activity.map((entry) => (
              <div key={entry.seq} data-testid="drawer-activity-entry" style={{ margin: "3px 0" }}>
                <span style={{ color: "#6c7086", marginRight: 6 }}>{stamp(entry.at).slice(11, 16)}</span>
                <span style={{ whiteSpace: "pre-wrap" }}>{entry.text}</span>
                {entry.tools.length > 0 && (
                  <details style={{ margin: "2px 0 2px 14px", color: "#6c7086" }}>
                    <summary style={{ cursor: "pointer" }}>{entry.tools.length} tool call{entry.tools.length > 1 ? "s" : ""}</summary>
                    {entry.tools.map((tool, i) => <div key={i}>{tool}</div>)}
                  </details>
                )}
              </div>
            ))}
          </div>
        ) : (
          <div data-testid="drawer-activity-note" style={dim}>
            The activity log needs a feature run: an interactive session keeps no record of what the agent did for each todo.
          </div>
        )}
      </Section>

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

      {findings && (
        <Section title="Review findings">
          <div data-testid="drawer-findings">
            {findings.length === 0 ? <span style={dim}>none</span> : findings.map((f) => (
              <div key={f.id} data-testid={`drawer-finding-${f.id}`} style={findingStyle}>
                <div style={{ fontSize: 10, color: "#7f849c" }}>
                  {[f.severity, f.file ? `${f.file}${f.line ? `:${f.line}` : ""}` : null, f.status].filter(Boolean).join(" · ")}
                </div>
                <div style={{ whiteSpace: "pre-wrap" }}>{f.body}</div>
              </div>
            ))}
          </div>
        </Section>
      )}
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
const findingStyle: CSSProperties = {
  margin: "4px 0", padding: "4px 8px", borderLeft: "2px solid #f9e2af", background: "#f9e2af10", borderRadius: 3,
};
