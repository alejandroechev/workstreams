import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { CogIcon, ExclamationTriangleIcon, XMarkIcon } from "@heroicons/react/24/outline";
import type { Backend } from "../../backend/types";
import {
  deriveName,
  prefillConfig,
  validateConfig,
  type FeatureRunConfig,
  type WhereKind,
} from "../../domain/feature-runs";
import type { FeatureRun, FeatureRunWorkspace } from "../../domain/feature-run-engine";
import { backdropStyle, buttonStyle, headerStyle, iconButtonStyle, inputStyle } from "../../schedules/styles";
import { FeatureRunConfigForm, sectionLabel } from "./FeatureRunConfigForm";

interface Props {
  backend: Pick<Backend, "startFeatureRun" | "featureRunWorkspace">;
  workstreamId: string;
  workstreamName?: string;
  planTileId: string | null;
  /** The last run started in this workstream: the dialog starts from its settings. */
  lastConfig: FeatureRunConfig | null;
  onStarted: (run: FeatureRun) => void;
  onClose: () => void;
}

const WHERE: Array<{ value: WhereKind; label: string }> = [
  { value: "folder", label: "This workstream's folder" },
  { value: "worktree", label: "This workstream's worktree" },
  { value: "new_worktree", label: "A new worktree and branch" },
];

/**
 * New feature run (ADR 049): the idea, the name, the model and where the code
 * changes, then the gates, asking, phone, stages and event prompts. No
 * presets; it starts from the last run in this workstream, idea and name
 * empty.
 */
export function NewFeatureRunDialog({ backend, workstreamId, workstreamName, planTileId, lastConfig, onStarted, onClose }: Props) {
  const [config, setConfig] = useState<FeatureRunConfig>(() => prefillConfig(lastConfig));
  const [nameEdited, setNameEdited] = useState(false);
  const [workspace, setWorkspace] = useState<FeatureRunWorkspace | null>(null);
  const [confirmDirty, setConfirmDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [starting, setStarting] = useState(false);
  const ideaRef = useRef<HTMLTextAreaElement>(null);

  /** The folder check; Start waits for it, so a dirty folder always warns. */
  const workspaceRead = useRef<Promise<FeatureRunWorkspace | null> | null>(null);
  useEffect(() => {
    ideaRef.current?.focus();
    let cancelled = false;
    const read = backend.featureRunWorkspace(workstreamId).catch(() => null);
    workspaceRead.current = read;
    void read.then((info) => {
      if (cancelled || !info) return;
      setWorkspace(info);
      // A remembered "worktree" doesn't fit a workstream that isn't one.
      if (!info.isWorktree) setConfig((c) => (c.where === "worktree" ? { ...c, where: "new_worktree" } : c));
    });
    return () => { cancelled = true; };
  }, [backend, workstreamId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const problems = useMemo(() => validateConfig(config), [config]);
  // Event prompt problems show as you edit; the rest once you try to start.
  const shown = tried ? problems : problems.filter((p) => !["Describe what you want built.", "Give the run a name."].includes(p));
  const whereOptions = WHERE.filter((w) => w.value !== "worktree" || workspace?.isWorktree);

  const start = async (dirtyOk = false) => {
    setTried(true);
    if (problems.length > 0) return;
    const info = workspace ?? (await workspaceRead.current);
    if (config.where === "folder" && info?.dirty && !dirtyOk) {
      setConfirmDirty(true);
      return;
    }
    setConfirmDirty(false);
    setStarting(true);
    setError(null);
    try {
      const run = await backend.startFeatureRun(workstreamId, planTileId, config);
      onStarted(run);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setStarting(false);
    }
  };

  const label: CSSProperties = { ...sectionLabel };
  return (
    <div data-testid="feature-run-dialog-backdrop" onClick={onClose} style={{ ...backdropStyle, alignItems: "flex-start", paddingTop: 24 }}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label="New feature run"
        data-testid="feature-run-dialog"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: "min(760px, 94vw)", maxHeight: "calc(100vh - 80px)", display: "flex", flexDirection: "column",
          background: "#1e1e2e", color: "#cdd6f4", border: "1px solid #313244", borderRadius: 8, boxShadow: "0 12px 32px rgba(0,0,0,0.5)",
        }}
      >
        <div style={headerStyle}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 13 }}>
            <CogIcon style={{ width: 15, height: 15 }} /> New feature run
          </div>
          <button aria-label="Cancel" onClick={onClose} style={iconButtonStyle}><XMarkIcon style={{ width: 16, height: 16 }} /></button>
        </div>
        <div style={{ overflow: "auto", padding: "6px 14px 10px" }}>
          <div style={{ color: "#6c7086", fontSize: 11 }}>
            From the Plan tile of “{workstreamName ?? "this workstream"}”. A headless Copilot session runs each stage; it stops for you only where you choose.
          </div>
          <FeatureRunConfigForm config={config} onChange={setConfig}>
            <label style={label} htmlFor="feature-run-idea">What do you want built?</label>
            <textarea
              id="feature-run-idea"
              ref={ideaRef}
              aria-label="What do you want built?"
              value={config.idea}
              onChange={(e) => {
                const idea = e.target.value;
                setConfig((c) => ({ ...c, idea, name: nameEdited ? c.name : deriveName(idea) }));
              }}
              style={{ ...inputStyle, width: "100%", boxSizing: "border-box", height: 64, resize: "vertical" }}
            />
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div>
                <label style={label} htmlFor="feature-run-name">Name</label>
                <input id="feature-run-name" aria-label="Name" value={config.name}
                  onChange={(e) => { setNameEdited(true); setConfig((c) => ({ ...c, name: e.target.value })); }}
                  style={{ ...inputStyle, width: "100%", boxSizing: "border-box" }} />
              </div>
              <div>
                <label style={label} htmlFor="feature-run-model">Model</label>
                <input id="feature-run-model" aria-label="Model" list="feature-run-models" placeholder="Project default"
                  value={config.model ?? ""} onChange={(e) => setConfig((c) => ({ ...c, model: e.target.value.trim() ? e.target.value : null }))}
                  style={{ ...inputStyle, width: "100%", boxSizing: "border-box" }} />
              </div>
            </div>
            <span style={label}>Where the code changes</span>
            <div role="radiogroup" aria-label="Where the code changes" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {whereOptions.map((w) => (
                <label key={w.value} style={{ display: "flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
                  <input type="radio" name="feature-run-where" value={w.value} aria-label={w.label} checked={config.where === w.value}
                    onChange={() => { setConfirmDirty(false); setConfig((c) => ({ ...c, where: w.value })); }} />
                  {w.label}
                  <span style={{ color: "#6c7086", fontSize: 11 }}>
                    {w.value === "folder" && "— its current branch, next to your own work"}
                    {w.value === "worktree" && "— the workstream already is one"}
                    {w.value === "new_worktree" && `— feature/${config.name || "<name>"}`}
                  </span>
                </label>
              ))}
            </div>
          </FeatureRunConfigForm>
          {shown.length > 0 && (
            <ul role="alert" data-testid="feature-run-config-errors" style={{ color: "#f38ba8", fontSize: 12, margin: "10px 0 0", paddingLeft: 18 }}>
              {shown.map((p) => <li key={p}>{p}</li>)}
            </ul>
          )}
          {confirmDirty && (
            <div role="alert" data-testid="feature-run-dirty-warning"
              style={{ marginTop: 10, border: "1px solid #f9e2af", background: "#f9e2af14", borderRadius: 6, padding: "8px 10px", display: "flex", gap: 8, alignItems: "flex-start" }}>
              <ExclamationTriangleIcon style={{ width: 16, height: 16, color: "#f9e2af", flexShrink: 0 }} />
              <div style={{ flex: 1 }}>
                This workstream's folder has uncommitted changes. The run works next to them on the same branch.
              </div>
              <button type="button" data-testid="feature-run-dirty-confirm" onClick={() => void start(true)} style={buttonStyle}>Start anyway</button>
            </div>
          )}
          {error && <div role="alert" data-testid="feature-run-start-error" style={{ color: "#f38ba8", fontSize: 12, marginTop: 8 }}>{error}</div>}
        </div>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, padding: "8px 14px", borderTop: "1px solid #313244", alignItems: "center" }}>
          <span style={{ flex: 1, color: "#6c7086", fontSize: 11 }}>No time limits; any running stage can be killed.</span>
          <button type="button" onClick={onClose} style={buttonStyle}>Cancel</button>
          <button type="button" data-testid="feature-run-start" disabled={starting} onClick={() => void start()}
            style={{ ...buttonStyle, borderColor: "#cba6f7" }}>
            Start run
          </button>
        </div>
      </section>
    </div>
  );
}
