import { TauriNativeSpeech, isMacPlatform } from "./tauri-native-speech";
import type { NativeSpeechPort } from "../domain/pair-pilot/native-speech";
import type { DiffOrderView } from "../domain/diff-reading-order";
import { bumpTileGeneration } from "../domain/tile-activity";
import type { PeriodicRun, PeriodicRunKind, PeriodicSchedule } from "../domain/periodic-schedules";
import type { DiagramAddition, DiagramBoard, PromptImageQuality, PromptImageShape } from "../diagram/types";
import { invoke } from "@tauri-apps/api/core";
import { TauriPairPilot } from "./tauri-pair-pilot";
import { TauriPairBoards } from "./tauri-pair-boards";
import type { PairBoardsPort, PairPilotPort } from "../domain/pair-pilot/types";
import type { WorkLane } from "../domain/work-lanes";
import type { FeatureRun, FeatureRunDetail, FeatureRunWorkspace } from "../domain/feature-run-engine";
import type { FeatureRunConfig } from "../domain/feature-runs";
import type { PrInboxSnapshot, PrWatchMode, PrInboxMute } from "../domain/pr-inbox";
import type { BranchScope, PipelineMode, PipelineStatus } from "../domain/pipeline-inbox";
import type { SyncCheck, SyncEvent, SyncMonitorState, SyncProblem, SyncThresholds } from "../domain/sync-monitor";
import type { InboxMuteState } from "../domain/inbox-mute";
import type { TriageOpened, TriageSetting } from "../domain/pipeline-triage";
import type { Change, KtloFeature, OrphanHidden, OrphanReport, PlanningConnection, PlanningData, PlanningState, PublishResult } from "../domain/planning";
import type { Project, Workstream, Tile, TileType, WorkstreamLayout, CopilotConfigItem } from "../domain/types";
import type { SessionFileComment } from "../domain/file-comments";
import type { Review, ReviewComment, ChangedFile, DiffSides } from "../domain/code-review";
import { parseTraceFile, type TraceFile } from "../domain/trace-format";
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
import type { TaskStatus } from "../domain/task-status";
import type {
  LoopRun,
  LoopRunSummary,
  LoopDefinitionCatalog,
  LoopSpec,
  LoopSpecDraft,
  LoopSummary,
  PersistedLoopSnapshot,
} from "../domain/loop";
import {
  decodeLoopRun,
  decodeLoopRunSummaries,
  decodeLoopSnapshot,
  decodeLoopSpec,
  decodeLoopSummaries,
  encodeLoopSpecDraft,
  type LoopRunSummaryWire,
  type LoopRunWire,
  type LoopSnapshotWire,
  type LoopSpecWire,
  type LoopSummaryWire,
} from "./loop-wire";

export class TauriBackend implements Backend {
  async getPrInbox(): Promise<PrInboxSnapshot> {
    return invoke<PrInboxSnapshot>("get_pr_inbox");
  }

  async configurePrInbox(projectId: string, mode: PrWatchMode): Promise<void> {
    await invoke("configure_pr_inbox", { projectId, mode });
  }

  async setPrInboxRead(id: string, isRead: boolean): Promise<void> {
    await invoke("set_pr_inbox_read", { id, isRead });
  }

  async addPipelineWatch(url: string, mode?: PipelineMode): Promise<PipelineStatus> {
    return invoke<PipelineStatus>("add_pipeline_watch", { url, mode: mode ?? null });
  }

  async planningState(): Promise<PlanningState> {
    return invoke<PlanningState>("planning_state");
  }

  async planningConnect(url: string): Promise<PlanningConnection> {
    return invoke<PlanningConnection>("planning_connect", { url });
  }

  async planningFetch(): Promise<PlanningData> {
    return invoke<PlanningData>("planning_fetch");
  }

  async planningSelectSprint(path: string): Promise<void> {
    await invoke("planning_select_sprint", { path });
  }

  async planningAddChange(change: Change): Promise<Change[]> {
    return invoke<Change[]>("planning_add_change", { change });
  }

  async planningSetDraft(draft: Change[], base?: Change[]): Promise<void> {
    await invoke("planning_set_draft", { draft, base: base ?? null });
  }

  async planningPublish(): Promise<PublishResult> {
    return invoke<PublishResult>("planning_publish");
  }

  async syncMonitorCheck(): Promise<SyncCheck | null> {
    return invoke<SyncCheck | null>("sync_monitor_check");
  }

  async syncMonitorState(): Promise<SyncMonitorState> {
    return invoke<SyncMonitorState>("sync_monitor_state");
  }

  async syncMonitorApply(problems: SyncProblem[], events: SyncEvent[], notify: SyncEvent[]): Promise<void> {
    await invoke("sync_monitor_apply", { problems, events, notify });
  }

  async syncMonitorSetKey(key: string): Promise<void> {
    await invoke("sync_monitor_set_key", { key });
  }

  async syncMonitorSetThresholds(thresholds: Partial<SyncThresholds>): Promise<void> {
    await invoke("sync_monitor_set_thresholds", { thresholds });
  }

  async syncMonitorMute(kind: string, hours: number): Promise<number> {
    return invoke<number>("sync_monitor_mute", { kind, hours });
  }

  async syncMonitorSetRead(id: string, isRead: boolean): Promise<void> {
    await invoke("sync_monitor_set_read", { id, isRead });
  }

  async planningKtlo(): Promise<KtloFeature | null> {
    return invoke<KtloFeature | null>("planning_ktlo");
  }

  async planningSetKtlo(link: string): Promise<KtloFeature> {
    return invoke<KtloFeature>("planning_set_ktlo", { link });
  }

  async planningOrphans(): Promise<OrphanReport> {
    return invoke<OrphanReport>("planning_orphans");
  }

  async planningSetOrphanDays(days: number): Promise<void> {
    await invoke("planning_set_orphan_days", { days });
  }

  async planningHideOrphan(kind: "pr" | "repo", id: string, label: string): Promise<OrphanHidden> {
    return invoke<OrphanHidden>("planning_hide_orphan", { kind, id, label });
  }

  async planningUnhideOrphan(kind: "pr" | "repo", id: string): Promise<OrphanHidden> {
    return invoke<OrphanHidden>("planning_unhide_orphan", { kind, id });
  }

  async setPipelineWatchMode(id: string, mode: PipelineMode, schedule?: string | null): Promise<void> {
    await invoke("set_pipeline_watch_mode", { id, mode, schedule: schedule ?? null });
  }

  async setPipelineWatchBranches(id: string, branches: BranchScope): Promise<void> {
    await invoke("set_pipeline_watch_branches", { id, branches });
  }

  async setInboxMute(muted: boolean, until?: string | null): Promise<InboxMuteState> {
    return invoke<InboxMuteState>("set_inbox_mute", { muted, until: until ?? null });
  }

  async setPipelineReportSchedule(id: string, schedule: string): Promise<void> {
    await invoke("set_pipeline_report_schedule", { id, schedule });
  }

  async setPipelineTriage(id: string, value: TriageSetting): Promise<void> {
    await invoke("set_pipeline_triage", { id, value });
  }

  async setPipelineTriageCap(value: number): Promise<number> {
    return invoke<number>("set_pipeline_triage_cap", { value });
  }

  async triagePipelineNow(source: string): Promise<string> {
    return invoke<string>("triage_pipeline_now", { source });
  }

  async openTriageWorkstream(id: string): Promise<TriageOpened> {
    return invoke<TriageOpened>("open_triage_workstream", { id });
  }

  async setPipelineWatchRepo(id: string, repo: string): Promise<void> {
    await invoke("set_pipeline_watch_repo", { id, repo });
  }

  async removePipelineWatch(id: string): Promise<void> {
    await invoke("remove_pipeline_watch", { id });
  }

  async mutePrInboxEvent(id: string): Promise<PrInboxMute> {
    return invoke<PrInboxMute>("mute_pr_inbox_event", { id });
  }

  async resetPrInboxMutes(): Promise<number> {
    return invoke<number>("reset_pr_inbox_mutes");
  }

  async listProjects(): Promise<Project[]> {
    return invoke<Project[]>("list_projects");
  }

  async createProject(name: string, directory: string, color?: string): Promise<Project> {
    return invoke<Project>("create_project", { name, directory, color });
  }

  async updateProject(id: string, updates: Partial<Project>): Promise<void> {
    // Tauri maps camelCase JS keys → snake_case Rust params, so the Project
    // type's snake_case fields must be translated explicitly. `name`/`color`
    // are single words (no case difference); `copilot_command` must be sent as
    // `copilotCommand` to reach the Rust param. Other Project fields (e.g.
    // git_remote) are intentionally not writable via update_project.
    const args: Record<string, unknown> = { id };
    if (updates.name !== undefined) args.name = updates.name;
    if (updates.color !== undefined) args.color = updates.color;
    if (updates.copilot_command !== undefined) args.copilotCommand = updates.copilot_command;
    if (updates.archived !== undefined) args.archived = updates.archived;
    await invoke("update_project", args);
  }

  async deleteProject(id: string): Promise<void> {
    await invoke("delete_project", { id });
  }

  async listWorkstreams(): Promise<Workstream[]> {
    return invoke<Workstream[]>("list_workstreams");
  }

  async listWorkLanes(): Promise<WorkLane[]> {
    return invoke<WorkLane[]>("list_work_lanes");
  }

  async createWorkLane(name: string): Promise<WorkLane> {
    return invoke<WorkLane>("create_work_lane", { name });
  }

  async renameWorkLane(id: string, name: string): Promise<void> {
    return invoke<void>("rename_work_lane", { id, name });
  }

  async deleteWorkLane(id: string): Promise<void> {
    return invoke<void>("delete_work_lane", { id });
  }

  async assignWorkstreamLane(workstreamId: string, laneId: string | null): Promise<void> {
    return invoke<void>("assign_workstream_lane", { workstreamId, laneId });
  }

  async createWorkstream(name: string, directory: string, opts?: { projectId?: string; workstreamType?: string; worktreeBranch?: string }): Promise<Workstream> {
    return invoke<Workstream>("create_workstream", {
      name,
      directory,
      projectId: opts?.projectId,
      workstreamType: opts?.workstreamType,
      worktreeBranch: opts?.worktreeBranch,
    });
  }

  async updateWorkstream(id: string, updates: Partial<Workstream>): Promise<void> {
    await invoke("update_workstream", { id, ...updates });
  }

  async setWorkstreamLoaded(id: string, loaded: boolean): Promise<void> {
    await invoke("set_workstream_loaded", { id, loaded });
  }

  async changeWorkstreamWorktree(
    wsId: string,
    mode: "switch_existing" | "create_new",
    opts: { directory?: string; branchName?: string; folderName?: string; pullBaseFirst?: boolean }
  ): Promise<{ workstream: Workstream; affectedTileIds: string[] }> {
    const raw = await invoke<{ workstream: Workstream; affected_tile_ids: string[] }>("change_workstream_worktree", {
      wsId,
      mode,
      directory: opts.directory ?? null,
      branchName: opts.branchName ?? null,
      folderName: opts.folderName ?? null,
      pullBaseFirst: opts.pullBaseFirst ?? null,
    });
    return { workstream: raw.workstream, affectedTileIds: raw.affected_tile_ids };
  }

  async deleteWorkstream(id: string): Promise<void> {
    await invoke("delete_workstream", { id });
  }

  async listTiles(workstreamId: string): Promise<Tile[]> {
    return invoke<Tile[]>("list_tiles", { workstreamId });
  }

  async createTile(workstreamId: string, tileType: TileType, title: string, configJson: string): Promise<Tile> {
    return invoke<Tile>("create_tile", { workstreamId, tileType, title, configJson });
  }

  async deleteTile(tileId: string): Promise<void> {
    await invoke("delete_tile", { tileId });
  }

  async updateTileConfig(id: string, configJson: string, title?: string): Promise<void> {
    await invoke("update_tile_config", { tileId: id, configJson, title });
  }

  async getLayout(workstreamId: string): Promise<WorkstreamLayout> {
    return invoke<WorkstreamLayout>("get_layout", { workstreamId });
  }

  async updateLayout(workstreamId: string, updates: Partial<WorkstreamLayout>): Promise<void> {
    await invoke("update_layout", {
      workstreamId,
      ...(updates.tile_order_json !== undefined ? { tileOrderJson: updates.tile_order_json } : {}),
      ...(updates.fullscreen_tile_id !== undefined ? { fullscreenTileId: updates.fullscreen_tile_id } : {}),
      ...(updates.focused_tile_id !== undefined ? { focusedTileId: updates.focused_tile_id } : {}),
      ...(updates.layout_mode !== undefined ? { layoutMode: updates.layout_mode } : {}),
    });
  }

  async readFile(path: string): Promise<string> {
    return invoke<string>("read_file", { path });
  }

  async listDirectory(path: string): Promise<Array<{ name: string; is_dir: boolean; modified_epoch: number; size: number }>> {
    return invoke<Array<{ name: string; is_dir: boolean; modified_epoch: number; size: number }>>("list_directory", { path });
  }

  async createFile(path: string): Promise<void> {
    await invoke("create_file", { path });
  }

  async createDirectory(path: string): Promise<void> {
    await invoke("create_directory", { path });
  }

  async detectGitInfo(directory: string): Promise<{ repo: string | null; branch: string | null }> {
    const [repo, branch] = await invoke<[string | null, string | null]>("detect_git_info", { directory });
    return { repo, branch };
  }

  async spawnTerminal(tileId: string, cwd: string, command?: string, args?: string[], rows?: number, cols?: number): Promise<void> {
    await invoke("spawn_terminal", {
      tileId,
      cwd,
      command: command ?? null,
      args: args ?? null,
      rows: rows ?? 30,
      cols: cols ?? 120,
    });
  }

  async spawnCopilotSession(tileId: string, cwd: string, resumeSessionId?: string | null, rows?: number, cols?: number, command?: string | null, initialPrompt?: string | null): Promise<number | null> {
    bumpTileGeneration(tileId);
    const pid = await invoke<number | null>("spawn_copilot_session", {
      tileId,
      cwd,
      resumeSessionId: resumeSessionId ?? null,
      rows: rows ?? 30,
      cols: cols ?? 120,
      command: command ?? null,
      initialPrompt: initialPrompt ?? null,
    });
    return pid ?? null;
  }

  async writeToTerminal(tileId: string, data: string): Promise<void> {
    await invoke("write_to_pty", { tileId, data });
  }

  async resizeTerminal(tileId: string, rows: number, cols: number): Promise<void> {
    await invoke("resize_pty", { tileId, rows, cols });
  }

  async closeTerminal(tileId: string): Promise<void> {
    bumpTileGeneration(tileId);
    await invoke("close_terminal", { tileId });
  }

  async getWorkstreamLoopSnapshot(
    workstreamId: string,
  ): Promise<PersistedLoopSnapshot> {
    const snapshot = await invoke<LoopSnapshotWire>(
      "get_workstream_loop_snapshot",
      { workstreamId },
    );
    return decodeLoopSnapshot(snapshot);
  }

  async getWorkstreamLoopProgressVersion(workstreamId: string): Promise<string> {
    return invoke<string>("get_workstream_loop_progress_version", {
      workstreamId,
    });
  }

  async listWorkstreamLoopRuns(
    workstreamId: string,
  ): Promise<LoopRunSummary[]> {
    const runs = await invoke<LoopRunSummaryWire[]>(
      "list_workstream_loop_runs",
      { workstreamId },
    );
    return decodeLoopRunSummaries(runs);
  }

  async getLoopRunSnapshot(runId: string): Promise<PersistedLoopSnapshot> {
    const snapshot = await invoke<LoopSnapshotWire>("get_loop_run_snapshot", {
      runId,
    });
    return decodeLoopSnapshot(snapshot);
  }

  async listLoopDefinitions(workstreamId: string): Promise<LoopDefinitionCatalog> {
    const catalog = await invoke<{
      definitions: Array<{
        id: string;
        name: string;
        description: string | null;
        tags: string[];
        path: string;
        hash: string;
        portable: boolean;
        objective: string;
        hasVerification: boolean;
        hasEvaluator: boolean;
        hasHumanApproval: boolean;
      }>;
      invalid: Array<{ path: string; error: string }>;
    }>("list_loop_definitions", { workstreamId });
    return {
      definitions: catalog.definitions.map((definition) => ({
        id: definition.id,
        name: definition.name,
        description: definition.description ?? undefined,
        tags: definition.tags,
        path: definition.path,
        hash: definition.hash,
        portable: definition.portable,
        objective: definition.objective,
        hasVerification: definition.hasVerification,
        hasEvaluator: definition.hasEvaluator,
        hasHumanApproval: definition.hasHumanApproval,
      })),
      invalid: catalog.invalid,
    };
  }

  async saveWorkstreamLoop(
    workstreamId: string,
    input: LoopSpecDraft,
  ): Promise<LoopSpec> {
    const spec = await invoke<LoopSpecWire>("save_workstream_loop", {
      workstreamId,
      input: encodeLoopSpecDraft(input),
    });
    return decodeLoopSpec(spec);
  }

  async setWorkstreamLoopEnabled(
    loopSpecId: string,
    enabled: boolean,
  ): Promise<void> {
    await invoke("set_workstream_loop_enabled", { loopSpecId, enabled });
  }

  async listWorkstreamLoopSummaries(): Promise<LoopSummary[]> {
    const summaries = await invoke<LoopSummaryWire[]>(
      "list_workstream_loop_summaries",
    );
    return decodeLoopSummaries(summaries);
  }

  async runWorkstreamLoopNow(workstreamId: string): Promise<LoopRun> {
    const run = await invoke<LoopRunWire>("run_workstream_loop_now", {
      workstreamId,
    });
    return decodeLoopRun(run);
  }

  async runLoopDefinitionNow(
    workstreamId: string,
    definitionPath: string,
  ): Promise<LoopRun> {
    const run = await invoke<LoopRunWire>("run_loop_definition_now", {
      workstreamId,
      definitionPath,
    });
    return decodeLoopRun(run);
  }

  async decideLoopHumanApproval(
    runId: string,
    decision: "approve" | "revise" | "reject",
    feedback?: string,
  ): Promise<LoopRun> {
    const run = await invoke<LoopRunWire>("decide_loop_human_approval", {
      runId,
      decision,
      feedback: feedback?.trim() || null,
    });
    return decodeLoopRun(run);
  }

  async resumeWorkstreamLoop(runId: string): Promise<LoopRun> {
    const run = await invoke<LoopRunWire>("resume_workstream_loop", { runId });
    return decodeLoopRun(run);
  }

  async controlWorkstreamLoop(
    runId: string,
    action: "pause" | "stop" | "kill",
  ): Promise<void> {
    await invoke("control_workstream_loop", { runId, action });
  }

  async saveScrollback(tileId: string, scrollback: string): Promise<void> {
    await invoke("save_scrollback", { tileId, scrollback });
  }

  async loadScrollback(tileId: string): Promise<string | null> {
    return invoke<string | null>("load_scrollback", { tileId });
  }

  async watchSession(tileId: string, sessionName: string): Promise<void> {
    await invoke("watch_session", { tileId, sessionName });
  }

  async unwatchSession(tileId: string): Promise<void> {
    await invoke("unwatch_session", { tileId });
  }

  async searchFiles(directory: string, query: string): Promise<string[]> {
    return invoke<string[]>("search_files", { directory, query });
  }

  async searchInFiles(directory: string, query: string, limit?: number, options?: import("./types").ContentSearchOptions): Promise<import("./types").FileSearchMatch[]> {
    return invoke<import("./types").FileSearchMatch[]>("search_in_files", { directory, query, limit, options });
  }

  async cancelSearches(): Promise<void> {
    await invoke("cancel_searches");
  }

  async gitDiffFiles(directory: string, mode: string, baseRef?: string | null): Promise<string[]> {
    return invoke<string[]>("git_diff_files", { directory, mode, baseRef: baseRef ?? null });
  }

  async gitDiffFile(directory: string, filePath: string, mode: string, baseRef?: string | null): Promise<string> {
    return invoke<string>("git_diff_file", { directory, filePath, mode, baseRef: baseRef ?? null });
  }

  async gitDiffFilesWithStatus(directory: string, mode: string, baseRef?: string | null): Promise<Array<{ path: string; status: "A" | "M" | "D" | "R" }>> {
    const raw = await invoke<Array<[string, string]>>("git_diff_files_with_status", { directory, mode, baseRef: baseRef ?? null });
    return raw.map(([path, status]) => ({
      path,
      status: (status === "A" || status === "D" || status === "R" ? status : "M") as "A" | "M" | "D" | "R",
    }));
  }

  async gitDiffFileSides(directory: string, filePath: string, mode: string, baseRef?: string | null): Promise<{ before: string; after: string }> {
    const [before, after] = await invoke<[string, string]>("git_diff_file_sides", { directory, filePath, mode, baseRef: baseRef ?? null });
    return { before, after };
  }

  async companionRecordSession(session: Omit<CompanionStoredSession, "messages" | "canSend">): Promise<void> {
    await invoke("companion_record_session", { ...session });
  }

  async companionClaimSession(session: Omit<CompanionStoredSession, "messages" | "canSend">, expectedSessionId: string): Promise<void> {
    await invoke("companion_claim_session", { ...session, expectedSessionId });
  }

  async companionAddPrompt(tileId: string, id: string, text: string, at: number): Promise<void> {
    await invoke("companion_add_prompt", { tileId, id, text, at });
  }

  async clearStaleSessionLocks(sessionId: string): Promise<number> {
    return invoke<number>("clear_stale_session_locks", { sessionId });
  }

  async companionRevokeSession(tileId: string, requestId?: string): Promise<void> {
    await invoke("companion_revoke_session", { tileId, requestId: requestId ?? null });
  }

  async companionDeleteSession(tileId: string): Promise<void> {
    await invoke("companion_delete_session", { tileId });
  }

  async companionListSessions(): Promise<CompanionStoredSession[]> {
    return invoke<CompanionStoredSession[]>("companion_list_sessions");
  }

  async companionPruneSessions(now: number, retentionMs: number): Promise<number> {
    return invoke<number>("companion_prune_sessions", { now, retentionMs });
  }

  async sessionTurnState(sessionId: string): Promise<{ starts: number; ends: number; open: boolean }> {
    return invoke<{ starts: number; ends: number; open: boolean }>("session_turn_state", { sessionId });
  }

  async sessionHandoffState(sessionId: string): Promise<{ open: boolean; owners: number[]; model: string | null }> {
    return invoke<{ open: boolean; owners: number[]; model: string | null }>("session_handoff_state", { sessionId });
  }

  async switchTileType(tileId: string, tileType: "pair_pilot" | "copilot_session", configJson: string): Promise<void> {
    await invoke("switch_tile_type", { tileId, tileType, configJson });
  }

  async relinkTileSession(tileId: string, configJson: string, title?: string): Promise<void> {
    await invoke("relink_tile_session", { tileId, configJson, title: title ?? null });
  }

  async listSchedules(): Promise<PeriodicSchedule[]> {
    return invoke<PeriodicSchedule[]>("schedule_list");
  }

  async createSchedule(input: NewPeriodicSchedule): Promise<PeriodicSchedule> {
    return invoke<PeriodicSchedule>("schedule_create", { ...input });
  }

  async updateSchedule(id: string, patch: PeriodicSchedulePatch, expectedRevision?: number, alert?: { title: string; body: string }): Promise<PeriodicSchedule> {
    return invoke<PeriodicSchedule>("schedule_update", { id, patch, expectedRevision: expectedRevision ?? null, alert: alert ?? null });
  }

  async deleteSchedule(id: string): Promise<void> {
    await invoke("schedule_delete", { id });
  }

  async startPeriodicRun(input: StartPeriodicRun): Promise<PeriodicRun> {
    return invoke<PeriodicRun>("periodic_run_start", { ...input });
  }

  async listPeriodicRuns(tileId: string): Promise<PeriodicRun[]> {
    return invoke<PeriodicRun[]>("periodic_run_list", { tileId });
  }

  async getPeriodicRun(id: string): Promise<PeriodicRun | null> {
    return invoke<PeriodicRun | null>("periodic_run_get", { id });
  }

  async recordPeriodicSkip(tileId: string, kind: PeriodicRunKind, prompt: string, at: number): Promise<PeriodicRun> {
    return invoke<PeriodicRun>("periodic_run_skip", { tileId, kind, prompt, at });
  }

  async companionPostAppMessage(tileId: string, workstreamId: string, kind: "prompt" | "result", text: string, at: number): Promise<void> {
    await invoke("companion_post_app_message", { tileId, workstreamId, kind, text, at });
  }

  async postAppInboxMessage(workstreamId: string, tileId: string, level: string, title: string, body: string): Promise<void> {
    await invoke("inbox_post_app_message", { workstreamId, tileId, level, title, body });
  }

  private pair: TauriPairPilot | null = null;

  pairPilot(): PairPilotPort {
    return (this.pair ??= new TauriPairPilot());
  }

  private speech: TauriNativeSpeech | null = null;
  private boards: TauriPairBoards | null = null;

  pairBoards(): PairBoardsPort {
    return (this.boards ??= new TauriPairBoards());
  }

  nativeSpeech(): NativeSpeechPort | null {
    if (!isMacPlatform()) return null;
    return (this.speech ??= new TauriNativeSpeech());
  }

  async diagramListBoards(tileId: string): Promise<DiagramBoard[]> {
    return invoke<DiagramBoard[]>("diagram_list_boards", { tileId });
  }

  async diagramCreateBoard(tileId: string, name: string): Promise<DiagramBoard> {
    return invoke<DiagramBoard>("diagram_create_board", { tileId, name });
  }

  async diagramRenameBoard(id: string, name: string): Promise<void> {
    await invoke("diagram_rename_board", { id, name });
  }

  async diagramDeleteBoard(id: string): Promise<void> {
    await invoke("diagram_delete_board", { id });
  }

  async diagramSaveScene(id: string, sceneJson: string): Promise<void> {
    await invoke("diagram_save_scene", { id, sceneJson });
  }

  async diagramAdditions(boardId: string): Promise<DiagramAddition[]> {
    return invoke<DiagramAddition[]>("diagram_additions", { boardId });
  }

  async diagramResolveAddition(id: string, error: string | null): Promise<void> {
    await invoke("diagram_resolve_addition", { id, error });
  }

  async diagramPromptImage(boardId: string, prompt: string, shape: PromptImageShape, reference: { elementId: string; dataURL: string } | null, quality: PromptImageQuality = "auto"): Promise<DiagramAddition> {
    return invoke<DiagramAddition>("diagram_prompt_image", { boardId, prompt, shape, quality, reference });
  }

  async diagramImageStart(id: string): Promise<DiagramAddition> {
    return invoke<DiagramAddition>("diagram_image_start", { id });
  }

  async diagramImageCancel(id: string): Promise<void> {
    await invoke("diagram_image_cancel", { id });
  }

  // Feature runs (ADR 049)
  startFeatureRun(originWorkstreamId: string, planTileId: string | null, config: FeatureRunConfig): Promise<FeatureRun> {
    return invoke<FeatureRun>("feature_run_start", { originWorkstreamId, planTileId, config });
  }
  listFeatureRuns(originWorkstreamId?: string | null): Promise<FeatureRun[]> {
    return invoke<FeatureRun[]>("feature_run_list", { originWorkstreamId: originWorkstreamId ?? null });
  }
  getFeatureRun(id: string): Promise<FeatureRunDetail> {
    return invoke<FeatureRunDetail>("feature_run_get", { id });
  }
  featureRunApprove(id: string, gateId: string): Promise<FeatureRun> {
    return invoke<FeatureRun>("feature_run_approve", { id, gateId });
  }
  featureRunRequestChanges(id: string, text: string, gateId: string): Promise<FeatureRun> {
    return invoke<FeatureRun>("feature_run_request_changes", { id, text, gateId });
  }
  featureRunAnswer(id: string, text: string, gateId: string): Promise<FeatureRun> {
    return invoke<FeatureRun>("feature_run_answer", { id, text, gateId });
  }
  featureRunStop(id: string): Promise<FeatureRun> {
    return invoke<FeatureRun>("feature_run_stop", { id });
  }
  featureRunRetryStage(id: string, gateId: string): Promise<FeatureRun> {
    return invoke<FeatureRun>("feature_run_retry_stage", { id, gateId });
  }
  featureRunResume(id: string, text: string, gateId: string): Promise<FeatureRun> {
    return invoke<FeatureRun>("feature_run_resume", { id, text, gateId });
  }
  featureRunUpdateConfig(id: string, config: FeatureRunConfig): Promise<FeatureRun> {
    return invoke<FeatureRun>("feature_run_update_config", { id, config });
  }
  featureRunKillStage(id: string, execution: number): Promise<FeatureRun> {
    return invoke<FeatureRun>("feature_run_kill_stage", { id, execution });
  }
  featureRunPhoneReply(id: string, text: string, gateId: string | null): Promise<FeatureRun> {
    return invoke<FeatureRun>("feature_run_phone_reply", { id, text, gateId });
  }
  featureRunWorkspace(workstreamId: string): Promise<FeatureRunWorkspace> {
    return invoke<FeatureRunWorkspace>("feature_run_workspace", { workstreamId });
  }

  async getDiffOrder(workstreamId: string, directory: string, mode: string, baseRef?: string | null): Promise<DiffOrderView | null> {
    return invoke<DiffOrderView | null>("get_diff_order", { workstreamId, directory, mode, baseRef: baseRef ?? null });
  }

  gitTodoCommits(directory: string, range: string | null, ids: string[]): Promise<TodoCommit[]> {
    return invoke<TodoCommit[]>("git_todo_commits", { directory, range, ids });
  }

  async gitLog(directory: string, limit?: number): Promise<Array<{ hash: string; short_hash: string; message: string; author: string; date: string }>> {
    return invoke<Array<{ hash: string; short_hash: string; message: string; author: string; date: string }>>("git_log", { directory, limit: limit ?? null });
  }

  async gitShowCommit(directory: string, hash: string): Promise<string> {
    return invoke<string>("git_show_commit", { directory, hash });
  }

  async gitCurrentBranch(directory: string): Promise<string> {
    return invoke<string>("git_current_branch", { directory });
  }

  async gitListBranches(directory: string): Promise<string[]> {
    return invoke<string[]>("git_list_branches", { directory });
  }

  async gitBranchTrackingInfo(directory: string): Promise<{ ahead: number; behind: number; remoteHeadShort: string }> {
    const [ahead, behind, remoteHeadShort] = await invoke<[number, number, string]>("git_branch_tracking_info", { directory });
    return { ahead, behind, remoteHeadShort };
  }

  async discoverCopilotConfig(workstreamDir?: string): Promise<CopilotConfigItem[]> {
    return invoke<CopilotConfigItem[]>("discover_copilot_config", { workstreamDir: workstreamDir ?? null });
  }

  async listSessionPlans(sessionId: string): Promise<import("./types").SessionPlanEntry[]> {
    return invoke<import("./types").SessionPlanEntry[]>("query_session_plans", { sessionId });
  }

  async getCurrentSessionPlan(sessionId: string): Promise<string | null> {
    return invoke<string | null>("query_session_current_plan", { sessionId });
  }

  async listSessionTodoDeps(sessionId: string): Promise<import("./types").SessionTodoDep[]> {
    return invoke<import("./types").SessionTodoDep[]>("query_session_todo_deps", { sessionId });
  }

  async listSessionReviewFindings(sessionId: string): Promise<import("./types").SessionReviewFinding[]> {
    return invoke<import("./types").SessionReviewFinding[]>("query_session_review_findings", { sessionId });
  }

  async listSessionTodos(sessionId: string): Promise<import("./types").SessionTodo[]> {
    return invoke<import("./types").SessionTodo[]>("query_session_todos", { sessionId });
  }

  async listSessionAcceptanceTests(
    sessionId: string,
    planId: string,
  ): Promise<import("./types").AcceptanceTest[]> {
    return invoke<import("./types").AcceptanceTest[]>("query_session_acceptance_tests", {
      sessionId,
      planId,
    });
  }

  async setSessionAcceptanceStatus(
    sessionId: string,
    testId: string,
    status: import("./types").AcceptanceStatus,
    notes?: string | null,
  ): Promise<void> {
    return invoke<void>("set_session_acceptance_status", {
      sessionId,
      testId,
      status,
      notes: notes ?? null,
    });
  }

  async listSessionFeatures(sessionId: string): Promise<import("./types").SessionFeaturesPayload> {
    return invoke<import("./types").SessionFeaturesPayload>("list_session_features", { sessionId });
  }

  async completeSessionPlan(sessionId: string, planId: string): Promise<void> {
    await invoke("complete_session_plan", { sessionId, planId });
  }

  async watchSessionFeatures(sessionId: string): Promise<void> {
    await invoke("watch_session_features", { sessionId });
  }

  async unwatchSessionFeatures(sessionId: string): Promise<void> {
    await invoke("unwatch_session_features", { sessionId });
  }

  async listSessionFileComments(
    workstreamId: string,
    file: string,
  ): Promise<SessionFileComment[]> {
    return invoke<SessionFileComment[]>("list_session_file_comments", { workstreamId, file });
  }

  async listAllSessionFileComments(workstreamId: string): Promise<SessionFileComment[]> {
    return invoke<SessionFileComment[]>("list_session_file_comments_all", { workstreamId });
  }

  async addSessionFileComment(
    workstreamId: string,
    file: string,
    anchorLineStart: number,
    anchorLineEnd: number,
    anchorText: string | null,
    body: string,
  ): Promise<SessionFileComment> {
    return invoke<SessionFileComment>("add_session_file_comment", {
      workstreamId,
      file,
      anchorLineStart,
      anchorLineEnd,
      anchorText,
      body,
    });
  }

  async replySessionFileComment(
    workstreamId: string,
    parentId: string,
    body: string,
  ): Promise<SessionFileComment> {
    return invoke<SessionFileComment>("reply_session_file_comment", {
      workstreamId,
      parentId,
      body,
    });
  }

  async updateSessionFileComment(
    workstreamId: string,
    id: string,
    body: string,
  ): Promise<SessionFileComment> {
    return invoke<SessionFileComment>("update_session_file_comment", { workstreamId, id, body });
  }

  async setSessionFileCommentStatus(
    workstreamId: string,
    id: string,
    status: string,
  ): Promise<SessionFileComment> {
    return invoke<SessionFileComment>("set_session_file_comment_status", {
      workstreamId,
      id,
      status,
    });
  }

  async deleteSessionFileCommentThread(workstreamId: string, id: string): Promise<void> {
    await invoke("delete_session_file_comment_thread", { workstreamId, id });
  }

  async deleteSessionFileComment(workstreamId: string, id: string): Promise<void> {
    return invoke("delete_session_file_comment", { workstreamId, id });
  }

  // Code Review (ADR 014)
  async resolveWorkstreamSession(workstreamId: string): Promise<string | null> {
    return invoke<string | null>("resolve_workstream_session", { workstreamId });
  }

  async codeReviewDiffFiles(directory: string, diffSource: string, baseRef?: string | null): Promise<ChangedFile[]> {
    const rows = await invoke<[string, string][]>("code_review_diff_files", {
      directory,
      diffSource,
      baseRef: baseRef ?? null,
    });
    return rows.map(([path, status]) => ({ path, status }));
  }

  async codeReviewDiffFileSides(
    directory: string,
    filePath: string,
    diffSource: string,
    baseRef?: string | null,
  ): Promise<DiffSides> {
    const [before, after] = await invoke<[string, string]>("code_review_diff_file_sides", {
      directory,
      filePath,
      diffSource,
      baseRef: baseRef ?? null,
    });
    return { before, after };
  }

  async createReview(
    workstreamId: string,
    diffSource: string,
    baseRef?: string | null,
    title?: string | null,
  ): Promise<Review> {
    return invoke<Review>("create_review", {
      workstreamId,
      diffSource,
      baseRef: baseRef ?? null,
      title: title ?? null,
    });
  }

  async getActiveReview(workstreamId: string): Promise<Review | null> {
    return invoke<Review | null>("get_active_review", { workstreamId });
  }

  async listReviews(workstreamId: string): Promise<Review[]> {
    return invoke<Review[]>("list_reviews", { workstreamId });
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
    return invoke<ReviewComment>("add_review_comment", {
      workstreamId,
      reviewId,
      file,
      line,
      side,
      code,
      hunkHeader,
      body,
    });
  }

  async listReviewComments(workstreamId: string, reviewId: string): Promise<ReviewComment[]> {
    return invoke<ReviewComment[]>("list_review_comments", { workstreamId, reviewId });
  }

  async setReviewCommentStatus(workstreamId: string, commentId: string, status: string): Promise<void> {
    return invoke("set_review_comment_status", { workstreamId, commentId, status });
  }

  async completeCodeReview(workstreamId: string, reviewId: string): Promise<void> {
    return invoke("complete_code_review", { workstreamId, reviewId });
  }

  // ── Code walkthrough traces ──────────────────────────────────────────

  async listCodeTraces(workstreamId?: string | null): Promise<CodeTrace[]> {
    return invoke<CodeTrace[]>("list_code_traces", { workstreamId: workstreamId ?? null });
  }

  async getCodeTrace(id: string): Promise<CodeTrace | null> {
    return invoke<CodeTrace | null>("get_code_trace", { id });
  }

  async deleteCodeTrace(id: string): Promise<void> {
    return invoke("delete_code_trace", { id });
  }

  async indexCodeTrace(tracePath: string, workstreamId?: string | null): Promise<CodeTrace> {
    return invoke<CodeTrace>("index_code_trace", { tracePath, workstreamId: workstreamId ?? null });
  }

  async readCodeTraceFile(tracePath: string): Promise<TraceFile> {
    // Reuse the generic file reader, then validate through the shared parser
    // so the app and the CLI agree on what a well-formed trace is.
    const raw = await invoke<{ content: string }>("read_text_file", { path: tracePath });
    return parseTraceFile(raw.content);
  }

  async traceStaleness(repoDir: string, recordedSha: string): Promise<TraceStaleness> {
    return invoke<TraceStaleness>("trace_staleness", { repoDir, recordedSha });
  }

  async listRustTests(
    manifestDir: string,
    query?: { package?: string; filter?: string },
  ): Promise<string[]> {
    return invoke<string[]>("list_rust_tests", {
      manifestDir,
      package: query?.package ?? null,
      filter: query?.filter ?? null,
    });
  }

  async recordCodeTrace(
    testName: string,
    manifestDir: string,
    repoRoot: string,
    sessionId?: string | null,
    maxSteps?: number,
    packageName?: string | null,
  ): Promise<string> {
    return invoke<string>("record_code_trace", {
      testName,
      manifestDir,
      repoRoot,
      sessionId: sessionId ?? null,
      maxSteps: maxSteps ?? null,
      package: packageName ?? null,
    });
  }

  // ── Project tracking ──────────────────────────────────────────────────
  //
  // Tauri maps camelCase JS keys onto snake_case Rust params, so every key
  // below is deliberately camelCase even though the Rust signature is not.

  async listTasks(): Promise<Task[]> {
    return invoke<Task[]>("list_tasks");
  }

  async createTask(
    title: string,
    opts?: { status?: TaskStatus; workstreamId?: string | null; labelNames?: string[] },
  ): Promise<Task> {
    return invoke<Task>("create_task", {
      title,
      status: opts?.status,
      workstreamId: opts?.workstreamId ?? undefined,
      labelNames: opts?.labelNames,
    });
  }

  async updateTask(id: string, updates: TaskUpdate): Promise<void> {
    const args: Record<string, unknown> = { id };
    if (updates.title !== undefined) args.title = updates.title;
    if (updates.status !== undefined) args.status = updates.status;
    if (updates.flags !== undefined) args.flags = updates.flags;
    if (updates.links !== undefined) args.links = updates.links;
    if (updates.notes !== undefined) args.notes = updates.notes;
    if (updates.workstreamId !== undefined) {
      // A bare null is indistinguishable from an absent field on the Rust side,
      // so a detach has to be signalled explicitly or it silently no-ops.
      if (updates.workstreamId === null) args.clearWorkstream = true;
      else args.workstreamId = updates.workstreamId;
    }
    await invoke("update_task", args);
  }

  async deleteTask(id: string): Promise<void> {
    await invoke("delete_task", { id });
  }

  async listLabels(): Promise<Label[]> {
    return invoke<Label[]>("list_labels");
  }

  async setTaskLabels(taskId: string, labelNames: string[]): Promise<Label[]> {
    return invoke<Label[]>("set_task_labels", { taskId, labelNames });
  }

  async createSubtask(taskId: string, title: string): Promise<Subtask> {
    return invoke<Subtask>("create_subtask", { taskId, title });
  }

  async updateSubtask(
    id: string,
    updates: { title?: string; status?: TaskStatus },
  ): Promise<void> {
    await invoke("update_subtask", { id, title: updates.title, status: updates.status });
  }

  async deleteSubtask(id: string): Promise<void> {
    await invoke("delete_subtask", { id });
  }

  async listTaskEvents(taskId?: string): Promise<TaskEvent[]> {
    return invoke<TaskEvent[]>("list_task_events", { taskId });
  }

  async addTaskEvent(
    taskId: string,
    kind: TaskEventKind,
    text: string,
    source: TaskEventSource = "manual",
  ): Promise<TaskEvent> {
    return invoke<TaskEvent>("add_task_event", { taskId, kind, text, source });
  }

  /** No `updateTaskEvent` counterpart exists -- event text is immutable. */
  async deleteTaskEvent(id: string): Promise<void> {
    await invoke("delete_task_event", { id });
  }

  async exportDevlogDay(
    directory: string,
    date: string,
    content: string,
    opts?: { commit?: boolean; push?: boolean },
  ): Promise<DevlogExportResult> {
    return invoke<DevlogExportResult>("export_devlog_day", {
      directory,
      date,
      content,
      commit: opts?.commit ?? true,
      push: opts?.push ?? false,
    });
  }
}
