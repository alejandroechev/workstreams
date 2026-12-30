import { useState } from "react";
import { CheckCircleIcon, ClipboardDocumentIcon, ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import { writeTextToClipboard } from "../../domain/clipboard";
import { EVENT_CHOICES, EVENT_SOURCE_LABELS, eventSubject, mainInput, type EventSource, type EventTrigger, type TemplateEntry, type TemplateInput } from "../../domain/pipelines";
import { chooseTemplate, WHEN_CHOICES, WHEN_LABELS, type PipelineSetup } from "../../domain/pipeline-setup";
import { inputStyle } from "../../schedules/styles";
import { FrequencyFields } from "./FrequencyFields";
import { parseSchedule, scheduleLabel } from "../../domain/pipeline-digest";

interface Props {
  templates: TemplateEntry[];
  value: PipelineSetup;
  onChange: (next: PipelineSetup) => void;
  /** Offer "Start from" (a conversation turning into a pipeline, C3). */
  startFrom?: boolean;
  /** Per step, the files it produces that the session already has. */
  existing?: Record<string, string[]>;
  /** Hide the main input: it is the Start dialog's goal box. */
  mainFromGoal?: boolean;
  /** Opens a template file in the app's file editor (D3). */
  onOpenFile?: (path: string) => void;
  /** The repositories a `project` input chooses from. */
  projects?: Array<{ id: string; name: string }>;
}

const label = { display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "#a6adc8" } as const;
const linkStyle = { background: "none", border: "none", padding: 0, color: "#89b4fa", cursor: "pointer", fontSize: 11, textAlign: "left", fontFamily: "inherit" } as const;

/**
 * Choosing a pipeline (ADR 064): a template, the inputs it declares, the step
 * to start from, and when it runs. Invalid template files are listed with
 * their errors and can't be chosen.
 */
export function PipelineSetupForm({ templates, value, onChange, startFrom = false, existing = {}, mainFromGoal = false, onOpenFile, projects }: Props) {
  const entry = templates.find((t) => t.id === value.templateId);
  const template = entry?.template ?? null;
  const broken = templates.filter((t) => !t.template || t.errors.length > 0);
  const main = template ? mainInput(template) : undefined;
  const inputs = (template?.inputs ?? []).filter((input) => !(mainFromGoal && input === main));
  const reachedStart = (id: string) => {
    if (!value.startAt || !template) return true;
    const ids = template.steps.map((s) => s.id);
    return ids.indexOf(id) >= ids.indexOf(value.startAt);
  };
  return (
    <div data-testid="pipeline-setup" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <label style={label}>
        Template
        <select data-testid="pipeline-template" value={value.templateId}
          onChange={(e) => onChange(chooseTemplate(value, templates, e.target.value))} style={inputStyle}>
          {templates.filter((t) => t.template && t.errors.length === 0).map((t) => (
            <option key={t.id} value={t.id}>{t.name} · {t.id}{t.builtin ? " (built-in)" : ""}</option>
          ))}
        </select>
      </label>
      {entry && <TemplateId key={entry.id} id={entry.id} />}
      {template?.description && <div style={{ fontSize: 11, color: "#7f849c" }}>{template.description}</div>}
      {entry?.path && !entry.builtin && onOpenFile && (
        <button type="button" data-testid="pipeline-template-open" onClick={() => onOpenFile(entry.path!)} style={linkStyle}>Edit {entry.path}</button>
      )}
      {broken.length > 0 && (
        <div data-testid="pipeline-template-errors" style={{ fontSize: 11, color: "#f9e2af" }}>
          {broken.map((t) => (
            <div key={t.id} data-testid={`pipeline-template-error-${t.id}`} style={{ display: "flex", gap: 4 }}>
              <ExclamationTriangleIcon style={{ width: 13, height: 13, flexShrink: 0 }} />
              <span>{t.path ?? t.id}: {t.errors.join(" ")}</span>
              {t.path && onOpenFile && <button type="button" data-testid={`pipeline-template-fix-${t.id}`} onClick={() => onOpenFile(t.path!)} style={linkStyle}>Edit</button>}
            </div>
          ))}
        </div>
      )}
      {inputs.map((input) => (
        <label key={input.id} style={label}>
          {input.label}{input.optional && " (optional)"}
          <InputField input={input} value={value.inputs[input.id] ?? input.default ?? ""} projects={projects}
            onChange={(text) => onChange({ ...value, inputs: { ...value.inputs, [input.id]: text } })} />
        </label>
      ))}
      {template?.topic && (
        <div data-testid="pipeline-template-topic" style={{ fontSize: 11, color: "#7f849c" }}>Its workstream goes to the topic “{template.topic}”.</div>
      )}
      {startFrom && value.when === "now" && template && template.steps.length > 1 && (
        <div data-testid="pipeline-start-from" style={label}>
          Start from
          <ol style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 2 }}>
            {template.steps.map((step) => {
              const files = existing[step.id] ?? [];
              const skipped = !reachedStart(step.id);
              return (
                <li key={step.id} data-testid={`pipeline-start-step-${step.id}`} data-skipped={skipped ? "true" : "false"} style={{ color: skipped ? "#6c7086" : "#cdd6f4" }}>
                  <label style={{ display: "inline-flex", gap: 6, alignItems: "center", cursor: "pointer" }}>
                    <input type="radio" name="pipeline-start-at" checked={(value.startAt ?? template.steps[0].id) === step.id}
                      onChange={() => onChange({ ...value, startAt: step.id === template.steps[0].id ? null : step.id })} />
                    {step.label}{step.type === "gate" ? " (gate)" : ""}{skipped ? " — skipped" : ""}
                  </label>
                  {files.length > 0 && (
                    <span data-testid={`pipeline-existing-${step.id}`} style={{ marginLeft: 8, color: "#a6e3a1", display: "inline-flex", gap: 3, alignItems: "center" }}>
                      <CheckCircleIcon style={{ width: 12, height: 12 }} />
                      {files.map((f) => f.split("/").pop()).join(", ")} exists
                    </span>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      )}
      <div role="radiogroup" aria-label="When it runs" style={label}>
        When it runs
        <div style={{ display: "flex", gap: 12, color: "#cdd6f4", fontSize: 12 }}>
          {WHEN_CHOICES.map((when) => (
            <label key={when} style={{ display: "inline-flex", gap: 4, alignItems: "center", cursor: "pointer" }}>
              <input type="radio" data-testid={`pipeline-when-${when}`} name="pipeline-when" checked={value.when === when}
                onChange={() => onChange({
                  ...value, when, startAt: when === "now" ? value.startAt : null,
                  ...(when === "event" && !template?.trigger ? { trigger: value.trigger ?? { source: EVENT_CHOICES[0], subject: "" } } : {}),
                })} />
              {WHEN_LABELS[when]}
            </label>
          ))}
        </div>
      </div>
      {value.when === "schedule" && <FrequencyFields value={value.frequency} onChange={(frequency) => onChange({ ...value, frequency })} />}
      {value.when === "event" && template && !template.trigger && value.trigger && (
        <EventPicker value={value.trigger} onChange={(trigger) => onChange({ ...value, trigger })} projects={projects} />
      )}
      {value.when === "event" && template?.trigger && (
        <div data-testid="pipeline-event-trigger" style={{ fontSize: 11, color: "#a6adc8" }}>
          Runs on {EVENT_SOURCE_LABELS[template.trigger.event]}
          {(() => {
            const subject = eventSubject(template, Object.fromEntries(template.inputs.map((i) => [i.id, value.inputs[i.id] ?? i.default ?? ""])));
            return subject ? <> about <code data-testid="pipeline-event-subject">{subject}</code></> : null;
          })()}
          , batched while a run goes or it is in another mode.
        </div>
      )}
    </div>
  );
}

const capital = (text: string) => text[0].toUpperCase() + text.slice(1);

/** The event that starts a template without a trigger, and what to watch. */
function EventPicker({ value, onChange, projects }: { value: EventTrigger; onChange: (next: EventTrigger) => void; projects?: Array<{ id: string; name: string }> }) {
  const repository = value.source === "pr_event";
  return (
    <>
      <label style={label}>
        Event
        <select data-testid="pipeline-event-source" value={value.source} onChange={(e) => onChange({ source: e.target.value as EventSource, subject: "" })} style={inputStyle}>
          {EVENT_CHOICES.map((source) => <option key={source} value={source}>{capital(EVENT_SOURCE_LABELS[source])}</option>)}
        </select>
      </label>
      <label style={label}>
        {repository ? "Repository" : "Pipeline link"}
        <InputField testId="pipeline-event-watch" input={{ id: "watch", label: "", kind: repository ? "project" : "text" }} value={value.subject} projects={projects}
          onChange={(subject) => onChange({ ...value, subject })} />
      </label>
      <div data-testid="pipeline-event-help" style={{ fontSize: 11, color: "#a6adc8" }}>
        {repository ? "Comments, votes, gates and closures on the pull requests you review or opened. " : "Failed runs on its default branch. "}
        The event&apos;s details are added to the first step. Events that arrive during a run start the next one.
      </div>
    </>
  );
}

/** What an agent's prompt calls the template (`template=<id>`), to copy. */
function TemplateId({ id }: { id: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 11, color: "#7f849c" }}>
      Id for agents: <code data-testid="pipeline-template-id" style={{ color: "#cdd6f4", userSelect: "text" }}>{id}</code>
      <button type="button" data-testid="pipeline-template-copy-id" title="Copy the id" aria-label="Copy the id"
        onClick={() => void writeTextToClipboard(id).then(() => setCopied(true)).catch(() => {})} style={{ ...linkStyle, display: "inline-flex", gap: 3, alignItems: "center" }}>
        <ClipboardDocumentIcon style={{ width: 13, height: 13 }} />{copied && "Copied"}
      </button>
    </div>
  );
}

/** One input: a choice, a repository, a failure report's schedule, a secret, or text. */
function InputField({ input, value, onChange, projects, testId = `pipeline-input-${input.id}` }: { testId?: string; input: TemplateInput; value: string; onChange: (text: string) => void; projects?: Array<{ id: string; name: string }> }) {
  if (input.options) {
    return (
      <select data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} style={inputStyle}>
        {input.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    );
  }
  if (input.kind === "project" && projects) {
    return (
      <select data-testid={testId} value={value} onChange={(e) => onChange(e.target.value)} style={inputStyle}>
        <option value="">Choose a repository</option>
        {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    );
  }
  if (input.kind === "schedule") {
    const read = value.trim() ? parseSchedule(value) : null;
    return (
      <span style={{ display: "inline-flex", gap: 8, alignItems: "center", flex: 1 }}>
        <input data-testid={testId} type="text" value={value} placeholder="4h, 2d@09:00 or weekly:mon,thu@09:00" onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => e.stopPropagation()} style={inputStyle} />
        {read && (
          <span data-testid={`${testId}-label`} style={{ fontSize: 11, color: read.ok ? "#a6adc8" : "#f38ba8" }}>
            {read.ok ? scheduleLabel(read.value) : read.error}
          </span>
        )}
      </span>
    );
  }
  if (input.multiline) {
    return (
      <textarea data-testid={testId} rows={3} value={value} onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => e.stopPropagation()} style={{ ...inputStyle, resize: "vertical" }} />
    );
  }
  return (
    <input data-testid={testId} type={input.secret ? "password" : "text"} value={value} onChange={(e) => onChange(e.target.value)}
      onKeyDown={(e) => e.stopPropagation()} style={inputStyle} />
  );
}
