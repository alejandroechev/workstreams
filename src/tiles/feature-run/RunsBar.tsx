import { CogIcon } from "@heroicons/react/24/outline";
import { runBadge, type FeatureRun } from "../../domain/feature-run-engine";

export const BADGE_COLORS: Record<string, { bg: string; fg: string }> = {
  running: { bg: "#89b4fa33", fg: "#89b4fa" },
  "needs you": { bg: "#f9e2af33", fg: "#f9e2af" },
  failed: { bg: "#f38ba833", fg: "#f38ba8" },
  done: { bg: "#a6e3a133", fg: "#a6e3a1" },
  stopped: { bg: "#45475a", fg: "#a6adc8" },
};

export function RunBadge({ run, testId }: { run: Pick<FeatureRun, "status">; testId?: string }) {
  const badge = runBadge(run);
  const colors = BADGE_COLORS[badge];
  return (
    <span data-testid={testId} data-badge={badge}
      style={{ fontSize: 10, padding: "1px 6px", borderRadius: 8, fontWeight: 600, background: colors.bg, color: colors.fg, whiteSpace: "nowrap" }}>
      {badge}
    </span>
  );
}

interface Props {
  runs: FeatureRun[];
  /** The run shown in this tile, or null for the session's own features. */
  shown: string | null;
  onShow: (runId: string | null) => void;
  onOpenWorkstream: (workstreamId: string) => void;
  onNewRun: () => void;
}

const pill = (on: boolean) => ({
  display: "inline-flex", alignItems: "center", gap: 6, padding: "2px 8px", borderRadius: 4, fontSize: 11, cursor: "pointer",
  border: `1px solid ${on ? "#cba6f7" : "#45475a"}`, background: on ? "#45475a" : "#313244", color: "#cdd6f4", fontFamily: "inherit",
});

/**
 * The Plan tile's runs (ADR 049): New feature run; runs on a new worktree,
 * each linking to its child workstream; and a switcher between this
 * session's features and the runs working in this workstream.
 */
export function RunsBar({ runs, shown, onShow, onOpenWorkstream, onNewRun }: Props) {
  const children = runs.filter((r) => r.childWorkstreamId);
  const inPlace = runs.filter((r) => !r.childWorkstreamId);
  return (
    <div data-testid="feature-runs-bar" style={{ borderBottom: "1px solid #2a2a2a", background: "#181818", fontSize: 11 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 10px", flexWrap: "wrap" }}>
        {inPlace.length > 0 && (
          <div role="group" aria-label="Showing" data-testid="feature-run-switcher" style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ color: "#6c7086" }}>Showing:</span>
            <button type="button" data-testid="feature-run-switch-session" aria-pressed={shown === null} onClick={() => onShow(null)} style={pill(shown === null)}>
              This session's features
            </button>
            {inPlace.map((run) => (
              <button key={run.id} type="button" data-testid={`feature-run-switch-${run.name}`} aria-pressed={shown === run.id} onClick={() => onShow(run.id)} style={pill(shown === run.id)}>
                <CogIcon style={{ width: 12, height: 12 }} /> Run: {run.name} <RunBadge run={run} />
              </button>
            ))}
          </div>
        )}
        <span style={{ flex: 1 }} />
        <button type="button" data-testid="new-feature-run" onClick={onNewRun} style={{ ...pill(false), borderColor: "#cba6f7" }}>
          <CogIcon style={{ width: 12, height: 12 }} /> New feature run
        </button>
      </div>
      {children.length > 0 && (
        <div data-testid="feature-run-list" style={{ padding: "4px 10px 6px", display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <span style={{ color: "#6c7086" }}>Feature runs started here:</span>
          {children.map((run) => (
            <span key={run.id} data-testid={`feature-run-item-${run.name}`} style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
              <button type="button" data-testid={`feature-run-link-${run.name}`} onClick={() => onOpenWorkstream(run.childWorkstreamId!)}
                title="Opens its workstream" style={{ background: "none", border: "none", padding: 0, color: "#cba6f7", textDecoration: "underline", cursor: "pointer", fontSize: 11 }}>
                {run.name}
              </button>
              <RunBadge run={run} />
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
