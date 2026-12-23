import { CheckCircleIcon, ExclamationTriangleIcon } from "@heroicons/react/24/outline";
import type { TemplateEntry } from "../../domain/pipelines";
import { WHEN_LABELS, type PipelineSetup, type PipelineWhen } from "../../domain/pipeline-setup";
import { inputStyle } from "../../schedules/styles";
import { FrequencyFields } from "./FrequencyFields";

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
}

const label = { display: "flex", flexDirection: "column", gap: 4, fontSize: 11, color: "#a6adc8" } as const;
const linkStyle = { background: "none", border: "none", padding: 0, color: "#89b4fa", cursor: "pointer", fontSize: 11, textAlign: "left", fontFamily: "inherit" } as const;

/**
 * Choosing a pipeline (ADR 064): a template, the inputs it declares, the step
 * to start from, and when it runs. Invalid template files are listed with
 * their errors and can't be chosen.
 */
export function PipelineSetupForm({ templates, value, onChange, startFrom = false, existing = {}, mainFromGoal = false, onOpenFile }: Props) {
  const entry = templates.find((t) => t.id === value.templateId);
  const template = entry?.template ?? null;
  const broken = templates.filter((t) => !t.template || t.errors.length > 0);
  const inputs = (template?.inputs ?? []).filter((input, i) => !(mainFromGoal && (input.main || (i === 0 && !template!.inputs.some((x) => x.main)))));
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
          onChange={(e) => onChange({ ...value, templateId: e.target.value, startAt: null })} style={inputStyle}>
          {templates.filter((t) => t.template && t.errors.length === 0).map((t) => (
            <option key={t.id} value={t.id}>{t.name}{t.builtin ? " (built-in)" : ""}</option>
          ))}
        </select>
      </label>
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
          {input.label}
          {input.multiline ? (
            <textarea data-testid={`pipeline-input-${input.id}`} rows={3} value={value.inputs[input.id] ?? ""}
              onChange={(e) => onChange({ ...value, inputs: { ...value.inputs, [input.id]: e.target.value } })}
              onKeyDown={(e) => e.stopPropagation()} style={{ ...inputStyle, resize: "vertical" }} />
          ) : (
            <input data-testid={`pipeline-input-${input.id}`} value={value.inputs[input.id] ?? ""}
              onChange={(e) => onChange({ ...value, inputs: { ...value.inputs, [input.id]: e.target.value } })}
              onKeyDown={(e) => e.stopPropagation()} style={inputStyle} />
          )}
        </label>
      ))}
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
          {(Object.keys(WHEN_LABELS) as PipelineWhen[]).map((when) => (
            <label key={when} style={{ display: "inline-flex", gap: 4, alignItems: "center", cursor: "pointer" }}>
              <input type="radio" data-testid={`pipeline-when-${when}`} name="pipeline-when" checked={value.when === when}
                onChange={() => onChange({ ...value, when, startAt: when === "now" ? value.startAt : null })} />
              {WHEN_LABELS[when]}
            </label>
          ))}
        </div>
      </div>
      {value.when === "schedule" && <FrequencyFields value={value.frequency} onChange={(frequency) => onChange({ ...value, frequency })} />}
    </div>
  );
}
