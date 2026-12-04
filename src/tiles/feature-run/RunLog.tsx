import type { CSSProperties } from "react";
import { STAGES } from "../../domain/feature-runs";
import type { FeatureRunLogEntry } from "../../domain/feature-run-engine";

const KIND_COLORS: Record<string, string> = {
  message: "#cdd6f4",
  stage: "#6c7086",
  gate: "#f9e2af",
  event: "#cba6f7",
  error: "#f38ba8",
  config: "#7f849c",
  assumption: "#94e2d5",
};

const time = (at: number) => new Date(at).toTimeString().slice(0, 5);

/**
 * The run log (ADR 049): one heading per stage in stage order; agent messages
 * with their tool calls folded; gate actions, event prompts, errors, config
 * changes and assumptions each in their own colour.
 */
export function RunLog({ entries, working }: { entries: FeatureRunLogEntry[]; working: boolean }) {
  const groups = STAGES.map((stage) => ({ stage, entries: entries.filter((e) => e.stage === stage.key) })).filter((g) => g.entries.length > 0);
  return (
    <div data-testid="run-log" style={{ padding: 12, fontSize: 12 }}>
      {groups.length === 0 && <span style={{ color: "#6c7086" }}>Nothing yet.</span>}
      {groups.map(({ stage, entries: list }) => (
        <section key={stage.key} data-testid={`run-log-stage-${stage.key}`}>
          <div data-testid="run-log-heading" style={headingStyle}>{stage.label}</div>
          {list.map((entry) => (
            <div key={entry.seq} data-testid="run-log-entry" data-kind={entry.kind} style={{ margin: "4px 0", lineHeight: 1.45 }}>
              <span style={{ color: "#585b70", marginRight: 6 }}>{time(entry.at)}</span>
              <span style={{ color: KIND_COLORS[entry.kind] ?? "#cdd6f4", whiteSpace: "pre-wrap" }}>
                {entry.kind === "assumption" ? `Assumption: ${entry.text}` : entry.text}
              </span>
              {entry.tools.length > 0 && (
                <details data-testid="run-log-tools" style={{ margin: "2px 0 2px 14px", color: "#6c7086" }}>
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
