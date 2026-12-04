import { StopIcon } from "@heroicons/react/24/outline";
import { STAGES, STAGE_STATE_LABELS, type StageKey, type StripStage } from "../../domain/feature-runs";

const COLORS: Record<string, { bg: string; fg: string }> = {
  not_started: { bg: "#1e1e2e", fg: "#6c7086" },
  running: { bg: "#89b4fa2a", fg: "#89b4fa" },
  waiting: { bg: "#f9e2af2a", fg: "#f9e2af" },
  done: { bg: "#a6e3a11e", fg: "#a6e3a1" },
  failed: { bg: "#f38ba82a", fg: "#f38ba8" },
  skipped: { bg: "#1e1e2e", fg: "#585b70" },
};

interface Props {
  stages: Record<StageKey, StripStage>;
  /** Stages with a gate on that wait for you ("● you"); runs only. */
  marks?: ReadonlySet<StageKey>;
  /** Shows Kill stage (a run's stage is running). */
  onKill?: () => void;
  onSelect: (stage: StageKey) => void;
  /** "in progress" instead of "running" for an interactive feature. */
  interactive?: boolean;
}

/** The seven stages of a feature, with their states; click one to open its tab (ADR 049). */
export function StageStrip({ stages, marks, onKill, onSelect, interactive = false }: Props) {
  return (
    <div data-testid="stage-strip" style={{ display: "flex", alignItems: "stretch", padding: "6px 10px", borderBottom: "1px solid #2a2a2a", overflowX: "auto", gap: 2 }}>
      {STAGES.map((stage, i) => {
        const info = stages[stage.key];
        const colors = COLORS[info.state];
        const label = info.state === "running" && interactive ? "in progress" : STAGE_STATE_LABELS[info.state];
        return (
          <button
            key={stage.key}
            type="button"
            data-testid={`stage-${stage.key}`}
            data-state={info.state}
            title="Click to open its tab"
            onClick={() => onSelect(stage.key)}
            style={{
              flex: 1, minWidth: 96, textAlign: "left", border: "none", cursor: "pointer", background: colors.bg, color: "#cdd6f4",
              padding: "5px 8px 5px 14px", fontFamily: "inherit",
              clipPath: i === 0
                ? "polygon(0 0, calc(100% - 10px) 0, 100% 50%, calc(100% - 10px) 100%, 0 100%)"
                : "polygon(0 0, calc(100% - 10px) 0, 100% 50%, calc(100% - 10px) 100%, 0 100%, 10px 50%)",
            }}
          >
            <div style={{ fontSize: 11, fontWeight: 600, whiteSpace: "nowrap" }}>{stage.label}</div>
            <div data-testid={`stage-state-${stage.key}`} style={{ fontSize: 10, color: colors.fg, whiteSpace: "nowrap" }}>
              {label}
              {info.progress ? ` · ${info.progress}` : ""}
              {marks?.has(stage.key) && (
                <span data-testid={`stage-gate-mark-${stage.key}`} title="This stage waits for you" style={{ color: "#f9e2af" }}> · ● you</span>
              )}
            </div>
          </button>
        );
      })}
      {onKill && (
        <button type="button" data-testid="feature-run-kill" onClick={onKill}
          style={{ marginLeft: 10, alignSelf: "center", display: "inline-flex", alignItems: "center", gap: 4, background: "#313244", color: "#f38ba8",
            border: "1px solid #f38ba855", borderRadius: 4, padding: "3px 8px", fontSize: 11, cursor: "pointer", whiteSpace: "nowrap" }}>
          <StopIcon style={{ width: 12, height: 12 }} /> Kill stage
        </button>
      )}
    </div>
  );
}
