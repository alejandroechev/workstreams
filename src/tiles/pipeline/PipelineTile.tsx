/**
 * The Pipeline view (ADR 064): a Pipeline workstream's main tile. It shows the
 * template's steps and their status, the current step's agent messages, the
 * gate waiting for you, the schedule and the past runs, with the plan graph
 * when a step made a plan. With no pipeline chosen yet, it asks for one: a
 * template, its inputs, where to start (earlier steps' files shown) and when.
 */
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { AdjustmentsHorizontalIcon, ArrowPathIcon, BookmarkSquareIcon, PauseIcon, PlayIcon, StopIcon, PencilSquareIcon } from "@heroicons/react/24/outline";
import { useBackend } from "../../backend/context";
import type { SessionTodo, SessionTodoDep } from "../../backend/types";
import { runHeadline, type PipelineRun, type PipelineRunDetail } from "../../domain/pipeline-engine";
import { defaultConfig, EVENT_SOURCE_LABELS, eventStatus, STEP_STATE_LABELS, templateFromRun, validateConfig, type PipelineConfig, type PipelineSettings, type StoredMonitorEvent, type TemplateEntry } from "../../domain/pipelines";
import { applySetup, defaultSetup, setupProblem, type PipelineSetup } from "../../domain/pipeline-setup";
import { describeFrequency, formatNextRun } from "../../domain/schedules";
import { buttonStyle } from "../../schedules/styles";
import { PipelineGateBanner } from "./PipelineGateBanner";
import { PipelineRunLog } from "./PipelineRunLog";
import { PipelineSetupForm } from "./PipelineSetupForm";
import { PipelineConfigForm } from "./PipelineConfigForm";

const FeatureGraph = lazy(() => import("../feature-run/FeatureGraph"));

interface Props {
  tileId: string;
  workstreamId: string;
  /** Opens the Plan tile on what a gate reviews. */
  onOpenReview?: (review: string, sessionId: string) => void;
  /** Opens a template file in the app's file editor. */
  onOpenFile?: (path: string) => void;
}

const STATE_COLORS: Record<string, string> = {
  not_started: "#6c7086",
  running: "#89b4fa",
  waiting: "#f9e2af",
  done: "#a6e3a1",
  failed: "#f38ba8",
  skipped: "#585b70",
};

const toolbarButton = { ...buttonStyle, padding: "3px 7px" };
const icon = { width: 13, height: 13 };

/** The settings to edit: the current run's, with what a run never changes (its inputs and trigger) as the next run will have it. */
function draftOf(saved: PipelineConfig, current: PipelineRun | null): PipelineConfig {
  return current ? { ...current.config, inputs: saved.inputs, trigger: saved.trigger } : saved;
}

export function PipelineTile({ tileId, workstreamId, onOpenReview, onOpenFile }: Props) {
  const backend = useBackend();
  const port = backend.pipelines();
  const [templates, setTemplates] = useState<TemplateEntry[]>([]);
  const [settings, setSettings] = useState<PipelineSettings | null | undefined>(undefined);
  const [runs, setRuns] = useState<PipelineRun[]>([]);
  const [events, setEvents] = useState<StoredMonitorEvent[]>([]);
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([]);
  const [shown, setShown] = useState<string | null>(null);
  const [detail, setDetail] = useState<PipelineRunDetail | null>(null);
  const [editing, setEditing] = useState(false);
  const [setup, setSetup] = useState<PipelineSetup>(defaultSetup());
  const [existing, setExisting] = useState<Record<string, string[]>>({});
  const [todos, setTodos] = useState<{ todos: SessionTodo[]; deps: SessionTodoDep[] }>({ todos: [], deps: [] });
  const [error, setError] = useState<string | null>(null);
  /** Why the saved settings can't be read; null when they can. */
  const [unreadable, setUnreadable] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  /** Bumped by every run event: log lines and todo changes don't move a run's updatedAt. */
  const [progress, setProgress] = useState(0);
  /** The settings being edited: the current run's, else the next run's. */
  const [draft, setDraft] = useState<PipelineConfig | null>(null);
  /** The name being typed for "Save as template"; null when the field is closed. */
  const [templateName, setTemplateName] = useState<string | null>(null);

  /** What a trigger watches, as shown: a repository by its name. */
  const subjectName = (subject: string) => projects.find((p) => p.id === subject)?.name ?? subject;

  const load = useCallback(async () => {
    // Settings that can't be read: say why, and offer to choose again.
    let why: string | null = null;
    const saved = port.settings(workstreamId).catch((e: unknown) => {
      why = `This pipeline's settings can't be read: ${e instanceof Error ? e.message : String(e)}`;
      return null;
    });
    const [list, s, r, e] = await Promise.all([port.templates(), saved, port.runs(workstreamId), port.events(workstreamId)]);
    setNow(Date.now());
    setTemplates(list);
    setSettings(s);
    setUnreadable(why);
    setRuns(r);
    setEvents(e);
  }, [port, workstreamId]);

  useEffect(() => {
    let live = true;
    void backend.listProjects().then((list) => live && setProjects(list.map((p) => ({ id: p.id, name: p.name })))).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [backend]);

  useEffect(() => {
    void load().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    let off: (() => void) | null = null;
    let gone = false;
    void listen<{ id: string }>("pipeline-run", () => {
      setProgress((n) => n + 1);
      void load().catch(() => undefined);
    }).then((u) => (gone ? u() : (off = u)));
    const unlistenState = listen("state-changed", () => void load().catch(() => undefined));
    return () => {
      gone = true;
      off?.();
      void unlistenState.then((u) => u());
    };
  }, [load]);

  const current = runs.find((r) => r.status !== "done" && r.status !== "stopped") ?? null;
  const viewing = runs.find((r) => r.id === shown) ?? current ?? runs[0] ?? null;

  useEffect(() => {
    if (!viewing) {
      setDetail(null);
      return;
    }
    let live = true;
    void port.run(viewing.id).then((d) => live && setDetail(d)).catch(() => undefined);
    void Promise.all([backend.listSessionTodos(viewing.sessionId), backend.listSessionTodoDeps(viewing.sessionId)])
      .then(([t, d]) => live && setTodos({ todos: t, deps: d }))
      .catch(() => live && setTodos({ todos: [], deps: [] }));
    return () => {
      live = false;
    };
  }, [port, backend, viewing?.id, viewing?.updatedAt, progress]); // eslint-disable-line react-hooks/exhaustive-deps

  const choosing = settings === null || editing;
  useEffect(() => {
    if (!choosing) return;
    const template = templates.find((t) => t.id === setup.templateId)?.template;
    if (!template) return;
    void port.existingFiles(workstreamId, defaultConfig(template, setup.inputs))
      .then(setExisting).catch(() => setExisting({}));
  }, [choosing, port, workstreamId, templates, setup.templateId, setup.inputs]);

  const act = async (action: () => Promise<unknown>) => {
    setError(null);
    try {
      await action();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const startEditing = () => {
    if (settings) {
      setSetup({
        templateId: settings.config.template.id,
        inputs: settings.config.inputs,
        startAt: null,
        when: settings.config.trigger ? "event" : settings.frequency ? "schedule" : "manual",
        frequency: settings.frequency ?? defaultSetup().frequency,
        trigger: settings.config.template.trigger ? null : settings.config.trigger,
      });
    }
    setEditing(true);
  };

  const run = detail?.run ?? viewing;
  const steps = useMemo(() => run?.config.template.steps ?? settings?.config.template.steps ?? [], [run, settings]);
  const working = !!run?.engine.running;

  if (settings === undefined) return <div style={{ padding: 16, color: "#6c7086", fontSize: 12 }}>Loading…</div>;

  if (choosing) {
    const problem = setupProblem(setup, templates);
    return (
      <div data-testid={`pipeline-tile-${tileId}`} style={{ height: "100%", overflow: "auto", padding: 14, color: "#cdd6f4", boxSizing: "border-box" }}>
        <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 10 }}>{settings ? "Change the pipeline" : "Choose a pipeline"}</div>
        <PipelineSetupForm templates={templates} value={setup} onChange={setSetup} startFrom existing={existing} onOpenFile={onOpenFile} projects={projects} />
        {(error ?? unreadable) && <div role="alert" style={{ color: "#f38ba8", fontSize: 12, marginTop: 8 }}>{error ?? unreadable}</div>}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 12 }}>
          {settings && <button type="button" onClick={() => setEditing(false)} style={buttonStyle}>Cancel</button>}
          <button type="button" data-testid="pipeline-setup-save" disabled={!!problem || !!current} title={current ? "Stop the current run first." : problem ?? ""}
            onClick={() => void act(async () => {
              await applySetup(port, workstreamId, setup, templates, settings?.config);
              setEditing(false);
            })}
            style={{ ...buttonStyle, background: "#89b4fa", color: "#11111b", opacity: problem || current ? 0.5 : 1 }}>
            {setup.when === "now" ? "Start" : "Save"}
          </button>
        </div>
      </div>
    );
  }

  const headline = run ? runHeadline(run) : "Not run yet";
  return (
    <div data-testid={`pipeline-tile-${tileId}`} style={{ height: "100%", display: "flex", flexDirection: "column", color: "#cdd6f4", overflow: "hidden" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 10px", borderBottom: "1px solid #313244", flexWrap: "wrap" }}>
        <b style={{ fontSize: 13 }} data-testid="pipeline-template-name">{settings!.config.template.name}</b>
        <span data-testid="pipeline-headline" style={{ fontSize: 11, color: run?.status === "waiting" ? "#f9e2af" : "#a6adc8" }}>{headline}</span>
        <span data-testid="pipeline-schedule" style={{ fontSize: 11, color: "#7f849c" }}>
          {settings!.config.trigger
            ? `On ${EVENT_SOURCE_LABELS[settings!.config.trigger.source]} about ${subjectName(settings!.config.trigger.subject)}${settings!.paused ? " · paused" : ""}${settings!.lastError ? ` · ${settings!.lastError}` : ""}`
            : settings!.frequency
              ? `${describeFrequency(settings!.frequency)} · ${settings!.paused ? "paused" : `next ${formatNextRun(settings!.nextRunAt, now)}`}${settings!.lastResult === "skipped" && settings!.lastError ? ` · ${settings!.lastError}` : ""}`
              : "Runs when you press Run"}
        </span>
        <span style={{ flex: 1 }} />
        {!current && (
          <button type="button" data-testid="pipeline-run-now" onClick={() => void act(() => port.runNow(workstreamId))} style={toolbarButton}>
            <PlayIcon style={icon} /> Run now
          </button>
        )}
        {current?.engine.paused && current.status === "running" && (
          <button type="button" data-testid="pipeline-continue" onClick={() => void act(() => port.continueRun(current.id))} style={toolbarButton}>
            <ArrowPathIcon style={icon} /> Go on
          </button>
        )}
        {current && !current.engine.gate && (
          <button type="button" data-testid="pipeline-stop-run" onClick={() => void act(() => port.stop(current.id))} style={{ ...toolbarButton, color: "#f38ba8" }}>
            <StopIcon style={icon} /> Stop run
          </button>
        )}
        {(settings!.frequency || settings!.config.trigger) && (
          <button type="button" data-testid="pipeline-pause-schedule" onClick={() => void act(() => port.pauseSchedule(workstreamId, !settings!.paused))} style={toolbarButton}>
            {settings!.paused ? <PlayIcon style={icon} /> : <PauseIcon style={icon} />} {settings!.paused ? "Resume" : "Pause"} {settings!.frequency ? "schedule" : "events"}
          </button>
        )}
        <button type="button" data-testid="pipeline-settings" title="Steps, gates, models, phone and event prompts"
          onClick={() => setDraft(structuredClone(draftOf(settings!.config, current)))} style={toolbarButton}>
          <AdjustmentsHorizontalIcon style={icon} /> Settings
        </button>
        <button type="button" data-testid="pipeline-edit" disabled={!!current} title={current ? "Stop the current run first." : "Change the template, inputs or schedule"} onClick={startEditing} style={{ ...toolbarButton, opacity: current ? 0.5 : 1 }}>
          <PencilSquareIcon style={icon} /> Change
        </button>
        {run && (
          <button type="button" data-testid="pipeline-save-template" title="Save these steps as a reusable template" style={toolbarButton}
            onClick={() => setTemplateName(`${run.config.template.name} (copy)`)}>
            <BookmarkSquareIcon style={icon} /> Save as template
          </button>
        )}
      </div>
      {error && <div role="alert" style={{ color: "#f38ba8", fontSize: 12, padding: "6px 10px" }}>{error}</div>}
      {run && templateName !== null && (
        <form data-testid="pipeline-template-name-form" style={{ display: "flex", gap: 8, alignItems: "center", padding: "6px 10px", borderBottom: "1px solid #313244", fontSize: 12 }}
          onSubmit={(e) => {
            e.preventDefault();
            const name = templateName.trim();
            if (!name) return;
            const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
            void act(async () => {
              setNotice(`Saved ${await port.saveTemplate(templateFromRun(run.config, id, name))}`);
              setTemplateName(null);
            });
          }}>
          <label htmlFor={`pipeline-template-name-${tileId}`}>Template name</label>
          <input id={`pipeline-template-name-${tileId}`} data-testid="pipeline-template-name-input" autoFocus value={templateName}
            onChange={(e) => setTemplateName(e.target.value)}
            style={{ flex: 1, background: "#181825", color: "#cdd6f4", border: "1px solid #45475a", borderRadius: 4, padding: "3px 6px" }} />
          <button type="button" onClick={() => setTemplateName(null)} style={buttonStyle}>Cancel</button>
          <button type="submit" data-testid="pipeline-template-name-save" disabled={!templateName.trim()} style={{ ...buttonStyle, background: "#89b4fa", color: "#11111b" }}>Save</button>
        </form>
      )}
      {draft && (
        <div data-testid="pipeline-settings-panel" style={{ padding: "4px 12px 10px", borderBottom: "1px solid #313244", maxHeight: "55%", overflow: "auto" }}>
          <PipelineConfigForm config={draft} onChange={setDraft} stepStates={current?.engine.steps} subjectName={subjectName} />
          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 10 }}>
            <button type="button" onClick={() => setDraft(null)} style={buttonStyle}>Cancel</button>
            <button type="button" data-testid="pipeline-settings-save" style={{ ...buttonStyle, background: "#89b4fa", color: "#11111b" }}
              onClick={() => void act(async () => {
                const problems = validateConfig(draft);
                if (problems.length > 0) throw new Error(problems.join(" "));
                // The current run takes the change now; the next run starts with it too.
                if (current) await port.updateConfig(current.id, draft);
                await port.setSettings(workstreamId, draft);
                setDraft(null);
              })}>
              Save
            </button>
          </div>
        </div>
      )}
      {notice && <div data-testid="pipeline-notice" style={{ color: "#a6e3a1", fontSize: 12, padding: "6px 10px" }}>{notice}</div>}
      {run?.engine.gate && run.id === current?.id && (
        <PipelineGateBanner
          gate={run.engine.gate}
          onApprove={() => act(() => port.approve(run.id, run.engine.gate!.id))}
          onRequestChanges={(text) => act(() => port.requestChanges(run.id, text, run.engine.gate!.id))}
          onAnswer={(text) => act(() => port.answer(run.id, text, run.engine.gate!.id))}
          onRetry={() => act(() => port.retry(run.id, run.engine.gate!.id))}
          onResume={(text) => act(() => port.resume(run.id, text, run.engine.gate!.id))}
          onStop={() => act(() => port.stop(run.id))}
          onOpenReview={onOpenReview ? (review) => onOpenReview(review, run.sessionId) : undefined}
        />
      )}
      <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
        <div style={{ width: 220, borderRight: "1px solid #313244", overflow: "auto", padding: "8px 0", flexShrink: 0 }}>
          <ol data-testid="pipeline-steps" style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {steps.map((step, i) => {
              const state = run?.engine.steps[step.id] ?? "not_started";
              return (
                <li key={step.id} data-testid={`pipeline-step-${step.id}`} data-state={state}
                  style={{ display: "flex", gap: 6, alignItems: "center", padding: "3px 10px", fontSize: 12 }}>
                  <span style={{ color: "#585b70", width: 16, textAlign: "right" }}>{i + 1}</span>
                  <span style={{ flex: 1, color: state === "skipped" ? "#6c7086" : "#cdd6f4" }}>{step.label}{step.type === "gate" ? " ◆" : step.type === "notify" ? " (notice)" : ""}</span>
                  <span style={{ fontSize: 10, color: STATE_COLORS[state] }}>{STEP_STATE_LABELS[state]}</span>
                </li>
              );
            })}
          </ol>
          {runs.length > 0 && (
            <div data-testid="pipeline-runs" style={{ marginTop: 12, borderTop: "1px solid #313244", padding: "8px 10px 0" }}>
              <div style={{ fontSize: 10, color: "#a6adc8", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 4 }}>Runs</div>
              {runs.map((r) => (
                <button key={r.id} type="button" data-testid={`pipeline-run-${r.id}`} data-status={r.status} onClick={() => setShown(r.id)}
                  style={{ display: "flex", width: "100%", gap: 6, background: r.id === viewing?.id ? "#313244" : "none", border: "none", color: "#cdd6f4", fontSize: 11, padding: "2px 4px", cursor: "pointer", textAlign: "left", borderRadius: 3 }}>
                  <span style={{ flex: 1 }}>{new Date(r.createdAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}{r.trigger === "schedule" ? " · scheduled" : r.trigger === "event" ? ` · ${r.config.batch?.length ?? 0} event${r.config.batch?.length === 1 ? "" : "s"}` : ""}</span>
                  <span style={{ color: r.status === "done" ? "#a6e3a1" : r.status === "stopped" || r.status === "failed" ? "#f38ba8" : "#f9e2af" }}>{r.status}</span>
                </button>
              ))}
            </div>
          )}
          {events.length > 0 && (
            <div data-testid="pipeline-events" style={{ marginTop: 12, borderTop: "1px solid #313244", padding: "8px 10px 0" }}>
              <div style={{ fontSize: 10, color: "#a6adc8", textTransform: "uppercase", letterSpacing: "0.05em", marginBottom: 4 }}>Events</div>
              {events.map((e) => {
                const status = eventStatus(e);
                return (
                  <div key={e.id} data-testid={`pipeline-event-${e.id}`} data-status={status} title={e.skipped ?? undefined} style={{ fontSize: 11, padding: "2px 0" }}>
                    <div style={{ color: "#cdd6f4" }}>{e.title}</div>
                    <div style={{ color: status === "skipped" ? "#f38ba8" : status === "queued" ? "#f9e2af" : "#7f849c" }}>{e.skipped ?? (status === "queued" ? "waiting for a run" : "handled")}</div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
        <div style={{ flex: 1, overflow: "auto", minWidth: 0 }}>
          {run?.engine.answer && run.status === "done" && (
            <div data-testid="pipeline-answer-shown" style={{ margin: 10, padding: 10, border: "1px solid #313244", borderRadius: 6, fontSize: 12, whiteSpace: "pre-wrap" }}>{run.engine.answer}</div>
          )}
          {run && detail ? <PipelineRunLog entries={detail.log} config={run.config} working={working} /> : <div style={{ padding: 12, fontSize: 12, color: "#6c7086" }}>Press Run now to start it.</div>}
          {todos.todos.length > 0 && (
            <div data-testid="pipeline-plan-graph" style={{ height: 320, borderTop: "1px solid #313244" }}>
              <Suspense fallback={<div style={{ padding: 12, fontSize: 12, color: "#6c7086" }}>Loading the plan…</div>}>
                <FeatureGraph todos={todos.todos} deps={todos.deps} hint="This run's session" />
              </Suspense>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default PipelineTile;
