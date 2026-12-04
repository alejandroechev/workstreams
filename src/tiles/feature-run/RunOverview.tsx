import type { CSSProperties, ReactNode } from "react";
import { GATE_LABELS, whenLabel, type GateKey } from "../../domain/feature-runs";
import { PHONE_LABELS, type FeatureRun } from "../../domain/feature-run-engine";

export interface RunProgress {
  todosDone: number;
  todosTotal: number;
  acceptancePass: number;
  acceptanceFail: number;
  acceptanceTotal: number;
  commits: number;
}

const WHERE_LABELS: Record<FeatureRun["where"], string> = {
  new_worktree: "new worktree",
  folder: "this workstream's folder",
  worktree: "this workstream's worktree",
};

/** A run at a glance (ADR 049): what, where and how; progress; gates; event prompts. */
export function RunOverview({ run, progress }: { run: FeatureRun; progress: RunProgress }) {
  const review = run.engine.stages.review;
  const reviewText = review === "done" ? "passed" : review === "failed" ? "failed" : review === "skipped" ? "skipped" : review === "running" ? "in progress" : "—";
  const acceptance = progress.acceptanceTotal === 0
    ? "—"
    : `${progress.acceptancePass} pass · ${progress.acceptanceFail} fail · ${progress.acceptanceTotal} tests`;
  return (
    <div data-testid="run-overview" style={{ padding: 12, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(250px, 1fr))", gap: 10, fontSize: 12 }}>
      <Card title="Run">
        <Field name="Idea">{run.config.idea}</Field>
        <Field name="Code">{WHERE_LABELS[run.where]}{run.branch ? `, branch ${run.branch}` : ""} · {run.directory}</Field>
        <Field name="Model">{run.config.model || "Project default"}</Field>
        <Field name="Session">{run.sessionId} (headless, resumed for each stage)</Field>
      </Card>
      <Card title="Progress">
        <Field name="Todos">{progress.todosTotal === 0 ? "—" : `${progress.todosDone}/${progress.todosTotal}`}</Field>
        <Field name="Review">{reviewText}</Field>
        <Field name="Acceptance">{acceptance}</Field>
        <Field name="Commits">{String(progress.commits)}</Field>
      </Card>
      <Card title="Gates">
        {(Object.keys(GATE_LABELS) as GateKey[]).map((key) => (
          <Field key={key} name={GATE_LABELS[key]}>{run.config.gates[key] ? "waits for you" : "automatic"}</Field>
        ))}
        <Field name="Agent may ask">{run.config.agentMayAsk ? "yes" : "no"}</Field>
        <Field name="Phone">{PHONE_LABELS[run.config.phone]}</Field>
      </Card>
      <Card title="Event prompts">
        {run.config.events.length === 0 && <span style={{ color: "#6c7086" }}>None.</span>}
        {run.config.events.map((event) => (
          <div key={event.id} style={{ margin: "4px 0" }}>
            <b>{event.id}</b> <span style={{ color: "#6c7086" }}>{whenLabel(event.when)}</span>
            <div style={{ color: "#a6adc8" }}>{event.text}</div>
          </div>
        ))}
      </Card>
    </div>
  );
}

const cardStyle: CSSProperties = { background: "#1e1e2e", border: "1px solid #313244", borderRadius: 6, padding: 10 };

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div style={cardStyle} data-testid={`run-overview-${title.toLowerCase().replace(/\s+/g, "-")}`}>
      <h5 style={{ margin: "0 0 6px", fontSize: 10, color: "#a6adc8", textTransform: "uppercase", letterSpacing: "0.05em" }}>{title}</h5>
      <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: "3px 10px" }}>{children}</div>
    </div>
  );
}

function Field({ name, children }: { name: string; children: ReactNode }) {
  return (
    <>
      <span style={{ color: "#6c7086" }}>{name}</span>
      <span data-testid={`run-field-${name.toLowerCase().replace(/\s+/g, "-")}`} style={{ overflowWrap: "anywhere" }}>{children}</span>
    </>
  );
}
