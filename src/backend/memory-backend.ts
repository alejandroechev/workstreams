import { TauriNativeSpeech } from "./tauri-native-speech";
import type { NativeSpeechPort } from "../domain/pair-pilot/native-speech";
import type { DiffOrderView } from "../domain/diff-reading-order";
import { bumpTileGeneration } from "../domain/tile-activity";
import type { DiagramAddition, DiagramBoard, PromptImagePayload, PromptImageQuality, PromptImageShape, StoredImageData } from "../diagram/types";
import { LIMIT_MESSAGE, MAX_RUNNING_PER_TILE, MAX_STORED_SIDE, NOT_AVAILABLE, TIMED_OUT, imageArgv, wrapPrompt } from "../diagram/prompt-image";
import { downscaleImage } from "../diagram/image-data";
import { linkedSessionId } from "../domain/linked-sessions";
import { MemoryTopics } from "./memory-topics";
import { memoryTopicsPort, type TopicsPort } from "./topics-port";
import { MAX_MESSAGES_PER_SESSION } from "../companion/protocol";
import { supportsPrInbox, type PrInboxItem, type PrInboxMute, type PrInboxSnapshot, type PrWatchMode } from "../domain/pr-inbox";
import {
  compareTimes,
  parsePipelineLink,
  branchScopeIncludes,
  pipelineModeWatches,
  type PipelineItem,
  type BranchScope,
  type PipelineMode,
  type PipelineStatus,
  pipelineRepoView,
  type AdoRepoRef,
} from "../domain/pipeline-inbox";
import { checkAgentMessage, HOURLY_CAP, type AgentMessage } from "../domain/agent-messages";
import {
  DEFAULT_SCHEDULE,
  localDay,
  maxWindowMs,
  nextSlot,
  parseSchedule,
  periodLabel,
  scheduleLabel,
  STEP_FETCHES_PER_DAY,
  type DigestRun,
  type KeptRun,
  type PipelineDigest,
} from "../domain/pipeline-digest";
import { digestRunItemId, type InboxMuteState } from "../domain/inbox-mute";
import {
  DEFAULT_TRIAGE_CAP,
  parseVerdict,
  TRIAGE_HISTORY,
  TRIAGE_WORKTREE_DAYS,
  triageBranch,
  triagePrompt,
  type PreviousTriage,
  type TriageBrief,
  type TriageEntry,
  type TriageOpened,
  type TriageSetting,
} from "../domain/pipeline-triage";
import { getAppSettings, resolveCopilotCommand } from "../domain/app-settings";

import { baseKind, MUTE_KINDS, type SyncCheck, type SyncEvent, type SyncMonitorState, type SyncProblem, type SyncThresholds, type SyncVitals } from "../domain/sync-monitor";
import {
  addChange as addPlanningChange,
  SETTABLE_STATES,
  sortTasks as sortPlanTasks,
  parseTeamLink,
  parseWorkItemLink,
  type Change,
  type KtloFeature,
  type Iteration,
  type PlanItem,
  type PlanningConnection,
  type PlanningData,
  type OrphanHidden,
  type OrphanPr,
  type OrphanReport,
  type PlanningState,
  type PublishResult,
} from "../domain/planning";

/** A PR in the in-memory ADO, for the Orphaned PRs tab. */
export interface MemoryPlanningPr extends Omit<OrphanPr, "state" | "url"> {
  status: "active" | "completed" | "abandoned";
  draft: boolean;
  /** Created by you (the connected user). */
  mine: boolean;
  /** Work items linked to it. */
  linkedTo?: number[];
}

/** A run as the in-memory ADO knows it, for pipeline fixtures (ADR 038). */
export interface MemoryPipelineRun {
  id: number;
  number: string;
  result: string;
  finished_at: string;
  branch?: string;
  trigger?: string;
  /** The repo this run built, as ADO reports it. */
  repository?: AdoRepoRef | null;
  /** The commit it built. */
  commit?: string;
  /** The failing step its ADO timeline names (Daily failures fetches it). */
  step?: string;
}
import type { Project, Workstream, Tile, TileType, WorkstreamLayout, CopilotConfigItem, WorkstreamMode } from "../domain/types";
import type { SessionFileComment } from "../domain/file-comments";
import type { Review, ReviewComment, ChangedFile, DiffSides } from "../domain/code-review";
import { CONTENT_SEARCH_MAX_PER_FILE } from "../domain/content-search";
import { compareByCreatedAt } from "../domain/comment-order";
import { headlessArgv, composeRunPrompt, movedNotice, needsInputQuestion, promptFirstLine, validateFrequency, type PeriodicRun, type PeriodicRunKind, type PeriodicSchedule, type PeriodicToolCall } from "../domain/periodic-schedules";
import type {
  Backend,
  CodeTrace,
  CompanionStoredSession,
  TraceStaleness,
  TaskUpdate,
  DevlogExportResult,
  NewPeriodicSchedule,
  PeriodicSchedulePatch,
  StartPeriodicRun,
  TodoCommit,
} from "./types";
import type {
  Task,
  Subtask,
  Label,
  TaskEvent,
  TaskEventKind,
  TaskEventSource,
} from "../domain/tasks";
import { makeTask, makeEvent, sortEvents } from "../domain/tasks";
import type { TaskStatus } from "../domain/task-status";
import { isTerminalStatus } from "../domain/task-status";
import { resolveLabelNames } from "../domain/task-labels";
import { isGeneratedByUs } from "../domain/devlog-render";
import { parseTraceFile, type TraceFile } from "../domain/trace-format";
import { rewriteTileCwd } from "../domain/worktree-change";
import { MemoryPipelines, MODE_LABELS } from "./memory-pipelines";
import { pipelineStartConfig } from "../domain/start-workstream";
import { MemoryFeatureRuns, type FakeCopilotRule, type FeatureRunSpawn } from "./memory-feature-runs";
import { MemoryPairPilot } from "./memory-pair-pilot";
import { MemoryPairBoards } from "./memory-pair-boards";
import type { FeatureRun, FeatureRunDetail, FeatureRunWorkspace } from "../domain/feature-run-engine";
import type { FeatureRunConfig } from "../domain/feature-runs";
import { projectOwningPath } from "../domain/worktree-path";
import {
  transitionLoop,
  type LoopObservedOutcome,
  type LoopRun,
  type LoopRunSummary,
  type LoopDefinition,
  type LoopDefinitionCatalog,
  type LoopSnapshot,
  type LoopSpec,
  type LoopSpecDraft,
  type LoopSummary,
  type LoopTask,
  type PersistedLoopSnapshot,
} from "../domain/loop";

function generateId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function now(): string {
  return new Date().toISOString();
}

function pathSeparator(path: string): string {
  return path.includes("\\") ? "\\" : "/";
}

function parentDirectory(path: string): string {
  const separator = pathSeparator(path);
  const parts = path.split(/[/\\]/);
  if (parts.length <= 1) return "";
  return parts.slice(0, -1).join(separator);
}

function lastSlashSegment(path: string): string {
  const segments = path.split(/[/\\]/).filter(Boolean);
  return segments[segments.length - 1] ?? path;
}

function pathJoin(parent: string, child: string): string {
  if (!parent) return child;
  if (parent.endsWith("/") || parent.endsWith("\\")) return `${parent}${child}`;
  return `${parent}${pathSeparator(parent)}${child}`;
}

/**
 * In-memory Backend implementation for tests and offline development.
 */
const PLANNING_CHANGED_MEANWHILE = "The draft changed meanwhile (an agent or another view) — it has been reloaded; try again";

export class MemoryBackend implements Backend {
  private prInbox: PrInboxSnapshot = { items: [], repos: [], mutes: [] };

  // ── Feature runs (mirror of src-tauri/src/feature_runs.rs, ADR 049) ──
  private featureRuns = new MemoryFeatureRuns({
    workstream: (id) => this.workstreams.get(id),
    project: (id) => this.projects.get(id),
    createWorkstream: (name, directory, opts) => this.createWorkstream(name, directory, opts),
    createTile: (ws, type, title, config) => this.createTile(ws, type, title, config),
    postInbox: async (ws, tile, title, body) => this.postMandatoryInboxMessage(ws, tile, "needs-you", title, body),
    postPhone: async (thread, ws, text, title) => {
      await this.companionPostAppMessage(thread, ws, "result", text, Date.now());
      const session = this.companionSessions.get(thread);
      if (session) session.prompt = title;
    },
    seedSessionFeatures: (sessionId, payload) => this.seedSessionFeatures(sessionId, payload),
    sessionTodos: (sessionId) => (this.sessionTodos.get(sessionId) ?? []).map((t) => ({ id: t.id, status: t.status })),
    setSessionTodoStatus: (sessionId, todoId, status) => {
      const todo = this.sessionTodos.get(sessionId)?.find((t) => t.id === todoId);
      if (!todo) throw new Error(`No todo ${todoId} in session ${sessionId}`);
      todo.status = status;
    },
    copilotCommand: (wsId) => {
      const projectId = this.workstreams.get(wsId)?.project_id;
      return (projectId ? this.projects.get(projectId)?.copilot_command : null) ?? null;
    },
    emit: (event, payload) => {
      if (typeof window === "undefined") return;
      (window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void }).__WS_EMIT__?.(event, payload);
    },
  });

  // ── Pipelines and modes (mirror of src-tauri/src/pipelines.rs, ADR 064) ──
  private memoryPipelines = new MemoryPipelines({
    workstream: (id) => this.workstreams.get(id),
    tiles: (wsId) => [...this.tiles.values()].filter((t) => t.workstream_id === wsId).sort((a, b) => a.created_at.localeCompare(b.created_at)),
    setTileConfig: (tileId, configJson) => {
      const tile = this.tiles.get(tileId);
      if (tile) tile.config_json = configJson;
    },
    postInbox: async (ws, tile, level, title, body, mandatory) => {
      if (mandatory) this.postMandatoryInboxMessage(ws, tile, level, title, body);
      else await this.postAppInboxMessage(ws, tile, level, title, body);
    },
    postPhone: async (thread, ws, text, title) => {
      await this.companionPostAppMessage(thread, ws, "result", text, Date.now());
      const session = this.companionSessions.get(thread);
      if (session) session.prompt = title;
    },
    sessionTodos: (sessionId) => (this.sessionTodos.get(sessionId) ?? []).map((t) => ({ id: t.id, status: t.status })),
    copilotCommand: (wsId) => {
      const projectId = this.workstreams.get(wsId)?.project_id;
      return (projectId ? this.projects.get(projectId)?.copilot_command : null) ?? null;
    },
    emit: (event, payload) => {
      if (typeof window === "undefined") return;
      (window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void }).__WS_EMIT__?.(event, payload);
    },
  });

  pipelines(): MemoryPipelines {
    return this.memoryPipelines;
  }

  /** As pipelines::set_mode: pause (refused mid-step), switch the tile, record the mode, go on in Pipeline. */
  async setWorkstreamMode(workstreamId: string, tileId: string, mode: WorkstreamMode, configJson: string): Promise<void> {
    const ws = this.workstreams.get(workstreamId);
    if (!ws) throw new Error(`No workstream ${workstreamId}`);
    if (!(mode in MODE_LABELS)) throw new Error(`Unknown mode “${mode}”: conversation, pairing or pipeline.`);
    const tile = this.tiles.get(tileId);
    if (!tile || tile.workstream_id !== workstreamId) throw new Error(`Tile ${tileId} isn't in this workstream.`);
    // The main tile says which mode it is in; the field follows it.
    const from = ({ copilot_session: "conversation", pair_pilot: "pairing", pipeline: "pipeline" } as Record<string, WorkstreamMode>)[tile.tile_type];
    if (!from) throw new Error(`A ${tile.tile_type} tile can't switch: only a workstream's Conversation, Pairing or Pipeline tile does.`);
    if (from === mode) throw new Error(`This workstream is already in ${MODE_LABELS[mode]} mode.`);
    const config = JSON.parse(configJson) as Record<string, unknown>;
    if (mode === "pipeline") config.switch_note = true;
    const paused = from === "pipeline" ? await this.memoryPipelines.pauseForSwitch(workstreamId) : false;
    try {
      tile.tile_type = ({ conversation: "copilot_session", pairing: "pair_pilot", pipeline: "pipeline" } as const)[mode];
      tile.config_json = JSON.stringify(config);
      tile.updated_at = new Date().toISOString();
      ws.mode = mode;
    } catch (e) {
      if (paused) await this.memoryPipelines.continueAfterSwitch(workstreamId);
      throw e;
    }
    if (mode === "pipeline") await this.memoryPipelines.continueAfterSwitch(workstreamId);
    this.memoryPipelines.kickCurrent(workstreamId);
  }

  startFeatureRun(originWorkstreamId: string, planTileId: string | null, config: FeatureRunConfig): Promise<FeatureRun> {
    return this.featureRuns.start(originWorkstreamId, planTileId, config);
  }
  listFeatureRuns(originWorkstreamId?: string | null): Promise<FeatureRun[]> {
    return this.featureRuns.list(originWorkstreamId);
  }
  getFeatureRun(id: string): Promise<FeatureRunDetail> {
    return this.featureRuns.get(id);
  }
  featureRunApprove(id: string, gateId?: string | null): Promise<FeatureRun> {
    return this.featureRuns.approve(id, gateId);
  }
  featureRunRequestChanges(id: string, text: string, gateId?: string | null): Promise<FeatureRun> {
    return this.featureRuns.requestChanges(id, text, gateId);
  }
  featureRunAnswer(id: string, text: string, gateId?: string | null): Promise<FeatureRun> {
    return this.featureRuns.answer(id, text, gateId);
  }
  featureRunStop(id: string): Promise<FeatureRun> {
    return this.featureRuns.stop(id);
  }
  featureRunRetryStage(id: string, gateId?: string | null): Promise<FeatureRun> {
    return this.featureRuns.retry(id, gateId);
  }
  featureRunResume(id: string, text: string, gateId?: string | null): Promise<FeatureRun> {
    return this.featureRuns.resume(id, text, gateId);
  }
  featureRunUpdateConfig(id: string, config: FeatureRunConfig): Promise<FeatureRun> {
    return this.featureRuns.updateConfig(id, config);
  }
  featureRunKillStage(id: string, execution: number): Promise<FeatureRun> {
    return this.featureRuns.killStage(id, execution);
  }
  featureRunPhoneReply(id: string, text: string, gateId?: string | null): Promise<FeatureRun> {
    return this.featureRuns.phoneReply(id, text, gateId);
  }
  /** E2E seam: a branch that already exists in the repo. */
  seedBranchForTests(name: string): void {
    this.featureRuns.seedBranch(name);
  }
  featureRunWorkspace(workstreamId: string): Promise<FeatureRunWorkspace> {
    return this.featureRuns.workspace(workstreamId);
  }
  /** E2E seam: what the fake Copilot answers, per stage or event prompt. */
  featureRunFakeScriptForTests(rules: FakeCopilotRule[]): void {
    this.featureRuns.setScript(rules);
  }
  /** E2E seam: the fake agent changes a todo of the run's session (a `sql` tool call). */
  featureRunFakeTodoForTests(runId: string, todoId: string, status: string): Promise<void> {
    return this.featureRuns.fakeTodo(runId, todoId, status);
  }
  /** E2E seam: the fake agent says something (with tool calls) in the running stage. */
  featureRunFakeMessageForTests(runId: string, text: string, tools: string[] = []): void {
    this.featureRuns.fakeMessage(runId, text, tools);
  }
  featureRunFakeDelayForTests(ms: number): void {
    this.featureRuns.delayMs = ms;
  }
  /** E2E seam: every Copilot invocation of a run (argv, session, model, prompt). */
  featureRunSpawnsForTests(runId?: string): FeatureRunSpawn[] {
    return this.featureRuns.spawnLog(runId);
  }
  featureRunKillsForTests(): Array<{ runId: string; pid: number }> {
    return this.featureRuns.killLog();
  }
  featureRunWorktreesForTests(): Array<{ branch: string; path: string }> {
    return this.featureRuns.worktreeLog();
  }
  featureRunEventsForTests(runId: string, stage: import("../domain/feature-runs").StageKey): import("../domain/turn-answer").TurnEvent[] {
    return this.featureRuns.eventsFor(runId, stage);
  }
  featureRunAcceptanceForTests(runId: string, present: boolean): void {
    this.featureRuns.setAcceptance(runId, present);
  }
  featureRunReleaseForTests(runId: string): void {
    this.featureRuns.release(runId);
  }
  setDirtyForTests(directory: string, dirty: boolean): void {
    this.featureRuns.setDirty(directory, dirty);
  }

  seedPrInboxItems(items: PrInboxItem[]): void {
    this.prInbox.items = structuredClone(items);
  }

  async getPrInbox(): Promise<PrInboxSnapshot> {
    return structuredClone({
      items: this.prInbox.items.filter((item) => this.projects.has(item.project_id))
        .map((item) => ({ ...item, repo_name: this.projects.get(item.project_id)!.name })),
      repos: this.prInbox.repos.filter((repo) => this.projects.has(repo.project_id))
        .map((repo) => ({ ...repo, repo_name: this.projects.get(repo.project_id)!.name })),
      mutes: this.prInbox.mutes,
      pipelines: this.pipelineWatches.map((watch) => this.pipelineWithRepo(watch)),
      pipeline_items: [...this.pipelineItems]
        .map((item) => {
          const watch = this.pipelineWatches.find((w) => w.status.id === item.pipeline_id);
          const investigation = this.investigations.get(item.id);
          return {
            ...item,
            repo: watch ? this.pipelineWithRepo(watch).repo_label : null,
            investigation: investigation && this.workstreams.has(investigation.workstream_id) ? investigation.workstream_id : null,
          };
        })
        .sort((a, b) => compareTimes(b.finished_at, a.finished_at) || b.run_id - a.run_id),
      pipeline_digests: this.digestSnapshot(),
      pipeline_triages: this.triageEntries(),
      triage_cap: this.triageCap,
      mute: (this.isInboxMuted(), { ...this.inboxMute }),
      agent_messages: [...this.agentMessages].reverse().map((message) => {
        const ws = this.workstreams.get(message.workstream_id);
        return {
          ...message,
          workstream_name: ws?.name ?? message.workstream_name,
          // A feature run's item opens while its workstream exists (the app resolves the run).
          available: !!ws && (this.tiles.has(message.tile_id) || message.tile_id.startsWith("feature-run:")),
        };
      }),
    });
  }

  // ── Agent messages (mirror of src-tauri/src/inbox_messages.rs, ADR 041) ──
  private agentMessages: AgentMessage[] = [];

  /** What an agent's `inbox.message` does: validated, capped, tied to its tile. */
  postAgentMessage(workstreamId: string, tileId: string, level: string, title: string, body = ""): AgentMessage | null {
    const problem = checkAgentMessage(level, title, body);
    if (problem) throw new Error(problem);
    // Mute all (ADR 045): dropped, as the native command answers {dropped: true}.
    if (this.isInboxMuted()) return null;
    const hourAgo = Date.now() - 60 * 60 * 1000;
    if (this.agentMessages.filter((m) => m.tile_id === tileId && Date.parse(m.created_at) > hourAgo).length >= HOURLY_CAP) {
      throw new Error("This session has sent 20 messages in the last hour");
    }
    const message: AgentMessage = {
      id: generateId(), workstream_id: workstreamId, workstream_name: this.workstreams.get(workstreamId)?.name ?? "",
      tile_id: tileId, level, title: title.trim(), body, is_read: false, created_at: new Date().toISOString(), available: true,
    };
    this.agentMessages.push(message);
    return structuredClone(message);
  }

  /** As inbox_messages::post_mandatory: validated, kept even while the Inbox is muted. */
  postMandatoryInboxMessage(workstreamId: string, tileId: string, level: string, title: string, body: string): void {
    const problem = checkAgentMessage(level, title, body);
    if (problem) throw new Error(problem);
    this.agentMessages.push({
      id: generateId(), workstream_id: workstreamId, workstream_name: this.workstreams.get(workstreamId)?.name ?? "",
      tile_id: tileId, level, title: title.trim(), body, is_read: false, created_at: new Date().toISOString(), available: true,
    });
  }

  /** As inbox_messages::post_from_app: validated, not rate limited. */
  async postAppInboxMessage(workstreamId: string, tileId: string, level: string, title: string, body: string): Promise<void> {
    const problem = checkAgentMessage(level, title, body);
    if (problem) throw new Error(problem);
    if (this.isInboxMuted()) return;
    this.postMandatoryInboxMessage(workstreamId, tileId, level, title, body);
  }

  // ── Periodic schedules (mirror of src-tauri/src/periodic_schedules.rs, ADR 044/046) ──
  private schedules = new Map<string, PeriodicSchedule>();

  /** As INTERACTIVE in periodic_schedules.rs: the first Copilot tile on the session, outside archived workstreams. */
  private interactiveTile(sessionId: string | null): string | null {
    if (!sessionId) return null;
    for (const tile of this.tiles.values()) {
      if (tile.tile_type !== "copilot_session" || linkedSessionId(tile.config_json) !== sessionId) continue;
      const status = this.workstreams.get(tile.workstream_id)?.status;
      if (status === "archived" || status === "archiving") continue;
      return tile.id;
    }
    return null;
  }

  private viewSchedule(schedule: PeriodicSchedule): PeriodicSchedule {
    return { ...structuredClone(schedule), interactive_tile_id: this.interactiveTile(schedule.session_id) };
  }

  async listSchedules(): Promise<PeriodicSchedule[]> {
    return [...this.schedules.values()].sort((a, b) => a.created_at - b.created_at).map((s) => this.viewSchedule(s));
  }

  private checkSchedulePrompt(prompt: string): void {
    if (!prompt.trim()) throw new Error("The prompt is empty.");
    if ([...prompt].length > 20_000) throw new Error("The prompt is longer than 20000 characters.");
  }

  async createSchedule(input: NewPeriodicSchedule): Promise<PeriodicSchedule> {
    this.checkSchedulePrompt(input.prompt);
    const problem = validateFrequency(input.frequency);
    if (problem) throw new Error(problem);
    const tile = this.tiles.get(input.tileId);
    if (!tile) throw new Error(`No tile ${input.tileId}`);
    if (tile.tile_type !== "periodic_session") throw new Error("Only a Periodic session tile can have a schedule.");
    if (tile.workstream_id !== input.workstreamId) throw new Error(`Tile ${input.tileId} is not in workstream ${input.workstreamId}`);
    if ([...this.schedules.values()].some((s) => s.tile_id === input.tileId)) throw new Error("This tile already has a schedule; edit it instead.");
    const schedule: PeriodicSchedule = {
      id: generateId(), tile_id: input.tileId, workstream_id: input.workstreamId, prompt: input.prompt,
      frequency: structuredClone(input.frequency), notify_inbox: input.notifyInbox, notify_phone: input.notifyPhone,
      paused: false, next_run_at: input.nextRunAt, last_run_at: null, last_result: null, last_error: null,
      failures: 0, run_requested: false, run_requested_at: null, created_at: input.createdAt, revision: 0,
      session_id: input.sessionId ?? generateId(), session_started: false, interactive_tile_id: null,
    };
    this.schedules.set(schedule.id, schedule);
    return this.viewSchedule(schedule);
  }

  async updateSchedule(id: string, patch: PeriodicSchedulePatch, expectedRevision?: number, alert?: { title: string; body: string }): Promise<PeriodicSchedule> {
    const schedule = this.schedules.get(id);
    if (!schedule) throw new Error(`No schedule ${id}`);
    // As update_with_alert: the alert is checked first, so both are stored or neither.
    const problem = alert ? checkAgentMessage("error", alert.title, alert.body) : null;
    if (problem) throw new Error(problem);
    if (expectedRevision !== undefined && schedule.revision !== expectedRevision) throw new Error("The schedule changed since it was read.");
    if (patch.prompt !== undefined) this.checkSchedulePrompt(patch.prompt);
    if (patch.frequency !== undefined) {
      const problem = validateFrequency(patch.frequency);
      if (problem) throw new Error(problem);
    }
    const { interactive_tile_id: _computed, session_id: _session, session_started: _started, ...stored } = structuredClone(patch);
    Object.assign(schedule, stored, { revision: schedule.revision + 1 });
    if (alert) await this.postAppInboxMessage(schedule.workstream_id, schedule.tile_id, "error", alert.title, alert.body);
    return this.viewSchedule(schedule);
  }

  /** As periodic_schedules::delete: the schedule goes, and its tile with it. */
  async deleteSchedule(id: string): Promise<void> {
    const schedule = this.schedules.get(id);
    this.schedules.delete(id);
    if (schedule) await this.deleteTile(schedule.tile_id);
  }

  /**
   * Mirror of periodic_schedules::migrate_to_periodic_tiles for one schedule an
   * ordinary Copilot tile had before ADR 046 (seeded): a new Periodic session
   * tile on the same session, and a notice for the old tile to show once.
   */
  async migrateLegacySchedule(
    oldTileId: string,
    legacy: { prompt: string; frequency: PeriodicSchedule["frequency"]; notifyInbox?: boolean; notifyPhone?: boolean; paused?: boolean },
  ): Promise<PeriodicSchedule> {
    const old = this.tiles.get(oldTileId);
    if (!old) throw new Error(`No tile ${oldTileId}`);
    const linked = linkedSessionId(old.config_json);
    const title = promptFirstLine(legacy.prompt).slice(0, 60) || "Periodic session";
    const tile = await this.createTile(old.workstream_id, "periodic_session", title, "{}");
    const schedule = await this.createSchedule({
      tileId: tile.id, workstreamId: old.workstream_id, prompt: legacy.prompt, frequency: legacy.frequency,
      notifyInbox: !!legacy.notifyInbox, notifyPhone: !!legacy.notifyPhone, nextRunAt: null, createdAt: Date.now(), sessionId: linked,
    });
    Object.assign(this.schedules.get(schedule.id)!, { paused: !!legacy.paused, session_started: !!linked });
    const config = JSON.parse(old.config_json || "{}") as Record<string, unknown>;
    old.config_json = JSON.stringify({ ...config, pending_notice: movedNotice(title) });
    return this.viewSchedule(this.schedules.get(schedule.id)!);
  }

  // ── Headless periodic runs (mirror of periodic_runner.rs / periodic_runs.rs, ADR 046) ──
  private periodicRuns: PeriodicRun[] = [];

  private emitPeriodicRun(run: PeriodicRun, finished: boolean): void {
    if (typeof window === "undefined") return;
    (window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void }).__WS_EMIT__?.("periodic-run", { run: structuredClone(run), finished });
  }

  private storePeriodicRun(run: PeriodicRun): PeriodicRun {
    this.periodicRuns.push(run);
    // The newest 50 per tile.
    const mine = this.periodicRuns.filter((r) => r.tile_id === run.tile_id).sort((a, b) => b.started_at - a.started_at);
    const drop = new Set(mine.slice(50).map((r) => r.id));
    this.periodicRuns = this.periodicRuns.filter((r) => !drop.has(r.id));
    return structuredClone(run);
  }

  async startPeriodicRun(input: StartPeriodicRun): Promise<PeriodicRun> {
    const schedule = [...this.schedules.values()].find((s) => s.tile_id === input.tileId);
    if (!schedule || !schedule.session_id) throw new Error(`No schedule for tile ${input.tileId}`);
    if (this.interactiveTile(schedule.session_id)) throw new Error("Paused while open interactively.");
    if (this.periodicRuns.some((r) => r.tile_id === input.tileId && r.status === "running")) throw new Error("A run is already going in this tile.");
    const { program, args } = headlessArgv(input.command, composeRunPrompt(input.prompt), schedule.session_id, !schedule.session_started);
    if (typeof window !== "undefined") {
      const w = window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> };
      if (!w.__WS_INVOKE_LOG__) w.__WS_INVOKE_LOG__ = [];
      w.__WS_INVOKE_LOG__.push({ cmd: "periodic_run_start", args: { tileId: input.tileId, kind: input.kind, prompt: input.prompt, program, args, cwd: input.cwd } });
    }
    const run: PeriodicRun = {
      id: generateId(), schedule_id: schedule.id, tile_id: input.tileId, kind: input.kind, status: "running",
      started_at: input.startedAt, ended_at: null, exit_code: null, prompt: input.prompt, answer: null, question: null,
      error: null, tools: [], messages: [], events_path: null,
    };
    const stored = this.storePeriodicRun(run);
    this.emitPeriodicRun(run, false);
    return stored;
  }

  async listPeriodicRuns(tileId: string): Promise<PeriodicRun[]> {
    return this.periodicRuns.filter((r) => r.tile_id === tileId)
      .sort((a, b) => b.started_at - a.started_at || this.periodicRuns.indexOf(b) - this.periodicRuns.indexOf(a))
      .map((r) => structuredClone(r));
  }

  async getPeriodicRun(id: string): Promise<PeriodicRun | null> {
    const run = this.periodicRuns.find((r) => r.id === id);
    return run ? structuredClone(run) : null;
  }

  async recordPeriodicSkip(tileId: string, kind: PeriodicRunKind, prompt: string, at: number): Promise<PeriodicRun> {
    const schedule = [...this.schedules.values()].find((s) => s.tile_id === tileId);
    if (!schedule) throw new Error(`No schedule for tile ${tileId}`);
    return this.storePeriodicRun({
      id: generateId(), schedule_id: schedule.id, tile_id: tileId, kind, status: "skipped", started_at: at, ended_at: at,
      exit_code: null, prompt, answer: null, question: null, error: null, tools: [], messages: [], events_path: null,
    });
  }

  private runningRun(tileId: string): PeriodicRun {
    const run = this.periodicRuns.find((r) => r.tile_id === tileId && r.status === "running");
    if (!run) throw new Error(`No run going in tile ${tileId}`);
    return run;
  }

  /** E2E seam: the running run's CLI printed a tool call or an agent message (`periodic-run` streams it). */
  periodicRunEventForTests(tileId: string, event: { tool?: PeriodicToolCall; answer?: string; message?: string }): void {
    const run = this.runningRun(tileId);
    if (event.tool) {
      const known = run.tools.find((t) => t.id === event.tool!.id);
      if (known) known.status = event.tool.status;
      else run.tools.push({ ...event.tool });
    }
    // As the native parser: every non-empty agent message is kept, and is the answer so far.
    const message = event.message ?? event.answer;
    if (message !== undefined && message.trim()) run.messages.push(message);
    if (message !== undefined) run.answer = message;
    this.emitPeriodicRun(run, false);
  }

  /** E2E seam: the running run ended, classified as `classify` in periodic_runner.rs does. */
  finishPeriodicRunForTests(tileId: string, end: { exitCode?: number; answer?: string; timedOut?: boolean; spawnError?: string; at?: number }): PeriodicRun {
    const run = this.runningRun(tileId);
    if (end.answer !== undefined) {
      run.answer = end.answer;
      if (end.answer.trim() && run.messages[run.messages.length - 1] !== end.answer) run.messages.push(end.answer);
    }
    run.ended_at = end.at ?? run.started_at + 1000;
    if (end.timedOut) {
      Object.assign(run, { status: "timed_out", error: "The run was still going after 60 minutes, so it was stopped." });
    } else if (end.spawnError) {
      Object.assign(run, { status: "failed", error: `The Copilot command could not start: ${end.spawnError}` });
    } else if ((end.exitCode ?? 0) !== 0) {
      Object.assign(run, { status: "failed", exit_code: end.exitCode, error: `The run ended with exit code ${end.exitCode}` });
    } else {
      const question = run.answer ? needsInputQuestion(run.answer) : null;
      Object.assign(run, { status: question === null ? "ok" : "needs_input", exit_code: 0, question });
    }
    run.tools = run.tools.map((t) => (t.status === "running" ? { ...t, status: "failed" as const } : t));
    const schedule = this.schedules.get(run.schedule_id);
    // As the native runner: once a run started the session, later ones resume it.
    if (schedule && !end.spawnError) Object.assign(schedule, { session_started: true, revision: schedule.revision + 1 });
    this.emitPeriodicRun(run, true);
    return structuredClone(run);
  }

  /** E2E seam: a tile's run log, as an app restart reads it back. */
  seedPeriodicRunsForTests(tileId: string, count: number, startAt: number): void {
    const schedule = [...this.schedules.values()].find((s) => s.tile_id === tileId);
    if (!schedule) throw new Error(`No schedule for tile ${tileId}`);
    for (let i = 0; i < count; i++) {
      this.storePeriodicRun({
        id: generateId(), schedule_id: schedule.id, tile_id: tileId, kind: "scheduled", status: "ok", started_at: startAt + i * 60_000,
        ended_at: startAt + i * 60_000 + 30_000, exit_code: 0, prompt: `Run ${i + 1}`, answer: `Answer ${i + 1}`, question: null,
        error: null, tools: [], messages: [], events_path: null,
      });
    }
  }

  async companionPostAppMessage(tileId: string, workstreamId: string, kind: "prompt" | "result", text: string, at: number): Promise<void> {
    // As companion_messages::post_app_message: the thread is opened, named after the tile, if it has none.
    if (!text.trim()) throw new Error("The message is empty.");
    if (this.companionRevoked.has(tileId)) {
      this.companionRevoked.delete(tileId);
      this.companionSessions.delete(tileId);
    }
    if (!this.companionSessions.has(tileId)) {
      const title = this.tiles.get(tileId)?.title?.trim() || "Copilot session";
      this.companionSessions.set(tileId, { tileId, workstreamId, requestId: `laptop-${tileId}-${at}`, prompt: title, createdAt: at, canSend: true, messages: [] });
    }
    const session = this.companionSessions.get(tileId)!;
    session.messages.push({ id: generateId(), kind, text, at });
    if (session.messages.length > MAX_MESSAGES_PER_SESSION) session.messages.splice(0, session.messages.length - MAX_MESSAGES_PER_SESSION);
  }

  /**
   * E2E seam for the agent commands (the real ones are Rust): what
   * `schedule.run` / `schedule.pause` / `schedule.resume` store, announced as
   * the agent socket does.
   */
  agentScheduleForTests(id: string, action: "run" | "pause" | "resume"): void {
    const schedule = this.schedules.get(id);
    if (!schedule) throw new Error(`No schedule ${id}`);
    if (action === "run") Object.assign(schedule, { run_requested: true, run_requested_at: Date.now() });
    else if (action === "pause") schedule.paused = true;
    else Object.assign(schedule, { paused: false, failures: 0, next_run_at: null });
    schedule.revision += 1;
    if (typeof window !== "undefined") {
      (window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void }).__WS_EMIT__?.("state-changed", { entity: "schedule", id, action });
    }
  }

  // ── Planning (ADR 039): an in-memory ADO team for E2E ──
  private planningAdo: { organization: string; project: string; team: string; iterations: Iteration[]; items: PlanItem[] } = {
    organization: "skype", project: "OneWork", team: "Waimea Bay", iterations: [], items: [],
  };
  private planningSaved: PlanningState = { connection: null, selected_sprint: null, draft: [] };
  private planningFlags = { authError: false, failFetch: false, fetches: 0, writes: 0, nextId: 90000, publishing: false };
  private planningWriteFails: ((change: Change) => boolean) | null = null;
  private planningPrs: MemoryPlanningPr[] = [];
  // ── Sync server monitoring (ADR 040): an in-memory sync server ──
  private syncServer: { url: string | null; health: "ok" | "slow" | "down"; vitals: SyncVitals | null; monitorKey: string | null } =
    { url: null, health: "ok", vitals: null, monitorKey: null };
  private syncStore: { key: string; thresholds: Partial<SyncThresholds>; mutes: Record<string, number>; checks: SyncCheck[]; problems: SyncProblem[]; events: SyncEvent[] } =
    { key: "", thresholds: {}, mutes: {}, checks: [], problems: [], events: [] };
  private syncNotified: SyncEvent[] = [];
  private planningOrphanDays = 30;
  private planningOrphanHidden: OrphanHidden = { prs: [], repos: [] };
  private planningOrphanFetches = 0;
  private planningKtloId: number | null = null;

  /** The team the in-memory ADO serves, with its sprints and work items (me = "Me"). */
  seedPlanningAdo(seed: { organization?: string; project?: string; team?: string; iterations: Iteration[]; items: PlanItem[] }): void {
    this.planningAdo = {
      organization: seed.organization ?? "skype", project: seed.project ?? "OneWork", team: seed.team ?? "Waimea Bay",
      iterations: structuredClone(seed.iterations), items: structuredClone(seed.items),
    };
  }

  setPlanningAuthError(on: boolean): void { this.planningFlags.authError = on; }
  seedPlanningPrs(prs: MemoryPlanningPr[]): void { this.planningPrs = structuredClone(prs); }
  /** A sync server at `url` (the companion's), answering with these vitals to `monitorKey`. */
  seedSyncServer(server: { url?: string | null; health?: "ok" | "slow" | "down"; vitals?: SyncVitals | null; monitorKey?: string | null }): void {
    this.syncServer = { ...this.syncServer, url: "https://sync.example", ...server };
  }
  setSyncHealth(health: "ok" | "slow" | "down"): void { this.syncServer.health = health; }
  setSyncVitals(vitals: SyncVitals | null): void { this.syncServer.vitals = vitals; }
  /** Stored checks, as if made earlier (for the panel's history). */
  seedSyncChecks(checks: SyncCheck[]): void { this.syncStore.checks = structuredClone(checks); }
  /** Desktop notifications shown so far. */
  syncNotifications(): SyncEvent[] { return structuredClone(this.syncNotified); }
  planningOrphansFetchCount(): number { return this.planningOrphanFetches; }
  /** The work items a PR is linked to in the in-memory ADO. */
  planningPrLinks(pr: number): number[] { return [...(this.planningPrs.find((p) => p.id === pr)?.linkedTo ?? [])]; }
  /** Makes the writes of matching changes fail, as an ADO error would; null to stop. */
  failPlanningWrite(test: ((change: Change) => boolean) | null): void { this.planningWriteFails = test; }
  failPlanningFetch(on: boolean): void { this.planningFlags.failFetch = on; }
  planningFetchCount(): number { return this.planningFlags.fetches; }
  planningWrites(): number { return this.planningFlags.writes; }
  planningAdoItems(): PlanItem[] { return structuredClone(this.planningAdo.items); }

  /** Someone else edits an item in ADO: its revision moves on. */
  changePlanningItemInAdo(id: number, patch: Partial<PlanItem>): void {
    const item = this.planningAdo.items.find((i) => i.id === id);
    if (item) Object.assign(item, patch, { rev: item.rev + 1 });
  }

  async planningState(): Promise<PlanningState> {
    return structuredClone(this.planningSaved);
  }

  async planningConnect(url: string): Promise<PlanningConnection> {
    const link = parseTeamLink(url);
    if (!link) throw new Error("That isn't an Azure DevOps team sprint or backlog link. Paste the link of your team's sprint (…/_sprints/taskboard/<team>/…) or backlog (…/_backlogs/backlog/<team>/…).");
    if (this.planningFlags.authError) throw new Error("Azure CLI authentication failed. Install az and run az login for your ADO account.");
    const ado = this.planningAdo;
    if (link.organization.toLowerCase() !== ado.organization.toLowerCase() || link.team.toLowerCase() !== ado.team.toLowerCase()) {
      throw new Error("That team wasn't found, or your Azure CLI account can't see it.");
    }
    const connection: PlanningConnection = {
      organization: ado.organization, project: ado.project, team: ado.team, team_id: "memory-team",
      area_path: `${ado.project}\\Area`, backlog_iteration: `${ado.project}\\CY26`,
      order_field: "Microsoft.VSTS.Common.StackRank", effort_field: "Microsoft.VSTS.Scheduling.StoryPoints",
    };
    this.planningSaved.connection = connection;
    return structuredClone(connection);
  }

  async planningFetch(): Promise<PlanningData> {
    const connection = this.planningSaved.connection;
    if (!connection) throw new Error("Planning isn't connected to a team yet");
    this.planningFlags.fetches += 1;
    if (this.planningFlags.failFetch) throw new Error("ADO connection failed or timed out. Check your network and VPN.");
    const ado = this.planningAdo;
    const iterations = [...ado.iterations].sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""));
    const saved = this.planningSaved.selected_sprint;
    const selected = (saved && iterations.some((i) => i.path === saved) ? saved : null)
      ?? iterations.find((i) => i.timeframe === "current")?.path ?? iterations[iterations.length - 1]?.path ?? "";
    const index = iterations.findIndex((i) => i.path === selected);
    const previous = index > 0 ? iterations[index - 1].path : null;
    const features = ado.items.filter((i) => i.kind === "Feature" && i.assigned_to_me && i.state !== "Closed" && i.state !== "Removed");
    const featureIds = new Set(features.map((f) => f.id));
    const stories = ado.items.filter((i) => i.kind === "User Story" && (
      (i.parent_id !== null && featureIds.has(i.parent_id))
      || (i.assigned_to_me && (i.iteration_path === selected || i.iteration_path === previous))
      || (i.assigned_to_me && (i.state === "New" || i.state === "Active"))))
      .map((story) => {
        if (story.iteration_path !== selected) return story;
        const children = ado.items.filter((t) => t.kind === "Task" && t.parent_id === story.id);
        if (children.length === 0) return story;
        const tasks = sortPlanTasks(children.filter((t) => t.state !== "Removed").map((t) => ({
          id: t.id, rev: t.rev, title: t.title, state: t.state, assigned_to: t.assigned_to,
          assigned_to_me: t.assigned_to_me, order: t.order, url: t.url,
        })));
        const done = tasks.filter((t) => t.state === "Resolved" || t.state === "Closed").length;
        return { ...story, tasks, tasks_done: done, tasks_total: tasks.length };
      });
    // The first default is remembered, so a later rollover is offered, not applied.
    if (!saved && selected) this.planningSaved.selected_sprint = selected;
    return structuredClone({
      connection, me: { id: "me", display_name: "Me", unique_name: "me@example.com" },
      iterations, selected_sprint: selected, previous_sprint: previous, items: [...features, ...stories],
    });
  }

  async syncMonitorCheck(): Promise<SyncCheck | null> {
    const server = this.syncServer;
    if (!server.url) return null;
    const at = Date.now();
    const reachable = server.health !== "down";
    const key = this.syncStore.key;
    let vitals: SyncVitals | null = null;
    let vitalsError: string | null = null;
    if (reachable && key) {
      if (!server.monitorKey) vitalsError = "The server has no MONITOR_KEY configured";
      else if (key !== server.monitorKey) vitalsError = "Invalid monitor key";
      else vitals = structuredClone(server.vitals);
    }
    const check: SyncCheck = {
      at, reachable, latency_ms: server.health === "slow" ? 7000 : reachable ? 90 : 0,
      error: reachable ? null : "No answer within 10 s", vitals, vitals_error: vitalsError,
    };
    this.syncStore.checks = [...this.syncStore.checks.filter((c) => c.at >= at - 86_400_000 && c.at !== at), check];
    return structuredClone(check);
  }

  async syncMonitorState(): Promise<SyncMonitorState> {
    const now = Date.now();
    const mutes = Object.fromEntries(Object.entries(this.syncStore.mutes).filter(([, until]) => until > now));
    return structuredClone({
      configured: !!this.syncServer.url,
      server_url: this.syncServer.url,
      has_key: !!this.syncStore.key,
      thresholds: this.syncStore.thresholds,
      mutes,
      checks: this.syncStore.checks.filter((c) => c.at >= now - 86_400_000),
      problems: this.syncStore.problems,
      events: [...this.syncStore.events].sort((a, b) => b.at - a.at).slice(0, 100),
    });
  }

  async syncMonitorApply(problems: SyncProblem[], events: SyncEvent[], notify: SyncEvent[]): Promise<void> {
    this.syncStore.problems = structuredClone(problems);
    const known = new Set(this.syncStore.events.map((e) => e.id));
    // A mute set while the evaluation ran still wins.
    const muted = this.isInboxMuted();
    const inserted = events.filter((e) => !muted && !known.has(e.id) && !((this.syncStore.mutes[baseKind(e.kind)] ?? 0) > e.at));
    this.syncStore.events.push(...structuredClone(inserted));
    // Only what was actually recorded is notified, so a repeat never alerts twice.
    const insertedIds = new Set(inserted.map((e) => e.id));
    this.syncNotified.push(...structuredClone(notify.filter((e) => insertedIds.has(e.id))));
  }

  async syncMonitorSetKey(key: string): Promise<void> { this.syncStore.key = key.trim(); }

  async syncMonitorSetThresholds(thresholds: Partial<SyncThresholds>): Promise<void> {
    this.syncStore.thresholds = structuredClone(thresholds);
  }

  async syncMonitorMute(kind: string, hours: number): Promise<number> {
    const base = baseKind(kind);
    if (!(MUTE_KINDS as readonly string[]).includes(base)) throw new Error(`Unknown problem kind ${kind}`);
    const until = Date.now() + hours * 3_600_000;
    this.syncStore.mutes[base] = until;
    return until;
  }

  async syncMonitorSetRead(id: string, isRead: boolean): Promise<void> {
    const event = this.syncStore.events.find((e) => e.id === id);
    if (event) event.is_read = isRead;
  }

  async planningOrphans(): Promise<OrphanReport> {
    const connection = this.planningSaved.connection;
    if (!connection) throw new Error("Planning isn't connected to a team yet");
    this.planningOrphanFetches += 1;
    if (this.planningFlags.failFetch) throw new Error("ADO connection failed or timed out. Check your network and VPN.");
    const since = Date.now() - this.planningOrphanDays * 86_400_000;
    const prs = this.planningPrs
      .filter((p) => p.mine && p.status !== "abandoned" && Date.parse(p.created) >= since && !(p.linkedTo?.length))
      .sort((a, b) => b.created.localeCompare(a.created) || b.id - a.id)
      .map((p): OrphanPr => ({
        id: p.id, title: p.title, project: p.project, project_id: p.project_id, repo: p.repo, repo_id: p.repo_id,
        state: p.status === "active" && p.draft ? "draft" : p.status, created: p.created,
        url: `https://dev.azure.com/${connection.organization}/${p.project}/_git/${p.repo.split("/").pop()}/pullrequest/${p.id}`,
      }));
    return structuredClone({ days: this.planningOrphanDays, prs, hidden: this.planningOrphanHidden });
  }

  async planningSetOrphanDays(days: number): Promise<void> {
    if (![7, 30, 90].includes(days)) throw new Error(`The range is 7, 30 or 90 days, not ${days}`);
    this.planningOrphanDays = days;
  }

  async planningHideOrphan(kind: "pr" | "repo", id: string, label: string): Promise<OrphanHidden> {
    const list = kind === "pr" ? this.planningOrphanHidden.prs : this.planningOrphanHidden.repos;
    if (!list.some((h) => h.id === id)) list.push({ id, label });
    return structuredClone(this.planningOrphanHidden);
  }

  async planningUnhideOrphan(kind: "pr" | "repo", id: string): Promise<OrphanHidden> {
    const key = kind === "pr" ? "prs" : "repos";
    this.planningOrphanHidden[key] = this.planningOrphanHidden[key].filter((h) => h.id !== id);
    return structuredClone(this.planningOrphanHidden);
  }

  private readKtlo(id: number): KtloFeature {
    const ado = this.planningAdo;
    const item = ado.items.find((i) => i.id === id);
    if (!item) throw new Error(`Work item #${id} wasn't found, or your Azure CLI account can't see it.`);
    const problem = item.kind !== "Feature"
      ? `#${id} is a ${item.kind}, not a Feature.`
      : item.state === "Closed" || item.state === "Removed" ? `This KTLO feature is ${item.state} — set this semester's.` : null;
    return { id, title: item.title, state: item.state, url: `https://dev.azure.com/${ado.organization}/${ado.project}/_workitems/edit/${id}`, problem };
  }

  async planningKtlo(): Promise<KtloFeature | null> {
    if (!this.planningSaved.connection) throw new Error("Planning isn't connected to a team yet");
    return this.planningKtloId === null ? null : this.readKtlo(this.planningKtloId);
  }

  async planningSetKtlo(text: string): Promise<KtloFeature> {
    const connection = this.planningSaved.connection;
    if (!connection) throw new Error("Planning isn't connected to a team yet");
    const link = parseWorkItemLink(text);
    if (!link) throw new Error("That isn't an Azure DevOps work item link. Paste the feature's link (…/_workitems/edit/<id>).");
    if (link.organization.toLowerCase() !== connection.organization.toLowerCase()) {
      throw new Error(`That link is in another organization (${link.organization}); Planning works in ${connection.organization}.`);
    }
    if (link.project.toLowerCase() !== connection.project.toLowerCase()) {
      throw new Error(`That link is in another project (${link.project}); Planning works in ${connection.project}.`);
    }
    const feature = this.readKtlo(link.id);
    if (feature.problem) throw new Error(feature.problem);
    this.planningKtloId = feature.id;
    return feature;
  }

  async planningSelectSprint(path: string): Promise<void> {
    this.planningSaved.selected_sprint = path;
  }

  private ensureNotPublishing(): void {
    if (this.planningFlags.publishing) throw new Error("Publishing to ADO — try again when it finishes");
  }

  async planningAddChange(change: Change): Promise<Change[]> {
    this.ensureNotPublishing();
    if (change.kind === "link_pr" && change.id <= 0
      && !(change.id < 0 && this.planningSaved.draft.some((c) => c.kind === "create_story" && c.temp_id === change.id))) {
      throw new Error("Link a PR to a work item that exists in ADO, or to a story drafted in this plan");
    }
    if (change.kind === "set_state" && !(SETTABLE_STATES as readonly string[]).includes(change.state)) {
      throw new Error(`"${change.state}" isn't a state Planning sets; use New, Active, Blocked, Resolved or Closed`);
    }
    const creation = (c: Change) => (c.kind === "create_feature" || c.kind === "create_story" ? c.temp_id : null);
    const id = creation(change);
    if (id !== null && this.planningSaved.draft.some((c) => creation(c) === id)) throw new Error(PLANNING_CHANGED_MEANWHILE);
    this.planningSaved.draft = addPlanningChange(this.planningSaved.draft, change);
    return structuredClone(this.planningSaved.draft);
  }

  async planningSetDraft(draft: Change[], base?: Change[]): Promise<void> {
    this.ensureNotPublishing();
    const dangling = draft.find((c) => c.kind === "link_pr" && c.id < 0
      && !draft.some((d) => d.kind === "create_story" && d.temp_id === c.id));
    if (dangling?.kind === "link_pr") throw new Error(`The link of PR ${dangling.pr.id} points at a new story that isn't in the draft`);
    if (base && JSON.stringify(base) !== JSON.stringify(this.planningSaved.draft)) throw new Error(PLANNING_CHANGED_MEANWHILE);
    this.planningSaved.draft = structuredClone(draft);
  }

  /** Publishes like the native side: in order, re-checking each item's revision; never deletes. */
  async planningPublish(): Promise<PublishResult> {
    if (this.planningFlags.publishing) throw new Error("Publishing is already in progress");
    this.planningFlags.publishing = true;
    try {
      return await this.publishPlanningDraft();
    } finally {
      this.planningFlags.publishing = false;
    }
  }

  private async publishPlanningDraft(): Promise<PublishResult> {
    const data = await this.planningFetch();
    // Writes take a round trip to ADO; edits made meanwhile must wait.
    await new Promise((resolve) => setTimeout(resolve, 0));
    const ado = this.planningAdo;
    const result: PublishResult = { written: [], conflicts: [], failures: [], remaining: [] };
    const created = new Map<number, number>();
    const ours = new Map<number, [number, number]>();
    const fieldOf: Record<string, string> = { move: "System.IterationPath", estimate: "Microsoft.VSTS.Scheduling.StoryPoints", retitle: "System.Title", order: "Microsoft.VSTS.Common.StackRank", remove: "System.State", set_state: "System.State" };
    const valueOf = (item: PlanItem, kind: string): string => {
      const v = { move: item.iteration_path, estimate: item.story_points, retitle: item.title, order: item.order, remove: item.state, set_state: item.state }[kind];
      return v === null || v === undefined ? "(empty)" : String(v);
    };
    const draft = this.planningSaved.draft;
    for (const change of draft) {
      // Written with its story's creation; kept below if that didn't happen.
      if (change.kind === "link_pr" && change.id < 0) continue;
      if (change.kind === "create_feature" || change.kind === "create_story") {
        const parent = change.kind === "create_story" ? (change.parent < 0 ? created.get(change.parent) : change.parent) : null;
        if (change.kind === "create_story" && parent === undefined) {
          result.failures.push({ id: change.temp_id, message: "Its feature wasn't created" });
          result.remaining.push(change);
          continue;
        }
        if (this.planningWriteFails?.(change)) {
          result.failures.push({ id: change.temp_id, message: "ADO returned HTTP 500." });
          result.remaining.push(change);
          continue;
        }
        const id = ++this.planningFlags.nextId;
        const parentItem = ado.items.find((i) => i.id === parent);
        ado.items.push({
          id, rev: 1, kind: change.kind === "create_feature" ? "Feature" : "User Story", title: change.title, state: "New",
          assigned_to: "Me", assigned_to_me: true,
          iteration_path: change.kind === "create_feature"
            ? data.connection.backlog_iteration
            : change.iteration ?? parentItem?.iteration_path ?? data.connection.backlog_iteration,
          story_points: change.kind === "create_story" ? change.points : null,
          order: change.kind === "create_story" ? change.order ?? null : null,
          target_date: change.kind === "create_feature" ? change.target_date : null, parent_id: parent ?? null,
          tasks_done: 0, tasks_total: 0, url: `https://dev.azure.com/${ado.organization}/${ado.project}/_workitems/edit/${id}`,
        });
        // PRs linked to this drafted story are linked as it's created.
        for (const link of draft) {
          if (link.kind !== "link_pr" || link.id !== change.temp_id) continue;
          const pr = this.planningPrs.find((p) => p.id === link.pr.id);
          if (pr && !pr.linkedTo?.includes(id)) pr.linkedTo = [...(pr.linkedTo ?? []), id];
        }
        created.set(change.temp_id, id);
        result.written.push(id);
        this.planningFlags.writes += 1;
        continue;
      }
      const item = ado.items.find((i) => i.id === change.id);
      if (!item) {
        result.failures.push({ id: change.id, message: "That item wasn't found, or your Azure CLI account can't see it." });
        result.remaining.push(change);
        continue;
      }
      const seen = ours.get(change.id);
      const expected = seen && seen[0] === change.rev ? seen[1] : change.rev;
      if (item.rev !== expected) {
        result.conflicts.push(change.kind === "link_pr"
          ? { id: item.id, title: item.title, field: "Links", ado_value: `revision ${item.rev}` }
          : { id: item.id, title: item.title, field: fieldOf[change.kind], ado_value: valueOf(item, change.kind) });
        result.remaining.push(change);
        continue;
      }
      if (this.planningWriteFails?.(change)) {
        result.failures.push({ id: change.id, message: "ADO returned HTTP 500." });
        result.remaining.push(change);
        continue;
      }
      switch (change.kind) {
        case "move":
          item.iteration_path = change.to_iteration;
          if (change.assign_to_me) { item.assigned_to = "Me"; item.assigned_to_me = true; }
          break;
        case "estimate": item.story_points = change.points; break;
        case "retitle": item.title = change.title; break;
        case "order": item.order = change.order; break;
        case "remove": item.state = "Removed"; break;
        case "set_state": item.state = change.state; break;
        case "link_pr": {
          const pr = this.planningPrs.find((p) => p.id === change.pr.id);
          if (pr && !pr.linkedTo?.includes(item.id)) pr.linkedTo = [...(pr.linkedTo ?? []), item.id];
          break;
        }
      }
      item.rev += 1;
      ours.set(item.id, [change.rev, item.rev]);
      if (!result.written.includes(item.id)) result.written.push(item.id);
      this.planningFlags.writes += 1;
    }
    for (const change of draft) {
      if (change.kind === "link_pr" && change.id < 0 && !created.has(change.id)) result.remaining.push(change);
    }
    // What stays points at what this publish created and at the revisions it
    // wrote itself, so a retry neither loses a new parent nor conflicts with us.
    result.remaining = result.remaining.map((change) => {
      if (change.kind === "create_story") return { ...change, parent: created.get(change.parent) ?? change.parent };
      if (change.kind === "create_feature") return change;
      const seen = ours.get(change.id);
      return seen && seen[0] === change.rev ? { ...change, rev: seen[1] } : change;
    });
    this.planningSaved.draft = structuredClone(result.remaining);
    return result;
  }

  // ── Pipelines (ADR 038) ──
  private pipelineDefinitions: Array<{ organization: string; project: string; definition_id: number; name: string; runs: MemoryPipelineRun[]; repository?: AdoRepoRef | null; default_branch?: string | null }> = [];
  private pipelineWatches: Array<{ status: PipelineStatus; notifyAfter: string; adoRepo: AdoRepoRef | null; override: string | null; digestSince?: string | null; schedule?: string | null; triage?: TriageSetting }> = [];
  // ── Daily digest (mirror of src-tauri/src/pipeline_digest.rs, ADR 045) ──
  private digestRuns = new Map<string, Array<KeptRun & { digest_id: string | null; fetch_day: string | null }>>();
  private digestClock: () => Date = () => new Date();
  /** Drives the digest's "now" (and the pipelines' quiet periods) in tests. */
  setDigestClock(clock: () => Date): void { this.digestClock = clock; }
  /** The runs a Daily-failures pipeline keeps that no digest covered yet. */
  digestRunsFor(watchId: string): KeptRun[] {
    return structuredClone((this.digestRuns.get(watchId) ?? []).filter((r) => r.digest_id === null)
      .map(({ digest_id: _d, fetch_day: _f, ...run }) => run));
  }
  private stepsByRun = new Map<string, string | null>();
  private timelineLog: number[] = [];
  private timelineFailures = new Set<number>();
  /** Run ids whose timeline was asked for, in order. */
  timelineRequests(): number[] { return [...this.timelineLog]; }
  /** Makes the next timeline request for this run fail, as a network error does. */
  failNextTimeline(runId: number): void { this.timelineFailures.add(runId); }
  /** As pipeline_digest::fetch_steps on a poll: one request per run waiting for its step. */
  /** As pipeline_step_requests: `${watch}|${day}` -> the distinct runs asked for that day. */
  private stepRequests = new Map<string, Set<number>>();
  fetchDigestSteps(only?: { watchId: string; runId: number }): void {
    for (const [watchId, runs] of this.digestRuns) {
      for (const run of runs) {
        if (only && (only.watchId !== watchId || only.runId !== run.run_id)) continue;
        // As natively, the day is read at each request.
        const day = localDay(this.digestClock());
        if (run.step_state !== "pending" || run.digest_id === "dropped") continue;
        // As reserve_request: still Daily failures, and room today for this run.
        if (this.pipelineWatches.find((w) => w.status.id === watchId)?.status.mode !== "failure_report") break;
        const asked = this.stepRequests.get(`${watchId}|${day}`) ?? new Set<number>();
        if (!asked.has(run.run_id) && asked.size >= STEP_FETCHES_PER_DAY) break;
        asked.add(run.run_id);
        this.stepRequests.set(`${watchId}|${day}`, asked);
        this.timelineLog.push(run.run_id);
        if (this.timelineFailures.delete(run.run_id)) continue;
        Object.assign(run, { step: this.stepsByRun.get(`${watchId}:${run.run_id}`) ?? null, step_state: "fetched" });
      }
    }
  }
  private digests: Array<{ id: string; watch_id: string; window_start: string; window_end: string; total: number; failed: number;
    newest_result: string; is_read: boolean; created_at: string; triage_id?: string | null }> = [];
  /** As pipeline_digest::set_schedule: only a Failure-report pipeline has one. */
  async setPipelineReportSchedule(id: string, schedule: string): Promise<void> {
    const parsed = parseSchedule(schedule);
    if (!parsed.ok) throw new Error(parsed.error);
    const watch = this.pipelineWatches.find((w) => w.status.id === id);
    if (!watch) throw new Error("That pipeline isn't watched");
    if (watch.status.mode !== "failure_report") {
      throw new Error("A schedule can only be set for a pipeline in Failure report mode; switch its mode to failure_report first");
    }
    watch.schedule = parsed.value;
  }
  /**
   * As pipeline_digest::run_due on a poller tick: every Failure-report
   * pipeline whose next slot (after its window began) has come gets one entry
   * when it had a failed run (at most the larger of 7 days and its period),
   * and its next window starts now. A due report is dropped while muted.
   */
  runDigestPass(): string[] {
    const now = this.digestClock();
    const muted = this.isInboxMuted();
    const posted: string[] = [];
    for (const watch of this.pipelineWatches) {
      if (watch.status.mode !== "failure_report") continue;
      if (!watch.digestSince) { watch.digestSince = now.toISOString(); continue; }
      const schedule = watch.schedule ?? DEFAULT_SCHEDULE;
      const next = nextSlot(schedule, new Date(watch.digestSince));
      if (next.getTime() > now.getTime()) continue;
      // As natively: the cap is for recovering missed slots only; a normal or deferred window keeps every run.
      const oldest = nextSlot(schedule, next).getTime() <= now.getTime() ? new Date(now.getTime() - maxWindowMs(schedule)) : new Date(0);
      const runs = (this.digestRuns.get(watch.status.id) ?? [])
        .filter((r) => r.digest_id === null && new Date(r.finished_at).getTime() >= oldest.getTime())
        .sort((a, b) => compareTimes(a.finished_at, b.finished_at) || a.run_id - b.run_id);
      const failed = runs.filter((r) => r.result === "failed").length;
      // As natively: Triage on sends a due report to a headless triage, unless the cap is reached;
      // while one runs, the slot posts and starts nothing, and its runs wait for the next one.
      let triaged = false;
      if (!muted && failed > 0 && (watch.triage === "on" || this.triageRunning(watch.status.id))) {
        const admitted = this.admitTriage(watch.status.id, true);
        if (admitted === "running") { watch.digestSince = now.toISOString(); continue; }
        triaged = admitted === "go";
      }
      if (!muted && failed > 0) {
        const id = crypto.randomUUID();
        // As natively: a run seen only after the previous digest widens the window shown.
        const start = new Date(Math.min(Math.max(new Date(watch.digestSince).getTime(), oldest.getTime()),
          ...runs.map((r) => new Date(r.finished_at).getTime())));
        this.digests.push({ id, watch_id: watch.status.id, window_start: start.toISOString(), window_end: now.toISOString(),
          total: runs.length, failed, newest_result: runs[runs.length - 1].result, is_read: false, created_at: now.toISOString() });
        for (const run of runs) { run.digest_id = id; this.consumedRuns.add(`${watch.status.id}:${run.run_id}`); }
        if (triaged) {
          const report = this.digestSnapshot(true).find((d) => d.id === id)!;
          const triage = this.insertTriage(watch.status.id, report, "report", true);
          Object.assign(this.digests.find((d) => d.id === id)!, { triage_id: triage, is_read: true });
        }
        posted.push(id);
      }
      this.dropUndigested(watch.status.id);
      watch.digestSince = now.toISOString();
    }
    return posted;
  }
  private digestSnapshot(withTriaged = false): PipelineDigest[] {
    return [...this.digests].reverse().filter((d) => withTriaged || !d.triage_id).flatMap((d) => {
      const watch = this.pipelineWatches.find((w) => w.status.id === d.watch_id);
      if (!watch) return [];
      const { status } = watch;
      const base = `https://dev.azure.com/${encodeURIComponent(status.organization)}/${encodeURIComponent(status.project)}/_build`;
      const runs: DigestRun[] = (this.digestRuns.get(d.watch_id) ?? [])
        .filter((r) => r.digest_id === d.id && r.result === "failed")
        .sort((a, b) => compareTimes(b.finished_at, a.finished_at) || b.run_id - a.run_id)
        .map((r) => {
          const investigation = this.investigations.get(digestRunItemId(d.id, r.run_id));
          return { run_id: r.run_id, run_number: r.run_number, branch: r.branch, trigger: r.trigger, finished_at: r.finished_at,
            commit: r.commit, url: `${base}/results?buildId=${r.run_id}`, step: r.step, step_state: r.step_state,
            investigation: investigation && this.workstreams.has(investigation.workstream_id) ? investigation.workstream_id : null };
        });
      const investigation = this.investigations.get(d.id);
      return [{
        id: d.id, pipeline_id: d.watch_id, pipeline_name: status.name, project: status.project, organization: status.organization,
        repo: this.pipelineWithRepo(watch).repo_label, window_start: d.window_start, window_end: d.window_end,
        period: periodLabel(d.window_start, d.window_end), total: d.total,
        failed: d.failed, state: d.newest_result === "succeeded" ? "passed_since" as const : "still_failing" as const, runs,
        is_read: d.is_read, created_at: d.created_at,
        investigation: investigation && this.workstreams.has(investigation.workstream_id) ? investigation.workstream_id : null,
      }];
    });
  }
  // ── Mute all (mirror of src-tauri/src/inbox_mute.rs, ADR 045) ──
  private inboxMute: InboxMuteState = { muted: false, until: null };
  /** The one gate every Inbox writer checks; a mute whose end has passed lifts first. */
  isInboxMuted(): boolean {
    const { muted, until } = this.inboxMute;
    // As inbox_mute::state_at: an expired mute ends as of its until, not as of now.
    if (muted && until && new Date(until).getTime() <= this.digestClock().getTime()) this.unmuteInboxNow(new Date(until));
    return this.inboxMute.muted;
  }
  /** Mute all on (until turned off, or until `until`) or off, as inbox_mute::mute / unmute. */
  async setInboxMute(muted: boolean, until?: string | null): Promise<InboxMuteState> {
    if (!muted) {
      this.unmuteInboxNow();
      return { ...this.inboxMute };
    }
    if (until && !(new Date(until).getTime() > this.digestClock().getTime())) {
      throw new Error(Number.isNaN(new Date(until).getTime()) ? "until must be a date and time" : "until must be in the future");
    }
    if (!this.inboxMute.muted) this.mutedSince = this.digestClock().getTime();
    this.inboxMute = { muted: true, until: until ? new Date(until).toISOString() : null };
    this.persistInboxSettings();
    return { ...this.inboxMute };
  }
  private prEventsSeen = new Set<string>();
  private mutedSince: number | null = null;
  private muteIntervals: Array<{ start: number; end: number }> = [];
  /**
   * What a PR poll does with one observed event (E2E seam): recorded once per
   * (PR, kind, summary), and dropped (still marked seen) while the Inbox is muted.
   */
  recordPrInboxEvent(item: PrInboxItem): void {
    const key = `${item.project_id}|${item.pr_id}|${item.kind}|${item.summary}`;
    if (this.prEventsSeen.has(key)) return;
    this.prEventsSeen.add(key);
    if (this.isInboxMuted()) return;
    // As was_muted_at: an event timed inside a past mute is dropped whenever it is seen.
    const at = Date.parse(item.discovered_at);
    if (this.muteIntervals.some((m) => at >= m.start && at <= m.end)) return;
    this.prInbox.items.unshift(structuredClone(item));
  }
  private unmuteInboxNow(effective: Date = this.digestClock()): void {
    const was = this.inboxMute.muted;
    this.inboxMute = { muted: false, until: null };
    this.persistInboxSettings();
    if (!was) return;
    this.muteIntervals.push({ start: this.mutedSince ?? effective.getTime(), end: effective.getTime() });
    this.mutedSince = null;
    const at = effective.toISOString();
    for (const watch of this.pipelineWatches) {
      if (compareTimes(watch.notifyAfter, at) < 0) watch.notifyAfter = at;
      if (watch.status.mode === "failure_report") watch.digestSince = at;
      this.dropUndigested(watch.status.id);
    }
  }
  private inboxSettingsStore: Pick<Storage, "getItem" | "setItem"> | null = null;
  /** Keeps the mute across reloads (E2E: localStorage), as the native settings table does. */
  useInboxSettingsStore(store: Pick<Storage, "getItem" | "setItem">): void {
    this.inboxSettingsStore = store;
    try {
      const saved = JSON.parse(store.getItem("ws-memory-inbox-settings") ?? "null") as { mute?: InboxMuteState } | null;
      if (saved?.mute) this.inboxMute = { muted: !!saved.mute.muted, until: saved.mute.until ?? null };
    } catch { /* a damaged entry is ignored */ }
  }
  private persistInboxSettings(): void {
    this.inboxSettingsStore?.setItem("ws-memory-inbox-settings", JSON.stringify({ mute: this.inboxMute }));
  }
  private dropUndigested(watchId: string): void {
    for (const run of this.digestRuns.get(watchId) ?? []) {
      if (run.digest_id !== null) continue;
      run.digest_id = "dropped";
      this.consumedRuns.add(`${watchId}:${run.run_id}`);
    }
  }
  /** As pipeline_digest_consumed: runs a digest covered or dropped, kept apart from Inbox retention. */
  private consumedRuns = new Set<string>();
  /**
   * As inbox_retention::expire: read pipeline runs, digests and agent messages
   * older than 5 days go (with a digest's runs); what digests consumed stays.
   */
  expireReadEntries(now: Date): void {
    const cutoff = now.getTime() - 5 * 24 * 60 * 60 * 1000;
    const old = (entry: { is_read: boolean }, at: string) => entry.is_read && Date.parse(at) < cutoff;
    const gone = new Set(this.digests.filter((d) => old(d, d.created_at)).map((d) => d.id));
    this.digests = this.digests.filter((d) => !gone.has(d.id));
    for (const [watchId, runs] of this.digestRuns) {
      this.digestRuns.set(watchId, runs.filter((r) => r.digest_id !== "dropped" && !(r.digest_id && gone.has(r.digest_id))));
    }
    this.pipelineItems = this.pipelineItems.filter((i) => !old(i, i.discovered_at));
    this.agentMessages = this.agentMessages.filter((m) => !old(m, m.created_at));
  }
  /** As pipeline_digest::store_runs: one fetch slot per failed run while the day has fewer than 20. */
  private keepDigestRun(watchId: string, run: MemoryPipelineRun): void {
    const runs = this.digestRuns.get(watchId) ?? [];
    this.digestRuns.set(watchId, runs);
    let kept = runs.find((r) => r.run_id === run.id);
    if (!kept && this.consumedRuns.has(`${watchId}:${run.id}`)) return;
    if (kept && (kept.digest_id !== null || kept.result === run.result)) return;
    if (kept) Object.assign(kept, { result: run.result, run_number: run.number, finished_at: run.finished_at, commit: run.commit ?? "" });
    else {
      kept = { run_id: run.id, run_number: run.number, result: run.result, branch: run.branch ?? "main", trigger: run.trigger ?? "Scheduled",
        finished_at: run.finished_at, commit: run.commit ?? "", step: null, step_state: "none", digest_id: null, fetch_day: null };
      runs.push(kept);
    }
    this.stepsByRun.set(`${watchId}:${run.id}`, run.step ?? null);
    if (run.result !== "failed" || kept.step_state !== "none") return;
    const day = localDay(this.digestClock());
    if (runs.filter((r) => r.fetch_day === day).length < STEP_FETCHES_PER_DAY) Object.assign(kept, { step_state: "pending", fetch_day: day });
    else kept.step_state = "not_fetched";
    // The pass that saw it fetches its step; one that failed waits for a later pass.
    this.fetchDigestSteps({ watchId, runId: run.id });
  }
  private pipelineItems: PipelineItem[] = [];
  private pipelineAuthError = false;

  /** A pipeline the in-memory ADO can resolve, with its finished runs (newest last or any order). */
  seedPipelineDefinition(definition: { organization: string; project: string; definition_id: number; name: string; runs?: MemoryPipelineRun[]; repository?: AdoRepoRef | null; default_branch?: string | null }): void {
    this.pipelineDefinitions.push({ ...definition, runs: [...(definition.runs ?? [])] });
  }

  /** A pipeline's status with its repos worked out now, as the native side does on every read. */
  private pipelineWithRepo(watch: { status: PipelineStatus; adoRepo: AdoRepoRef | null; override: string | null; schedule?: string | null; triage?: TriageSetting }): PipelineStatus {
    const schedule = watch.status.mode === "failure_report" ? watch.schedule ?? DEFAULT_SCHEDULE : null;
    const triages = this.triageHistory(watch.status.id);
    return {
      ...watch.status, ado_repo: watch.adoRepo, ...pipelineRepoView(watch.adoRepo, watch.override, [...this.projects.values()]),
      report_schedule: schedule, schedule_label: schedule ? scheduleLabel(schedule) : null,
      triage: watch.triage ?? "off", last_triage: triages[0] ?? null, triages,
    };
  }

  // ── Triage (mirror of src-tauri/src/pipeline_triage.rs, ADR 047) ──
  private triages: Array<TriageBrief & { watch_id: string; ado: string; source: string; session_id: string; report: PipelineDigest; cwd: string;
    worktree: { path: string; repo_dir: string; project_id: string; branch: string } | null; worktree_removed: boolean; is_read: boolean;
    opened: string | null; prompt: string }> = [];
  /** As pipeline_triage_starts: automatic starts, for the rolling cap. */
  private triageStarts: number[] = [];
  private triageCap = DEFAULT_TRIAGE_CAP;
  private triageSpawnLog: Array<{ id: string; program: string; args: string[]; cwd: string }> = [];
  private triageWorktreeLog: Array<{ id: string; repo: string; path: string; branch: string; base: string }> = [];
  private triageRemovalLog: string[] = [];
  private triageWorktreeFailure: string | null = null;
  /** Where hidden triage worktrees go (next to the database, natively). */
  triageRoot = "/Users/demo/Library/Application Support/workstreams/triage-worktrees";
  /** Every headless triage process started, as a plain process (no terminal). */
  triageSpawns(): Array<{ id: string; program: string; args: string[]; cwd: string }> { return structuredClone(this.triageSpawnLog); }
  /** The hidden worktrees triages asked git for. */
  triageWorktreeRequests(): Array<{ id: string; repo: string; path: string; branch: string; base: string }> { return structuredClone(this.triageWorktreeLog); }
  /** The hidden worktrees removed (a NO_ISSUE, or 7 days unopened). */
  triageWorktreeRemovals(): string[] { return [...this.triageRemovalLog]; }
  /** Makes the next triage worktrees fail with this git error; null to stop. */
  failTriageWorktree(error: string | null): void { this.triageWorktreeFailure = error; }

  async setPipelineTriage(id: string, value: TriageSetting): Promise<void> {
    if (value !== "on" && value !== "off") throw new Error(`Unknown triage setting '${value}'; expected on or off`);
    const watch = this.pipelineWatches.find((w) => w.status.id === id);
    if (!watch) throw new Error("That pipeline isn't watched");
    if (watch.status.mode !== "failure_report") {
      throw new Error("Triage can only be set for a pipeline in Failure report mode; switch its mode to failure_report first");
    }
    watch.triage = value;
  }

  async setPipelineTriageCap(value: number): Promise<number> {
    if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error(`The triage cap must be 0 to 100 automatic triages a day; got ${value}`);
    this.triageCap = value;
    return value;
  }

  /** A watch's ADO pipeline (organization, project, definition), whatever its watch id. */
  private adoKey(watchId: string): string {
    const s = this.pipelineWatches.find((w) => w.status.id === watchId)?.status;
    return s ? `${s.organization}|${s.project}|${s.definition_id}`.toLowerCase() : `watch:${watchId}`;
  }

  /** As pipeline_triage::running_for: a triage of this ADO pipeline runs. */
  private triageRunning(watchId: string): boolean {
    const key = this.adoKey(watchId);
    return this.triages.some((t) => t.ado === key && t.status === "running");
  }

  /** As pipeline_triage::admit. */
  private admitTriage(watchId: string, automatic: boolean): "go" | "running" | "cap" {
    if (this.triageRunning(watchId)) return "running";
    if (!automatic) return "go";
    const dayAgo = this.digestClock().getTime() - 24 * 60 * 60 * 1000;
    this.triageStarts = this.triageStarts.filter((at) => at > dayAgo);
    return this.triageStarts.length >= this.triageCap ? "cap" : "go";
  }

  /** As pipeline_triage::insert, then the app's start: the hidden worktree and the headless run. */
  private insertTriage(watchId: string, report: PipelineDigest, source: string, automatic: boolean): string {
    const now = this.digestClock();
    const id = crypto.randomUUID();
    const watch = this.pipelineWatches.find((w) => w.status.id === watchId)!;
    const status = this.pipelineWithRepo(watch);
    const previous = this.triages.filter((t) => t.watch_id === watchId && t.status !== "running")
      .sort((a, b) => b.started_at.localeCompare(a.started_at))[0];
    const project = status.repos[0] ? this.projects.get(status.repos[0].id) : undefined;
    let cwd = this.investigationHome;
    let worktree: (typeof this.triages)[number]["worktree"] = null;
    let checkout = `- Checkout: none (repo ${status.repo_label ?? "none linked"})`;
    if (project) {
      const path = `${this.triageRoot}/${id}`;
      const branch = triageBranch(status.name, id);
      const base = `origin/${status.default_branch ?? "main"}`;
      this.triageWorktreeLog.push({ id, repo: project.directory, path, branch, base });
      if (this.triageWorktreeFailure) {
        checkout = `- Checkout: none; creating a worktree of ${project.name} failed (${this.triageWorktreeFailure})`;
      } else {
        worktree = { path, repo_dir: project.directory, project_id: project.id, branch };
        cwd = path;
        checkout = `- Checkout: a worktree of ${project.name} on the new branch ${branch}, created from ${base}`;
      }
    }
    const prompt = triagePrompt(report, previous ? previous as PreviousTriage : null, checkout);
    const sessionId = crypto.randomUUID();
    const { program, args } = headlessArgv(resolveCopilotCommand(project ?? null), composeRunPrompt(prompt), sessionId, true);
    this.triages.push({
      id, watch_id: watchId, ado: this.adoKey(watchId), source, automatic, status: "running", verdict: null, reason: null, question: null, summary: null,
      started_at: now.toISOString(), ended_at: null, in_inbox: false, workstream_id: null, session_id: sessionId, report, cwd,
      worktree, worktree_removed: false, is_read: false, opened: null, prompt,
    });
    if (automatic) this.triageStarts.push(now.getTime());
    this.trimTriages(watchId);
    this.triageSpawnLog.push({ id, program, args, cwd });
    return id;
  }

  /** As pipeline_triage::trim_history. */
  private trimTriages(watchId: string): void {
    const own = this.triages.filter((t) => t.watch_id === watchId).sort((a, b) => b.started_at.localeCompare(a.started_at));
    const drop = new Set(own.slice(TRIAGE_HISTORY).filter((t) => t.status !== "running"
      && (!t.worktree || t.worktree_removed || t.opened) && !(t.in_inbox && !t.is_read)).map((t) => t.id));
    this.triages = this.triages.filter((t) => !drop.has(t.id));
  }

  private triageBrief(t: (typeof this.triages)[number]): TriageBrief {
    return { id: t.id, status: t.status, verdict: t.verdict, reason: t.reason, question: t.question, summary: t.summary, automatic: t.automatic,
      started_at: t.started_at, ended_at: t.ended_at, in_inbox: t.in_inbox, workstream_id: t.opened && this.workstreams.has(t.opened) ? t.opened : null };
  }

  private triageHistory(watchId: string): TriageBrief[] {
    return this.triages.filter((t) => t.watch_id === watchId)
      .sort((a, b) => b.started_at.localeCompare(a.started_at) || this.triages.indexOf(b) - this.triages.indexOf(a))
      .slice(0, TRIAGE_HISTORY).map((t) => this.triageBrief(t));
  }

  private triageEntries(): TriageEntry[] {
    return this.triages.filter((t) => t.in_inbox && this.pipelineWatches.some((w) => w.status.id === t.watch_id))
      .sort((a, b) => (b.ended_at ?? b.started_at).localeCompare(a.ended_at ?? a.started_at))
      .map((t) => ({ ...this.triageBrief(t), pipeline_id: t.watch_id, pipeline_name: this.pipelineWatches.find((w) => w.status.id === t.watch_id)!.status.name,
        session_id: t.session_id, is_read: t.is_read, report: structuredClone(t.report) }));
  }

  /**
   * Ends a running triage as its headless process would (test seam): the final
   * answer, or a non-zero exit, a spawn error, a timeout. As pipeline_triage::finish.
   */
  finishTriage(id: string, outcome: { answer?: string; exitCode?: number; timedOut?: boolean; spawnError?: string }): void {
    const t = this.triages.find((x) => x.id === id && x.status === "running");
    if (!t) throw new Error(`No running triage ${id}`);
    const answer = outcome.answer ?? null;
    const question = answer ? needsInputQuestion(answer) : null;
    let status: TriageBrief["status"] = "inconclusive";
    let verdict: TriageBrief["verdict"] = null;
    let reason: string | null = null;
    let summary = answer;
    if (outcome.timedOut) reason = "The triage timed out: still going after 60 minutes, so it was stopped";
    else if (outcome.spawnError) reason = `The Copilot command could not start: ${outcome.spawnError}`;
    else if ((outcome.exitCode ?? 0) !== 0) reason = `The run ended with exit code ${outcome.exitCode}`;
    else if (question !== null) reason = "The agent needs input to decide";
    else {
      const parsed = parseVerdict(answer ?? "");
      if (parsed.ok) {
        verdict = parsed.verdict;
        status = parsed.verdict === "ISSUE" ? "issue" : "no_issue";
        summary = parsed.summary;
      } else reason = parsed.reason;
    }
    Object.assign(t, { status, verdict, reason, question, summary, ended_at: this.digestClock().toISOString(), is_read: false,
      in_inbox: status !== "no_issue" && !this.isInboxMuted() });
    if (status === "no_issue") this.removeTriageWorktree(t);
  }

  private removeTriageWorktree(t: (typeof this.triages)[number]): void {
    if (!t.worktree || t.worktree_removed || t.opened) return;
    if (!t.worktree.path.startsWith(`${this.triageRoot}/`)) return;
    this.triageRemovalLog.push(t.worktree.path);
    t.worktree_removed = true;
  }

  /** As pipeline_triage::interrupt_running at start (test seam for a restart). */
  interruptRunningTriages(): number {
    const running = this.triages.filter((t) => t.status === "running");
    for (const t of running) {
      Object.assign(t, { status: "inconclusive", reason: "Interrupted: the app closed while the triage ran", ended_at: this.digestClock().toISOString(),
        is_read: false, in_inbox: !this.isInboxMuted() });
    }
    return running.length;
  }

  /** As pipeline_triage::clean_stale on a poller tick: unopened worktrees older than 7 days go. */
  cleanStaleTriageWorktrees(): void {
    const cutoff = this.digestClock().getTime() - TRIAGE_WORKTREE_DAYS * 24 * 60 * 60 * 1000;
    for (const t of this.triages) {
      if (t.status !== "running" && Date.parse(t.started_at) <= cutoff) this.removeTriageWorktree(t);
    }
  }

  /** As pipeline_triage::report_for: a report, a run notification, or a pipeline's current failures. */
  private triageReportFor(source: string): { watchId: string; report: PipelineDigest; kind: string } {
    const report = this.digestSnapshot(true).find((d) => d.id === source);
    if (report) return { watchId: report.pipeline_id, report, kind: "report" };
    const now = this.digestClock().toISOString();
    const single = (watchId: string, id: string, run: DigestRun): PipelineDigest => {
      const watch = this.pipelineWatches.find((w) => w.status.id === watchId)!;
      const status = this.pipelineWithRepo(watch);
      return { id, pipeline_id: watchId, pipeline_name: status.name, project: status.project, organization: status.organization, repo: status.repo_label,
        window_start: run.finished_at, window_end: now, period: "", total: 1, failed: 1, state: "still_failing", runs: [run], is_read: false,
        created_at: now, investigation: null };
    };
    const item = this.pipelineItems.find((i) => i.id === source);
    if (item) {
      if (item.result !== "failed") throw new Error(`Only failed runs can be triaged; run #${item.run_number} ${item.result}`);
      return { watchId: item.pipeline_id, kind: "run", report: single(item.pipeline_id, source, { run_id: item.run_id, run_number: item.run_number,
        branch: item.branch, trigger: item.trigger, finished_at: item.finished_at, commit: "", url: item.url, step: null, step_state: "none", investigation: null }) };
    }
    const watch = this.pipelineWatches.find((w) => w.status.id === source);
    if (!watch) throw new Error(`No pipeline, report or run notification with id ${source}`);
    const { status } = watch;
    const base = `https://dev.azure.com/${encodeURIComponent(status.organization)}/${encodeURIComponent(status.project)}/_build`;
    const kept = (this.digestRuns.get(source) ?? []).filter((r) => r.digest_id === null)
      .sort((a, b) => compareTimes(a.finished_at, b.finished_at) || a.run_id - b.run_id);
    const failed: DigestRun[] = kept.filter((r) => r.result === "failed").reverse().map((r) => ({ run_id: r.run_id, run_number: r.run_number,
      branch: r.branch, trigger: r.trigger, finished_at: r.finished_at, commit: r.commit, url: `${base}/results?buildId=${r.run_id}`, step: r.step,
      step_state: r.step_state, investigation: null }));
    if (failed.length > 0) {
      const report = single(source, source, failed[0]);
      Object.assign(report, { total: kept.length, failed: failed.length, runs: failed, window_start: kept[0].finished_at,
        state: kept[kept.length - 1].result === "succeeded" ? "passed_since" : "still_failing", period: periodLabel(kept[0].finished_at, now) });
      return { watchId: source, report, kind: "pipeline" };
    }
    const latest = [...this.pipelineItems].filter((i) => i.pipeline_id === source && i.result === "failed")
      .sort((a, b) => compareTimes(b.finished_at, a.finished_at))[0];
    if (!latest) throw new Error(`No failed runs of ${status.name} to triage yet`);
    return { ...this.triageReportFor(latest.id), kind: "pipeline" };
  }

  /** Triage now (as pipeline_triage::begin_now): not capped; refused while muted or while one runs. */
  async triagePipelineNow(source: string): Promise<string> {
    if (this.isInboxMuted()) throw new Error("The Inbox is muted, so no triage starts; turn Mute all off first");
    const { watchId, report, kind } = this.triageReportFor(source);
    if (this.admitTriage(watchId, false) === "running") throw new Error(`A triage of ${report.pipeline_name} is already running`);
    return this.insertTriage(watchId, report, kind, false);
  }

  /** Opens in flight, so concurrent ones share one (the native side holds the database lock). */
  private triageOpening = new Map<string, Promise<TriageOpened>>();

  /**
   * Open in new workstream (as pipeline_triage::open_workstream): the
   * workstream (on the worktree, or standalone at home) and its Copilot tile
   * resuming the triage's session, made once.
   */
  async openTriageWorkstream(id: string): Promise<TriageOpened> {
    const opening = this.triageOpening.get(id);
    if (opening) return opening.then((o) => ({ ...o, created: false }));
    const open = this.openTriageNow(id);
    this.triageOpening.set(id, open);
    try { return await open; } finally { this.triageOpening.delete(id); }
  }

  private async openTriageNow(id: string): Promise<TriageOpened> {
    const t = this.triages.find((x) => x.id === id);
    if (!t) throw new Error(`No triage ${id}`);
    if (t.status === "running") throw new Error("The triage is still running; open it once it ends");
    if (t.status !== "issue" && t.status !== "inconclusive") {
      throw new Error("Only a triage that found an issue or was inconclusive can be opened as a workstream");
    }
    const pipeline = this.pipelineWatches.find((w) => w.status.id === t.watch_id)?.status.name ?? "pipeline";
    const name = `Triage ${pipeline} ${t.started_at.slice(0, 10)}`;
    let ws = t.opened ? this.workstreams.get(t.opened) : undefined;
    let created = false;
    if (!ws) {
      const worktree = t.worktree && !t.worktree_removed ? t.worktree : null;
      ws = await this.createWorkstream(name, worktree?.path ?? this.investigationHome, worktree
        ? { projectId: worktree.project_id, workstreamType: "worktree", worktreeBranch: worktree.branch }
        : { workstreamType: "standalone" });
      t.opened = ws.id;
      created = true;
    }
    const directory = ws.directory ?? this.investigationHome;
    const resumes = (tile: Tile) => {
      try {
        const c = JSON.parse(tile.config_json || "{}") as { copilot_session_id?: string; resume_by_id?: string };
        return c.copilot_session_id === t.session_id || c.resume_by_id === t.session_id;
      } catch { return false; }
    };
    let tile = [...this.tiles.values()].find((x) => x.workstream_id === ws!.id && x.tile_type === "copilot_session" && resumes(x));
    if (!tile) {
      tile = await this.createTile(ws.id, "copilot_session", name, JSON.stringify({
        session_name: name, copilot_session_id: t.session_id, resume_by_id: t.session_id, is_resumed: true, cwd: directory,
        created_at: this.digestClock().toISOString(),
      }));
    }
    return { workstream_id: ws.id, created, session_id: t.session_id, tile_id: tile.id, directory, name };
  }

  // ── Pipeline investigations made before triage (ADR 038, ADR 045): only read now ──
  private adoRequests = 0;
  /** How many times this backend asked Azure DevOps (adding pipelines). */
  adoRequestCount(): number { return this.adoRequests; }
  /** An entry's investigation workstream, by notification, report or `drun:<report>:<run>` id. */
  private investigations = new Map<string, { workstream_id: string }>();
  /** Where standalone work (a triage without a repo) happens (the home directory natively). */
  investigationHome = "/Users/demo";
  /** An investigation made before the upgrade (E2E seam): the entry links to its workstream. */
  seedInvestigation(eventId: string, workstreamId: string): void { this.investigations.set(eventId, { workstream_id: workstreamId }); }

  /** Sets a repo's git remote, as the native side detects it from the folder. */
  setProjectRemote(id: string, remote: string | null): void {
    const project = this.projects.get(id);
    if (!project) throw new Error(`No repo ${id}`);
    project.git_remote = remote;
  }

  /** A pipeline watched before repos were detected: it has none stored. */
  forgetPipelineRepo(id: string): void {
    const watch = this.pipelineWatches.find((w) => w.status.id === id);
    if (watch) watch.adoRepo = null;
  }

  async setPipelineWatchRepo(id: string, repo: string): Promise<void> {
    const watch = this.pipelineWatches.find((w) => w.status.id === id);
    if (!watch) throw new Error("That pipeline isn't watched");
    if (repo !== "auto" && repo !== "none" && !this.projects.has(repo)) throw new Error(`No repo with id ${repo}`);
    watch.override = repo === "auto" ? null : repo;
  }

  /** Makes adding fail the way a missing `az login` does. */
  setPipelineAuthError(on: boolean): void {
    this.pipelineAuthError = on;
  }

  async addPipelineWatch(url: string, mode: PipelineMode = "failures"): Promise<PipelineStatus> {
    const link = parsePipelineLink(url);
    if (!link) {
      throw new Error("That isn't an Azure DevOps pipeline or run link. Paste a link to a pipeline (…/_build?definitionId=…) or one of its runs (…/_build/results?buildId=…).");
    }
    this.adoRequests += 1;
    if (this.pipelineAuthError) {
      throw new Error("Azure CLI authentication failed. Install az and run az login for your ADO account.");
    }
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const definition = this.pipelineDefinitions.find((d) => same(d.organization, link.organization) && same(d.project, link.project)
      && (link.target.kind === "definition" ? d.definition_id === link.target.id : d.runs.some((r) => r.id === link.target.id)));
    if (!definition) throw new Error("That pipeline or run wasn't found, or your Azure CLI account can't see it.");
    const existing = this.pipelineWatches.find((w) => same(w.status.organization, definition.organization)
      && same(w.status.project, definition.project) && w.status.definition_id === definition.definition_id);
    if (existing) throw new Error(`Already watching “${existing.status.name}”.`);
    const base = `https://dev.azure.com/${encodeURIComponent(definition.organization)}/${encodeURIComponent(definition.project)}/_build`;
    const last = [...definition.runs].sort((a, b) => compareTimes(b.finished_at, a.finished_at))[0];
    const status: PipelineStatus = {
      id: crypto.randomUUID(),
      organization: definition.organization,
      project: definition.project,
      definition_id: definition.definition_id,
      name: definition.name,
      url: `${base}?definitionId=${definition.definition_id}`,
      mode,
      branches: "default",
      default_branch: definition.default_branch ?? null,
      last_result: last?.result ?? null,
      last_run_number: last?.number ?? null,
      last_run_url: last ? `${base}/results?buildId=${last.id}` : null,
      last_finished_at: last?.finished_at ?? null,
      last_checked: new Date().toISOString(),
      error: null,
      ado_repo: null, repos: [], auto_repos: [], repo_source: "auto", repo_label: null,
    };
    const at = this.digestClock().toISOString();
    const watch = { status, notifyAfter: at, adoRepo: definition.repository ?? null, override: null, digestSince: mode === "failure_report" ? at : null,
      schedule: mode === "failure_report" ? DEFAULT_SCHEDULE : null };
    this.pipelineWatches.push(watch);
    this.pipelineWatches.sort((a, b) => a.status.name.localeCompare(b.status.name));
    return this.pipelineWithRepo(watch);
  }

  async setPipelineWatchMode(id: string, mode: PipelineMode, schedule?: string | null): Promise<void> {
    const parsed = schedule ? parseSchedule(schedule) : null;
    if (parsed && !parsed.ok) throw new Error(parsed.error);
    const watch = this.pipelineWatches.find((w) => w.status.id === id);
    if (!watch) throw new Error("That pipeline isn't watched");
    watch.status.mode = mode;
    if (mode === "failure_report") watch.schedule = (parsed?.ok ? parsed.value : null) ?? watch.schedule ?? DEFAULT_SCHEDULE;
    else watch.triage = "off";
    watch.notifyAfter = this.digestClock().toISOString();
    watch.digestSince = mode === "failure_report" ? watch.notifyAfter : null;
    this.dropUndigested(id);
  }

  async setPipelineWatchBranches(id: string, branches: BranchScope): Promise<void> {
    const watch = this.pipelineWatches.find((w) => w.status.id === id);
    if (!watch) throw new Error("That pipeline isn't watched");
    watch.status.branches = branches;
    watch.notifyAfter = this.digestClock().toISOString();
    // As set_branches: buffered runs the new scope no longer covers are dropped.
    for (const run of this.digestRuns.get(id) ?? []) {
      if (run.digest_id === null && !branchScopeIncludes(branches, run.branch, watch.status.default_branch)) {
        run.digest_id = "dropped";
        this.consumedRuns.add(`${id}:${run.run_id}`);
      }
    }
  }

  async removePipelineWatch(id: string): Promise<void> {
    const before = this.pipelineWatches.length;
    this.pipelineWatches = this.pipelineWatches.filter((w) => w.status.id !== id);
    if (this.pipelineWatches.length === before) throw new Error("That pipeline isn't watched");
    this.pipelineItems = this.pipelineItems.filter((item) => item.pipeline_id !== id);
    this.digestRuns.delete(id);
    this.digests = this.digests.filter((d) => d.watch_id !== id);
    for (const t of this.triages) if (t.watch_id === id) t.in_inbox = false;
  }

  /**
   * What the native poller does when it sees a finished run: update the last
   * result, and notify once per (run, result) if the mode watches it. Runs that
   * finished before the pipeline was added (or its mode last changed) stay quiet.
   */
  finishPipelineRun(id: string, run: MemoryPipelineRun): void {
    const watch = this.pipelineWatches.find((w) => w.status.id === id);
    if (!watch) throw new Error(`No watched pipeline ${id}`);
    const { status } = watch;
    const base = `https://dev.azure.com/${encodeURIComponent(status.organization)}/${encodeURIComponent(status.project)}/_build`;
    const newest = !status.last_finished_at || compareTimes(run.finished_at, status.last_finished_at) >= 0;
    // The newest run's repo is what the pipeline builds now; one that doesn't say keeps the stored one.
    if (newest && run.repository) watch.adoRepo = run.repository;
    // A pipeline without a repo learns its definition's on its next check.
    if (!watch.adoRepo) {
      watch.adoRepo = this.pipelineDefinitions.find((d) => d.organization === status.organization
        && d.project === status.project && d.definition_id === status.definition_id)?.repository ?? null;
    }
    if (newest) {
      Object.assign(status, { last_result: run.result, last_run_number: run.number, last_run_url: `${base}/results?buildId=${run.id}`, last_finished_at: run.finished_at });
    }
    status.last_checked = new Date().toISOString();
    if (compareTimes(run.finished_at, watch.notifyAfter) <= 0) return;
    if (this.isInboxMuted()) return;
    if (!branchScopeIncludes(status.branches, run.branch ?? "main", status.default_branch)) return;
    if (status.mode === "failure_report") {
      this.keepDigestRun(id, run);
      return;
    }
    if (!pipelineModeWatches(status.mode, run.result)) return;
    if (this.pipelineItems.some((i) => i.pipeline_id === id && i.run_id === run.id && i.result === run.result)) return;
    this.pipelineItems.push({
      id: crypto.randomUUID(),
      pipeline_id: id,
      pipeline_name: status.name,
      project: status.project,
      run_id: run.id,
      run_number: run.number,
      result: run.result,
      branch: run.branch ?? "main",
      trigger: run.trigger ?? "Scheduled",
      finished_at: run.finished_at,
      url: `${base}/results?buildId=${run.id}`,
      is_read: false,
      discovered_at: new Date().toISOString(),
    });
  }

  /** Records a failed check on one pipeline, as the poller does. */
  failPipelineCheck(id: string, error: string): void {
    const watch = this.pipelineWatches.find((w) => w.status.id === id);
    if (watch) watch.status.error = error;
  }

  async configurePrInbox(projectId: string, mode: PrWatchMode): Promise<void> {
    const project = this.projects.get(projectId);
    if (!project) throw new Error("Repository not found");
    const enabled = mode !== "off";
    if (enabled && !supportsPrInbox(project.git_remote)) throw new Error("Select an Azure DevOps repository");
    const status = this.prInbox.repos.find((repo) => repo.project_id === projectId);
    if (status) {
      status.enabled = enabled;
      status.mode = mode;
      status.error = null;
    } else {
      this.prInbox.repos.push({ project_id: projectId, repo_name: project.name, enabled, mode, last_checked: null, error: null });
    }
  }

  async setPrInboxRead(id: string, isRead: boolean): Promise<void> {
    const run = this.pipelineItems.find((item) => item.id === id) ?? this.agentMessages.find((m) => m.id === id)
      ?? this.digests.find((d) => d.id === id) ?? this.triages.find((t) => t.id === id && t.in_inbox);
    if (run) {
      run.is_read = isRead;
      return;
    }
    const item = this.prInbox.items.find((item) => item.id === id && this.projects.has(item.project_id));
    if (!item) throw new Error("Notification not found");
    item.is_read = isRead;
  }

  async mutePrInboxEvent(id: string): Promise<PrInboxMute> {
    const item = this.prInbox.items.find((item) => item.id === id && this.projects.has(item.project_id));
    if (!item) throw new Error("Notification not found");
    if (!item.subject) throw new Error("This notification cannot be muted");
    const same = (a: { kind: string; subject: string; outcome: string }) =>
      a.kind === item.kind && a.subject.toLowerCase() === item.subject.toLowerCase() && a.outcome === item.outcome;
    let rule = this.prInbox.mutes.find(same);
    if (!rule) {
      rule = { kind: item.kind, subject: item.subject, outcome: item.outcome, created_at: new Date().toISOString() };
      this.prInbox.mutes.unshift(rule);
    }
    for (const other of this.prInbox.items) if (same(other)) other.is_read = true;
    return structuredClone(rule);
  }

  async resetPrInboxMutes(): Promise<number> {
    const cleared = this.prInbox.mutes.length;
    this.prInbox.mutes = [];
    return cleared;
  }

  private projects = new Map<string, Project>();
  private workstreams = new Map<string, Workstream>();
  private tiles = new Map<string, Tile>();
  private layouts = new Map<string, WorkstreamLayout>();
  private scrollbacks = new Map<string, string>();
  private files = new Map<string, string>();
  private dirs = new Set<string>();
  private terminals = new Set<string>();
  // Code Review (ADR 014) offline stub state.
  private reviews = new Map<string, Review>();
  private reviewComments = new Map<string, ReviewComment>();
  private boundSessions = new Map<string, string | null>();
  private reviewChangedFiles: ChangedFile[] = [];
  private reviewDiffSides = new Map<string, DiffSides>();
  /**
   * Test/dev seed for listSessionFeatures. Maps sessionId → payload.
   * Populated via {@link seedSessionFeatures}. Default per-session
   * payload is empty features + null currentPlanId.
   */
  private sessionFeatures = new Map<string, import("./types").SessionFeaturesPayload>();
  private loopSpecs = new Map<string, LoopSpec>();
  private loopSnapshots = new Map<string, PersistedLoopSnapshot>();
  /**
   * Finished runs, oldest first, keyed by workstream.
   *
   * The live snapshot only holds the newest run, so without an archive the
   * Loops list could never show more than one row.
   */
  private loopRunArchive = new Map<string, PersistedLoopSnapshot[]>();
  private loopRunWorkstreams = new Map<string, string>();
  private loopTimers = new Map<string, Array<ReturnType<typeof setTimeout>>>();
  private loopApprovalDecisions = new Set<string>();
  private loopDelayScale = 1;
  private loopDefinitions = new Map<
    string,
    { definition: LoopDefinition; spec: LoopSpecDraft; workstreamId?: string }
  >();

  seedFile(path: string, content: string): void {
    this.files.set(path, content);
  }

  /**
   * Test helper: pre-populate the in-memory `listSessionFeatures`
   * response for a session id. The frontend Plan tile tests use this to drive
   * the shimmed backend without standing up real session-state folders.
   */
  seedSessionFeatures(
    sessionId: string,
    payload: import("./types").SessionFeaturesPayload,
  ): void {
    this.sessionFeatures.set(sessionId, payload);
  }

  seedLoopDefinition(
    definition: LoopDefinition,
    spec: LoopSpecDraft,
    workstreamId?: string,
  ): void {
    this.loopDefinitions.set(definition.path, { definition, spec, workstreamId });
  }

  seedLoopDelayScale(scale: number): void {
    if (!Number.isFinite(scale) || scale <= 0) {
      throw new Error("Loop delay scale must be a positive number");
    }
    this.loopDelayScale = scale;
  }

  /**
   * Test/demo helper: append a finished run so the Loops list has history
   * without having to execute a full loop for every row.
   */
  seedLoopRunHistory(
    workstreamId: string,
    snapshot: PersistedLoopSnapshot,
  ): void {
    const archive = this.loopRunArchive.get(workstreamId) ?? [];
    archive.push(snapshot);
    this.loopRunArchive.set(workstreamId, archive);
    if (snapshot.latestRun) {
      this.loopRunWorkstreams.set(snapshot.latestRun.id, workstreamId);
    }
  }

  private allRunSnapshots(workstreamId: string): PersistedLoopSnapshot[] {
    const archived = this.loopRunArchive.get(workstreamId) ?? [];
    const live = this.loopSnapshots.get(workstreamId);
    const liveRunId = live?.latestRun?.id;
    return [
      ...archived.filter((entry) => entry.latestRun?.id !== liveRunId),
      ...(live?.latestRun ? [live] : []),
    ];
  }

  async listWorkstreamLoopRuns(
    workstreamId: string,
  ): Promise<LoopRunSummary[]> {
    return this.allRunSnapshots(workstreamId)
      .map((entry) => {
        const run = entry.latestRun!;
        return {
          id: run.id,
          loopSpecId: run.loopSpecId,
          state: run.state,
          startedAt: run.startedAt ?? new Date(0).toISOString(),
          finishedAt: run.finishedAt,
          definitionId: run.definitionId ?? entry.spec?.definitionId,
          definitionName: run.definitionName ?? entry.spec?.definitionName,
          taskTotal: entry.tasks.length,
          taskAttention: entry.tasks.filter(
            (task) => task.state === "attention" || task.state === "blocked",
          ).length,
        };
      })
      .reverse();
  }

  async getLoopRunSnapshot(runId: string): Promise<PersistedLoopSnapshot> {
    const workstreamId = this.loopRunWorkstreams.get(runId);
    const found = workstreamId
      ? this.allRunSnapshots(workstreamId).find(
          (entry) => entry.latestRun?.id === runId,
        )
      : undefined;
    if (!found) throw new Error(`Loop run not found: ${runId}`);
    return found;
  }

  async listProjects(): Promise<Project[]> {
    return Array.from(this.projects.values());
  }

  async createProject(name: string, directory: string, color?: string): Promise<Project> {
    const p: Project = {
      id: generateId(),
      name,
      directory,
      git_remote: null,
      color: color || "#89b4fa",
      copilot_command: null,
      archived: false,
      created_at: now(),
      updated_at: now(),
    };
    this.projects.set(p.id, p);
    return p;
  }

  async updateProject(id: string, updates: Partial<Project>): Promise<void> {
    const p = this.projects.get(id);
    if (!p) throw new Error(`Project not found: ${id}`);
    // Mirror the Rust update_project override semantics: an empty/whitespace
    // copilot_command clears the override (null = inherit global).
    const patch: Partial<Project> = { ...updates };
    if (typeof patch.copilot_command === "string") {
      const trimmed = patch.copilot_command.trim();
      patch.copilot_command = trimmed.length > 0 ? trimmed : null;
    }
    Object.assign(p, patch, { updated_at: now() });
  }

  async deleteProject(id: string): Promise<void> {
    this.projects.delete(id);
  }

  async listWorkstreams(): Promise<Workstream[]> {
    return Array.from(this.workstreams.values());
  }

  /** Public so tests can play the agent's side. */
  readonly memoryTopics = new MemoryTopics({
    workstreams: () => [...this.workstreams.values()],
    projects: () => [...this.projects.values()],
    tiles: (id) => [...this.tiles.values()].filter((t) => t.workstream_id === id),
    addWorkstream: (name, directory, over) => this.addWorkstream(name, directory, over),
    addTile: (id, type, title, config) => this.createTile(id, type, title, config),
    emit: (event, payload) => {
      if (typeof window === "undefined") return;
      (window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void }).__WS_EMIT__?.(event, payload);
    },
    pipelineFor: async (options) => pipelineStartConfig(options, await this.memoryPipelines.templates()),
    applyPipeline: async (wsId, config, options) => {
      const chosen = options.pipeline ?? { templateId: config.template.id };
      await this.memoryPipelines.setSettings(wsId, config);
      if (chosen.when === "schedule" && chosen.frequency) await this.memoryPipelines.setSchedule(wsId, chosen.frequency);
      if ((chosen.when ?? "now") === "now") await this.memoryPipelines.start(wsId, config, chosen.startAt ?? null);
    },
  });
  private topicsPort = memoryTopicsPort(this.memoryTopics);

  topics(): TopicsPort {
    return this.topicsPort;
  }

  async createWorkstream(name: string, directory: string, opts?: { projectId?: string; workstreamType?: string; worktreeBranch?: string; topicId?: string }): Promise<Workstream> {
    return this.addWorkstream(name, directory, {
      project_id: opts?.projectId || null,
      workstream_type: opts?.workstreamType || "standalone",
      worktree_branch: opts?.worktreeBranch || null,
      ...(opts?.topicId ? { topic_id: opts.topicId } : {}),
    });
  }

  private addWorkstream(name: string, directory: string, over: Partial<Workstream>): Workstream {
    const ws: Workstream = {
      id: generateId(),
      name,
      description: null,
      directory,
      git_repo: null,
      git_branch: null,
      status: "active",
      project_id: null,
      workstream_type: "standalone",
      worktree_branch: null,
      topic_id: "",
      mode: "conversation",
      created_at: now(),
      updated_at: now(),
      ...over,
    };
    this.workstreams.set(ws.id, ws);
    if (!ws.topic_id) ws.topic_id = this.memoryTopics.own(ws.id, name, ws.project_id);
    else if (ws.project_id) this.memoryTopics.addRepo(ws.topic_id, ws.project_id);
    this.memoryTopics.settle(ws.topic_id);
    // Auto-create a layout entry
    this.layouts.set(ws.id, {
      workstream_id: ws.id,
      layout_mode: "auto",
      focused_tile_id: null,
      fullscreen_tile_id: null,
      tile_order_json: "[]",
      updated_at: now(),
    });
    return ws;
  }

  async updateWorkstream(id: string, updates: Partial<Workstream>): Promise<void> {
    const ws = this.workstreams.get(id);
    if (!ws) throw new Error(`Workstream not found: ${id}`);
    const before = ws.name;
    Object.assign(ws, updates, { updated_at: now() });
    if (updates.name) this.memoryTopics.renamed(ws, before);
    if (updates.status) this.memoryTopics.settle(ws.topic_id);
    // As update_workstream in lib.rs: archiving pauses its schedules (ADR 044).
    if (updates.status === "archived") {
      for (const s of this.schedules.values()) if (s.workstream_id === id) Object.assign(s, { paused: true, revision: s.revision + 1 });
    }
  }

  /**
   * Note the absent `updated_at` bump, unlike `updateWorkstream` above:
   * opening a window is not an edit to the workstream.
   */
  async setWorkstreamLoaded(id: string, loaded: boolean): Promise<void> {
    const ws = this.workstreams.get(id);
    if (!ws) throw new Error(`Workstream not found: ${id}`);
    ws.is_loaded = loaded;
  }

  async changeWorkstreamWorktree(
    wsId: string,
    mode: "switch_existing" | "create_new",
    opts: { directory?: string; branchName?: string; folderName?: string; pullBaseFirst?: boolean }
  ): Promise<{ workstream: Workstream; affectedTileIds: string[] }> {
    // pullBaseFirst is metadata-only in the memory backend (there's no
    // real git). Acknowledged for type parity.
    void opts.pullBaseFirst;
    const ws = this.workstreams.get(wsId);
    if (!ws) throw new Error(`Workstream not found: ${wsId}`);

    let finalDir: string;
    let finalBranch = ws.worktree_branch;
    let newProjectId: string | null = null;
    if (mode === "switch_existing") {
      if (!opts.directory) throw new Error("Directory is required");
      finalDir = opts.directory;

      // The chosen directory may belong to a different repo -- switching repo
      // is the same gesture as switching worktree. The real backend resolves
      // this from git; here it is path containment, which is the same shape.
      const owner = projectOwningPath([...this.projects.values()], finalDir);
      if (owner) {
        newProjectId = owner.id;
      } else if (ws.project_id) {
        // Refuse rather than importing: a mistyped path would otherwise become
        // a stray project. Only when there is a binding to lose, though --
        // a workstream created without a repo could always switch freely, and
        // blocking that would be a regression unrelated to changing repo.
        throw new Error(
          `${finalDir} is not part of any repo Workstreams knows about — import the repo first, then switch to it`,
        );
      }
    } else {
      if (!opts.branchName) throw new Error("Branch name is required");
      finalDir = pathJoin(parentDirectory(ws.directory ?? ""), opts.folderName || lastSlashSegment(opts.branchName));
      finalBranch = opts.branchName;
    }

    Object.assign(ws, {
      directory: finalDir,
      worktree_branch: finalBranch,
      updated_at: now(),
      // create_new branches from the workstream's own repo, so it never moves.
      ...(newProjectId ? { project_id: newProjectId } : {}),
    });

    const affectedTileIds: string[] = [];
    for (const tile of this.tiles.values()) {
      if (tile.workstream_id !== wsId) continue;
      if (tile.tile_type !== "terminal" && tile.tile_type !== "copilot_session") continue;
      tile.config_json = rewriteTileCwd(tile.config_json, finalDir, tile.tile_type);
      tile.updated_at = now();
      affectedTileIds.push(tile.id);
    }

    return { workstream: ws, affectedTileIds };
  }

  async deleteWorkstream(id: string): Promise<void> {
    const topicId = this.workstreams.get(id)?.topic_id;
    this.workstreams.delete(id);
    if (topicId) this.memoryTopics.settle(topicId);
    this.layouts.delete(id);
    // Remove associated tiles
    for (const [tileId, tile] of this.tiles) {
      if (tile.workstream_id === id) {
        this.tiles.delete(tileId);
      }
    }
    for (const s of [...this.schedules.values()]) if (s.workstream_id === id) this.schedules.delete(s.id);
  }

  async listTiles(workstreamId: string): Promise<Tile[]> {
    return Array.from(this.tiles.values()).filter((t) => t.workstream_id === workstreamId);
  }

  async createTile(workstreamId: string, tileType: TileType, title: string, configJson: string): Promise<Tile> {
    const tile: Tile = {
      id: generateId(),
      workstream_id: workstreamId,
      tile_type: tileType,
      title,
      config_json: configJson,
      created_at: now(),
      updated_at: now(),
    };
    this.tiles.set(tile.id, tile);
    // As insert_tile in lib.rs: a new tile is appended to the layout order.
    const order = this.layoutOrder(workstreamId);
    if (!order.includes(tile.id)) await this.updateLayout(workstreamId, { tile_order_json: JSON.stringify([...order, tile.id]) });
    return tile;
  }

  private layoutOrder(workstreamId: string): string[] {
    try {
      const order = JSON.parse(this.layouts.get(workstreamId)?.tile_order_json || "[]") as unknown;
      return Array.isArray(order) ? order.filter((id): id is string => typeof id === "string") : [];
    } catch {
      return [];
    }
  }

  async deleteTile(id: string): Promise<void> {
    const tile = this.tiles.get(id);
    this.tiles.delete(id);
    this.terminals.delete(id);
    // Schedules (ADR 044), runs, boards and their additions go with their tile, as ON DELETE CASCADE does.
    for (const s of [...this.schedules.values()]) if (s.tile_id === id) this.schedules.delete(s.id);
    this.periodicRuns = this.periodicRuns.filter((r) => r.tile_id !== id);
    for (const board of [...this.diagramBoards.values()]) if (board.tile_id === id) this.dropDiagramBoard(board.id);
    // As delete_tile in lib.rs: the tile also leaves its layout order.
    if (tile) {
      const order = this.layoutOrder(tile.workstream_id);
      if (order.includes(id)) await this.updateLayout(tile.workstream_id, { tile_order_json: JSON.stringify(order.filter((t) => t !== id)) });
    }
  }

  async updateTileConfig(id: string, configJson: string, title?: string): Promise<void> {
    const tile = this.tiles.get(id);
    if (!tile) return;
    tile.config_json = configJson;
    if (title) tile.title = title;
  }

  async getLayout(workstreamId: string): Promise<WorkstreamLayout> {
    const layout = this.layouts.get(workstreamId);
    if (layout) return layout;
    // Return a default layout
    return {
      workstream_id: workstreamId,
      layout_mode: "auto",
      focused_tile_id: null,
      fullscreen_tile_id: null,
      tile_order_json: "[]",
      updated_at: now(),
    };
  }

  async updateLayout(workstreamId: string, updates: Partial<WorkstreamLayout>): Promise<void> {
    const layout = this.layouts.get(workstreamId) ?? {
      workstream_id: workstreamId,
      layout_mode: "auto",
      focused_tile_id: null,
      fullscreen_tile_id: null,
      tile_order_json: "[]",
      updated_at: now(),
    };
    Object.assign(layout, updates, { updated_at: now() });
    this.layouts.set(workstreamId, layout);
  }

  async readFile(path: string): Promise<string> {
    const content = this.files.get(path);
    if (content === undefined) throw new Error(`File not found: ${path}`);
    return content;
  }

  async listDirectory(_path: string): Promise<Array<{ name: string; is_dir: boolean; modified_epoch: number; size: number }>> {
    return Array.from(this.files.entries()).map(([k, content]) => ({
      name: k.split("/").pop() || k,
      is_dir: false,
      modified_epoch: 0,
      size: content.length,
    }));
  }

  async createFile(path: string): Promise<void> {
    if (this.files.has(path)) throw new Error(`A file or folder already exists at ${path}`);
    this.files.set(path, "");
  }

  async createDirectory(path: string): Promise<void> {
    const key = `${path}/.dir`;
    if (this.dirs.has(path)) throw new Error(`A file or folder already exists at ${path}`);
    this.dirs.add(path);
    // Track via a marker so listings/round-trips can observe the directory.
    if (!this.files.has(key)) this.files.set(key, "");
  }

  async detectGitInfo(_directory: string): Promise<{ repo: string | null; branch: string | null }> {
    return { repo: null, branch: null };
  }

  async spawnTerminal(tileId: string, cwd: string, command?: string, args?: string[], rows?: number, cols?: number): Promise<void> {
    this.terminals.add(tileId);
    if (typeof window !== "undefined") {
      const w = window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> };
      if (!w.__WS_INVOKE_LOG__) w.__WS_INVOKE_LOG__ = [];
      w.__WS_INVOKE_LOG__.push({
        cmd: "spawn_terminal",
        args: { tileId, cwd, command: command ?? null, args: args ?? null, rows: rows ?? null, cols: cols ?? null },
      });
    }
  }

  async spawnCopilotSession(tileId: string, cwd: string, resumeSessionId?: string | null, rows?: number, cols?: number, command?: string | null, initialPrompt?: string | null): Promise<number | null> {
    // As spawn_copilot_session: a resume may only start the session the tile is linked to.
    const linked = linkedSessionId(this.tiles.get(tileId)?.config_json);
    if (resumeSessionId && linked && linked !== resumeSessionId) {
      throw new Error("This tile now runs a different Copilot session, so the old one was not started.");
    }
    this.terminals.add(tileId);
    // As spawn_copilot_session: a first message kept for this session goes with it, once.
    initialPrompt ??= this.memoryTopics.takeStartPrompt(tileId);
    // A new process gets a new token, which may message the phone again.
    this.phoneBarred.delete(tileId);
    bumpTileGeneration(tileId);
    if (typeof window !== "undefined") {
      const w = window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> };
      if (!w.__WS_INVOKE_LOG__) w.__WS_INVOKE_LOG__ = [];
      w.__WS_INVOKE_LOG__.push({
        cmd: "spawn_copilot_session",
        args: { tileId, cwd, resumeSessionId: resumeSessionId ?? null, rows: rows ?? null, cols: cols ?? null, command: command ?? null, initialPrompt: initialPrompt ?? null },
      });
    }
    return null;
  }

  private ctrlCs = new Map<string, number>();

  async writeToTerminal(tileId: string, data: string): Promise<void> {
    if (!this.terminals.has(tileId)) throw new Error(`No terminal: ${tileId}`);
    if (typeof window === "undefined") return;
    // E2E seam: writes are logged like the real command, and a session exits
    // on its second Ctrl+C, as Copilot does, unless a spec lists the tile in
    // __WS_PTY_IGNORES_CTRL_C__ (a stuck session).
    const w = window as unknown as {
      __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }>;
      __WS_PTY_IGNORES_CTRL_C__?: string[];
      __WS_EMIT__?: (event: string, payload?: unknown) => void;
    };
    if (!w.__WS_INVOKE_LOG__) w.__WS_INVOKE_LOG__ = [];
    w.__WS_INVOKE_LOG__.push({ cmd: "write_to_pty", args: { tileId, data } });
    if (data === "\u0003") {
      const count = (this.ctrlCs.get(tileId) ?? 0) + 1;
      this.ctrlCs.set(tileId, count);
      if (count >= 2 && !(w.__WS_PTY_IGNORES_CTRL_C__ ?? []).includes(tileId)) {
        this.ctrlCs.delete(tileId);
        this.terminals.delete(tileId);
        w.__WS_EMIT__?.(`pty-exit-${tileId}`);
      }
    }
  }

  async resizeTerminal(tileId: string, _rows: number, _cols: number): Promise<void> {
    if (!this.terminals.has(tileId)) throw new Error(`No terminal: ${tileId}`);
  }

  async closeTerminal(tileId: string): Promise<void> {
    bumpTileGeneration(tileId);
    this.terminals.delete(tileId);
    this.ctrlCs.delete(tileId);
    if (typeof window !== "undefined") {
      const w = window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> };
      if (!w.__WS_INVOKE_LOG__) w.__WS_INVOKE_LOG__ = [];
      w.__WS_INVOKE_LOG__.push({ cmd: "close_terminal", args: { tileId } });
    }
  }

  async getWorkstreamLoopSnapshot(
    workstreamId: string,
  ): Promise<PersistedLoopSnapshot> {
    return this.loopSnapshots.get(workstreamId) ?? {
      spec: this.loopSpecs.get(workstreamId) ?? null,
      latestRun: null,
      tasks: [],
      verifications: [],
      evaluations: [],
      approvals: [],
      stages: [],
      events: [],
    };
  }

  async getWorkstreamLoopProgressVersion(workstreamId: string): Promise<string> {
    const snapshot = await this.getWorkstreamLoopSnapshot(workstreamId);
    return JSON.stringify({
      spec: snapshot.spec?.updatedAt ?? null,
      run: snapshot.latestRun
        ? {
            id: snapshot.latestRun.id,
            state: snapshot.latestRun.state,
            control: snapshot.latestRun.controlRequested,
          }
        : null,
      tasks: snapshot.tasks.map((task) => [
        task.id,
        task.state,
        task.revisionCount,
        task.updatedAt,
      ]),
      verifications: snapshot.verifications.length,
      evaluations: snapshot.evaluations.length,
      events: snapshot.events.length,
    });
  }

  async listLoopDefinitions(workstreamId: string): Promise<LoopDefinitionCatalog> {
    return {
      definitions: [...this.loopDefinitions.values()]
        .filter((entry) => !entry.workstreamId || entry.workstreamId === workstreamId)
        .map(({ definition }) => definition)
        .sort((left, right) => left.path.localeCompare(right.path)),
      invalid: [],
    };
  }

  async saveWorkstreamLoop(
    workstreamId: string,
    input: LoopSpecDraft,
  ): Promise<LoopSpec> {
    const existing = this.loopSpecs.get(workstreamId);
    if (existing?.enabled) {
      throw new Error("Disable the loop before changing its configuration");
    }
    const timestamp = now();
    const spec: LoopSpec = {
      ...input,
      id: existing?.id ?? generateId(),
      workstreamId,
      enabled: false,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.loopSpecs.set(workstreamId, spec);
    this.loopSnapshots.set(workstreamId, {
      spec,
      latestRun: this.loopSnapshots.get(workstreamId)?.latestRun ?? null,
      tasks: this.loopSnapshots.get(workstreamId)?.tasks ?? [],
      verifications: this.loopSnapshots.get(workstreamId)?.verifications ?? [],
      evaluations: this.loopSnapshots.get(workstreamId)?.evaluations ?? [],
      approvals: this.loopSnapshots.get(workstreamId)?.approvals ?? [],
      stages: this.loopSnapshots.get(workstreamId)?.stages ?? [],
      events: this.loopSnapshots.get(workstreamId)?.events ?? [],
    });
    this.emitLoopUpdate(workstreamId);
    return spec;
  }

  async setWorkstreamLoopEnabled(
    loopSpecId: string,
    enabled: boolean,
  ): Promise<void> {
    const entry = [...this.loopSpecs.entries()].find(([, spec]) => spec.id === loopSpecId);
    if (!entry) throw new Error(`Loop specification not found: ${loopSpecId}`);
    const [workstreamId, spec] = entry;
    const updated = { ...spec, enabled, updatedAt: now() };
    this.loopSpecs.set(workstreamId, updated);
    const snapshot = await this.getWorkstreamLoopSnapshot(workstreamId);
    this.loopSnapshots.set(workstreamId, { ...snapshot, spec: updated });
    this.emitLoopUpdate(workstreamId);
  }

  async listWorkstreamLoopSummaries(): Promise<LoopSummary[]> {
    return [...this.loopSpecs.entries()].map(([workstreamId, spec]) => {
      const run = this.loopSnapshots.get(workstreamId)?.latestRun;
      return {
        workstreamId,
        loopSpecId: spec.id,
        enabled: spec.enabled,
        runId: run?.id,
        runState: run?.state,
        controlRequested: run?.controlRequested,
        currentTaskId: run?.activeTaskId ?? undefined,
        startedAt: run?.startedAt,
      };
    });
  }

  async runWorkstreamLoopNow(workstreamId: string): Promise<LoopRun> {
    const spec = this.loopSpecs.get(workstreamId);
    if (!spec) throw new Error("Configure this workstream's loop first");
    if (!spec.enabled) throw new Error("Enable the loop before starting it");
    const active = this.loopSnapshots.get(workstreamId)?.latestRun;
    if (
      active &&
      !["completed", "attention", "killed"].includes(active.state)
    ) {
      throw new Error("This loop already has an active run");
    }

    const timestamp = now();
    const run: LoopRun = {
      id: generateId(),
      loopSpecId: spec.id,
      state: "starting",
      activeTaskId: null,
      pauseRequested: false,
      stopRequested: false,
      pendingAction: null,
      controlRequested: "none",
      startedAt: timestamp,
      deadlineAt: new Date(Date.now() + spec.runTimeoutMs).toISOString(),
      definitionId: spec.definitionId,
      definitionName: spec.definitionName,
    };
    // Retire the finished run into history before the live slot is reused, so
    // the Loops list keeps every run rather than only the newest.
    const previous = this.loopSnapshots.get(workstreamId);
    if (previous?.latestRun) this.seedLoopRunHistory(workstreamId, previous);
    this.loopRunWorkstreams.set(run.id, workstreamId);
    const initial: PersistedLoopSnapshot = {
      spec,
      latestRun: run,
      tasks: [],
      verifications: [],
      evaluations: [],
      approvals: [],
      stages: [],
      events: [{
        id: 1,
        loopSpecId: spec.id,
        loopRunId: run.id,
        eventType: "run.started",
        payload: {},
        createdAt: timestamp,
      }],
    };
    this.loopSnapshots.set(
      workstreamId,
      this.applyMemoryOutcome(initial, { type: "run_started" }),
    );
    this.scheduleMemoryLoop(workstreamId, run.id);
    this.emitLoopUpdate(workstreamId);
    return run;
  }

  async runLoopDefinitionNow(
    workstreamId: string,
    definitionPath: string,
  ): Promise<LoopRun> {
    const entry = this.loopDefinitions.get(definitionPath);
    if (!entry) throw new Error(`Loop definition not found: ${definitionPath}`);
    const existing = this.loopSpecs.get(workstreamId);
    if (existing?.enabled) {
      await this.setWorkstreamLoopEnabled(existing.id, false);
    }
    const saved = await this.saveWorkstreamLoop(workstreamId, entry.spec);
    const bound: LoopSpec = {
      ...saved,
      enabled: true,
      definitionId: entry.definition.id,
      definitionPath: entry.definition.path,
      definitionHash: entry.definition.hash,
      definitionName: entry.definition.name,
      objective: entry.definition.objective,
      portable: entry.definition.portable,
    };
    this.loopSpecs.set(workstreamId, bound);
    const snapshot = await this.getWorkstreamLoopSnapshot(workstreamId);
    this.loopSnapshots.set(workstreamId, { ...snapshot, spec: bound });
    return this.runWorkstreamLoopNow(workstreamId);
  }

  async decideLoopHumanApproval(
    runId: string,
    decision: "approve" | "revise" | "reject",
    feedback?: string,
  ): Promise<LoopRun> {
    if (this.loopApprovalDecisions.has(runId)) {
      throw new Error("Human approval is already being decided");
    }
    this.loopApprovalDecisions.add(runId);
    try {
      const workstreamId = this.loopRunWorkstreams.get(runId);
      if (!workstreamId) throw new Error(`Loop run not found: ${runId}`);
      const snapshot = await this.getWorkstreamLoopSnapshot(workstreamId);
      if (
        snapshot.latestRun?.id !== runId ||
        snapshot.latestRun.state !== "awaiting_approval" ||
        !snapshot.latestRun.activeTaskId
      ) {
        throw new Error("This loop run is not awaiting human approval");
      }
      const pending = [...snapshot.approvals]
        .reverse()
        .find(
          (approval) =>
            approval.status === "pending" &&
            approval.loopTaskId === snapshot.latestRun?.activeTaskId,
        );
      if (!pending) throw new Error("Pending human approval was not found");
      const trimmedFeedback = feedback?.trim();
      if (decision === "revise" && !trimmedFeedback) {
        throw new Error("Revision feedback is required");
      }
      const decidedAt = now();
      const next = this.applyMemoryOutcome(snapshot, {
        type: "approval_decided",
        decision,
      });
      const updated: PersistedLoopSnapshot = {
        ...next,
        latestRun: next.latestRun
          ? {
              ...next.latestRun,
              finishedAt: decision === "reject" ? decidedAt : undefined,
            }
          : null,
        approvals: snapshot.approvals.map((approval) =>
          approval.id === pending.id
            ? {
                ...approval,
                status:
                  decision === "approve"
                    ? "approved"
                    : decision === "revise"
                      ? "revision_requested"
                      : "rejected",
                feedback: trimmedFeedback,
                decidedAt,
              }
            : approval,
        ),
      };
      this.loopSnapshots.set(workstreamId, updated);
      if (
        decision === "revise" ||
        (updated.latestRun &&
          !["completed", "attention", "killed"].includes(updated.latestRun.state))
      ) {
        this.scheduleMemoryLoop(workstreamId, runId);
      } else {
        this.clearLoopTimers(runId);
      }
      this.emitLoopUpdate(workstreamId);
      return updated.latestRun!;
    } finally {
      this.loopApprovalDecisions.delete(runId);
    }
  }

  async resumeWorkstreamLoop(runId: string): Promise<LoopRun> {
    const workstreamId = this.loopRunWorkstreams.get(runId);
    if (!workstreamId) throw new Error(`Loop run not found: ${runId}`);
    const snapshot = await this.getWorkstreamLoopSnapshot(workstreamId);
    const run = snapshot.latestRun;
    if (!run || run.state !== "paused") {
      throw new Error("Only a paused loop run can be resumed");
    }
    const resumed = this.applyMemoryOutcome(snapshot, { type: "resume_requested" });
    if (resumed.latestRun?.state === "paused") {
      throw new Error("Paused loop has no pending action to resume");
    }
    const restored = this.addPendingApproval(snapshot, resumed);
    this.loopSnapshots.set(workstreamId, restored);
    this.scheduleMemoryLoop(workstreamId, runId);
    this.emitLoopUpdate(workstreamId);
    return restored.latestRun!;
  }

  async controlWorkstreamLoop(
    runId: string,
    action: "pause" | "stop" | "kill",
  ): Promise<void> {
    const workstreamId = this.loopRunWorkstreams.get(runId);
    if (!workstreamId) throw new Error(`Loop run not found: ${runId}`);
    const snapshot = await this.getWorkstreamLoopSnapshot(workstreamId);
    if (!snapshot.latestRun) throw new Error(`Loop run not found: ${runId}`);
    if (action === "kill") this.clearLoopTimers(runId);
    const outcome: LoopObservedOutcome =
      action === "pause"
        ? { type: "pause_requested" }
        : action === "stop"
          ? { type: "stop_requested" }
          : { type: "kill_requested" };
    const transitioned = this.applyMemoryOutcome(snapshot, outcome);
    const next =
      action === "stop" && snapshot.latestRun.state === "awaiting_approval"
        ? this.applyMemoryOutcome(transitioned, { type: "stop_completed" })
        : transitioned;
    const decidedAt = now();
    this.loopSnapshots.set(workstreamId, {
      ...next,
      latestRun: next.latestRun
        ? {
            ...next.latestRun,
            controlRequested: action,
            finishedAt: action === "kill" ? now() : next.latestRun.finishedAt,
          }
        : null,
      tasks: next.tasks.map((task) =>
        action === "kill" && task.state === "interrupted"
          ? { ...task, error: "Loop killed" }
          : task
      ),
      approvals: next.approvals.map((approval) =>
        approval.status === "pending" && (action === "stop" || action === "kill")
          ? {
              ...approval,
              status: "cancelled",
              feedback: action === "kill" ? "Loop killed" : "Loop stopped",
              decidedAt,
            }
          : approval,
      ),
    });
    this.emitLoopUpdate(workstreamId);
  }

  private emitLoopUpdate(workstreamId: string): void {
    if (typeof window !== "undefined") {
      window.dispatchEvent(
        new CustomEvent("memory-loop-updated", { detail: { workstreamId } }),
      );
    }
  }

  private clearLoopTimers(runId: string): void {
    for (const timer of this.loopTimers.get(runId) ?? []) clearTimeout(timer);
    this.loopTimers.delete(runId);
  }

  private applyMemoryOutcome(
    snapshot: PersistedLoopSnapshot,
    outcome: LoopObservedOutcome,
  ): PersistedLoopSnapshot {
    if (!snapshot.spec || !snapshot.latestRun) return snapshot;
    const domainSnapshot: LoopSnapshot = {
      spec: snapshot.spec,
      run: snapshot.latestRun,
      tasks: snapshot.tasks,
    };
    const transitioned = transitionLoop(domainSnapshot, outcome);
    return {
      ...snapshot,
      latestRun: transitioned.snapshot.run,
      tasks: transitioned.snapshot.tasks,
    };
  }

  private addPendingApproval(
    previous: PersistedLoopSnapshot,
    next: PersistedLoopSnapshot,
  ): PersistedLoopSnapshot {
    if (
      previous.latestRun?.state === "awaiting_approval" ||
      next.latestRun?.state !== "awaiting_approval" ||
      !next.spec?.humanApproval ||
      !next.latestRun.activeTaskId
    ) {
      return next;
    }
    return {
      ...next,
      approvals: [
        ...next.approvals,
        {
          id: generateId(),
          loopTaskId: next.latestRun.activeTaskId,
          attempt:
            (next.tasks.find((task) => task.id === next.latestRun?.activeTaskId)
              ?.revisionCount ?? 0) + 1,
          status: "pending",
          prompt: next.spec.humanApproval.prompt,
          createdAt: now(),
        },
      ],
    };
  }

  private scheduleMemoryLoop(workstreamId: string, runId: string): void {
    this.clearLoopTimers(runId);
    const transition = (
      delay: number,
      update: (snapshot: PersistedLoopSnapshot) => PersistedLoopSnapshot,
    ) =>
      setTimeout(() => {
        const snapshot = this.loopSnapshots.get(workstreamId);
        if (!snapshot || snapshot.latestRun?.id !== runId) return;
        if (["paused", "completed", "killed"].includes(snapshot.latestRun.state)) return;
        const next = update(snapshot);
        this.loopSnapshots.set(workstreamId, this.addPendingApproval(snapshot, next));
        this.emitLoopUpdate(workstreamId);
      }, delay * this.loopDelayScale);

    const timers = [
      transition(300, (snapshot) => {
        if (snapshot.latestRun?.state !== "orchestrating") return snapshot;
        if (snapshot.tasks.length > 0) {
          return this.applyMemoryOutcome(snapshot, {
            type: "orchestration_completed",
          });
        }
        const task: LoopTask = snapshot.tasks[0] ?? {
          id: generateId(),
          loopRunId: runId,
          loopSpecId: snapshot.spec?.id ?? "",
          key: "memory-coding-task",
          title: "Implement the coding objective",
          objective: "Complete the configured coding objective.",
          state: "working",
          workerSessionId: "memory-worker-session",
          revisionCount: 0,
          createdAt: now(),
          updatedAt: now(),
        };
        const transitioned = this.applyMemoryOutcome(
          { ...snapshot, tasks: snapshot.tasks.length > 0 ? snapshot.tasks : [] },
          { type: "tasks_proposed", tasks: [{ ...task, state: "queued" }] },
        );
        const finishedAt = now();
        return {
          ...transitioned,
          stages: [
            ...transitioned.stages,
            {
              id: generateId(),
              loopRunId: runId,
              role: "orchestrator",
              attempt: 1,
              status: "completed",
              startedAt: finishedAt,
              finishedAt,
              durationMs: 1_800,
            },
          ],
        };
      }),
      transition(650, (snapshot) => {
        if (snapshot.latestRun?.state !== "working") return snapshot;
        const transitioned = this.applyMemoryOutcome(snapshot, {
          type: "worker_completed",
          workerSessionId: "memory-worker-session",
        });
        return {
          ...transitioned,
          tasks: transitioned.tasks.map((task) => ({
            ...task,
            workerResult: JSON.stringify({
              status: "completed",
              summary: "Implemented bounded retry handling",
              evidence: ["src/retry-policy.test.ts: 8 assertions passed"],
            }),
          })),
          stages: [
            ...transitioned.stages,
            {
              id: generateId(),
              loopRunId: runId,
              loopTaskId: transitioned.tasks[0]?.id,
              role: "worker",
              attempt: transitioned.tasks[0]?.revisionCount + 1,
              status: "completed",
              startedAt: now(),
              finishedAt: now(),
              durationMs: 3_500,
            },
          ],
        };
      }),
      transition(1_000, (snapshot) => {
        const transitioned =
          snapshot.latestRun?.state === "verifying"
            ? this.applyMemoryOutcome(snapshot, {
                type: "verification_completed",
                result: { kind: "passed" },
              })
            : snapshot;
        const verification = snapshot.spec?.verifier && snapshot.tasks[0]
          ? {
              id: generateId(),
              loopTaskId: snapshot.tasks[0].id,
              attempt: snapshot.tasks[0].revisionCount + 1,
              status: "passed" as const,
              program: snapshot.spec.verifier.program,
              args: [...snapshot.spec.verifier.args],
              cwd: snapshot.spec.verifier.cwd,
              durationMs: 1_200,
              stdout: "8 deterministic assertions passed",
              stderr: "",
              truncated: false,
              createdAt: now(),
            }
          : null;
        return {
          ...transitioned,
          verifications: verification
            ? [...snapshot.verifications, verification]
            : snapshot.verifications,
          stages: verification
            ? [
                ...transitioned.stages,
                {
                  id: generateId(),
                  loopRunId: runId,
                  loopTaskId: verification.loopTaskId,
                  role: "verifier",
                  attempt: verification.attempt,
                  status: "passed",
                  startedAt: now(),
                  finishedAt: now(),
                  durationMs: verification.durationMs,
                },
              ]
            : transitioned.stages,
        };
      }),
      transition(1_450, (snapshot) => {
        const transitioned =
          snapshot.latestRun?.state === "stopping"
            ? this.applyMemoryOutcome(snapshot, { type: "stop_completed" })
            : snapshot.latestRun?.state === "evaluating"
              ? this.applyMemoryOutcome(snapshot, {
                  type: "evaluation_completed",
                  verdict: "accepted",
                })
              : snapshot;
        return {
          ...transitioned,
          latestRun:
            transitioned.latestRun?.state === "completed"
              ? { ...transitioned.latestRun, finishedAt: now() }
              : transitioned.latestRun,
          evaluations:
            snapshot.tasks[0] && snapshot.latestRun?.state === "evaluating"
              ? [
                  ...snapshot.evaluations,
                  {
                    id: generateId(),
                    loopTaskId: snapshot.tasks[0].id,
                    attempt: snapshot.tasks[0].revisionCount + 1,
                    sessionId: "memory-evaluator-session",
                    verdict: "accepted",
                    summary: "The result satisfies the objective.",
                    evidence: ["Bounded retry behavior matches the objective"],
                    createdAt: now(),
                  },
                ]
              : snapshot.evaluations,
          stages:
            snapshot.tasks[0] && snapshot.latestRun?.state === "evaluating"
              ? [
                  ...transitioned.stages,
                  {
                    id: generateId(),
                    loopRunId: runId,
                    loopTaskId: snapshot.tasks[0].id,
                    role: "evaluator",
                    attempt: snapshot.tasks[0].revisionCount + 1,
                    status: "completed",
                    startedAt: now(),
                    finishedAt: now(),
                    durationMs: 2_400,
                  },
                ]
              : transitioned.stages,
        };
      }),
      transition(1_800, (snapshot) => {
        if (snapshot.latestRun?.state !== "orchestrating") return snapshot;
        const transitioned = this.applyMemoryOutcome(snapshot, {
          type: "orchestration_completed",
        });
        return {
          ...transitioned,
          latestRun: transitioned.latestRun
            ? { ...transitioned.latestRun, finishedAt: now() }
            : transitioned.latestRun,
          stages: [
            ...transitioned.stages,
            {
              id: generateId(),
              loopRunId: runId,
              role: "orchestrator",
              attempt: 2,
              status: "completed",
              startedAt: now(),
              finishedAt: now(),
              durationMs: 900,
            },
          ],
        };
      }),
    ];
    this.loopTimers.set(runId, timers);
  }

  async saveScrollback(tileId: string, data: string): Promise<void> {
    this.scrollbacks.set(tileId, data);
  }

  async loadScrollback(tileId: string): Promise<string | null> {
    return this.scrollbacks.get(tileId) ?? null;
  }

  async watchSession(_tileId: string, _sessionName: string): Promise<void> {
    // no-op in memory backend
  }

  async unwatchSession(_tileId: string): Promise<void> {
    // no-op in memory backend
  }

  async searchFiles(_directory: string, query: string): Promise<string[]> {
    // Search seeded files by filename match
    const q = query.toLowerCase();
    return Array.from(this.files.keys()).filter((path) => {
      const name = path.split("/").pop() || path;
      return name.toLowerCase().includes(q);
    });
  }

  async searchInFiles(_directory: string, query: string, limit?: number, options?: import("./types").ContentSearchOptions): Promise<import("./types").FileSearchMatch[]> {
    if (!query.trim()) return [];
    const max = limit ?? 200;
    // Mirror the Rust engine's per-file cap so the in-memory stub behaves the
    // same (kept in sync via the shared CONTENT_SEARCH_MAX_PER_FILE constant).
    const maxPerFile = CONTENT_SEARCH_MAX_PER_FILE;
    const results: import("./types").FileSearchMatch[] = [];
    // Build a matcher mirroring the Rust engine: literal substring by default,
    // optional regex, case-insensitive unless caseSensitive is set.
    const flags = options?.caseSensitive ? "" : "i";
    let test: (line: string) => boolean;
    if (options?.regex) {
      let re: RegExp;
      try {
        re = new RegExp(query, flags);
      } catch {
        return [];
      }
      test = (line) => re.test(line);
    } else if (options?.caseSensitive) {
      test = (line) => line.includes(query);
    } else {
      const q = query.toLowerCase();
      test = (line) => line.toLowerCase().includes(q);
    }
    for (const [path, content] of this.files.entries()) {
      if (results.length >= max) break;
      const lines = content.split("\n");
      let perFile = 0;
      for (let i = 0; i < lines.length; i++) {
        if (test(lines[i])) {
          results.push({ path, line_number: i + 1, line_text: lines[i].slice(0, 240) });
          perFile++;
          if (perFile >= maxPerFile || results.length >= max) break;
        }
      }
    }
    return results;
  }

  async cancelSearches(): Promise<void> {
    // No-op for memory backend; nothing to cancel.
  }

  async gitDiffFiles(_directory: string, _mode: string, _baseRef?: string | null): Promise<string[]> {
    return [];
  }

  async gitDiffFile(_directory: string, _filePath: string, _mode: string, _baseRef?: string | null): Promise<string> {
    return "";
  }

  private diffFiles: Array<{ path: string; status: "A" | "M" | "D" | "R" }> = [];

  /** Test seam: what every diff lists. */
  seedDiffFiles(files: Array<{ path: string; status: "A" | "M" | "D" | "R" }>): void {
    this.diffFiles = structuredClone(files);
  }

  async gitDiffFilesWithStatus(_directory: string, _mode: string, _baseRef?: string | null): Promise<Array<{ path: string; status: "A" | "M" | "D" | "R" }>> {
    return structuredClone(this.diffFiles);
  }

  async gitDiffFileSides(_directory: string, _filePath: string, _mode: string, _baseRef?: string | null): Promise<{ before: string; after: string }> {
    return { before: "", after: "" };
  }

  // Diff reading orders, keyed like the real table: workstream, mode, target.
  private diffOrders = new Map<string, DiffOrderView>();
  private diagramBoards = new Map<string, DiagramBoard>();
  private diagramAdditionList: DiagramAddition[] = [];
  private diagramSeq = 0;

  private dropDiagramBoard(id: string): void {
    // As `diagram_image::delete_board`: its runs are killed and their slots freed.
    for (const a of this.diagramAdditionList) {
      const job = a.board_id === id ? this.imageJobs.get(a.id) : undefined;
      if (job) {
        this.imageJobs.delete(a.id);
        this.logInvoke("diagram_image_kill", { additionId: a.id, pid: job.pid });
      }
    }
    const tileId = this.diagramBoards.get(id)?.tile_id;
    this.diagramBoards.delete(id);
    if (tileId) this.emitDiagram(tileId, "board_deleted");
    this.diagramAdditionList = this.diagramAdditionList.filter((a) => a.board_id !== id);
  }

  private pair: MemoryPairPilot | null = null;
  private boards: MemoryPairBoards | null = null;
  private speech: TauriNativeSpeech | null = null;

  /** Pair Pilot's design boards in memory (ADR 062), kept across reloads in localStorage. */
  pairBoards(): MemoryPairBoards {
    return (this.boards ??= new MemoryPairBoards({ storage: typeof localStorage === "undefined" ? null : localStorage, writeFile: (p, c) => void this.files.set(p, c) }));
  }

  /**
   * The native voice (ADR 054), when a harness provides its speech_* commands
   * (`window.__WS_NATIVE_SPEECH__`); otherwise none, and the WebView's voice speaks.
   */
  nativeSpeech(): NativeSpeechPort | null {
    const w = typeof window === "undefined" ? undefined : (window as unknown as { __WS_NATIVE_SPEECH__?: boolean });
    if (!w?.__WS_NATIVE_SPEECH__) return null;
    return (this.speech ??= new TauriNativeSpeech());
  }

  /** The fake pair agent over this backend's files (ADR 051). */
  pairPilot(): MemoryPairPilot {
    if (!this.pair) {
      const w = typeof window === "undefined" ? undefined : (window as unknown as { __WS_PAIR_FAKE_THINK_MS__?: number });
      this.pair = new MemoryPairPilot({
        readFile: (p) => this.files.get(p) ?? null,
        writeFile: (p, c) => void this.files.set(p, c),
        removeFile: (p) => void this.files.delete(p),
        listPaths: () => [...this.files.keys()],
        findPairTile: (ws) => [...this.tiles.values()].find((t) => t.workstream_id === ws && t.tile_type === "pair_pilot")?.id ?? null,
        thinkMs: w?.__WS_PAIR_FAKE_THINK_MS__ ?? 150,
        storage: typeof localStorage === "undefined" ? null : localStorage,
      });
    }
    return this.pair;
  }

  async diagramListBoards(tileId: string): Promise<DiagramBoard[]> {
    return [...this.diagramBoards.values()].filter((b) => b.tile_id === tileId).sort((a, b) => a.position - b.position).map((b) => ({ ...b }));
  }

  async diagramCreateBoard(tileId: string, name: string): Promise<DiagramBoard> {
    if (!name.trim()) throw new Error("A board needs a name");
    const siblings = await this.diagramListBoards(tileId);
    const board: DiagramBoard = {
      id: `board-${++this.diagramSeq}`,
      tile_id: tileId,
      name: name.trim(),
      position: siblings.length ? Math.max(...siblings.map((b) => b.position)) + 1 : 0,
      scene_json: '{"elements":[],"files":{}}',
      updated_at: new Date().toISOString(),
    };
    this.diagramBoards.set(board.id, board);
    return { ...board };
  }

  async diagramRenameBoard(id: string, name: string): Promise<void> {
    const board = this.diagramBoards.get(id);
    if (!board) throw new Error(`No board ${id}`);
    if (!name.trim()) throw new Error("A board needs a name");
    board.name = name.trim();
  }

  async diagramDeleteBoard(id: string): Promise<void> {
    this.dropDiagramBoard(id);
  }

  async diagramSaveScene(id: string, sceneJson: string): Promise<void> {
    const board = this.diagramBoards.get(id);
    if (!board) throw new Error(`No board ${id}`);
    JSON.parse(sceneJson);
    board.scene_json = sceneJson;
    board.updated_at = new Date().toISOString();
  }

  async diagramAdditions(boardId: string): Promise<DiagramAddition[]> {
    return this.diagramAdditionList.filter((a) => a.board_id === boardId).map((a) => structuredClone(a));
  }

  async diagramResolveAddition(id: string, error: string | null): Promise<void> {
    if (error === null) this.diagramAdditionList = this.diagramAdditionList.filter((a) => a.id !== id);
    else this.diagramAdditionList = this.diagramAdditionList.map((a) => (a.id === id ? { ...a, status: "failed", error } : a));
  }

  /** E2E seam for `diagram.add`: queue Mermaid for a board and announce it, as the agent socket does. */
  queueDiagramAddition(boardId: string, mermaid: string): DiagramAddition {
    const addition: DiagramAddition = { id: `add-${++this.diagramSeq}`, board_id: boardId, mermaid, kind: "mermaid", status: "pending", error: null, created_at: new Date().toISOString() };
    this.diagramAdditionList.push(addition);
    this.emitDiagram(boardId, "addition_queued");
    return { ...addition };
  }

  // ── Prompt image (mirror of diagram_image.rs, ADR 048) ──
  /** Generations going now: their tile and fake pid. */
  private imageJobs = new Map<string, { tileId: string; pid: number }>();
  private imagePid = 4000;

  private emitDiagram(boardId: string, action: string): void {
    if (typeof window === "undefined") return;
    (window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void }).__WS_EMIT__?.("state-changed", { entity: "diagram", id: boardId, action });
  }

  private logInvoke(cmd: string, args: Record<string, unknown>): void {
    if (typeof window === "undefined") return;
    const w = window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> };
    (w.__WS_INVOKE_LOG__ ??= []).push({ cmd, args });
  }

  private boardTile(boardId: string): string {
    const board = this.diagramBoards.get(boardId);
    if (!board) throw new Error(`No board ${boardId}`);
    return board.tile_id;
  }

  private runningImages(tileId: string): number {
    return [...this.imageJobs.values()].filter((j) => j.tileId === tileId).length;
  }

  private newPromptImage(boardId: string, prompt: string, shape: PromptImageShape, reference: { elementId: string; dataURL: string } | null, quality: PromptImageQuality = "auto"): DiagramAddition & { kind: "prompt_image" } {
    if (!prompt.trim()) throw new Error("The prompt is empty");
    this.boardTile(boardId);
    const addition = {
      id: `img-${++this.diagramSeq}`, board_id: boardId, mermaid: "", kind: "prompt_image" as const, status: "pending" as const, error: null,
      created_at: new Date().toISOString(), payload: { prompt, shape, quality, ...(reference ? { reference } : {}) },
    };
    this.diagramAdditionList.push(addition);
    return addition;
  }

  async diagramPromptImage(boardId: string, prompt: string, shape: PromptImageShape, reference: { elementId: string; dataURL: string } | null, quality: PromptImageQuality = "auto"): Promise<DiagramAddition> {
    if (this.runningImages(this.boardTile(boardId)) >= MAX_RUNNING_PER_TILE) throw new Error(LIMIT_MESSAGE);
    const addition = this.newPromptImage(boardId, prompt, shape, reference, quality);
    return this.diagramImageStart(addition.id);
  }

  async diagramImageStart(id: string): Promise<DiagramAddition> {
    const addition = this.diagramAdditionList.find((a) => a.id === id);
    if (!addition) throw new Error(`No addition ${id}`);
    if (addition.kind !== "prompt_image") throw new Error("Only a Prompt image addition can be generated.");
    if (addition.status !== "pending" && addition.status !== "failed") throw new Error(`This image is already ${addition.status}.`);
    const tileId = this.boardTile(addition.board_id);
    if (this.runningImages(tileId) >= MAX_RUNNING_PER_TILE) throw new Error(LIMIT_MESSAGE);
    const tile = this.tiles.get(tileId);
    const ws = tile ? this.workstreams.get(tile.workstream_id) : undefined;
    const project = ws?.project_id ? this.projects.get(ws.project_id) : undefined;
    const sessionId = crypto.randomUUID();
    const cwd = `/tmp/workstreams-image-${id}`;
    const referencePath = addition.payload.reference ? `${cwd}/reference.png` : null;
    const { program, args } = imageArgv(resolveCopilotCommand(project ?? null), wrapPrompt(addition.payload.prompt, addition.payload.shape, referencePath, addition.payload.quality), sessionId, getAppSettings().diagramImageModel);
    const pid = ++this.imagePid;
    this.imageJobs.set(id, { tileId, pid });
    this.logInvoke("diagram_image_start", { additionId: id, program, args, cwd, pid, reference: addition.payload.reference?.dataURL ?? null });
    const { prompt, shape, quality, reference } = addition.payload;
    const running: DiagramAddition = {
      ...addition, status: "running", error: null,
      payload: { prompt, shape, ...(quality ? { quality } : {}), ...(reference ? { reference } : {}), sessionId, startedAt: Date.now() },
    };
    this.diagramAdditionList = this.diagramAdditionList.map((a) => (a.id === id ? running : a));
    return structuredClone(running);
  }

  async diagramImageCancel(id: string): Promise<void> {
    const job = this.imageJobs.get(id);
    if (job) {
      this.imageJobs.delete(id);
      this.logInvoke("diagram_image_kill", { additionId: id, pid: job.pid });
    }
    this.diagramAdditionList = this.diagramAdditionList.filter((a) => a.id !== id);
    // As the native worker: a freed slot tells the tile, so queued requests start.
    if (job) this.emitDiagram(job.tileId, "image_cancelled");
  }

  /**
   * E2E seam for a generation's end: an image (downscaled to 1024 px like the
   * native side), a failure kind, or a timeout (its run is killed). A
   * generation no longer running (cancelled) is left alone.
   */
  async finishDiagramImage(id: string, result: { image: StoredImageData; sentPrompt?: string } | { fail: "not_available" | "blocked" | "error"; message?: string } | { timeout: true }): Promise<void> {
    const job = this.imageJobs.get(id);
    const addition = this.diagramAdditionList.find((a) => a.id === id);
    if (!job || !addition || addition.kind !== "prompt_image" || addition.status !== "running") return;
    this.imageJobs.delete(id);
    const payload: PromptImagePayload = { ...addition.payload, at: new Date().toISOString() };
    let next: DiagramAddition;
    if ("image" in result) {
      payload.sentPrompt = result.sentPrompt ?? addition.payload.prompt;
      try {
        payload.image = await downscaleImage(result.image, MAX_STORED_SIDE);
        next = { ...addition, status: "ready", payload };
      } catch (e) {
        next = { ...addition, status: "failed", error: `The generated image could not be read: ${e instanceof Error ? e.message : String(e)}`, payload: { ...payload, errorKind: "error" as const } };
      }
      // Cancelled while the image was read: it stays gone.
      if (!this.diagramAdditionList.some((a) => a.id === id && a.status === "running")) return;
    } else if ("timeout" in result) {
      this.logInvoke("diagram_image_kill", { additionId: id, pid: job.pid });
      next = { ...addition, status: "failed", error: TIMED_OUT, payload: { ...payload, errorKind: "timed_out" as const } };
    } else {
      const error = result.fail === "not_available" ? NOT_AVAILABLE
        : result.fail === "blocked" ? `The image tool refused: ${result.message ?? "blocked"}`
        : result.message ?? "The run ended with exit code 1";
      next = { ...addition, status: "failed", error, payload: { ...payload, errorKind: result.fail } };
    }
    this.diagramAdditionList = this.diagramAdditionList.map((a) => (a.id === id ? next : a));
    this.emitDiagram(addition.board_id, "image_finished");
  }

  /** E2E seam for `diagram.prompt_image`: an agent's generation, waiting for the open tile. */
  queueDiagramPromptImage(boardId: string, prompt: string, shape: PromptImageShape = "square"): DiagramAddition {
    const addition = this.newPromptImage(boardId, prompt, shape, null);
    this.emitDiagram(boardId, "addition_queued");
    return structuredClone(addition);
  }

  /** E2E seam for `diagram.add_image`: a picture an agent placed, downscaled to 1024 px. */
  async queueDiagramImage(boardId: string, image: StoredImageData, name = "image.png"): Promise<DiagramAddition> {
    this.boardTile(boardId);
    const addition: DiagramAddition = {
      id: `pic-${++this.diagramSeq}`, board_id: boardId, mermaid: "", kind: "image", status: "pending", error: null,
      created_at: new Date().toISOString(), payload: { name, image: await downscaleImage(image, MAX_STORED_SIDE) },
    };
    this.diagramAdditionList.push(addition);
    this.emitDiagram(boardId, "addition_queued");
    return structuredClone(addition);
  }

  private diffOrderKey(workstreamId: string, mode: string, target: string | null | undefined): string {
    return JSON.stringify([workstreamId, mode, target ?? ""]);
  }

  private companionSessions = new Map<string, CompanionStoredSession>();
  private companionRevoked = new Set<string>();

  /** There are no session folders in memory; nothing to clear. */
  async clearStaleSessionLocks(_sessionId: string): Promise<number> {
    return 0;
  }

  /** Tiles whose running process was re-linked away (lib.rs: IdentityRegistry::revoke_phone). */
  private phoneBarred = new Set<string>();

  async companionRevokeSession(tileId: string, requestId?: string): Promise<void> {
    const session = this.companionSessions.get(tileId);
    if (requestId !== undefined) {
      // A rollback: only the thread its own claim created, never the process.
      if (session?.requestId === requestId) this.companionRevoked.add(tileId);
      return;
    }
    if (session) this.companionRevoked.add(tileId);
    this.phoneBarred.add(tileId);
  }

  private sessionTurns = new Map<string, { starts: number; ends: number; open: boolean }>();

  /** As session_turn_state: turns the session's events file started and ended, and whether one is open. */
  async sessionTurnState(sessionId: string): Promise<{ starts: number; ends: number; open: boolean }> {
    return { ...(this.sessionTurns.get(sessionId) ?? { starts: 0, ends: 0, open: false }) };
  }

  /** E2E seam: what a session's events file holds (the CLI writing turns). */
  setSessionTurnsForTests(sessionId: string, starts: number, ends: number, open = starts > ends): void {
    this.sessionTurns.set(sessionId, { starts, ends, open });
  }

  private sessionOwners = new Map<string, number[]>();
  private sessionModels = new Map<string, string>();

  /** As session_handoff_state (ADR 053). */
  async sessionHandoffState(sessionId: string): Promise<{ open: boolean; owners: number[]; model: string | null }> {
    return { open: this.sessionTurns.get(sessionId)?.open ?? false, owners: [...(this.sessionOwners.get(sessionId) ?? [])], model: this.sessionModels.get(sessionId) ?? null };
  }

  /** E2E seam: live processes holding a session. */
  setSessionOwnersForTests(sessionId: string, owners: number[]): void {
    this.sessionOwners.set(sessionId, owners);
  }

  /** E2E seam: the model a session last ran with. */
  setSessionModelForTests(sessionId: string, model: string): void {
    this.sessionModels.set(sessionId, model);
  }

  /** As switch_tile_type (ADR 053): only between a session tile and a Pair Pilot tile. */
  async switchTileType(tileId: string, tileType: "pair_pilot" | "copilot_session", configJson: string): Promise<void> {
    const from = tileType === "pair_pilot" ? "copilot_session" : "pair_pilot";
    const tile = this.tiles.get(tileId);
    if (!tile || tile.tile_type !== from) throw new Error(`No ${from} tile ${tileId} to switch`);
    tile.tile_type = tileType;
    tile.config_json = configJson;
    tile.updated_at = new Date().toISOString();
  }

  /** As relink_tile_session: the link, the thread and the old process change together. */
  async relinkTileSession(tileId: string, configJson: string, title?: string): Promise<void> {
    const tile = this.tiles.get(tileId);
    if (!tile) throw new Error(`No tile ${tileId}`);
    tile.config_json = configJson;
    if (title) tile.title = title;
    if (this.companionSessions.has(tileId)) this.companionRevoked.add(tileId);
    this.phoneBarred.add(tileId);
  }

  async companionDeleteSession(tileId: string): Promise<void> {
    this.companionSessions.delete(tileId);
    this.companionRevoked.delete(tileId);
  }

  async companionRecordSession(session: Omit<CompanionStoredSession, "messages" | "canSend">): Promise<void> {
    if (this.companionSessions.has(session.tileId)) return;
    this.companionSessions.set(session.tileId, { ...session, canSend: true, messages: [] });
  }

  async companionClaimSession(session: Omit<CompanionStoredSession, "messages" | "canSend">, expectedSessionId: string): Promise<void> {
    if (linkedSessionId(this.tiles.get(session.tileId)?.config_json) !== expectedSessionId) {
      throw new Error("This tile now runs a different Copilot session, so the message was not delivered and nothing was restarted.");
    }
    if (this.companionRevoked.has(session.tileId)) {
      this.companionRevoked.delete(session.tileId);
      this.companionSessions.delete(session.tileId);
    }
    await this.companionRecordSession(session);
  }

  async companionAddPrompt(tileId: string, id: string, text: string, at: number): Promise<void> {
    const session = this.companionSessions.get(tileId);
    if (!session || this.companionRevoked.has(tileId)) throw new Error("This session was not started from your phone.");
    if (!text.trim()) throw new Error("The message is empty.");
    session.messages.push({ id, kind: "prompt", text, at });
    if (session.messages.length > MAX_MESSAGES_PER_SESSION) session.messages.splice(0, session.messages.length - MAX_MESSAGES_PER_SESSION);
  }

  async companionListSessions(): Promise<CompanionStoredSession[]> {
    return [...this.companionSessions.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((session) => ({ ...structuredClone(session), canSend: !this.companionRevoked.has(session.tileId) }));
  }

  async companionPruneSessions(now: number, retentionMs: number): Promise<number> {
    let removed = 0;
    for (const [id, session] of this.companionSessions) {
      const last = Math.max(session.createdAt, ...session.messages.map((m) => m.at));
      if (last < now - retentionMs) {
        this.companionSessions.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  /**
   * Test/harness helper: what `companion.send` does for an agent in `tileId`
   * (the real command is Rust; see companion_messages.rs): any session tile
   * may send (ADR 044); a laptop tile's first message opens a thread named
   * after it, a revoked one starts afresh, and 20 an hour is the cap.
   */
  companionSendForTests(tileId: string, kind: "progress" | "result", text: string, at = Date.now()): void {
    const caller = this.tiles.get(tileId);
    if (caller && caller.tile_type !== "copilot_session") throw new Error("Only a Copilot session tile can send to the phone");
    if (this.phoneBarred.has(tileId)) {
      throw new Error("This tile was linked to another Copilot session, so this session can no longer send to the phone");
    }
    let session = this.companionSessions.get(tileId);
    if (!session || this.companionRevoked.has(tileId)) {
      const tile = this.tiles.get(tileId);
      if (!tile) throw new Error(`No tile ${tileId}`);
      this.companionRevoked.delete(tileId);
      session = { tileId, workstreamId: tile.workstream_id, requestId: `laptop-${tileId}-${at}`, prompt: tile.title || "Copilot session", createdAt: at, canSend: true, messages: [] };
      this.companionSessions.set(tileId, session);
    }
    if (session.messages.filter((m) => m.kind !== "prompt" && m.at > at - 3_600_000).length >= 20) {
      throw new Error("This session has sent 20 messages to your phone in the last hour");
    }
    session.messages.push({ id: `m-${session.messages.length}-${at}`, kind, text, at });
    if (session.messages.length > MAX_MESSAGES_PER_SESSION) session.messages.splice(0, session.messages.length - MAX_MESSAGES_PER_SESSION);
  }

  /** Test/harness helper: set (or with `null`, clear) the order for a diff. */
  seedDiffOrder(workstreamId: string, mode: string, target: string | null, view: DiffOrderView | null): void {
    const key = this.diffOrderKey(workstreamId, mode, target);
    if (view) this.diffOrders.set(key, structuredClone(view));
    else this.diffOrders.delete(key);
  }

  async getDiffOrder(workstreamId: string, _directory: string, mode: string, baseRef?: string | null): Promise<DiffOrderView | null> {
    const view = this.diffOrders.get(this.diffOrderKey(workstreamId, mode, baseRef));
    return view ? structuredClone(view) : null;
  }

  private gitLogs = new Map<string, Array<{ hash: string; short_hash: string; message: string; author: string; date: string }>>();

  /** Test seam: a folder's git log, newest first. */
  seedGitLog(directory: string, commits: Array<{ hash: string; short_hash: string; message: string; author: string; date: string }>): void {
    this.gitLogs.set(directory, structuredClone(commits));
  }

  async gitLog(directory: string, limit?: number): Promise<Array<{ hash: string; short_hash: string; message: string; author: string; date: string }>> {
    const seeded = this.gitLogs.get(directory);
    if (seeded) return structuredClone(seeded.slice(0, limit ?? seeded.length));
    return [
      { hash: "abc1234567890", short_hash: "abc1234", message: "Initial commit", author: "Dev", date: "2 days ago" },
      { hash: "def4567890123", short_hash: "def4567", message: "Add feature", author: "Dev", date: "1 day ago" },
    ];
  }

  async gitTodoCommits(directory: string, range: string | null, ids: string[]): Promise<TodoCommit[]> {
    const log = (this.gitLogs.get(directory) ?? []).map((c) => ({ ...c, message: c.message.split("\n")[0], body: c.message }));
    if (range !== null) {
      const base = range.split("..")[0];
      const end = log.findIndex((c) => c.hash === base);
      return end < 0 ? log : log.slice(0, end);
    }
    return ids.length === 0 ? [] : log.filter((c) => ids.some((id) => c.body.includes(id)));
  }

  async gitShowCommit(_directory: string, _hash: string): Promise<string> {
    return "commit abc1234567890\nAuthor: Dev <dev@example.com>\nDate: 2 days ago\n\n    Initial commit\n";
  }

  async gitCurrentBranch(_directory: string): Promise<string> {
    return "main";
  }

  async gitListBranches(_directory: string): Promise<string[]> {
    return ["main"];
  }

  async gitBranchTrackingInfo(_directory: string): Promise<{ ahead: number; behind: number; remoteHeadShort: string }> {
    return { ahead: 0, behind: 0, remoteHeadShort: "" };
  }

  async discoverCopilotConfig(_workstreamDir?: string): Promise<CopilotConfigItem[]> {
    return [];
  }

  async listSessionPlans(_sessionId: string): Promise<import("./types").SessionPlanEntry[]> {
    return [];
  }

  async getCurrentSessionPlan(_sessionId: string): Promise<string | null> {
    return null;
  }

  private sessionTodoDeps = new Map<string, import("./types").SessionTodoDep[]>();

  /** Test seam: a session's todo_deps rows. */
  seedSessionTodoDeps(sessionId: string, deps: import("./types").SessionTodoDep[]): void {
    this.sessionTodoDeps.set(sessionId, structuredClone(deps));
  }

  async listSessionTodoDeps(sessionId: string): Promise<import("./types").SessionTodoDep[]> {
    return structuredClone(this.sessionTodoDeps.get(sessionId) ?? []);
  }

  private reviewFindings = new Map<string, import("./types").SessionReviewFinding[]>();

  /** Test seam: a session's plan_review_findings rows. */
  seedSessionReviewFindings(sessionId: string, findings: import("./types").SessionReviewFinding[]): void {
    this.reviewFindings.set(sessionId, structuredClone(findings));
  }

  async listSessionReviewFindings(sessionId: string): Promise<import("./types").SessionReviewFinding[]> {
    return structuredClone(this.reviewFindings.get(sessionId) ?? []);
  }

  private sessionTodos = new Map<string, import("./types").SessionTodo[]>();

  /** Test seam: a session's todos, as its session.db would hold them. */
  seedSessionTodos(sessionId: string, todos: import("./types").SessionTodo[]): void {
    this.sessionTodos.set(sessionId, structuredClone(todos));
  }

  async listSessionTodos(sessionId: string): Promise<import("./types").SessionTodo[]> {
    return structuredClone(this.sessionTodos.get(sessionId) ?? []);
  }

  /** Seeded by tests and the E2E harness; empty otherwise. */
  private acceptanceTests = new Map<string, import("./types").AcceptanceTest>();

  seedAcceptanceTests(tests: import("./types").AcceptanceTest[]) {
    for (const test of tests) this.acceptanceTests.set(test.id, { ...test });
  }

  async listSessionAcceptanceTests(
    _sessionId: string,
    planId: string,
  ): Promise<import("./types").AcceptanceTest[]> {
    return Array.from(this.acceptanceTests.values())
      .filter((test) => test.plan_id === planId)
      .sort((left, right) => acceptanceOrder(left.at_id) - acceptanceOrder(right.at_id));
  }

  async setSessionAcceptanceStatus(
    _sessionId: string,
    testId: string,
    status: import("./types").AcceptanceStatus,
    notes?: string | null,
  ): Promise<void> {
    const test = this.acceptanceTests.get(testId);
    if (!test) throw new Error(`No acceptance test with id ${testId}`);
    test.status = status;
    test.notes = notes ?? null;
    // `not_run` means never run, so a leftover timestamp would contradict it.
    test.last_run_at = status === "not_run" ? null : new Date().toISOString();
  }

  async listSessionFeatures(sessionId: string): Promise<import("./types").SessionFeaturesPayload> {
    return this.sessionFeatures.get(sessionId) ?? { features: [], currentPlanId: null };
  }

  async completeSessionPlan(sessionId: string, planId: string): Promise<void> {
    // Reflect the completion in any seeded payload so the tile re-render
    // shows the new state in component tests.
    const payload = this.sessionFeatures.get(sessionId);
    if (!payload) return;
    this.sessionFeatures.set(sessionId, {
      currentPlanId: payload.currentPlanId === planId ? null : payload.currentPlanId,
      features: payload.features.map((f) =>
        f.planId === planId
          ? { ...f, planStatus: "completed", derivedStatus: "completed" as const }
          : f,
      ),
    });
  }

  async watchSessionFeatures(_sessionId: string): Promise<void> {
    // No-op: in-memory backend doesn't emit events.
  }

  async unwatchSessionFeatures(_sessionId: string): Promise<void> {
    // No-op.
  }

  // ── Session.db-backed inline file comments (unify-commenting) ────────────
  // Offline stub mirroring the reviewer↔agent reply/status model. `file` is a
  // repo-relative path. Requires a linked session (throws when unbound).
  private sessionFileComments = new Map<string, SessionFileComment>();

  private requireBoundSession(workstreamId: string): void {
    const sid = this.boundSessions.get(workstreamId);
    if (!sid) {
      throw new Error("No linked Copilot session for this workstream");
    }
  }

  async listSessionFileComments(
    workstreamId: string,
    file: string,
  ): Promise<SessionFileComment[]> {
    this.requireBoundSession(workstreamId);
    const all = Array.from(this.sessionFileComments.values()).filter(
      (c) => c.workstream_id === workstreamId && c.file === file,
    );
    all.sort((a, b) => {
      if (a.anchor_line_start !== b.anchor_line_start) {
        return a.anchor_line_start - b.anchor_line_start;
      }
      return compareByCreatedAt(a, b);
    });
    return all;
  }

  async listAllSessionFileComments(workstreamId: string): Promise<SessionFileComment[]> {
    this.requireBoundSession(workstreamId);
    const all = Array.from(this.sessionFileComments.values()).filter(
      (c) => c.workstream_id === workstreamId,
    );
    // Mirrors the SQL ordering in list_all_file_comments_rows.
    all.sort((a, b) => {
      if (a.file !== b.file) return a.file.localeCompare(b.file);
      if (a.anchor_line_start !== b.anchor_line_start) {
        return a.anchor_line_start - b.anchor_line_start;
      }
      return compareByCreatedAt(a, b);
    });
    return all;
  }

  async addSessionFileComment(
    workstreamId: string,
    file: string,
    anchorLineStart: number,
    anchorLineEnd: number,
    anchorText: string | null,
    body: string,
  ): Promise<SessionFileComment> {
    this.requireBoundSession(workstreamId);
    if (anchorLineEnd < anchorLineStart) {
      throw new Error("anchor_line_end must be >= anchor_line_start");
    }
    const ts = now();
    const comment: SessionFileComment = {
      id: generateId(),
      workstream_id: workstreamId,
      file,
      anchor_line_start: anchorLineStart,
      anchor_line_end: anchorLineEnd,
      anchor_text: anchorText,
      body,
      author: "reviewer",
      parent_id: null,
      status: "open",
      created_at: ts,
      updated_at: ts,
    };
    this.sessionFileComments.set(comment.id, comment);
    return comment;
  }

  async replySessionFileComment(
    workstreamId: string,
    parentId: string,
    body: string,
  ): Promise<SessionFileComment> {
    this.requireBoundSession(workstreamId);
    const parent = this.sessionFileComments.get(parentId);
    if (!parent) {
      throw new Error(`comment ${parentId} not found`);
    }
    const ts = now();
    const reply: SessionFileComment = {
      id: generateId(),
      workstream_id: parent.workstream_id,
      file: parent.file,
      anchor_line_start: parent.anchor_line_start,
      anchor_line_end: parent.anchor_line_end,
      anchor_text: parent.anchor_text,
      body,
      author: "reviewer",
      parent_id: parentId,
      status: parent.status,
      created_at: ts,
      updated_at: ts,
    };
    this.sessionFileComments.set(reply.id, reply);
    return reply;
  }

  async updateSessionFileComment(
    workstreamId: string,
    id: string,
    body: string,
  ): Promise<SessionFileComment> {
    this.requireBoundSession(workstreamId);
    const existing = this.sessionFileComments.get(id);
    if (!existing || existing.author !== "reviewer") {
      throw new Error(`comment ${id} not found or not editable`);
    }
    const updated: SessionFileComment = { ...existing, body, updated_at: now() };
    this.sessionFileComments.set(id, updated);
    return updated;
  }

  async setSessionFileCommentStatus(
    workstreamId: string,
    id: string,
    status: string,
  ): Promise<SessionFileComment> {
    this.requireBoundSession(workstreamId);
    const existing = this.sessionFileComments.get(id);
    if (!existing) {
      throw new Error(`comment ${id} not found`);
    }
    const updated: SessionFileComment = { ...existing, status, updated_at: now() };
    this.sessionFileComments.set(id, updated);
    return updated;
  }

  async deleteSessionFileCommentThread(workstreamId: string, id: string): Promise<void> {
    this.requireBoundSession(workstreamId);
    if (!this.sessionFileComments.has(id)) {
      throw new Error(`comment ${id} not found`);
    }
    // Author-agnostic by design; always cascades so no headless reply is left.
    for (const [cid, c] of Array.from(this.sessionFileComments.entries())) {
      if (cid === id || c.parent_id === id) this.sessionFileComments.delete(cid);
    }
  }

  async deleteSessionFileComment(workstreamId: string, id: string): Promise<void> {
    this.requireBoundSession(workstreamId);
    const existing = this.sessionFileComments.get(id);
    if (!existing || existing.author !== "reviewer") {
      throw new Error(`comment ${id} not found or not deletable`);
    }
    // Cascade: remove the reviewer note and its agent replies.
    for (const [cid, c] of Array.from(this.sessionFileComments.entries())) {
      if (cid === id || c.parent_id === id) {
        this.sessionFileComments.delete(cid);
      }
    }
  }

  // ── Code Review (ADR 014) — offline stub of the reviewer↔agent loop ──────
  // Seeds for tests/dev: bound session, the diff's changed files, and per-file
  // before/after sides. simulateAgentReply lets tests exercise the poll path.

  seedBoundSession(workstreamId: string, sessionId: string | null): void {
    this.boundSessions.set(workstreamId, sessionId);
  }

  /**
   * Test/dev seed for a session file comment with an arbitrary author.
   *
   * The write commands only ever author `reviewer`; rows authored by the agent
   * or imported from an external review (the `ado-file-comments` skill stores
   * the ADO reviewer's display name) arrive through raw SQL. This seed lets the
   * offline stub represent those rows so author rendering and reply ordering
   * are exercised without a real session.db.
   */
  seedSessionFileComment(
    comment: Partial<SessionFileComment> & Pick<SessionFileComment, "id" | "workstream_id" | "file">,
  ): SessionFileComment {
    const ts = comment.created_at ?? now();
    const row: SessionFileComment = {
      anchor_line_start: 1,
      anchor_line_end: 1,
      anchor_text: null,
      body: "",
      author: "reviewer",
      parent_id: null,
      status: "open",
      updated_at: ts,
      ...comment,
      created_at: ts,
    };
    this.sessionFileComments.set(row.id, row);
    return row;
  }

  seedReviewDiff(files: ChangedFile[]): void {
    this.reviewChangedFiles = files;
  }

  seedReviewDiffSides(file: string, sides: DiffSides): void {
    this.reviewDiffSides.set(file, sides);
  }

  simulateAgentReply(reviewId: string, parentId: string, body: string): ReviewComment {
    const parent = this.reviewComments.get(parentId);
    const ts = now();
    const reply: ReviewComment = {
      id: generateId(),
      review_id: reviewId,
      file: parent?.file ?? "",
      line: parent?.line ?? 0,
      side: parent?.side ?? "new",
      code: null,
      hunk_header: null,
      body,
      author: "agent",
      parent_id: parentId,
      status: "open",
      created_at: ts,
      updated_at: ts,
    };
    this.reviewComments.set(reply.id, reply);
    if (parent) {
      parent.status = "addressed";
      parent.updated_at = ts;
      this.reviewComments.set(parent.id, parent);
    }
    return reply;
  }

  async resolveWorkstreamSession(workstreamId: string): Promise<string | null> {
    if (this.boundSessions.has(workstreamId)) return this.boundSessions.get(workstreamId) ?? null;
    return `mem-session-${workstreamId}`;
  }

  async codeReviewDiffFiles(_directory: string, _diffSource: string, _baseRef?: string | null): Promise<ChangedFile[]> {
    return [...this.reviewChangedFiles];
  }

  async codeReviewDiffFileSides(
    _directory: string,
    filePath: string,
    _diffSource: string,
    _baseRef?: string | null,
  ): Promise<DiffSides> {
    return this.reviewDiffSides.get(filePath) ?? { before: "", after: "" };
  }

  async createReview(
    workstreamId: string,
    diffSource: string,
    baseRef?: string | null,
    title?: string | null,
  ): Promise<Review> {
    const session = await this.resolveWorkstreamSession(workstreamId);
    if (!session) throw new Error("no Copilot session linked to this workstream");
    const ts = now();
    const review: Review = {
      id: generateId(),
      workstream_id: workstreamId,
      diff_source: diffSource,
      base_ref: baseRef ?? null,
      title: title ?? null,
      status: "open",
      created_at: ts,
      updated_at: ts,
      completed_at: null,
    };
    this.reviews.set(review.id, review);
    return review;
  }

  // Sort newest-first, breaking created_at ties by Map insertion order so
  // same-millisecond creations remain deterministic (mirrors the DB rowid tiebreak).
  private reviewsNewestFirst(workstreamId: string): Review[] {
    const order = Array.from(this.reviews.keys());
    return Array.from(this.reviews.values())
      .filter((r) => r.workstream_id === workstreamId)
      .sort(
        (a, b) => b.created_at.localeCompare(a.created_at) || order.indexOf(b.id) - order.indexOf(a.id),
      );
  }

  async getActiveReview(workstreamId: string): Promise<Review | null> {
    return this.reviewsNewestFirst(workstreamId)[0] ?? null;
  }

  async listReviews(workstreamId: string): Promise<Review[]> {
    return this.reviewsNewestFirst(workstreamId);
  }

  async addReviewComment(
    workstreamId: string,
    reviewId: string,
    file: string,
    line: number,
    side: string,
    code: string | null,
    hunkHeader: string | null,
    body: string,
  ): Promise<ReviewComment> {
    const ts = now();
    const comment: ReviewComment = {
      id: generateId(),
      review_id: reviewId,
      file,
      line,
      side,
      code: code ?? null,
      hunk_header: hunkHeader ?? null,
      body,
      author: "reviewer",
      parent_id: null,
      status: "open",
      created_at: ts,
      updated_at: ts,
    };
    this.reviewComments.set(comment.id, comment);
    return comment;
  }

  async listReviewComments(_workstreamId: string, reviewId: string): Promise<ReviewComment[]> {
    const rows = Array.from(this.reviewComments.values()).filter((c) => c.review_id === reviewId);
    rows.sort((a, b) => {
      if (a.file !== b.file) return a.file.localeCompare(b.file);
      if (a.line !== b.line) return a.line - b.line;
      return a.created_at.localeCompare(b.created_at);
    });
    return rows;
  }

  async setReviewCommentStatus(_workstreamId: string, commentId: string, status: string): Promise<void> {
    const allowed = ["open", "addressed", "resolved", "wontfix"];
    if (!allowed.includes(status)) throw new Error(`invalid status '${status}'`);
    const c = this.reviewComments.get(commentId);
    if (!c || c.parent_id !== null) throw new Error(`review comment ${commentId} not found`);
    c.status = status;
    c.updated_at = now();
    this.reviewComments.set(commentId, c);
  }

  async completeCodeReview(_workstreamId: string, reviewId: string): Promise<void> {
    const r = this.reviews.get(reviewId);
    if (!r) throw new Error(`review ${reviewId} not found`);
    r.status = "completed";
    r.completed_at = now();
    r.updated_at = r.completed_at;
    this.reviews.set(reviewId, r);
  }

  // ── Code walkthrough traces ──────────────────────────────────────────
  //
  // Traces are held in memory rather than read from disk, so E2E runs and
  // offline development need neither a debugger nor real recorded files.

  private traceFiles = new Map<string, unknown>();
  private traceIndex = new Map<string, CodeTrace>();

  /** Test/dev seam: pretend `path` contains `contents`. */
  _seedTraceFile(path: string, contents: unknown): void {
    this.traceFiles.set(path, contents);
  }

  async readCodeTraceFile(tracePath: string): Promise<TraceFile> {
    const raw = this.traceFiles.get(tracePath);
    if (raw === undefined) throw new Error(`Cannot read trace ${tracePath}: no such file`);
    return parseTraceFile(raw);
  }

  async indexCodeTrace(tracePath: string, workstreamId?: string | null): Promise<CodeTrace> {
    // Derive the indexed fields from the file rather than trusting a caller,
    // so the index can never drift from the file it points at.
    const parsed = await this.readCodeTraceFile(tracePath);
    const row: CodeTrace = {
      id: tracePath,
      workstream_id: workstreamId ?? null,
      test_name: parsed.test,
      trace_path: tracePath,
      commit_sha: parsed.commitSha,
      step_count: parsed.steps.length,
      truncated: parsed.truncated,
      recorded_at: parsed.recordedAt,
    };
    this.traceIndex.set(row.id, row);
    return row;
  }

  async listCodeTraces(workstreamId?: string | null): Promise<CodeTrace[]> {
    return Array.from(this.traceIndex.values())
      // Unscoped traces are included on purpose: the recorder CLI has no
      // workstream context, and filtering them out would hide every trace
      // recorded outside the app.
      .filter((t) => (workstreamId ? t.workstream_id === workstreamId || t.workstream_id === null : true))
      .sort((a, b) => b.recorded_at.localeCompare(a.recorded_at));
  }

  async getCodeTrace(id: string): Promise<CodeTrace | null> {
    return this.traceIndex.get(id) ?? null;
  }

  async deleteCodeTrace(id: string): Promise<void> {
    // Absent is fine: the UI may remove a row a re-record already replaced.
    this.traceIndex.delete(id);
  }

  /** Test/dev seam: the staleness verdict this backend should report. */
  _traceStaleness: TraceStaleness = "fresh";
  async traceStaleness(): Promise<TraceStaleness> {
    return this._traceStaleness;
  }

  /** Test/dev seam: the test names the picker should offer. */
  _rustTests: string[] = [];
  async listRustTests(
    _manifestDir?: string,
    query?: { package?: string; filter?: string },
  ): Promise<string[]> {
    const filter = query?.filter?.trim().toLowerCase();
    if (!filter) return this._rustTests;
    return this._rustTests.filter((test) => test.toLowerCase().includes(filter));
  }

  /**
   * Test/dev seam: pretend to record. Returns the path a real recorder would
   * have written, so the UI flow is exercisable with no debugger present.
   */
  _recordedTracePath: string | null = null;
  async recordCodeTrace(
    testName: string,
    _manifestDir?: string,
    _repoRoot?: string,
    _sessionId?: string | null,
    _maxSteps?: number,
    _packageName?: string | null,
  ): Promise<string> {
    if (this._recordedTracePath === null) {
      throw new Error(`Cannot record ${testName}: no recorder configured`);
    }
    return this._recordedTracePath;
  }

  // ── Project tracking ──────────────────────────────────────────────────

  private tasks = new Map<string, Task>();
  private labels = new Map<string, Label>();
  private taskEvents: TaskEvent[] = [];

  /** Deep copy so callers cannot mutate stored state through the returned tree. */
  private cloneTask(task: Task): Task {
    return {
      ...task,
      flags: [...task.flags],
      links: [...task.links],
      labelIds: [...task.labelIds],
      subtasks: task.subtasks.map((s) => ({ ...s })),
    };
  }

  /**
   * The task↔workstream relation is 1:1. Enforced here rather than only in the
   * UI so the CLI cannot create the ambiguity either: two tasks sharing a
   * workstream leaves the quick-note bar guessing which one a note belongs to.
   */
  private assertWorkstreamFree(workstreamId: string | null, taskId: string | null): void {
    if (!workstreamId) return;
    const holder = [...this.tasks.values()].find(
      (t) => t.workstreamId === workstreamId && t.id !== taskId,
    );
    if (holder) {
      throw new Error(
        `Workstream is already linked to the task "${holder.title}" — a workstream can only have one task`,
      );
    }
  }

  private requireTask(id: string): Task {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    return task;
  }

  async listTasks(): Promise<Task[]> {
    return [...this.tasks.values()].map((t) => this.cloneTask(t));
  }

  async createTask(
    title: string,
    opts?: { status?: TaskStatus; workstreamId?: string | null; labelNames?: string[] },
  ): Promise<Task> {
    this.assertWorkstreamFree(opts?.workstreamId ?? null, null);
    const task = makeTask({
      id: generateId(),
      title,
      status: opts?.status,
      workstreamId: opts?.workstreamId ?? null,
      createdAt: now(),
    });
    this.tasks.set(task.id, task);
    if (opts?.labelNames?.length) await this.setTaskLabels(task.id, opts.labelNames);
    return this.cloneTask(this.requireTask(task.id));
  }

  async updateTask(id: string, updates: TaskUpdate): Promise<void> {
    const task = this.requireTask(id);
    if (updates.workstreamId !== undefined) {
      this.assertWorkstreamFree(updates.workstreamId, id);
    }
    if (updates.title !== undefined) task.title = updates.title;
    if (updates.flags !== undefined) task.flags = [...updates.flags];
    if (updates.links !== undefined) task.links = [...updates.links];
    if (updates.notes !== undefined) task.notes = updates.notes;
    if (updates.workstreamId !== undefined) task.workstreamId = updates.workstreamId;
    if (updates.status !== undefined) {
      task.status = updates.status;
      // `completedAt` is what the Done filter and the exporter key on, so it
      // has to be derived from the status rather than trusted from the caller
      // -- and cleared again when a finished task is reopened.
      task.completedAt = isTerminalStatus(updates.status) ? (task.completedAt ?? now()) : null;
    }
  }

  async deleteTask(id: string): Promise<void> {
    this.tasks.delete(id);
    this.taskEvents = this.taskEvents.filter((e) => e.taskId !== id);
  }

  async listLabels(): Promise<Label[]> {
    return [...this.labels.values()].map((l) => ({ ...l }));
  }

  async setTaskLabels(taskId: string, labelNames: string[]): Promise<Label[]> {
    const task = this.requireTask(taskId);
    const { labelIds, created } = resolveLabelNames(
      [...this.labels.values()],
      labelNames,
      generateId,
    );
    for (const label of created) this.labels.set(label.id, label);
    task.labelIds = labelIds;
    return this.listLabels();
  }

  async createSubtask(taskId: string, title: string): Promise<Subtask> {
    const task = this.requireTask(taskId);
    const subtask: Subtask = { id: generateId(), title, status: "todo" };
    task.subtasks.push(subtask);
    return { ...subtask };
  }

  async updateSubtask(
    id: string,
    updates: { title?: string; status?: TaskStatus },
  ): Promise<void> {
    for (const task of this.tasks.values()) {
      const subtask = task.subtasks.find((s) => s.id === id);
      if (!subtask) continue;
      if (updates.title !== undefined) subtask.title = updates.title;
      if (updates.status !== undefined) subtask.status = updates.status;
      return;
    }
    throw new Error(`Subtask not found: ${id}`);
  }

  async deleteSubtask(id: string): Promise<void> {
    for (const task of this.tasks.values()) {
      const at = task.subtasks.findIndex((s) => s.id === id);
      if (at >= 0) {
        task.subtasks.splice(at, 1);
        return;
      }
    }
  }

  async listTaskEvents(taskId?: string): Promise<TaskEvent[]> {
    const scoped = taskId ? this.taskEvents.filter((e) => e.taskId === taskId) : this.taskEvents;
    return sortEvents(scoped).map((e) => ({ ...e }));
  }

  async addTaskEvent(
    taskId: string,
    kind: TaskEventKind,
    text: string,
    source: TaskEventSource = "manual",
  ): Promise<TaskEvent> {
    this.requireTask(taskId);
    const event = makeEvent({ id: generateId(), taskId, kind, text, at: now(), source });
    this.taskEvents.push(event);
    return { ...event };
  }

  async deleteTaskEvent(id: string): Promise<void> {
    this.taskEvents = this.taskEvents.filter((e) => e.id !== id);
  }

  /**
   * In-memory devlog "filesystem". Pages written here are kept in a map so
   * tests and offline dev exercise the same clobber rule as the real export
   * without ever touching the user's wiki.
   */
  _devlogFiles = new Map<string, string>();

  async exportDevlogDay(
    directory: string,
    date: string,
    content: string,
    opts?: { commit?: boolean; push?: boolean },
  ): Promise<DevlogExportResult> {
    if (!directory) throw new Error("devlog directory is not configured");

    const writable = (p: string): boolean => {
      const existing = this._devlogFiles.get(p);
      return existing === undefined || isGeneratedByUs(existing);
    };

    const intended = pathJoin(directory, `${date}.md`);
    const ours = writable(intended);

    // Every fallback needs the same check as the intended path: the user may
    // have hand-written the alongside name too, and writing it blind would
    // destroy exactly what stepping aside was meant to protect. Mirrors
    // `resolve_target` in src-tauri/src/devlog.rs.
    let path = intended;
    if (!ours) {
      path = "";
      for (let suffix = 0; suffix < 100; suffix++) {
        const candidate = pathJoin(
          directory,
          suffix === 0 ? `${date}.workstreams.md` : `${date}.workstreams.${suffix}.md`,
        );
        if (writable(candidate)) {
          path = candidate;
          break;
        }
      }
      if (!path) {
        throw new Error(
          `refusing to write: ${date}.md and every alongside name are files Workstreams did not generate`,
        );
      }
    }

    this._devlogFiles.set(path, content);

    return {
      path,
      wroteAlongside: !ours,
      warning: ours
        ? ""
        : `${date}.md was not generated by Workstreams, so it was left untouched and the export was written alongside it.`,
      commit: opts?.commit === false ? "" : "memory0000",
      pushed: opts?.push === true,
    };
  }
}

/** Orders `AT-n` numerically, keeping unparseable ids last. */
function acceptanceOrder(atId: string): number {
  const digits = atId.replace(/\D/g, "");
  return digits ? Number(digits) : Number.MAX_SAFE_INTEGER;
}
