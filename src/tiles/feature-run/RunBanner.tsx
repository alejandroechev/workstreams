import { useState } from "react";
import { ExclamationCircleIcon, PauseCircleIcon } from "@heroicons/react/24/outline";
import type { Gate } from "../../domain/feature-run-engine";
import { buttonStyle, inputStyle } from "../../schedules/styles";

interface Props {
  gate: Gate;
  onOpenTab: (tab: "grill" | "acceptance") => void;
  onApprove: () => Promise<unknown>;
  onRequestChanges: (text: string) => Promise<unknown>;
  onAnswer: (text: string) => Promise<unknown>;
  onRetry: () => Promise<unknown>;
  onResume: (text: string) => Promise<unknown>;
  onStop: () => Promise<unknown>;
}

/**
 * What a run waits for (ADR 049): a gate ("Waiting for you: …"), the agent's
 * question with a reply box, or a failure with Retry stage / Resume with
 * instructions / Stop run.
 */
export function RunBanner({ gate, onOpenTab, onApprove, onRequestChanges, onAnswer, onRetry, onResume, onStop }: Props) {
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
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  const textarea = (placeholder: string, label: string) => (
    <textarea aria-label={label} data-testid="feature-run-banner-text" placeholder={placeholder} value={text} onChange={(e) => setText(e.target.value)}
      style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginTop: 6, height: 48, resize: "vertical" }} />
  );
  const color = failure ? "#f38ba8" : "#f9e2af";
  return (
    <div data-testid={failure ? "feature-run-failure-banner" : "feature-run-waiting-banner"} data-gate={gate.kind}
      style={{ margin: "8px 10px 0", border: `1px solid ${color}`, background: `${color}14`, borderRadius: 6, padding: "8px 10px", display: "flex", gap: 10, alignItems: "flex-start", fontSize: 12 }}>
      {failure
        ? <ExclamationCircleIcon style={{ width: 18, height: 18, color, flexShrink: 0 }} />
        : <PauseCircleIcon style={{ width: 18, height: 18, color, flexShrink: 0 }} />}
      <div style={{ flex: 1, minWidth: 0 }}>
        <b data-testid="feature-run-banner-title" style={{ display: "block", marginBottom: 2 }}>{failure ? gate.title : `Waiting for you: ${gate.title}`}</b>
        <span data-testid="feature-run-banner-text-shown" style={{ color: "#a6adc8", whiteSpace: "pre-wrap" }}>{gate.text}</span>
        {question && textarea("Your answer — resumes the session with it", "Your answer")}
        {failure && textarea("Instructions for the agent", "Instructions for the agent")}
        {!question && !failure && changesOpen && textarea("What should change? The stage re-runs with your text and comes back here.", "What should change?")}
        {error && <div role="alert" style={{ color: "#f38ba8", marginTop: 4 }}>{error}</div>}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {gate.kind === "grill" && <button type="button" onClick={() => onOpenTab("grill")} style={buttonStyle}>Open Answer mode</button>}
        {gate.kind === "acceptance" && <button type="button" onClick={() => onOpenTab("acceptance")} style={buttonStyle}>Open Acceptance Review</button>}
        {(gate.kind === "plan" || gate.kind === "ship") && <button type="button" onClick={() => void act(onApprove)} style={buttonStyle}>Approve</button>}
        {question && <button type="button" onClick={() => void act(() => onAnswer(text))} style={buttonStyle}>Send answer</button>}
        {!question && !failure && (
          <button type="button" onClick={() => (changesOpen ? void act(() => onRequestChanges(text)) : setChangesOpen(true))} style={buttonStyle}>
            {changesOpen ? "Send changes" : "Request changes"}
          </button>
        )}
        {failure && (
          <>
            <button type="button" onClick={() => void act(() => onResume(text))} style={buttonStyle}>Resume with instructions</button>
            <button type="button" onClick={() => void act(onRetry)} style={buttonStyle}>Retry stage</button>
          </>
        )}
        <button type="button" onClick={() => void act(onStop)} style={{ ...buttonStyle, color: "#f38ba8" }}>Stop run</button>
      </div>
    </div>
  );
}
