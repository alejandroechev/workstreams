// @test-skip: sidebar UI shell, behavior covered by backend tests
import { STATUS_COLORS, type StatusLevel } from "../domain/sync-monitor";
import { useState, useRef, useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import type { Project, Workstream } from "../domain/types";
import type { PrInboxRepo, PrWatchMode } from "../domain/pr-inbox";
import {
  groupByLane,
  laneKey,
  allLanesCollapsed,
  withAllLanes,
  laneLabel,
  laneColor,
  matchesFilter,
  LIST_FILTERS,
  LIST_FILTER_LABELS,
  NO_LANE_ID,
  type ListFilter,
  type WorkLane,
} from "../domain/work-lanes";
import {
  isSearching,
  matchesText,
  matchesElsewhere,
  laneVisibleWhileSearching,
} from "../domain/workstream-search";
import { RepoManagerModal } from "./RepoManagerModal";
import type { ProvisioningState } from "../domain/worktree-provisioning";
import {
  BellAlertIcon,
  EllipsisHorizontalIcon,
  MoonIcon,
  PlusIcon,
  UserGroupIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronDoubleDownIcon,
  ChevronDoubleUpIcon,
  FolderIcon,
  ClipboardDocumentListIcon,
  ArrowPathRoundedSquareIcon,
  ExclamationTriangleIcon,
  HandRaisedIcon,
  MagnifyingGlassIcon,
  XMarkIcon,
  InboxIcon,
  BellSlashIcon,
  RocketLaunchIcon,
  CalendarDaysIcon,
  ClockIcon,
} from "@heroicons/react/20/solid";
import { getAppSettings } from "../domain/app-settings";
import { selectableRepositories } from "../domain/repository-visibility";
import { WorkstreamActionMenu } from "./WorkstreamActionMenu";
import type { LoopSummary } from "../domain/loop";

const SYNC_TITLES: Record<StatusLevel, string> = {
  off: "Sync server: not configured (set it up in Settings → Companion)",
  ok: "Sync server: healthy",
  warning: "Sync server: a warning — open for details",
  critical: "Sync server: a problem affecting every app that syncs — open for details",
};

const RUN_BADGE_STYLE: React.CSSProperties = { fontSize: 9, padding: "0 5px", borderRadius: 8, fontWeight: 600, whiteSpace: "nowrap", flexShrink: 0 };
const RUN_BADGE_COLORS: Record<string, React.CSSProperties> = {
  running: { background: "#89b4fa33", color: "#89b4fa" },
  "needs you": { background: "#f9e2af33", color: "#f9e2af" },
  failed: { background: "#f38ba833", color: "#f38ba8" },
  done: { background: "#a6e3a133", color: "#a6e3a1" },
};

interface Props {
  projects: Project[];
  workstreams: Workstream[];
  activeWsId: string | null;
  /** Optional: map of wsId → linked-session summary (from pinned tile config). */
  sessionInfoByWs?: Record<string, string | undefined>;
  /** Workstreams with a Pair Pilot tile (marked in the row). */
  pairingWsIds?: ReadonlySet<string>;
  /** Workstreams whose pairing is mid-turn (a green working dot). */
  pairRunningWsIds?: ReadonlySet<string>;
  /** Persisted loop state, surfaced even when the Loop Control tile is closed. */
  loopSummaries?: LoopSummary[];
  /** Optional: set of workstream ids that have been loaded into the app's
   * `wsStates` map (i.e. tiles + activity wired up). Workstreams not in this
   * set render a "stopped" indicator (gray hollow square). */
  loadedWsIds?: Set<string>;
  /**
   * Bumped by the app when Alt+F is pressed, to focus the filter box.
   *
   * A token rather than a ref so the sidebar keeps ownership of its own input
   * and the app needs no handle on it.
   */
  searchFocusToken?: number;
  onSelectWorkstream: (id: string) => void;
  /** Opens the global task board. Optional so the sidebar stays renderable
   * without a backend (the board is owned by App, which has one). */
  onOpenTaskBoard?: () => void;
  onOpenInbox?: () => void;
  /** Opens the Pipelines manager (ADR 038). */
  onOpenPipelines?: () => void;
  /** Opens Planning: your ADO sprint and features (ADR 039). */
  onOpenPlanning?: () => void;
  /** Opens the Sync server panel (ADR 040). */
  onOpenSync?: () => void;
  /** Opens the Schedules overview of periodic Copilot sessions (ADR 044). */
  onOpenSchedules?: () => void;
  /** Workstreams with at least one schedule: their rows show a clock. */
  scheduledWorkstreamIds?: ReadonlySet<string>;
  /** A feature run's state on the workstream it works in (ADR 049). */
  featureRunBadges?: ReadonlyMap<string, string>;
  /** A run's child workstream → the workstream it was started from: nested under it. */
  childOf?: ReadonlyMap<string, string>;
  /** The sync server's monitored state, for the status dot. */
  syncLevel?: StatusLevel;
  /** A watched pipeline's last check failed. */
  pipelinesError?: boolean;
  /** Pull requests with at least one unread event, not the event count. */
  inboxUnread?: number;
  /** Mute all is on (ADR 045): a muted bell replaces the count. */
  inboxMuted?: boolean;
  inboxRepos?: PrInboxRepo[];
  inboxError?: string | null;
  onConfigureInbox?: (projectId: string, mode: PrWatchMode) => Promise<void>;
  /**
   * Always-on list of in-progress tasks, rendered under the Tasks button.
   * Passed in as a node so the sidebar keeps no backend dependency.
   */
  inProgressTasks?: React.ReactNode;
  /** Create a task named after this workstream and open it on the board. */
  onCreateTaskForWorkstream?: (workstreamId: string) => void;
  /** Open the task bound to this workstream. */
  onGoToTaskForWorkstream?: (workstreamId: string) => void;
  /**
   * Workstream ids that already have a task. The relation is 1:1, so these
   * rows offer "Go to task" instead of "Create task…".
   */
  workstreamsWithTasks?: Set<string>;
  onCreateProject: () => void;
  onImportProject: () => void;
  onCreateWorkstream: (projectId?: string) => void;
  /** "New pairing workstream" (ADR 051): the usual flow, starting with a Pair Pilot tile. */
  onCreatePairingWorkstream?: () => void;
  onArchiveWorkstream: (id: string) => void;
  /** Stop a loaded workstream's tiles/processes without archiving it. */
  onCloseWorkstream?: (id: string) => void;
  onRenameWorkstream: (id: string, newName: string) => void;
  onUpdateProject: (
    id: string,
    updates: {
      name?: string;
      color?: string;
      copilot_command?: string | null;
      archived?: boolean;
    },
  ) => void;
    /** Lanes to render as folders. Empty means only "No lane" shows. */
  lanes?: WorkLane[];
  /** Moves a workstream into a lane, or out of one when `laneId` is null. */
  onAssignLane?: (workstreamId: string, laneId: string | null) => void;
  /** Creates a lane. Without this the add control is hidden. */
  onCreateLane?: (name: string) => void;
  /** Deletes a lane; its workstreams fall back to "No lane". */
  onDeleteLane?: (laneId: string) => void;
  onChangeStatus: (id: string, status: Workstream['status']) => void;
  onForkWorkstream?: (id: string) => void;
  onChangeWorktree?: (ws: Workstream) => void;
  /** Per-workstream worktree provisioning state (create/archive progress). */
  provisioning?: Map<string, ProvisioningState>;
  /** Retry a failed worktree create. */
  onRetryCreate?: (id: string) => void;
  /** Retry a failed worktree removal (archive housekeeping). */
  onRetryRemove?: (id: string) => void;
  /** Discard a workstream whose worktree create failed (removes it). */
  onDiscardWorkstream?: (id: string) => void;
}

// Activity slot in the sidebar row. Replaces the previous status icon +
// inline activity dot. Four states:
//   - bell:    agent finished while the workstream was unfocused
//   - working: any Copilot session in the workstream is non-idle
//   - stopped: workstream hasn't been loaded yet (gray hollow square)
//   - idle:    nothing rendered (preserves spacing via a fixed-width slot)
const ACTIVE_ACTIVITIES = new Set(["thinking", "tool_use", "responding", "background_task"]);

// Shared style for the sidebar's "+" affordances (Workstreams / Repos
// section headers). Larger hit area + hover background so the action is
// obvious without crowding the header.
const addButtonStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  width: 22,
  height: 22,
  background: "transparent",
  border: "none",
  color: "#a6adc8",
  cursor: "pointer",
  borderRadius: 4,
  padding: 0,
  transition: "background 0.1s, color 0.1s",
};

function ActivityIndicator({ bell, active, stopped, pairing = false }: { bell: boolean; active: boolean; stopped: boolean; pairing?: boolean }) {
  // Fixed 14×14 slot so rows don't reflow as state changes.
  const slot: React.CSSProperties = { width: 14, height: 14, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 };
  if (bell) {
    return (
      <span style={slot} title="Agent finished" data-testid="ws-indicator-bell">
        <BellAlertIcon style={{ width: 14, height: 14, color: "#f9e2af", animation: "pulse-dot 1s ease-in-out 3" }} />
      </span>
    );
  }
  if (pairing || active) {
    // A pairing mid-turn: the working dot, green instead of blue.
    const color = pairing ? "#a6e3a1" : "#89b4fa";
    return (
      <span style={slot} title={pairing ? "Pairing" : "Working"} data-testid={pairing ? "ws-indicator-pairing" : "ws-indicator-working"}>
        <span
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            background: color,
            animation: "pulse-dot 1.5s ease-in-out infinite",
            boxShadow: `0 0 6px ${color}`,
          }}
        />
      </span>
    );
  }
  if (stopped) {
    return (
      <span style={slot} title="Stopped (not loaded)" data-testid="ws-indicator-stopped">
        <MoonIcon style={{ width: 12, height: 12, color: "#6c7086" }} />
      </span>
    );
  }
  return <span style={slot} data-testid="ws-indicator-idle" />;
}

export default function WorkstreamSidebar({
  projects,
  workstreams,
  activeWsId,
  sessionInfoByWs,
  pairingWsIds,
  pairRunningWsIds,
  loopSummaries = [],
  loadedWsIds,
  searchFocusToken,
  onSelectWorkstream,
  onOpenTaskBoard,
  onOpenInbox,
  onOpenPipelines,
  onOpenPlanning,
  onOpenSync,
  onOpenSchedules,
  scheduledWorkstreamIds,
  featureRunBadges,
  childOf,
  syncLevel = "off",
  pipelinesError = false,
  inboxUnread = 0,
  inboxMuted = false,
  inboxRepos,
  inboxError,
  onConfigureInbox,
  inProgressTasks,
  onCreateTaskForWorkstream,
  onGoToTaskForWorkstream,
  workstreamsWithTasks,
  onCreateProject,
  onImportProject,
  onCreateWorkstream,
  onCreatePairingWorkstream,
  onArchiveWorkstream,
  onCloseWorkstream,
  onRenameWorkstream,
  lanes = [],
  onAssignLane,
  onCreateLane,
  onDeleteLane,
  onUpdateProject,
  onChangeStatus,
  onForkWorkstream,
  onChangeWorktree,
  provisioning,
  onRetryCreate,
  onRetryRemove,
  onDiscardWorkstream,
}: Props) {
  const [renamingWsId, setRenamingWsId] = useState<string | null>(null);
  // An inline input rather than window.prompt, which WKWebView does not
  // implement -- the button silently did nothing in the packaged app while
  // working in every test environment.
  const [addingLane, setAddingLane] = useState(false);
  const [newLaneName, setNewLaneName] = useState("");
  const newLaneInputRef = useRef<HTMLInputElement>(null);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const [actionMenuWsId, setActionMenuWsId] = useState<string | null>(null);
  const [actionMenuAnchor, setActionMenuAnchor] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const [hoveredWsId, setHoveredWsId] = useState<string | null>(null);
  const [draggedWsId, setDraggedWsId] = useState<string | null>(null);
  const [workstreamsCollapsed, setWorkstreamsCollapsed] = useState(false);
  // Idle starts collapsed: it is the pile you keep but are not working on, and
  // leaving it open reproduces exactly the crowding this split exists to fix.
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean | undefined>>(
    () => {
      try {
        const raw = localStorage.getItem("ws-sidebar-collapsed-sections");
        if (raw) return JSON.parse(raw) as Record<string, boolean>;
      } catch { /* fall through to defaults */ }
      return {};
    },
  );
  /** Lanes default to expanded; a collapsed one is remembered by lane id. */
  const updateCollapsed = (change: (prev: Record<string, boolean | undefined>) => Record<string, boolean | undefined>) => {
    setCollapsedSections((prev) => {
      const next = change(prev);
      try {
        localStorage.setItem("ws-sidebar-collapsed-sections", JSON.stringify(next));
      } catch { /* persistence is best-effort */ }
      return next;
    });
  };
  const toggleLane = (key: string) => updateCollapsed((prev) => ({ ...prev, [key]: !prev[key] }));

  const [listFilter, setListFilter] = useState<ListFilter>(() => {
    try {
      const raw = localStorage.getItem("ws-sidebar-list-filter");
      if (raw && (LIST_FILTERS as readonly string[]).includes(raw)) return raw as ListFilter;
    } catch { /* fall through */ }
    return "not_archived";
  });
  const chooseFilter = (next: ListFilter) => {
    setListFilter(next);
    try {
      localStorage.setItem("ws-sidebar-list-filter", next);
    } catch { /* persistence is best-effort */ }
  };
  /**
   * Free-text filter over the list.
   *
   * Deliberately **not** persisted, unlike the filter stop above. A stop is a
   * standing preference about how you like the list; a search is a question you
   * asked once. Restoring yesterday's query would open the app to a list that
   * is mysteriously missing most of its rows.
   */
  const [search, setSearch] = useState("");
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  // Alt+F. Skips the first render so the box is not focused at startup, which
  // would swallow keystrokes meant for the terminal you just opened.
  const searchFocusHandled = useRef(searchFocusToken);
  useEffect(() => {
    if (searchFocusToken === searchFocusHandled.current) return;
    searchFocusHandled.current = searchFocusToken;
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, [searchFocusToken]);
  /** The lane a drag is hovering, so the drop target is visible. */
  const [dragOverLaneKey, setDragOverLaneKey] = useState<string | null>(null);
  const [showRepoManager, setShowRepoManager] = useState(false);

  const liveCountRef = useRef(0);

  // Live activity status per workstream (from session poller)
  const [wsActivity, setWsActivity] = useState<Record<string, string>>({});
  const prevActivityRef = useRef<Record<string, string>>({});
  // Workstreams with pending bell notification (agent finished)
  const [wsBell, setWsBell] = useState<Set<string>>(new Set());

  // Clear bell when workstream is focused
  useEffect(() => {
    if (activeWsId && wsBell.has(activeWsId)) {
      setWsBell((prev) => {
        const next = new Set(prev);
        next.delete(activeWsId);
        return next;
      });
    }
  }, [activeWsId]);

  // Direct BEL signal from Copilot session tiles: a window-level
  // CustomEvent("workstream-bell", { detail: { workstreamId } }) raises the
  // sidebar bell on the matching row when that workstream isn't focused.
  // The activity-poller path below ALSO raises the bell (on active→idle), so
  // the two triggers coexist: BEL fires immediately when the agent emits \a;
  // active→idle fires when it finishes a turn without BEL.
  const activeWsIdRef = useRef(activeWsId);
  useEffect(() => { activeWsIdRef.current = activeWsId; }, [activeWsId]);
  useEffect(() => {
    const onBell = (e: Event) => {
      const detail = (e as CustomEvent).detail as { workstreamId?: string } | undefined;
      const wsId = detail?.workstreamId;
      if (!wsId) return;
      if (wsId === activeWsIdRef.current) return;
      setWsBell((prev) => {
        if (prev.has(wsId)) return prev;
        const next = new Set(prev);
        next.add(wsId);
        return next;
      });
    };
    window.addEventListener("workstream-bell", onBell);
    return () => window.removeEventListener("workstream-bell", onBell);
  }, []);

  // Listen for workstream activity events
  useEffect(() => {
    const unlistens: Promise<() => void>[] = [];
    for (const ws of workstreams) {
      unlistens.push(
        listen<string>(`workstream-activity-${ws.id}`, (event) => {
          const newStatus = event.payload;
          const prevStatus = prevActivityRef.current[ws.id];
          setWsActivity((prev) => ({ ...prev, [ws.id]: newStatus }));
          prevActivityRef.current[ws.id] = newStatus;

          // Detect active→idle transition: show bell if not focused
          const wasActive = prevStatus && ["thinking", "tool_use", "responding"].includes(prevStatus);
          const nowIdle = newStatus === "idle";
          if (wasActive && nowIdle && ws.id !== activeWsId) {
            setWsBell((prev) => new Set(prev).add(ws.id));
          }
        })
      );
    }
    return () => {
      unlistens.forEach((u) => u.then((fn) => fn()));
    };
  }, [workstreams.map((w) => w.id).join(","), activeWsId]);

  // Auto-focus rename input
  useEffect(() => {
    if (addingLane) newLaneInputRef.current?.focus();
  }, [addingLane]);

  useEffect(() => {
    if (renamingWsId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renamingWsId]);

  // Drag expresses lane membership: a row is the thing dragged, a lane is the
  // thing dropped on. Nothing here targets another row.
  const handleDragStart = (e: React.DragEvent, wsId: string) => {
    setDraggedWsId(wsId);
    e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", wsId); } catch { /* ignore */ }
  };
  const handleDragEnd = () => { setDraggedWsId(null); setDragOverLaneKey(null); };

  // One list. The old Live / Idle / Archived split conflated two axes: whether
  // a workstream's tiles are loaded (runtime) and whether it is archived
  // (persisted). The filter now names each honestly.
  //
  // The text query composes with the stop rather than overriding it: it
  // narrows *within* what you are looking at. When that yields nothing but the
  // text does match elsewhere, `elsewhereCount` below says so, which is what
  // stops an empty list reading as a broken search.
  const getProject = (projectId: string | null) =>
    projectId ? projects.find((p) => p.id === projectId) : undefined;
  const repoName = (projectId: string | null) => getProject(projectId)?.name;
  const searching = isSearching(search);
  const visibleWorkstreams = workstreams.filter(
    (ws) => matchesFilter(ws, listFilter, loadedWsIds) && matchesText(ws, search, repoName),
  );
  const elsewhereCount = matchesElsewhere(workstreams, visibleWorkstreams, search, repoName);
  const laneGroups = groupByLane(visibleWorkstreams, lanes).filter((group) =>
    laneVisibleWhileSearching(group.workstreams.length, searching),
  );
  const laneKeys = laneGroups.map(laneKey);
  const everyLaneCollapsed = allLanesCollapsed(collapsedSections, laneKeys);
  /**
   * Per lane, how many rows the current *stop* is hiding.
   *
   * Deliberately ignores the text query. The badge exists to say "the filter
   * you picked is holding rows back" — which is worth knowing because you did
   * not choose it just now. Rows excluded by what you are actively typing need
   * no such announcement: a search that hides non-matches is a search working.
   * Counting those made every lane sprout a "2 hidden" badge mid-search.
   */
  const hiddenByLane = new Map<string, number>();
  for (const ws of workstreams) {
    if (matchesFilter(ws, listFilter, loadedWsIds)) continue;
    // Still gated on the text query, so a lane you have filtered away entirely
    // does not report hidden rows from behind the search.
    if (!matchesText(ws, search, repoName)) continue;
    const key =
      ws.lane_id && lanes.some((lane) => lane.id === ws.lane_id) ? ws.lane_id : NO_LANE_ID;
    hiddenByLane.set(key, (hiddenByLane.get(key) ?? 0) + 1);
  }
  const activeWorkstreams = workstreams.filter(
    (ws) => ws.status !== "archived" && ws.status !== "archiving",
  );
  const visibleProjects = selectableRepositories(projects);
  // Repos with no active workstreams — a triage signal the old 240px list
  // could never show.
  const dormantRepoCount = visibleProjects.filter(
    (p) => !activeWorkstreams.some((ws) => ws.project_id === p.id),
  ).length;
  liveCountRef.current = activeWorkstreams.filter((ws) => loadedWsIds?.has(ws.id)).length;
  const runningLoopStates = new Set([
    "starting",
    "resuming",
    "orchestrating",
    "working",
    "verifying",
    "evaluating",
    "stopping",
  ]);
  const runningLoopCount = loopSummaries.filter((summary) =>
    runningLoopStates.has(summary.runState ?? ""),
  ).length;
  const pendingApprovalCount = loopSummaries.filter(
    (summary) => summary.runState === "awaiting_approval",
  ).length;
  const loopByWorkstream = new Map(
    loopSummaries.map((summary) => [summary.workstreamId, summary]),
  );

  // One row implementation shared by the Live and Idle sections. Hoisted out
  // of the old single `.map()` so splitting the list by status cannot make the
  // two sections drift apart.
  // A run's child workstream sits under the one it was started from (ADR 049).
  const byId = new Map(workstreams.map((w) => [w.id, w]));
  const childrenOf = new Map<string, Workstream[]>();
  for (const ws of workstreams) {
    const parent = childOf?.get(ws.id);
    if (parent && byId.has(parent)) childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), ws]);
  }
  const nestedIds = new Set([...childrenOf.values()].flat().map((w) => w.id));

  const renderWorkstreamRow = (ws: Workstream, nested = false) => {
          const isActive = ws.id === activeWsId;
          const project = getProject(ws.project_id);
          const isBeingDragged = draggedWsId === ws.id;
          const loop = loopByWorkstream.get(ws.id);
          const loopRunning = runningLoopStates.has(loop?.runState ?? "");
          const loopNeedsAttention = loop?.runState === "attention";
          const loopNeedsApproval = loop?.runState === "awaiting_approval";
          // Archived rows now sit in the list rather than a separate section,
          // so transparency is what separates them from live work.
          const isArchived = ws.status === "archived" || ws.status === "archiving";
          return (
            <div
              key={ws.id}
              data-testid="workstream-item"
              data-workstream-id={ws.id}
              data-parent-id={nested ? childOf?.get(ws.id) : undefined}
              data-active={isActive ? "true" : "false"}
              data-archived={isArchived ? "true" : "false"}
              draggable={renamingWsId !== ws.id}
              onDragStart={(e) => handleDragStart(e, ws.id)}
              // No drop handling on the row itself. Dropping is a statement
              // about which lane a workstream belongs to, so the event bubbles
              // to the enclosing lane -- which also makes dropping onto a row
              // inside a lane do the forgiving thing rather than nothing.
              onDragEnd={handleDragEnd}
              onClick={() => onSelectWorkstream(ws.id)}
              onMouseEnter={() => setHoveredWsId(ws.id)}
              onMouseLeave={() => setHoveredWsId((h) => (h === ws.id ? null : h))}
              style={{
                padding: "6px 8px",
                marginBottom: 1,
                borderRadius: 4,
                cursor: isBeingDragged ? "grabbing" : "pointer",
                opacity: isBeingDragged ? 0.4 : isArchived ? 0.45 : 1,
                background: isActive ? "#313244" : "transparent",
                // No per-repo colour bar here any more: the lane it sits in now
                // carries the colour, and two competing accents in one row made
                // both harder to read. The repo is still named in the row.
                border: isActive ? "1px solid #45475a" : "1px solid transparent",
                boxShadow: isActive ? "0 1px 0 rgba(137, 180, 250, 0.18) inset" : "none",
                transition: "background 0.1s, border-color 0.1s",
                position: "relative",
                marginLeft: nested ? 14 : 0,
              }}
            >
              <div style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 4,
              }}>
                <div style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                  overflow: "hidden",
                  fontSize: 12,
                  color: isActive ? "#f5e0dc" : "#a6adc8",
                  fontWeight: isActive ? 600 : 400,
                  flex: 1,
                  minWidth: 0,
                }}>
                  <ActivityIndicator
                    bell={wsBell.has(ws.id)}
                    active={ACTIVE_ACTIVITIES.has(wsActivity[ws.id] ?? "")}
                    stopped={!!loadedWsIds && !loadedWsIds.has(ws.id)}
                    pairing={pairRunningWsIds?.has(ws.id) ?? false}
                  />
                  {pairingWsIds?.has(ws.id) && (
                    <span data-testid={`ws-pairing-${ws.id}`} title="Has a Pair Pilot session" style={{ display: "flex", flexShrink: 0 }}>
                      <UserGroupIcon style={{ width: 12, height: 12, color: "#a6e3a1" }} />
                    </span>
                  )}
                  {renamingWsId === ws.id ? (
                    <input
                      ref={renameInputRef}
                      type="text"
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      onKeyDown={(e) => {
                        e.stopPropagation();
                        if (e.key === "Enter") {
                          if (renameValue.trim()) onRenameWorkstream(ws.id, renameValue.trim());
                          setRenamingWsId(null);
                        }
                        if (e.key === "Escape") setRenamingWsId(null);
                      }}
                      onBlur={() => setRenamingWsId(null)}
                      onClick={(e) => e.stopPropagation()}
                      style={{
                        background: "#313244",
                        border: "1px solid #45475a",
                        borderRadius: 3,
                        color: "#cdd6f4",
                        padding: "1px 4px",
                        fontSize: 12,
                        fontFamily: "inherit",
                        outline: "none",
                        width: "100%",
                        minWidth: 0,
                      }}
                    />
                  ) : (
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {ws.name}
                    </span>
                  )}
                  {featureRunBadges?.get(ws.id) && (
                    <span
                      data-testid={`ws-run-badge-${ws.id}`}
                      data-badge={featureRunBadges.get(ws.id)}
                      title="Feature run"
                      style={{ ...RUN_BADGE_STYLE, ...RUN_BADGE_COLORS[featureRunBadges.get(ws.id)!] }}
                    >
                      {featureRunBadges.get(ws.id)}
                    </span>
                  )}
                  {scheduledWorkstreamIds?.has(ws.id) && (
                    <ClockIcon
                      data-testid={`ws-schedules-${ws.id}`}
                      aria-label="Has periodic sessions"
                      style={{ width: 13, height: 13, color: "#89b4fa", flexShrink: 0 }}
                    />
                  )}
                  {loopRunning && (
                    <ArrowPathRoundedSquareIcon
                      data-testid={`ws-loop-running-${ws.id}`}
                      title={`Goal loop: ${loop?.runState}`}
                      style={{ width: 13, height: 13, color: "#cba6f7", flexShrink: 0 }}
                    />
                  )}
                  {loopNeedsAttention && (
                    <ExclamationTriangleIcon
                      data-testid={`ws-loop-attention-${ws.id}`}
                      title="Goal loop needs attention"
                      style={{ width: 13, height: 13, color: "#f9e2af", flexShrink: 0 }}
                    />
                  )}
                  {loopNeedsApproval && (
                    <HandRaisedIcon
                      data-testid={`ws-loop-approval-${ws.id}`}
                      title="Goal loop is awaiting human approval"
                      style={{ width: 13, height: 13, color: "#cba6f7", flexShrink: 0 }}
                    />
                  )}
                </div>
                {renamingWsId !== ws.id && (
                  <button
                    type="button"
                    aria-label="Workstream actions"
                    data-action-menu-trigger
                    data-testid={`ws-actions-${ws.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = (e.currentTarget as HTMLButtonElement).getBoundingClientRect();
                      setActionMenuAnchor({ top: rect.bottom + 4, left: Math.max(8, rect.right - 220) });
                      setActionMenuWsId(actionMenuWsId === ws.id ? null : ws.id);
                    }}
                    style={{
                      ...sidebarBtnStyle,
                      // Reveal on hover, when this row is active, or while its
                      // menu is open — so any workstream's actions (archive,
                      // rename, …) are reachable without opening it first.
                      visibility:
                        isActive || hoveredWsId === ws.id || actionMenuWsId === ws.id
                          ? "visible"
                          : "hidden",
                    }}
                    title="Actions"
                  >
                    <EllipsisHorizontalIcon style={{ width: 14, height: 14 }} />
                  </button>
                )}
              </div>

              {/* Archive cleanup, and its failure.
                  Archived rows used to have their own renderer carrying this;
                  merging the lists dropped it, which left a failed worktree
                  removal with no warning and no way to retry. */}
              {ws.status === "archiving" && (
                <div
                  data-testid={`ws-archiving-${ws.id}`}
                  style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3, fontSize: 10, color: "#89b4fa" }}
                >
                  <span style={{ display: "inline-block", animation: "ws-spin 0.9s linear infinite" }}>◍</span>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {provisioning?.get(ws.id)?.phase ?? "Removing worktree…"}
                  </span>
                </div>
              )}
              {ws.status === "archived" && provisioning?.get(ws.id)?.warning && (
                <div
                  data-testid={`ws-remove-warning-${ws.id}`}
                  style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 2 }}
                >
                  <span
                    style={{ fontSize: 10, color: "#f9e2af", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    title={provisioning.get(ws.id)?.warning ?? undefined}
                  >
                    ⚠ {provisioning.get(ws.id)?.warning}
                  </span>
                  <button
                    data-testid={`ws-retry-remove-${ws.id}`}
                    onClick={(e) => { e.stopPropagation(); onRetryRemove?.(ws.id); }}
                    style={{ background: "#313244", color: "#a6e3a1", border: "none", borderRadius: 3, padding: "0 8px", cursor: "pointer", fontSize: 10, flexShrink: 0 }}
                  >
                    Retry
                  </button>
                </div>
              )}

              {/* Worktree provisioning indicator (create) */}
              {ws.status === "creating" && (
                <div
                  data-testid={`ws-provisioning-${ws.id}`}
                  style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3, fontSize: 10, color: "#89b4fa" }}
                >
                  <span style={{ display: "inline-block", animation: "ws-spin 0.9s linear infinite" }}>◍</span>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {provisioning?.get(ws.id)?.phase ?? "Provisioning worktree…"}
                  </span>
                </div>
              )}
              {ws.status === "create_failed" && (
                <div data-testid={`ws-create-failed-${ws.id}`} style={{ marginTop: 3 }}>
                  <div style={{ fontSize: 10, color: "#f38ba8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                    title={provisioning?.get(ws.id)?.error ?? "Worktree creation failed"}>
                    ⚠ {provisioning?.get(ws.id)?.error ?? "Worktree creation failed"}
                  </div>
                  <div style={{ display: "flex", gap: 6, marginTop: 2 }}>
                    <button
                      data-testid={`ws-retry-create-${ws.id}`}
                      onClick={(e) => { e.stopPropagation(); onRetryCreate?.(ws.id); }}
                      style={{ background: "#313244", color: "#a6e3a1", border: "none", borderRadius: 3, padding: "1px 8px", cursor: "pointer", fontSize: 10 }}
                    >
                      Retry
                    </button>
                    <button
                      data-testid={`ws-discard-create-${ws.id}`}
                      onClick={(e) => { e.stopPropagation(); onDiscardWorkstream?.(ws.id); }}
                      style={{ background: "#313244", color: "#f38ba8", border: "none", borderRadius: 3, padding: "1px 8px", cursor: "pointer", fontSize: 10 }}
                    >
                      Discard
                    </button>
                  </div>
                </div>
              )}

              {/* Action menu */}
              {actionMenuWsId === ws.id && (
                <WorkstreamActionMenu
                  workstream={ws}
                  anchor={actionMenuAnchor}
                  onClose={() => setActionMenuWsId(null)}
                  onRename={() => { setRenameValue(ws.name); setRenamingWsId(ws.id); }}
                  onChangeStatus={(status) => onChangeStatus(ws.id, status)}
                  onChangeWorktree={onChangeWorktree ? () => onChangeWorktree(ws) : undefined}
                  onFork={onForkWorkstream ? () => onForkWorkstream(ws.id) : undefined}
                  onArchive={() => onArchiveWorkstream(ws.id)}
                  onCreateTask={
                    onCreateTaskForWorkstream && !workstreamsWithTasks?.has(ws.id)
                      ? () => onCreateTaskForWorkstream(ws.id)
                      : undefined
                  }
                  onGoToTask={
                    onGoToTaskForWorkstream && workstreamsWithTasks?.has(ws.id)
                      ? () => onGoToTaskForWorkstream(ws.id)
                      : undefined
                  }
                  onCloseWorkstream={onCloseWorkstream ? () => onCloseWorkstream(ws.id) : undefined}
                  isLoaded={!!loadedWsIds && loadedWsIds.has(ws.id)}
                />
              )}

              {/* Project badge */}
              {project && (
                <div style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 4,
                  marginTop: 2,
                  marginLeft: 15,
                  fontSize: 10,
                  color: "#585b70",
                }}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {project.name}
                  </span>
                </div>
              )}
              {!project && ws.directory && (
                <div style={{
                  fontSize: 10,
                  color: "#45475a",
                  marginTop: 2,
                  marginLeft: 15,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}>
                  {ws.directory}
                </div>
              )}
              {ws.worktree_branch && (
                <div
                  data-testid={`ws-branch-${ws.id}`}
                  title={`Branch: ${ws.worktree_branch}`}
                  style={{
                    fontSize: 10,
                    color: "#89b4fa",
                    marginTop: 2,
                    marginLeft: 15,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  ⎇ {ws.worktree_branch}
                </div>
              )}
              {sessionInfoByWs && sessionInfoByWs[ws.id] && (
                <div
                  data-testid={`ws-session-${ws.id}`}
                  title={`Session: ${sessionInfoByWs[ws.id]}`}
                  style={{
                    fontSize: 10,
                    color: "#a6e3a1",
                    marginTop: 2,
                    marginLeft: 15,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  💬 {sessionInfoByWs[ws.id]}
                </div>
              )}
            </div>
          );
  };

  return (
    <div style={{
      width: 240,
      minWidth: 240,
      background: "#11111b",
      borderRight: "1px solid #313244",
      display: "flex",
      flexDirection: "column",
      overflow: "hidden",
    }}>

      {/* ── WORKSTREAMS (top section) ── */}
      <div style={{
        padding: "10px 10px 4px",
        fontSize: 10,
        fontWeight: 600,
        color: "#585b70",
        textTransform: "uppercase",
        letterSpacing: 1,
        display: "flex",
        justifyContent: "space-between",
        alignItems: "center",
      }}>
        <button
          data-testid="workstreams-toggle"
          onClick={() => setWorkstreamsCollapsed((v) => !v)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            background: "none",
            border: "none",
            color: "#585b70",
            cursor: "pointer",
            padding: 0,
            fontSize: 10,
            fontWeight: 600,
            textTransform: "uppercase",
            letterSpacing: 1,
            fontFamily: "inherit",
          }}
          title={workstreamsCollapsed ? "Show workstreams" : "Hide workstreams"}
        >
          {workstreamsCollapsed
            ? <ChevronRightIcon style={{ width: 12, height: 12 }} />
            : <ChevronDownIcon style={{ width: 12, height: 12 }} />}
          Workstreams
        </button>
        {runningLoopCount > 0 && (
          <span
            data-testid="running-loop-count"
            title={`${runningLoopCount} goal ${runningLoopCount === 1 ? "loop" : "loops"} running`}
            style={{ color: "#cba6f7", fontSize: 9, marginLeft: "auto", marginRight: 6 }}
          >
            {runningLoopCount} running
          </span>
        )}
        {pendingApprovalCount > 0 && (
          <span
            data-testid="pending-loop-approval-count"
            title={`${pendingApprovalCount} goal ${pendingApprovalCount === 1 ? "loop is" : "loops are"} awaiting approval`}
            style={{ color: "#cba6f7", fontSize: 9, marginLeft: runningLoopCount > 0 ? 4 : "auto", marginRight: 6 }}
          >
            {pendingApprovalCount} {pendingApprovalCount === 1 ? "approval" : "approvals"}
          </span>
        )}
        {!workstreamsCollapsed && laneGroups.length > 0 && (
          <button
            data-testid="ws-lanes-toggle-all"
            onClick={() => updateCollapsed((prev) => withAllLanes(prev, laneKeys, !everyLaneCollapsed))}
            style={{ ...addButtonStyle, marginLeft: runningLoopCount > 0 || pendingApprovalCount > 0 ? 0 : "auto" }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#313244"; (e.currentTarget as HTMLElement).style.color = "#cdd6f4"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#a6adc8"; }}
            title={everyLaneCollapsed ? "Expand all lanes" : "Collapse all lanes"}
            aria-label={everyLaneCollapsed ? "Expand all lanes" : "Collapse all lanes"}
          >
            {everyLaneCollapsed
              ? <ChevronDoubleDownIcon style={{ width: 14, height: 14 }} />
              : <ChevronDoubleUpIcon style={{ width: 14, height: 14 }} />}
          </button>
        )}
        {onCreatePairingWorkstream && (
          <button
            data-testid="new-pairing-workstream-button"
            onClick={() => onCreatePairingWorkstream()}
            style={addButtonStyle}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#313244"; (e.currentTarget as HTMLElement).style.color = "#cdd6f4"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#a6adc8"; }}
            title="New pairing workstream"
            aria-label="New pairing workstream"
          >
            <UserGroupIcon style={{ width: 16, height: 16 }} />
          </button>
        )}
        <button
          data-testid="new-workstream-button"
          onClick={() => onCreateWorkstream()}
          style={addButtonStyle}
          onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#313244"; (e.currentTarget as HTMLElement).style.color = "#cdd6f4"; }}
          onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#a6adc8"; }}
          title="New workstream"
        >
          <PlusIcon style={{ width: 16, height: 16 }} />
        </button>
      </div>

      {workstreamsCollapsed && <div style={{ flex: 1 }} />}
      {!workstreamsCollapsed && (
      <div style={{ flex: 1, overflowY: "auto", padding: "0 4px" }}>
        {activeWorkstreams.length === 0 && (
          <div style={{ padding: "8px 8px", color: "#45475a", fontSize: 11 }}>
            No workstreams yet
          </div>
        )}
        {/* Search sits above the stops because it is the narrower question:
            you pick a stop occasionally and type a name constantly. */}
        <div style={{ padding: "4px 4px 0" }}>
          <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
            <MagnifyingGlassIcon
              style={{
                width: 11,
                height: 11,
                position: "absolute",
                left: 6,
                color: "#6c7086",
                pointerEvents: "none",
              }}
            />
            <input
              ref={searchInputRef}
              data-testid="ws-search-input"
              value={search}
              placeholder="Filter workstreams"
              aria-label="Filter workstreams"
              onChange={(e) => setSearch(e.target.value)}
              onKeyDown={(e) => {
                // Escape clears rather than blurs: the box is the only thing
                // hiding rows, so getting back to the full list is the urgent
                // action, not getting out of the field.
                if (e.key === "Escape") {
                  e.preventDefault();
                  setSearch("");
                }
              }}
              style={{
                width: "100%",
                boxSizing: "border-box",
                background: "#1e1e2e",
                border: "1px solid #313244",
                borderRadius: 3,
                color: "#cdd6f4",
                fontSize: 11,
                fontFamily: "inherit",
                padding: "3px 22px 3px 21px",
                outline: "none",
              }}
            />
            {searching && (
              <button
                data-testid="ws-search-clear"
                onClick={() => {
                  setSearch("");
                  searchInputRef.current?.focus();
                }}
                title="Clear filter (Esc)"
                style={{
                  position: "absolute",
                  right: 4,
                  background: "transparent",
                  border: "none",
                  color: "#6c7086",
                  cursor: "pointer",
                  padding: 0,
                  lineHeight: 1,
                  display: "flex",
                }}
              >
                <XMarkIcon style={{ width: 11, height: 11 }} />
              </button>
            )}
          </div>
        </div>
        {LIST_FILTERS.length > 0 && (
          <div
            data-testid="ws-list-filter"
            style={{ display: "flex", gap: 3, padding: "4px 4px 6px" }}
          >
            {LIST_FILTERS.map((option) => (
              <button
                key={option}
                data-testid={`ws-list-filter-${option}`}
                onClick={() => chooseFilter(option)}
                aria-pressed={listFilter === option}
                style={{
                  flex: 1,
                  background: listFilter === option ? "#313244" : "transparent",
                  color: listFilter === option ? "#89b4fa" : "#6c7086",
                  border: "none",
                  borderRadius: 3,
                  padding: "3px 4px",
                  cursor: "pointer",
                  font: "inherit",
                  fontSize: 10,
                }}
                title={LIST_FILTER_LABELS[option]}
              >
                {LIST_FILTER_LABELS[option]}
              </button>
            ))}
          </div>
        )}
        {/* An empty list under a stop is ambiguous: nothing matches, or nothing
            matches *here*. Only the second is actionable, and only this line
            distinguishes them. */}
        {searching && visibleWorkstreams.length === 0 && elsewhereCount > 0 && (
          <div
            data-testid="ws-search-elsewhere"
            style={{ padding: "4px 6px", color: "#f9e2af", fontSize: 10 }}
          >
            No matches in {LIST_FILTER_LABELS[listFilter]} — {elsewhereCount} under
            another filter
          </div>
        )}
        {onCreateLane &&
          (addingLane ? (
            <input
              ref={newLaneInputRef}
              data-testid="ws-new-lane-input"
              type="text"
              value={newLaneName}
              placeholder="Lane name"
              onChange={(e) => setNewLaneName(e.target.value)}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === "Enter") {
                  const name = newLaneName.trim();
                  if (name) onCreateLane(name);
                  setAddingLane(false);
                  setNewLaneName("");
                }
                if (e.key === "Escape") {
                  setAddingLane(false);
                  setNewLaneName("");
                }
              }}
              onBlur={() => {
                setAddingLane(false);
                setNewLaneName("");
              }}
              style={{
                width: "100%",
                background: "#313244",
                border: "1px solid #45475a",
                borderRadius: 3,
                color: "#cdd6f4",
                padding: "3px 6px",
                fontSize: 11,
                fontFamily: "inherit",
                outline: "none",
                margin: "2px 0",
              }}
            />
          ) : (
            <button
              data-testid="ws-add-lane"
              onClick={() => setAddingLane(true)}
              style={{
                ...sectionHeaderStyle,
                color: "#6c7086",
                justifyContent: "flex-start",
                gap: 4,
              }}
              title="New work lane"
            >
              <PlusIcon style={{ width: 10, height: 10 }} />
              <span>New lane</span>
            </button>
          ))}
        {laneGroups.map((group) => {
          const key = laneKey(group);
          const collapsed = collapsedSections[key] === true;
          const hidden = hiddenByLane.get(key) ?? 0;
          const accent = laneColor(group.lane?.id ?? null);
          // Every lane renders, empty or not. Hiding an empty one would make a
          // lane you just created impossible to drag into, and would make a
          // lane whose rows are all filtered out look deleted.
          return (
            <div
              key={key}
              data-testid={`ws-lane-${key}`}
              onDragOver={(e) => {
                if (!draggedWsId || !onAssignLane) return;
                e.preventDefault();
                setDragOverLaneKey(key);
              }}
              onDragLeave={() => setDragOverLaneKey((k) => (k === key ? null : k))}
              onDrop={(e) => {
                e.preventDefault();
                if (draggedWsId && onAssignLane) {
                  onAssignLane(draggedWsId, group.lane?.id ?? null);
                }
                setDraggedWsId(null);
                setDragOverLaneKey(null);
              }}
              style={{
                borderRadius: 4,
                // A left bar in the lane's own colour, so the vertical extent
                // of a lane is visible at a glance and two lanes are told
                // apart by colour rather than by reading their headers.
                borderLeft: `3px solid ${accent}`,
                background: dragOverLaneKey === key ? "#1e1e2e" : "transparent",
                outline: dragOverLaneKey === key ? `1px dashed ${accent}` : "none",
                paddingLeft: 5,
                marginBottom: 8,
              }}
            >
              <div style={{ display: "flex", alignItems: "center" }}>
                <button
                  data-testid={`ws-lane-toggle-${key}`}
                  onClick={() => toggleLane(key)}
                  aria-expanded={!collapsed}
                  style={{
                    ...sectionHeaderStyle,
                    // The header carries the lane's colour too. A 3px bar alone
                    // is easy to miss while scanning; tinting the label is what
                    // actually makes two lanes separable at a glance.
                    color: group.lane ? accent : "#6c7086",
                    // Brighter than the old section headers: a lane is a thing
                    // you organise by, not a divider you read past.
                    fontSize: 10,
                    minWidth: 0,
                    marginTop: 0,
                  }}
                  title={collapsed ? `Show ${laneLabel(group)}` : `Hide ${laneLabel(group)}`}
                >
                  {collapsed
                    ? <ChevronRightIcon style={{ width: 10, height: 10, flexShrink: 0 }} />
                    : <ChevronDownIcon style={{ width: 10, height: 10, flexShrink: 0 }} />}
                  <span
                    style={{
                      flex: 1,
                      textAlign: "left",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {laneLabel(group)}
                  </span>
                  {hidden > 0 && (
                    <span
                      data-testid={`ws-lane-hidden-${key}`}
                      style={{ ...sectionCountStyle, color: "#585b70", flexShrink: 0 }}
                      title={`${hidden} hidden by the current filter`}
                    >
                      {hidden} hidden
                    </span>
                  )}
                  <span
                    data-testid={`ws-lane-count-${key}`}
                    style={{ ...sectionCountStyle, flexShrink: 0 }}
                  >
                    {group.workstreams.length}
                  </span>
                </button>
                {group.lane && onDeleteLane && (
                  <button
                    data-testid={`ws-lane-delete-${key}`}
                    onClick={() => {
                      // Named in the prompt because the reassurance is the
                      // point: deleting a lane is a filing change, not a
                      // destructive one.
                      const ok = window.confirm(
                        `Delete the lane "${group.lane?.name}"? Its workstreams move to No lane.`,
                      );
                      if (ok && group.lane) onDeleteLane(group.lane.id);
                    }}
                    style={{
                      // Sits beside the toggle rather than below it: the toggle
                      // is width:100%, so as a plain sibling this wrapped onto
                      // its own line.
                      flexShrink: 0,
                      background: "none",
                      border: "none",
                      color: "#45475a",
                      cursor: "pointer",
                      fontSize: 11,
                      lineHeight: 1,
                      padding: "0 6px",
                      alignSelf: "center",
                    }}
                    title={`Delete lane ${group.lane.name}`}
                  >
                    ×
                  </button>
                )}
              </div>
              {!collapsed && group.workstreams.filter((ws) => !nestedIds.has(ws.id)).map((ws) => [
                renderWorkstreamRow(ws),
                ...(childrenOf.get(ws.id) ?? []).map((child) => renderWorkstreamRow(child, true)),
              ])}
            </div>
          );
        })}
      </div>
      )}

      {/* Divider */}
      <div style={{ borderTop: "1px solid #313244", margin: "4px 8px" }} />

            {/* ── TASKS (global) ──
          A sibling of the workstream list rather than a tile: a task may have
          no workstream at all, and often outlives the one it had, so binding
          the board to a single workstream would make most tasks unreachable.

          Rendered only when a handler is supplied. The board is being sunset
          behind the `tasks` feature flag, and App.tsx withholds the handler
          when it is off -- so this whole section, button and miniview alike,
          disappears with it rather than leaving a control that opens nothing. */}
      {onOpenTaskBoard && (
        <div style={{ borderTop: "1px solid #313244", padding: "4px 6px", flexShrink: 0 }}>
          <button
            data-testid="task-board-button"
            onClick={onOpenTaskBoard}
            style={footerButtonStyle}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#1e1e2e"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
            title="Open the task board"
          >
            <ClipboardDocumentListIcon style={{ width: 12, height: 12 }} />
            <span style={{ flex: 1, textAlign: "left" }}>Tasks</span>
          </button>
          {inProgressTasks}
        </div>
      )}

      {/* ── REPOS (footer affordance) ──
          The repo list used to live here as a `maxHeight: 40vh` panel, i.e. up
          to ~a third of the sidebar, even though its only interactions were
          administrative (edit / import / create) — it never navigated or
          filtered. It is now one line that opens a manager with room to show
          the path, active-workstream counts and dormant repos. */}
      <div style={{ borderTop: "1px solid #313244", padding: "4px 6px", flexShrink: 0 }}>
        {onOpenInbox && (
          <button
            data-testid="pr-inbox-button"
            onClick={onOpenInbox}
            title={inboxMuted ? "The Inbox is muted: new notifications are dropped" : inboxUnread > 0 ? `${inboxUnread} unread in the Inbox` : "Open the Inbox: pull request activity and pipeline runs"}
            style={{
              ...footerButtonStyle,
              color: inboxUnread > 0 ? "#cdd6f4" : "#6c7086",
              fontWeight: inboxUnread > 0 ? 600 : 400,
            }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#1e1e2e"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
          >
            <InboxIcon style={{ width: 14, height: 14, color: inboxUnread > 0 ? "#f38ba8" : "inherit" }} />
            <span style={{ flex: 1, textAlign: "left" }}>Inbox</span>
            {inboxMuted && (
              <BellSlashIcon data-testid="pr-inbox-muted-bell" aria-label="Inbox muted" style={{ width: 14, height: 14, color: "#f9e2af" }} />
            )}
            {inboxUnread > 0 && !inboxMuted && (
              <span
                data-testid="pr-inbox-unread"
                aria-label={`${inboxUnread} unread in the Inbox`}
                style={{
                  background: "#f38ba8",
                  color: "#11111b",
                  borderRadius: 999,
                  fontSize: 9,
                  fontWeight: 700,
                  lineHeight: "14px",
                  minWidth: 14,
                  padding: "0 5px",
                  textAlign: "center",
                }}
              >
                {inboxUnread > 99 ? "99+" : inboxUnread}
              </span>
            )}
            {(inboxError || inboxRepos?.some((repo) => repo.enabled && repo.error)) && (
              <ExclamationTriangleIcon aria-label="Inbox connection error" style={{ width: 14, height: 14, color: "#f9e2af" }} />
            )}
          </button>
        )}
        {onOpenSchedules && (
          <button
            data-testid="schedules-button"
            onClick={onOpenSchedules}
            title="Periodic Copilot sessions: when each runs next and how it last went"
            style={{ ...footerButtonStyle, color: "#6c7086" }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#1e1e2e"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
          >
            <ClockIcon style={{ width: 14, height: 14 }} />
            <span style={{ flex: 1, textAlign: "left" }}>Schedules</span>
          </button>
        )}
        {onOpenPlanning && (
          <button
            data-testid="planning-button"
            onClick={onOpenPlanning}
            title="Your ADO sprint and features, and planning them"
            style={{ ...footerButtonStyle, color: "#6c7086" }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#1e1e2e"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
          >
            <CalendarDaysIcon style={{ width: 14, height: 14 }} />
            <span style={{ flex: 1, textAlign: "left" }}>Planning</span>
          </button>
        )}
        {onOpenSync && (
          <button
            data-testid="sync-status-button"
            data-level={syncLevel}
            onClick={onOpenSync}
            title={SYNC_TITLES[syncLevel]}
            style={{ ...footerButtonStyle, color: syncLevel === "critical" || syncLevel === "warning" ? "#cdd6f4" : "#6c7086" }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#1e1e2e"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
          >
            <span aria-hidden="true" style={{ width: 9, height: 9, margin: "0 2px", borderRadius: "50%", background: STATUS_COLORS[syncLevel], flexShrink: 0 }} />
            <span style={{ flex: 1, textAlign: "left" }}>Sync server</span>
          </button>
        )}
        {onOpenPipelines && (
          <button
            data-testid="pipelines-button"
            onClick={onOpenPipelines}
            title="Choose which Azure DevOps pipelines notify the Inbox"
            style={{ ...footerButtonStyle, color: "#6c7086" }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#1e1e2e"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
          >
            <RocketLaunchIcon style={{ width: 14, height: 14 }} />
            <span style={{ flex: 1, textAlign: "left" }}>Pipelines</span>
            {pipelinesError && (
              <ExclamationTriangleIcon aria-label="A pipeline check failed" style={{ width: 14, height: 14, color: "#f9e2af" }} />
            )}
          </button>
        )}
        <button
          data-testid="repo-manager-button"
          onClick={() => setShowRepoManager(true)}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            width: "100%",
            padding: "4px 6px",
            background: "none",
            border: "none",
            borderRadius: 4,
            color: "#6c7086",
            cursor: "pointer",
            fontSize: 10,
            fontFamily: "inherit",
          }}
          onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#1e1e2e"; }}
          onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
          title="Manage repos"
        >
          <FolderIcon style={{ width: 12, height: 12 }} />
          <span style={{ flex: 1, textAlign: "left" }}>
            {visibleProjects.length} repo{visibleProjects.length === 1 ? "" : "s"}
          </span>
          {dormantRepoCount > 0 && (
            <span data-testid="repo-dormant-count" style={{ color: "#45475a" }}>
              {dormantRepoCount} dormant
            </span>
          )}
        </button>
      </div>

      {showRepoManager && (
        <RepoManagerModal
          projects={projects}
          workstreams={workstreams}
          onClose={() => setShowRepoManager(false)}
          onUpdateProject={onUpdateProject}
          onCreateProject={() => { setShowRepoManager(false); onCreateProject(); }}
          onImportProject={() => { setShowRepoManager(false); onImportProject(); }}
          commandPlaceholder={getAppSettings().copilotCommand}
          inboxRepos={inboxRepos}
          inboxError={inboxError}
          onConfigureInbox={onConfigureInbox}
        />
      )}



      {/* Archive confirmation is handled by the parent (App) via
          ArchiveWorkstreamDialog, which also offers worktree deletion. */}
    </div>
  );
}

const sidebarBtnStyle: React.CSSProperties = {
  background: "none",
  border: "none",
  color: "#45475a",
  cursor: "pointer",
  fontSize: 11,
  padding: "0 2px",
  lineHeight: 1,
  display: "flex",
  alignItems: "center",
};

const sectionHeaderStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 4,
  width: "100%",
  padding: "3px 6px",
  marginTop: 2,
  background: "none",
  border: "none",
  color: "#585b70",
  cursor: "pointer",
  fontSize: 9,
  fontWeight: 600,
  textTransform: "uppercase",
  letterSpacing: 0.8,
  fontFamily: "inherit",
};

const sectionCountStyle: React.CSSProperties = {
  color: "#45475a",
  fontSize: 9,
};

const footerButtonStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  width: "100%",
  padding: "4px 6px",
  background: "none",
  border: "none",
  borderRadius: 4,
  color: "#6c7086",
  cursor: "pointer",
  fontSize: 10,
  fontFamily: "inherit",
};
