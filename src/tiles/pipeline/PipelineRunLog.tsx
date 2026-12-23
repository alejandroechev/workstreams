import type { CSSProperties } from "react";
import type { PipelineConfig } from "../../domain/pipelines";
import type { PipelineRunLogEntry } from "../../domain/pipeline-engine";

const KIND_COLORS: Record<string, string> = {
  message: "#cdd6f4",
  step: "#6c7086",
  gate: "#f9e2af",
  event: "#cba6f7",
  error: "#f38ba8",
  config: "#7f849c",
  assumption: "#94e2d5",
};

const time = (at: number) => new Date(at).toTimeString().slice(0, 5);

/**
 * A run's log (ADR 064): one heading per step in template order; the agent's
 * messages with their tool calls folded, and gate actions, event prompts,
 * errors, config changes and assumptions each in their own colour.
 */
export function PipelineRunLog({ entries, config, working }: { entries: PipelineRunLogEntry[]; config: PipelineConfig; working: boolean }) {
  const ids = config.template.steps.map((s) => s.id);
  const orphan = entries.filter((e) => !ids.includes(e.step));
  const groups = [
    ...config.template.steps.map((step) => ({ id: step.id, label: step.label, entries: entries.filter((e) => e.step === step.id) })),
    ...(orphan.length > 0 ? [{ id: "run", label: "Run", entries: orphan }] : []),
  ].filter((g) => g.entries.length > 0);
  return (
    <div data-testid="pipeline-log" style={{ padding: "4px 12px 12px", fontSize: 12 }}>
      {groups.length === 0 && <span style={{ color: "#6c7086" }}>Nothing yet.</span>}
      {groups.map(({ id, label, entries: list }) => (
        <section key={id} data-testid={`pipeline-log-step-${id}`}>
          <div style={headingStyle}>{label}</div>
          {list.map((entry) => (
            <div key={entry.seq} data-testid="pipeline-log-entry" data-kind={entry.kind} style={{ margin: "4px 0", lineHeight: 1.45 }}>
              <span style={{ color: "#585b70", marginRight: 6 }}>{time(entry.at)}</span>
              <span style={{ color: KIND_COLORS[entry.kind] ?? "#cdd6f4", whiteSpace: "pre-wrap" }}>
                {entry.kind === "assumption" ? `Assumption: ${entry.text}` : entry.text}
              </span>
              {entry.tools.length > 0 && (
                <details style={{ margin: "2px 0 2px 14px", color: "#6c7086" }}>
                  <summary style={{ cursor: "pointer" }}>{entry.tools.length} tool call{entry.tools.length > 1 ? "s" : ""}</summary>
                  {entry.tools.map((tool, i) => <div key={i}>{tool}</div>)}
                </details>
              )}
            </div>
          ))}
        </section>
      ))}
      {working && <div style={{ color: "#6c7086", marginTop: 6 }}>working…</div>}
    </div>
  );
}

const headingStyle: CSSProperties = {
  margin: "12px 0 4px", fontSize: 10, color: "#a6adc8", textTransform: "uppercase", letterSpacing: "0.05em",
  borderBottom: "1px solid #313244", paddingBottom: 2,
};
