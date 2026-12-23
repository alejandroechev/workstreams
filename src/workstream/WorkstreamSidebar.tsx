// @test-skip: sidebar UI shell, behavior covered by backend tests
import { MODE_ICONS } from "./mode-icons";
import { MODE_LABELS } from "../domain/session-switch";
import { STATUS_COLORS, type StatusLevel } from "../domain/sync-monitor";
import { useState, useRef, useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import type { Project, Workstream } from "../domain/types";
import type { PrInboxRepo, PrWatchMode } from "../domain/pr-inbox";
import {
  isArchived,
  isSingle,
  matchesFilter,
  tagColor,
  topicRows,
  LIST_FILTERS,
  LIST_FILTER_LABELS,
  type ListFilter,
  type Tag,
  type Topic,
  type TopicRow, relatives } from "../domain/topics";
import { isSearching, matchesElsewhere } from "../domain/workstream-search";
import { TagLabel } from "../topics/ui";
import { useWorkstreamActivity, type WorkstreamActivity } from "./useWorkstreamActivity";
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
  FolderIcon,
  ClipboardDocumentListIcon,
  ArrowPathRoundedSquareIcon,
  ExclamationTriangleIcon,
  HandRaisedIcon,
  MagnifyingGlassIcon,
  XMarkIcon,
  InboxIcon,
  BellSlashIcon,
  PencilSquareIcon,
  RectangleStackIcon,
  ArchiveBoxIcon,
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
  /** A Pipeline workstream's current run: its step, or "Waiting for you" (ADR 064). */
  pipelineHeadlines?: ReadonlyMap<string, string>;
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
  topics?: Topic[];
  tags?: Tag[];
  /** What each workstream's agents are doing; the sidebar listens itself without it. */
  activity?: WorkstreamActivity;
  /** Moves a workstream to another topic (a drag, or its menu). */
  onMoveWorkstream?: (workstreamId: string, topicId: string) => void;
  onMoveToTopic?: (workstreamId: string) => void;
  /** Opens a topic's page, at its archived workstreams when asked. */
  onOpenTopic?: (topicId: string, showArchived?: boolean) => void;
  onEditTags?: () => void;
  /** The one box and what is under way with agents, above the list. */
  startArea?: React.ReactNode;
  onChangeStatus: (id: string, status: Workstream['status']) => void;
  /** New workstream from here (ADR 063). */
  onBranchOff?: (id: string) => void;
  onFinishWorkstream?: (id: string) => void;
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
  pipelineHeadlines,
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
  onArchiveWorkstream,
  onCloseWorkstream,
  onRenameWorkstream,
  topics = [],
  tags = [],
  activity,
  onMoveWorkstream,
  onMoveToTopic,
  onOpenTopic,
  onEditTags,
  startArea,
  onUpdateProject,
  onChangeStatus,
  onBranchOff,
  onFinishWorkstream,
  onChangeWorktree,
  provisioning,
  onRetryCreate,
  onRetryRemove,
  onDiscardWorkstream,
}: Props) {
  const [renamingWsId, setRenamingWsId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const [actionMenuWsId, setActionMenuWsId] = useState<string | null>(null);
  const [actionMenuAnchor, setActionMenuAnchor] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const [hoveredWsId, setHoveredWsId] = useState<string | null>(null);
  const [draggedWsId, setDraggedWsId] = useState<string | null>(null);
  const [workstreamsCollapsed, setWorkstreamsCollapsed] = useState(false);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean | undefined>>(
    () => {
      try {
        const raw = localStorage.getItem("ws-sidebar-collapsed-sections");
        if (raw) return JSON.parse(raw) as Record<string, boolean>;
      } catch { /* fall through to defaults */ }
      return {};
    },
  );
  /** Topics default to expanded; a collapsed one is remembered by its id. */
  const toggleTopic = (id: string) => setCollapsedSections((prev) => {
    const next = { ...prev, [id]: !prev[id] };
    try {
      localStorage.setItem("ws-sidebar-collapsed-sections", JSON.stringify(next));
    } catch { /* persistence is best-effort */ }
    return next;
  });

  const [tagFilter, setTagFilter] = useState<string | null>(() => {
    try { return localStorage.getItem("ws-sidebar-tag"); } catch { return null; }
  });
  const chooseTag = (id: string | null) => {
    setTagFilter(id);
    try {
      if (id) localStorage.setItem("ws-sidebar-tag", id);
      else localStorage.removeItem("ws-sidebar-tag");
    } catch { /* persistence is best-effort */ }
  };
  // A deleted tag must not leave the list filtered by nothing you can see.
  const tagId = tags.some((t) => t.id === tagFilter) ? tagFilter : null;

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
  /** The topic a drag is hovering, so the drop target is visible. */
  const [dragOverTopicId, setDragOverTopicId] = useState<string | null>(null);
  const [showRepoManager, setShowRepoManager] = useState(false);

  const liveCountRef = useRef(0);

  const ownActivity = useWorkstreamActivity(activity ? [] : workstreams, activeWsId);
  const { working, finished } = activity ?? ownActivity;

  // Auto-focus rename input
  useEffect(() => {
    if (renamingWsId && renameInputRef.current) {
      renameInputRef.current.focus();
      renameInputRef.current.select();
    }
  }, [renamingWsId]);

  // Dragging a workstream onto a topic moves it there.
  const handleDragStart = (e: React.DragEvent, wsId: string) => {
    setDraggedWsId(wsId);
    e.dataTransfer.effectAllowed = "move";
    try { e.dataTransfer.setData("text/plain", wsId); } catch { /* ignore */ }
  };
  const handleDragEnd = () => { setDraggedWsId(null); setDragOverTopicId(null); };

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
  const byId = new Map(workstreams.map((w) => [w.id, w]));
  const rows = topicRows({ topics, workstreams, filter: listFilter, tagId, search, loadedWsIds, repoName });
  const visibleWorkstreams = rows.flatMap((row) => row.workstreams);
  const elsewhereCount = matchesElsewhere(workstreams, visibleWorkstreams, search, repoName);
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

  // A run's child workstream sits under the one it was started from (ADR 049).
  const visibleIds = new Set(visibleWorkstreams.map((w) => w.id));
  const childrenOf = new Map<string, Workstream[]>();
  for (const ws of workstreams) {
    const parent = childOf?.get(ws.id);
    if (parent && byId.has(parent) && visibleIds.has(parent) && visibleIds.has(ws.id)) childrenOf.set(parent, [...(childrenOf.get(parent) ?? []), ws]);
  }
  const nestedIds = new Set([...childrenOf.values()].flat().map((w) => w.id));

  const archivedIn = new Map<string, number>();
  for (const ws of workstreams) if (isArchived(ws)) archivedIn.set(ws.topic_id, (archivedIn.get(ws.topic_id) ?? 0) + 1);

  /** `topic` when this row stands for its whole topic. */
  const renderWorkstreamRow = (ws: Workstream, nested = false, topic?: Topic) => {
          const isActive = ws.id === activeWsId;
          const project = getProject(ws.project_id);
          const isBeingDragged = draggedWsId === ws.id;
          const loop = loopByWorkstream.get(ws.id);
          const loopRunning = runningLoopStates.has(loop?.runState ?? "");
          const loopNeedsAttention = loop?.runState === "attention";
          const loopNeedsApproval = loop?.runState === "awaiting_approval";
          const archived = isArchived(ws);
          return (
            <div
              key={ws.id}
              data-testid="workstream-item"
              data-workstream-id={ws.id}
              data-parent-id={nested ? childOf?.get(ws.id) : undefined}
              data-active={isActive ? "true" : "false"}
              data-archived={archived ? "true" : "false"}
              draggable={renamingWsId !== ws.id}
              onDragStart={(e) => handleDragStart(e, ws.id)}
              // A drop on a row bubbles to its topic, which takes it.
              onDragEnd={handleDragEnd}
              onClick={() => onSelectWorkstream(ws.id)}
              onMouseEnter={() => setHoveredWsId(ws.id)}
              onMouseLeave={() => setHoveredWsId((h) => (h === ws.id ? null : h))}
              style={{
                padding: "6px 8px",
                marginBottom: 1,
                borderRadius: 4,
                cursor: isBeingDragged ? "grabbing" : "pointer",
                opacity: isBeingDragged ? 0.4 : archived ? 0.45 : 1,
                background: isActive ? "#313244" : "transparent",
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
                    bell={finished.has(ws.id)}
                    active={working.has(ws.id)}
                    stopped={!!loadedWsIds && !loadedWsIds.has(ws.id)}
                    pairing={pairRunningWsIds?.has(ws.id) ?? false}
                  />
                  {(() => {
                    const mode = ws.mode ?? "conversation";
                    const Icon = MODE_ICONS[mode];
                    return (
                      <span data-testid={`ws-mode-${ws.id}`} data-mode={mode} role="img" aria-label={`${MODE_LABELS[mode]} mode`} title={`${MODE_LABELS[mode]} mode`} style={{ display: "flex", flexShrink: 0, color: "#7f849c" }}>
                        <Icon style={{ width: 12, height: 12 }} />
                      </span>
                    );
                  })()}
                  {pairingWsIds?.has(ws.id) && ws.mode !== "pairing" && (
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
                      {topic?.name ?? ws.name}
                    </span>
                  )}
                  {pipelineHeadlines?.get(ws.id) && (
                    <span
                      data-testid={`ws-pipeline-${ws.id}`}
                      title={`Pipeline: ${pipelineHeadlines.get(ws.id)}`}
                      style={{ ...RUN_BADGE_STYLE, ...(pipelineHeadlines.get(ws.id) === "Waiting for you" ? RUN_BADGE_COLORS["needs you"] : pipelineHeadlines.get(ws.id) === "Failed" ? RUN_BADGE_COLORS.failed : RUN_BADGE_COLORS.running), maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis" }}
                    >
                      {pipelineHeadlines.get(ws.id)}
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
                {topic && tagLabels(topic)}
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

              {topic && topic.name !== ws.name && renamingWsId !== ws.id && (
                <div data-testid={`ws-name-${ws.id}`} style={{ fontSize: 11, color: "#7f849c", marginTop: 1, marginLeft: 20, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {ws.name}
                </div>
              )}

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
                  onBranchOff={onBranchOff && !archived ? () => onBranchOff(ws.id) : undefined}
                  parent={relatives(ws, workstreams).parent}
                  startedHere={relatives(ws, workstreams).children}
                  onOpenRelated={onSelectWorkstream}
                  onMoveToTopic={onMoveToTopic ? () => onMoveToTopic(ws.id) : undefined}
                  onOpenTopic={onOpenTopic ? () => onOpenTopic(ws.topic_id) : undefined}
                  archivedCount={topic && !archived ? archivedIn.get(topic.id) : undefined}
                  onShowArchived={onOpenTopic ? () => onOpenTopic(ws.topic_id, true) : undefined}
                  onFinish={onFinishWorkstream && !archived ? () => onFinishWorkstream(ws.id) : undefined}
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

  const tagLabels = (topic: Topic) =>
    topic.tag_ids.map((id) => tags.find((t) => t.id === id)).filter((t): t is Tag => !!t).map((tag) => <TagLabel key={tag.id} tag={tag} />);

  const renderTopic = (row: TopicRow) => {
    const { topic } = row;
    const members = row.workstreams.filter((ws) => !nestedIds.has(ws.id));
    // Its only workstream shows under the one it was started from.
    if (members.length === 0 && row.workstreams.length > 0) return null;
    const withChildren = (ws: Workstream, own?: Topic) => [
      renderWorkstreamRow(ws, false, own),
      ...(childrenOf.get(ws.id) ?? []).map((child) => renderWorkstreamRow(child, true)),
    ];
    const collapsed = collapsedSections[topic.id] === true;
    const target = dragOverTopicId === topic.id;
    const archivedCount = archivedIn.get(topic.id) ?? 0;
    return (
      <div
        key={topic.id}
        data-testid={`ws-topic-${topic.id}`}
        data-topic-name={topic.name}
        onDragOver={(e) => {
          if (!draggedWsId || !onMoveWorkstream || byId.get(draggedWsId)?.topic_id === topic.id) return;
          e.preventDefault();
          setDragOverTopicId(topic.id);
        }}
        onDragLeave={() => setDragOverTopicId((id) => (id === topic.id ? null : id))}
        onDrop={(e) => {
          e.preventDefault();
          if (draggedWsId && onMoveWorkstream && byId.get(draggedWsId)?.topic_id !== topic.id) onMoveWorkstream(draggedWsId, topic.id);
          setDraggedWsId(null);
          setDragOverTopicId(null);
        }}
        style={{ borderRadius: 4, background: target ? "#1e1e2e" : "transparent", outline: target ? "1px dashed #89b4fa" : "none", marginBottom: 2 }}
      >
        {isSingle({ topic, workstreams: members }) ? withChildren(members[0], topic) : (
          <>
            <div
              data-testid="topic-item"
              onContextMenu={(e) => { if (onOpenTopic) { e.preventDefault(); onOpenTopic(topic.id); } }}
              style={{ display: "flex", alignItems: "center", gap: 4, padding: "5px 8px 5px 4px", fontSize: 12, color: "#bac2de", opacity: topic.status === "archived" ? 0.45 : 1 }}
            >
              <button
                type="button"
                data-testid={`ws-topic-toggle-${topic.id}`}
                // With nothing to expand, the name opens the page instead.
                onClick={() => (members.length > 0 ? toggleTopic(topic.id) : onOpenTopic?.(topic.id))}
                aria-expanded={members.length > 0 ? !collapsed : undefined}
                title={members.length === 0 ? "Open topic page" : collapsed ? `Show ${topic.name}` : `Hide ${topic.name}`}
                style={{ display: "flex", alignItems: "center", gap: 4, flex: 1, minWidth: 0, background: "none", border: "none", color: "inherit", cursor: "pointer", font: "inherit", fontWeight: 600, padding: 0, textAlign: "left" }}
              >
                {members.length === 0 ? <span style={{ width: 12, flexShrink: 0 }} />
                  : collapsed ? <ChevronRightIcon style={{ width: 12, height: 12, flexShrink: 0 }} /> : <ChevronDownIcon style={{ width: 12, height: 12, flexShrink: 0 }} />}
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{topic.name}</span>
                {collapsed && members.length > 0 && (
                  <ActivityIndicator bell={members.some((w) => finished.has(w.id))} active={members.some((w) => working.has(w.id))} stopped={false} pairing={members.some((w) => pairRunningWsIds?.has(w.id))} />
                )}
              </button>
              {tagLabels(topic)}
              {archivedCount > 0 && onOpenTopic && (
                <button type="button" data-testid={`ws-topic-archived-${topic.id}`} onClick={() => onOpenTopic(topic.id, true)} title={`${archivedCount} archived: list and reopen them`} style={{ ...sidebarBtnStyle, fontSize: 10, display: "flex", gap: 2, alignItems: "center" }}>
                  <ArchiveBoxIcon style={{ width: 11, height: 11 }} />{archivedCount}
                </button>
              )}
              {onOpenTopic && (
                <button type="button" data-testid={`ws-topic-open-${topic.id}`} aria-label={`Open topic page of ${topic.name}`} title="Open topic page" onClick={() => onOpenTopic(topic.id)} style={sidebarBtnStyle}>
                  <RectangleStackIcon style={{ width: 13, height: 13 }} />
                </button>
              )}
            </div>
            {!collapsed && <div style={{ marginLeft: 12 }}>{members.map((ws) => withChildren(ws))}</div>}
          </>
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

      {startArea}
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
        {tags.length > 0 && (
          <div data-testid="ws-tag-filter" style={{ display: "flex", flexWrap: "wrap", gap: 3, padding: "0 4px 6px", alignItems: "center" }}>
            {[null, ...tags.slice().sort((a, b) => a.name.localeCompare(b.name))].map((tag) => {
              const chosen = tagId === (tag?.id ?? null);
              const color = tag ? tagColor(tag.id) : "#a6adc8";
              return (
                <button
                  key={tag?.id ?? "all"}
                  type="button"
                  data-testid={`ws-tag-filter-${tag?.id ?? "all"}`}
                  aria-pressed={chosen}
                  onClick={() => chooseTag(tag && !chosen ? tag.id : null)}
                  style={{ background: chosen ? `${color}33` : "transparent", color, border: `1px solid ${color}${chosen ? "" : "55"}`, borderRadius: 8, padding: "0 7px", fontSize: 10, lineHeight: "16px", cursor: "pointer", fontFamily: "inherit" }}
                >
                  {tag?.name ?? "All"}
                </button>
              );
            })}
            {onEditTags && (
              <button type="button" data-testid="ws-edit-tags" aria-label="Edit tags" title="Edit tags" onClick={onEditTags} style={sidebarBtnStyle}>
                <PencilSquareIcon style={{ width: 11, height: 11 }} />
              </button>
            )}
          </div>
        )}
        {rows.map(renderTopic)}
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
