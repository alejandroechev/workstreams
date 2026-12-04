import type { CSSProperties, ReactNode } from "react";
import { PlusIcon, XMarkIcon } from "@heroicons/react/24/outline";
import {
  MODEL_SUGGESTIONS,
  QUICK_ADD,
  STAGES,
  addEventPrompt,
  quickAdd,
  renameEventPromptAt,
  whenOptions,
  type EventWhen,
  type FeatureRunConfig,
  type GateKey,
  type StageKey,
  type StageState,
} from "../../domain/feature-runs";
import { PHONE_LABELS } from "../../domain/feature-run-engine";
import { buttonStyle, inputStyle } from "../../schedules/styles";

const GATE_ROWS: Array<{ key: GateKey; label: string; hint?: string }> = [
  { key: "grill", label: "Grill — I answer it", hint: "Off: the agent accepts every recommendation" },
  { key: "acceptance", label: "Acceptance tests — I approve them" },
  { key: "plan", label: "Plan — I approve it" },
  { key: "ship", label: "Before ship — I approve the result" },
];

export function Switch({ checked, label, onChange, disabled }: { checked: boolean; label: string; onChange: (on: boolean) => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      style={{
        position: "relative", width: 34, height: 18, borderRadius: 9, border: "none", cursor: disabled ? "default" : "pointer",
        background: checked ? "#a6e3a1" : "#45475a", flexShrink: 0, opacity: disabled ? 0.5 : 1,
      }}
    >
      <span style={{ position: "absolute", top: 2, left: checked ? 18 : 2, width: 14, height: 14, borderRadius: "50%", background: "#11111b", transition: "left .15s" }} />
    </button>
  );
}

export const sectionLabel: CSSProperties = {
  display: "block", color: "#a6adc8", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.05em", margin: "12px 0 4px",
};
const hintStyle: CSSProperties = { color: "#6c7086", fontSize: 11 };
const cardStyle: CSSProperties = { background: "#181825", border: "1px solid #313244", borderRadius: 6, padding: "8px 10px" };

interface Props {
  config: FeatureRunConfig;
  onChange: (config: FeatureRunConfig) => void;
  /** The Config tab of a running run: what it is and where can't change. */
  inRun?: boolean;
  /** States of a running run's stages: started ones can't be skipped any more. */
  stageStates?: Partial<Record<StageKey, StageState>>;
  /** Extra content under the Name/Model row (the dialog's "where"). */
  children?: ReactNode;
}

/** The run's settings: gates, asking, phone, stages, event prompts (ADR 049). */
export function FeatureRunConfigForm({ config, onChange, inRun = false, stageStates = {}, children }: Props) {
  const set = (patch: Partial<FeatureRunConfig>) => onChange({ ...config, ...patch });
  const setEvent = (index: number, patch: Partial<{ when: EventWhen; text: string }>) =>
    set({ events: config.events.map((e, i) => (i === index ? { ...e, ...patch } : e)) });
  // Every stage but the idea; Ship always runs (its prompts sit past the before-ship gate).
  const runnable = STAGES.filter((s) => s.key !== "idea");
  return (
    <div data-testid="feature-run-config-form" style={{ fontSize: 12 }}>
      {children}
      <span style={sectionLabel}>Wait for me at</span>
      <div style={{ ...cardStyle, display: "grid", gridTemplateColumns: "1fr auto", gap: "6px 12px", alignItems: "center" }}>
        {GATE_ROWS.map((row) => (
          <GateRow key={row.key} label={row.label} hint={row.hint}>
            <Switch checked={config.gates[row.key]} label={row.label} onChange={(on) => set({ gates: { ...config.gates, [row.key]: on } })} />
          </GateRow>
        ))}
        <GateRow label="Let the agent stop and ask me" hint="Off: it decides, and logs the assumption">
          <Switch checked={config.agentMayAsk} label="Let the agent stop and ask me" onChange={(on) => set({ agentMayAsk: on })} />
        </GateRow>
      </div>

      <span style={sectionLabel}>Phone notifications</span>
      <div role="radiogroup" aria-label="Phone notifications" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {(Object.keys(PHONE_LABELS) as Array<FeatureRunConfig["phone"]>).map((value) => (
          <label key={value} style={{ display: "flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
            <input type="radio" name={`phone-${inRun ? "run" : "new"}`} value={value} checked={config.phone === value} onChange={() => set({ phone: value })} />
            {PHONE_LABELS[value]}
          </label>
        ))}
      </div>

      <span style={sectionLabel}>Stages</span>
      <div style={{ ...cardStyle, display: "grid", gridTemplateColumns: "1fr auto 170px", gap: "4px 10px", alignItems: "center" }}>
        <span style={hintStyle}>Stage</span>
        <span style={hintStyle}>Skip</span>
        <span style={hintStyle}>Model</span>
        {runnable.map((stage) => {
          const started = (stageStates[stage.key] ?? "not_started") !== "not_started";
          return (
            <StageRow key={stage.key} label={stage.label}>
              {stage.skippable ? (
                <input
                  type="checkbox"
                  aria-label={`Skip ${stage.label}`}
                  checked={!!config.skip[stage.key]}
                  disabled={inRun && started}
                  onChange={(e) => set({ skip: { ...config.skip, [stage.key]: e.target.checked } })}
                />
              ) : <span />}
              {stage.key === "ship" ? (
                <span style={hintStyle}>your event prompts</span>
              ) : (
                <input
                  aria-label={`Model for ${stage.label}`}
                  list="feature-run-models"
                  placeholder="Run's model"
                  value={config.stageModels[stage.key] ?? ""}
                  onChange={(e) => {
                    const stageModels = { ...config.stageModels };
                    if (e.target.value.trim()) stageModels[stage.key] = e.target.value;
                    else delete stageModels[stage.key];
                    set({ stageModels });
                  }}
                  style={{ ...inputStyle, width: "100%", boxSizing: "border-box" }}
                />
              )}
            </StageRow>
          );
        })}
      </div>
      <datalist id="feature-run-models">
        {MODEL_SUGGESTIONS.map((m) => <option key={m} value={m} />)}
      </datalist>

      <span style={sectionLabel}>Event prompts</span>
      <div style={{ ...hintStyle, marginBottom: 6 }}>
        Your “after X, do Y” instructions. Each has an id, so another prompt can run “after event prompt &lt;id&gt;”. They run as extra turns in the run's own session.
      </div>
      <div data-testid="feature-run-events" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {config.events.length > 0 && (
          <div style={{ display: "grid", gridTemplateColumns: "110px 210px 1fr 20px", gap: 6, ...hintStyle }}>
            <span>Id</span><span>When</span><span>Prompt</span><span />
          </div>
        )}
        {config.events.map((event, index) => (
          <div key={index} data-testid="feature-run-event-row" style={{ display: "grid", gridTemplateColumns: "110px 210px 1fr 20px", gap: 6, alignItems: "center" }}>
            <input aria-label="Event prompt id" value={event.id} onChange={(e) => set({ events: renameEventPromptAt(config.events, index, e.target.value) })} style={inputStyle} />
            <select aria-label="When" value={event.when} onChange={(e) => setEvent(index, { when: e.target.value as EventWhen })} style={inputStyle}>
              {whenOptions(config.events, event.id).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              {!whenOptions(config.events, event.id).some((o) => o.value === event.when) && <option value={event.when}>{event.when}</option>}
            </select>
            <input aria-label="Prompt" value={event.text} onChange={(e) => setEvent(index, { text: e.target.value })} style={inputStyle} />
            <button type="button" aria-label={`Remove ${event.id || "event prompt"}`} onClick={() => set({ events: config.events.filter((_, i) => i !== index) })}
              style={{ background: "none", border: "none", color: "#6c7086", cursor: "pointer", padding: 0 }}>
              <XMarkIcon style={{ width: 14, height: 14 }} />
            </button>
          </div>
        ))}
        <div role="group" aria-label="Quick add" style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <button type="button" data-testid="feature-run-add-event" onClick={() => set({ events: addEventPrompt(config.events) })} style={buttonStyle}>
            <PlusIcon style={{ width: 12, height: 12 }} /> Event prompt
          </button>
          <span style={hintStyle}>Quick add:</span>
          {QUICK_ADD.map((q) => (
            <button key={q.id} type="button" data-testid={`feature-run-quick-${q.id}`} onClick={() => set({ events: quickAdd(config.events, q.id) })} style={buttonStyle}>
              {q.id}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function GateRow({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <>
      <div>
        {label}
        {hint && <div style={hintStyle}>{hint}</div>}
      </div>
      {children}
    </>
  );
}

function StageRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <span>{label}</span>
      {children}
    </>
  );
}

