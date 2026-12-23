// @test-skip: Type-only interface; behaviour covered by MemoryBackend + TauriBackend tests.
import type { NativeSpeechPort } from "../domain/pair-pilot/native-speech";
import type { DiffOrderView } from "../domain/diff-reading-order";
import type { PeriodicRun, PeriodicRunKind, PeriodicSchedule, ScheduleFrequency } from "../domain/periodic-schedules";
import type { DiagramAddition, DiagramBoard, PromptImageQuality, PromptImageShape } from "../diagram/types";
import type { TopicsPort } from "./topics-port";
import type { PipelineRun, PipelineRunDetail } from "../domain/pipeline-engine";
import type { PipelineConfig, PipelineSettings, PipelineTemplate, TemplateEntry } from "../domain/pipelines";
import type { FeatureRun, FeatureRunDetail, FeatureRunWorkspace } from "../domain/feature-run-engine";
import type { FeatureRunConfig } from "../domain/feature-runs";
import type { PairBoardsPort, PairPilotPort } from "../domain/pair-pilot/types";
import type { PrInboxMute, PrInboxSnapshot, PrWatchMode } from "../domain/pr-inbox";
import type { BranchScope, PipelineMode, PipelineStatus } from "../domain/pipeline-inbox";
import type { SyncCheck, SyncEvent, SyncMonitorState, SyncProblem, SyncThresholds } from "../domain/sync-monitor";
import type { InboxMuteState } from "../domain/inbox-mute";
import type { TriageOpened, TriageSetting } from "../domain/pipeline-triage";
import type { Change, KtloFeature, OrphanHidden, OrphanReport, PlanningConnection, PlanningData, PlanningState, PublishResult } from "../domain/planning";
import type { Project, Workstream, Tile, TileType, WorkstreamLayout, CopilotConfigItem, WorkstreamMode } from "../domain/types";
import type { SessionFileComment } from "../domain/file-comments";
import type { TraceFile } from "../domain/trace-format";
import type { Review, ReviewComment, ChangedFile, DiffSides } from "../domain/code-review";
import type {
  Task,
  Subtask,
  Label,
  TaskEvent,
  TaskEventKind,
  TaskEventSource,
} from "../domain/tasks";
import type { TaskStatus, TaskFlag } from "../domain/task-status";
import type {
  LoopRun,
  LoopRunSummary,
  LoopDefinitionCatalog,
  LoopSpec,
  LoopSpecDraft,
  LoopSummary,
  PersistedLoopSnapshot,
} from "../domain/loop";

/** Writable fields on a task. Labels go through `setTaskLabels`. */
export interface TaskUpdate {
  title?: string;
  status?: TaskStatus;
  flags?: TaskFlag[];
  workstreamId?: string | null;
  links?: string[];
  /** Free-form scratchpad. Fully mutable, unlike an event. */
  notes?: string;
}

export interface FileSearchMatch {
  path: string;
  line_number: number;
  line_text: string;
}

/** Query semantics for content search. Defaults: case-insensitive, literal. */
export interface ContentSearchOptions {
  caseSensitive?: boolean;
  regex?: boolean;
}

/** A Copilot session the phone companion started, with what its agent sent (ADR 033). */
export interface CompanionStoredSession {
  tileId: string;
  workstreamId: string;
  requestId: string;
  prompt: string;
  /** ms epoch. */
  createdAt: number;
  /** False once the tile was re-linked to a session the phone did not start. */
  canSend: boolean;
  messages: Array<{ id: string; kind: "progress" | "result" | "prompt"; text: string; at: number }>;
}

/** What creating a periodic schedule takes (ADR 044); the run state starts empty. */
export interface NewPeriodicSchedule {
  tileId: string;
  workstreamId: string;
  prompt: string;
  frequency: ScheduleFrequency;
  notifyInbox: boolean;
  notifyPhone: boolean;
  /** Null: planned by the runner at its first scheduled time. */
  nextRunAt: number | null;
  createdAt: number;
  /** The tile's Copilot session; omitted: a fresh one. */
  sessionId?: string | null;
}

/** What starting a headless periodic run takes (ADR 046). */
export interface StartPeriodicRun {
  tileId: string;
  kind: PeriodicRunKind;
  /** What was asked; the needs-input instruction is appended natively. */
  prompt: string;
  /** The workspace's configured Copilot command, used as it is. */
  command: string | null;
  cwd: string;
  startedAt: number;
}

/** Fields of a schedule that can change after it is created. */
export type PeriodicSchedulePatch = Partial<Omit<PeriodicSchedule, "id" | "tile_id" | "workstream_id" | "created_at" | "revision">>;

export interface TodoCommit { hash: string; short_hash: string; message: string; author: string; date: string; body: string }

export interface Backend {
  getPrInbox(): Promise<PrInboxSnapshot>;
  configurePrInbox(projectId: string, mode: PrWatchMode): Promise<void>;
  setPrInboxRead(id: string, isRead: boolean): Promise<void>;
  /** Stops tracking events like this one, in every repo; marks the matching ones read (ADR 036). */
  mutePrInboxEvent(id: string): Promise<PrInboxMute>;
  /** Clears every mute; returns how many there were. */
  resetPrInboxMutes(): Promise<number>;
  /** Watches the ADO pipeline a pipeline or run link points at (ADR 038). Default mode: failures. */
  addPipelineWatch(url: string, mode?: PipelineMode): Promise<PipelineStatus>;
  /** Changes what a watched pipeline notifies; runs that finished before never replay. `schedule` is for failure_report (ADR 047). */
  setPipelineWatchMode(id: string, mode: PipelineMode, schedule?: string | null): Promise<void>;
  /** Sets a Failure-report pipeline's schedule (`hours:4`, `days:2@09:00`, `weekly:mon,thu@09:00`); refused in other modes. */
  setPipelineReportSchedule(id: string, schedule: string): Promise<void>;
  /** Whether a Failure-report pipeline's due reports are triaged headlessly first (ADR 047); refused in other modes. */
  setPipelineTriage(id: string, value: TriageSetting): Promise<void>;
  /** The cap on automatic triages per rolling 24 hours (0-100); returns it. */
  setPipelineTriageCap(value: number): Promise<number>;
  /** Triage now: a headless triage of a run notification, a report or a pipeline (by id); returns the triage's id. */
  triagePipelineNow(source: string): Promise<string>;
  /** Open in new workstream: makes (once) the workstream on a triage's worktree, or standalone at home. */
  openTriageWorkstream(id: string): Promise<TriageOpened>;
  /** Whose runs notify: the repo's default branch, or every branch. */
  setPipelineWatchBranches(id: string, branches: BranchScope): Promise<void>;
  /** Stops watching a pipeline and drops its notifications. */
  removePipelineWatch(id: string): Promise<void>;
  /** Sets a pipeline's repo by hand: a repo id, "none", or "auto" to follow what ADO says again. */
  setPipelineWatchRepo(id: string, repo: string): Promise<void>;
  /** Mute all (ADR 045): on, until turned off or until `until` (ISO 8601), or off. */
  setInboxMute(muted: boolean, until?: string | null): Promise<InboxMuteState>;
  // Planning (ADR 039)
  /** The saved connection, selected sprint and draft. */
  planningState(): Promise<PlanningState>;
  /** Connects Planning to the team a sprint or backlog link names. */
  planningConnect(url: string): Promise<PlanningConnection>;
  /** Reads the team's sprints and your stories and features from ADO. */
  planningFetch(): Promise<PlanningData>;
  planningSelectSprint(path: string): Promise<void>;
  /** Adds a change to the draft (the last change per item and kind wins); returns the draft. */
  planningAddChange(change: Change): Promise<Change[]>;
  /** Replaces the draft: dropping changes, or Discard with []. */
  /** With `base`, refused if the saved draft is no longer the one that was edited. */
  planningSetDraft(draft: Change[], base?: Change[]): Promise<void>;
  /** Publishes the draft; what conflicted or failed stays in it. */
  planningPublish(): Promise<PublishResult>;
  /** Your orphaned PRs (no linked work item) in the saved range, with what is hidden. */
  planningOrphans(): Promise<OrphanReport>;
  /** The Orphaned PRs range: 7, 30 or 90 days. */
  planningSetOrphanDays(days: number): Promise<void>;
  /** Hides a PR (`kind` "pr", id = PR id) or a repo (`kind` "repo", id = repository id). */
  planningHideOrphan(kind: "pr" | "repo", id: string, label: string): Promise<OrphanHidden>;
  planningUnhideOrphan(kind: "pr" | "repo", id: string): Promise<OrphanHidden>;
  /** This semester's KTLO feature as ADO has it now, or null when none is set. */
  planningKtlo(): Promise<KtloFeature | null>;
  /** Sets the KTLO feature from its link; refused (unchanged) unless it's an open Feature in Planning's project. */
  planningSetKtlo(link: string): Promise<KtloFeature>;
  // Sync server monitoring (ADR 040)
  /** Checks the sync server once and stores it; null when none is configured. */
  syncMonitorCheck(): Promise<SyncCheck | null>;
  syncMonitorState(): Promise<SyncMonitorState>;
  /** Saves the open problems and new events; shows a desktop notification for each in `notify`. */
  syncMonitorApply(problems: SyncProblem[], events: SyncEvent[], notify: SyncEvent[]): Promise<void>;
  syncMonitorSetKey(key: string): Promise<void>;
  syncMonitorSetThresholds(thresholds: Partial<SyncThresholds>): Promise<void>;
  /** Mutes a problem kind's alerts; returns until when (ms). */
  syncMonitorMute(kind: string, hours: number): Promise<number>;
  syncMonitorSetRead(id: string, isRead: boolean): Promise<void>;
  // Projects
  listProjects(): Promise<Project[]>;
  createProject(name: string, directory: string, color?: string): Promise<Project>;
  updateProject(id: string, updates: Partial<Project>): Promise<void>;
  deleteProject(id: string): Promise<void>;
  // Workstreams
  listWorkstreams(): Promise<Workstream[]>;
  /** Topics, tags, logs, and starting workstreams (ADR 063). */
  topics(): TopicsPort;
  createWorkstream(name: string, directory: string, opts?: { projectId?: string; workstreamType?: string; worktreeBranch?: string; topicId?: string }): Promise<Workstream>;
  updateWorkstream(id: string, updates: Partial<Workstream>): Promise<void>;
  /**
   * Record whether a workstream is currently open, so the loaded set survives
   * a restart.
   *
   * Separate from `updateWorkstream` because it is bookkeeping about the app
   * rather than an edit to the workstream: it deliberately does not move
   * `updated_at`.
   */
  setWorkstreamLoaded(id: string, loaded: boolean): Promise<void>;
  changeWorkstreamWorktree(
    wsId: string,
    mode: "switch_existing" | "create_new",
    opts: { directory?: string; branchName?: string; folderName?: string; pullBaseFirst?: boolean }
  ): Promise<{ workstream: Workstream; affectedTileIds: string[] }>;
  deleteWorkstream(id: string): Promise<void>;
  // Tiles
  listTiles(workstreamId: string): Promise<Tile[]>;
  createTile(workstreamId: string, type: TileType, title: string, config: string): Promise<Tile>;
  deleteTile(id: string): Promise<void>;
  updateTileConfig(id: string, configJson: string, title?: string): Promise<void>;
  // Layout
  getLayout(workstreamId: string): Promise<WorkstreamLayout>;
  updateLayout(workstreamId: string, updates: Partial<WorkstreamLayout>): Promise<void>;
  // Files
  readFile(path: string): Promise<string>;
  listDirectory(path: string): Promise<Array<{ name: string; is_dir: boolean; modified_epoch: number; size: number }>>;
  /** Create a new empty file. Rejects if the path already exists. */
  createFile(path: string): Promise<void>;
  /** Create a new directory (and any missing parents). Rejects if the path already exists. */
  createDirectory(path: string): Promise<void>;
  detectGitInfo(directory: string): Promise<{ repo: string | null; branch: string | null }>;
  // PTY
  spawnTerminal(tileId: string, cwd: string, command?: string, args?: string[], rows?: number, cols?: number): Promise<void>;
  /**
   * Spawn a copilot session CLI for a tile and register a pending PID
   * correlation with the backend session poller so it can identify the
   * resulting session-state directory without fuzzy matching.
   *
   * `command` is the full command line (e.g. `agency copilot --yolo` or
   * `copilot --yolo`) — whitespace-split into program + args on the
   * Rust side. If omitted, the backend uses its compiled-in default.
   *
   * Returns the child PID (or null on memory backend).
   */
  /** `initialPrompt` (phone companion, ADR 033) starts the session on that prompt via `-i`. */
  spawnCopilotSession(tileId: string, cwd: string, resumeSessionId?: string | null, rows?: number, cols?: number, command?: string | null, initialPrompt?: string | null): Promise<number | null>;
  writeToTerminal(tileId: string, data: string): Promise<void>;
  resizeTerminal(tileId: string, rows: number, cols: number): Promise<void>;
  closeTerminal(tileId: string): Promise<void>;
  // Manual coding goal loop
  getWorkstreamLoopSnapshot(workstreamId: string): Promise<PersistedLoopSnapshot>;
  /** Every run for the workstream, newest first, for the Loops list. */
  listWorkstreamLoopRuns(workstreamId: string): Promise<LoopRunSummary[]>;
  /** Evidence for one run, so history stays readable after it finishes. */
  getLoopRunSnapshot(runId: string): Promise<PersistedLoopSnapshot>;
  getWorkstreamLoopProgressVersion(workstreamId: string): Promise<string>;
  listLoopDefinitions(workstreamId: string): Promise<LoopDefinitionCatalog>;
  saveWorkstreamLoop(workstreamId: string, input: LoopSpecDraft): Promise<LoopSpec>;
  setWorkstreamLoopEnabled(loopSpecId: string, enabled: boolean): Promise<void>;
  listWorkstreamLoopSummaries(): Promise<LoopSummary[]>;
  runWorkstreamLoopNow(workstreamId: string): Promise<LoopRun>;
  runLoopDefinitionNow(workstreamId: string, definitionPath: string): Promise<LoopRun>;
  decideLoopHumanApproval(
    runId: string,
    decision: "approve" | "revise" | "reject",
    feedback?: string,
  ): Promise<LoopRun>;
  resumeWorkstreamLoop(runId: string): Promise<LoopRun>;
  controlWorkstreamLoop(
    runId: string,
    action: "pause" | "stop" | "kill",
  ): Promise<void>;
  // Scrollback
  saveScrollback(tileId: string, data: string): Promise<void>;
  loadScrollback(tileId: string): Promise<string | null>;
  // Session poller
  watchSession(tileId: string, sessionName: string): Promise<void>;
  unwatchSession(tileId: string): Promise<void>;
  // File search
  searchFiles(directory: string, query: string): Promise<string[]>;
  searchInFiles(directory: string, query: string, limit?: number, options?: ContentSearchOptions): Promise<FileSearchMatch[]>;
  /** Bump the global search epoch so any in-flight search bails out on its next iteration. */
  cancelSearches(): Promise<void>;
  // Git diff
  gitDiffFiles(directory: string, mode: string, baseRef?: string | null): Promise<string[]>;
  gitDiffFile(directory: string, filePath: string, mode: string, baseRef?: string | null): Promise<string>;
  gitDiffFilesWithStatus(directory: string, mode: string, baseRef?: string | null): Promise<Array<{ path: string; status: "A" | "M" | "D" | "R" }>>;
  gitDiffFileSides(directory: string, filePath: string, mode: string, baseRef?: string | null): Promise<{ before: string; after: string }>;
  // Phone companion sessions (ADR 033)
  /** Records that the phone started this Copilot tile; a second record is ignored. */
  companionRecordSession(session: Omit<CompanionStoredSession, "messages" | "canSend">): Promise<void>;
  /**
   * Makes a tile the phone messaged a phone session; a revoked one starts afresh.
   * Refuses, atomically, unless the tile is still linked to `expectedSessionId`.
   */
  companionClaimSession(session: Omit<CompanionStoredSession, "messages" | "canSend">, expectedSessionId: string): Promise<void>;
  /** Records what the phone sent to a phone session, for its thread. */
  companionAddPrompt(tileId: string, id: string, text: string, at: number): Promise<void>;
  /**
   * Stops a tile messaging the phone (it now runs another session); keeps its
   * history and bars the tile's running process. With `requestId`, only the
   * thread that request claimed is revoked (a resume rolling back).
   */
  companionRevokeSession(tileId: string, requestId?: string): Promise<void>;
  /**
   * Removes the `inuse.<pid>` lock files a dead Copilot CLI left in a session's
   * folder, so resuming it doesn't stop to ask about "another CLI". Returns how many.
   */
  clearStaleSessionLocks(sessionId: string): Promise<number>;
  /** Forgets a phone session whose launch was refused. */
  companionDeleteSession(tileId: string): Promise<void>;
  /** Every phone session with its messages, newest session first. */
  companionListSessions(): Promise<CompanionStoredSession[]>;
  /** Drops sessions with no activity for `retentionMs`; returns how many. */
  companionPruneSessions(now: number, retentionMs: number): Promise<number>;
  // Periodic Copilot sessions (ADR 044)
  /** How many turns the session's events file has started and ended, and whether the latest is open. */
  sessionTurnState(sessionId: string): Promise<{ starts: number; ends: number; open: boolean }>;
  /**
   * What switching a session between a session tile and Pair Pilot needs
   * (ADR 053): whether a turn is in flight, the live processes still holding
   * it (stale locks are cleared first), and the model it last ran with.
   */
  sessionHandoffState(sessionId: string): Promise<{ open: boolean; owners: number[]; model: string | null }>;
  /** Switches a Copilot session tile to a Pair Pilot tile or back, in place (ADR 053). */
  switchTileType(tileId: string, tileType: "pair_pilot" | "copilot_session", configJson: string): Promise<void>;
  /** Links a tile to another session: config, thread revocation and barring the old processes, atomically. */
  relinkTileSession(tileId: string, configJson: string, title?: string): Promise<void>;
  listSchedules(): Promise<PeriodicSchedule[]>;
  /** Refuses a second schedule on a tile, a tile that isn't a Periodic session, and runs under 5 minutes apart. */
  createSchedule(input: NewPeriodicSchedule): Promise<PeriodicSchedule>;
  /**
   * With `expectedRevision`, refuses ("changed") unless the stored row is still that revision.
   * With `alert`, stores it as the schedule tile's Inbox entry in the same transaction (an auto-pause).
   */
  updateSchedule(id: string, patch: PeriodicSchedulePatch, expectedRevision?: number, alert?: { title: string; body: string }): Promise<PeriodicSchedule>;
  /** Removes the schedule and its Periodic session tile. */
  deleteSchedule(id: string): Promise<void>;
  // Headless periodic runs (ADR 046)
  /**
   * Starts one non-interactive Copilot call on the tile's session. Refused
   * while a run is going in the tile, or a tile is open interactively on the
   * session. Resolves to the run, `running`; `periodic-run` events follow it.
   */
  startPeriodicRun(input: StartPeriodicRun): Promise<PeriodicRun>;
  /** A tile's runs, newest first (the newest 50). */
  listPeriodicRuns(tileId: string): Promise<PeriodicRun[]>;
  getPeriodicRun(id: string): Promise<PeriodicRun | null>;
  /** Records a slot, Run now or reply skipped because a run was going. */
  recordPeriodicSkip(tileId: string, kind: PeriodicRunKind, prompt: string, at: number): Promise<PeriodicRun>;
  /**
   * Posts to a tile's phone thread as the app (a periodic run's prompt or
   * answer), opening the thread, named after the tile, if it has none.
   */
  companionPostAppMessage(tileId: string, workstreamId: string, kind: "prompt" | "result", text: string, at: number): Promise<void>;
  /** An Inbox entry the app raises itself about a tile (not rate limited). */
  postAppInboxMessage(workstreamId: string, tileId: string, level: string, title: string, body: string): Promise<void>;
  // Feature runs (ADR 049)
  /** Starts a run; a new-worktree run gets its branch, worktree and child workstream first. */
  startFeatureRun(originWorkstreamId: string, planTileId: string | null, config: FeatureRunConfig): Promise<FeatureRun>;
  /** Runs started from a workstream (every run without one), newest first. */
  listFeatureRuns(originWorkstreamId?: string | null): Promise<FeatureRun[]>;
  getFeatureRun(id: string): Promise<FeatureRunDetail>;
  /**
   * Gate actions name the gate they were made for (`engine.gate.id`): refused
   * without one, or when another gate is open now (a stale screen or a
   * delayed reply). Approves the gate the run waits at (grill, acceptance,
   * plan, before ship).
   */
  featureRunApprove(id: string, gateId: string): Promise<FeatureRun>;
  /** Re-runs the gated stage with the text, then returns to the gate. */
  featureRunRequestChanges(id: string, text: string, gateId: string): Promise<FeatureRun>;
  /** Answers a NEEDS INPUT question; the session resumes with it. */
  featureRunAnswer(id: string, text: string, gateId: string): Promise<FeatureRun>;
  /** Stops the run, whatever it is doing (run-level); its worktree and branch are kept. */
  featureRunStop(id: string): Promise<FeatureRun>;
  featureRunRetryStage(id: string, gateId: string): Promise<FeatureRun>;
  featureRunResume(id: string, text: string, gateId: string): Promise<FeatureRun>;
  /** Changes what hasn't started yet; each change is logged. */
  featureRunUpdateConfig(id: string, config: FeatureRunConfig): Promise<FeatureRun>;
  /**
   * Kills the running stage's process group; the run stops at a failure gate.
   * Names the turn (`engine.execution`): refused once that turn ended.
   */
  featureRunKillStage(id: string, execution: number): Promise<FeatureRun>;
  /** A phone reply to a run's notification: an answer, "approve" or "stop"; refused without the gate it answers. */
  featureRunPhoneReply(id: string, text: string, gateId: string | null): Promise<FeatureRun>;
  featureRunWorkspace(workstreamId: string): Promise<FeatureRunWorkspace>;
  /** Pipelines and their templates (ADR 064). */
  pipelines(): PipelinesPort;
  /**
   * Records a mode switch once the session was handed over (ADR 064): pauses
   * a pipeline run (refused mid-step), changes the main tile in place, and
   * lets a paused run go on when entering Pipeline.
   */
  setWorkstreamMode(workstreamId: string, tileId: string, mode: WorkstreamMode, configJson: string): Promise<void>;
  /** The saved reading order for a diff and its freshness, or null (ADR 032). */
  getDiffOrder(workstreamId: string, directory: string, mode: string, baseRef?: string | null): Promise<DiffOrderView | null>;
  /** Pair Pilot's engine, files and commands (ADR 051): native, or the fake pair agent in memory. */
  pairPilot(): PairPilotPort;
  /** Pair Pilot's native voice (ADR 054): macOS's AVSpeechSynthesizer; null where it does not exist. */
  nativeSpeech?(): NativeSpeechPort | null;
  /** Pair Pilot's design boards (ADR 062): the app database per workspace folder, or the in-memory stub. */
  pairBoards?(): PairBoardsPort;
  // Diagram tile boards (ADR 043)
  diagramListBoards(tileId: string): Promise<DiagramBoard[]>;
  diagramCreateBoard(tileId: string, name: string): Promise<DiagramBoard>;
  diagramRenameBoard(id: string, name: string): Promise<void>;
  diagramDeleteBoard(id: string): Promise<void>;
  diagramSaveScene(id: string, sceneJson: string): Promise<void>;
  /** Agent additions still waiting for this board (and failed ones, with their error). */
  diagramAdditions(boardId: string): Promise<DiagramAddition[]>;
  /** Marks an addition drawn (`error` null: it is removed) or failed. */
  diagramResolveAddition(id: string, error: string | null): Promise<void>;
  /**
   * Prompt image's Generate (ADR 048): queues a generation and starts its
   * headless Copilot run at once. Refused when the tile already runs three.
   */
  diagramPromptImage(boardId: string, prompt: string, shape: PromptImageShape, reference: { elementId: string; dataURL: string } | null, quality?: PromptImageQuality): Promise<DiagramAddition>;
  /** Starts an agent's queued generation, or retries a failed one, on a new session. */
  diagramImageStart(id: string): Promise<DiagramAddition>;
  /** Cancels a generation: its run is killed by PID and nothing is inserted. */
  diagramImageCancel(id: string): Promise<void>;
  // Git log & branch
  gitLog(directory: string, limit?: number): Promise<Array<{ hash: string; short_hash: string; message: string; author: string; date: string }>>;
  /**
   * Commits that may name a plan's todos, with whole messages (`body`):
   * every commit of `range` (a run's `base..HEAD`), or with no range those
   * whose message contains one of `ids`. The caller matches whole ids.
   */
  gitTodoCommits(directory: string, range: string | null, ids: string[]): Promise<TodoCommit[]>;
  gitShowCommit(directory: string, hash: string): Promise<string>;
  gitCurrentBranch(directory: string): Promise<string>;
  gitListBranches(directory: string): Promise<string[]>;
  /** Returns ahead/behind counts vs origin/<currentBranch> + remote head short hash. */
  gitBranchTrackingInfo(directory: string): Promise<{ ahead: number; behind: number; remoteHeadShort: string }>;
  // Copilot config discovery
  discoverCopilotConfig(workstreamDir?: string): Promise<CopilotConfigItem[]>;
  // Plan / todo introspection of a Copilot session's session.db
  listSessionPlans(sessionId: string): Promise<SessionPlanEntry[]>;
  getCurrentSessionPlan(sessionId: string): Promise<string | null>;
  listSessionTodoDeps(sessionId: string): Promise<SessionTodoDep[]>;
  listSessionTodos(sessionId: string): Promise<SessionTodo[]>;
  /** The session's adversarial-review findings (`plan_review_findings`); empty without the table. */
  listSessionReviewFindings(sessionId: string): Promise<SessionReviewFinding[]>;
  /**
   * A plan's acceptance tests, as `after-grill` records them.
   *
   * Empty for a feature planned before acceptance tests existed — the tile
   * hides the tab rather than showing an empty one.
   */
  listSessionAcceptanceTests(sessionId: string, planId: string): Promise<AcceptanceTest[]>;
  /**
   * Records a run outcome. Writes status, timestamp and notes only — a test's
   * prose belongs to the user.
   */
  setSessionAcceptanceStatus(
    sessionId: string,
    testId: string,
    status: AcceptanceStatus,
    notes?: string | null,
  ): Promise<void>;
  /**
   * Per-feature summary for the redesigned Plan tile. Joins
   * `<session>/files/features/<name>/` folder state with the session
   * SQLite `plans` + `todos` tables to produce one row per feature
   * (whichever side surfaces it). See [ADR forthcoming] and
   * `docs/features-detailed.md`.
   */
  listSessionFeatures(sessionId: string): Promise<SessionFeaturesPayload>;
  /** Mark a feature plan completed (flips plans.status, clears the
   *  active-plan pointer, rewrites plan.md front-matter). Mirrors the
   *  complete-feature-plan skill. */
  completeSessionPlan(sessionId: string, planId: string): Promise<void>;
  /**
   * Subscribe the backend to fs-changes under
   * `<session>/files/features/` AND to mtime advances on the session
   * SQLite file. Coalesced into a single `session-features-changed`
   * Tauri event with `{ sessionId }` payload. Idempotent: calling
   * twice for the same sessionId is a no-op. Memory backend is a no-op.
   */
  watchSessionFeatures(sessionId: string): Promise<void>;
  unwatchSessionFeatures(sessionId: string): Promise<void>;
  // Session.db-backed inline file comments (unify-commenting). Stored in the
  // bound Copilot session's session.db with the reviewer↔agent reply model.
  // `file` is repo-relative. Requires a linked session (throws otherwise).
  listSessionFileComments(workstreamId: string, file: string): Promise<SessionFileComment[]>;
  /**
   * Every comment in the workstream, across all files — backs the Repo
   * Explorer Comments tab, which must discover *which* files have comments.
   * Ordered by file, anchor line, then chronologically. Includes replies so
   * threads can be grouped client-side. Requires a linked session (throws).
   */
  listAllSessionFileComments(workstreamId: string): Promise<SessionFileComment[]>;
  addSessionFileComment(
    workstreamId: string,
    file: string,
    anchorLineStart: number,
    anchorLineEnd: number,
    anchorText: string | null,
    body: string,
  ): Promise<SessionFileComment>;
  replySessionFileComment(
    workstreamId: string,
    parentId: string,
    body: string,
  ): Promise<SessionFileComment>;
  updateSessionFileComment(
    workstreamId: string,
    id: string,
    body: string,
  ): Promise<SessionFileComment>;
  setSessionFileCommentStatus(
    workstreamId: string,
    id: string,
    status: string,
  ): Promise<SessionFileComment>;
  deleteSessionFileComment(workstreamId: string, id: string): Promise<void>;
  /**
   * Delete a whole thread regardless of author, for cleaning up a comment
   * whose anchor file no longer exists. `deleteSessionFileComment` stays
   * author-gated: that protects a live conversation, whereas an unreachable
   * thread has no conversation left to protect.
   */
  deleteSessionFileCommentThread(workstreamId: string, id: string): Promise<void>;
  // Code Review (ADR 014) — diff-first, session-DB backed, MCP-free
  resolveWorkstreamSession(workstreamId: string): Promise<string | null>;
  codeReviewDiffFiles(directory: string, diffSource: string, baseRef?: string | null): Promise<ChangedFile[]>;
  codeReviewDiffFileSides(directory: string, filePath: string, diffSource: string, baseRef?: string | null): Promise<DiffSides>;
  createReview(workstreamId: string, diffSource: string, baseRef?: string | null, title?: string | null): Promise<Review>;
  getActiveReview(workstreamId: string): Promise<Review | null>;
  listReviews(workstreamId: string): Promise<Review[]>;
  addReviewComment(
    workstreamId: string,
    reviewId: string,
    file: string,
    line: number,
    side: string,
    code: string | null,
    hunkHeader: string | null,
    body: string,
  ): Promise<ReviewComment>;
  listReviewComments(workstreamId: string, reviewId: string): Promise<ReviewComment[]>;
  setReviewCommentStatus(workstreamId: string, commentId: string, status: string): Promise<void>;
  completeCodeReview(workstreamId: string, reviewId: string): Promise<void>;

  // ── Code walkthrough traces ──────────────────────────────────────────
  /** Recorded traces, newest first. Scoped to a workstream when given. */
  listCodeTraces(workstreamId?: string | null): Promise<CodeTrace[]>;
  /** A single trace index row, or null when the id is unknown. */
  getCodeTrace(id: string): Promise<CodeTrace | null>;
  /** Remove an index row. Removing an unknown id is not an error. */
  deleteCodeTrace(id: string): Promise<void>;
  /**
   * Adopt a trace file written by `scripts/trace-record.mjs`. The backend
   * reads the file to derive the indexed fields, so the index cannot drift
   * from the file it points at.
   */
  indexCodeTrace(tracePath: string, workstreamId?: string | null): Promise<CodeTrace>;
  /**
   * Read and validate the trace file itself. Separate from the index because
   * replay needs the steps, while listing only needs the metadata.
   */
  readCodeTraceFile(tracePath: string): Promise<TraceFile>;
  /**
   * How far a trace has drifted from the working tree. Replay is never
   * blocked on this — the UI warns and offers a re-record.
   */
  traceStaleness(repoDir: string, recordedSha: string): Promise<TraceStaleness>;
  /**
   * Fully-qualified test names for the entry-point picker.
   *
   * `package` maps to Cargo's `-p` and is the performance lever for large
   * workspaces: only that package's test targets are built. `filter` is passed
   * to libtest's `--list` command and narrows the returned names, but cannot
   * reduce compilation work.
   */
  listRustTests(
    manifestDir: string,
    query?: { package?: string; filter?: string },
  ): Promise<string[]>;
  /**
   * Record a trace for `testName` and return the written file's path.
   *
   * Long-running (it drives a debugger step by step), so callers should show
   * progress rather than blocking. Emits `trace-record-progress` events.
   */
  recordCodeTrace(
    testName: string,
    manifestDir: string,
    repoRoot: string,
    /** Copilot session that owns the trace; scopes where it is written. */
    sessionId?: string | null,
    maxSteps?: number,
    packageName?: string | null,
  ): Promise<string>;

  // ── Project tracking ──────────────────────────────────────────────────
  // Tasks are global, not workstream-scoped: a task may have no workstream,
  // and a workstream may have no task. See ADR on project tracking.

  /** Every task, with its subtasks and resolved label ids attached. */
  listTasks(): Promise<Task[]>;
  createTask(
    title: string,
    opts?: { status?: TaskStatus; workstreamId?: string | null; labelNames?: string[] },
  ): Promise<Task>;
  updateTask(id: string, updates: TaskUpdate): Promise<void>;
  deleteTask(id: string): Promise<void>;

  listLabels(): Promise<Label[]>;
  /**
   * Replace a task's labels, resolving names case-insensitively so that
   * `ai crew` reuses `AI Crew` instead of forking it. Returns the full label
   * set afterwards so callers can refresh without a second round trip.
   */
  setTaskLabels(taskId: string, labelNames: string[]): Promise<Label[]>;

  createSubtask(taskId: string, title: string): Promise<Subtask>;
  updateSubtask(id: string, updates: { title?: string; status?: TaskStatus }): Promise<void>;
  deleteSubtask(id: string): Promise<void>;

  /** Chronological. Omit `taskId` for every event across all tasks. */
  listTaskEvents(taskId?: string): Promise<TaskEvent[]>;
  addTaskEvent(
    taskId: string,
    kind: TaskEventKind,
    text: string,
    source?: TaskEventSource,
  ): Promise<TaskEvent>;
  /**
   * Delete an event. There is deliberately **no** `updateTaskEvent`: an event
   * may be removed (it never happened) but its text can never be rewritten,
   * so the log can never quietly disagree with the exported archive.
   */
  deleteTaskEvent(id: string): Promise<void>;

  /**
   * Write a rendered devlog page into `directory`, optionally committing and
   * pushing. Rendering happens in TypeScript; this only persists the result.
   *
   * Never overwrites a file it did not generate -- see `DevlogExportResult`
   * `wroteAlongside`.
   */
  exportDevlogDay(
    directory: string,
    date: string,
    content: string,
    opts?: { commit?: boolean; push?: boolean },
  ): Promise<DevlogExportResult>;
}

export interface DevlogExportResult {
  path: string;
  /** True when the intended day file was not ours and was left untouched. */
  wroteAlongside: boolean;
  warning: string;
  commit: string;
  pushed: boolean;
}

export type TraceStaleness = "fresh" | "head_moved" | "tree_dirty" | "unknown";

/**
 * Index row for a recorded code walkthrough.
 *
 * The JSON file at `trace_path` is the source of truth; this is only enough
 * metadata to list and pick traces without parsing every file.
 */
export interface CodeTrace {
  id: string;
  workstream_id: string | null;
  test_name: string;
  trace_path: string;
  commit_sha: string;
  step_count: number;
  /** True when recording stopped at the step cap rather than at test exit. */
  truncated: boolean;
  recorded_at: string;
}

export interface SessionPlanEntry {
  id: string;
  title: string | null;
  status: string;
  created_at: string;
  superseded_at: string | null;
  plan_md_snapshot: string | null;
}

export interface SessionTodoDep {
  todo_id: string;
  depends_on: string;
}

/**
 * `not_run` | `pass` | `pass_unverified` | `fail` | `blocked`.
 *
 * `pass_unverified` is a pass an agent reached by judging a screenshot rather
 * than by a mechanical signal. It is kept distinct from `pass` on purpose: it is
 * the one outcome that could let a validation loop declare itself finished on a
 * guess, so a human promotes it rather than the agent.
 */
export type AcceptanceStatus = "not_run" | "pass" | "pass_unverified" | "fail" | "blocked";

export interface AcceptanceTest {
  id: string;
  plan_id: string;
  /** `AT-3`, as written in `acceptance.md`. */
  at_id: string;
  title: string;
  /** What it validates, e.g. `US-4, Round-2 B3`. */
  validates: string | null;
  /** `agent` | `agent-partial` | `human-only`. */
  automation: string | null;
  status: AcceptanceStatus;
  last_run_at: string | null;
  evidence: string | null;
  notes: string | null;
}

/** A row of a session's `plan_review_findings` (adversarial-review skill). */
export interface SessionReviewFinding {
  id: string;
  plan_id: string;
  severity: string | null;
  file: string | null;
  line: number | null;
  body: string;
  status: string;
  todo_id: string | null;
}

export interface SessionTodo {
  id: string;
  title: string;
  description: string | null;
  status: string;
  plan_id: string | null;
}

/**
 * One feature in the linked Copilot session. Produced by joining
 * folder state (`<session>/files/features/<name>/`) with the session
 * SQLite `plans` + `todos` tables. `derivedStatus` reconciles the two.
 *
 * - `drafting`  — folder exists, no `plans` row yet (grill-me phase).
 * - `active`/`completed`/`archived` — folder + plan row, mirrors
 *   `plans.status`.
 * - `orphan`    — `plans` row exists but the folder is missing on
 *   disk (rare; usually means the user deleted the folder).
 */
export type FeatureDerivedStatus =
  | "drafting"
  | "active"
  | "completed"
  | "archived"
  | "orphan";

export interface FeatureSummary {
  /** Folder name under `<session>/files/features/`. Doubles as display name. */
  name: string;
  /** True when `<feature>/grill-me.md` exists on disk. */
  hasGrillMe: boolean;
  /** True when `<feature>/plan.md` exists on disk. */
  hasPlan: boolean;
  /** Absolute path to `grill-me.md`, or null when absent. */
  grillMePath: string | null;
  /** Absolute path to `plan.md`, or null when absent. */
  planPath: string | null;
  /** Absolute path to `acceptance.md`, found on its own (a run may skip the grill). */
  acceptancePath?: string | null;
  /** From `plans.id`. Null when the folder is in drafting state. */
  planId: string | null;
  /** From `plans.title`. Null when no `plans` row exists. */
  planTitle: string | null;
  /** From `plans.status`. Null when no `plans` row exists. */
  planStatus: "active" | "completed" | "archived" | null;
  /** From `plans.created_at`, ISO-8601. Null when no `plans` row. */
  planCreatedAt: string | null;
  /** Reconciles folder + plan state into a single status. */
  derivedStatus: FeatureDerivedStatus;
  /** Total todos for this plan, 0 when no plan exists. */
  todosTotal: number;
  /** Todos with `status='done'`. */
  todosDone: number;
  /** Todos with `status='in_progress'`. */
  todosInProgress: number;
  /** Todos with `status='blocked'`. */
  todosBlocked: number;
  /**
   * Most recent mtime across {plan.md, grill-me.md, latest todos
   * updated_at for this plan_id}. ISO-8601. Used as the default sort
   * key. Falls back to plans.created_at, then "" (sorts last) when
   * nothing is available.
   */
  lastTouchedAt: string;
}

export interface SessionFeaturesPayload {
  /**
   * Features in the linked session. Order is insertion-order from the
   * backend; the frontend re-sorts. Empty array when the session has
   * no `files/features/` directory and no `plans` rows.
   */
  features: FeatureSummary[];
  /**
   * Value of `session_state.current_plan_id` in the session SQLite,
   * or null when unset. May not match any feature in `features` —
   * the user can have legacy non-feature plans active.
   */
  currentPlanId: string | null;
}

/** Pipelines (ADR 064): templates, a workstream's settings and schedule, and its runs. */
export interface PipelinesPort {
  /** Built-ins, then the files in ~/.workstreams/pipelines/, each valid or with its errors. */
  templates(): Promise<TemplateEntry[]>;
  /** Save as template: writes `<id>.yaml`; refuses a built-in's id or an existing file. Returns its path. */
  saveTemplate(template: PipelineTemplate): Promise<string>;
  settings(workstreamId: string): Promise<PipelineSettings | null>;
  setSettings(workstreamId: string, config: PipelineConfig): Promise<void>;
  /** Files the template's steps produce that the workstream's session already has, by step. */
  existingFiles(workstreamId: string, config: PipelineConfig): Promise<Record<string, string[]>>;
  /** Starts a run on the workstream's session, from `startAt` (earlier steps skipped). */
  start(workstreamId: string, config: PipelineConfig, startAt?: string | null): Promise<PipelineRun>;
  /** Runs, newest first; only the workstream's when given. */
  runs(workstreamId?: string | null): Promise<PipelineRun[]>;
  run(id: string): Promise<PipelineRunDetail>;
  /** Gate actions name the gate they were made for (`engine.gate.id`). */
  approve(id: string, gateId: string): Promise<PipelineRun>;
  requestChanges(id: string, text: string, gateId: string): Promise<PipelineRun>;
  answer(id: string, text: string, gateId: string): Promise<PipelineRun>;
  retry(id: string, gateId: string): Promise<PipelineRun>;
  resume(id: string, text: string, gateId: string): Promise<PipelineRun>;
  stop(id: string): Promise<PipelineRun>;
  /** Goes on with a paused run (paused because its session was open elsewhere). */
  continueRun(id: string): Promise<PipelineRun>;
  updateConfig(id: string, config: PipelineConfig): Promise<PipelineRun>;
  /** Kills the running step (named by `engine.execution`); the run stops at a failure gate. */
  killStep(id: string, execution: number): Promise<PipelineRun>;
  /** Sets (or clears, with null) the schedule; at least every 5 minutes. */
  setSchedule(workstreamId: string, frequency: ScheduleFrequency | null): Promise<PipelineSettings>;
  pauseSchedule(workstreamId: string, paused: boolean): Promise<void>;
  /** Starts the saved pipeline now. */
  runNow(workstreamId: string): Promise<PipelineRun>;
  /** A reply in the workstream's phone thread: "run now", or an answer / "approve" / "stop" for its run's gate. */
  phoneReply(workstreamId: string, text: string, gateId: string | null): Promise<PipelineRun>;
}
