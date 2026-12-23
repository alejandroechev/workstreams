import type { CSSProperties } from "react";
import { PlusIcon, XMarkIcon } from "@heroicons/react/24/outline";
import {
  addEventPrompt,
  isSkipped,
  MODEL_SUGGESTIONS,
  PHONE_LABELS,
  quickAdd,
  quickAddsFor,
  renameEventPromptAt,
  whenOptions,
  type EventWhen,
  type PhoneNotify,
  type PipelineConfig,
  type StepState,
} from "../../domain/pipelines";
import { buttonStyle, inputStyle } from "../../schedules/styles";

const sectionLabel: CSSProperties = { display: "block", color: "#a6adc8", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.05em", margin: "12px 0 4px" };
const hintStyle: CSSProperties = { color: "#6c7086", fontSize: 11 };
const cardStyle: CSSProperties = { background: "#181825", border: "1px solid #313244", borderRadius: 6, padding: "8px 10px" };

interface Props {
  config: PipelineConfig;
  onChange: (config: PipelineConfig) => void;
  /** A run's steps: started ones can't be turned off any more. */
  stepStates?: Record<string, StepState>;
}

/**
 * A pipeline's settings (ADR 064, after ADR 049's run settings): which steps
 * run and which gates wait for you, each prompt step's model, whether the
 * agent may stop and ask, phone notices, and event prompts.
 */
export function PipelineConfigForm({ config, onChange, stepStates = {} }: Props) {
  const set = (patch: Partial<PipelineConfig>) => onChange({ ...config, ...patch });
  const steps = config.template.steps;
  const setEvent = (index: number, patch: Partial<{ when: EventWhen; text: string }>) =>
    set({ events: config.events.map((e, i) => (i === index ? { ...e, ...patch } : e)) });
  return (
    <div data-testid="pipeline-config-form" style={{ fontSize: 12 }}>
      <span style={sectionLabel}>Steps</span>
      <div style={{ ...cardStyle, display: "grid", gridTemplateColumns: "1fr auto 170px", gap: "4px 10px", alignItems: "center" }}>
        <span style={hintStyle}>Step</span>
        <span style={hintStyle}>On</span>
        <span style={hintStyle}>Model</span>
        {steps.map((step) => {
          const started = (stepStates[step.id] ?? "not_started") !== "not_started";
          const fixed = step.optional === false;
          const label = step.type === "gate" ? `${step.label} — wait for me` : step.label;
          return (
            <div key={step.id} style={{ display: "contents" }} data-testid={`pipeline-config-step-${step.id}`}>
              <span>{label}</span>
              <input type="checkbox" aria-label={`Run ${label}`} data-testid={`pipeline-config-on-${step.id}`} checked={!isSkipped(config, step)}
                disabled={fixed || started} title={fixed ? "This step always runs." : started ? "It has started." : ""}
                onChange={(e) => set({ skip: { ...config.skip, [step.id]: !e.target.checked } })} />
              {step.type === "prompt" ? (
                <input aria-label={`Model for ${step.label}`} list="pipeline-models" placeholder={step.model ?? "Run's model"}
                  value={config.stepModels[step.id] ?? ""}
                  onChange={(e) => {
                    const stepModels = { ...config.stepModels };
                    if (e.target.value.trim()) stepModels[step.id] = e.target.value;
                    else delete stepModels[step.id];
                    set({ stepModels });
                  }}
                  style={{ ...inputStyle, width: "100%", boxSizing: "border-box" }} />
              ) : <span />}
            </div>
          );
        })}
      </div>
      <datalist id="pipeline-models">{MODEL_SUGGESTIONS.map((m) => <option key={m} value={m} />)}</datalist>
      <label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8 }}>
        <span style={{ width: 110, color: "#a6adc8" }}>Run's model</span>
        <input aria-label="Run's model" data-testid="pipeline-config-model" list="pipeline-models" placeholder="Project default" value={config.model ?? ""}
          onChange={(e) => set({ model: e.target.value.trim() ? e.target.value : null })} style={{ ...inputStyle, flex: 1 }} />
      </label>
      <label style={{ display: "flex", gap: 8, alignItems: "center", marginTop: 8, cursor: "pointer" }}>
        <input type="checkbox" data-testid="pipeline-config-may-ask" checked={config.agentMayAsk} onChange={(e) => set({ agentMayAsk: e.target.checked })} />
        Let the agent stop and ask me <span style={hintStyle}>— off: it decides, and logs the assumption</span>
      </label>

      <span style={sectionLabel}>Phone notifications</span>
      <div role="radiogroup" aria-label="Phone notifications" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        {(Object.keys(PHONE_LABELS) as PhoneNotify[]).map((value) => (
          <label key={value} style={{ display: "flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
            <input type="radio" name="pipeline-phone" data-testid={`pipeline-config-phone-${value}`} checked={config.phone === value} onChange={() => set({ phone: value })} />
            {PHONE_LABELS[value]}
          </label>
        ))}
      </div>

      <span style={sectionLabel}>Event prompts</span>
      <div style={{ ...hintStyle, marginBottom: 6 }}>
        Your “after X, do Y” instructions. Each has an id, so another can run “after event prompt &lt;id&gt;”. They run as extra turns on the session.
      </div>
      <div data-testid="pipeline-config-events" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {config.events.map((event, index) => {
          const options = whenOptions(config.events, steps, event.id);
          return (
            <div key={index} data-testid="pipeline-config-event" style={{ display: "grid", gridTemplateColumns: "110px 190px 1fr 20px", gap: 6, alignItems: "center" }}>
              <input aria-label="Event prompt id" value={event.id} onChange={(e) => set({ events: renameEventPromptAt(config.events, index, e.target.value) })} style={inputStyle} />
              <select aria-label="When" value={event.when} onChange={(e) => setEvent(index, { when: e.target.value as EventWhen })} style={inputStyle}>
                {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                {!options.some((o) => o.value === event.when) && <option value={event.when}>{event.when}</option>}
              </select>
              <input aria-label="Prompt" value={event.text} onChange={(e) => setEvent(index, { text: e.target.value })} onKeyDown={(e) => e.stopPropagation()} style={inputStyle} />
              <button type="button" aria-label={`Remove ${event.id || "event prompt"}`} onClick={() => set({ events: config.events.filter((_, i) => i !== index) })}
                style={{ background: "none", border: "none", color: "#6c7086", cursor: "pointer", padding: 0 }}>
                <XMarkIcon style={{ width: 14, height: 14 }} />
              </button>
            </div>
          );
        })}
        <div role="group" aria-label="Quick add" style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
          <button type="button" data-testid="pipeline-config-add-event" onClick={() => set({ events: addEventPrompt(config.events) })} style={buttonStyle}>
            <PlusIcon style={{ width: 12, height: 12 }} /> Event prompt
          </button>
          <span style={hintStyle}>Quick add:</span>
          {quickAddsFor(steps).map((q) => (
            <button key={q.id} type="button" data-testid={`pipeline-config-quick-${q.id}`} onClick={() => set({ events: quickAdd(config.events, q.id) })} style={buttonStyle}>{q.id}</button>
          ))}
        </div>
      </div>
    </div>
  );
}
