/**
 * Pipelines in memory (ADR 064): the engine of `src/domain/pipeline-engine.ts`
 * driven by a fake Copilot that replays scripted outcomes per step or event
 * prompt, with a spawn log (argv, session, model, prompt) and a kill log for
 * E2E. Mirrors what `src-tauri/src/pipelines.rs` and `pipeline_schedule.rs`
 * store, schedule and notify.
 */
import {
  advance,
  answerQuestion,
  approveGate,
  beginStep,
  checkExecution,
  completeStep,
  eventStartText,
  interrupt,
  newEngine,
  pause,
  pendingCheck,
  phoneWants,
  requestChanges,
  requiresGuard,
  resolveCheck,
  resume,
  resumeWithInstructions,
  retryStep,
  runHeadline,
  runningRequires,
  STALE_GATE,
  stopRun,
  type Effect,
  type LogKind,
  type PipelineRun,
  type PipelineRunDetail,
  type PipelineRunLogEntry,
  type Spawn,
  type StepOutcome,
} from "../domain/pipeline-engine";
import {
  BUILTIN_TEMPLATES,
  capReason,
  configChanges,
  DAY_MS,
  DEFAULT_LIMITS,
  effectiveLimits,
  EVENT_SOURCES,
  normalizeConfig,
  normalizeSubject,
  noStepRuns,
  isMuted,
  render,
  stepLabel,
  timedOutText,
  validateConfig,
  validateTemplate,
  type BatchEvent,
  type Delivery,
  type MonitorEvent,
  type StoredMonitorEvent,
  type PipelineConfig,
  type PipelineAutomation,
  type PipelineSettings,
  type PipelineTemplate,
  type TemplateEntry,
  type TemplateStep,
} from "../domain/pipelines";
import { decidePipelineDue, MAX_CONSECUTIVE_FAILURES, nextRunAfter, validateFrequency, type ScheduleFrequency } from "../domain/schedules";
import { headlessArgv, needsInputQuestion } from "../domain/headless-turn";
import { clip, NOTIFY_MAX } from "../domain/notify-clip";
import { recordTodoStatuses, type TodoTransition } from "../domain/todo-history";
import type { Tile, Workstream, WorkstreamMode } from "../domain/types";
import type { PipelinesPort } from "./types";

/** What a scripted turn does. */
export interface FakePipelineRule {
  step?: string;
  eventId?: string;
  /** How many turns it answers; unlimited when absent. */
  times?: number;
  /** ok, crash (exit 1), needs_input, hang (until killed), hold (until released), fail_marker (the step's marker), no_answer. */
  outcome: "ok" | "crash" | "needs_input" | "hang" | "hold" | "fail_marker" | "no_answer";
  /** The final message; defaults per outcome. */
  text?: string;
  tools?: string[];
  /** Session files an ok turn writes; by default the step's `produces`. */
  writes?: string[];
}

export interface PipelineSpawn {
  runId: string;
  workstreamId: string;
  kind: Spawn["kind"];
  step: string;
  eventId: string | null;
  prompt: string;
  model: string | null;
  first: boolean;
  sessionId: string;
  program: string;
  args: string[];
  cwd: string;
  pid: number;
}

/** What the pipelines need from the rest of the memory backend. */
export interface PipelineHost {
  workstream(id: string): Workstream | undefined;
  tiles(workstreamId: string): Tile[];
  setTileConfig(tileId: string, configJson: string): void;
  /** An Inbox item; `mandatory` ones stay while the Inbox is muted. */
  postInbox(workstreamId: string, tileId: string, level: string, title: string, body: string, mandatory: boolean): Promise<void>;
  postPhone(thread: string, workstreamId: string, text: string, title: string): Promise<void>;
  sessionTodos(sessionId: string): Array<{ id: string; status: string }>;
  copilotCommand(workstreamId: string): string | null;
  /** A repository's name, when the subject of an event is one. */
  projectName?(id: string): string | null;
  /** Mute all (ADR 045). */
  muted?(): boolean;
  /** What a thread watches may have changed now (`pipeline_events::watching_changed`). */
  watchingChanged?(workstreamId: string): void;
  emit(event: string, payload: unknown): void;
  /** A prompt step's notice with `entry: "triage"`: the Inbox's triage entry (`ado_monitor::post_triage`). */
  postTriage?(run: PipelineRun, step: TemplateStep, answer: string): Promise<void>;
  /** Places a turn before it spawns (`RuntimeHooks::prepare`): its folder, a note opening its prompt, a log line. */
  prepareTurn?(run: PipelineRun, spawn: Spawn): { cwd?: string | null; note?: string | null; log?: string | null } | null;
}

interface Pending {
  pid: number;
  resolve: (outcome: StepOutcome | null) => void;
}

export const GATE_REQUIRED = "Say which gate you are acting on: pass its id (engine.gate.id in pipeline.get).";
export const SESSION_BUSY = "Paused: the session is open in another tile. Switch the workstream to Pipeline, or close that tile, to go on.";
const MAIN_TILES = ["pipeline", "copilot_session", "pair_pilot"];
export const MODE_LABELS: Record<WorkstreamMode, string> = { conversation: "Conversation", pairing: "Pairing", pipeline: "Pipeline" };

function requireGate(gateId: string | null | undefined): string {
  if (!gateId) throw new Error(GATE_REQUIRED);
  return gateId;
}

const genId = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `id-${Math.random().toString(36).slice(2)}`);
const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

function parse(json: string): Record<string, unknown> {
  try {
    const value = JSON.parse(json || "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/** The note a step's prompt opens with after a switch into Pipeline (`pipeline_note` in Rust). */
export function pipelineNote(config: PipelineConfig, step: string): string {
  const ids = config.template.steps.map((s) => s.id);
  const n = Math.max(ids.indexOf(step), 0) + 1;
  return `[Workstreams: this workstream just switched to Pipeline mode. You are running unattended as step ${n} of ${ids.length} of the ${config.template.name} pipeline: ${stepLabel(config, step)}. The interactive CLI's and Pair Pilot's tools are not available here.]`;
}

/** As pipelines::STALE_RUN. */
export const STALE_RUN = "That run has moved on since the phone saw it. Look at it again.";

export class MemoryPipelines implements PipelinesPort {
  private runsById = new Map<string, PipelineRun>();
  private logs = new Map<string, PipelineRunLogEntry[]>();
  private history = new Map<string, TodoTransition[]>();
  private settingsByWs = new Map<string, PipelineSettings>();
  private userTemplates = new Map<string, TemplateEntry>();
  private files = new Set<string>();
  private startedSessions = new Set<string>();
  private openSessions = new Set<string>();
  private spawns: PipelineSpawn[] = [];
  private kills: Array<{ runId: string; pid: number }> = [];
  private rules: FakePipelineRule[] = [];
  private pending = new Map<string, Pending>();
  private driving = new Map<string, { dirty: boolean }>();
  private seq = 0;
  private lastAt = 0;
  private nextPid = 50_000;
  private lastTick: number | null = null;
  private monitorEvents: StoredMonitorEvent[] = [];
  /** When event runs started; outlives the runs `trimRuns` deletes. */
  private eventRunStarts: { workstreamId: string; at: number }[] = [];
  private eventSeq = 0;
  delayMs = 20;
  /** The length of a minute for step timeouts, so tests can hit one. */
  minuteMs = 60_000;
  /** A pause after each step before the next one begins, so tests can act between steps. */
  gapMs = 0;

  constructor(private host: PipelineHost) {}

  // ── Test seams ──────────────────────────────────────────────────────
  setScript(rules: FakePipelineRule[]): void {
    this.rules = structuredClone(rules);
  }
  spawnLog(runId?: string): PipelineSpawn[] {
    return structuredClone(this.spawns.filter((s) => !runId || s.runId === runId));
  }
  killLog(): Array<{ runId: string; pid: number }> {
    return structuredClone(this.kills);
  }
  /** A file in a session's folder (relative to it), as an earlier conversation left it. */
  seedSessionFile(sessionId: string, path: string): void {
    this.files.add(`${sessionId}/${path}`);
    this.startedSessions.add(sessionId);
  }
  hasSessionFile(sessionId: string, path: string): boolean {
    return this.files.has(`${sessionId}/${path}`);
  }
  /** A session with history (its events.jsonl exists). */
  seedSession(sessionId: string): void {
    this.startedSessions.add(sessionId);
  }
  /** Another process holds the session (an interactive tile). */
  setSessionOpen(sessionId: string, open: boolean): void {
    if (open) this.openSessions.add(sessionId);
    else this.openSessions.delete(sessionId);
  }
  /** A template file in ~/.workstreams/pipelines/, valid or not. */
  seedTemplateFile(entry: TemplateEntry): void {
    this.userTemplates.set(entry.id, structuredClone(entry));
  }
  /** Ends a `hold` turn with an ok answer. */
  release(runId: string): void {
    const pending = this.pending.get(runId);
    if (!pending) throw new Error(`No step is running in ${runId}`);
    this.pending.delete(runId);
    pending.resolve({ status: "ok", answer: "Done." });
  }
  /** One scheduler pass at `now` (the native scheduler ticks every 20 s). */
  async tick(now: number, activeSince: number | null = this.lastTick): Promise<string[]> {
    this.lastTick = now;
    const started: string[] = [];
    for (const p of this.settingsByWs.values()) {
      if (!p.frequency) continue;
      const ws = this.host.workstream(p.workstreamId);
      if (!ws) continue;
      const current = this.current(p.workstreamId);
      const session = this.sessionOf(p.workstreamId, false);
      const decision = decidePipelineDue(p, now, activeSince, {
        archived: ws.status === "archived",
        otherMode: (ws.mode ?? "conversation") !== "pipeline",
        running: !!current,
        sessionOpen: !current && !!session && this.openSessions.has(session),
      });
      const next = nextRunAfter(p.frequency, p.nextRunAt ?? now, now);
      if (decision.action === "plan" || decision.action === "missed") p.nextRunAt = next;
      else if (decision.action === "skip") Object.assign(p, { nextRunAt: next, lastResult: "skipped", lastError: decision.why, lastRunAt: now });
      else if (decision.action === "run") {
        try {
          const run = await this.startRun(p.workstreamId, p.config, null, "schedule");
          Object.assign(p, { nextRunAt: next, lastResult: "ok", lastError: null, failures: 0, lastRunAt: now });
          started.push(run.id);
        } catch (e) {
          const failures = p.failures + 1;
          const error = e instanceof Error ? e.message : String(e);
          Object.assign(p, { nextRunAt: next, lastResult: "failed", lastError: error, failures, lastRunAt: now, paused: failures >= MAX_CONSECUTIVE_FAILURES });
          if (p.paused) {
            await this.host.postInbox(p.workstreamId, this.mainTile(p.workstreamId)?.id ?? "", "needs-you", "A scheduled pipeline paused itself",
              `It couldn't start ${MAX_CONSECUTIVE_FAILURES} times in a row. Last error: ${error}`, true);
          }
        }
      }
      if (decision.action !== "wait") p.revision += 1;
    }
    // Events queued while a thread couldn't run go on once it can.
    started.push(...(await this.drainAll(now)));
    if (started.length > 0) this.host.emit("state-changed", { entity: "workstream", id: "", action: "updated" });
    return started;
  }

  // ── Monitor events (`pipeline_events.rs`) ───────────────────────────
  /** The threads an event reaches: run "On an event" of its source and subject, not paused, not archived. */
  subscribers(source: string, subject: string): string[] {
    const wanted = normalizeSubject(source as MonitorEvent["source"], subject);
    return [...this.settingsByWs.values()]
      .filter((p) => !p.paused && p.config.trigger?.source === source && p.config.trigger.subject === wanted)
      .filter((p) => { const ws = this.host.workstream(p.workstreamId); return !!ws && ws.status !== "archived"; })
      .map((p) => p.workstreamId);
  }

  /** Routes one event, as a native source would (`deliver_event`): queued per thread, run when it can. */
  async deliverEvent(event: MonitorEvent): Promise<Delivery> {
    return this.deliverBatch([event]);
  }

  /**
   * Routes the events one poll found (`deliver_batch_to`): each to the
   * subscribed threads `accept` takes (a source whose threads watch one
   * subject in different ways), then each thread that stored one runs once
   * with all of them when it can.
   */
  async deliverBatch(events: MonitorEvent[], accept: (settings: PipelineSettings, event: MonitorEvent) => boolean = () => true): Promise<Delivery> {
    const delivery: Delivery = { queued: [], started: [], skipped: [], duplicates: [], muted: [] };
    const stored = new Map<string, number>();
    for (const event of events) {
      if (!(EVENT_SOURCES as readonly string[]).includes(event.source)) throw new Error(`Unknown event source “${event.source}”: ${EVENT_SOURCES.join(", ")}.`);
      if (!event.dedupKey.trim() || !event.title.trim()) throw new Error("An event needs a dedup key and a title.");
      const subject = normalizeSubject(event.source, event.subject);
      const raw = (event.payload as { kind?: unknown } | null | undefined)?.kind;
      const kind = typeof raw === "string" ? raw : null;
      for (const workstreamId of this.subscribers(event.source, subject)) {
        const settings = this.settingsByWs.get(workstreamId);
        if (!settings || !accept(settings, event)) continue;
        if (kind && isMuted(settings.config, kind, event.at)) {
          delivery.muted.push(workstreamId);
          continue;
        }
        if (this.monitorEvents.some((e) => e.workstreamId === workstreamId && e.dedupKey === event.dedupKey.trim())) {
          if (!delivery.duplicates.includes(workstreamId)) delivery.duplicates.push(workstreamId);
          continue;
        }
        this.monitorEvents.push({
          id: ++this.eventSeq, workstreamId, source: event.source, subject, dedupKey: event.dedupKey.trim(), title: event.title.trim(),
          payload: structuredClone(event.payload ?? {}), receivedAt: event.at, runId: null, skipped: null,
        });
        if (!delivery.queued.includes(workstreamId)) delivery.queued.push(workstreamId);
        stored.set(workstreamId, Math.max(stored.get(workstreamId) ?? event.at, event.at));
      }
    }
    for (const [workstreamId, at] of stored) {
      const before = this.monitorEvents.filter((e) => e.workstreamId === workstreamId && e.skipped).length;
      const run = await this.drain(workstreamId, at);
      if (run) delivery.started.push(run);
      else if (this.monitorEvents.filter((e) => e.workstreamId === workstreamId && e.skipped).length > before) delivery.skipped.push(workstreamId);
    }
    this.host.emit("state-changed", { entity: "workstream", id: "", action: "updated" });
    return delivery;
  }

  /** Whether a thread has taken an event with this key (the source's dedup, before it delivers). */
  hasEvent(workstreamId: string, dedupKey: string): boolean {
    return this.monitorEvents.some((e) => e.workstreamId === workstreamId && e.dedupKey === dedupKey);
  }

  /** Whether a thread has yet to run an event with this key, or a run with it isn't over. */
  awaitsEvent(dedupKey: string): boolean {
    return this.monitorEvents.some((e) => {
      if (e.dedupKey !== dedupKey || e.skipped) return false;
      const run = e.runId ? this.runsById.get(e.runId) : undefined;
      return !e.runId || (!!run && run.status !== "done" && run.status !== "stopped");
    });
  }

  /** A thread's events, newest first. */
  async events(workstreamId: string): Promise<StoredMonitorEvent[]> {
    return structuredClone(this.monitorEvents.filter((e) => e.workstreamId === workstreamId).sort((a, b) => b.id - a.id).slice(0, 50));
  }

  private runsInWindow(workstreamId: string, now: number): number {
    return this.eventRunStarts.filter((r) => r.workstreamId === workstreamId && r.at > now - DAY_MS && r.at <= now).length;
  }

  private skipQueued(workstreamId: string, reason: string, now: number): void {
    for (const e of this.monitorEvents) if (e.workstreamId === workstreamId && !e.runId && !e.skipped) e.skipped = reason;
    const p = this.settingsByWs.get(workstreamId);
    if (p) Object.assign(p, { lastResult: "skipped", lastError: reason, lastRunAt: now, revision: p.revision + 1 });
  }

  /** Its trigger changed: what waits from what it watched before is skipped, with why (`pipeline_events::skip_other_subjects`). */
  private skipOtherSubjects(workstreamId: string, config: PipelineConfig): void {
    const trigger = config.trigger;
    if (!trigger) return;
    const name = (subject: string) => this.host.projectName?.(subject) ?? subject;
    for (const e of this.monitorEvents) {
      if (e.workstreamId !== workstreamId || e.runId || e.skipped || (e.source === trigger.source && e.subject === trigger.subject)) continue;
      e.skipped = `Skipped: this thread now watches ${name(trigger.subject)}, and this was about ${name(e.subject)}.`;
    }
  }

  /** The events waiting for a run, oldest first (`pipeline_events::queued`). */
  queuedEvents(workstreamId: string): StoredMonitorEvent[] {
    return this.monitorEvents.filter((e) => e.workstreamId === workstreamId && !e.runId && !e.skipped).sort((a, b) => a.id - b.id);
  }

  /** Starts a run with every queued event when the thread can (`pipeline_events::drain`). */
  async drain(workstreamId: string, now: number = Date.now()): Promise<string | null> {
    const waiting = this.queuedEvents(workstreamId);
    if (waiting.length === 0) return null;
    const p = this.settingsByWs.get(workstreamId);
    if (!p?.config.trigger) return null;
    this.host.watchingChanged?.(workstreamId);
    const limits = effectiveLimits(p.config) ?? DEFAULT_LIMITS;
    if (this.runsInWindow(workstreamId, now) >= limits.cap24h) {
      this.skipQueued(workstreamId, capReason(limits.cap24h), now);
      return null;
    }
    const ws = this.host.workstream(workstreamId);
    if (!ws || p.paused || ws.status === "archived" || (ws.mode ?? "conversation") !== "pipeline" || this.current(workstreamId)) return null;
    const batch: BatchEvent[] = waiting.map((e) => ({ id: e.id, source: e.source, subject: e.subject, dedupKey: e.dedupKey, title: e.title, payload: structuredClone(e.payload), at: e.receivedAt }));
    try {
      const run = await this.startRun(workstreamId, { ...structuredClone(p.config), batch }, null, "event", now);
      return run.id;
    } catch (e) {
      this.skipQueued(workstreamId, `Skipped: the run couldn't start: ${e instanceof Error ? e.message : String(e)}`, now);
      return null;
    }
  }

  private async drainAll(now: number): Promise<string[]> {
    const started: string[] = [];
    for (const ws of new Set(this.monitorEvents.filter((e) => !e.runId && !e.skipped).map((e) => e.workstreamId))) {
      const run = await this.drain(ws, now);
      if (run) started.push(run);
    }
    return started;
  }

  /** Keeps a thread's newest runs: older finished ones go, with their logs. */
  private trimRuns(workstreamId: string, keep: number): void {
    const all = [...this.runsById.values()].filter((r) => r.workstreamId === workstreamId).sort((a, b) => b.createdAt - a.createdAt);
    for (const run of all.slice(Math.max(keep, 1))) {
      if (run.status !== "done" && run.status !== "stopped") continue;
      this.runsById.delete(run.id);
      this.logs.delete(run.id);
      this.history.delete(run.id);
    }
  }

  // ── Templates and settings ─────────────────────────────────────────
  async templates(): Promise<TemplateEntry[]> {
    const builtins: TemplateEntry[] = BUILTIN_TEMPLATES.map((t) => ({ id: t.id, name: t.name, builtin: true, path: null, template: structuredClone(t), errors: [] }));
    const files = [...this.userTemplates.values()].sort((a, b) => a.id.localeCompare(b.id)).map((e) => {
      const entry = structuredClone(e);
      if (BUILTIN_TEMPLATES.some((b) => b.id === entry.id)) {
        entry.template = null;
        entry.errors.push(`id: ${entry.id} is a built-in template's id.`);
      }
      return entry;
    });
    return [...builtins, ...files];
  }

  async saveTemplate(input: PipelineTemplate): Promise<string> {
    const template: PipelineTemplate = { ...structuredClone(input), builtin: undefined, path: undefined };
    const problems = validateTemplate(template);
    if (problems.length > 0) throw new Error(problems.join(" "));
    if (BUILTIN_TEMPLATES.some((b) => b.id === template.id)) throw new Error(`${template.id} is a built-in template's id.`);
    if (this.userTemplates.has(template.id)) throw new Error(`A template named ${template.id} already exists.`);
    const path = `~/.workstreams/pipelines/${template.id}.yaml`;
    this.userTemplates.set(template.id, { id: template.id, name: template.name, builtin: false, path, template: { ...template, path }, errors: [] });
    return path;
  }

  /** Every thread's saved settings (what `pipelines::pipelines` lists). */
  allSettings(): PipelineSettings[] {
    return structuredClone([...this.settingsByWs.values()]);
  }

  async settings(workstreamId: string): Promise<PipelineSettings | null> {
    const p = this.settingsByWs.get(workstreamId);
    return p ? structuredClone(p) : null;
  }

  async automations(): Promise<PipelineAutomation[]> {
    return [...this.settingsByWs.values()]
      .filter((p) => (p.frequency || p.config.trigger) && this.host.workstream(p.workstreamId)?.mode === "pipeline")
      .map((p) => ({ workstreamId: p.workstreamId, by: p.frequency ? "schedule" as const : "event" as const, paused: p.paused }));
  }

  async setSettings(workstreamId: string, input: PipelineConfig): Promise<void> {
    const config = normalizeConfig(input);
    const problems = validateConfig(config);
    if (problems.length > 0) throw new Error(problems.join(" "));
    const p = this.settingsByWs.get(workstreamId);
    if (p) {
      p.config = structuredClone(config);
      p.revision += 1;
    } else {
      this.settingsByWs.set(workstreamId, {
        workstreamId, config: structuredClone(config), frequency: null, paused: false, nextRunAt: null,
        lastRunAt: null, lastResult: null, lastError: null, failures: 0, revision: 0,
      });
    }
    this.skipOtherSubjects(workstreamId, config);
    this.host.watchingChanged?.(workstreamId);
    // A monitor thread's mutes or thresholds are read by its source at once (`pipeline_set_settings`).
    this.host.emit("state-changed", { entity: "workstream", id: workstreamId, action: "updated" });
  }

  async existingFiles(workstreamId: string, config: PipelineConfig): Promise<Record<string, string[]>> {
    return this.existing(this.sessionOf(workstreamId, true)!, config, null);
  }

  private existing(session: string, config: PipelineConfig, before: string | null): Record<string, string[]> {
    const found: Record<string, string[]> = {};
    for (const step of config.template.steps) {
      if (step.id === before) break;
      const present = ((step as { produces?: string[] }).produces ?? []).map((f) => render(f, config)).filter((f) => this.files.has(`${session}/${f}`));
      if (present.length > 0) found[step.id] = present;
    }
    return found;
  }

  async setSchedule(workstreamId: string, frequency: ScheduleFrequency | null): Promise<PipelineSettings> {
    const p = this.settingsByWs.get(workstreamId);
    if (!p) throw new Error("Choose the pipeline's template and inputs first.");
    if (frequency) {
      const problem = validateFrequency(frequency);
      if (problem) throw new Error(problem);
    }
    const now = Date.now();
    Object.assign(p, { frequency, nextRunAt: frequency ? nextRunAfter(frequency, now, now) : null, paused: false, failures: 0, revision: p.revision + 1 });
    this.host.watchingChanged?.(workstreamId);
    this.host.emit("state-changed", { entity: "workstream", id: workstreamId, action: "updated" });
    return structuredClone(p);
  }

  /** Settings and schedule together (`pipeline_schedule::configure`). */
  async configure(workstreamId: string, config: PipelineConfig, frequency: ScheduleFrequency | null): Promise<PipelineSettings> {
    if (frequency) {
      const problem = validateFrequency(frequency);
      if (problem) throw new Error(problem);
    }
    const before = structuredClone(this.settingsByWs.get(workstreamId));
    await this.setSettings(workstreamId, config);
    await this.setSchedule(workstreamId, frequency);
    // A monitor or schedule that was paused stays paused on the same template.
    const p = this.settingsByWs.get(workstreamId)!;
    p.paused = !!before?.paused && !!(before.frequency || before.config.trigger) && !!(frequency || config.trigger) && before.config.template.id === config.template.id;
    this.host.watchingChanged?.(workstreamId);
    return structuredClone(p);
  }

  /**
   * Archived or deleted: its schedule pauses (`pipeline_schedule::pause_workstream`;
   * restoring leaves it paused) and its run stops (`pipelines::stop_for_workstream`).
   */
  async stopForWorkstream(workstreamId: string): Promise<void> {
    const p = this.settingsByWs.get(workstreamId);
    if (p?.frequency) {
      p.paused = true;
      p.revision += 1;
    }
    const run = this.current(workstreamId);
    if (run) await this.stop(run.id);
  }

  async pauseSchedule(workstreamId: string, paused: boolean): Promise<void> {
    const p = this.settingsByWs.get(workstreamId);
    if (!p) throw new Error("This workstream has no pipeline.");
    const now = Date.now();
    if (!paused && p.frequency) p.nextRunAt = nextRunAfter(p.frequency, now, now);
    p.paused = paused;
    if (!paused) p.failures = 0;
    p.revision += 1;
    this.host.watchingChanged?.(workstreamId);
    this.host.emit("state-changed", { entity: "workstream", id: workstreamId, action: "updated" });
  }

  async runNow(workstreamId: string): Promise<PipelineRun> {
    const p = this.settingsByWs.get(workstreamId);
    if (!p) throw new Error("Choose the pipeline's template and inputs first.");
    return this.startRun(workstreamId, p.config, null, "manual");
  }

  // ── Reads ───────────────────────────────────────────────────────────
  async runs(workstreamId?: string | null): Promise<PipelineRun[]> {
    return [...this.runsById.values()]
      .filter((r) => !workstreamId || r.workstreamId === workstreamId)
      .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id))
      .map((r) => structuredClone(r));
  }

  async run(id: string): Promise<PipelineRunDetail> {
    const run = this.require(id);
    return structuredClone({ run, log: this.logs.get(id) ?? [], todoHistory: this.history.get(id) ?? [] });
  }

  /** The run a workstream is on (not done or stopped). */
  current(workstreamId: string): PipelineRun | undefined {
    return [...this.runsById.values()]
      .filter((r) => r.workstreamId === workstreamId && r.status !== "done" && r.status !== "stopped")
      .sort((a, b) => b.createdAt - a.createdAt)[0];
  }

  private require(id: string): PipelineRun {
    const run = this.runsById.get(id);
    if (!run) throw new Error(`No pipeline run ${id}`);
    return run;
  }

  // ── The session every mode drives ───────────────────────────────────
  mainTile(workstreamId: string): Tile | undefined {
    const tiles = this.host.tiles(workstreamId).filter((t) => MAIN_TILES.includes(t.tile_type));
    return tiles.find((t) => t.tile_type === "pipeline") ?? tiles[0];
  }

  /** The main tile's session, giving it one when `assign` and it has none (A2). */
  sessionOf(workstreamId: string, assign: boolean): string | null {
    const tile = this.mainTile(workstreamId);
    if (!tile) {
      if (assign) throw new Error("This workstream has no Conversation, Pairing or Pipeline tile.");
      return null;
    }
    const config = parse(tile.config_json);
    const pair = (config.pair ?? {}) as Record<string, unknown>;
    const found = [config.copilot_session_id, config.resume_by_id, pair.sessionId].find(isUuid);
    if (found || !assign) return found ?? null;
    const session = genId();
    if (tile.tile_type === "pair_pilot") config.pair = { ...pair, sessionId: session };
    else Object.assign(config, { copilot_session_id: session, resume_by_id: session });
    this.host.setTileConfig(tile.id, JSON.stringify(config));
    return session;
  }

  // ── Start ───────────────────────────────────────────────────────────
  start(workstreamId: string, config: PipelineConfig, startAt?: string | null): Promise<PipelineRun> {
    return this.startRun(workstreamId, config, startAt ?? null, "manual");
  }

  private async startRun(workstreamId: string, input: PipelineConfig, startAt: string | null, trigger: PipelineRun["trigger"], at?: number): Promise<PipelineRun> {
    const problems = validateConfig(input);
    if (problems.length > 0) throw new Error(problems.join(" "));
    if (this.current(workstreamId)) throw new Error("This workstream's pipeline is already running. Stop that run first.");
    const ws = this.host.workstream(workstreamId);
    if (!ws) throw new Error(`No workstream ${workstreamId}`);
    if (!ws.directory?.trim()) throw new Error("This workstream has no folder to work in.");
    if (ws.status === "archived") throw new Error("This workstream is archived: restore it to run its pipeline.");
    const mode = ws.mode ?? "conversation";
    if (mode !== "pipeline") throw new Error(`This workstream is in ${MODE_LABELS[mode]} mode: switch it to Pipeline to run its pipeline.`);
    if (startAt && !input.template.steps.some((s) => s.id === startAt)) throw new Error(`The template has no step “${startAt}”.`);
    const config = structuredClone(input);
    const session = this.sessionOf(workstreamId, true)!;
    const first = startAt ?? config.template.steps[0]?.id ?? "";
    const started = newEngine(config, { startAt, sessionStarted: this.startedSessions.has(session), existing: this.existing(session, config, first) });
    const now = at ?? Date.now() + this.runsById.size;
    const run: PipelineRun = {
      id: genId(), workstreamId, directory: ws.directory, sessionId: session, trigger, config,
      engine: started.state, status: started.state.status, createdAt: now, updatedAt: now,
    };
    this.runsById.set(run.id, run);
    if (trigger === "event") this.eventRunStarts.push({ workstreamId, at: now });
    const events = config.batch?.length ?? 0;
    const why = trigger === "schedule" ? " on its schedule" : trigger === "event" ? ` for ${events} event${events === 1 ? "" : "s"}` : "";
    this.log(run.id, first, "config", `Started “${config.template.name}” in ${run.directory}${why}.`);
    for (const taken of config.batch ?? []) {
      const stored = this.monitorEvents.find((e) => e.id === taken.id && e.workstreamId === workstreamId && !e.runId);
      if (stored) stored.runId = run.id;
    }
    const limits = effectiveLimits(config);
    if (limits) this.trimRuns(workstreamId, limits.keepRuns);
    await this.setSettings(workstreamId, config);
    await this.applyEffects(run, started.effects);
    this.announce(run.id);
    this.kick(run.id);
    return structuredClone(run);
  }

  // ── Actions ─────────────────────────────────────────────────────────
  private async act(id: string, apply: (run: PipelineRun) => Effect[]): Promise<PipelineRun> {
    const run = this.require(id);
    const effects = apply(run);
    run.status = run.engine.status;
    run.updatedAt = Date.now();
    await this.applyEffects(run, effects);
    this.announce(id);
    this.kick(id);
    return structuredClone(run);
  }

  private take(run: PipelineRun, result: { state: PipelineRun["engine"]; effects: Effect[] }): Effect[] {
    run.engine = result.state;
    return result.effects;
  }

  approve(id: string, gateId: string) {
    return this.act(id, (run) => this.take(run, approveGate(run.engine, run.config, requireGate(gateId))));
  }
  requestChanges(id: string, text: string, gateId: string) {
    return this.act(id, (run) => this.take(run, requestChanges(run.engine, run.config, text, requireGate(gateId))));
  }
  answer(id: string, text: string, gateId: string) {
    return this.act(id, (run) => this.take(run, answerQuestion(run.engine, run.config, text, requireGate(gateId))));
  }
  retry(id: string, gateId: string) {
    return this.act(id, (run) => this.take(run, retryStep(run.engine, run.config, requireGate(gateId))));
  }
  resume(id: string, text: string, gateId: string) {
    return this.act(id, (run) => this.take(run, resumeWithInstructions(run.engine, run.config, text, requireGate(gateId))));
  }
  async stop(id: string) {
    const run = await this.act(id, (r) => {
      const effects = this.take(r, stopRun(r.engine, r.config));
      this.killProcess(id);
      return effects;
    });
    // A run that ended lets the thread's queued events start the next one.
    await this.drain(run.workstreamId);
    return run;
  }
  continueRun(id: string) {
    const run = this.require(id);
    if ((this.host.workstream(run.workstreamId)?.mode ?? "conversation") !== "pipeline") {
      return Promise.reject(new Error("This workstream is in another mode: switch it to Pipeline and the run goes on."));
    }
    return this.act(id, (r) => this.take(r, resume(r.engine, r.config)));
  }
  updateConfig(id: string, next: PipelineConfig) {
    return this.act(id, (run) => {
      const idle = noStepRuns(next);
      if (idle) throw new Error(idle);
      const { template, inputs, name, batch, trigger, skip } = run.config;
      const config = { ...structuredClone(next), template, inputs, name, batch, trigger };
      if (!config.batch) delete config.batch;
      if (!config.trigger) delete config.trigger;
      // Steps left out with inputs this run doesn't have: it keeps its own.
      if (noStepRuns(config)) config.skip = skip;
      const problems = validateConfig(config);
      if (problems.length > 0) throw new Error(problems.join(" "));
      const step = run.engine.running?.step ?? run.engine.gate?.step ?? "";
      const effects: Effect[] = configChanges(run.config, config).map((text) => ({ kind: "log", entry: { step, kind: "config", text } }));
      run.config = config;
      return effects;
    });
  }

  async killStep(id: string, execution: number): Promise<PipelineRun> {
    const run = this.require(id);
    if (!run.engine.running) throw new Error("No step is running.");
    checkExecution(run.engine, execution);
    if (!this.killProcess(id)) return this.act(id, (r) => this.take(r, completeStep(r.engine, r.config, { status: "killed", sessionStarted: false })));
    return structuredClone(run);
  }

  async phoneReplyToRun(id: string, text: string, gateId?: string | null): Promise<PipelineRun> {
    const run = this.require(id);
    const word = text.trim().replace(/[.!]+$/, "").toLowerCase();
    // Stop works mid-turn too; with a gate named, only while that gate is open.
    if (word === "stop") {
      if (gateId && run.engine.gate?.id !== gateId) throw new Error(STALE_GATE);
      return this.stop(id);
    }
    if (!gateId) throw new Error("This reply doesn't say which gate it answers: reply to the run's latest message.");
    const kind = run.engine.gate?.kind;
    if (kind === "question") return this.answer(id, text.trim(), gateId);
    if (kind === "approve") {
      if (word === "approve") return this.approve(id, gateId);
      throw new Error("This run is waiting at a gate: reply “approve” or “stop”.");
    }
    throw new Error("This run isn't waiting for a reply.");
  }

  /** A reply in the workstream's phone thread (`phone_reply_to_workstream`). */
  async phoneReply(workstreamId: string, text: string, gateId: string | null, runId?: string | null): Promise<PipelineRun> {
    const word = text.trim().replace(/[.!]+$/, "").toLowerCase();
    const run = this.current(workstreamId);
    // The phone saw another run (or none): the reply was meant for something that is gone.
    if (runId !== undefined && word !== "run now" && (run?.id ?? null) !== runId) throw new Error(STALE_RUN);
    if (run && word === "run now") throw new Error(`It is already running: ${runHeadline(run)}.`);
    if (run) return this.phoneReplyToRun(run.id, text, gateId);
    if (word !== "run now") throw new Error("No run is going: reply “run now” to start one.");
    const saved = this.settingsByWs.get(workstreamId);
    if (!saved) throw new Error("This workstream has no pipeline yet.");
    return this.startRun(workstreamId, saved.config, null, "manual");
  }

  /** Left for another mode (C2): no new step starts. Refused mid-step. */
  async pauseForSwitch(workstreamId: string): Promise<boolean> {
    const run = this.current(workstreamId);
    if (!run || run.engine.paused) return false;
    await this.act(run.id, (r) => this.take(r, pause(r.engine, r.config)));
    return true;
  }

  /** Back in Pipeline: a paused run goes on. */
  async continueAfterSwitch(workstreamId: string): Promise<string | null> {
    const run = this.current(workstreamId);
    // Back in Pipeline with no run: events queued meanwhile run as one batch.
    if (!run) return this.drain(workstreamId);
    if (!run.engine.paused) return null;
    await this.act(run.id, (r) => this.take(r, resume(r.engine, r.config)));
    return run.id;
  }

  /** As the app closed and started again: runs left under way are settled, then the scheduler's first pass. */
  async restart(now: number = Date.now()): Promise<string[]> {
    await this.interruptAll();
    return this.tick(now, null);
  }

  /** As the app starting: a run left mid-step stops at a failure gate; an event run between turns goes on. */
  async interruptAll(): Promise<void> {
    for (const run of this.runsById.values()) {
      if (!run.engine.running && run.engine.status !== "running") continue;
      if (!run.engine.running && run.trigger === "event") {
        this.kick(run.id);
        continue;
      }
      // A turn that never answers leaves nothing driving its run.
      if (this.pending.delete(run.id)) this.driving.delete(run.id);
      const result = interrupt(run.engine, run.config);
      if (result.effects.length === 0) continue;
      run.engine = result.state;
      run.status = run.engine.status;
      await this.applyEffects(run, result.effects);
      this.announce(run.id);
    }
  }

  private killProcess(id: string): boolean {
    const pending = this.pending.get(id);
    if (!pending) return false;
    this.pending.delete(id);
    this.kills.push({ runId: id, pid: pending.pid });
    pending.resolve({ status: "killed" });
    return true;
  }

  // ── Effects and notifications ───────────────────────────────────────
  private log(runId: string, step: string, kind: LogKind, text: string, tools: string[] = []): void {
    const list = this.logs.get(runId) ?? [];
    list.push({ seq: ++this.seq, step, kind, text, tools, at: this.now() });
    this.logs.set(runId, list);
  }

  private now(): number {
    this.lastAt = Math.max(Date.now(), this.lastAt + 1);
    return this.lastAt;
  }

  private observeTodos(runId: string): boolean {
    const run = this.runsById.get(runId);
    if (!run) return false;
    const history = this.history.get(runId) ?? [];
    const changes = recordTodoStatuses(history, this.host.sessionTodos(run.sessionId), this.now());
    if (changes.length === 0) return false;
    this.history.set(runId, [...history, ...changes]);
    return true;
  }

  private async applyEffects(run: PipelineRun, effects: Effect[]): Promise<void> {
    for (const effect of effects) {
      if (effect.kind === "log") {
        this.log(run.id, effect.entry.step, effect.entry.kind, effect.entry.text);
        continue;
      }
      const name = this.host.workstream(run.workstreamId)?.name ?? "pipeline";
      const headline = effect.event === "finish" ? `“${name}” finished` : effect.event === "failure" || effect.event === "notice" ? `“${name}”: ${effect.title}` : `“${name}” is waiting: ${effect.title}`;
      const text = clip(effect.text, NOTIFY_MAX);
      const tile = this.mainTile(run.workstreamId)?.id ?? `pipeline:${run.id}`;
      const body = `${stepLabel(run.config, effect.step)} · ${run.config.template.name}\n\n${text}`;
      // A step's notice and a run's result can be muted; gates, questions and failures can't.
      const optional = effect.event === "finish" || effect.event === "notice";
      const level = effect.event === "notice" ? ({ failure: "error", "needs-you": "needs-you" } as Record<string, string>)[effect.level ?? ""] ?? "info" : effect.event === "finish" ? "info" : "needs-you";
      const def = run.config.template.steps.find((s) => s.id === effect.step);
      // Its events' source keeps their Inbox entries (the PR inbox).
      const phoneOnly = effect.event === "notice" && def?.type === "notify" && def.inbox === false;
      // An ADO pipeline watch's triage: the Inbox's triage entry.
      const triage = effect.event === "notice" && def?.type === "prompt" && def.entry === "triage" && !!this.host.postTriage;
      if (triage) {
        await this.host.postTriage!(run, def!, effect.text);
        this.host.emit("state-changed", { entity: "pr_inbox", id: "", action: "updated" });
      } else if (!phoneOnly) {
        await this.host.postInbox(run.workstreamId, tile, level, clip(headline, 120), body, !optional);
        this.host.emit("state-changed", { entity: "agent_message", id: "", action: "added" });
      }
      // Mute all silences what a monitor has to say on the phone too; its gates, questions and failures get through.
      const silenced = !!run.config.template.trigger && optional && (this.host.muted?.() ?? false);
      if (!silenced && phoneWants(run.config.phone, effect.event)) {
        const reply = effect.event === "question" ? "\n\nReply to answer." : effect.event === "gate" ? "\n\nReply “approve” or “stop”." : "";
        const tag = effect.gateId ? ` [${effect.gateId}]` : "";
        await this.host.postPhone(`pipeline:${run.workstreamId}`, run.workstreamId, clip(`${headline}${tag}\n${text}${reply}`, NOTIFY_MAX), `Pipeline: ${name}`);
        this.host.emit("state-changed", { entity: "companion_message", id: "", action: "added" });
      }
    }
  }

  private announce(id: string): void {
    this.host.emit("pipeline-run", { id });
  }

  // ── The runner ──────────────────────────────────────────────────────
  /** Lets the workstream's run go on, if it has one. */
  kickCurrent(workstreamId: string): void {
    const run = this.current(workstreamId);
    if (run) this.kick(run.id);
  }

  kick(id: string): void {
    const active = this.driving.get(id);
    if (active) {
      active.dirty = true;
      return;
    }
    this.driving.set(id, { dirty: false });
    void this.drive(id);
  }

  private missing(run: PipelineRun, files: string[]): string[] {
    return files.filter((f) => !this.files.has(`${run.sessionId}/${f}`));
  }

  /** Takes the main tile's switch mark, if set. */
  private takeSwitchNote(workstreamId: string): boolean {
    const tile = this.mainTile(workstreamId);
    if (!tile) return false;
    const config = parse(tile.config_json);
    if (config.switch_note !== true) return false;
    delete config.switch_note;
    this.host.setTileConfig(tile.id, JSON.stringify(config));
    return true;
  }

  private async drive(id: string): Promise<void> {
    for (;;) {
      const run = this.runsById.get(id);
      if (!run) break;
      if (run.engine.running) break;
      const advanced = advance(run.engine, run.config);
      run.engine = advanced.state;
      for (let check = pendingCheck(run.engine, run.config); check; check = pendingCheck(run.engine, run.config)) {
        const resolved = resolveCheck(run.engine, run.config, this.missing(run, check.files));
        const next = advance(resolved.state, run.config);
        run.engine = next.state;
        advanced.effects.push(...resolved.effects, ...next.effects);
      }
      const head = run.engine.queue[0];
      const wouldSpawn = !run.engine.paused && !run.engine.gate && (head?.kind === "turn" || head?.kind === "event");
      if (wouldSpawn && this.openSessions.has(run.sessionId)) {
        const paused = pause(run.engine, run.config);
        run.engine = paused.state;
        advanced.effects.push(...paused.effects, { kind: "log", entry: { step: run.config.template.steps[0]?.id ?? "", kind: "error", text: SESSION_BUSY } });
      }
      const begun = beginStep(run.engine, run.config);
      if (begun) {
        run.engine = begun.state;
        if (this.takeSwitchNote(run.workstreamId)) begun.spawn.prompt = `${pipelineNote(run.config, begun.spawn.step)}\n\n${begun.spawn.prompt}`;
      }
      run.status = run.engine.status;
      run.updatedAt = Date.now();
      await this.applyEffects(run, advanced.effects);
      if (!begun) {
        this.announce(id);
        const active = this.driving.get(id);
        if (active?.dirty) {
          active.dirty = false;
          continue;
        }
        this.driving.delete(id);
        // A run that ended lets the thread's queued events start the next one.
        if (run.status === "done" || run.status === "stopped") await this.drain(run.workstreamId);
        return;
      }
      const spawn = begun.spawn;
      const model = spawn.model ? ` (model ${spawn.model})` : "";
      this.log(id, spawn.step, spawn.kind === "event" ? "event" : "step",
        spawn.eventId ? eventStartText(run.config, spawn.eventId, "run:finish") : `${stepLabel(run.config, spawn.step)} started${model}.`);
      this.observeTodos(id);
      const outcome = await this.execute(run, spawn);
      const current = this.runsById.get(id);
      if (!current) break;
      if (outcome.status !== "failed" || outcome.sessionStarted) this.startedSessions.add(current.sessionId);
      const guarded = outcome.status === "killed" ? outcome : requiresGuard(current.engine, current.config, outcome, this.missing(current, runningRequires(current.engine, current.config)));
      const done = completeStep(current.engine, current.config, guarded);
      current.engine = done.state;
      current.status = current.engine.status;
      current.updatedAt = Date.now();
      this.observeTodos(id);
      await this.applyEffects(current, done.effects);
      this.announce(id);
      if (this.gapMs > 0) await new Promise((r) => setTimeout(r, this.gapMs));
    }
    this.driving.delete(id);
  }

  private matchRule(spawn: Spawn): FakePipelineRule | null {
    const rule = this.rules.find((r) =>
      (r.times === undefined || r.times > 0)
      && (r.eventId ? r.eventId === spawn.eventId : spawn.kind === "turn" && (!r.step || r.step === spawn.step)));
    if (rule && rule.times !== undefined) rule.times -= 1;
    return rule ?? null;
  }

  private async execute(run: PipelineRun, spawn: Spawn): Promise<StepOutcome> {
    const prep = this.host.prepareTurn?.(run, spawn) ?? null;
    if (prep?.note) spawn = { ...spawn, prompt: `[Workstreams: ${prep.note}]\n\n${spawn.prompt}` };
    if (prep?.log) this.log(run.id, spawn.step, "config", prep.log);
    const cwd = prep?.cwd ?? run.directory;
    const command = this.host.copilotCommand(run.workstreamId);
    const { program, args } = headlessArgv(command, spawn.prompt, run.sessionId, spawn.first);
    if (spawn.model && !/(^|\s)--model(=|\s|$)/.test(command ?? "")) args.push("--model", spawn.model);
    const pid = ++this.nextPid;
    this.spawns.push({
      runId: run.id, workstreamId: run.workstreamId, kind: spawn.kind, step: spawn.step, eventId: spawn.eventId ?? null, prompt: spawn.prompt,
      model: spawn.model, first: spawn.first, sessionId: run.sessionId, program, args, cwd, pid,
    });
    this.announce(run.id);
    const rule = this.matchRule(spawn);
    const outcome = rule?.outcome ?? "ok";
    const tools = rule?.tools ?? ["bash"];
    const ended = new Promise<StepOutcome | null>((resolve) => this.pending.set(run.id, { pid, resolve }));
    // A thread's limits stop a step that runs too long (its process is killed).
    const limits = effectiveLimits(run.config);
    const timer = limits ? setTimeout(() => {
      const pending = this.pending.get(run.id);
      if (pending?.pid !== pid) return;
      this.pending.delete(run.id);
      this.kills.push({ runId: run.id, pid });
      pending.resolve({ status: "failed", error: timedOutText(limits.timeoutMinutes), noRetry: true, sessionStarted: true });
    }, limits.timeoutMinutes * this.minuteMs) : null;
    const finish = <T,>(value: T): T => {
      if (timer) clearTimeout(timer);
      if (this.pending.get(run.id)?.pid === pid) this.pending.delete(run.id);
      return value;
    };
    const writes = () => {
      const step = run.config.template.steps.find((s) => s.id === spawn.step) as { produces?: string[] } | undefined;
      const files = rule?.writes ?? (spawn.kind === "turn" ? step?.produces ?? [] : []);
      for (const f of files) this.files.add(`${run.sessionId}/${render(f, run.config)}`);
    };
    if (outcome === "hang" || outcome === "hold") {
      const early = (await ended)!;
      if (early.status === "ok") {
        this.log(run.id, spawn.step, "message", "Done.", tools);
        writes();
      }
      return finish(early);
    }
    const early = await Promise.race([new Promise<null>((r) => setTimeout(() => r(null), this.delayMs)), ended]);
    if (early) return finish(early);
    if (outcome === "crash") return finish({ status: "failed", error: "The run ended with exit code 1: Error: network unreachable", sessionStarted: false });
    if (outcome === "no_answer") return finish({ status: "ok", answer: null });
    const marker = (run.config.template.steps.find((s) => s.id === spawn.step) as { fail_marker?: string } | undefined)?.fail_marker ?? "FAILED:";
    const text = rule?.text ?? (outcome === "needs_input" ? "NEEDS INPUT: Which one should I use?" : outcome === "fail_marker" ? `${marker} 1 finding still open.` : spawn.kind === "event" ? `Done: ${spawn.eventId}.` : `${stepLabel(run.config, spawn.step)} done.`);
    this.log(run.id, spawn.step, "message", text, tools);
    if (outcome === "ok") writes();
    finish(null);
    const question = needsInputQuestion(text);
    if (question !== null) return { status: "needs_input", answer: text, question };
    return { status: "ok", answer: text };
  }
}
