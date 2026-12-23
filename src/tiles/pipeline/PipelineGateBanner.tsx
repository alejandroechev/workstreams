import { useState } from "react";
import { ExclamationCircleIcon, PauseCircleIcon, QuestionMarkCircleIcon } from "@heroicons/react/24/outline";
import type { Gate } from "../../domain/pipeline-engine";
import { buttonStyle, inputStyle } from "../../schedules/styles";

interface Props {
  gate: Gate;
  onApprove: () => Promise<unknown>;
  onRequestChanges: (text: string) => Promise<unknown>;
  onAnswer: (text: string) => Promise<unknown>;
  onRetry: () => Promise<unknown>;
  onResume: (text: string) => Promise<unknown>;
  onStop: () => Promise<unknown>;
  /** Opens the Plan tile on what the gate reviews (grill, acceptance, plan). */
  onOpenReview?: (review: string) => void;
}

const REVIEW_LABELS: Record<string, string> = { grill: "Open the grill", acceptance: "Open the acceptance tests", plan: "Open the plan", changes: "Open the changes" };

/**
 * What a run waits for (ADR 064, after ADR 049): a gate to approve or send
 * back with changes, the agent's question with a reply box, or a failure
 * with Retry step / Resume with instructions. Stop run is always there.
 */
export function PipelineGateBanner({ gate, onApprove, onRequestChanges, onAnswer, onRetry, onResume, onStop, onOpenReview }: Props) {
  const [text, setText] = useState("");
  const [changesOpen, setChangesOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const failure = gate.kind === "failure";
  const question = gate.kind === "question";
  const act = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
      setText("");
      setChangesOpen(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const textarea = (placeholder: string, label: string) => (
    <textarea aria-label={label} data-testid="pipeline-banner-text" placeholder={placeholder} value={text} onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => e.stopPropagation()}
      style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginTop: 6, height: 48, resize: "vertical" }} />
  );
  const color = failure ? "#f38ba8" : "#f9e2af";
  const Icon = failure ? ExclamationCircleIcon : question ? QuestionMarkCircleIcon : PauseCircleIcon;
  return (
    <div data-testid="pipeline-gate" data-gate={gate.kind}
      style={{ margin: "8px 10px 0", border: `1px solid ${color}`, background: `${color}14`, borderRadius: 6, padding: "8px 10px", display: "flex", gap: 10, alignItems: "flex-start", fontSize: 12 }}>
      <Icon style={{ width: 18, height: 18, color, flexShrink: 0 }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        <b data-testid="pipeline-gate-title" style={{ display: "block", marginBottom: 2 }}>{failure ? gate.title : `Waiting for you: ${gate.title}`}</b>
        <span style={{ color: "#a6adc8", whiteSpace: "pre-wrap" }}>{question ? gate.question ?? gate.text : gate.text}</span>
        {question && textarea("Your answer — the step goes on with it", "Your answer")}
        {failure && textarea("Instructions for the agent", "Instructions for the agent")}
        {!question && !failure && changesOpen && textarea("What should change? The step re-runs with your text and comes back here.", "What should change?")}
        {error && <div role="alert" style={{ color: "#f38ba8", marginTop: 4 }}>{error}</div>}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {gate.review && onOpenReview && REVIEW_LABELS[gate.review] && (
          <button type="button" data-testid="pipeline-open-review" onClick={() => onOpenReview(gate.review!)} style={buttonStyle}>{REVIEW_LABELS[gate.review]}</button>
        )}
        {gate.kind === "approve" && <button type="button" data-testid="pipeline-approve" onClick={() => void act(onApprove)} style={buttonStyle}>Approve</button>}
        {question && <button type="button" data-testid="pipeline-answer" onClick={() => void act(() => onAnswer(text))} style={buttonStyle}>Send answer</button>}
        {gate.kind === "approve" && (
          <button type="button" data-testid="pipeline-request-changes" onClick={() => (changesOpen ? void act(() => onRequestChanges(text)) : setChangesOpen(true))} style={buttonStyle}>
            {changesOpen ? "Send changes" : "Request changes"}
          </button>
        )}
        {failure && (
          <>
            <button type="button" data-testid="pipeline-resume" onClick={() => void act(() => onResume(text))} style={buttonStyle}>Resume with instructions</button>
            <button type="button" data-testid="pipeline-retry" onClick={() => void act(onRetry)} style={buttonStyle}>Retry step</button>
          </>
        )}
        <button type="button" data-testid="pipeline-stop" onClick={() => void act(onStop)} style={{ ...buttonStyle, color: "#f38ba8" }}>Stop run</button>
      </div>
    </div>
  );
}
