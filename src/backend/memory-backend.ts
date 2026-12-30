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
import { isPrWatchMode, prMuteKey, type PrInboxItem, type PrInboxMute, type PrInboxRepo, type PrInboxSnapshot, type PrWatchMode } from "../domain/pr-inbox";
import {
  compareTimes,
  branchScopeIncludes,
  pipelineRepoLabel,
  type PipelineItem,
  type PipelineStatus,
  type AdoRepoRef,
} from "../domain/pipeline-inbox";
import { checkAgentMessage, HOURLY_CAP, type AgentMessage } from "../domain/agent-messages";
import {
  DEFAULT_SCHEDULE,
  localDay,
  maxWindowMs,
  nextSlot,
  ON_TIME_MS,
  parseSchedule,
  periodLabel,
  reportTitle,
  STEP_FETCHES_PER_DAY,
  type DigestRun,
  type KeptRun,
  type PipelineDigest,
} from "../domain/pipeline-digest";
import { type InboxMuteState } from "../domain/inbox-mute";
import type { TriageEntry } from "../domain/pipeline-triage";
import { untrusted } from "../domain/pipeline-investigate";
import type { PipelineRun, Spawn } from "../domain/pipeline-engine";
import { getAppSettings, resolveCopilotCommand } from "../domain/app-settings";

import type { SyncCheck, SyncEvent, SyncMonitorState, SyncProblem, SyncVitals } from "../domain/sync-monitor";
import { adoLinkParts, FOREVER, normalizeSubject, type MonitorEvent, type PipelineSettings, type TemplateStep } from "../domain/pipelines";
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
  /** The failing step its ADO timeline names (a failure report fetches it). */
  step?: string;
}

/** The poller's state of one watched pipeline (`ado_pipelines`). */
interface AdoState {
  id: string;
  subject: string;
  organization: string;
  project: string;
  definition_id: number;
  name: string;
  notifyAfter: string;
  last_result: string | null;
  last_run_number: string | null;
  last_run_id: number | null;
  last_finished_at: string | null;
  last_checked: string | null;
  error: string | null;
  default_branch: string | null;
  adoRepo: AdoRepoRef | null;
}

/**
 * A watching thread as the poller last saw it (`ado_watchers`): since when it
 * takes runs, and for a failure-report thread its open window and the runs it
 * has reported or passed over (`ado_report_consumed`).
 */
interface AdoSeen { subject: string; key: string; since: string; reportSince: string | null; consumed: Set<number> }

/** An ADO pipeline watch thread that watches now (`ado_monitor::Watcher`). */
interface AdoWatcher {
  workstreamId: string;
  subject: string;
  link: string;
  mode: "failures" | "failure_report";
  branches: "default" | "all";
  triage: boolean;
  schedule: string;
}

/** A failed run's event key (`inbox_retention::pipeline_key`). */
function adoRunKey(stateId: string, runId: number): string {
  return `pipeline|${stateId}|${runId}|failed`;
}

function adoRunUrl(state: Pick<AdoState, "organization" | "project">, runId: number): string {
  return `https://dev.azure.com/${encodeURIComponent(state.organization)}/${encodeURIComponent(state.project)}/_build/results?buildId=${runId}`;
}
import type { Project, Workstream, Tile, TileType, WorkstreamLayout, CopilotConfigItem, WorkstreamMode } from "../domain/types";
import type { SessionFileComment } from "../domain/file-comments";
import { CONTENT_SEARCH_MAX_PER_FILE } from "../domain/content-search";
import { compareByCreatedAt } from "../domain/comment-order";
import { composeRunPrompt, headlessArgv, needsInputQuestion } from "../domain/headless-turn";
import type {
  Backend,
  CompanionStoredSession,
  TodoCommit,
} from "./types";
import { rewriteTileCwd } from "../domain/worktree-change";
import { MemoryPipelines, MODE_LABELS } from "./memory-pipelines";
import { NOT_MAIN_TILE, sessionOfConfig } from "../domain/session-switch";
import { pipelineStartConfig } from "../domain/start-workstream";
import { MemoryPairPilot } from "./memory-pair-pilot";
import { MemoryPairBoards } from "./memory-pair-boards";
import { MemoryPrReview } from "./memory-pr-review";
import { projectOwningPath } from "../domain/worktree-path";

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
  /** The PR inbox's events, and the poller's state per repo it polled (`pr_inbox_state`). */
  private prInbox: { items: PrInboxItem[]; polled: Map<string, { last_checked: string | null; error: string | null }> } = { items: [], polled: new Map() };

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
    projectName: (id) => this.projects.get(id)?.name ?? null,
    muted: () => this.isInboxMuted(),
    watchingChanged: (id) => this.watchingChanged(id),
    sessionTodos: (sessionId) => (this.sessionTodos.get(sessionId) ?? []).map((t) => ({ id: t.id, status: t.status })),
    copilotCommand: (wsId) => {
      const projectId = this.workstreams.get(wsId)?.project_id;
      return (projectId ? this.projects.get(projectId)?.copilot_command : null) ?? null;
    },
    emit: (event, payload) => {
      if (typeof window === "undefined") return;
      (window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void }).__WS_EMIT__?.(event, payload);
    },
    postTriage: (run, step, answer) => this.postTriageEntry(run, step, answer),
    prepareTurn: (run, spawn) => this.prepareAdoTurn(run, spawn),
  });

  pipelines(): MemoryPipelines {
    return this.memoryPipelines;
  }

  /** As pipelines::set_mode: pause (refused mid-step), switch the tile, record the mode, go on in Pipeline. */
  async setWorkstreamMode(workstreamId: string, tileId: string, mode: WorkstreamMode, configJson: string): Promise<string> {
    const ws = this.workstreams.get(workstreamId);
    if (!ws) throw new Error(`No workstream ${workstreamId}`);
    if (!(mode in MODE_LABELS)) throw new Error(`Unknown mode “${mode}”: conversation, pairing or pipeline.`);
    const tile = this.tiles.get(tileId);
    if (!tile || tile.workstream_id !== workstreamId) throw new Error(`Tile ${tileId} isn't in this workstream.`);
    // The main tile says which mode it is in; the field follows it.
    const from = ({ copilot_session: "conversation", pair_pilot: "pairing", pipeline: "pipeline" } as Record<string, WorkstreamMode>)[tile.tile_type];
    if (!from) throw new Error(`A ${tile.tile_type} tile can't switch: only a workstream's Conversation, Pairing or Pipeline tile does.`);
    if (this.memoryPipelines.mainTile(workstreamId)?.id !== tileId) throw new Error(NOT_MAIN_TILE);
    if (from === mode) throw new Error(`This workstream is already in ${MODE_LABELS[mode]} mode.`);
    const config = JSON.parse(configJson) as Record<string, unknown>;
    if (mode === "pipeline") config.switch_note = true;
    // The stored session wins over a config built from an older copy of the tile.
    const stored = sessionOfConfig(tile.config_json);
    if (stored && !sessionOfConfig(JSON.stringify(config))) {
      if (mode === "pairing") config.pair = { ...((config.pair as object | undefined) ?? {}), sessionId: stored };
      else Object.assign(config, { copilot_session_id: stored, resume_by_id: stored });
    }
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
    return tile.config_json;
  }

  /** Inbox entries the PR poller recorded before (their repos count as polled). */
  seedPrInboxItems(items: PrInboxItem[]): void {
    this.prInbox.items = structuredClone(items);
    for (const item of items) this.markPolled(item.project_id);
  }

  private markPolled(projectId: string): void {
    if (!this.prInbox.polled.has(projectId)) this.prInbox.polled.set(projectId, { last_checked: null, error: null });
  }

  /** A failed poll of a repo, as `pr_inbox::record_error` keeps it. */
  failPrPoll(projectId: string, error: string): void {
    this.markPolled(projectId);
    this.prInbox.polled.get(projectId)!.error = error;
  }

  /** The PR reviews threads of a repo, paused ones too (`pr_inbox::repo_threads`). */
  private prRepoThreads(projectId: string): PipelineSettings[] {
    return this.memoryPipelines.allSettings()
      .filter((p) => p.config.template.trigger?.event === "pr_event" && p.config.trigger?.subject === projectId)
      .filter((p) => { const ws = this.workstreams.get(p.workstreamId); return !!ws && ws.status !== "archived"; });
  }

  /** The PR reviews threads that watch now, and the mode each watches in (`pr_inbox::threads`). */
  private prThreads(): Array<{ workstreamId: string; projectId: string; mode: PrWatchMode }> {
    return this.memoryPipelines.allSettings()
      .filter((p) => p.config.trigger?.source === "pr_event" && !p.paused && !!p.config.trigger.subject.trim())
      .filter((p) => { const ws = this.workstreams.get(p.workstreamId); return !!ws && ws.status !== "archived"; })
      .map((p) => {
        return { workstreamId: p.workstreamId, projectId: p.config.trigger!.subject, mode: this.prWatch(p) };
      });
  }

  /** Which PRs a thread watches: its `watch` input, else both roles; an event picked for a template reads no input (`pr_inbox::watch_of`). */
  private prWatch({ config }: PipelineSettings): PrWatchMode {
    const watch = config.template.trigger ? config.inputs.watch ?? "both" : "both";
    return isPrWatchMode(watch) ? watch : "both";
  }

  /** Starts a PR reviews thread on a repo, as the migration makes one (in the repository itself). */
  async startPrReviewsThread(projectId: string, watch: PrWatchMode = "both"): Promise<string> {
    const project = this.projects.get(projectId);
    if (!project) throw new Error("Repository not found");
    const started = await this.topics().start({
      goal: `Watch the pull requests in ${project.name}`, name: project.name, workMode: "pipeline", place: "repo", projectId,
      pipeline: { templateId: "pr-reviews", inputs: { repository: projectId, watch }, when: "event" },
    });
    return started.workstreamId;
  }

  /** Every repo a PR reviews thread watches, and every repo polled before (`pr_inbox::repos`). */
  private prRepos(): PrInboxRepo[] {
    const threads = this.prThreads();
    const ids = new Set([...threads.map((t) => t.projectId), ...this.prInbox.polled.keys()]);
    return [...ids].filter((id) => this.projects.has(id))
      .map((id) => {
        const mine = threads.filter((t) => t.projectId === id && t.mode !== "off");
        const mode: PrWatchMode = mine.length === 0 ? "off" : mine.every((t) => t.mode === mine[0].mode) ? mine[0].mode : "both";
        const state = this.prInbox.polled.get(id);
        return {
          project_id: id, repo_name: this.projects.get(id)!.name, enabled: mine.length > 0, mode,
          last_checked: state?.last_checked ?? null, error: state?.error ?? null,
          workstream_id: mine[0]?.workstreamId ?? this.prRepoThreads(id)[0]?.workstreamId ?? null,
        };
      })
      .sort((a, b) => a.repo_name.localeCompare(b.repo_name));
  }

  private inboxProblems = new Map<string, string>();
  /** Says (or, with null, clears) why a source of the Inbox isn't working (E2E seam, `pr_inbox::note_problem`). */
  setInboxProblem(source: string, message: string | null): void {
    if (message) this.inboxProblems.set(source, message);
    else this.inboxProblems.delete(source);
  }

  async getPrInbox(): Promise<PrInboxSnapshot> {
    return structuredClone({
      problems: [...this.inboxProblems].map(([source, message]) => ({ source, message })),
      items: this.prInbox.items.filter((item) => this.projects.has(item.project_id))
        .map((item) => ({ ...item, repo_name: this.projects.get(item.project_id)!.name })),
      repos: this.prRepos(),
      pipelines: this.pipelineStatuses(),
      pipeline_items: [...this.pipelineItems]
        .map((item) => {
          const state = [...this.adoStates.values()].find((s) => s.id === item.pipeline_id);
          return {
            ...item,
            repo: state ? pipelineRepoLabel(state.adoRepo, [...this.projects.values()]) : null,
            investigation: null,
          };
        })
        .sort((a, b) => compareTimes(b.finished_at, a.finished_at) || b.run_id - a.run_id),
      pipeline_digests: this.digestSnapshot(),
      pipeline_triages: this.triageEntries(),
      mute: (this.isInboxMuted(), { ...this.inboxMute }),
      agent_messages: [...this.agentMessages].reverse().map((message) => {
        const ws = this.workstreams.get(message.workstream_id);
        return {
          ...message,
          workstream_name: ws?.name ?? message.workstream_name,
          available: !!ws && this.tiles.has(message.tile_id),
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
  /** The checks, the open problems, and the alerts recorded before the Sync server thread (still in the Inbox). */
  private syncStore: { checks: SyncCheck[]; problems: SyncProblem[]; events: SyncEvent[] } = { checks: [], problems: [], events: [] };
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

  /** The Sync server thread (`sync_monitor::thread`): not archived, on a sync-problem template, a watching one first. */
  private syncThread(): { settings: PipelineSettings; watching: boolean } | null {
    const found = this.memoryPipelines.allSettings()
      .filter((p) => p.config.template.trigger?.event === "sync_problem")
      .filter((p) => { const ws = this.workstreams.get(p.workstreamId); return !!ws && ws.status !== "archived"; })
      .map((settings) => ({ settings, watching: !settings.paused && settings.config.trigger?.source === "sync_problem" }));
    return found.find((t) => t.watching) ?? found[0] ?? null;
  }

  private syncKey(): string {
    const thread = this.syncThread();
    return thread?.watching ? (thread.settings.config.inputs.key ?? "").trim() : "";
  }

  async syncMonitorCheck(): Promise<SyncCheck | null> {
    const server = this.syncServer;
    if (!server.url || !this.syncThread()?.watching) return null;
    const at = Date.now();
    const reachable = server.health !== "down";
    const key = this.syncKey();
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
    const thread = this.syncThread();
    const config = thread?.settings.config;
    const mutes: Record<string, number> = Object.fromEntries(Object.entries(config?.mutes ?? {}).filter(([, until]) => until > now));
    return structuredClone({
      configured: !!this.syncServer.url && !!thread?.watching,
      server_url: this.syncServer.url,
      has_key: !!this.syncKey(),
      thresholds: config?.thresholds ?? {},
      mutes,
      workstream_id: thread?.settings.workstreamId ?? null,
      checks: this.syncStore.checks.filter((c) => c.at >= now - 86_400_000),
      problems: this.syncStore.problems,
      events: [...this.syncStore.events].sort((a, b) => b.at - a.at).slice(0, 100),
    });
  }

  /** As sync_monitor::apply: the problems saved, a check's new alerts delivered to the Sync server thread as one batch. */
  async syncMonitorApply(problems: SyncProblem[], events: SyncEvent[], notify: SyncEvent[]): Promise<void> {
    this.syncStore.problems = structuredClone(problems);
    // Mute all drops sync alerts like every other Inbox source (ADR 045).
    if (this.isInboxMuted()) return;
    const seen = (e: SyncEvent) => this.memoryPipelines.subscribers("sync_problem", "server").filter((ws) => this.memoryPipelines.hasEvent(ws, e.id));
    const before = new Map(events.map((e) => [e.id, seen(e)]));
    const delivery = await this.memoryPipelines.deliverBatch(events.map((e) => ({
      source: "sync_problem", subject: "server", dedupKey: e.id, title: e.message,
      payload: { kind: e.kind, event: e.event, detail: e.hint }, at: e.at,
    })));
    const delivered = new Set(events.filter((e) => seen(e).some((ws) => !before.get(e.id)!.includes(ws) && !delivery.skipped.includes(ws))).map((e) => e.id));
    // Only what a thread took is notified, so a repeat never alerts twice.
    this.syncNotified.push(...structuredClone(notify.filter((e) => delivered.has(e.id))));
  }

  /** An alert as the monitor recorded it before the Sync server thread (for the Inbox's old entries). */
  seedSyncEvent(event: SyncEvent): void { this.syncStore.events.push(structuredClone(event)); }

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

  // ── ADO pipeline watch threads (mirror of ado_monitor.rs, pipeline_inbox.rs and pipeline_digest.rs) ──
  /** Pipelines the in-memory ADO knows: their names, repos and default branches. */
  private pipelineDefinitions: Array<{ organization: string; project: string; definition_id: number; name: string; runs?: MemoryPipelineRun[]; repository?: AdoRepoRef | null; default_branch?: string | null }> = [];
  /** The poller's state per watched pipeline (`ado_pipelines`), by subject. */
  private adoStates = new Map<string, AdoState>();
  /** Each watching thread as the poller last saw it (`ado_watchers`). */
  private adoSeen = new Map<string, AdoSeen>();
  /** Runs kept for failure reports, once per pipeline however many threads report on it. */
  private digestRuns = new Map<string, Array<KeptRun & { fetch_day: string | null }>>();
  private digestClock: () => Date = () => new Date();
  /** Drives the poller's "now" (quiet periods, report slots) in tests. */
  setDigestClock(clock: () => Date): void { this.digestClock = clock; }
  /** The runs a pipeline keeps for a next report (by state id). */
  digestRunsFor(watchId: string): KeptRun[] {
    return structuredClone((this.digestRuns.get(watchId) ?? []).filter((r) => this.wantedBy(watchId, r).length > 0)
      .map(({ fetch_day: _f, ...run }) => run));
  }
  /** The failure-report threads that may still report a run (`pipeline_digest::Reporter::wants`). */
  private wantedBy(watchId: string, run: Pick<KeptRun, "run_id" | "branch" | "finished_at">, watchers = this.adoWatchers()): AdoWatcher[] {
    const state = [...this.adoStates.values()].find((s) => s.id === watchId);
    if (!state || compareTimes(run.finished_at, state.notifyAfter) <= 0) return [];
    return watchers.filter((w) => {
      const seen = this.adoSeen.get(w.workstreamId);
      return w.subject === state.subject && w.mode === "failure_report" && !!seen?.reportSince && compareTimes(run.finished_at, seen.since) > 0
        && branchScopeIncludes(w.branches, run.branch, state.default_branch) && !seen.consumed.has(run.run_id);
    });
  }
  private listedInReport(watchId: string, runId: number): boolean {
    return this.digests.some((d) => d.watch_id === watchId && d.runs.some((r) => r.run_id === runId));
  }
  /** A run in reports made while its failing step was still being fetched. */
  private pendingMembers(watchId: string, runId: number): KeptRun[] {
    return this.digests.filter((d) => d.watch_id === watchId).flatMap((d) => d.runs).filter((r) => r.run_id === runId && r.step_state === "pending");
  }
  private stepsByRun = new Map<string, string | null>();
  /** As pipeline_step_requests: `${state}|${day}` -> the distinct runs asked for that day. */
  private stepRequests = new Map<string, Set<number>>();
  /** As pipeline_digest::fetch_steps on a poll: one request per run waiting for its step. */
  fetchDigestSteps(only?: { watchId: string; runId: number }): void {
    for (const [watchId, runs] of this.digestRuns) {
      for (const run of runs) {
        if (only && (only.watchId !== watchId || only.runId !== run.run_id)) continue;
        // As natively, the day is read at each request.
        const day = localDay(this.digestClock());
        if (run.step_state !== "pending" || !(this.listedInReport(watchId, run.run_id) || this.wantedBy(watchId, run).length > 0)) continue;
        // As reserve_request: a report window still open, and room today for this run.
        const subject = [...this.adoStates.values()].find((s) => s.id === watchId)?.subject;
        if (![...this.adoSeen.values()].some((t) => t.subject === subject && t.reportSince)) break;
        const asked = this.stepRequests.get(`${watchId}|${day}`) ?? new Set<number>();
        if (!asked.has(run.run_id) && asked.size >= STEP_FETCHES_PER_DAY) break;
        asked.add(run.run_id);
        this.stepRequests.set(`${watchId}|${day}`, asked);
        const step = { step: this.stepsByRun.get(`${watchId}:${run.run_id}`) ?? null, step_state: "fetched" as const };
        Object.assign(run, step);
        for (const member of this.pendingMembers(watchId, run.run_id)) Object.assign(member, step);
      }
    }
  }
  /** The reports made: each keeps its runs as they were (`pipeline_digest_members`). */
  private digests: Array<{ id: string; watch_id: string; runs: KeptRun[]; window_start: string; window_end: string; total: number; failed: number;
    newest_result: string; is_read: boolean; created_at: string; triage_id?: string | null }> = [];

  /** The ADO pipeline watch threads that watch now, oldest first (`ado_monitor::watchers`). */
  private adoWatchers(): AdoWatcher[] {
    const settings = this.memoryPipelines.allSettings();
    return [...this.workstreams.values()]
      .filter((ws) => ws.status !== "archived")
      .sort((a, b) => a.created_at.localeCompare(b.created_at))
      .flatMap((ws) => {
        const p = settings.find((s) => s.workstreamId === ws.id);
        if (!p || p.paused || p.config.trigger?.source !== "ado_run_failed" || !/^[^/]+\/[^/]+\/\d+$/.test(p.config.trigger.subject)) return [];
        // An event picked for a template reads none of its inputs, whatever their ids.
        const picked = !p.config.template.trigger;
        const input = (k: string) => (picked ? "" : p.config.inputs[k] ?? "");
        const schedule = parseSchedule(input("schedule"));
        return [{
          workstreamId: ws.id, subject: p.config.trigger.subject, link: input("pipeline"),
          mode: input("mode") === "failure_report" ? "failure_report" as const : "failures" as const,
          branches: input("branches") === "all" ? "all" as const : "default" as const,
          triage: picked || input("triage") === "on", schedule: schedule.ok ? schedule.value : DEFAULT_SCHEDULE,
        }];
      });
  }

  /**
   * As ado_monitor::settle_watch: a thread that watches otherwise than before
   * takes only what finishes from `at` on (a failure-report one opens its
   * window then); one that stopped watching is forgotten.
   */
  private settleAdoWatch(workstreamId: string, w: AdoWatcher | undefined, at: string): void {
    if (!w) {
      this.adoSeen.delete(workstreamId);
      return;
    }
    const key = `${w.mode}|${w.branches}`;
    const seen = this.adoSeen.get(workstreamId);
    if (!seen || seen.key !== key || seen.subject !== w.subject) {
      this.adoSeen.set(workstreamId, { subject: w.subject, key, since: at, reportSince: w.mode === "failure_report" ? at : null, consumed: new Set() });
    }
    if (this.adoStates.has(w.subject)) return;
    const [org, project, definition] = w.subject.split("/");
    const parts = adoLinkParts(w.link);
    const known = this.pipelineDefinitions.find((d) => d.organization.toLowerCase() === org && d.project.toLowerCase() === project && d.definition_id === Number(definition));
    this.adoStates.set(w.subject, {
      id: `pl-${generateId()}`, subject: w.subject, organization: parts?.organization ?? org, project: parts?.project ?? project, definition_id: Number(definition),
      name: known?.name ?? this.workstreams.get(workstreamId)?.name ?? w.subject, notifyAfter: this.adoSeen.get(workstreamId)!.since,
      last_result: null, last_run_number: null, last_run_id: null, last_finished_at: null, last_checked: null, error: null,
      default_branch: known?.default_branch ?? null, adoRepo: known?.repository ?? null,
    });
  }

  /** As ado_monitor::sync, before each poll: catches what no change recorded. */
  private syncAdo(now: Date = this.digestClock()): AdoWatcher[] {
    const watchers = this.adoWatchers();
    for (const id of new Set([...this.adoSeen.keys(), ...watchers.map((w) => w.workstreamId)])) {
      this.settleAdoWatch(id, watchers.find((w) => w.workstreamId === id), now.toISOString());
    }
    return watchers;
  }

  /**
   * As pipeline_events::watching_changed: a thread made, paused, resumed,
   * archived, restored or saved begins or stops watching at this moment, not
   * when a poll next looks.
   */
  private watchingChanged(workstreamId: string): void {
    this.showUntriaged(workstreamId);
    const at = this.digestClock().toISOString();
    this.settleAdoWatch(workstreamId, this.adoWatchers().find((w) => w.workstreamId === workstreamId), at);
    const pr = this.prThreads().find((t) => t.workstreamId === workstreamId && t.mode !== "off");
    const before = this.prSince.get(workstreamId);
    if (!pr) {
      if (before) this.prSince.set(workstreamId, null);
      return;
    }
    // A new thread takes every event given here: natively its first poll is a silent baseline.
    const since = (role: "reviewer" | "author") => {
      if (before === undefined) return null;
      const watched = before?.projectId === pr.projectId && (before.mode === "both" || before.mode === role);
      return watched ? before[role] : at;
    };
    this.prSince.set(workstreamId, { projectId: pr.projectId, mode: pr.mode, reviewer: since("reviewer"), author: since("author") });
  }
  /** Since when each PR reviews thread takes events of each role (`pr_watchers`); null: it stopped watching. */
  private prSince = new Map<string, { projectId: string; mode: PrWatchMode; reviewer: string | null; author: string | null } | null>();

  /**
   * Starts an ADO pipeline watch thread (E2E seam, as the Start dialog makes
   * one): its own folder, or the repository given; On an event.
   */
  async startAdoPipelineWatch(pipeline: string, inputs: Record<string, string> = {}, options: { name?: string; projectId?: string } = {}): Promise<string> {
    const started = await this.topics().start({
      goal: `Watch the ${options.name ?? pipeline} pipeline`, name: options.name, workMode: "pipeline",
      place: options.projectId ? "repo" : "folder", projectId: options.projectId,
      pipeline: { templateId: "ado-pipeline-watch", inputs: { pipeline, ...inputs }, when: "event" },
    });
    return started.workstreamId;
  }

  /** A pipeline the in-memory ADO can resolve (its name, repo and default branch). */
  seedPipelineDefinition(definition: { organization: string; project: string; definition_id: number; name: string; runs?: MemoryPipelineRun[]; repository?: AdoRepoRef | null; default_branch?: string | null }): void {
    this.pipelineDefinitions.push({ ...definition, runs: [...(definition.runs ?? [])] });
  }

  private adoRequests = 0;
  /** How many run lists this backend asked Azure DevOps for (one per watched pipeline per poll). */
  adoRequestCount(): number { return this.adoRequests; }
  private pipelineAuthError = false;
  /** Makes polls fail the way a missing `az login` does. */
  setPipelineAuthError(on: boolean): void {
    this.pipelineAuthError = on;
  }

  /**
   * One poll (E2E seam, `pipeline_inbox::check_all`): each watched pipeline
   * is asked once, whatever its threads, and sees the runs given for it.
   * Report threads' pipelines keep them for the report; each Failures thread
   * takes its new failed runs as one batch. Returns the runs started.
   */
  async pollPipelines(found: Array<{ pipeline: string; run: MemoryPipelineRun }> = []): Promise<string[]> {
    const now = this.digestClock();
    const watchers = this.syncAdo(now);
    const started: string[] = [];
    for (const state of this.adoStates.values()) {
      const mine = watchers.filter((w) => w.subject === state.subject);
      if (mine.length === 0) continue;
      this.adoRequests += 1;
      if (this.pipelineAuthError) {
        Object.assign(state, { error: "Azure CLI authentication failed. Install az and run az login for your ADO account.", last_checked: now.toISOString() });
        continue;
      }
      const runs = found.filter((f) => normalizeSubject("ado_run_failed", f.pipeline) === state.subject).map((f) => f.run);
      started.push(...(await this.applyRuns(state, mine, runs, now)));
    }
    return started;
  }

  /** A poll that saw one finished run of a pipeline (by its link or `org/project/id`). */
  finishPipelineRun(pipeline: string, run: MemoryPipelineRun): Promise<string[]> {
    return this.pollPipelines([{ pipeline, run }]);
  }

  private async applyRuns(state: AdoState, watchers: AdoWatcher[], runs: MemoryPipelineRun[], now: Date): Promise<string[]> {
    const newest = [...runs].sort((a, b) => compareTimes(b.finished_at, a.finished_at) || b.id - a.id)[0];
    if (newest) {
      Object.assign(state, { last_run_id: newest.id, last_run_number: newest.number, last_result: newest.result, last_finished_at: newest.finished_at });
      if (newest.repository) state.adoRepo = newest.repository;
    }
    Object.assign(state, { last_checked: now.toISOString(), error: null });
    // Mute all (ADR 045): nothing is delivered or kept while muted.
    if (this.isInboxMuted()) return [];
    for (const run of runs) this.keepDigestRun(state.id, run);
    const failed = runs.filter((r) => r.result === "failed").sort((a, b) => compareTimes(a.finished_at, b.finished_at) || a.id - b.id);
    const started: string[] = [];
    for (const w of watchers.filter((x) => x.mode === "failures")) {
      const since = this.adoSeen.get(w.workstreamId)?.since ?? state.notifyAfter;
      const floor = compareTimes(since, state.notifyAfter) > 0 ? since : state.notifyAfter;
      const fresh = failed.filter((r) => branchScopeIncludes(w.branches, r.branch ?? "main", state.default_branch) && compareTimes(r.finished_at, floor) > 0
        && !this.memoryPipelines.hasEvent(w.workstreamId, adoRunKey(state.id, r.id)));
      if (fresh.length === 0) continue;
      const delivery = await this.memoryPipelines.deliverBatch(fresh.map((r) => this.adoRunEvent(state, r)), (s) => s.workstreamId === w.workstreamId);
      started.push(...delivery.started);
      if (w.triage || !delivery.queued.includes(w.workstreamId)) continue;
      for (const run of fresh) this.showRun(state, run.id, run.number, run.branch ?? "main", run.trigger ?? "Scheduled", run.finished_at, now);
    }
    return started;
  }

  /** Keeps a failed run in the Inbox's Pipelines section, once (`ado_monitor::show_run`). */
  private showRun(state: AdoState, id: number, number: string, branch: string, trigger: string, finishedAt: string, now: Date): void {
    if (this.pipelineItems.some((i) => i.pipeline_id === state.id && i.run_id === id)) return;
    this.pipelineItems.push({
      id: `pl-${state.id}-${id}-failed`, pipeline_id: state.id, pipeline_name: state.name, project: state.project, run_id: id, run_number: number,
      result: "failed", branch, trigger, finished_at: finishedAt, url: adoRunUrl(state, id), is_read: false, discovered_at: now.toISOString(),
    });
  }

  /** As ado_monitor::show_untriaged: what waited to be triaged is in the Inbox once triage is off (not while it is muted). */
  private showUntriaged(workstreamId: string): void {
    const config = this.memoryPipelines.allSettings().find((p) => p.workstreamId === workstreamId)?.config;
    if (config?.template.trigger?.event !== "ado_run_failed" || config.inputs.triage === "on") return;
    const waiting = this.memoryPipelines.queuedEvents(workstreamId);
    if (waiting.length === 0 || this.isInboxMuted()) return;
    for (const event of waiting) {
      const payload = event.payload as Record<string, unknown>;
      const digest = this.digests.find((d) => d.id === payload.report && d.triage_id === "thread");
      if (digest) Object.assign(digest, { triage_id: null, is_read: false });
      const state = this.adoStates.get(event.subject);
      if (!state || typeof payload.runId !== "number" || event.dedupKey !== adoRunKey(state.id, payload.runId)) continue;
      const text = (k: string) => String(payload[k] ?? "");
      this.showRun(state, payload.runId, text("runNumber"), text("branch"), text("trigger"), text("finishedAt"), this.digestClock());
    }
  }

  /** As ado_monitor::run_event. */
  private adoRunEvent(state: AdoState, run: MemoryPipelineRun): MonitorEvent {
    const branch = untrusted(run.branch ?? "main");
    const detail = [`Branch: ${branch}`, `Trigger: ${untrusted(run.trigger ?? "Scheduled")}`, `Finished: ${untrusted(run.finished_at)}`];
    if (run.commit?.trim()) detail.push(`Commit: ${untrusted(run.commit)}`);
    return {
      source: "ado_run_failed", subject: state.subject, dedupKey: adoRunKey(state.id, run.id), title: `Run ${untrusted(run.number)} failed on ${branch}`,
      payload: { detail: detail.join("\n"), url: adoRunUrl(state, run.id), pipeline: untrusted(state.name), runId: run.id, runNumber: untrusted(run.number), branch,
        trigger: untrusted(run.trigger ?? "Scheduled"), finishedAt: run.finished_at, commit: untrusted(run.commit ?? "") },
      at: Date.now(),
    };
  }

  /**
   * As pipeline_digest::run_due on a poller tick: each failure-report thread
   * whose next slot on its own schedule has come gets one report of the runs
   * on its branches it hasn't reported, if one failed (the Inbox shows it when
   * the thread has triage off); its next window starts now. Returns the
   * reports made.
   */
  async runDigestPass(): Promise<string[]> {
    const now = this.digestClock();
    const muted = this.isInboxMuted();
    const watchers = this.syncAdo(now);
    const posted: string[] = [];
    for (const w of watchers) {
      const state = this.adoStates.get(w.subject);
      const seen = this.adoSeen.get(w.workstreamId);
      if (!state || !seen?.reportSince) continue;
      const next = nextSlot(w.schedule, new Date(seen.reportSince));
      if (next.getTime() > now.getTime()) continue;
      const missed = now.getTime() - next.getTime() > ON_TIME_MS;
      const oldest = missed ? new Date(now.getTime() - maxWindowMs(w.schedule)) : new Date(0);
      const kept = (this.digestRuns.get(state.id) ?? []).filter((r) => this.wantedBy(state.id, r, [w]).length > 0)
        .sort((a, b) => compareTimes(a.finished_at, b.finished_at) || a.run_id - b.run_id);
      const runs = kept.filter((r) => new Date(r.finished_at).getTime() >= oldest.getTime());
      const failed = runs.filter((r) => r.result === "failed").length;
      const since = new Date(seen.reportSince).getTime();
      seen.reportSince = now.toISOString();
      for (const run of kept) seen.consumed.add(run.run_id);
      if (muted || failed === 0) continue;
      // As natively: a run seen only after the previous report widens the window shown.
      const start = new Date(Math.min(Math.max(since, oldest.getTime()), ...runs.map((r) => new Date(r.finished_at).getTime())));
      const digest = { id: `dg-${generateId()}`, watch_id: state.id, window_start: start.toISOString(), window_end: now.toISOString(),
        runs: runs.map(({ fetch_day: _day, ...run }) => ({ ...run })), total: runs.length, failed,
        newest_result: runs[runs.length - 1].result, is_read: false, created_at: now.toISOString() };
      this.digests.push(digest);
      const report = this.digestSnapshot(true).find((d) => d.id === digest.id)!;
      const delivery = await this.memoryPipelines.deliverBatch([this.adoReportEvent(state, report)], (s) => s.workstreamId === w.workstreamId);
      if (w.triage || !delivery.queued.includes(w.workstreamId)) Object.assign(digest, { triage_id: "thread", is_read: true });
      posted.push(digest.id);
    }
    return posted;
  }

  /** As ado_monitor::report_event. */
  private adoReportEvent(state: AdoState, report: PipelineDigest): MonitorEvent {
    const lines = [`${report.failed} of ${report.total} runs failed in the ${report.period || "window"}; ${report.state === "passed_since" ? "passed since" : "still failing"}.`];
    for (const run of report.runs) {
      const step = run.step ? `failing step: ${untrusted(run.step)}` : run.step_state === "not_fetched" ? "failing step not fetched (over today's limit)" : "failing step unknown";
      lines.push(`- Run ${untrusted(run.run_number)} on ${untrusted(run.branch)} (${untrusted(run.trigger)}), ${untrusted(run.finished_at)}: ${step}. ${run.url}`);
    }
    return { source: "ado_run_failed", subject: state.subject, dedupKey: `report:${report.id}`, title: reportTitle(report),
      payload: { detail: lines.join("\n"), report: report.id, pipeline: untrusted(state.name) }, at: Date.now() };
  }

  /** Reports in the Inbox (or all of them, with `withHidden`), newest first. */
  private digestSnapshot(withHidden = false): PipelineDigest[] {
    return [...this.digests].reverse().filter((d) => withHidden || !d.triage_id).flatMap((d) => {
      const state = [...this.adoStates.values()].find((s) => s.id === d.watch_id);
      if (!state) return [];
      const runs: DigestRun[] = d.runs.filter((r) => r.result === "failed")
        .sort((a, b) => compareTimes(b.finished_at, a.finished_at) || b.run_id - a.run_id)
        .map((r) => {
          return { run_id: r.run_id, run_number: r.run_number, branch: r.branch, trigger: r.trigger, finished_at: r.finished_at, commit: r.commit,
            url: adoRunUrl(state, r.run_id), step: r.step, step_state: r.step_state,
            investigation: null };
        });
      return [{
        id: d.id, pipeline_id: d.watch_id, pipeline_name: state.name, project: state.project, organization: state.organization,
        repo: pipelineRepoLabel(state.adoRepo, [...this.projects.values()]), window_start: d.window_start, window_end: d.window_end,
        period: periodLabel(d.window_start, d.window_end), total: d.total, failed: d.failed,
        state: d.newest_result === "succeeded" ? "passed_since" as const : "still_failing" as const, runs, is_read: d.is_read, created_at: d.created_at,
        investigation: null,
      }];
    });
  }

  /** The pipelines the poller keeps state for (`pipeline_inbox::list`). */
  private pipelineStatuses(): PipelineStatus[] {
    const watchers = this.adoWatchers();
    return [...this.adoStates.values()].sort((a, b) => a.name.localeCompare(b.name)).map((s) => ({
      id: s.id, organization: s.organization, project: s.project, definition_id: s.definition_id, name: s.name,
      url: `https://dev.azure.com/${encodeURIComponent(s.organization)}/${encodeURIComponent(s.project)}/_build?definitionId=${s.definition_id}`,
      default_branch: s.default_branch, last_result: s.last_result, last_run_number: s.last_run_number,
      last_run_url: s.last_run_id === null ? null : adoRunUrl(s, s.last_run_id), last_finished_at: s.last_finished_at, last_checked: s.last_checked,
      error: s.error, ado_repo: s.adoRepo, repo_label: pipelineRepoLabel(s.adoRepo, [...this.projects.values()]),
      threads: watchers.filter((w) => w.subject === s.subject).map((w) => w.workstreamId),
    }));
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
  /** A PR poll that found one event. */
  recordPrInboxEvent(item: PrInboxItem): Promise<void> {
    return this.recordPrInboxEvents([item]);
  }
  /**
   * What a PR poll does with the events it finds (E2E seam, `pr_inbox::publish`):
   * each is found once per (PR, kind, summary), and dropped (still marked
   * seen) while the Inbox is muted; the rest go to their repo's PR reviews
   * threads as `pr_event`s, as one batch, and each is recorded in the Inbox
   * when a thread took it: one takes only the PRs of the roles it watches
   * (`roles`: what the PR is to me; any, when not said), and nothing it mutes.
   * Its Notify step tells the phone.
   */
  async recordPrInboxEvents(items: Array<PrInboxItem & { roles?: Array<"reviewer" | "author"> }>): Promise<void> {
    const key = (item: PrInboxItem) => `${item.project_id}|${item.pr_id}|${item.kind}|${item.summary}`;
    const found: typeof items = [];
    for (const item of items) {
      if (!this.prThreads().some((t) => t.projectId === item.project_id)) continue;
      this.markPolled(item.project_id);
      this.prInbox.polled.get(item.project_id)!.last_checked = new Date().toISOString();
      if (this.prEventsSeen.has(key(item))) continue;
      this.prEventsSeen.add(key(item));
      if (this.isInboxMuted()) continue;
      // As was_muted_at: an event timed inside a past mute is dropped whenever it is seen.
      const at = Date.parse(item.discovered_at);
      if (this.muteIntervals.some((m) => at >= m.start && at <= m.end)) continue;
      found.push(item);
    }
    if (found.length === 0) return;
    await this.memoryPipelines.deliverBatch(found.map((item) => ({
      source: "pr_event", subject: item.project_id, dedupKey: key(item), title: `PR #${item.pr_id} ${item.title}`,
      payload: { kind: prMuteKey(item), event: item.kind, pr: item.pr_id, detail: item.summary, url: item.url }, at: Date.now(),
    })), (settings, event) => {
      const item = found.find((i) => key(i) === event.dedupKey)!;
      const watch = this.prWatch(settings);
      const since = this.prSince.get(settings.workstreamId);
      return (item.roles ?? (["reviewer", "author"] as const))
        .some((role) => (watch === "both" || watch === role || !item.roles) && !(since?.[role] && Date.parse(item.discovered_at) <= Date.parse(since[role]!)));
    });
    for (const item of found) {
      if (!this.prRepoThreads(item.project_id).some((t) => this.memoryPipelines.hasEvent(t.workstreamId, key(item)))) continue;
      if (this.prInbox.items.some((i) => i.id === item.id)) continue;
      const { roles: _roles, ...entry } = item;
      this.prInbox.items.unshift(structuredClone(entry));
    }
  }
  private unmuteInboxNow(effective: Date = this.digestClock()): void {
    const was = this.inboxMute.muted;
    this.inboxMute = { muted: false, until: null };
    this.persistInboxSettings();
    if (!was) return;
    this.muteIntervals.push({ start: this.mutedSince ?? effective.getTime(), end: effective.getTime() });
    this.mutedSince = null;
    const at = effective.toISOString();
    for (const state of this.adoStates.values()) {
      if (compareTimes(state.notifyAfter, at) < 0) state.notifyAfter = at;
    }
    for (const seen of this.adoSeen.values()) if (seen.reportSince) seen.reportSince = at;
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
  /**
   * As inbox_retention::expire: read pipeline runs, reports and agent messages
   * older than 5 days go (with a report's runs), but a report its thread has
   * yet to look at; what reports consumed stays.
   */
  expireReadEntries(now: Date): void {
    const cutoff = now.getTime() - 5 * 24 * 60 * 60 * 1000;
    const old = (entry: { is_read: boolean }, at: string) => entry.is_read && Date.parse(at) < cutoff;
    const gone = new Set(this.digests.filter((d) => old(d, d.created_at) && !this.memoryPipelines.awaitsEvent(`report:${d.id}`)).map((d) => d.id));
    this.digests = this.digests.filter((d) => !gone.has(d.id));
    for (const [watchId, runs] of this.digestRuns) {
      this.digestRuns.set(watchId, runs.filter((r) => this.listedInReport(watchId, r.run_id) || this.wantedBy(watchId, r).length > 0));
    }
    this.pipelineItems = this.pipelineItems.filter((i) => !old(i, i.discovered_at));
    this.agentMessages = this.agentMessages.filter((m) => !old(m, m.created_at));
  }
  /** As pipeline_digest::store_runs: one fetch slot per failed run while the day has fewer than 20. */
  private keepDigestRun(watchId: string, run: MemoryPipelineRun): void {
    const runs = this.digestRuns.get(watchId) ?? [];
    this.digestRuns.set(watchId, runs);
    let kept = runs.find((r) => r.run_id === run.id);
    if (this.wantedBy(watchId, { run_id: run.id, branch: run.branch ?? "main", finished_at: run.finished_at }).length === 0) return;
    if (kept && kept.result === run.result && kept.finished_at === run.finished_at) return;
    // Retried: how it is now, for the reports to come; those made keep what they said.
    for (const member of this.pendingMembers(watchId, run.id)) if (member.finished_at !== run.finished_at) member.step_state = "fetched";
    if (kept) Object.assign(kept, { result: run.result, run_number: run.number, finished_at: run.finished_at, commit: run.commit ?? "", step: null, step_state: "none", fetch_day: null });
    else {
      kept = { run_id: run.id, run_number: run.number, result: run.result, branch: run.branch ?? "main", trigger: run.trigger ?? "Scheduled",
        finished_at: run.finished_at, commit: run.commit ?? "", step: null, step_state: "none", fetch_day: null };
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

  /** Records a failed check on one pipeline (by link or `org/project/id`), as the poller does. */
  failPipelineCheck(pipeline: string, error: string): void {
    const state = this.adoStates.get(normalizeSubject("ado_run_failed", pipeline));
    if (state) state.error = error;
  }

  // ── Triage entries (mirror of ado_monitor::post_triage, pipeline_triage.rs) ──
  private triageEntriesList: TriageEntry[] = [];

  /** A triage step's notice: Issue found (its marker) or Triage inconclusive, with what it looked at. */
  private async postTriageEntry(run: PipelineRun, step: TemplateStep, answer: string): Promise<void> {
    if (this.isInboxMuted() || step.type !== "prompt") return;
    const own = run.config.stepNotify?.[step.id];
    const marker = (own?.marker ?? step.notify_marker ?? "ISSUE:").trim() || "ISSUE:";
    const quiet = (own?.quiet ?? step.quiet_marker ?? "NO_ISSUE:").trim() || "NO_ISSUE:";
    const trimmed = answer.replace(/^[\s*_]+/, "");
    const issue = trimmed.startsWith(marker);
    const subject = run.config.trigger?.subject ?? "";
    const state = this.adoStates.get(subject);
    const name = state?.name ?? this.workstreams.get(run.workstreamId)?.name ?? subject;
    const reports = this.digestSnapshot(true);
    const runs: DigestRun[] = [];
    let found: PipelineDigest | undefined;
    for (const event of run.config.batch ?? []) {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const report = typeof payload.report === "string" ? reports.find((d) => d.id === payload.report) : undefined;
      if (report) {
        found = report;
        runs.push(...report.runs);
        continue;
      }
      if (typeof payload.runId !== "number") continue;
      const text = (k: string) => (typeof payload[k] === "string" ? payload[k] as string : "");
      runs.push({ run_id: payload.runId, run_number: text("runNumber"), branch: text("branch"), trigger: text("trigger"), finished_at: text("finishedAt"),
        commit: text("commit"), url: text("url"), step: null, step_state: "none", investigation: null });
    }
    runs.sort((a, b) => compareTimes(b.finished_at, a.finished_at));
    const at = this.digestClock().toISOString();
    const [org, project] = subject.split("/");
    this.triageEntriesList.unshift({
      id: `tr-${generateId()}`, status: issue ? "issue" : "inconclusive", verdict: issue ? "ISSUE" : null,
      reason: issue ? null : `The triage's reply didn't start with ${marker} or ${quiet}`, question: null,
      summary: issue ? trimmed.slice(marker.length).replace(/^[\s*_]+/, "").trim() : answer.trim(),
      automatic: true, started_at: new Date(run.createdAt).toISOString(), ended_at: at, in_inbox: true, workstream_id: null,
      pipeline_id: state?.id ?? subject, pipeline_name: name, session_id: run.sessionId, is_read: false, thread_id: run.workstreamId,
      report: {
        id: run.id, pipeline_id: state?.id ?? subject, pipeline_name: name, project: state?.project ?? project ?? "", organization: state?.organization ?? org ?? "",
        repo: state ? pipelineRepoLabel(state.adoRepo, [...this.projects.values()]) : null,
        window_start: found?.window_start ?? runs[runs.length - 1]?.finished_at ?? at, window_end: at, period: found?.period ?? "",
        total: found ? found.total + runs.length - found.runs.length : runs.length, failed: runs.length,
        state: found?.state ?? "still_failing", runs, is_read: false, created_at: at, investigation: null,
      },
    });
  }

  /** Triage entries in the Inbox, newest first; a thread that is gone opens nothing. */
  private triageEntries(): TriageEntry[] {
    return this.triageEntriesList.filter((t) => t.in_inbox).map((t) => ({ ...t, thread_id: t.thread_id && this.workstreams.has(t.thread_id) ? t.thread_id : null }));
  }

  // ── The thread's worktree (mirror of ado_monitor::prepare_turn) ──
  private adoWorktreeLog: Array<{ workstreamId: string; repo: string; path: string; branch: string; base: string }> = [];
  private adoWorktreeStates = new Map<string, "clean" | "behind" | "dirty">();
  /** The worktrees ADO pipeline watch threads asked git for (made once each). */
  adoWorktreeRequests(): Array<{ workstreamId: string; repo: string; path: string; branch: string; base: string }> { return structuredClone(this.adoWorktreeLog); }
  /** How a thread's worktree looks before its next triage (test seam): at the tip, behind it, or with local changes. */
  setAdoWorktreeState(workstreamId: string, state: "clean" | "behind" | "dirty"): void { this.adoWorktreeStates.set(workstreamId, state); }

  /** Places a triage turn in its thread's own worktree, made the first time and brought to the tip when clean. */
  private prepareAdoTurn(run: PipelineRun, spawn: Spawn): { cwd?: string | null; note?: string | null; log?: string | null } | null {
    const def = run.config.template.steps.find((s) => s.id === spawn.step);
    if (run.config.template.trigger?.event !== "ado_run_failed" || spawn.kind !== "turn" || def?.type !== "prompt") return null;
    const ws = this.workstreams.get(run.workstreamId);
    if (!ws) return null;
    const project = ws.project_id ? this.projects.get(ws.project_id) : undefined;
    if (!project) return { note: "This thread has no repository, so this folder has no checkout of the pipeline's code: work from Azure DevOps." };
    const base = this.adoStates.get(run.config.trigger?.subject ?? "")?.default_branch ?? "main";
    if (ws.workstream_type !== "worktree" && ws.workstream_type !== "import_worktree") {
      const slug = ws.name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/-{2,}/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "pipeline";
      let branch = `monitor/${slug}`;
      for (let n = 2; this.adoWorktreeLog.some((w) => w.repo === project.directory && w.branch === branch); n++) branch = `monitor/${slug}-${n}`;
      const path = pathJoin(parentDirectory(project.directory), `${lastSlashSegment(project.directory)}-${branch.split("/").pop()}`);
      this.adoWorktreeLog.push({ workstreamId: ws.id, repo: project.directory, path, branch, base: `origin/${base}` });
      Object.assign(ws, { directory: path, workstream_type: "worktree", worktree_branch: branch });
      for (const tile of this.tiles.values()) {
        if (tile.workstream_id !== ws.id) continue;
        try {
          const config = JSON.parse(tile.config_json || "{}") as Record<string, unknown>;
          if (typeof config.cwd === "string") tile.config_json = JSON.stringify({ ...config, cwd: path });
        } catch { /* a tile without a JSON config has no folder */ }
      }
      return { cwd: path, log: `Made this thread's worktree of ${project.name} at ${path}, on ${branch} from origin/${base}.` };
    }
    const path = ws.directory ?? "";
    const state = this.adoWorktreeStates.get(ws.id) ?? "clean";
    if (state === "dirty") {
      const note = `This thread's worktree at ${path} has local changes, so it wasn't brought to origin/${base}'s tip: you are working on it as it is.`;
      return { cwd: path, note, log: note };
    }
    this.adoWorktreeStates.set(ws.id, "clean");
    return { cwd: path, log: state === "behind" ? `Brought the worktree to origin/${base}'s tip.` : `The worktree is at origin/${base}'s tip.` };
  }

  /** Sets a repo's git remote, as the native side detects it from the folder. */
  setProjectRemote(id: string, remote: string | null): void {
    const project = this.projects.get(id);
    if (!project) throw new Error(`No repo ${id}`);
    project.git_remote = remote;
  }

  async setPrInboxRead(id: string, isRead: boolean): Promise<void> {
    const run = this.pipelineItems.find((item) => item.id === id) ?? this.agentMessages.find((m) => m.id === id)
      ?? this.digests.find((d) => d.id === id) ?? this.triageEntriesList.find((t) => t.id === id && t.in_inbox);
    if (run) {
      run.is_read = isRead;
      return;
    }
    const item = this.prInbox.items.find((item) => item.id === id && this.projects.has(item.project_id));
    if (!item) throw new Error("Notification not found");
    item.is_read = isRead;
  }

  /** "Stop tracking" (`pr_inbox::mute`): a mute in the repo's PR reviews threads' settings; the repo's matching events read. */
  async mutePrInboxEvent(id: string): Promise<PrInboxMute> {
    const item = this.prInbox.items.find((item) => item.id === id && this.projects.has(item.project_id));
    if (!item) throw new Error("Notification not found");
    if (!item.subject) throw new Error("This notification cannot be muted");
    const threads = this.prRepoThreads(item.project_id);
    if (threads.length === 0) throw new Error("No PR reviews thread watches this repository: start one from the PR reviews template.");
    const key = prMuteKey(item);
    for (const thread of threads) {
      await this.memoryPipelines.setSettings(thread.workstreamId, { ...thread.config, mutes: { ...(thread.config.mutes ?? {}), [key]: FOREVER } });
    }
    const same = (a: { kind: string; subject: string; outcome: string; project_id: string }) =>
      a.project_id === item.project_id && a.kind === item.kind && a.subject.toLowerCase() === item.subject.toLowerCase() && a.outcome === item.outcome;
    for (const other of this.prInbox.items) if (same(other)) other.is_read = true;
    return { kind: item.kind, subject: item.subject, outcome: item.outcome, key, workstream_ids: threads.map((t) => t.workstreamId) };
  }

  private projects = new Map<string, Project>();
  private workstreams = new Map<string, Workstream>();
  private tiles = new Map<string, Tile>();
  private layouts = new Map<string, WorkstreamLayout>();
  private scrollbacks = new Map<string, string>();
  private files = new Map<string, string>();
  private dirs = new Set<string>();
  private terminals = new Set<string>();
  // The session bound to each workstream, for its file comments.
  private boundSessions = new Map<string, string | null>();
  /**
   * Test/dev seed for listSessionFeatures. Maps sessionId → payload.
   * Populated via {@link seedSessionFeatures}. Default per-session
   * payload is empty features + null currentPlanId.
   */
  private sessionFeatures = new Map<string, import("./types").SessionFeaturesPayload>();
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
    reviewFor: (url) => this.prReview().lookup(url),
    reviewStarted: (directory) => {
      for (const f of this.prReview().files) if (f.after !== null) this.files.set(`${directory}/${f.path}`, f.after);
    },
    pipelineFor: async (options) => pipelineStartConfig(options, await this.memoryPipelines.templates()),
    archived: (wsId) => {
      this.watchingChanged(wsId);
      void this.memoryPipelines.stopForWorkstream(wsId);
    },
    applyPipeline: async (wsId, config, options) => {
      const chosen = options.pipeline ?? { templateId: config.template.id };
      await this.memoryPipelines.configure(wsId, config, chosen.when === "schedule" && chosen.frequency ? chosen.frequency : null);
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
    if (updates.status) this.watchingChanged(id);
    if (updates.status === "archived") await this.memoryPipelines.stopForWorkstream(id);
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
    await this.memoryPipelines.stopForWorkstream(id);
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
    // Boards and their additions go with their tile, as ON DELETE CASCADE does.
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

  private reviews: MemoryPrReview | null = null;

  /** PRs to review in memory (ADR 069). */
  prReview(): MemoryPrReview {
    return (this.reviews ??= new MemoryPrReview({ projectNamed: (name) => [...this.projects.values()].find((p) => p.name.toLowerCase() === name.toLowerCase())?.id ?? null }));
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

  async resolveWorkstreamSession(workstreamId: string): Promise<string | null> {
    if (this.boundSessions.has(workstreamId)) return this.boundSessions.get(workstreamId) ?? null;
    return `mem-session-${workstreamId}`;
  }
}

/** Orders `AT-n` numerically, keeping unparseable ids last. */
function acceptanceOrder(atId: string): number {
  const digits = atId.replace(/\D/g, "");
  return digits ? Number(digits) : Number.MAX_SAFE_INTEGER;
}
