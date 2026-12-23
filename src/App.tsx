import { pipelineThreadTiles, replyToPipeline, workstreamOfThread } from "./companion/pipeline-reply";
import { usePipelineHeadlines } from "./workstream/usePipelineHeadlines";
import { useState, useEffect, useCallback, useRef, useMemo, useLayoutEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  hydrateAppSettings,
  getAppSettings,
  resolveCopilotCommand,
} from "./domain/app-settings";
import { isFeatureEnabled, isTileTypeEnabled } from "./domain/feature-flags";
import { restorableLoadedIds, visiblyLoadedIds } from "./domain/loaded-workstreams";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { fileBufferRegistry } from "./files/FileBufferRegistry";
import WorkstreamSidebar from "./workstream/WorkstreamSidebar";
import { usePrInbox } from "./workstream/usePrInbox";
import { PrInboxModal } from "./workstream/PrInboxModal";
import { openTriage } from "./workstream/open-triage";
import type { AgentMessage } from "./domain/agent-messages";
import { revealTile } from "./tiling/reveal-tile";
import { SyncPanel } from "./sync-monitor/SyncPanel";
import { useSyncMonitor } from "./sync-monitor/useSyncMonitor";
import { statusLevel } from "./domain/sync-monitor";
import { PipelinesModal } from "./workstream/PipelinesModal";
import { PlanningView } from "./planning/PlanningView";
import { usePlanning } from "./planning/usePlanning";
import { TaskBoard } from "./tasks/TaskBoard";
import { WorkstreamQuickNote } from "./tasks/WorkstreamQuickNote";
import { InProgressTaskList } from "./tasks/InProgressTaskList";
import { subscribeTasksChanged } from "./domain/task-events-bus";
import ProjectCreateForm from "./workstream/ProjectCreateForm";
import RepoCreateForm from "./workstream/RepoCreateForm";
import WorkstreamCreateForm from "./workstream/WorkstreamCreateForm";
import { ChangeWorktreeForm } from "./workstream/ChangeWorktreeForm";
import { WorktreeCreationOverlay } from "./ui/WorktreeCreationOverlay";
import { ArchiveWorkstreamDialog } from "./workstream/ArchiveWorkstreamDialog";
import TileGrid from "./tiling/TileGrid";
import StatusBar from "./tiling/StatusBar";
import SessionPicker, { type CopilotSession } from "./tiles/SessionPicker";
import SettingsModal from "./ui/SettingsModal";
import ConfirmCloseDialog from "./ui/components/ConfirmCloseDialog";
import { navigateFocus } from "./domain/layout";
import {
  toggleFullscreenForTile as toggleFullscreenForTileState,
  shiftSelectTile as shiftSelectTileState,
  toggleSideBySideMode,
  resizeSideBySide as resizeSideBySideState,
  type SideBySideOrientation,
} from "./domain/tile-layout-mode";
import { computeSessionNameSync } from "./domain/session-name-sync";
import { deriveLinkedSessionIds } from "./domain/linked-sessions";
import { parseKeyAction } from "./domain/keyboard";
import {
  createTerminalConfig,
  createCopilotSessionConfig,
  withTileConfig,
} from "./domain/tile-config";
import {
  defaultRootDir,
  defaultTerminalCommand,
  supportsWsl,
  terminalTileLabel,
} from "./domain/platform";
import { createWorkstreamFlow } from "./domain/workstream-create";
import { CONVERSATION_NOTE, MODE_LABELS, modeOfTile, SwitchRefused, switchMode, type SwitchResult } from "./domain/session-switch";
import { pairRunning, runningWorkstreams } from "./domain/pair-pilot/running";
import {
  applyWorktreeEvent,
  initialCreatingState,
  initialArchivingState,
  openWhenProvisioned,
  type ProvisioningState,
  type WorktreeProgressEvent,
} from "./domain/worktree-provisioning";
import { workbenchStore } from "./domain/workbench-store-instance";
import { setWorkbenchStoreForDispatcher } from "./domain/workbench-events";
import { useBackend } from "./backend/context";
import { decideUnarchive, isArchived } from "./domain/topics";
import type { AgentAsk, FinishProposal, StartedWorkstream, StartOptions } from "./domain/start-workstream";
import { useAgentAsks, useTopics } from "./topics/useTopics";
import { StartDialog } from "./topics/StartDialog";
import { FinishDialog } from "./topics/FinishDialog";
import { TopicPage } from "./topics/TopicPage";
import { AsksList, MoveDialog, OneBox, TagsDialog } from "./topics/SidebarExtras";
import { useWorkstreamActivity } from "./workstream/useWorkstreamActivity";
import { forgetDraft, hasDraft, whileHoldingInput } from "./tiles/draft-input";
import type { Project, Workstream, Tile, TileType, WorkstreamMode } from "./domain/types";
import type { LoopSummary } from "./domain/loop";
import { countUnreadInbox } from "./domain/pipeline-inbox";
import { isCompanionEnabled, useCompanionService } from "./companion/useCompanionService";
import { startPhoneSession } from "./companion/start-session";
import { resumePhoneSession, type ResumeSessionDeps } from "./companion/resume-session";
import { replyToPeriodicSession } from "./companion/periodic-reply";
import { featureRunThreadTiles, replyToFeatureRun, runIdOfThread } from "./companion/feature-run-reply";
import { sidebarRuns, type FeatureRun } from "./domain/feature-run-engine";
import { featureRunInBody, onOpenWorkstream, requestFocusRun, runInboxTarget } from "./domain/open-workstream";
import { useSchedules, type ScheduleDraft } from "./schedules/useSchedules";
import { ScheduleEditor } from "./schedules/ScheduleEditor";
import { SchedulesModal } from "./schedules/SchedulesModal";
import { TileSchedulesContext, type TileSchedules } from "./schedules/context";
import { isTileBusy, tileChangedRecently, tileGeneration } from "./domain/tile-activity";
import type { PeriodicSchedule } from "./domain/periodic-schedules";
import { promptFirstLine } from "./domain/periodic-schedules";
import { stopSession } from "./companion/stop-session";
import { postTileNotice, takePendingNotice } from "./domain/tile-notices";
import { relinkTile } from "./companion/relink";
import { homeDir } from "@tauri-apps/api/path";
import { openUrl } from "@tauri-apps/plugin-opener";
import { createStandaloneFolder } from "./companion/folders";
import { loadCompanionSettings, saveCompanionSettings, tauriSettingsStore } from "./companion/settings";

// Wire the persistent Workbench store into the cross-tile dispatcher
// so right-clicks from anywhere persist to the workstream's setting
// even when no Workbench tile is currently mounted.
setWorkbenchStoreForDispatcher(workbenchStore);

export default function App() {
  const backend = useBackend();
  const inbox = usePrInbox(backend);
  const [showInbox, setShowInbox] = useState(false);
  const [showPipelines, setShowPipelines] = useState(false);
  const [showPlanning, setShowPlanning] = useState(false);
  const [showSync, setShowSync] = useState(false);
  const syncMonitor = useSyncMonitor(backend);
  const planning = usePlanning(backend, showPlanning);
  const [projects, setProjects] = useState<Project[]>([]);
  const [workstreams, setWorkstreams] = useState<Workstream[]>([]);
  const [loopSummaries, setLoopSummaries] = useState<LoopSummary[]>([]);
  const [companionReady, setCompanionReady] = useState(false);
  // Bumped whenever phone sessions or their messages change (ADR 033).
  const [companionSessionsVersion, setCompanionSessionsVersion] = useState(0);
  // Latest projects/workstreams held in refs so spawn helpers invoked from
  // effects/event handlers resolve the CURRENT per-project Copilot command
  // (like getAppSettings() reads the live global) without stale closures.
  const projectsRef = useRef<Project[]>([]);
  projectsRef.current = projects;
  const workstreamsRef = useRef<Workstream[]>([]);
  workstreamsRef.current = workstreams;
  /** Effective Copilot command for a workstream: project override ?? global. */
  const commandForWs = useCallback(
    (ws: Workstream | null | undefined): string => {
      const project = ws?.project_id
        ? (projectsRef.current.find((p) => p.id === ws.project_id) ?? null)
        : null;
      return resolveCopilotCommand(project);
    },
    [],
  );
  /** Same, given only a workstream id (looks it up in the latest workstreams). */
  const commandForWsId = useCallback(
    (wsId: string | null | undefined): string =>
      commandForWs(
        wsId
          ? (workstreamsRef.current.find((w) => w.id === wsId) ?? null)
          : null,
      ),
    [commandForWs],
  );
  // Map of wsId → linked session summary (pulled from the pinned session tile's config).
  const [sessionInfoByWs, setSessionInfoByWs] = useState<
    Record<string, string | undefined>
  >({});
  const [activeWsId, setActiveWsId] = useState<string | null>(null);
  const activeWsIdRef = useRef(activeWsId);
  useEffect(() => { activeWsIdRef.current = activeWsId; }, [activeWsId]);
  const refreshInboxRef = useRef(inbox.refresh);
  useEffect(() => { refreshInboxRef.current = inbox.refresh; }, [inbox.refresh]);
  /**
   * Worktree workstreams created here that open once provisioned, each with
   * the workstream that was active when it was created (ADR 011, amended).
   */
  const openWhenReadyRef = useRef(new Map<string, string | null>());
  // Per-workstream state lives in a single map keyed by wsId. This is the
  // ONLY source of truth so each visited workstream has a stable position
  // in the React tree and its xterm.js Terminal instances are never
  // unmounted+remounted on workstream switches (which would desync the PTY).
  type WsState = {
    tiles: Tile[];
    tileOrder: string[];
    focusedIndex: number;
    fullscreenTileId: string | null;
    /** Set of tile ids currently selected for entering side-by-side. */
    selectedForSideBySide: Set<string>;
    /** When set, exactly two tile ids that are rendered visibly side-by-side. */
    sideBySideTileIds: string[] | null;
    /** When true the per-tile selection checkboxes are visible so the user
     * can pick two tiles to enter side-by-side. Toggled via the status-bar
     * button (or Alt+S). Auto-clears once 2 tiles are selected and SBS
     * activates, and on explicit cancel. */
    sbsSelectionMode: boolean;
    /** Next to each other (vertical) or one above the other (horizontal). */
    sideBySideOrientation?: SideBySideOrientation;
    /** The first side-by-side tile's share; kept while the workstream is open. */
    sideBySideSplit?: number;
  };
  const EMPTY_STATE: WsState = {
    tiles: [],
    tileOrder: [],
    focusedIndex: 0,
    fullscreenTileId: null,
    selectedForSideBySide: new Set(),
    sideBySideTileIds: null,
    sbsSelectionMode: false,
  };
  const [wsStates, setWsStates] = useState<Map<string, WsState>>(new Map());
  /**
   * Workstreams that were open when the app last closed, restored at startup.
   *
   * Deliberately separate from `wsStates`: an entry there means tiles are
   * mounted and PTYs are live, and adding 23 of those at boot would spawn
   * every terminal and Copilot session in the set at once. This holds the ids
   * only; the tiles mount on first visit. The two are unioned for display.
   */
  const [restoredLoadedIds, setRestoredLoadedIds] = useState<Set<string>>(new Set());
  // Focus token bumped on every workstream switch so per-tile effects know to
  // re-focus their xterm textarea.
  const [focusToken, setFocusToken] = useState(0);
  /** Bumped by Alt+F so the sidebar focuses its filter box. */
  const [searchFocusToken, setSearchFocusToken] = useState(0);

  // Derived helpers for the ACTIVE workstream's state
  const activeState = (activeWsId && wsStates.get(activeWsId)) || EMPTY_STATE;
  const tiles = activeState.tiles;
  const tileOrder = activeState.tileOrder;
  const focusedIndex = activeState.focusedIndex;
  const fullscreenTileId = activeState.fullscreenTileId;
  const selectedForSideBySide = activeState.selectedForSideBySide;
  const sideBySideTileIds = activeState.sideBySideTileIds;
  const sbsSelectionMode = activeState.sbsSelectionMode;

  // Update helpers that act on the active workstream
  const updateActiveState = useCallback(
    (updater: (prev: WsState) => WsState) => {
      setWsStates((prev) => {
        if (!activeWsId) return prev;
        const next = new Map(prev);
        const current = next.get(activeWsId) ?? EMPTY_STATE;
        next.set(activeWsId, updater(current));
        return next;
      });
    },
    [activeWsId],
  );
  const setTiles = useCallback(
    (v: Tile[] | ((prev: Tile[]) => Tile[])) =>
      updateActiveState((s) => ({
        ...s,
        tiles: typeof v === "function" ? v(s.tiles) : v,
      })),
    [updateActiveState],
  );
  const setTileOrder = useCallback(
    (v: string[] | ((prev: string[]) => string[])) =>
      updateActiveState((s) => ({
        ...s,
        tileOrder: typeof v === "function" ? v(s.tileOrder) : v,
      })),
    [updateActiveState],
  );
  const setFocusedIndex = useCallback(
    (v: number | ((prev: number) => number)) =>
      updateActiveState((s) => ({
        ...s,
        focusedIndex: typeof v === "function" ? v(s.focusedIndex) : v,
      })),
    [updateActiveState],
  );
  const setFullscreenTileId = useCallback(
    (v: string | null | ((prev: string | null) => string | null)) =>
      updateActiveState((s) => ({
        ...s,
        fullscreenTileId: typeof v === "function" ? v(s.fullscreenTileId) : v,
      })),
    [updateActiveState],
  );

  /**
   * Toggle fullscreen for a specific tile (double-click on its header).
   * Entering fullscreen clears any active side-by-side so the modes don't
   * fight; clicking the same tile again exits.
   */
  const toggleFullscreenForTile = useCallback(
    (tileId: string) => {
      updateActiveState((s) => toggleFullscreenForTileState(s, tileId));
    },
    [updateActiveState],
  );

  /**
   * Shift-click on a tile → enter side-by-side with the currently-focused
   * tile (left pane) and the shift-clicked tile (right pane). If the
   * clicked tile is already the focused one, this is a no-op focus change.
   */
  const shiftSelectTile = useCallback(
    (tileId: string, orientation: SideBySideOrientation) => {
      updateActiveState((s) => shiftSelectTileState(s, tileId, orientation));
    },
    [updateActiveState],
  );

  const resizeSideBySide = useCallback(
    (split: number) => {
      updateActiveState((s) => resizeSideBySideState(s, split));
    },
    [updateActiveState],
  );

  /**
   * Toggle a tile's side-by-side selection. When the user picks the
   * 2nd tile (so total == 2), immediately commit: enter side-by-side
   * with those two tiles, in tile-order, and exit selection mode. This
   * matches the "click → checkboxes appear → pick two → done" flow.
   */
  const toggleSideBySideSelect = useCallback(
    (tileId: string) => {
      updateActiveState((s) => {
        const next = new Set(s.selectedForSideBySide);
        if (next.has(tileId)) {
          next.delete(tileId);
          return { ...s, selectedForSideBySide: next };
        }
        next.add(tileId);
        if (next.size === 2) {
          // Preserve tile order: pair appears left = earlier-in-tileOrder.
          const ids = s.tileOrder.filter((id) => next.has(id));
          if (ids.length === 2) {
            return {
              ...s,
              selectedForSideBySide: new Set(),
              sideBySideTileIds: ids,
              sbsSelectionMode: false,
              fullscreenTileId: null,
            };
          }
        }
        return { ...s, selectedForSideBySide: next };
      });
    },
    [updateActiveState],
  );

  /**
   * Status-bar SBS button.
   * - If currently in side-by-side → exit (clear ids + selection).
   * - Else → toggle selection mode (show/hide per-tile checkboxes).
   *   Always enabled; the actual SBS entry happens via
   *   toggleSideBySideSelect when the 2nd tile is checked.
   */
  const toggleSideBySide = useCallback(() => {
    updateActiveState((s) => toggleSideBySideMode(s, "vertical"));
  }, [updateActiveState]);

  /** The second status-bar button: the two tiles one above the other. */
  const toggleSideBySideHorizontal = useCallback(() => {
    updateActiveState((s) => toggleSideBySideMode(s, "horizontal"));
  }, [updateActiveState]);

  // Idempotently insert/replace a tile in its workstream's state, deduped by id.
  // Used by addTile and the tile-created event listener — single source of truth
  // so all entry points converge on the same state shape.
  /** Bumped when an agent's schedule.* command added or removed a Periodic session tile. */
  const [periodicTileSync, setPeriodicTileSync] = useState(0);
  const upsertTileLocally = useCallback((tile: Tile) => {
    setWsStates((prev) => {
      const wsId = tile.workstream_id;
      // No-op for unloaded workstreams: first-load will read truth from DB.
      if (!prev.has(wsId)) return prev;
      const next = new Map(prev);
      const current = next.get(wsId)!;
      const tiles = current.tiles.some((t) => t.id === tile.id)
        ? current.tiles.map((t) => (t.id === tile.id ? tile : t))
        : [...current.tiles, tile];
      const tileOrder = current.tileOrder.includes(tile.id)
        ? current.tileOrder
        : [...current.tileOrder, tile.id];
      next.set(wsId, { ...current, tiles, tileOrder });
      return next;
    });
  }, []);
  /** Takes a tile back out of a loaded workstream's local state. */
  const removeTileLocally = useCallback((tileId: string) => {
    setWsStates((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const [wsId, state] of prev) {
        if (!state.tiles.some((t) => t.id === tileId)) continue;
        changed = true;
        next.set(wsId, {
          ...state,
          tiles: state.tiles.filter((t) => t.id !== tileId),
          tileOrder: state.tileOrder.filter((id) => id !== tileId),
        });
      }
      return changed ? next : prev;
    });
  }, []);
  const topicsPort = useMemo(() => backend.topics(), [backend]);
  const { topics, tags, refresh: refreshTopics } = useTopics(topicsPort);
  const activity = useWorkstreamActivity(workstreams, activeWsId);
  const [showSessionPicker, setShowSessionPicker] = useState(false);
  const [linkingTileId, setLinkingTileId] = useState<string | null>(null);
  const [showProjectCreate, setShowProjectCreate] = useState(false);
  const [showRepoCreate, setShowRepoCreate] = useState(false);
  // The task board is sunset behind a flag. Read once at module scope rather
  // than per render: it is a build-time constant, and threading it through
  // effects would imply it can change while the app is running.
  const tasksEnabled = isFeatureEnabled("tasks");
  const [showTaskBoard, setShowTaskBoard] = useState(false);
  const [taskForWsId, setTaskForWsId] = useState<string | null>(null);
  const [focusTaskId, setFocusTaskId] = useState<string | null>(null);
  // Which workstreams already have a task, so the sidebar can offer "Go to
  // task" instead of "Create task…". Refreshed off the tasks-changed bus, or
  // the menu would keep offering Create for a workstream just bound.
  const [taskIdByWs, setTaskIdByWs] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void backend
        .listTasks()
        .then((tasks) => {
          if (cancelled) return;
          const next = new Map<string, string>();
          for (const task of tasks) {
            if (task.workstreamId) next.set(task.workstreamId, task.id);
          }
          setTaskIdByWs(next);
        })
        .catch(() => {
          if (!cancelled) setTaskIdByWs(new Map());
        });
    };
    load();
    const unsubscribe = subscribeTasksChanged(load);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [backend]);
  const workstreamsWithTasks = useMemo(
    () => new Set(taskIdByWs.keys()),
    [taskIdByWs],
  );
  // Where folders for workstreams without a repo go (shared with the phone companion).
  const [standaloneRoot, setStandaloneRoot] = useState("~/Workstreams");
  const [showWsCreate, setShowWsCreate] = useState<{
    show: boolean;
    projectId?: string;
  }>({ show: false });
  useEffect(() => {
    if (!showWsCreate.show) return;
    let cancelled = false;
    loadCompanionSettings(tauriSettingsStore)
      .then((settings) => { if (!cancelled && settings.folderRoot.trim()) setStandaloneRoot(settings.folderRoot); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [showWsCreate.show]);
  /** New workstream from here, or in a topic when there is no parent (ADR 063). */
  const [startDialog, setStartDialog] = useState<{ topicId: string; parent?: { workstreamId: string; tileId: string; name: string } } | null>(null);
  const [topicPage, setTopicPage] = useState<{ id: string; showArchived: number } | null>(null);
  const [movingWs, setMovingWs] = useState<Workstream | null>(null);
  const [editingTags, setEditingTags] = useState(false);
  /** What a workstream leaves behind, once its agent proposed it (or without one). */
  const [finishing, setFinishing] = useState<{ ws: Workstream; isWorktree: boolean; proposal: FinishProposal; askId: string | null } | null>(null);
  const [changeWorktreeTarget, setChangeWorktreeTarget] =
    useState<Workstream | null>(null);
  /** Pending archive awaiting the confirm dialog (offers worktree delete). */
  const [archiveConfirm, setArchiveConfirm] = useState<{
    ws: Workstream;
    isWorktree: boolean;
  } | null>(null);
  /** Lifts the global blocking overlay during long-running git ops
   *  (create worktree, optional base pull). null = idle. */
  const [worktreeOverlay, setWorktreeOverlay] = useState<{
    title: string;
  } | null>(null);
  /** Per-workstream worktree provisioning state (create/archive), keyed by ws
   *  id, driven by id-keyed `worktree-progress` events through the reducer. */
  const [provisioning, setProvisioning] = useState<
    Map<string, ProvisioningState>
  >(new Map());
  const [showSettings, setShowSettings] = useState(false);
  // Track which tile IDs have active PTYs to avoid double-spawning
  const spawnedPtys = useRef<Set<string>>(new Set());
  // Tile ids whose PTY exit was triggered by our own restart code path.
  // Used by CopilotSessionTile / TerminalTile to swap the "[Session ended]"
  // banner for "[Restarting…]" when we know the exit was intentional.
  const intentionalRestartIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    // Expose to tiles via a window global to avoid plumbing yet another
    // prop through Tile → Tile children for what is purely a UI hint.
    (
      window as unknown as { __wsIntentionalRestartIds?: Set<string> }
    ).__wsIntentionalRestartIds = intentionalRestartIds.current;
  }, []);

  const refreshLoopSummaries = useCallback(() => {
    if (typeof backend.listWorkstreamLoopSummaries !== "function") return;
    void backend
      .listWorkstreamLoopSummaries()
      .then(setLoopSummaries)
      .catch((error) => console.error("Failed to load loop summaries:", error));
  }, [backend]);

  useEffect(() => {
    refreshLoopSummaries();
    const interval = window.setInterval(refreshLoopSummaries, 2_000);
    const onMemoryUpdate = () => refreshLoopSummaries();
    window.addEventListener("memory-loop-updated", onMemoryUpdate);
    const unlisten = listen("loop-updated", refreshLoopSummaries);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener("memory-loop-updated", onMemoryUpdate);
      void unlisten.then((dispose) => dispose());
    };
  }, [refreshLoopSummaries]);
  /** What agents did to workstreams, for the effect below that can act on it. */
  const [agentChange, setAgentChange] = useState<{ action: "started" | "removed"; id: string } | null>(null);
  /**
   * Keeps the sidebar honest when something other than the UI changes state.
   *
   * The app does not watch its own database, so a workstream created by an
   * agent over the socket would otherwise stay invisible until the user
   * happened to click something. Scoped to entities the sidebar actually
   * shows: refreshing on every change would make unrelated agent activity
   * re-render the workstream list for nothing.
   */
  useEffect(() => {
    const unlisten = listen<{ entity?: string }>("state-changed", (event) => {
      // An agent's companion.send: republish its message to the phone.
      if (event.payload?.entity === "companion_message") {
        setCompanionSessionsVersion((v) => v + 1);
        return;
      }
      const entity = event.payload?.entity;
      // An agent's inbox.message: show it in the Inbox right away (ADR 041).
      if (entity === "agent_message") {
        refreshInboxRef.current();
        return;
      }
      // An agent's schedule.create / schedule.delete adds or removes a Periodic session tile (ADR 046).
      if (entity === "schedule") {
        const action = (event.payload as { action?: string }).action;
        if (action === "created" || action === "deleted") setPeriodicTileSync((n) => n + 1);
        return;
      }
      if (entity !== "workstream") return;
      const { action, id } = event.payload as { action?: string; id?: string };
      backend
        .listWorkstreams()
        .then((list) => {
          workstreamsRef.current = list;
          setWorkstreams(list);
          // One an agent started from another begins working right away (ADR 063).
          if (id && (action === "started" || action === "removed")) setAgentChange({ action, id });
        })
        .catch((error) =>
          console.error("Failed to reload workstreams:", error),
        );
    });
    return () => {
      void unlisten.then((dispose) => dispose());
    };
  }, [backend]);


  const previousWsTiles = useRef<
    Map<string, { tiles: Tile[]; order: string[] }>
  >(new Map());

  const getDirtyFileBuffers = useCallback(
    () => fileBufferRegistry.listAll().filter((snapshot) => snapshot.dirty),
    [],
  );

  const confirmDiscardDirtyFileBuffers = useCallback(
    (action: string) => {
      const dirtyCount = getDirtyFileBuffers().length;
      if (dirtyCount === 0) return true;
      return window.confirm(
        `You have unsaved changes in ${dirtyCount} file(s). Discard and ${action}?`,
      );
    },
    [getDirtyFileBuffers],
  );

  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const confirmCloseFinalizeRef = useRef<(() => Promise<void>) | null>(null);

  useEffect(() => {
    const unsub = (async () => {
      const win = getCurrentWindow();
      const unlisten = await win.onCloseRequested(async (event) => {
        const dirty = getDirtyFileBuffers();
        // Dirty buffers get their own (more informative) confirm.
        if (dirty.length > 0) {
          event.preventDefault();
          const list = dirty
            .map((snapshot) => `  • ${snapshot.path}`)
            .join("\n");
          const ok = window.confirm(
            `You have unsaved changes in ${dirty.length} file(s):\n\n${list}\n\nClose anyway and discard?`,
          );
          if (ok) {
            try {
              await win.destroy();
            } catch (err) {
              console.error("window.destroy failed:", err);
            }
          }
          return;
        }

        // Generic confirm-close gate. Respects the "Don't ask again"
        // setting under app.confirm-close-disabled.
        let disabled = false;
        try {
          const raw = await invoke<string | null>("get_setting", {
            key: "app.confirm-close-disabled",
          });
          disabled = raw === "1";
        } catch {
          /* default to ask */
        }

        if (disabled) {
          event.preventDefault();
          try {
            await win.destroy();
          } catch (err) {
            console.error(
              "window.destroy failed (check capabilities/default.json for core:window:allow-destroy):",
              err,
            );
          }
          return;
        }

        event.preventDefault();
        confirmCloseFinalizeRef.current = async () => {
          try {
            await win.destroy();
          } catch (err) {
            console.error("window.destroy failed:", err);
          }
        };
        setConfirmCloseOpen(true);
      });
      return unlisten;
    })();

    return () => {
      unsub.then((unlisten) => unlisten?.()).catch(() => {});
    };
  }, [getDirtyFileBuffers]);

  const handleConfirmClose = useCallback(async (dontAskAgain: boolean) => {
    setConfirmCloseOpen(false);
    if (dontAskAgain) {
      try {
        await invoke("set_setting", {
          key: "app.confirm-close-disabled",
          value: "1",
        });
      } catch (err) {
        console.error("set_setting failed:", err);
      }
    }
    const finalize = confirmCloseFinalizeRef.current;
    confirmCloseFinalizeRef.current = null;
    if (finalize) await finalize();
  }, []);

  const handleCancelClose = useCallback(() => {
    setConfirmCloseOpen(false);
    confirmCloseFinalizeRef.current = null;
  }, []);

  // Hydrate app-level settings (font sizes, scroll speed) from SQLite
  // before tiles render so the first paint uses real values.
  useEffect(() => {
    void hydrateAppSettings();
  }, []);

  // Load projects and workstreams on mount (with saved order)
  useEffect(() => {
    Promise.all([
      backend.listProjects(),
      backend.listWorkstreams(),
    ]).then(
      async ([p, ws]) => {
        setProjects(p);
        setWorkstreams(ws);
        // The phone companion acts only once workstreams and the Copilot
        // command settings are known (ADR 033).
        void hydrateAppSettings().then(() => setCompanionReady(true));
        // Mark the workstreams that were open when the app last closed. This
        // restores the *set*, not the tiles: each one mounts on first visit,
        // exactly as if it had just been opened. See domain/loaded-workstreams.
        setRestoredLoadedIds(restorableLoadedIds(ws));

        // Populate session info from each workstream's pinned tile (background).
        void (async () => {
          const map: Record<string, string | undefined> = {};
          for (const w of ws) {
            try {
              const wsTiles = await backend.listTiles(w.id);
              const pinned = wsTiles.find((t) => {
                try {
                  return JSON.parse(t.config_json || "{}").pinned === true;
                } catch {
                  return false;
                }
              });
              if (pinned) {
                try {
                  const cfg = JSON.parse(pinned.config_json || "{}");
                  // Only surface a session label when we actually have a linked
                  // session id; otherwise the sidebar should show "not linked".
                  if (cfg.copilot_session_id) {
                    map[w.id] =
                      cfg.session_summary ||
                      cfg.session_name ||
                      String(cfg.copilot_session_id).slice(0, 8);
                  }
                } catch {
                  /* ignore */
                }
              }
            } catch {
              /* ignore */
            }
          }
          setSessionInfoByWs(map);
        })();

        // Reconcile transient provisioning states left over from a previous run
        // (the app died mid-create / mid-archive). For `creating`: promote to
        // `active` if the worktree dir is now valid, else mark `create_failed`.
        // For `archiving`: re-attempt the background removal.
        void (async () => {
          for (const w of ws) {
            if (w.status === "creating") {
              let ready: boolean;
              try {
                const info = await invoke<{ is_worktree: boolean }>(
                  "detect_worktree_info",
                  { directory: w.directory },
                );
                ready = !!info?.is_worktree;
              } catch {
                ready = false;
              }
              const newStatus = ready ? "active" : "create_failed";
              await backend
                .updateWorkstream(w.id, { status: newStatus })
                .catch(() => {});
              setWorkstreams((prev) =>
                prev.map((x) =>
                  x.id === w.id ? { ...x, status: newStatus } : x,
                ),
              );
              if (!ready) {
                setProvisioning((prev) =>
                  new Map(prev).set(w.id, {
                    status: "create_failed",
                    phase: null,
                    steps: [],
                    error:
                      "Worktree was not created (interrupted). Discard to remove.",
                    warning: null,
                  }),
                );
              }
            } else if (w.status === "archiving") {
              if (w.directory) {
                setProvisioning((prev) =>
                  new Map(prev).set(w.id, initialArchivingState()),
                );
                invoke("remove_worktree", {
                  workstreamId: w.id,
                  directory: w.directory,
                }).catch(() => {});
              } else {
                await backend
                  .updateWorkstream(w.id, { status: "archived" })
                  .catch(() => {});
                setWorkstreams((prev) =>
                  prev.map((x) =>
                    x.id === w.id ? { ...x, status: "archived" } : x,
                  ),
                );
              }
            }
          }
        })();
      },
    );
  }, []);

  // Re-sync linked Copilot session names against the session store. For
  // each copilot_session tile with a linked session id, read the current
  // summary and, if it changed since link time, update the tile's stored
  // name + (auto-derived) title and the sidebar label. Best-effort: any
  // per-tile failure is swallowed so one bad tile can't break the sync.
  const syncLinkedSessionNames = useCallback(
    async (wsId: string, wsTiles: Tile[]) => {
      for (const tile of wsTiles) {
        if (tile.tile_type !== "copilot_session") continue;
        let cfg: Record<string, unknown>;
        try {
          cfg = JSON.parse(tile.config_json || "{}");
        } catch {
          continue;
        }
        const sessionId = (cfg.copilot_session_id || cfg.resume_by_id) as
          string | undefined;
        if (!sessionId) continue;
        try {
          const info = await invoke<{ summary: string | null } | null>(
            "get_copilot_session_by_id",
            { sessionId },
          );
          const update = computeSessionNameSync(
            tile.config_json,
            tile.title,
            info?.summary ?? null,
          );
          if (!update) continue;
          await backend.updateTileConfig(
            tile.id,
            update.configJson,
            update.title,
          );
          upsertTileLocally({
            ...tile,
            config_json: update.configJson,
            title: update.title ?? tile.title,
          });
          setSessionInfoByWs((prev) => ({ ...prev, [wsId]: update.label }));
        } catch {
          /* ignore per-tile failures */
        }
      }
    },
    [backend, upsertTileLocally],
  );

  // Load tiles + layout for a workstream on first visit. After loading,
  // the state lives in wsStates and persists across switches. Components
  // stay mounted (just hidden via CSS) so xterm/PTY state stays coherent.
  const wsStatesRef = useRef(wsStates);
  useEffect(() => { wsStatesRef.current = wsStates; }, [wsStates]);
  // A tile whose schedule moved to a Periodic session tile shows that once (ADR 046).
  const shownNotices = useRef(new Set<string>());
  useEffect(() => {
    for (const state of wsStates.values()) {
      for (const tile of state.tiles) {
        if (shownNotices.current.has(tile.id)) continue;
        const taken = takePendingNotice(tile.config_json);
        if (!taken) continue;
        shownNotices.current.add(tile.id);
        postTileNotice(tile.id, taken.text);
        void backend.updateTileConfig(tile.id, taken.configJson)
          .then(() => upsertTileLocally({ ...tile, config_json: taken.configJson }))
          .catch((error) => console.error("Failed to clear a shown notice:", error));
      }
    }
  }, [wsStates, backend, upsertTileLocally]);
  /**
   * Switches a workstream's main tile to another mode, in place, handing its
   * one Copilot session over (ADR 053, ADR 064). Used by the mode control, the
   * tiles' Switch button, `pair.switch` and `ws.mode`; refusals are
   * SwitchRefused with a code, or the backend's error (a pipeline mid-step).
   */
  const switchWorkstreamMode = useCallback(
    async (tileId: string, to: WorkstreamMode, force = false): Promise<SwitchResult> => {
      let found: { wsId: string; tile: Tile } | null = null;
      for (const [wsId, state] of wsStatesRef.current) {
        const tile = state.tiles.find((t) => t.id === tileId);
        if (tile) found = { wsId, tile };
      }
      if (!found) throw new SwitchRefused("NOT_LOADED", "That tile's workstream isn't open in the app. Open it, then switch.");
      const { wsId, tile } = found;
      const workspace = workstreamsRef.current.find((w) => w.id === wsId)?.directory || defaultRootDir();
      const command = commandForWsId(wsId);
      const result = await switchMode(
        {
          handoffState: (sessionId) => backend.sessionHandoffState(sessionId),
          closeTerminal: async (id) => {
            spawnedPtys.current.delete(id);
            await backend.closeTerminal(id);
          },
          releasePair: (id) => backend.pairPilot().release(id),
          setMode: (id, mode, configJson) => backend.setWorkstreamMode(wsId, id, mode, configJson),
          sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
          commandTemplate: command,
          now: () => Date.now(),
        },
        tile,
        to,
        { workspace, force },
      );
      upsertTileLocally({ ...tile, tile_type: result.tile_type, config_json: result.config_json });
      setWorkstreams((prev) => prev.map((w) => (w.id === wsId ? { ...w, mode: result.mode } : w)));
      if (result.tile_type === "copilot_session") {
        // Started once the session tile has mounted, so it sees the CLI from its first frame.
        await new Promise((r) => setTimeout(r, 300));
        const cwd = (JSON.parse(result.config_json) as { cwd?: string }).cwd || workspace;
        if (result.session_id) await backend.clearStaleSessionLocks(result.session_id).catch(() => 0);
        spawnedPtys.current.add(tileId);
        try {
          // The agent's first turn says it is back in Conversation (C4).
          await backend.spawnCopilotSession(tileId, cwd, result.session_id, 30, 120, command, result.session_id ? CONVERSATION_NOTE : null);
          postTileNotice(tileId, `Switched to Conversation from ${MODE_LABELS[modeOfTile(tile.tile_type) ?? "pairing"]}`);
        } catch (e) {
          spawnedPtys.current.delete(tileId);
          throw e;
        }
      }
      return result;
    },
    [backend, commandForWsId, upsertTileLocally],
  );
  const switchTileSide = useCallback(
    (tileId: string, force = false): Promise<SwitchResult> => {
      const tile = [...wsStatesRef.current.values()].flatMap((st) => st.tiles).find((t) => t.id === tileId);
      if (tile && tile.tile_type !== "copilot_session" && tile.tile_type !== "pair_pilot") {
        return Promise.reject(new SwitchRefused("BAD_TILE", `A ${tile.tile_type} tile can't switch: only Copilot session and Pair Pilot tiles do.`));
      }
      return switchWorkstreamMode(tileId, tile?.tile_type === "copilot_session" ? "pairing" : "conversation", force);
    },
    [switchWorkstreamMode],
  );
  const onSwitchModeClick = useCallback(
    (tileId: string, mode: WorkstreamMode) => {
      const report = (e: unknown) => window.alert(e instanceof Error ? e.message : String(e));
      switchWorkstreamMode(tileId, mode).catch((e: unknown) => {
        // A busy pairing: offer to stop it and switch anyway.
        const fromPair = [...wsStatesRef.current.values()].some((st) => st.tiles.some((t) => t.id === tileId && t.tile_type === "pair_pilot"));
        if (e instanceof SwitchRefused && e.code === "SWITCH_BUSY" && fromPair) {
          if (window.confirm(`Pair Pilot is mid-turn. Stop it and switch to ${MODE_LABELS[mode]}?`)) switchWorkstreamMode(tileId, mode, true).catch(report);
          return;
        }
        report(e);
      });
    },
    [switchWorkstreamMode],
  );
  // `pair.switch` from the agent CLI does exactly what the Switch button does (force=true stops a busy pairing).
  useEffect(
    () =>
      backend.pairPilot().onSwitchRequest(async (req) => {
        if (req.mode) {
          // `ws.mode` (ADR 064): what the mode control does.
          const result = await switchWorkstreamMode(req.tileId, req.mode, req.force === true);
          return { tile_id: result.tile_id, tile_type: result.tile_type, mode: result.mode, session_id: result.session_id };
        }
        const tile = [...wsStatesRef.current.values()].flatMap((st) => st.tiles).find((t) => t.id === req.tileId);
        const want = req.to === "pair" ? "copilot_session" : "pair_pilot";
        if (tile && tile.tile_type !== want) throw new SwitchRefused("BAD_TILE", `Tile ${req.tileId} is already a ${tile.tile_type} tile.`);
        const result = await switchTileSide(req.tileId, req.force === true);
        return { tile_id: result.tile_id, tile_type: result.tile_type, session_id: result.session_id };
      }),
    [backend, switchTileSide, switchWorkstreamMode],
  );
  // An agent added or removed a Periodic session tile: bring loaded workstreams in line with the store.
  useEffect(() => {
    if (periodicTileSync === 0) return;
    for (const [wsId, state] of wsStatesRef.current) {
      void backend.listTiles(wsId).then((stored) => {
        const ids = new Set(stored.map((t) => t.id));
        for (const tile of stored) if (tile.tile_type === "periodic_session" && !state.tiles.some((t) => t.id === tile.id)) upsertTileLocally(tile);
        for (const tile of state.tiles) if (tile.tile_type === "periodic_session" && !ids.has(tile.id)) removeTileLocally(tile.id);
      }).catch((error) => console.error("Failed to reload periodic tiles:", error));
    }
  }, [periodicTileSync, backend, upsertTileLocally, removeTileLocally]);
  const mountingRef = useRef(new Map<string, Promise<void>>());

  /**
   * Loads a workstream's tiles and spawns its terminals and sessions. Runs on
   * first visit, and from the phone companion, which loads a workstream in
   * the background without changing the one on screen (ADR 033). Idempotent:
   * a mounted or mounting workstream is never mounted twice.
   */
  const mountWorkstream = useCallback(
    (wsId: string): Promise<void> => {
      if (wsStatesRef.current.has(wsId)) return Promise.resolve();
      const inFlight = mountingRef.current.get(wsId);
      if (inFlight) return inFlight;

      // Remember that this workstream is open, so it comes back loaded next
      // launch. Recorded on mount rather than on selection because this is the
      // point where it genuinely becomes loaded; selecting a workstream that is
      // already mounted changes nothing worth persisting.
      void backend.setWorkstreamLoaded(wsId, true).catch(() => {});
      setRestoredLoadedIds((prev) => {
        if (prev.has(wsId)) return prev;
        const next = new Set(prev);
        next.add(wsId);
        return next;
      });

      const mounted = Promise.all([
        backend.listTiles(wsId),
        backend.getLayout(wsId),
      ]).then(([t, layout]) => {
        const order: string[] = JSON.parse(layout.tile_order_json || "[]");
        setWsStates((prev) => {
          if (prev.has(wsId)) return prev;
          const next = new Map(prev);
          next.set(wsId, {
            tiles: t,
            tileOrder: order,
            focusedIndex: 0,
            // Fullscreen is runtime-only: starts at null on every workstream
            // load even if the prior session persisted a value. The DB column
            // is left in place for backwards compatibility but no longer read.
            fullscreenTileId: null,
            selectedForSideBySide: new Set(),
            sideBySideTileIds: null,
            sbsSelectionMode: false,
          });
          return next;
        });

        // Spawn terminal/copilot tiles only if not already spawned.
        for (const tile of t) {
          if (!spawnedPtys.current.has(tile.id)) {
            if (tile.tile_type === "terminal") {
              const config = JSON.parse(tile.config_json || "{}");
              const cwd = config.cwd || defaultRootDir();
              spawnedPtys.current.add(tile.id);
              backend
                .spawnTerminal(
                  tile.id,
                  cwd,
                  config.command || undefined,
                  undefined,
                  30,
                  120,
                )
                .catch(() => {
                  spawnedPtys.current.delete(tile.id);
                });
            } else if (tile.tile_type === "copilot_session") {
              const config = JSON.parse(tile.config_json || "{}");
              const cwd = config.cwd || defaultRootDir();
              spawnedPtys.current.add(tile.id);
              const sessionId =
                config.copilot_session_id || config.resume_by_id || null;
              backend
                .spawnCopilotSession(
                  tile.id,
                  cwd,
                  sessionId,
                  30,
                  120,
                  commandForWsId(tile.workstream_id),
                )
                .catch(() => {
                  spawnedPtys.current.delete(tile.id);
                });
            }
          }
        }

        // Re-sync linked Copilot session names: a session may have been
        // renamed since it was first linked. Read its current summary from
        // the session store and update the tile's name if it changed. Runs
        // in the background so it never blocks the workstream from rendering.
        void syncLinkedSessionNames(wsId, t);
      }).finally(() => {
        mountingRef.current.delete(wsId);
      });
      mountingRef.current.set(wsId, mounted);
      return mounted;
    },
    [backend, commandForWsId, syncLinkedSessionNames],
  );

  useEffect(() => {
    if (!activeWsId) return;

    // Always bump focus token on switch so per-tile effects re-focus.
    setFocusToken((n) => n + 1);

    // Already mounted: the existing tree just becomes visible.
    void mountWorkstream(activeWsId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWsId]);

  /**
   * Opens an archived workstream, after confirming and checking it still has
   * somewhere to open.
   *
   * The directory check is the point: archiving offers to delete the worktree,
   * so without it an unarchived workstream can open onto a path that no longer
   * exists and look broken for reasons the user cannot see.
   */
  const unarchiveAndOpen = useCallback(
    async (ws: Workstream) => {
      // `inFlightRef` is the app's single per-workstream operation claim. It
      // already blocks a second worktree removal; unarchiving claims it too, so
      // the two exclude each other in both directions.
      //
      // Three rounds of review found three separate ordering windows here --
      // the second entry point, the dialogs, and the persistence await -- each
      // closed by adding another check. A claim ends the category instead:
      // there is no window between checking and holding, because JavaScript
      // does not interleave without an await.
      if (inFlightRef.current.has(ws.id)) {
        window.alert("This workstream is still being archived.");
        return;
      }
      inFlightRef.current.add(ws.id);
      try {
        let directoryExists = false;
        if (ws.directory) {
          try {
            directoryExists = await invoke<boolean>("path_exists", { path: ws.directory });
          } catch {
            // Treat an unreadable path as missing: offering to recreate is
            // recoverable, opening onto nothing is not.
            directoryExists = false;
          }
        }

        const outcome = decideUnarchive(ws, directoryExists);
        if (outcome.action === "blocked") {
          window.alert(outcome.reason);
          return;
        }
        if (outcome.action === "recreate") {
          window.alert(
            `The worktree for "${ws.name}" is gone (${outcome.directory}).\n\n` +
              "Unarchiving would open an empty workspace, so create a new workstream " +
              "for this branch instead.",
          );
          return;
        }

        // Both questions are asked before anything is written: cancelling the
        // second one used to leave the workstream unarchived but unopened,
        // which is a state the user never asked for.
        if (outcome.action === "confirm") {
          const ok = window.confirm(`Unarchive "${ws.name}" and open it?`);
          if (!ok) return;
        }
        if (!confirmDiscardDirtyFileBuffers("switch workstreams")) return;

        if (outcome.action === "confirm") {
          await backend.updateWorkstream(ws.id, { status: "active" });
          setWorkstreams((prev) =>
            prev.map((w) => (w.id === ws.id ? { ...w, status: "active" } : w)),
          );
        }
        setActiveWsId(ws.id);
      } finally {
        inFlightRef.current.delete(ws.id);
      }
    },
    [backend, confirmDiscardDirtyFileBuffers],
  );

  const selectWorkstream = useCallback(
    (id: string) => {
      if (id === activeWsId) return;
      // A worktree still provisioning (or failed to provision) has no working
      // directory yet — its row is a no-op until it becomes ready.
      const target = workstreams.find((w) => w.id === id);
      if (
        target &&
        (target.status === "creating" || target.status === "create_failed")
      )
        return;

      // Archived rows live in the same list now, so a click has to mean
      // something. Unarchiving is asynchronous because it has to stat the
      // directory first.
      if (target && (target.status === "archived" || target.status === "archiving")) {
        void unarchiveAndOpen(target);
        return;
      }

      if (!confirmDiscardDirtyFileBuffers("switch workstreams")) return;
      setActiveWsId(id);
    },
    [activeWsId, workstreams, confirmDiscardDirtyFileBuffers, unarchiveAndOpen],
  );

  // A tile asks to open a workstream (a feature run's child, ADR 049).
  const selectWorkstreamRef = useRef(selectWorkstream);
  useLayoutEffect(() => { selectWorkstreamRef.current = selectWorkstream; });
  useEffect(() => onOpenWorkstream((id) => {
    void backend.listWorkstreams().then((list) => {
      workstreamsRef.current = list;
      setWorkstreams(list);
      selectWorkstreamRef.current(id);
    }).catch(() => selectWorkstreamRef.current(id));
  }), [backend]);

  // A worktree workstream created here opens once it's provisioned, like a
  // base-repo one does at once (ADR 011, amended).
  useEffect(() => {
    if (openWhenReadyRef.current.size === 0) return;
    const plan = openWhenProvisioned(openWhenReadyRef.current, workstreams, activeWsId);
    for (const id of plan.done) openWhenReadyRef.current.delete(id);
    for (const id of plan.mount) void mountWorkstream(id);
    if (plan.select) selectWorkstream(plan.select);
  }, [workstreams, activeWsId, mountWorkstream, selectWorkstream]);

  // Workstream commands stored per-workstream for terminal spawning
  const wsCommands = useRef<Map<string, string>>(new Map());

  const handleCreateProject = useCallback(
    async (
      name: string,
      directory: string,
      color: string,
      gitRemote: string | null,
    ) => {
      const proj = await backend.createProject(name, directory, color);
      if (gitRemote) {
        await backend.updateProject(proj.id, { git_remote: gitRemote });
        proj.git_remote = gitRemote;
      }
      setProjects((prev) => [...prev, proj]);
      setShowProjectCreate(false);
    },
    [backend],
  );

  // When the user submits the WS create form with sessionChoice="existing",
  // we stash the payload here, open the picker first, and only call
  // createWorkstreamFlow after the user actually picks (or cancels).
  type PendingCreate = {
    name: string;
    directory: string;
    projectId?: string;
    workstreamType: "import_worktree" | "base_repo" | "worktree" | "standalone";
    worktreeBranch?: string;
    baseBranch?: string;
    pullBaseFirst?: boolean;
    /** The topic to join, or a new topic's name; its own without either. */
    topicId?: string;
    newTopicName?: string;
    /** A pairing workstream starts with a Pair Pilot tile instead of a session. */
    firstTile?: "copilot_session" | "pair_pilot";
  };
  const [pendingCreate, setPendingCreate] = useState<PendingCreate | null>(
    null,
  );

  // Stashed provisioning params per ws id so a failed create can be retried
  // without re-entering the form.
  const provisionParamsRef = useRef<
    Map<
      string,
      {
        projectDirectory: string;
        branchName: string;
        baseBranch: string | null;
        pullBaseFirst: boolean;
      }
    >
  >(new Map());

  // Per-ws in-flight guard: a second trigger (e.g. double-clicking Retry)
  // while a provisioning/removal is running is a no-op. Cleared on the
  // terminal event by the global worktree-progress listener.
  const inFlightRef = useRef<Set<string>>(new Set());

  // Fire the non-blocking worktree provisioning for a workstream that already
  // exists in `creating` state. Seeds provisioning state and flips the row to
  // create_failed if the command can't even start. Shared by create / fork /
  // retry.
  const fireCreateWorktree = useCallback(
    (
      wsId: string,
      params: {
        projectDirectory: string;
        branchName: string;
        baseBranch: string | null;
        pullBaseFirst: boolean;
      },
    ) => {
      if (inFlightRef.current.has(wsId)) return; // already provisioning
      inFlightRef.current.add(wsId);
      provisionParamsRef.current.set(wsId, params);
      setProvisioning((prev) =>
        new Map(prev).set(wsId, initialCreatingState()),
      );
      setWorkstreams((prev) =>
        prev.map((w) => (w.id === wsId ? { ...w, status: "creating" } : w)),
      );
      invoke("create_worktree", {
        workstreamId: wsId,
        projectDirectory: params.projectDirectory,
        branchName: params.branchName,
        baseBranch: params.baseBranch,
        pullBaseFirst: params.pullBaseFirst,
      }).catch((e) => {
        inFlightRef.current.delete(wsId);
        setProvisioning((prev) => {
          const cur = prev.get(wsId) ?? initialCreatingState();
          return new Map(prev).set(
            wsId,
            applyWorktreeEvent(cur, {
              workstreamId: wsId,
              op: "create",
              phase: "create-failed",
              detail: typeof e === "string" ? e : String(e),
              status: "error",
            }),
          );
        });
        setWorkstreams((prev) =>
          prev.map((w) =>
            w.id === wsId ? { ...w, status: "create_failed" } : w,
          ),
        );
      });
    },
    [],
  );

  /** Retry a failed worktree create using the stashed params. */
  const handleRetryCreate = useCallback(
    (wsId: string) => {
      const params = provisionParamsRef.current.get(wsId);
      if (params) fireCreateWorktree(wsId, params);
    },
    [fireCreateWorktree],
  );

  // Stashed worktree directory per ws id so a failed archive-removal can be
  // retried.
  const removeDirRef = useRef<Map<string, string>>(new Map());

  /** Fire the non-blocking worktree removal for an archived workstream. */
  const fireRemoveWorktree = useCallback((wsId: string, directory: string) => {
    if (inFlightRef.current.has(wsId)) return; // already removing
    inFlightRef.current.add(wsId);
    removeDirRef.current.set(wsId, directory);
    setProvisioning((prev) => new Map(prev).set(wsId, initialArchivingState()));
    setWorkstreams((prev) =>
      prev.map((w) => (w.id === wsId ? { ...w, status: "archiving" } : w)),
    );
    invoke("remove_worktree", { workstreamId: wsId, directory }).catch((e) => {
      inFlightRef.current.delete(wsId);
      setProvisioning((prev) => {
        const cur = prev.get(wsId) ?? initialArchivingState();
        return new Map(prev).set(
          wsId,
          applyWorktreeEvent(cur, {
            workstreamId: wsId,
            op: "archive",
            phase: "remove-failed",
            detail: typeof e === "string" ? e : String(e),
            status: "error",
          }),
        );
      });
      setWorkstreams((prev) =>
        prev.map((w) => (w.id === wsId ? { ...w, status: "archived" } : w)),
      );
    });
  }, []);

  /** Retry a failed worktree removal for an archived workstream. */
  const handleRetryRemove = useCallback(
    (wsId: string) => {
      const dir = removeDirRef.current.get(wsId);
      if (dir) fireRemoveWorktree(wsId, dir);
    },
    [fireRemoveWorktree],
  );

  /** Discard a workstream whose worktree create failed (removes the record). */
  const handleDiscardWorkstream = useCallback(
    async (wsId: string) => {
      provisionParamsRef.current.delete(wsId);
      setProvisioning((prev) => {
        const m = new Map(prev);
        m.delete(wsId);
        return m;
      });
      setWorkstreams((prev) => prev.filter((w) => w.id !== wsId));
      await backend.deleteWorkstream(wsId).catch(() => {});
    },
    [backend],
  );

  const doCreateWorkstream = useCallback(
    async (
      payload: PendingCreate,
      presetSessionId: string | null,
    ): Promise<{
      ws: Workstream;
      tile: Tile;
      effectiveDirectory: string;
      pendingProvision: boolean;
    } | null> => {
      const needsWorktree = payload.workstreamType === "worktree";

      // For worktree creation, derive the final directory up front (fast: one
      // local `git rev-parse`, no fetch) so the workstream record can be created
      // immediately in a `creating` state. The slow `git worktree add` then runs
      // non-blocking in the background.
      let effectiveDirectory = payload.directory;
      if (needsWorktree) {
        if (!payload.worktreeBranch) {
          alert("A branch name is required to create a worktree workstream.");
          return null;
        }
        try {
          const derived = await invoke<{ path: string; exists: boolean }>(
            "derive_worktree_path",
            {
              projectDirectory: payload.directory,
              branchName: payload.worktreeBranch,
            },
          );
          if (derived.exists) {
            alert(
              `Cannot create worktree: a directory already exists at\n${derived.path}`,
            );
            return null;
          }
          effectiveDirectory = derived.path;
        } catch (e) {
          const msg =
            typeof e === "string" ? e : (e as Error)?.message || String(e);
          alert(`Failed to prepare worktree: ${msg}`);
          return null;
        }
      }

      // The topic first: one that can't be made stops the create, rather than
      // leaving a workstream somewhere you didn't pick.
      let topicId = payload.topicId;
      if (payload.newTopicName) {
        try {
          topicId = (await topicsPort.create(payload.newTopicName)).id;
        } catch (e) {
          alert(`Could not create the topic: ${typeof e === "string" ? e : (e as Error)?.message || String(e)}`);
          return null;
        }
      }

      let result;
      try {
        result = await createWorkstreamFlow(backend, {
          name: payload.name,
          directory: payload.directory,
          projectId: payload.projectId,
          workstreamType: payload.workstreamType,
          worktreeBranch: payload.worktreeBranch,
          baseBranch: payload.baseBranch,
          sessionChoice: presetSessionId ? "existing" : "new",
          pullBaseFirst: payload.pullBaseFirst,
          effectiveDirectory,
          initialStatus: needsWorktree ? "creating" : "active",
          firstTile: payload.firstTile,
          topicId,
        });
      } catch (e) {
        const msg =
          typeof e === "string" ? e : (e as Error)?.message || String(e);
        alert(`Failed to create workstream: ${msg}`);
        return null;
      }

      const { workstream: ws, pinnedTile: tile } = result;
      // A new session in a topic starts with what the topic knows.
      if (topicId && !presetSessionId && payload.firstTile !== "pair_pilot") {
        await topicsPort.giveContext(ws.id, tile.id).catch((e) => console.error("Failed to pass on the topic's log:", e));
      }

      // If a session was pre-selected, bake its id into the tile config now so
      // the tile mounts already linked and the poller takes the fast path.
      if (presetSessionId) {
        try {
          const cfg = JSON.parse(tile.config_json || "{}");
          cfg.copilot_session_id = presetSessionId;
          cfg.resume_by_id = presetSessionId;
          cfg.is_resumed = true;
          const newConfig = JSON.stringify(cfg);
          tile.config_json = newConfig;
          await backend.updateTileConfig(tile.id, newConfig);
        } catch {
          /* ignore */
        }
      }

      // Detect git info only when the directory exists already (non-worktree);
      // for a pending worktree the dir doesn't exist yet — it's filled on done.
      if (!needsWorktree) {
        try {
          const { repo, branch } =
            await backend.detectGitInfo(effectiveDirectory);
          if (repo || branch) {
            await backend.updateWorkstream(ws.id, {});
            ws.git_repo = repo;
            ws.git_branch = branch;
          }
        } catch {
          /* ignore */
        }
      }

      setWorkstreams((prev) => [ws, ...prev]);

      if (needsWorktree) {
        // Seed provisioning state and kick off the non-blocking worktree add.
        // Not selected or spawned yet: the row stays in `creating` until the
        // background thread emits a terminal event (the global
        // worktree-progress listener), then it opens (openWhenReadyRef).
        openWhenReadyRef.current.set(ws.id, activeWsIdRef.current);
        fireCreateWorktree(ws.id, {
          projectDirectory: payload.directory,
          branchName: payload.worktreeBranch!,
          baseBranch: payload.baseBranch ?? null,
          pullBaseFirst: payload.pullBaseFirst ?? false,
        });
        return { ws, tile, effectiveDirectory, pendingProvision: true };
      }

      setActiveWsId(ws.id);
      setTiles([tile]);
      setTileOrder([tile.id]);
      return { ws, tile, effectiveDirectory, pendingProvision: false };
    },
    [backend, topicsPort, fireCreateWorktree],
  );

  // Global listener for id-keyed worktree provisioning progress. Routes each
  // event through the pure reducer to update the per-ws provisioning state,
  // and on a terminal state flips the workstream row's status (creating →
  // active / create_failed; archiving → archived) and persists it.
  useEffect(() => {
    const unlisten = listen<WorktreeProgressEvent>(
      "worktree-progress",
      (event) => {
        const ev = event.payload;
        if (!ev || !ev.workstreamId) return;
        setProvisioning((prev) => {
          const cur =
            prev.get(ev.workstreamId) ??
            (ev.op === "archive"
              ? initialArchivingState()
              : initialCreatingState());
          const next = applyWorktreeEvent(cur, ev);
          if (next === cur) return prev;
          const map = new Map(prev);
          map.set(ev.workstreamId, next);
          // On a terminal state, reflect it on the workstream row.
          if (
            cur.status !== next.status &&
            (next.status === "active" ||
              next.status === "create_failed" ||
              next.status === "archived")
          ) {
            inFlightRef.current.delete(ev.workstreamId);
            setWorkstreams((wsPrev) =>
              wsPrev.map((w) =>
                w.id === ev.workstreamId ? { ...w, status: next.status } : w,
              ),
            );
            backend
              .updateWorkstream(ev.workstreamId, { status: next.status })
              .catch(() => {});
          }
          return map;
        });
      },
    );
    return () => {
      unlisten.then((f) => f()).catch(() => {});
    };
  }, [backend]);

  const handleCreateWorkstream = useCallback(
    async (
      name: string,
      directory: string,
      opts: {
        projectId?: string;
        workstreamType: string;
        worktreeBranch?: string;
        sessionChoice?: "new" | "existing";
        baseBranch?: string;
        pullBaseFirst?: boolean;
        parentFolder?: string;
        topicId?: string;
        newTopicName?: string;
      },
    ) => {
      // No repo: the workstream gets a new empty folder of its own, like one
      // created from the phone, under the same root setting.
      if (opts.workstreamType === "standalone") {
        const root = opts.parentFolder?.trim() || standaloneRoot;
        try {
          directory = await createStandaloneFolder({
            root,
            name,
            homeDir: () => homeDir(),
            createDirectory: (path) => backend.createDirectory(path),
          });
        } catch (e) {
          alert(`Could not create the workstream's folder: ${typeof e === "string" ? e : (e as Error)?.message || String(e)}`);
          return;
        }
        if (root !== standaloneRoot) {
          setStandaloneRoot(root);
          void saveCompanionSettings(tauriSettingsStore, { folderRoot: root }).catch(() => {});
        }
      }
      const payload: PendingCreate = {
        name,
        directory,
        projectId: opts.projectId,
        workstreamType: opts.workstreamType as PendingCreate["workstreamType"],
        worktreeBranch: opts.worktreeBranch,
        baseBranch: opts.baseBranch,
        pullBaseFirst: opts.pullBaseFirst,
        topicId: opts.topicId,
        newTopicName: opts.newTopicName,
      };

      if (opts.sessionChoice === "existing") {
        // Defer WS creation until the user actually picks a session. This
        // avoids registering a no-session tile with the poller and prevents
        // the wrong-link race.
        setPendingCreate(payload);
        setShowWsCreate({ show: false });
        setShowSessionPicker(true);
        return;
      }

      setShowWsCreate({ show: false });
      const created = await doCreateWorkstream(payload, null);
      if (!created) return;
      // A pending worktree provisions in the background and is not selected; its
      // session spawns when the user opens the ready workstream. Skip immediate spawn.
      if (created.pendingProvision) return;

      // New session — spawn agency.exe and register PID correlation with the poller.
      spawnedPtys.current.add(created.tile.id);
      backend
        .spawnCopilotSession(
          created.tile.id,
          created.effectiveDirectory,
          null,
          30,
          120,
          commandForWs(created.ws),
        )
        .catch(() => {
          spawnedPtys.current.delete(created.tile.id);
        });
    },
    [backend, doCreateWorkstream, standaloneRoot],
  );

  const handleRenameWorkstream = useCallback(
    async (id: string, newName: string) => {
      await backend.updateWorkstream(id, { name: newName });
      setWorkstreams((prev) =>
        prev.map((w) => (w.id === id ? { ...w, name: newName } : w)),
      );
    },
    [backend],
  );

  const handleUpdateProject = useCallback(
    async (
      id: string,
      updates: {
        name?: string;
        color?: string;
        copilot_command?: string | null;
        archived?: boolean;
      },
    ) => {
      await backend.updateProject(id, updates);
      setProjects((prev) =>
        prev.map((p) => (p.id === id ? { ...p, ...updates } : p)),
      );
    },
    [backend],
  );

  // Whether the directory is *actually* a git worktree, the check
  // remove_worktree uses: a stored type may be older than the folder.
  const detectWorktree = useCallback(async (ws: Workstream): Promise<boolean> => {
    if (!ws.directory) return false;
    try {
      return !!(await invoke<{ is_worktree: boolean }>("detect_worktree_info", { directory: ws.directory }))?.is_worktree;
    } catch {
      return false;
    }
  }, []);

  const handleArchiveWorkstream = useCallback(
    async (id: string) => {
      const ws = workstreams.find((w) => w.id === id);
      if (!ws) return;

      // The explicit Unarchive action shares the click path's guard rather
      // than keeping a second, unguarded way to do the same thing.
      if (ws.status === "archived") {
        await unarchiveAndOpen(ws);
        return;
      }
      if (!confirmDiscardDirtyFileBuffers("archive workstream")) return;
      const isWorktree = await detectWorktree(ws);
      // Defer to the confirmation dialog (offers worktree deletion).
      setArchiveConfirm({ ws, isWorktree });
    },
    [workstreams, unarchiveAndOpen, detectWorktree, confirmDiscardDirtyFileBuffers],
  );

  const performArchive = useCallback(
    async (ws: Workstream, deleteWorktree: boolean) => {
      const id = ws.id;
      // Archive: close PTYs for tiles in this workstream
      const wsTiles = wsStatesRef.current.get(id)?.tiles ?? [];
      for (const t of wsTiles) {
        spawnedPtys.current.delete(t.id);
        await backend.closeTerminal(t.id).catch(() => {});
      }
      const willRemove = deleteWorktree && !!ws.directory;
      // When deleting the worktree, the row drops into the archived list in an
      // `archiving` sub-state (spinner); the background remove flips it to
      // `archived` (or leaves a non-intrusive warning on failure). Otherwise
      // archive straight to `archived`.
      const archivedStatus = willRemove ? "archiving" : "archived";
      await backend.updateWorkstream(id, { status: "archived" });
      setWorkstreams((prev) =>
        prev.map((w) => (w.id === id ? { ...w, status: archivedStatus } : w)),
      );
      if (activeWsId === id) {
        const remaining = workstreams.filter(
          (w) =>
            w.id !== id && w.status !== "archived" && w.status !== "archiving",
        );
        setActiveWsId(remaining.length > 0 ? remaining[0].id : null);
        setTiles([]);
        setTileOrder([]);
      }
      // Best-effort, non-blocking worktree removal. remove_worktree runs on a
      // background thread and reports via id-keyed worktree-progress events.
      if (willRemove) {
        fireRemoveWorktree(id, ws.directory!);
      }
    },
    [workstreams, activeWsId, backend, fireRemoveWorktree],
  );

  // Close a loaded workstream: stop its inner tiles/processes (kill PTYs,
  // unmount its tile tree) WITHOUT archiving it. The workstream stays in the
  // active list and reverts to the "stopped" (moon) indicator — the same
  // state as a workstream that hasn't been opened yet this session. Reopening
  // it (selecting the row) re-runs the load effect and respawns everything.
  const handleCloseWorkstream = useCallback(
    async (id: string) => {
      // Only a loaded workstream can be closed -- but "loaded" now includes
      // one restored from the last session that has never been visited, which
      // has no wsStates entry. Guarding on wsStates alone would make Close a
      // no-op on exactly the rows the restore feature lights up.
      const isMounted = wsStates.has(id);
      if (!isMounted && !restoredLoadedIds.has(id)) return;
      // Nothing is mounted in the restored-but-unvisited case, so there are no
      // dirty buffers to lose and no PTYs to reap -- skip straight to clearing
      // the flag rather than prompting about work that cannot exist.
      if (isMounted && !confirmDiscardDirtyFileBuffers("close workstream")) return;

      const st = wsStates.get(id);
      const wsTiles = st?.tiles ?? [];
      for (const t of wsTiles) {
        spawnedPtys.current.delete(t.id);
        await backend.closeTerminal(t.id).catch(() => {});
      }

      // If it was the active workstream, deselect FIRST so the load effect
      // doesn't immediately re-load/respawn it. Matches "not opened on start"
      // semantics. Do NOT call setTiles/setTileOrder here — those route through
      // updateActiveState, which would re-insert this id into wsStates (its
      // activeWsId closure still points at `id`), leaving the row falsely
      // "loaded". Removing the wsStates entry below is sufficient; `tiles` is
      // derived from the active workstream, which is now none.
      if (activeWsId === id) {
        setActiveWsId(null);
      }

      // Remove from the loaded map — this unmounts the workstream's TileGrid
      // and flips its sidebar row back to the "stopped" (moon) indicator.
      setWsStates((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Map(prev);
        next.delete(id);
        return next;
      });

      // Closing is the user saying "not this one any more", so it must not
      // come back loaded next launch. Both halves are needed: the persisted
      // flag for the next start, and the restored set for this one -- a
      // workstream restored but never visited has no wsStates entry to
      // delete, and would otherwise stay lit in the sidebar after closing.
      void backend.setWorkstreamLoaded(id, false).catch(() => {});
      setRestoredLoadedIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    },
    [wsStates, restoredLoadedIds, activeWsId, backend, confirmDiscardDirtyFileBuffers],
  );

  // ── Topics and starting workstreams (ADR 063) ─────────────────────────
  const reloadWorkstreams = useCallback(async () => {
    const list = await backend.listWorkstreams();
    workstreamsRef.current = list;
    setWorkstreams(list);
  }, [backend]);

  /** Opens a workstream over whatever is showing, a topic page included. */
  const openWorkstream = useCallback((id: string) => {
    setTopicPage(null);
    selectWorkstream(id);
  }, [selectWorkstream]);

  /** Shows a workstream that was just started, and starts its agent. */
  const openStarted = useCallback((started: StartedWorkstream, select: boolean) => {
    void reloadWorkstreams().then(async () => {
      await mountWorkstream(started.workstreamId);
      if (!select) return;
      setTopicPage(null);
      setActiveWsId(started.workstreamId);
    }).catch((e) => console.error("Failed to open the new workstream:", e));
  }, [reloadWorkstreams, mountWorkstream]);

  useEffect(() => {
    if (!agentChange) return;
    const { action, id } = agentChange;
    if (action === "started") { void mountWorkstream(id); return; }
    // A copied conversation that didn't open was taken back out.
    for (const tile of wsStatesRef.current.get(id)?.tiles ?? []) spawnedPtys.current.delete(tile.id);
    setWsStates((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Map(prev);
      next.delete(id);
      return next;
    });
    setActiveWsId((active) => (active === id ? null : active));
  }, [agentChange, mountWorkstream]);

  // Agents that still had to start when the app last closed.
  const resumedStarts = useRef(false);
  useEffect(() => {
    if (resumedStarts.current || workstreams.length === 0) return;
    resumedStarts.current = true;
    void topicsPort.waitingToStart().then((ids) => {
      for (const id of ids) if (workstreamsRef.current.some((w) => w.id === id && w.status === "active")) void mountWorkstream(id);
    }).catch((e) => console.error("Failed to resume starting workstreams:", e));
  }, [workstreams, topicsPort, mountWorkstream]);

  /** A workstream's Copilot tile that has a conversation, preferring `tileId`. */
  const sessionTileOf = useCallback(async (wsId: string, tileId?: string | null) => {
    const sessions = (await backend.listTiles(wsId)).filter((t) => t.tile_type === "copilot_session").map((tile) => {
      const config = JSON.parse(tile.config_json || "{}") as { copilot_session_id?: string; resume_by_id?: string; cwd?: string };
      return { tile, cwd: config.cwd, sessionId: config.copilot_session_id || config.resume_by_id || null };
    });
    return tileId ? sessions.find((s) => s.tile.id === tileId) ?? null : sessions.find((s) => s.sessionId) ?? null;
  }, [backend]);

  /** Tiles found without a process at the last look. */
  const endedTiles = useRef(new Set<string>());
  const agentAsks = useAgentAsks(topicsPort, {
    async stateOf(ask) {
      const found = await sessionTileOf(ask.workstreamId, ask.tileId);
      if (!found || !spawnedPtys.current.has(found.tile.id)) return "stopped";
      const id = found.tile.id;
      const state = found.sessionId ? await topicsPort.agentState(id, found.sessionId) : "busy";
      if (state === "stopped") {
        // Ended, unless it is only being started or restarted right now.
        const restarting = (window as unknown as { __wsIntentionalRestartIds?: Set<string> }).__wsIntentionalRestartIds?.has(id);
        if (restarting || !endedTiles.current.has(id)) { endedTiles.current.add(id); return "busy"; }
        endedTiles.current.delete(id);
        spawnedPtys.current.delete(id);
        forgetDraft(id);
        return "stopped";
      }
      endedTiles.current.delete(id);
      return hasDraft(id) ? "typing" : state;
    },
    async type(ask) {
      const running = await whileHoldingInput(ask.tileId!, async () => {
        // Checked again now that nothing you type can come in between.
        if ((await this.stateOf(ask)) !== "idle") return true;
        // Marked first: typing it twice is worse than starting without a brief.
        await topicsPort.markSending(ask.id);
        try {
          await backend.writeToTerminal(ask.tileId!, ask.data.prompt!);
          // As its own keystroke, after the text has settled: together, the CLI
          // takes the Enter as part of a paste.
          await new Promise((resolve) => setTimeout(resolve, 500));
          await backend.writeToTerminal(ask.tileId!, "\r");
        } catch {
          return false;
        }
        await topicsPort.markAsked(ask.id);
        return true;
      });
      if (running) return;
      // Its process had ended: start the session with it instead.
      spawnedPtys.current.delete(ask.tileId!);
      await this.startWith(ask);
    },
    async startWith(ask) {
      const found = await sessionTileOf(ask.workstreamId, ask.tileId);
      if (!found) throw new Error("The session it was meant for is no longer open here.");
      // Opened meanwhile: it is asked like any running session.
      if (spawnedPtys.current.has(found.tile.id)) return;
      // Taken before anything is awaited, so opening the workstream now can't
      // start a second process for the tile.
      spawnedPtys.current.add(found.tile.id);
      try {
        await topicsPort.queueAsk(ask.id, found.tile.id);
        await mountWorkstream(ask.workstreamId);
        await backend.spawnCopilotSession(found.tile.id, found.cwd || defaultRootDir(), found.sessionId, 30, 120, commandForWsId(ask.workstreamId));
      } catch (error) {
        spawnedPtys.current.delete(found.tile.id);
        throw error;
      }
    },
  });

  const openBranchOff = useCallback(async (wsId: string, tileId?: string) => {
    const ws = workstreamsRef.current.find((w) => w.id === wsId);
    const found = await sessionTileOf(wsId, tileId);
    if (!ws || !found?.sessionId) {
      window.alert("This workstream has no Copilot conversation to start from yet. From Pair Pilot, switch the tile to a Copilot session first.");
      return;
    }
    setStartDialog({ topicId: ws.topic_id, parent: { workstreamId: wsId, tileId: found.tile.id, name: ws.name } });
  }, [sessionTileOf]);

  const refreshAsks = agentAsks.refresh;
  const pipelineTemplates = useCallback(() => backend.pipelines().templates(), [backend]);
  const pipelinePort = useMemo(() => backend.pipelines(), [backend]);
  const pipelineState = usePipelineHeadlines(pipelinePort);
  const pipelineHeadlineMap = pipelineState.headlines;
  const startFromDialog = useCallback(async (options: StartOptions) => {
    if (options.parentWorkstreamId && options.mode !== "fork") await topicsPort.askForBrief(options);
    else openStarted(await topicsPort.start(options), !options.parentWorkstreamId);
    setStartDialog(null);
    await refreshAsks();
  }, [topicsPort, openStarted, refreshAsks]);

  const briefInstead = async (ask: AgentAsk) => {
    try {
      await topicsPort.askForBrief({ ...ask.data.options!, mode: "brief" });
      await topicsPort.dismissAsk(ask.id);
    } catch (error) {
      window.alert(error instanceof Error ? error.message : String(error));
    }
    await refreshAsks();
  };

  const startFinish = async (wsId: string) => {
    const ws = workstreams.find((w) => w.id === wsId);
    if (!ws) return;
    const found = await sessionTileOf(wsId);
    // No agent to ask: you can still write what to keep yourself.
    if (!found) { setFinishing({ ws, isWorktree: await detectWorktree(ws), proposal: { outcome: "", entries: [], links: [] }, askId: null }); return; }
    await topicsPort.askToFinish(wsId, found.tile.id).catch((e: unknown) => window.alert(e instanceof Error ? e.message : String(e)));
    await refreshAsks();
  };
  const reviewFinish = async (ask: AgentAsk) => {
    const ws = workstreams.find((w) => w.id === ask.workstreamId);
    if (ws && ask.data.proposal) setFinishing({ ws, isWorktree: await detectWorktree(ws), proposal: ask.data.proposal, askId: ask.id });
  };

  const moveWorkstream = useCallback(async (wsId: string, to: { topicId: string } | { newTopic: string }) => {
    const topicId = "topicId" in to ? to.topicId : (await topicsPort.create(to.newTopic)).id;
    await topicsPort.moveWorkstream(wsId, topicId);
    await Promise.all([reloadWorkstreams(), refreshTopics()]);
  }, [topicsPort, reloadWorkstreams, refreshTopics]);

  // Topics follow their workstreams: names, archiving and removal change them.
  const topicsKey = workstreams.map((w) => `${w.id}:${w.topic_id}:${isArchived(w) ? 1 : 0}:${w.name}`).join("|");
  useEffect(() => { void refreshTopics(); }, [topicsKey, refreshTopics]);
  const shownTopic = topicPage ? topics.find((t) => t.id === topicPage.id) ?? null : null;

  const handleChangeWorktreeSubmit = useCallback(
    async (
      mode: "switch_existing" | "create_new",
      opts: {
        directory?: string;
        branchName?: string;
        folderName?: string;
        pullBaseFirst?: boolean;
      },
    ) => {
      if (!changeWorktreeTarget) return;

      const willCreate = mode === "create_new";
      if (willCreate) {
        setWorktreeOverlay({
          title: `Creating worktree for "${opts.branchName ?? ""}"…`,
        });
      }
      let workstream;
      try {
        ({ workstream } = await backend.changeWorkstreamWorktree(
          changeWorktreeTarget.id,
          mode,
          opts,
        ));
      } finally {
        if (willCreate) setWorktreeOverlay(null);
      }
      const updatedTiles = await backend.listTiles(workstream.id);
      const updatedTilesById = new Map(
        updatedTiles.map((tile) => [tile.id, tile]),
      );

      setWsStates((prev) => {
        const current = prev.get(workstream.id);
        if (!current) return prev;
        const next = new Map(prev);
        next.set(workstream.id, {
          ...current,
          tiles: current.tiles.map(
            (tile) => updatedTilesById.get(tile.id) ?? tile,
          ),
        });
        return next;
      });

      // Intentionally do NOT restart any tiles here. The Rust command has
      // already rewritten each restartable tile's config_json.cwd, so the new
      // directory will take effect on the next manual restart / app relaunch.
      // Restarting on worktree-switch was killing scrollback for no benefit
      // (cd inside the running session must be done by the user / agent).

      const latestWorkstreams = await backend.listWorkstreams();
      setWorkstreams((prev) => {
        const latestById = new Map(latestWorkstreams.map((ws) => [ws.id, ws]));
        latestById.set(workstream.id, workstream);
        const ordered = prev
          .map((ws) => latestById.get(ws.id))
          .filter((ws): ws is Workstream => Boolean(ws));
        for (const ws of latestWorkstreams) {
          if (!ordered.some((existing) => existing.id === ws.id))
            ordered.push(ws);
        }
        return ordered;
      });

      setChangeWorktreeTarget(null);
      console.info(
        `Changed worktree for ${workstream.name} (tiles left running; new dir applies on next restart).`,
      );
    },
    [backend, changeWorktreeTarget],
  );

  const addTile = useCallback(
    async (tileType: TileType, extraConfig?: Record<string, string>, opts?: { initialPrompt?: string; title?: string }) => {
      if (!activeWsId) return;
      // Hidden features (sunset flags) cannot be created from any path:
      // menu, shortcut or programmatic.
      if (!isTileTypeEnabled(tileType)) return;
      const ws = workstreams.find((w) => w.id === activeWsId);
      const cwd = ws?.directory || defaultRootDir();
      const command =
        wsCommands.current.get(activeWsId) || defaultTerminalCommand();

      const typeLabels: Record<TileType, string> = {
        terminal: terminalTileLabel(),
        copilot_session: "Copilot",
        pipeline: "Pipeline",
        file_viewer: "Viewer",
        file_explorer: "Repo",
        code_viewer: "Code",
        doc_viewer: "Doc",
        session_meta: "Meta-session",
        workbench: "Bench",
        plan: "Plan",
        code_review: "Code Review",
        debug_walkthrough: "Walkthrough",
        loop_control: "Goal Loop",
        diagram: "Diagram",
        periodic_session: "Periodic",
        pair_pilot: "Pair Pilot",
      };
      // Count by sub-shell (PowerShell vs WSL) so each gets its own
      // numbered sequence.
      const isWsl = tileType === "terminal" && extraConfig?.shell === "wsl";
      let tileCount: number;
      if (tileType === "terminal") {
        tileCount = tiles.filter((t) => {
          if (t.tile_type !== "terminal") return false;
          try {
            const c = JSON.parse(t.config_json || "{}");
            const wsl =
              c.shell === "wsl" ||
              (typeof c.command === "string" &&
                c.command.toLowerCase().includes("wsl"));
            return wsl === isWsl;
          } catch {
            return !isWsl;
          }
        }).length;
      } else {
        tileCount = tiles.filter((t) => t.tile_type === tileType).length;
      }
      let config: string;
      let title: string;

      if (tileType === "terminal") {
        // `command` is null on unix so no shell is persisted and the backend
        // resolves $SHELL at spawn/restore time.
        const shellCmd = isWsl ? "wsl.exe" : (command ?? undefined);
        config = createTerminalConfig(cwd, shellCmd);
        title = isWsl
          ? `WSL ${tileCount + 1}`
          : `${typeLabels[tileType]} ${tileCount + 1}`;
      } else if (tileType === "copilot_session") {
        const wsName = ws?.name || "ws";
        const sessionName = `${wsName}/${tileCount + 1}`;
        config = createCopilotSessionConfig(sessionName, cwd);
        title = sessionName;
      } else if (extraConfig) {
        config = JSON.stringify(extraConfig);
        title = extraConfig.filePath
          ? extraConfig.filePath.split("\\").pop() ||
            `${typeLabels[tileType]} ${tileCount + 1}`
          : `${typeLabels[tileType]} ${tileCount + 1}`;
      } else {
        config = "{}";
        title = `${typeLabels[tileType]} ${tileCount + 1}`;
      }
      if (opts?.title) title = opts.title;

      const tile = await backend.createTile(
        activeWsId,
        tileType,
        title,
        config,
      );

      upsertTileLocally(tile);
      // Persist new layout order (tileOrder closure is the active state at call time).
      backend.updateLayout(activeWsId, {
        tile_order_json: JSON.stringify([...tileOrder, tile.id]),
      });

      // Spawn PTY for terminal and copilot_session tiles
      if (tileType === "terminal") {
        spawnedPtys.current.add(tile.id);
        const shellCmd =
          extraConfig?.shell === "wsl" ? "wsl.exe" : (command ?? undefined);
        await backend.spawnTerminal(tile.id, cwd, shellCmd, undefined, 30, 120);
      } else if (tileType === "copilot_session") {
        spawnedPtys.current.add(tile.id);
        // Spawn agency.exe directly — new session, no resume
        await backend.spawnCopilotSession(
          tile.id,
          cwd,
          null,
          30,
          120,
          commandForWs(ws),
          opts?.initialPrompt ?? null,
        );
      }

      setFocusedIndex(tileOrder.length);
      return tile;
    },
    [
      activeWsId,
      workstreams,
      tiles,
      tileOrder,
      backend,
      upsertTileLocally,
      setFocusedIndex,
    ],
  );

  const closeTile = useCallback(
    async (tileId: string) => {
      // Pinned tiles cannot be closed.
      const t = tiles.find((x) => x.id === tileId);
      if (t) {
        try {
          const cfg = JSON.parse(t.config_json || "{}");
          if (cfg.pinned) return;
        } catch {
          /* ignore */
        }
      }
      spawnedPtys.current.delete(tileId);
      await backend.closeTerminal(tileId).catch(() => {});
      await backend.deleteTile(tileId);
      setTiles((prev) => prev.filter((t) => t.id !== tileId));
      setTileOrder((prev) => {
        const next = prev.filter((id) => id !== tileId);
        if (activeWsId) {
          backend.updateLayout(activeWsId, {
            tile_order_json: JSON.stringify(next),
          });
        }
        return next;
      });
      if (fullscreenTileId === tileId) {
        setFullscreenTileId(null);
      }
      // If the closed tile was part of side-by-side or pending selection,
      // collapse back to the adaptive grid.
      updateActiveState((s) => {
        const inSelection = s.selectedForSideBySide.has(tileId);
        const inSbs = s.sideBySideTileIds?.includes(tileId) ?? false;
        if (!inSelection && !inSbs) return s;
        const nextSel = new Set(s.selectedForSideBySide);
        nextSel.delete(tileId);
        return {
          ...s,
          selectedForSideBySide: nextSel,
          sideBySideTileIds: inSbs ? null : s.sideBySideTileIds,
        };
      });
    },
    [activeWsId, fullscreenTileId, backend, tiles, updateActiveState],
  );

  // Resume an existing Copilot session by creating a copilot_session tile with --resume
  const resumeExistingSession = useCallback(
    async (session: CopilotSession) => {
      if (!activeWsId) return;
      const ws = workstreams.find((w) => w.id === activeWsId);
      const cwd = session.cwd || ws?.directory || "C:\\";
      const sessionName = session.summary || session.session_id.slice(0, 8);

      // Build config that uses --resume with the session ID
      const config = JSON.stringify({
        session_name: sessionName,
        copilot_session_id: session.session_id,
        command_template: "agency copilot --yolo",
        cwd,
        is_resumed: true,
        resume_by_id: session.session_id,
        created_at: session.created_at || new Date().toISOString(),
      });

      const tile = await backend.createTile(
        activeWsId,
        "copilot_session",
        sessionName,
        config,
      );

      setTiles((prev) => [...prev, tile]);
      setTileOrder((prev) => {
        const next = [...prev, tile.id];
        backend.updateLayout(activeWsId, {
          tile_order_json: JSON.stringify(next),
        });
        return next;
      });

      spawnedPtys.current.add(tile.id);
      // Spawn agency.exe directly with --resume
      await backend.spawnCopilotSession(
        tile.id,
        cwd,
        session.session_id,
        30,
        120,
        commandForWsId(activeWsId),
      );
      setFocusedIndex(tileOrder.length);
    },
    [activeWsId, workstreams, tileOrder.length, backend],
  );

  // Listen for tile-created events emitted by the Rust backend (e.g. when
  // `create_tile` is invoked from a skill or any other source). Idempotent via
  // upsertTileLocally.
  useEffect(() => {
    const unsubPromise = listen<Tile>("tile-created", (event) => {
      upsertTileLocally(event.payload);
    });
    return () => {
      unsubPromise
        .then((u) => u())
        .catch(() => {
          /* ignore */
        });
    };
  }, [upsertTileLocally]);

  const changeWorktreeTiles = useMemo(() => {
    if (!changeWorktreeTarget) return [];
    return wsStates.get(changeWorktreeTarget.id)?.tiles ?? [];
  }, [changeWorktreeTarget, wsStates]);

  // Per-workstream linked-session ids. Every mounted workstream's tiles
  // need their *own* list — passing the active workstream's list to all
  // mounted grids makes hidden SessionMetaTiles reset their browse state
  // (keyed on the linked-session list) whenever the user switches
  // workstreams, surfacing as an empty session-state folder on return.
  const linkedSessionIdsByWs = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const [wsId, st] of wsStates.entries()) {
      map.set(wsId, deriveLinkedSessionIds(st.tiles));
    }
    return map;
  }, [wsStates]);

  // Workstreams the sidebar should show as loaded: the ones restored from the
  // last session plus the ones mounted since. A restored workstream has no
  // entry in wsStates until it is visited, so deriving this from wsStates
  // alone would make the restored set invisible until each row was clicked.
  const loadedWsIds = useMemo(
    () => visiblyLoadedIds(restoredLoadedIds, wsStates.keys()),
    [restoredLoadedIds, wsStates],
  );

  // ── Phone companion (ADR 033) ──────────────────────────────────────────
  // Copilot session tiles per workstream: live for mounted ones, from the
  // saved tiles for the rest (read without mounting). Re-read whenever the
  // mounted set changes, so closing a workstream publishes its tiles as they
  // are now, not as they were when last read.
  const [savedTiles, setSavedTiles] = useState<ReadonlyMap<string, Tile[]>>(new Map());
  // The session poller linked a tile to its Copilot session natively (any
  // workstream, on screen or not), so phone-started sessions can be resumed.
  useEffect(() => {
    const unlisten = listen<Tile>("tile-updated", (event) => {
      const tile = event.payload;
      upsertTileLocally(tile);
      setSavedTiles((prev) => {
        const tiles = prev.get(tile.workstream_id);
        if (!tiles?.some((t) => t.id === tile.id)) return prev;
        const next = new Map(prev);
        next.set(tile.workstream_id, tiles.map((t) => (t.id === tile.id ? tile : t)));
        return next;
      });
    });
    return () => { void unlisten.then((dispose) => dispose()).catch(() => {}); };
  }, [upsertTileLocally]);
  const companionWorkstreamIds = workstreams.filter((w) => w.status !== "archived").map((w) => w.id).join(",");
  const mountedWorkstreamIds = [...wsStates.keys()].sort().join(",");
  useEffect(() => {
    if (!companionReady) return;
    let cancelled = false;
    const ids = companionWorkstreamIds ? companionWorkstreamIds.split(",") : [];
    void Promise.all(ids.map(async (id) => {
      const tiles = await backend.listTiles(id).catch(() => [] as Tile[]);
      return [id, tiles] as const;
    })).then((entries) => { if (!cancelled) setSavedTiles(new Map(entries)); });
    return () => { cancelled = true; };
  }, [backend, companionReady, companionWorkstreamIds, mountedWorkstreamIds]);
  // Every workstream's tiles: live for mounted ones, saved for the rest.
  const companionSessionTiles = useMemo(() => {
    const tiles = new Map(savedTiles);
    for (const [id, state] of wsStates) tiles.set(id, state.tiles);
    return tiles as ReadonlyMap<string, Tile[]>;
  }, [savedTiles, wsStates]);
  const companionSessionCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const [id, tiles] of companionSessionTiles) {
      counts.set(id, tiles.filter((t) => t.tile_type === "copilot_session").length);
    }
    return counts as ReadonlyMap<string, number>;
  }, [companionSessionTiles]);
  // Pair Pilot in the workstream list: which rows have a pairing, and which pair mid-turn (green dot).
  const runningPairTiles = useSyncExternalStore(pairRunning.subscribe, pairRunning.ids);
  const pairWorkstreams = useMemo(() => runningWorkstreams(companionSessionTiles, runningPairTiles), [companionSessionTiles, runningPairTiles]);

  // ── Feature runs (ADR 049) ──────────────────────────────────────────
  const [featureRuns, setFeatureRuns] = useState<FeatureRun[]>([]);
  useEffect(() => {
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => { void backend.listFeatureRuns().then(setFeatureRuns).catch(() => {}); };
    refresh();
    const unlisten = listen("feature-run", () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(refresh, 100);
    });
    return () => {
      if (debounce) clearTimeout(debounce);
      void unlisten.then((dispose) => dispose());
    };
  }, [backend]);
  const featureRunSidebar = useMemo(() => sidebarRuns(featureRuns), [featureRuns]);
  /** What the phone may message: session tiles, and each live run's thread. */
  const companionPublishTiles = useMemo(() => {
    const tiles = new Map(companionSessionTiles);
    for (const [ws, threads] of featureRunThreadTiles(featureRuns)) tiles.set(ws, [...(tiles.get(ws) ?? []), ...threads]);
    // Each Pipeline workstream's thread: Run now, and its run's gates (ADR 064).
    for (const [ws, threads] of pipelineThreadTiles(workstreams, pipelineState.gates)) tiles.set(ws, [...(tiles.get(ws) ?? []), ...threads]);
    return tiles as ReadonlyMap<string, Tile[]>;
  }, [companionSessionTiles, featureRuns, workstreams, pipelineState.gates]);

  const createWorkstreamForCompanion = useCallback(
    async (name: string, directory: string): Promise<string> => {
      const ws = await backend.createWorkstream(name, directory, { workstreamType: "standalone" });
      // The same request's next action reads this before React re-renders.
      workstreamsRef.current = [ws, ...workstreamsRef.current];
      setWorkstreams((prev) => [ws, ...prev]);
      return ws.id;
    },
    [backend],
  );

  /**
   * Appends a Copilot session tile to a workstream that may not be the active
   * one, and starts it on the phone's prompt. Tiles and layout are read from
   * the backend because a background mount may not have rendered yet.
   */
  const startSessionForCompanion = useCallback(
    (wsId: string, command: string, prompt: string, guard: () => void, requestId: string): Promise<void> =>
      startPhoneSession(
        {
          backend,
          mount: mountWorkstream,
          workstream: (id) => workstreamsRef.current.find((w) => w.id === id),
          defaultCwd: defaultRootDir,
          onTileCreated: upsertTileLocally,
          onTileRemoved: (tileId) => {
            removeTileLocally(tileId);
            setCompanionSessionsVersion((v) => v + 1);
          },
          onRecorded: () => setCompanionSessionsVersion((v) => v + 1),
          markSpawned: (tileId) => { spawnedPtys.current.add(tileId); },
          unmarkSpawned: (tileId) => { spawnedPtys.current.delete(tileId); },
          spawn: async (tileId, cwd, cmd, text) => { await backend.spawnCopilotSession(tileId, cwd, null, 30, 120, cmd, text); },
        },
        { workstreamId: wsId, command, prompt, guard, requestId, now: Date.now() },
      ),
    [backend, mountWorkstream, upsertTileLocally, removeTileLocally],
  );

  /**
   * Goes to the session that sent an agent message (ADR 041): marks it read,
   * closes the Inbox, switches workstream and focuses the tile once its
   * workstream has mounted.
   */
  const pendingTileFocus = useRef<{ wsId: string; tileId: string } | null>(null);
  const applyPendingTileFocus = (states: Map<string, WsState>) => {
    const pending = pendingTileFocus.current;
    const current = pending && states.get(pending.wsId);
    const revealed = current && revealTile(current, pending.tileId);
    if (!pending || !revealed) return;
    pendingTileFocus.current = null;
    setWsStates((prev) => {
      if (!prev.has(pending.wsId)) return prev;
      const next = new Map(prev);
      next.set(pending.wsId, revealTile(prev.get(pending.wsId)!, pending.tileId) ?? prev.get(pending.wsId)!);
      return next;
    });
    // Even when it was already focused: the Inbox took keyboard focus.
    setFocusToken((n) => n + 1);
  };
  const openAgentMessage = useCallback(
    (message: AgentMessage) => {
      if (!message.is_read) void inbox.setRead(message.id, true).catch((error) => console.error("Failed to mark the message read:", error));
      setShowInbox(false);
      const open = (wsId: string, tileId: string) => {
        pendingTileFocus.current = { wsId, tileId };
        if (wsId === activeWsId) applyPendingTileFocus(wsStatesRef.current);
        else selectWorkstream(wsId);
      };
      const runId = featureRunInBody(message.body);
      if (!runId) return open(message.workstream_id, message.tile_id);
      // A run's item opens the run's own workstream at a Plan tile on the
      // run, made when there is none (a run started from the CLI).
      void runInboxTarget({
        getRun: async (id) => (await backend.getFeatureRun(id)).run,
        listTiles: (ws) => backend.listTiles(ws),
        createPlanTile: async (ws) => {
          const tile = await backend.createTile(ws, "plan", "Plan", "{}");
          const layout = await backend.getLayout(ws).catch(() => null);
          const order: string[] = JSON.parse(layout?.tile_order_json || "[]");
          await backend.updateLayout(ws, { tile_order_json: JSON.stringify([...order, tile.id]) }).catch(() => {});
          upsertTileLocally(tile);
          return tile;
        },
      }, runId)
        .then((target) => {
          requestFocusRun(runId, target.tileId);
          open(target.workstreamId, target.tileId);
        })
        .catch((error) => {
          console.error("Couldn't open the run's Plan tile:", error);
          open(message.workstream_id, message.tile_id);
        });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [inbox, activeWsId, selectWorkstream, backend, upsertTileLocally],
  );
  useEffect(() => {
    if (pendingTileFocus.current?.wsId === activeWsId) applyPendingTileFocus(wsStates);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsStates, activeWsId]);

  /**
   * Open in new workstream (ADR 047): the triage's workstream with a Copilot
   * tile resuming its session, made once; then the Inbox closes and it opens.
   */
  const openTriageWorkstream = useCallback(
    async (triageId: string) => {
      await openTriage({
        backend,
        refreshWorkstreams: async () => {
          const list = await backend.listWorkstreams();
          workstreamsRef.current = list;
          setWorkstreams(list);
        },
        onTileCreated: upsertTileLocally,
        select: (id) => { setShowInbox(false); selectWorkstream(id); },
      }, triageId);
      inbox.refresh();
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [backend, inbox, selectWorkstream],
  );

  /**
   * Delivers a phone message to an existing session tile: stops it and
   * resumes the same Copilot session there with the message as its prompt.
   */
  /** What resuming a session in its tile needs: phone messages and scheduled runs (ADR 044) share it. */
  const resumeDeps = useCallback(
    (): ResumeSessionDeps => ({
      backend,
      mount: mountWorkstream,
      workstream: (id) => workstreamsRef.current.find((w) => w.id === id),
      defaultCwd: defaultRootDir,
      isSpawned: (tileId) => spawnedPtys.current.has(tileId),
      markSpawned: (tileId) => { spawnedPtys.current.add(tileId); },
      unmarkSpawned: (tileId) => { spawnedPtys.current.delete(tileId); },
      markIntentionalRestart: (tileId) => { intentionalRestartIds.current.add(tileId); },
      notice: postTileNotice,
      stop: (tileId) =>
        stopSession(
          {
            async watchExit(id) {
              let resolve!: () => void;
              const exited = new Promise<void>((r) => { resolve = r; });
              const unlisten = await listen(`pty-exit-${id}`, () => resolve());
              return { exited, dispose: unlisten };
            },
            write: (id, data) => backend.writeToTerminal(id, data),
            close: (id) => backend.closeTerminal(id),
            delay: (ms) => new Promise((r) => setTimeout(r, ms)),
          },
          tileId,
        ),
      spawn: async (tileId, cwd, command, sessionId, prompt) => {
        await backend.spawnCopilotSession(tileId, cwd, sessionId, 30, 120, command, prompt);
      },
      onRecorded: () => setCompanionSessionsVersion((v) => v + 1),
    }),
    [backend, mountWorkstream],
  );
  /** A phone message to a Periodic session tile runs its next headless turn (ADR 046); set below. */
  const periodicPhoneReply = useRef<((target: { workstreamId: string; tileId: string; linkRevision: string; prompt: string }, guard: () => void) => Promise<void> | null)>(() => null);
  const messageSessionForCompanion = useCallback(
    (
      target: { workstreamId: string; tileId: string; linkRevision: string; prompt: string; command: string },
      guard: () => void,
      requestId: string,
    ): Promise<void> => {
      // A reply in a Pipeline workstream's thread: Run now, or its run's gate (ADR 064).
      if (workstreamOfThread(target.tileId)) {
        return replyToPipeline({
          reply: (ws, text, gate) => backend.pipelines().phoneReply(ws, text, gate),
          currentGate: async (ws) => (await backend.pipelines().runs(ws)).find((r) => r.status !== "done" && r.status !== "stopped")?.engine.gate?.id ?? null,
        }, target, guard);
      }
      // A reply to a feature run's notification answers or approves it (ADR 049).
      if (runIdOfThread(target.tileId)) {
        return replyToFeatureRun({
          reply: (id, text, gate) => backend.featureRunPhoneReply(id, text, gate),
          currentGate: async (id) => (await backend.getFeatureRun(id)).run.engine.gate?.id ?? null,
        }, target, guard);
      }
      return periodicPhoneReply.current(target, guard) ?? resumePhoneSession(resumeDeps(), { ...target, guard, requestId, now: Date.now() });
    },
    [resumeDeps, backend],
  );

  // ── Periodic Copilot sessions (ADR 044) ────────────────────────────────
  // Closing a tile deletes its schedule, archiving pauses them: re-read when either changes.
  const scheduleRefreshKey = useMemo(() => ({ workstreams, wsStates }), [workstreams, wsStates]);
  const schedules = useSchedules({
    backend,
    ready: companionReady,
    refreshKey: scheduleRefreshKey,
    workstreamName: (id) => workstreamsRef.current.find((w) => w.id === id)?.name,
    isArchived: (id) => {
      const status = workstreamsRef.current.find((w) => w.id === id)?.status;
      return status === "archived" || status === "archiving";
    },
    command: (id) => commandForWsId(id),
    cwd: (id) => workstreamsRef.current.find((w) => w.id === id)?.directory || defaultRootDir(),
    companionOn: isCompanionEnabled,
    onPhonePosted: () => setCompanionSessionsVersion((v) => v + 1),
  });
  const [showSchedules, setShowSchedules] = useState(false);
  /** The schedule form: an existing schedule, or a new Periodic session tile. */
  const [scheduleEditor, setScheduleEditor] = useState<
    | { kind: "edit"; schedule: PeriodicSchedule }
    | { kind: "new-tile"; workstreamId: string }
    | null
  >(null);
  const schedulesByTile = useMemo(
    () => new Map(schedules.schedules.map((s) => [s.tile_id, s])) as ReadonlyMap<string, PeriodicSchedule>,
    [schedules.schedules],
  );
  const scheduledWorkstreamIds = useMemo(
    () => new Set(schedules.schedules.map((s) => s.workstream_id)) as ReadonlySet<string>,
    [schedules.schedules],
  );
  const schedulesRef = useRef(schedules);
  useLayoutEffect(() => {
    schedulesRef.current = schedules;
    periodicPhoneReply.current = (target, guard) => {
      const schedule = schedulesRef.current.schedules.find((s) => s.tile_id === target.tileId);
      if (!schedule) return null;
      return replyToPeriodicSession({
        postApp: (tile, ws, kind, text, at) => backend.companionPostAppMessage(tile, ws, kind, text, at),
        reply: (id, text) => schedulesRef.current.reply(id, text, "phone"),
        onRecorded: () => setCompanionSessionsVersion((v) => v + 1),
      }, schedule, target, guard, Date.now());
    };
  });
  /**
   * Open interactively (ADR 046, US-5): an ordinary Copilot tile in the same
   * workstream resuming the periodic tile's session. While it is open the
   * schedule is paused (`interactive_tile_id`); closing it lets it run again.
   */
  const openInteractively = async (schedule: PeriodicSchedule) => {
    const sessionId = schedule.session_id;
    if (!sessionId || !schedule.session_started) throw new Error("The session starts with the first run; run it once first.");
    if (schedule.last_result === "running") throw new Error("A run is going; open it interactively once it ends.");
    const wsId = schedule.workstream_id;
    const ws = workstreamsRef.current.find((w) => w.id === wsId);
    const cwd = ws?.directory || defaultRootDir();
    const periodicTitle = wsStatesRef.current.get(wsId)?.tiles.find((t) => t.id === schedule.tile_id)?.title;
    const name = `${periodicTitle || promptFirstLine(schedule.prompt) || "Periodic session"} (interactive)`;
    const config = JSON.stringify({
      session_name: name, copilot_session_id: sessionId, cwd, is_resumed: true, resume_by_id: sessionId,
      created_at: new Date().toISOString(),
    });
    const tile = await backend.createTile(wsId, "copilot_session", name, config);
    const order = wsStatesRef.current.get(wsId)?.tileOrder ?? [];
    upsertTileLocally(tile);
    await backend.updateLayout(wsId, { tile_order_json: JSON.stringify([...order.filter((id) => id !== tile.id), tile.id]) });
    spawnedPtys.current.add(tile.id);
    await backend.spawnCopilotSession(tile.id, cwd, sessionId, 30, 120, commandForWsId(wsId));
    await schedules.refresh();
  };
  const openInteractivelyRef = useRef(openInteractively);
  useLayoutEffect(() => { openInteractivelyRef.current = openInteractively; });
  const tileSchedules = useMemo<TileSchedules>(
    () => ({
      byTile: schedulesByTile,
      now: schedules.now,
      openEditor: (tileId) => {
        const existing = schedulesByTile.get(tileId);
        if (existing) setScheduleEditor({ kind: "edit", schedule: existing });
      },
      runNow: (id) => schedulesRef.current.runNow(id),
      reply: (id, text) => schedulesRef.current.reply(id, text),
      openInteractively: (schedule) => openInteractivelyRef.current(schedule),
      listRuns: (tileId) => backend.listPeriodicRuns(tileId),
    }),
    [schedulesByTile, schedules.now, backend],
  );
  const saveSchedule = async (draft: ScheduleDraft) => {
    const target = scheduleEditor;
    if (!target) return;
    if (target.kind === "edit") await schedules.edit(target.schedule.id, draft);
    else {
      // A Periodic session tile: no terminal, nothing started; its session id
      // is assigned now and the first run creates the session (ADR 046).
      const tile = await addTile("periodic_session", undefined, { title: promptFirstLine(draft.prompt).slice(0, 60) || "Periodic session" });
      if (!tile) throw new Error("Select a workstream to add the tile to.");
      try {
        await schedules.create(tile.id, target.workstreamId, draft, crypto.randomUUID());
      } catch (error) {
        await backend.deleteTile(tile.id).catch(() => {});
        removeTileLocally(tile.id);
        throw error;
      }
    }
    setScheduleEditor(null);
  };
  const scheduleTileTitle = (tileId: string) => {
    for (const tiles of companionSessionTiles.values()) {
      const tile = tiles.find((t) => t.id === tileId);
      if (tile) return tile.title ?? undefined;
    }
    return undefined;
  };

  useCompanionService({
    ready: companionReady,
    sessionsVersion: companionSessionsVersion,
    listSessions: () => backend.companionListSessions(),
    pruneSessions: (now, retentionMs) => backend.companionPruneSessions(now, retentionMs),
    workstreams,
    topics,
    tags,
    loadedIds: loadedWsIds,
    sessionCounts: companionSessionCounts,
    pipelineHeadlines: pipelineHeadlineMap,
    sessionTiles: companionPublishTiles,
    commandFor: commandForWs,
    globalCommand: resolveCopilotCommand(null),
    loadInBackground: mountWorkstream,
    createWorkstreamAt: createWorkstreamForCompanion,
    startSession: startSessionForCompanion,
    messageSession: messageSessionForCompanion,
    createDirectory: (path) => backend.createDirectory(path),
    homeDir: () => homeDir(),
  });

  // Keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const action = parseKeyAction({
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        key: e.key,
        code: e.code,
        activeElement: document.activeElement,
      });

      if (!action) return;

      const orderedTiles = tileOrder
        .map((id) => tiles.find((t) => t.id === id))
        .filter(Boolean);
      const count = orderedTiles.length;

      switch (action.type) {
        case "escape": {
          const active = document.activeElement as HTMLElement;
          if (active && active.closest(".xterm")) {
            active.blur();
            (document.querySelector("#root") as HTMLElement)?.focus();
          }
          break;
        }
        case "focusWorkstreamSearch": {
          e.preventDefault();
          // A token rather than a ref: the sidebar owns its own input, and
          // bumping a number is the same mechanism the tile grid already uses
          // to re-focus after a switch.
          setSearchFocusToken((n) => n + 1);
          break;
        }
        case "navigate": {
          e.preventDefault();
          // Blur current active element so focus moves to new tile
          const active = document.activeElement as HTMLElement;
          if (active && active.blur) active.blur();
          const newIndex = navigateFocus(action.direction, focusedIndex, count);
          setFocusedIndex(newIndex);
          // Focus the new tile's content after React renders
          setTimeout(() => {
            const tileId = orderedTiles[newIndex]?.id;
            if (!tileId) return;
            // Try to focus xterm textarea inside the tile
            const tileEl = document.querySelector(`[data-tile-id="${tileId}"]`);
            if (tileEl) {
              const xterm = tileEl.querySelector(
                ".xterm-helper-textarea",
              ) as HTMLElement;
              if (xterm) {
                xterm.focus();
                return;
              }
              // Or focus first focusable element
              const focusable = tileEl.querySelector(
                "input, textarea, [tabindex]",
              ) as HTMLElement;
              if (focusable) focusable.focus();
            }
          }, 50);
          break;
        }
        case "addTile":
          e.preventDefault();
          if (action.tileType === "copilot_session") {
            setShowSessionPicker(true);
          } else {
            addTile(action.tileType, action.extraConfig);
          }
          break;
        case "closeTile":
          e.preventDefault();
          if (count > 0 && orderedTiles[focusedIndex]) {
            closeTile(orderedTiles[focusedIndex]!.id);
          }
          break;
        case "toggleFullscreen":
          e.preventDefault();
          if (count > 0 && orderedTiles[focusedIndex]) {
            const tid = orderedTiles[focusedIndex]!.id;
            setFullscreenTileId((prev) => (prev === tid ? null : tid));
          }
          break;
        case "toggleSideBySide":
          e.preventDefault();
          // Exits whichever split is active; otherwise picks side by side.
          updateActiveState((st) => toggleSideBySideMode(st, st.sideBySideTileIds ? (st.sideBySideOrientation ?? "vertical") : "vertical"));
          break;
        case "focusTile":
          if (action.index < count) setFocusedIndex(action.index);
          break;
      }
    };

    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [
    tiles,
    tileOrder,
    focusedIndex,
    fullscreenTileId,
    activeWsId,
    addTile,
    closeTile,
    backend,
    toggleSideBySide,
  ]);

  const orderedTiles = tileOrder
    .map((id) => tiles.find((t) => t.id === id))
    .filter(Boolean);
  const focusedTile = orderedTiles[focusedIndex];

  return (
    <TileSchedulesContext.Provider value={tileSchedules}>
    <div
      style={{
        display: "flex",
        width: "100vw",
        height: "100vh",
        background: "#1e1e2e",
        color: "#cdd6f4",
        fontFamily: "'Segoe UI', system-ui, sans-serif",
        overflow: "hidden",
      }}
    >
      {showInbox && (
        <PrInboxModal snapshot={inbox.snapshot} error={inbox.error} loading={inbox.loading}
          onRead={inbox.setRead} onMute={inbox.mute} onResetMutes={inbox.resetMutes}
          onOpenPipelines={() => setShowPipelines(true)}
          syncEvents={syncMonitor.state?.events ?? []}
          onSyncRead={syncMonitor.setRead}
          onTriageNow={async (source) => { await inbox.triageNow(source); }}
          onOpenTriage={openTriageWorkstream}
          onSetMute={inbox.setMute}
          onOpenWorkstream={(id) => { setShowInbox(false); selectWorkstream(id); }}
          onOpenAgentMessage={openAgentMessage}
          onClose={() => setShowInbox(false)} />
      )}
      {showSchedules && (
        <SchedulesModal
          schedules={schedules.schedules}
          now={schedules.now}
          workstreamName={(id) => workstreams.find((w) => w.id === id)?.name ?? "Workstream"}
          tileTitle={scheduleTileTitle}
          runNow={schedules.runNow}
          pause={schedules.pause}
          resume={schedules.resume}
          remove={async (id) => {
            // Deleting a schedule removes its Periodic session tile too (ADR 046).
            const tileId = schedules.schedules.find((s) => s.id === id)?.tile_id;
            await schedules.remove(id);
            if (tileId) removeTileLocally(tileId);
          }}
          edit={(schedule) => setScheduleEditor({ kind: "edit", schedule })}
          onClose={() => setShowSchedules(false)}
        />
      )}
      {scheduleEditor && (
        <ScheduleEditor
          title={scheduleEditor.kind === "new-tile" ? "Periodic session" : "Edit schedule"}
          initial={scheduleEditor.kind === "edit" ? {
            prompt: scheduleEditor.schedule.prompt,
            frequency: scheduleEditor.schedule.frequency,
            notifyInbox: scheduleEditor.schedule.notify_inbox,
            notifyPhone: scheduleEditor.schedule.notify_phone,
          } : undefined}
          onSave={saveSchedule}
          onCancel={() => setScheduleEditor(null)}
        />
      )}
      {showPlanning && <PlanningView planning={planning} onClose={() => setShowPlanning(false)} />}
      {showSync && <SyncPanel monitor={syncMonitor} onClose={() => setShowSync(false)} />}
      {showPipelines && (
        <PipelinesModal pipelines={inbox.snapshot.pipelines ?? []}
          onAdd={inbox.addPipeline} onSetMode={inbox.setPipelineMode} onSetBranches={inbox.setPipelineBranches} onRemove={inbox.removePipeline}
          onSetRepo={inbox.setPipelineRepo}
          onSetTriage={inbox.setPipelineTriage}
          onSetSchedule={inbox.setPipelineSchedule}
          onTriageNow={async (id) => { await inbox.triageNow(id); }}
          triageCap={inbox.snapshot.triage_cap ?? 10}
          onSetTriageCap={inbox.setTriageCap}
          onOpenTriage={async (id) => { setShowPipelines(false); await openTriageWorkstream(id); }}
          onShowInbox={() => { setShowPipelines(false); setShowInbox(true); }}
          repos={projects.filter((p) => !p.archived).map((p) => ({ id: p.id, name: p.name }))}
          onClose={() => setShowPipelines(false)} />
      )}
      <WorkstreamSidebar
        onOpenInbox={() => setShowInbox(true)}
        inboxUnread={countUnreadInbox(inbox.snapshot) + (syncMonitor.state?.events ?? []).filter((e) => !e.is_read).length}
        inboxMuted={!!inbox.snapshot.mute?.muted}
        onOpenPipelines={() => setShowPipelines(true)}
        onOpenPlanning={() => setShowPlanning(true)}
        onOpenSchedules={() => { setShowSchedules(true); void schedules.refresh().catch(() => {}); }}
        scheduledWorkstreamIds={scheduledWorkstreamIds}
        featureRunBadges={featureRunSidebar.badges}
        childOf={featureRunSidebar.childOf}
        onOpenSync={() => setShowSync(true)}
        syncLevel={statusLevel(!!syncMonitor.state?.configured, syncMonitor.state?.problems ?? [])}
        pipelinesError={(inbox.snapshot.pipelines ?? []).some((pipeline) => !!pipeline.error)}
        inboxRepos={inbox.loading ? undefined : inbox.snapshot.repos}
        inboxError={inbox.error}
        onConfigureInbox={inbox.configure}
        projects={projects}
        workstreams={workstreams}
        activeWsId={activeWsId}
        sessionInfoByWs={sessionInfoByWs}
        pairingWsIds={pairWorkstreams.pairing}
        pipelineHeadlines={pipelineHeadlineMap}
        pairRunningWsIds={pairWorkstreams.running}
        loopSummaries={loopSummaries}
        loadedWsIds={loadedWsIds}
        searchFocusToken={searchFocusToken}
        onSelectWorkstream={openWorkstream}
        provisioning={provisioning}
        onRetryCreate={handleRetryCreate}
        onRetryRemove={handleRetryRemove}
        onDiscardWorkstream={handleDiscardWorkstream}
        onOpenTaskBoard={tasksEnabled ? () => setShowTaskBoard(true) : undefined}
        inProgressTasks={
          tasksEnabled ? (
            <InProgressTaskList
              backend={backend}
              workstreams={workstreams}
              activeWsId={activeWsId}
              onOpenWorkstream={selectWorkstream}
              onOpenTask={(taskId) => {
                setFocusTaskId(taskId);
                setShowTaskBoard(true);
              }}
            />
          ) : undefined
        }
        onCreateTaskForWorkstream={
          tasksEnabled
            ? (wsId) => {
                setTaskForWsId(wsId);
                setShowTaskBoard(true);
              }
            : undefined
        }
        onGoToTaskForWorkstream={
          tasksEnabled
            ? (wsId) => {
                const taskId = taskIdByWs.get(wsId);
                if (!taskId) return;
                setFocusTaskId(taskId);
                setShowTaskBoard(true);
              }
            : undefined
        }
        workstreamsWithTasks={workstreamsWithTasks}
        onCreateProject={() => setShowRepoCreate(true)}
        onImportProject={() => setShowProjectCreate(true)}
        onCreateWorkstream={(projectId) =>
          setShowWsCreate({ show: true, projectId })
        }
        onArchiveWorkstream={handleArchiveWorkstream}
        onCloseWorkstream={handleCloseWorkstream}
        onRenameWorkstream={handleRenameWorkstream}
        onUpdateProject={handleUpdateProject}
        topics={topics}
        tags={tags}
        activity={activity}
        onMoveWorkstream={(wsId, topicId) => void moveWorkstream(wsId, { topicId }).catch((e: unknown) => window.alert(e instanceof Error ? e.message : String(e)))}
        onMoveToTopic={(wsId) => setMovingWs(workstreams.find((w) => w.id === wsId) ?? null)}
        onOpenTopic={(id, showArchived) => setTopicPage((prev) => ({ id, showArchived: showArchived ? (prev?.showArchived ?? 0) + 1 : 0 }))}
        onEditTags={() => setEditingTags(true)}
        startArea={
          <>
            <OneBox onStart={async (goal) => { openStarted(await topicsPort.start({ goal }), true); }} />
            <AsksList
              asks={agentAsks.asks}
              nameOf={(id) => workstreams.find((w) => w.id === id)?.name ?? "a workstream"}
              onStartWithoutBrief={(ask) => void topicsPort.startWithoutBrief(ask.id).then((started) => openStarted(started, false)).catch(() => {}).finally(agentAsks.refresh)}
              onStartWithBrief={(ask) => void briefInstead(ask)}
              onReviewFinish={(ask) => void reviewFinish(ask)}
              onDismiss={(ask) => void topicsPort.dismissAsk(ask.id).finally(agentAsks.refresh)}
            />
          </>
        }
        onChangeStatus={async (id, status) => {
          await backend.updateWorkstream(id, { status });
          setWorkstreams((prev) =>
            prev.map((w) => (w.id === id ? { ...w, status } : w)),
          );
        }}
        onBranchOff={(id) => void openBranchOff(id)}
        onFinishWorkstream={(id) => void startFinish(id)}
        onChangeWorktree={(ws) => setChangeWorktreeTarget(ws)}
      />

      <div
        style={{
          flex: 1,
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          minHeight: 0,
        }}
      >
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
            position: "relative",
          }}
        >
          {/*
            Render every loaded workstream in a STABLE position. Only the
            active one is visible. This keeps xterm.js Terminal instances
            and PTYs in sync across switches — no unmount/remount churn.
            Source of truth: wsStates map (one entry per loaded workstream).
          */}
          {shownTopic && (
            <TopicPage
              key={shownTopic.id}
              topic={shownTopic}
              tags={tags}
              projects={projects}
              workstreams={workstreams.filter((w) => w.topic_id === shownTopic.id)}
              allWorkstreams={workstreams}
              statusOf={(ws) =>
                ws.status === "creating" ? "Being created" : ws.status === "create_failed" ? "Couldn't be created"
                  : activity.finished.has(ws.id) ? "Waiting for you" : activity.working.has(ws.id) ? "Working"
                    : pairWorkstreams.running.has(ws.id) ? "Pairing" : loadedWsIds.has(ws.id) ? "Idle" : "Stopped"}
              port={topicsPort}
              onChanged={() => void refreshTopics()}
              onOpenWorkstream={openWorkstream}
              onNewWorkstream={() => setStartDialog({ topicId: shownTopic.id })}
              onOpenLink={(url) => void openUrl(url).catch((e: unknown) => console.error("Couldn't open the link:", e))}
              onClose={() => setTopicPage(null)}
              showArchivedToken={topicPage?.showArchived}
            />
          )}
          {Array.from(wsStates.entries()).map(([wsId, st]) => {
            const isActive = wsId === activeWsId;
            return (
              <div
                key={wsId}
                style={{
                  position: "absolute",
                  inset: 0,
                  display: isActive ? "flex" : "none",
                  flexDirection: "column",
                }}
              >
                <TileGrid
                  tiles={st.tiles}
                  tileOrder={st.tileOrder}
                  focusedIndex={st.focusedIndex}
                  focusToken={focusToken}
                  fullscreenTileId={st.fullscreenTileId}
                  sideBySideTileIds={st.sideBySideTileIds}
                  sideBySideOrientation={st.sideBySideOrientation}
                  sideBySideSplit={st.sideBySideSplit}
                  onResizeSideBySide={isActive ? resizeSideBySide : undefined}
                  selectedForSideBySide={st.selectedForSideBySide}
                  sbsSelectionMode={st.sbsSelectionMode}
                  isVisible={isActive}
                  onToggleSideBySideSelect={
                    isActive ? toggleSideBySideSelect : () => {}
                  }
                  onToggleFullscreen={
                    isActive ? toggleFullscreenForTile : undefined
                  }
                  onShiftSelectTile={isActive ? shiftSelectTile : undefined}
                  onFocusTile={isActive ? setFocusedIndex : () => {}}
                  onCloseTile={isActive ? closeTile : () => {}}
                  workstreamDir={
                    workstreams.find((w) => w.id === wsId)?.directory ||
                    undefined
                  }
                  workstreamId={wsId}
                  onOpenFile={
                    isActive
                      ? (path) => addTile("file_viewer", { filePath: path })
                      : undefined
                  }
                  onLinkSession={
                    isActive
                      ? (tileId) => {
                          setLinkingTileId(tileId);
                          setShowSessionPicker(true);
                        }
                      : undefined
                  }
                  onAutoLink={
                    isActive
                      ? async (tileId, sessionId, summary) => {
                          const tile = tiles.find((t) => t.id === tileId);
                          if (!tile) return;
                          const cfg = JSON.parse(tile.config_json || "{}");
                          if (cfg.copilot_session_id) return;
                          cfg.copilot_session_id = sessionId;
                          cfg.resume_by_id = sessionId;
                          cfg.is_resumed = true;
                          if (summary) cfg.session_name = summary;
                          const newConfig = JSON.stringify(cfg);
                          const newTitle = summary || tile.title;
                          await backend.updateTileConfig(
                            tileId,
                            newConfig,
                            newTitle || undefined,
                          );
                          setTiles((prev) =>
                            prev.map((t) =>
                              t.id === tileId
                                ? {
                                    ...t,
                                    config_json: newConfig,
                                    title: newTitle,
                                  }
                                : t,
                            ),
                          );
                          // Update sidebar info if this is the pinned tile.
                          if (cfg.pinned) {
                            setSessionInfoByWs((prev) => ({
                              ...prev,
                              [wsId]: summary || sessionId.slice(0, 8),
                            }));
                          }
                        }
                      : undefined
                  }
                  onRestart={
                    isActive
                      ? async (tileId) => {
                          const tile = st.tiles.find((t) => t.id === tileId);
                          if (!tile) return;
                          const cfg = JSON.parse(tile.config_json || "{}");
                          const cwd =
                            cfg.cwd ||
                            workstreams.find((w) => w.id === wsId)?.directory ||
                            "C:\\";
                          // Mark "we initiated this" so the PTY-exit handler in
                          // the tile writes [Restarting…] instead of [Session ended].
                          intentionalRestartIds.current.add(tileId);
                          await backend.closeTerminal(tileId).catch(() => {});
                          spawnedPtys.current.add(tileId);
                          try {
                            if (tile.tile_type === "copilot_session") {
                              const sessionId =
                                cfg.copilot_session_id ||
                                cfg.resume_by_id ||
                                null;
                              await backend.spawnCopilotSession(
                                tileId,
                                cwd,
                                sessionId,
                                30,
                                120,
                                commandForWsId(wsId),
                              );
                            } else if (tile.tile_type === "terminal") {
                              await backend.spawnTerminal(
                                tileId,
                                cwd,
                                cfg.command || undefined,
                                undefined,
                                30,
                                120,
                              );
                            }
                          } catch {
                            spawnedPtys.current.delete(tileId);
                            intentionalRestartIds.current.delete(tileId);
                          }
                        }
                      : undefined
                  }
                  onSwitchMode={isActive ? onSwitchModeClick : undefined}
                  onBranchOff={isActive ? (tileId) => void openBranchOff(wsId, tileId) : undefined}
                  onUpdateTileConfig={async (tileId, configJson) => {
                    // Hidden workstreams keep saving too: a Pair Pilot works on
                    // while you look elsewhere (ADR 051).
                    await backend.updateTileConfig(tileId, configJson);
                    setWsStates((prev) => withTileConfig(prev, wsId, tileId, configJson));
                  }}
                  spawnedPtyIds={spawnedPtys.current}
                  linkedSessionIds={linkedSessionIdsByWs.get(wsId) ?? []}
                />
              </div>
            );
          })}
        </div>

        <StatusBar
          quickNote={
            activeWsId ? (
              <WorkstreamQuickNote
                backend={backend}
                workstreamId={activeWsId}
              />
            ) : null
          }
          tileCount={orderedTiles.length}
          focusedLabel={focusedTile?.title || focusedTile?.tile_type || "none"}
          fullscreen={fullscreenTileId !== null}
          sideBySide={sideBySideTileIds !== null}
          sideBySideOrientation={activeState.sideBySideOrientation ?? "vertical"}
          canEnterSideBySide={selectedForSideBySide.size === 2}
          sbsSelectionMode={sbsSelectionMode}
          disabled={!activeWsId}
          workstreamName={
            workstreams.find((w) => w.id === activeWsId)?.name || ""
          }
          onAddSession={() => setShowSessionPicker(true)}
          onAddPeriodicSession={() => { if (activeWsId) setScheduleEditor({ kind: "new-tile", workstreamId: activeWsId }); }}
          onAddTerminal={() => addTile("terminal")}
          onAddWslTerminal={() => addTile("terminal", { shell: "wsl" })}
          onAddExplorer={() => addTile("file_explorer")}
          onAddSessionMeta={() => addTile("session_meta")}
          onAddWorkbench={() => addTile("workbench")}
          onAddPlan={() => addTile("plan")}
          onAddCodeReview={() => addTile("code_review")}
          onAddWalkthrough={() => addTile("debug_walkthrough")}
          onAddLoop={() => addTile("loop_control")}
          onAddDiagram={() => addTile("diagram")}
          onAddPairPilot={() => addTile("pair_pilot")}
          onOpenSettings={() => setShowSettings(true)}
          onToggleFullscreen={() => {
            if (orderedTiles.length > 0 && orderedTiles[focusedIndex]) {
              const tid = orderedTiles[focusedIndex]!.id;
              setFullscreenTileId((prev) => (prev === tid ? null : tid));
            }
          }}
          onToggleSideBySide={toggleSideBySide}
          onToggleSideBySideHorizontal={toggleSideBySideHorizontal}
        />
      </div>

      <SettingsModal
        open={showSettings}
        onClose={() => setShowSettings(false)}
      />
      <ConfirmCloseDialog
        open={confirmCloseOpen}
        onConfirm={handleConfirmClose}
        onCancel={handleCancelClose}
      />

      {/* Session picker modal */}
      {showSessionPicker && (
        <SessionPicker
          activeWorkstreamDir={
            workstreams.find((w) => w.id === activeWsId)?.directory ?? undefined
          }
          onSelect={async (session) => {
            setShowSessionPicker(false);
            // Case A: user started "new WS + existing session" — create the
            // WS now with the picked session id baked into the tile config.
            if (pendingCreate) {
              const payload = pendingCreate;
              setPendingCreate(null);
              const created = await doCreateWorkstream(
                payload,
                session.session_id,
              );
              if (!created) return;
              // Update sidebar info now that we have a real session.
              setSessionInfoByWs((prev) => ({
                ...prev,
                [created.ws.id]:
                  session.summary || session.session_id.slice(0, 8),
              }));
              // Pending worktrees provision in the background; defer spawn.
              if (created.pendingProvision) return;
              spawnedPtys.current.add(created.tile.id);
              backend
                .spawnCopilotSession(
                  created.tile.id,
                  created.effectiveDirectory,
                  session.session_id,
                  30,
                  120,
                  commandForWs(created.ws),
                )
                .catch(() => spawnedPtys.current.delete(created.tile.id));
              return;
            }
            if (linkingTileId) {
              // Link session to existing tile — update config and persist to DB
              const tile = tiles.find((t) => t.id === linkingTileId);
              if (tile) {
                // A tile the phone started now runs a session the phone did
                // not start: it must lose the right to message the phone
                // before anything else changes, or not change at all.
                const cfg = JSON.parse(tile.config_json || "{}");
                cfg.copilot_session_id = session.session_id;
                cfg.resume_by_id = session.session_id;
                cfg.is_resumed = true;
                cfg.session_name =
                  session.summary || session.session_id.slice(0, 8);
                const newConfig = JSON.stringify(cfg);
                const newTitle = session.summary || tile.title;
                // The link, the phone thread and the old session's process change together.
                if (!(await relinkTile(backend, linkingTileId, newConfig, newTitle || undefined, (message) => window.alert(message)))) return;
                setTiles((prev) =>
                  prev.map((t) =>
                    t.id === linkingTileId
                      ? { ...t, config_json: newConfig, title: newTitle }
                      : t,
                  ),
                );
                if (cfg.pinned && activeWsId) {
                  setSessionInfoByWs((prev) => ({
                    ...prev,
                    [activeWsId]:
                      session.summary || session.session_id.slice(0, 8),
                  }));
                }
                if (!spawnedPtys.current.has(linkingTileId)) {
                  const cwd =
                    cfg.cwd ||
                    workstreams.find((w) => w.id === activeWsId)?.directory ||
                    "C:\\";
                  spawnedPtys.current.add(linkingTileId);
                  backend
                    .spawnCopilotSession(
                      linkingTileId,
                      cwd,
                      session.session_id,
                      30,
                      120,
                      commandForWsId(activeWsId),
                    )
                    .catch(() => {
                      spawnedPtys.current.delete(linkingTileId);
                    });
                }
              }
              setLinkingTileId(null);
            } else {
              resumeExistingSession(session);
            }
          }}
          onCreateNew={() => {
            setShowSessionPicker(false);
            // Case A: user wanted "existing session" but changes mind →
            // create the WS now with a new session instead.
            if (pendingCreate) {
              const payload = pendingCreate;
              setPendingCreate(null);
              void (async () => {
                const created = await doCreateWorkstream(payload, null);
                if (!created) return;
                if (created.pendingProvision) return;
                spawnedPtys.current.add(created.tile.id);
                backend
                  .spawnCopilotSession(
                    created.tile.id,
                    created.effectiveDirectory,
                    null,
                    30,
                    120,
                    commandForWs(created.ws),
                  )
                  .catch(() => spawnedPtys.current.delete(created.tile.id));
              })();
              return;
            }
            setLinkingTileId(null);
            addTile("copilot_session");
          }}
          onCancel={() => {
            setShowSessionPicker(false);
            setLinkingTileId(null);
            // If we were mid-create, reopen the create form so the user can
            // adjust their choice instead of losing the entered data.
            if (pendingCreate) {
              setShowWsCreate({
                show: true,
                projectId: pendingCreate.projectId,
              });
              setPendingCreate(null);
            }
          }}
        />
      )}

      {/* Project creation modal */}
      {showProjectCreate && (
        <ProjectCreateForm
          onSubmit={handleCreateProject}
          onCancel={() => setShowProjectCreate(false)}
        />
      )}

      {/* Repo create-new modal */}
      {tasksEnabled && showTaskBoard && (
        <TaskBoard
          backend={backend}
          workstreams={workstreams}
          projects={projects}
          devlogDirectory={getAppSettings().devlogDirectory}
          onOpenWorkstream={selectWorkstream}
          createForWorkstreamId={taskForWsId}
          onCreateForWorkstreamHandled={() => setTaskForWsId(null)}
          focusTaskId={focusTaskId}
          onFocusTaskHandled={() => setFocusTaskId(null)}
          onClose={() => {
            setShowTaskBoard(false);
            setTaskForWsId(null);
            setFocusTaskId(null);
          }}
        />
      )}

      {showRepoCreate && (
        <RepoCreateForm
          onCreated={async (name, directory, color, gitRemote) => {
            await handleCreateProject(name, directory, color, gitRemote);
            setShowRepoCreate(false);
          }}
          onCancel={() => setShowRepoCreate(false)}
        />
      )}

      {/* Workstream creation modal */}
      {showWsCreate.show && (
        <WorkstreamCreateForm
          project={
            showWsCreate.projectId
              ? projects.find((p) => p.id === showWsCreate.projectId)
              : undefined
          }
          projects={projects}
          standaloneRoot={standaloneRoot}
          topics={topics}
          onSubmit={(name, directory, opts) => handleCreateWorkstream(name, directory, opts)}
          onCancel={() => setShowWsCreate({ show: false })}
        />
      )}

      {/* Change worktree modal */}
      {changeWorktreeTarget && (
        <ChangeWorktreeForm
          workstream={changeWorktreeTarget}
          tiles={changeWorktreeTiles}
          projects={projects}
          onSubmit={handleChangeWorktreeSubmit}
          onCancel={() => setChangeWorktreeTarget(null)}
        />
      )}

      {/* Blocking overlay while a worktree is being created (pull + add). */}
      <WorktreeCreationOverlay
        open={worktreeOverlay !== null}
        title={worktreeOverlay?.title ?? ""}
      />

      {/* Archive confirmation (offers worktree deletion). */}
      {archiveConfirm && (
        <ArchiveWorkstreamDialog
          workstreamName={archiveConfirm.ws.name}
          isWorktree={archiveConfirm.isWorktree}
          onCancel={() => setArchiveConfirm(null)}
          onConfirm={(deleteWorktree) => {
            const target = archiveConfirm.ws;
            setArchiveConfirm(null);
            void performArchive(target, deleteWorktree);
          }}
        />
      )}

      {startDialog && (
        <StartDialog
          parent={startDialog.parent}
          topicId={startDialog.topicId}
          topics={topics}
          projects={projects}
          preview={topicsPort.preview}
          onStart={startFromDialog}
          templates={pipelineTemplates}
          onCancel={() => setStartDialog(null)}
        />
      )}
      {finishing && (
        <FinishDialog
          workstreamName={finishing.ws.name}
          topicName={topics.find((t) => t.id === finishing.ws.topic_id)?.name ?? finishing.ws.name}
          proposal={finishing.proposal}
          isWorktree={finishing.isWorktree}
          onSave={async (kept, deleteWorktree) => {
            await topicsPort.finish(finishing.ws.id, kept);
            // Saved and archived; what is left is closing what it had open.
            try {
              await performArchive(finishing.ws, deleteWorktree);
            } catch (e) {
              console.error("Couldn't close the finished workstream:", e);
              await reloadWorkstreams();
            }
            setWorkstreams((prev) => prev.map((w) => (w.id === finishing.ws.id ? { ...w, outcome: kept.outcome || null } : w)));
            setFinishing(null);
            await Promise.all([refreshTopics(), agentAsks.refresh()]);
          }}
          onCancel={() => {
            if (finishing.askId) void topicsPort.dismissAsk(finishing.askId).finally(agentAsks.refresh);
            setFinishing(null);
          }}
        />
      )}
      {movingWs && (
        <MoveDialog
          workstreamName={movingWs.name}
          topicId={movingWs.topic_id}
          topics={topics}
          onMove={async (to) => { await moveWorkstream(movingWs.id, to); setMovingWs(null); }}
          onCancel={() => setMovingWs(null)}
        />
      )}
      {editingTags && (
        <TagsDialog
          tags={tags}
          onRename={(id, name) => topicsPort.renameTag(id, name).then(refreshTopics)}
          onDelete={(id) => topicsPort.deleteTag(id).then(refreshTopics)}
          onCreate={(name) => topicsPort.createTag(name).then(refreshTopics)}
          onClose={() => setEditingTags(false)}
        />
      )}
    </div>
    </TileSchedulesContext.Provider>
  );
}
