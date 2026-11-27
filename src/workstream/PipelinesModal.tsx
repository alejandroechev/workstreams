import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ArrowTopRightOnSquareIcon, ClockIcon, MagnifyingGlassIcon, TrashIcon, XMarkIcon } from "@heroicons/react/24/outline";
import {
  adoRepoDisplay,
  PIPELINE_MODES,
  PIPELINE_MODE_LABELS,
  isBranchScope,
  isPipelineMode,
  resultLabel,
  type BranchScope,
  type PipelineMode,
  type PipelineStatus,
  type RepoRef,
} from "../domain/pipeline-inbox";
import { resultColor } from "./pipeline-result";
import { readSchedule, SCHEDULE_WEEKDAYS, scheduleText, type Schedule, type Weekday } from "../domain/pipeline-digest";
import { DEFAULT_TRIAGE_CAP, triageChip, type TriageBrief, type TriageSetting } from "../domain/pipeline-triage";

interface Props {
  pipelines: PipelineStatus[];
  onAdd: (url: string) => Promise<unknown>;
  onSetMode: (id: string, mode: PipelineMode, schedule?: string | null) => Promise<void>;
  /** Chooses whose runs notify: the default branch's, or every branch's. */
  onSetBranches: (id: string, branches: BranchScope) => Promise<void>;
  onRemove: (id: string) => Promise<void>;
  /** Sets a pipeline's repo: a repo id, "none", or "auto". */
  onSetRepo: (id: string, repo: string) => Promise<void>;
  /** Every Workstreams repo, for the repo menu. */
  repos: RepoRef[];
  /** Sets a Failure-report pipeline's schedule (stored form, ADR 047). */
  onSetSchedule?: (id: string, schedule: string) => Promise<void>;
  /** Whether a Failure-report pipeline's due reports are triaged first. */
  onSetTriage?: (id: string, value: TriageSetting) => Promise<void>;
  /** Triage now: a headless triage of the pipeline's current failures. */
  onTriageNow?: (id: string) => Promise<void>;
  /** The cap on automatic triages per rolling 24 hours, set in the header. */
  triageCap?: number;
  onSetTriageCap?: (value: number) => Promise<void>;
  /** Open in new workstream, for a triage in a row's history. */
  onOpenTriage?: (triageId: string) => Promise<void>;
  /** Shows the Inbox (where an Issue found / inconclusive triage's entry is). */
  onShowInbox?: () => void;
  onClose: () => void;
}

const names = (repos: RepoRef[]) => (repos.length <= 1 ? repos[0]?.name ?? "" : `${repos[0].name} +${repos.length - 1}`);

/** What Automatic would show: the matched repos, ADO's repo, or nothing known yet. */
function automaticLabel(pipeline: PipelineStatus): string {
  if (pipeline.auto_repos.length > 0) return names(pipeline.auto_repos);
  return pipeline.ado_repo ? `${adoRepoDisplay(pipeline.ado_repo)} (not in Workstreams)` : "not known yet";
}

/** A pipeline's repo, with a menu to set it by hand (Automatic, a repo, or No repo). */
function RepoChip({ pipeline, repos, disabled, onSet }: { pipeline: PipelineStatus; repos: RepoRef[]; disabled: boolean; onSet: (repo: string) => void }) {
  const [open, setOpen] = useState(false);
  const chip = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  const manual = pipeline.repo_source === "manual";

  // The menu lives in a portal at a fixed position under the chip, so the
  // pipeline list's scroll area can't clip it; it flips above when there's no
  // room below, and stays inside the window.
  useLayoutEffect(() => {
    if (!open || !chip.current) { setAt(null); return; }
    const place = () => {
      const anchor = chip.current!.getBoundingClientRect();
      const size = menu.current?.getBoundingClientRect() ?? { width: 240, height: 0 };
      const margin = 8;
      const below = anchor.bottom + 4;
      const top = below + size.height > window.innerHeight - margin ? Math.max(margin, anchor.top - 4 - size.height) : below;
      const left = Math.max(margin, Math.min(anchor.right - size.width, window.innerWidth - size.width - margin));
      setAt({ top, left });
    };
    place();
    const raf = requestAnimationFrame(place);
    const close = (event: Event) => {
      if (event.type === "mousedown" && (menu.current?.contains(event.target as Node) || chip.current?.contains(event.target as Node))) return;
      setOpen(false);
    };
    window.addEventListener("mousedown", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("mousedown", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);
  const notInWorkstreams = !manual && pipeline.repos.length === 0 && pipeline.ado_repo;
  const label = pipeline.repo_label
    ? notInWorkstreams ? `${pipeline.repo_label} — not in Workstreams` : pipeline.repo_label
    : "No repo";
  const current = manual ? (pipeline.repos[0]?.id ?? "none") : "auto";
  const option = (value: string, text: string) => (
    <button
      key={value}
      role="menuitemradio"
      aria-checked={current === value}
      data-testid={`pipeline-repo-option-${pipeline.id}-${value}`}
      onClick={() => { setOpen(false); onSet(value); }}
      style={{ ...menuItemStyle, background: current === value ? "#313244" : "transparent" }}
    >
      {text}
    </button>
  );
  return (
    <div style={{ position: "relative", flex: "none" }}>
      <button
        ref={chip}
        data-testid={`pipeline-repo-${pipeline.id}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        title={manual ? "Repo set by you" : "Repo detected from Azure DevOps"}
        onClick={() => setOpen(!open)}
        style={{ ...chipStyle, color: pipeline.repo_label && !notInWorkstreams ? "#cdd6f4" : "#7f849c", fontStyle: notInWorkstreams || !pipeline.repo_label ? "italic" : "normal" }}
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 220 }}>{label}</span>
        <span style={{ fontSize: 10, fontStyle: "normal", color: manual ? "#f9e2af" : "#7f849c" }}>{manual ? "set by you" : "auto"}</span>
        <span aria-hidden="true">▾</span>
      </button>
      {open && createPortal(
        <div
          ref={menu}
          role="menu"
          data-testid={`pipeline-repo-menu-${pipeline.id}`}
          onClick={(event) => event.stopPropagation()}
          style={{ ...menuStyle, top: at?.top ?? -9999, left: at?.left ?? -9999, visibility: at ? "visible" : "hidden" }}
        >
          <div style={{ color: "#6c7086", fontSize: 10, padding: "2px 6px" }}>Repo for this pipeline</div>
          {option("auto", `Automatic — ${automaticLabel(pipeline)}`)}
          {repos.map((repo) => option(repo.id, repo.name))}
          {option("none", "No repo")}
        </div>,
        document.body,
      )}
    </div>
  );
}

const WEEKDAY_LABELS: Record<Weekday, string> = { mon: "Mon", tue: "Tue", wed: "Wed", thu: "Thu", fri: "Fri", sat: "Sat", sun: "Sun" };

/** The schedule editor of a Failure-report pipeline: every N hours, every N days at a time, or weekdays at a time. */
function ScheduleEditor({ pipeline, disabled, onSave, onClose }: { pipeline: PipelineStatus; disabled: boolean; onSave: (schedule: string) => Promise<void>; onClose: () => void }) {
  const initial: Schedule = (() => {
    const read = readSchedule(pipeline.report_schedule ?? "");
    return read.ok ? read.schedule : { kind: "days", every: 1, at: "09:00" };
  })();
  const [kind, setKind] = useState<Schedule["kind"]>(initial.kind);
  const [hours, setHours] = useState(String(initial.kind === "hours" ? initial.every : 4));
  const [days, setDays] = useState(String(initial.kind === "days" ? initial.every : 1));
  const [at, setAt] = useState(initial.kind === "hours" ? "09:00" : initial.at);
  const [weekdays, setWeekdays] = useState<Weekday[]>(initial.kind === "weekly" ? initial.days : ["mon"]);
  const [error, setError] = useState<string | null>(null);
  const text = kind === "hours" ? `${hours.trim()}h` : kind === "days" ? `${days.trim()}d@${at}` : `weekly:${weekdays.join(",")}@${at}`;
  const save = async () => {
    const read = readSchedule(text);
    if (!read.ok) { setError(read.error); return; }
    try { await onSave(scheduleText(read.schedule)); onClose(); }
    catch (failure) { setError(String(failure instanceof Error ? failure.message : failure)); }
  };
  const id = pipeline.id;
  return (
    <div data-testid={`pipeline-schedule-editor-${id}`} style={{ flexBasis: "100%", display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, padding: "6px 0 2px", fontSize: 11, color: "#a6adc8" }}>
      <select data-testid={`pipeline-schedule-kind-${id}`} aria-label={`Report schedule for ${pipeline.name}`} value={kind} disabled={disabled}
        onChange={(event) => { setKind(event.target.value as Schedule["kind"]); setError(null); }} style={{ ...inputStyle, flex: "none", width: "auto" }}>
        <option value="hours">Every N hours</option>
        <option value="days">Every N days at</option>
        <option value="weekly">Weekly on</option>
      </select>
      {kind === "hours" && (
        <label style={labelStyle}>every
          <input data-testid={`pipeline-schedule-hours-${id}`} aria-label="Hours between reports" type="number" min={1} max={23} value={hours}
            onChange={(event) => { setHours(event.target.value); setError(null); }} style={{ ...inputStyle, flex: "none", width: 52 }} />
          hours (1–23)</label>
      )}
      {kind === "days" && (
        <label style={labelStyle}>every
          <input data-testid={`pipeline-schedule-days-${id}`} aria-label="Days between reports" type="number" min={1} max={14} value={days}
            onChange={(event) => { setDays(event.target.value); setError(null); }} style={{ ...inputStyle, flex: "none", width: 52 }} />
          days (1–14)</label>
      )}
      {kind === "weekly" && SCHEDULE_WEEKDAYS.map((day) => (
        <label key={day} style={labelStyle}>
          <input type="checkbox" data-testid={`pipeline-schedule-day-${id}-${day}`} checked={weekdays.includes(day)}
            onChange={(event) => {
              setError(null);
              setWeekdays((current) => event.target.checked ? [...current, day] : current.filter((d) => d !== day));
            }} />
          {WEEKDAY_LABELS[day]}
        </label>
      ))}
      {kind !== "hours" && (
        <label style={labelStyle}>at
          <input data-testid={`pipeline-schedule-time-${id}`} aria-label="Report time" type="time" value={at}
            onChange={(event) => { setAt(event.target.value); setError(null); }} style={{ ...inputStyle, flex: "none", width: "auto" }} />
        </label>
      )}
      <button data-testid={`pipeline-schedule-save-${id}`} disabled={disabled} onClick={() => void save()} style={buttonStyle}>Save</button>
      <button data-testid={`pipeline-schedule-cancel-${id}`} onClick={onClose} style={buttonStyle}>Cancel</button>
      {error && <span role="alert" data-testid={`pipeline-schedule-error-${id}`} style={{ color: "#f38ba8", flexBasis: "100%" }}>{error}</span>}
    </div>
  );
}

const CHIP_COLORS: Record<string, string> = { running: "#89b4fa", green: "#a6e3a1", red: "#f38ba8", amber: "#f9e2af" };
const STATUS_LABELS: Record<TriageBrief["status"], string> = { running: "Triaging…", no_issue: "No issue", issue: "Issue found", inconclusive: "Inconclusive" };
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** A pipeline's last triage as a chip; clicking it shows its summary and the last 10 triages. */
function TriageChip({ pipeline, onOpenTriage, onShowInbox }: { pipeline: PipelineStatus; onOpenTriage?: (id: string) => Promise<void>; onShowInbox?: () => void }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ top: number; left: number } | null>(null);
  // In a portal at a fixed position, like the repo menu, so the manager's
  // scroll area and edges can't clip it; kept inside the window, flipped
  // above the chip when there's no room below.
  useLayoutEffect(() => {
    if (!open || !button.current) { setAt(null); return; }
    const place = () => {
      const anchor = button.current!.getBoundingClientRect();
      const size = panel.current?.getBoundingClientRect() ?? { width: 320, height: 0 };
      const margin = 8;
      const below = anchor.bottom + 4;
      const top = below + size.height > window.innerHeight - margin ? Math.max(margin, anchor.top - 4 - size.height) : below;
      const left = Math.max(margin, Math.min(anchor.right - size.width, window.innerWidth - size.width - margin));
      setAt({ top, left });
    };
    place();
    const raf = requestAnimationFrame(place);
    const close = (event: Event) => {
      if (event.type === "mousedown" && (panel.current?.contains(event.target as Node) || button.current?.contains(event.target as Node))) return;
      setOpen(false);
    };
    window.addEventListener("mousedown", close, true);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("mousedown", close, true);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);
  const chip = triageChip(pipeline.last_triage, time);
  if (!chip) return null;
  const color = CHIP_COLORS[chip.tone];
  const history = pipeline.triages ?? [];
  return (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <button
        ref={button}
        data-testid={`pipeline-triage-chip-${pipeline.id}`}
        data-tone={chip.tone}
        aria-expanded={open}
        title={chip.tone === "red" ? "A triage found an issue: see its summary, its Inbox entry and the earlier triages" : "Show the last triage's summary and the earlier triages"}
        onClick={() => setOpen((v) => !v)}
        style={{ ...chipStyle, cursor: "pointer", color, borderColor: color }}
      >
        {chip.tone === "running" ? <ClockIcon aria-hidden="true" width={11} height={11} /> : <MagnifyingGlassIcon aria-hidden="true" width={11} height={11} />}
        {chip.label}
      </button>
      {open && createPortal(
        <div
          ref={panel}
          data-testid={`pipeline-triage-history-${pipeline.id}`}
          onClick={(event) => event.stopPropagation()}
          style={{ ...menuStyle, minWidth: 320, maxWidth: 420, maxHeight: "60vh", overflowY: "auto", top: at?.top ?? -9999, left: at?.left ?? -9999, visibility: at ? "visible" : "hidden" }}
        >
          <div style={{ color: "#6c7086", fontSize: 10, padding: "2px 6px" }}>Last {history.length} triage{history.length === 1 ? "" : "s"}</div>
          {history.map((t) => (
            <div key={t.id} data-testid={`pipeline-triage-entry-${t.id}`} style={{ padding: "4px 6px", borderTop: "1px solid #313244", fontSize: 11, display: "grid", gap: 2 }}>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <span style={{ color: CHIP_COLORS[t.status === "running" ? "running" : t.status === "no_issue" ? "green" : t.status === "issue" ? "red" : "amber"], fontWeight: 600 }}>{STATUS_LABELS[t.status]}</span>
                <span style={{ color: "#6c7086" }}>{new Date(t.ended_at ?? t.started_at).toLocaleString()}{t.automatic ? "" : " · Triage now"}</span>
                <span style={{ flex: 1 }} />
                {t.in_inbox && onShowInbox && (
                  <button data-testid={`pipeline-triage-show-${t.id}`} onClick={onShowInbox} style={{ ...linkStyle, fontSize: 11 }}>Show in Inbox</button>
                )}
                {t.status !== "running" && t.status !== "no_issue" && onOpenTriage && (
                  <button data-testid={`pipeline-triage-open-${t.id}`} onClick={() => void onOpenTriage(t.id)} style={{ ...linkStyle, fontSize: 11 }}>
                    {t.workstream_id ? "Open workstream" : "Open in new workstream"}
                  </button>
                )}
              </div>
              {t.summary && <div data-testid={`pipeline-triage-summary-${t.id}`} style={{ color: "#cdd6f4", whiteSpace: "pre-wrap" }}>{t.summary}</div>}
              {t.reason && <div style={{ color: "#f9e2af" }}>{t.reason}{t.question ? ` — ${t.question}` : ""}</div>}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </span>
  );
}

/** The header's cap on automatic triages per rolling 24 hours. */
function TriageCap({ value, disabled, onSave }: { value: number; disabled: boolean; onSave: (value: number) => Promise<void> }) {
  const [text, setText] = useState(String(value));
  const [stored, setStored] = useState(value);
  const [error, setError] = useState<string | null>(null);
  if (stored !== value) { setStored(value); setText(String(value)); }
  const save = () => {
    const n = Number(text);
    if (text.trim() === "" || !Number.isInteger(n) || n < 0 || n > 100) { setError("0 to 100 a day"); return; }
    setError(null);
    if (n !== value) void onSave(n).catch((failure) => setError(String(failure instanceof Error ? failure.message : failure)));
  };
  return (
    <label title="At most this many automatic triages start in any 24 hours; beyond it a due report is posted as usual. Triage now isn't counted."
      style={{ ...labelStyle, color: "#a6adc8", marginRight: 8 }}>
      Triage cap / 24h
      <input data-testid="pipeline-triage-cap" aria-label="Automatic triages per 24 hours" type="number" min={0} max={100} value={text} disabled={disabled}
        onChange={(event) => setText(event.target.value)} onBlur={save} onKeyDown={(event) => { if (event.key === "Enter") save(); }}
        style={{ ...inputStyle, flex: "none", width: 52 }} />
      {error && <span role="alert" data-testid="pipeline-triage-cap-error" style={{ color: "#f38ba8" }}>{error}</span>}
    </label>
  );
}

/**
 * The watched pipelines (ADR 038): paste a link to a pipeline or one of its
 * runs to add it, pick what notifies, remove it. Chrome mirrors the Inbox and
 * the Repo manager.
 */
export function PipelinesModal({
  pipelines, onAdd, onSetMode, onSetBranches, onRemove, onSetRepo, repos, onSetSchedule, onSetTriage, onTriageNow,
  triageCap = DEFAULT_TRIAGE_CAP, onSetTriageCap, onOpenTriage, onShowInbox, onClose,
}: Props) {
  const [url, setUrl] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") { event.stopPropagation(); onClose(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const message = (failure: unknown) => String(failure instanceof Error ? failure.message : failure);

  const add = async () => {
    if (adding || !url.trim()) return;
    setAdding(true);
    setAddError(null);
    try {
      await onAdd(url.trim());
      setUrl("");
    } catch (failure) {
      setAddError(message(failure));
    } finally {
      setAdding(false);
    }
  };

  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setActionError(null);
    try { await action(); }
    catch (failure) { setActionError(message(failure)); }
    finally { setBusy(false); }
  };

  return (
    <div data-testid="pipelines-backdrop" onClick={onClose} style={backdropStyle}>
      <section
        role="dialog"
        aria-modal="true"
        aria-label="Pipelines"
        data-testid="pipelines-panel"
        onClick={(event) => event.stopPropagation()}
        style={panelStyle}
      >
        <div style={headerStyle}>
          <div>
            <div style={{ color: "#cdd6f4", fontWeight: 600, fontSize: 13 }}>Pipelines</div>
            <div style={{ color: "#6c7086", fontSize: 11 }}>
              {pipelines.length} watched pipeline{pipelines.length === 1 ? "" : "s"}
            </div>
          </div>
          <span style={{ flex: 1 }} />
          {onSetTriageCap && <TriageCap value={triageCap} disabled={busy} onSave={(n) => act(() => onSetTriageCap(n))} />}
          <button aria-label="Close pipelines" data-testid="pipelines-close" onClick={onClose} title="Close" style={iconButtonStyle}>
            <XMarkIcon style={{ width: 16, height: 16 }} />
          </button>
        </div>

        <div style={noteStyle}>
          Paste a link to an Azure DevOps pipeline or to one of its runs. Runs that finish from now on
          notify in the Inbox according to the mode; earlier runs never do. Failure report posts one report
          per pipeline on its own schedule, only when it had failures; with Triage on, a headless Copilot run
          triages it first and only an issue (or an unclear result) reaches the Inbox. Uses your Azure CLI account
          (<code>az login</code>) and checks every two minutes while Workstreams is open.
          <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
            <input
              data-testid="pipeline-url-input"
              aria-label="Pipeline or run link"
              placeholder="https://dev.azure.com/<org>/<project>/_build/results?buildId=…"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              onKeyDown={(event) => { if (event.key === "Enter") void add(); }}
              style={inputStyle}
            />
            <button data-testid="pipeline-add" disabled={adding || !url.trim()} onClick={() => void add()} style={buttonStyle}>
              {adding ? "Adding…" : "Add"}
            </button>
          </div>
          {addError && (
            <p role="alert" data-testid="pipeline-add-error" style={{ color: "#f38ba8", margin: "6px 0 0" }}>{addError}</p>
          )}
        </div>

        <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
          {actionError && <p role="alert" style={{ ...emptyStyle, color: "#f38ba8", textAlign: "left" }}>{actionError}</p>}
          {pipelines.length === 0 && (
            <p data-testid="pipelines-empty" style={emptyStyle}>No pipelines watched yet.</p>
          )}
          {pipelines.map((pipeline) => (
            <div
              key={pipeline.id}
              data-testid={`pipeline-row-${pipeline.id}`}
              style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px 10px", padding: "8px 12px", borderTop: "1px solid #313244" }}
            >
              {/* The name keeps a readable width; the controls wrap below it when the row is narrow. */}
              <div data-testid={`pipeline-name-${pipeline.id}`} style={{ flex: "1 1 220px", minWidth: 220 }}>
                <button
                  data-testid={`pipeline-open-${pipeline.id}`}
                  onClick={() => void act(() => openUrl(pipeline.url))}
                  title="Open the pipeline in Azure DevOps"
                  style={linkStyle}
                >
                  {pipeline.name}
                  <ArrowTopRightOnSquareIcon aria-hidden="true" width={12} height={12} style={{ display: "inline", marginLeft: 6 }} />
                </button>
                <div style={{ color: "#6c7086", fontSize: 11, marginTop: 2 }}>
                  {pipeline.project} ·{" "}
                  {pipeline.last_result ? (
                    <button
                      data-testid={`pipeline-last-${pipeline.id}`}
                      disabled={!pipeline.last_run_url}
                      onClick={() => pipeline.last_run_url && void act(() => openUrl(pipeline.last_run_url!))}
                      title="Open the last run"
                      style={{ ...linkStyle, fontSize: 11, color: resultColor(pipeline.last_result) }}
                    >
                      {resultLabel(pipeline.last_result)} · #{pipeline.last_run_number}
                    </button>
                  ) : (
                    <span data-testid={`pipeline-last-${pipeline.id}`}>No finished runs yet</span>
                  )}
                </div>
                {pipeline.error && (
                  <div role="status" data-testid={`pipeline-error-${pipeline.id}`} style={{ color: "#f38ba8", fontSize: 11, marginTop: 2 }}>
                    {pipeline.error}
                  </div>
                )}
              </div>
              <div data-testid={`pipeline-controls-${pipeline.id}`} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginLeft: "auto" }}>
                <RepoChip pipeline={pipeline} repos={repos} disabled={busy} onSet={(repo) => void act(() => onSetRepo(pipeline.id, repo))} />
                <select
                  data-testid={`pipeline-mode-${pipeline.id}`}
                  aria-label={`Notifications for ${pipeline.name}`}
                  value={pipeline.mode}
                  disabled={busy}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (isPipelineMode(next)) void act(() => onSetMode(pipeline.id, next));
                  }}
                  style={{ ...inputStyle, flex: "none", width: "auto" }}
                >
                  {PIPELINE_MODES.map((mode) => (
                    <option key={mode} value={mode}>{PIPELINE_MODE_LABELS[mode]}</option>
                  ))}
                </select>
                <select
                  data-testid={`pipeline-branches-${pipeline.id}`}
                  aria-label={`Branches that notify for ${pipeline.name}`}
                  title="Whose runs notify: only the repo's default branch, or every branch (feature and experiment branches included)"
                  value={pipeline.branches}
                  disabled={busy}
                  onChange={(event) => {
                    const next = event.target.value;
                    if (isBranchScope(next)) void act(() => onSetBranches(pipeline.id, next));
                  }}
                  style={{ ...inputStyle, flex: "none", width: "auto" }}
                >
                  <option value="default">{pipeline.default_branch ? `Default branch (${pipeline.default_branch})` : "Default branch"}</option>
                  <option value="all">All branches</option>
                </select>
                {pipeline.mode === "failure_report" && (
                  <button
                    data-testid={`pipeline-schedule-${pipeline.id}`}
                    aria-label={`Report schedule of ${pipeline.name}: ${pipeline.schedule_label ?? "every day at 09:00"}`}
                    title="When this pipeline reports its failures: every N hours, every N days at a time, or on chosen weekdays"
                    disabled={busy}
                    onClick={() => setEditing(editing === pipeline.id ? null : pipeline.id)}
                    style={{ ...buttonStyle, display: "inline-flex", alignItems: "center", gap: 4 }}
                  >
                    <ClockIcon aria-hidden="true" width={12} height={12} />
                    {pipeline.schedule_label ?? "every day at 09:00"}
                  </button>
                )}
                {onSetTriage && (
                  <select
                    data-testid={`pipeline-triage-${pipeline.id}`}
                    aria-label={`Triage for ${pipeline.name}`}
                    title={pipeline.mode === "failure_report"
                      ? "Triage: a headless Copilot run triages a due report with failures first; only an issue or an unclear result reaches the Inbox"
                      : "Triage needs Failure report mode"}
                    value={pipeline.mode === "failure_report" ? pipeline.triage ?? "off" : "off"}
                    disabled={busy || pipeline.mode !== "failure_report"}
                    onChange={(event) => {
                      const next = event.target.value;
                      if (next === "off" || next === "on") void act(() => onSetTriage(pipeline.id, next));
                    }}
                    style={{ ...inputStyle, flex: "none", width: "auto" }}
                  >
                    <option value="off">Triage: Off</option>
                    <option value="on">Triage: On</option>
                  </select>
                )}
                <TriageChip pipeline={pipeline} onOpenTriage={onOpenTriage} onShowInbox={onShowInbox} />
                {onTriageNow && (
                  <button
                    data-testid={`pipeline-triage-now-${pipeline.id}`}
                    title="Triage now: a headless Copilot run reads this pipeline's recent failures and says whether they need you"
                    disabled={busy || pipeline.last_triage?.status === "running"}
                    onClick={() => void act(() => onTriageNow(pipeline.id))}
                    style={{ ...buttonStyle, display: "inline-flex", alignItems: "center", gap: 4 }}
                  >
                    <MagnifyingGlassIcon aria-hidden="true" width={12} height={12} />
                    Triage now
                  </button>
                )}
                <button
                  data-testid={`pipeline-remove-${pipeline.id}`}
                  aria-label={`Stop watching ${pipeline.name}`}
                  title="Stop watching (removes its notifications)"
                  disabled={busy}
                  onClick={() => void act(() => onRemove(pipeline.id))}
                  style={{ ...buttonStyle, display: "inline-flex", alignItems: "center" }}
                >
                  <TrashIcon aria-hidden="true" width={12} height={12} />
                </button>
              </div>
              {editing === pipeline.id && pipeline.mode === "failure_report" && onSetSchedule && (
                <ScheduleEditor pipeline={pipeline} disabled={busy} onSave={(schedule) => onSetSchedule(pipeline.id, schedule)} onClose={() => setEditing(null)} />
              )}
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

const labelStyle: React.CSSProperties = { display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11 };

const chipStyle: React.CSSProperties = {
  display: "inline-flex", alignItems: "center", gap: 6, maxWidth: 280, background: "#11111b", border: "1px solid #45475a",
  borderRadius: 10, padding: "2px 8px", fontSize: 11, cursor: "pointer", fontFamily: "inherit",
};

const menuStyle: React.CSSProperties = {
  position: "fixed", zIndex: 2100, minWidth: 240, maxHeight: 260, overflowY: "auto",
  background: "#181825", border: "1px solid #45475a", borderRadius: 6, padding: 4, display: "grid", gap: 1,
  boxShadow: "0 6px 16px rgba(0,0,0,0.45)",
};

const menuItemStyle: React.CSSProperties = {
  border: "none", borderRadius: 4, padding: "4px 6px", textAlign: "left", color: "#cdd6f4", fontSize: 11,
  cursor: "pointer", fontFamily: "inherit",
};

const backdropStyle: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  background: "rgba(0,0,0,0.5)",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  zIndex: 2001,
};

const panelStyle: React.CSSProperties = {
  width: "min(720px, 92vw)",
  maxHeight: "82vh",
  display: "flex",
  flexDirection: "column",
  background: "#1e1e2e",
  color: "#cdd6f4",
  border: "1px solid #313244",
  borderRadius: 8,
  overflow: "hidden",
};

const headerStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  padding: "10px 12px",
  borderBottom: "1px solid #313244",
};

const noteStyle: React.CSSProperties = {
  padding: "8px 12px",
  borderBottom: "1px solid #313244",
  color: "#a6adc8",
  fontSize: 11,
  lineHeight: 1.5,
};

const emptyStyle: React.CSSProperties = {
  padding: 16,
  margin: 0,
  color: "#a6adc8",
  fontSize: 12,
  textAlign: "center",
};

const inputStyle: React.CSSProperties = {
  flex: 1,
  minWidth: 0,
  padding: "4px 8px",
  fontSize: 11,
  color: "#cdd6f4",
  background: "#181825",
  border: "1px solid #45475a",
  borderRadius: 4,
  fontFamily: "inherit",
};

const buttonStyle: React.CSSProperties = {
  padding: "4px 10px",
  fontSize: 11,
  color: "#cdd6f4",
  background: "#181825",
  border: "1px solid #45475a",
  borderRadius: 4,
  cursor: "pointer",
  whiteSpace: "nowrap",
  fontFamily: "inherit",
};

const iconButtonStyle: React.CSSProperties = {
  background: "none",
  border: "none",
  color: "#6c7086",
  cursor: "pointer",
  padding: 2,
  display: "flex",
};

const linkStyle: React.CSSProperties = {
  background: "none",
  border: "none",
  padding: 0,
  textAlign: "left",
  cursor: "pointer",
  fontFamily: "inherit",
  fontSize: 12,
  color: "#89b4fa",
  overflowWrap: "anywhere",
};
