import { useState, type CSSProperties } from "react";
import { PlusIcon, XMarkIcon } from "@heroicons/react/24/outline";
import {
  addEventPrompt,
  DEFAULT_LIMITS,
  effectiveLimits,
  EVENT_SOURCE_LABELS,
  eventSubject,
  isSkipped,
  MODEL_SUGGESTIONS,
  FOREVER,
  MONITOR_MUTES,
  muteFor,
  noStepRuns,
  PHONE_LABELS,
  quickAdd,
  quickAddsFor,
  renameEventPromptAt,
  stepNotify,
  whenOptions,
  type EventWhen,
  type PhoneNotify,
  type Limits,
  type NotifyWhen,
  type PipelineConfig,
  type StepNotify,
  type StepState,
} from "../../domain/pipelines";
import { buttonStyle, inputStyle } from "../../schedules/styles";
import { DEFAULT_THRESHOLDS, THRESHOLD_LABELS, type SyncThresholds } from "../../domain/sync-monitor";
import { describeMuteKey } from "../../domain/pr-inbox";

const sectionLabel: CSSProperties = { display: "block", color: "#a6adc8", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.05em", margin: "12px 0 4px" };
const hintStyle: CSSProperties = { color: "#6c7086", fontSize: 11 };
const cardStyle: CSSProperties = { background: "#181825", border: "1px solid #313244", borderRadius: 6, padding: "8px 10px" };

interface Props {
  config: PipelineConfig;
  onChange: (config: PipelineConfig) => void;
  /** A run's steps: started ones can't be turned off any more. */
  stepStates?: Record<string, StepState>;
  /** How the trigger's subject is shown (a repository by its name). */
  subjectName?: (subject: string) => string;
}

const LIMIT_FIELDS: Array<[keyof Limits, string, string]> = [
  ["cap24h", "Event-triggered runs in 24 hours", "cap"],
  ["timeoutMinutes", "Minutes a step may run", "timeout"],
  ["keepRuns", "Past runs kept", "keep"],
];

/**
 * A pipeline's settings (ADR 064, after ADR 049's run settings): which steps
 * run and which gates wait for you, each prompt step's model, whether the
 * agent may stop and ask, phone notices, and event prompts. A thread that
 * runs on events also shows its trigger, its limits and each step's
 * notify-when (monitors), and a monitor thread its mutes and thresholds.
 */
export function PipelineConfigForm({ config, onChange, stepStates = {}, subjectName = (subject) => subject }: Props) {
  const [now] = useState(() => Date.now());
  const set = (patch: Partial<PipelineConfig>) => onChange({ ...config, ...patch });
  const mutes = config.template.trigger ? MONITOR_MUTES[config.template.trigger.event] : undefined;
  const steps = config.template.steps;
  const idle = noStepRuns(config);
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
          const label = step.type === "gate" ? `${step.label} — wait for me` : step.type === "notify" ? `${step.label} — notice, no agent` : step.label;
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
      {idle && <div role="alert" data-testid="pipeline-config-no-step" style={{ color: "#f38ba8", marginTop: 6 }}>{idle}</div>}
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

      {config.template.trigger && (
        <>
          <span style={sectionLabel}>Trigger</span>
          <label style={{ display: "flex", gap: 8, alignItems: "center", cursor: "pointer" }}>
            <input type="checkbox" data-testid="pipeline-config-trigger" checked={!!config.trigger}
              onChange={(e) => set({ trigger: e.target.checked ? { source: config.template.trigger!.event, subject: eventSubject(config.template, config.inputs) ?? "" } : null })} />
            On an event: {EVENT_SOURCE_LABELS[config.template.trigger.event]} about <code data-testid="pipeline-config-subject">{subjectName(eventSubject(config.template, config.inputs) ?? "")}</code>
          </label>
        </>
      )}
      {(() => {
        const limits = effectiveLimits(config);
        if (!limits) return null;
        return (
          <>
            <span style={sectionLabel}>Limits</span>
            <div data-testid="pipeline-config-limits" style={{ ...cardStyle, display: "grid", gridTemplateColumns: "1fr 90px", gap: "4px 10px", alignItems: "center" }}>
              <span>One run at a time</span><span style={hintStyle}>always</span>
              {LIMIT_FIELDS.map(([key, text, id]) => (
                <label key={key} style={{ display: "contents" }}>
                  <span>{text}</span>
                  <input type="number" min={1} data-testid={`pipeline-config-${id}`} aria-label={text} value={limits[key]}
                    onChange={(e) => set({ limits: { ...DEFAULT_LIMITS, ...limits, [key]: Number(e.target.value) } })}
                    onKeyDown={(e) => e.stopPropagation()} style={inputStyle} />
                </label>
              ))}
            </div>
          </>
        );
      })()}
      {mutes && (
        <>
          <span style={sectionLabel}>Mutes</span>
          <div style={{ ...hintStyle, marginBottom: 6 }}>
            {mutes.hours === null ? "A muted kind posts nothing until you unmute it." : `A muted kind posts nothing for ${mutes.hours} hours.`} Mute all on the Inbox still silences everything.
          </div>
          <div data-testid="pipeline-config-mutes" style={{ ...cardStyle, display: "grid", gridTemplateColumns: "1fr auto auto", gap: "4px 10px", alignItems: "center" }}>
            {[
              ...mutes.kinds,
              // Narrower mutes (Stop tracking in the Inbox): one gate outcome, one reviewer's vote…
              ...Object.entries(config.mutes ?? {})
                .filter(([key, until]) => until > now && !mutes.kinds.some((k) => k.id === key))
                .map(([key]) => ({ id: key, label: describeMuteKey(key) })),
            ].map((kind) => {
              const until = config.mutes?.[kind.id] ?? 0;
              const on = until > now;
              return (
                <div key={kind.id} style={{ display: "contents" }}>
                  <span>{kind.label}</span>
                  {on
                    ? <span data-testid={`pipeline-config-muted-${kind.id}`} style={hintStyle}>{until >= FOREVER ? "muted" : `muted until ${new Date(until).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}`}</span>
                    : <span />}
                  <button type="button" data-testid={`pipeline-config-mute-${kind.id}`} style={{ ...buttonStyle, padding: "1px 6px" }}
                    onClick={() => onChange(on ? muteFor(config, kind.id, Date.now(), null) : muteFor(config, kind.id, Date.now()))}>
                    {on ? "Unmute" : mutes.hours === null ? "Mute" : `Mute ${mutes.hours} h`}
                  </button>
                </div>
              );
            })}
          </div>
        </>
      )}
      {config.template.trigger?.event === "sync_problem" && (
        <>
          <span style={sectionLabel}>Thresholds</span>
          <div style={{ ...hintStyle, marginBottom: 6 }}>Empty: the default. Values exactly at a threshold don't alert.</div>
          <div data-testid="pipeline-config-thresholds" style={{ ...cardStyle, display: "grid", gridTemplateColumns: "1fr 90px", gap: "4px 10px", alignItems: "center" }}>
            {(Object.keys(DEFAULT_THRESHOLDS) as Array<keyof SyncThresholds>).map((key) => (
              <label key={key} style={{ display: "contents" }}>
                <span>{THRESHOLD_LABELS[key]}</span>
                <input type="number" min={0} data-testid={`pipeline-config-threshold-${key}`} aria-label={THRESHOLD_LABELS[key]}
                  placeholder={String(DEFAULT_THRESHOLDS[key])} value={config.thresholds?.[key] ?? ""}
                  onChange={(e) => {
                    const thresholds = { ...(config.thresholds ?? {}) };
                    if (e.target.value.trim() === "") delete thresholds[key];
                    else thresholds[key] = Number(e.target.value);
                    set({ thresholds });
                  }}
                  onKeyDown={(e) => e.stopPropagation()} style={inputStyle} />
              </label>
            ))}
          </div>
        </>
      )}
      {(config.template.trigger || Object.keys(config.stepNotify ?? {}).length > 0 || steps.some((st) => st.type === "prompt" && st.notify)) && (
        <>
          <span style={sectionLabel}>Notify</span>
          <div style={{ ...hintStyle, marginBottom: 6 }}>When a step posts its answer to the Inbox and your phone. A run whose steps notify nothing ends quietly.</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {steps.filter((st) => st.type === "prompt").map((step) => {
              const rule = stepNotify(config, step);
              const setRule = (next: StepNotify | null) => {
                const all = { ...(config.stepNotify ?? {}) };
                if (next) all[step.id] = next;
                else delete all[step.id];
                set({ stepNotify: all });
              };
              return (
                <div key={step.id} style={{ display: "grid", gridTemplateColumns: "1fr 150px 110px 110px", gap: 6, alignItems: "center" }}>
                  <span>{step.label}</span>
                  <select aria-label={`Notify for ${step.label}`} data-testid={`pipeline-config-notify-${step.id}`} value={rule?.when ?? ""}
                    onChange={(e) => setRule(e.target.value ? { ...(rule ?? {}), when: e.target.value as NotifyWhen } : null)} style={inputStyle}>
                    <option value="">At the run's end</option>
                    <option value="always">Always</option>
                    <option value="never">Never</option>
                    <option value="marker">When it starts with…</option>
                  </select>
                  {rule?.when === "marker" ? (
                    <>
                      <input aria-label={`Marker for ${step.label}`} data-testid={`pipeline-config-notify-marker-${step.id}`} placeholder="ISSUE:" value={rule.marker ?? ""}
                        onChange={(e) => setRule({ ...rule, marker: e.target.value })} onKeyDown={(e) => e.stopPropagation()} style={inputStyle} />
                      <input aria-label={`Quiet marker for ${step.label}`} data-testid={`pipeline-config-notify-quiet-${step.id}`} placeholder="Quiet: NO_ISSUE:" value={rule.quiet ?? ""}
                        onChange={(e) => setRule({ ...rule, quiet: e.target.value || undefined })} onKeyDown={(e) => e.stopPropagation()} style={inputStyle} />
                    </>
                  ) : <><span /><span /></>}
                </div>
              );
            })}
          </div>
        </>
      )}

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
