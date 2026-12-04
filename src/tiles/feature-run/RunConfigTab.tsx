import { useEffect, useMemo, useState } from "react";
import { validateEventPrompts, type FeatureRunConfig } from "../../domain/feature-runs";
import type { FeatureRun } from "../../domain/feature-run-engine";
import { buttonStyle } from "../../schedules/styles";
import { FeatureRunConfigForm } from "./FeatureRunConfigForm";

/**
 * A running run's Config tab (ADR 049): edits apply only to stages and event
 * prompts that haven't started; each change is noted in the Log.
 */
export function RunConfigTab({ run, onSave }: { run: FeatureRun; onSave: (config: FeatureRunConfig) => Promise<unknown> }) {
  const [draft, setDraft] = useState<FeatureRunConfig>(run.config);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const stored = JSON.stringify(run.config);
  useEffect(() => { setDraft(JSON.parse(stored) as FeatureRunConfig); }, [stored]);
  const problems = useMemo(() => validateEventPrompts(draft.events), [draft]);
  const changed = JSON.stringify(draft) !== stored;
  const ended = run.status === "done" || run.status === "stopped";
  const save = async () => {
    if (problems.length > 0) return;
    setError(null);
    try {
      await onSave(draft);
      setSaved(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    }
  };
  return (
    <div data-testid="run-config-tab" style={{ padding: 12 }}>
      <div style={{ color: "#6c7086", fontSize: 11 }}>
        Changes apply to stages and event prompts that haven't started; the running stage is unaffected. Each change is noted in the Log.
      </div>
      <FeatureRunConfigForm config={draft} onChange={(c) => { setDraft(c); setSaved(false); }} inRun stageStates={run.engine.stages} />
      {problems.length > 0 && (
        <ul role="alert" data-testid="feature-run-config-errors" style={{ color: "#f38ba8", fontSize: 12, paddingLeft: 18 }}>
          {problems.map((p) => <li key={p}>{p}</li>)}
        </ul>
      )}
      {error && <div role="alert" style={{ color: "#f38ba8", fontSize: 12 }}>{error}</div>}
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 10 }}>
        <button type="button" data-testid="run-config-save" disabled={!changed || ended} onClick={() => void save()} style={buttonStyle}>Save changes</button>
        {saved && !changed && <span style={{ color: "#a6e3a1", fontSize: 11 }}>Saved</span>}
      </div>
    </div>
  );
}
