// @test-skip: sidebar UI shell, behavior covered by backend tests
import { AutomaticPipelineIcon, MODE_ICONS } from "./mode-icons";
import type { PipelineAutomation } from "../domain/pipelines";
import { MODE_LABELS } from "../domain/session-switch";
import { STATUS_COLORS, type StatusLevel } from "../domain/sync-monitor";
import { useState, useRef, useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import type { Project, Workstream } from "../domain/types";
import type { PrInboxRepo } from "../domain/pr-inbox";
import {
  isArchived,
  isPlaceholderTopic,
  matchesFilter,
  tagColor,
  topicRows,
  type SidebarView,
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
  ChevronDoubleLeftIcon,
  ChevronDoubleRightIcon,
  EllipsisHorizontalIcon,
  MoonIcon,
  PlusIcon,
  UserGroupIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  FunnelIcon,
  FolderIcon,
  ExclamationTriangleIcon,
  MagnifyingGlassIcon,
  XMarkIcon,
  InboxIcon,
  BellSlashIcon,
  PencilSquareIcon,
  RectangleStackIcon,
  ArchiveBoxIcon,
  CalendarDaysIcon,
} from "@heroicons/react/20/solid";
import { getAppSettings } from "../domain/app-settings";
import { selectableRepositories } from "../domain/repository-visibility";
import { shortcutLabel } from "../domain/platform";
import { WorkstreamActionMenu } from "./WorkstreamActionMenu";

const SYNC_TITLES: Record<StatusLevel, string> = {
  off: "Sync server: not watched — open its thread (it needs the companion's server, Settings → Companion)",
  ok: "Sync server: healthy — open its thread",
  warning: "Sync server: a warning — open its thread",
  critical: "Sync server: a problem affecting every app that syncs — open its thread",
};
const SYNC_NO_THREAD = "Sync server: not watched — start a Sync server thread (Pipeline mode, Sync server template)";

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
  /** Workstreams whose pipeline run is at work now (a mauve working dot). */
  pipelineRunningWsIds?: ReadonlySet<string>;
  /** Workstreams whose pipeline runs on its own: a schedule, or the events it watches. */
  automations?: ReadonlyMap<string, PipelineAutomation>;
  /** Hides the whole pane but a thin strip to bring it back. */
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  /** Optional: set of workstream ids that have been loaded into the app's
   * `wsStates` map (i.e. tiles + activity wired up). Workstreams not in this
   * set render a "stopped" indicator (gray hollow square). */
  loadedWsIds?: Set<string>;
  /**
   * Bumped by the app when Alt+K is pressed, to show and focus the filter box.
   *
   * A token rather than a ref so the sidebar keeps ownership of its own input
   * and the app needs no handle on it.
   */
  searchFocusToken?: number;
  onSelectWorkstream: (id: string) => void;
  onOpenInbox?: () => void;
  /** Opens Planning: your ADO sprint and features (ADR 039). */
  onOpenPlanning?: () => void;
  /** Opens the Sync server thread, where the monitor is configured, or starts one (ADR 040). */
  onOpenSync?: () => void;
  /** The sync server's monitored state, for the status dot. */
  syncLevel?: StatusLevel;
  /** A Sync server thread exists (the dot opens it rather than starting one). */
  syncThread?: boolean;
  /** Pull requests with at least one unread event, not the event count. */
  inboxUnread?: number;
  /** Mute all is on (ADR 045): a muted bell replaces the count. */
  inboxMuted?: boolean;
  inboxRepos?: PrInboxRepo[];
  inboxError?: string | null;
  onCreateProject: () => void;
  /** Opens Repositories each time it goes up (a PR to review needs one imported, ADR 069). */
  openRepositories?: number;
  onImportProject: () => void;
  /** Opens the Start dialog (Conversation, Pairing or Pipeline), in a topic when given. */
  onCreateWorkstream: (topicId?: string) => void;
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
// inline activity dot. Five states:
//   - bell:    agent finished while the workstream was unfocused
//   - working: any Copilot session in the workstream is in a turn
//   - background: no session is in a turn, but a background agent is at work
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

function ActivityIndicator({ bell, active, background, stopped, pairing = false, pipeline = false, automatic = false }: { bell: boolean; active: boolean; background: boolean; stopped: boolean; pairing?: boolean; pipeline?: boolean; automatic?: boolean }) {
  // Fixed 14×14 slot so rows don't reflow as state changes.
  const slot: React.CSSProperties = { width: 14, height: 14, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 };
  if (bell) {
    return (
      <span style={slot} title="Agent finished" data-testid="ws-indicator-bell">
        <BellAlertIcon style={{ width: 14, height: 14, color: "#f9e2af", animation: "pulse-dot 1s ease-in-out 3" }} />
      </span>
    );
  }
  if (pairing || pipeline || active) {
    // The working dot: green for a pairing mid-turn, mauve for a pipeline run, else blue.
    const [color, title, testid] = pairing ? ["#a6e3a1", "Pairing", "ws-indicator-pairing"]
      : pipeline ? ["#cba6f7", "Pipeline running", "ws-indicator-pipeline"]
      : ["#89b4fa", "Working", "ws-indicator-working"];
    return (
      <span style={slot} title={title} data-testid={testid}>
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
  if (background) {
    // A ring rather than a dot, so it reads as "not the session itself" without relying on colour.
    return (
      <span style={slot} title="Background agent running" data-testid="ws-indicator-background">
        <span style={{ width: 10, height: 10, boxSizing: "border-box", borderRadius: "50%", border: "2px solid #89b4fa", animation: "pulse-dot 1.5s ease-in-out infinite" }} />
      </span>
    );
  }
  if (stopped) {
    return (
      <span style={slot} title={automatic ? "Not loaded; its pipeline still runs on its own" : "Stopped (not loaded)"} data-testid="ws-indicator-stopped">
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
  pipelineRunningWsIds,
  automations,
  collapsed = false,
  onToggleCollapsed,
  loadedWsIds,
  searchFocusToken,
  onSelectWorkstream,
  onOpenInbox,
  onOpenPlanning,
  onOpenSync,
  syncLevel = "off",
  syncThread = true,
  inboxUnread = 0,
  inboxMuted = false,
  inboxRepos,
  inboxError,
  onCreateProject,
  openRepositories = 0,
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
  // The search and tags start collapsed; opening them is remembered.
  const [filterOpen, setFilterOpen] = useState(() => readFlag(FILTER_OPEN_KEY));
  const toggleFilter = () => setFilterOpen((v) => writeFlag(FILTER_OPEN_KEY, !v));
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

  const [view, setView] = useState<SidebarView>(readView);
  const chooseView = (next: SidebarView) => {
    setView(next);
    try { localStorage.setItem(VIEW_KEY, next); } catch { /* persistence is best-effort */ }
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
  // Alt+K. Skips the first render so the box is not focused at startup, which
  // would swallow keystrokes meant for the terminal you just opened.
  // The box may be hidden (its section or the pane collapsed): it is shown first, then focused once rendered.
  const searchFocusHandled = useRef(searchFocusToken);
  const searchFocusPending = useRef(false);
  useEffect(() => {
    if (searchFocusToken === searchFocusHandled.current) return;
    searchFocusHandled.current = searchFocusToken;
    searchFocusPending.current = true;
    setFilterOpen((v) => (v ? v : writeFlag(FILTER_OPEN_KEY, true)));
  }, [searchFocusToken]);
  useEffect(() => {
    if (!searchFocusPending.current || !searchInputRef.current) return;
    searchFocusPending.current = false;
    searchInputRef.current.focus();
    searchInputRef.current.select();
  });
  /** The topic a drag is hovering, so the drop target is visible. */
  const [dragOverTopicId, setDragOverTopicId] = useState<string | null>(null);
  const [showRepoManager, setShowRepoManager] = useState(false);
  useEffect(() => { if (openRepositories > 0) setShowRepoManager(true); }, [openRepositories]);

  const liveCountRef = useRef(0);

  const ownActivity = useWorkstreamActivity(activity ? [] : workstreams, activeWsId);
  const { working, background, finished } = activity ?? ownActivity;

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
  const filtering = searching || tagId !== null;
  const automaticWsIds = new Set(automations?.keys());
  const byId = new Map(workstreams.map((w) => [w.id, w]));
  const removalFailed = new Set([...(provisioning ?? [])].filter(([, state]) => !!state.warning).map(([id]) => id));
  const rows = topicRows({ topics, workstreams, view, alwaysShow: removalFailed, tagId, search, loadedWsIds, automaticWsIds, repoName });
  const visibleWorkstreams = rows.flatMap((row) => row.workstreams);
  // Archived workstreams aren't in the sidebar at all, so they aren't "elsewhere" either.
  const archivedTopics = new Set(topics.filter((t) => t.status === "archived").map((t) => t.id));
  const listable = workstreams.filter((w) => !isArchived(w) && !archivedTopics.has(w.topic_id));
  const elsewhereCount = matchesElsewhere(listable, visibleWorkstreams, search, repoName);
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
  const archivedIn = new Map<string, number>();
  for (const ws of workstreams) if (isArchived(ws)) archivedIn.set(ws.topic_id, (archivedIn.get(ws.topic_id) ?? 0) + 1);

  const renderWorkstreamRow = (ws: Workstream) => {
          const isActive = ws.id === activeWsId;
          const project = getProject(ws.project_id);
          const isBeingDragged = draggedWsId === ws.id;
          const archived = isArchived(ws);
          const automation = automations?.get(ws.id);
          return (
            <div
              key={ws.id}
              data-testid="workstream-item"
              data-workstream-id={ws.id}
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
                    background={background.has(ws.id)}
                    stopped={!!loadedWsIds && !loadedWsIds.has(ws.id)}
                    pairing={pairRunningWsIds?.has(ws.id) ?? false}
                    pipeline={pipelineRunningWsIds?.has(ws.id) ?? false}
                    automatic={!!automation && !automation.paused}
                  />
                  {(() => {
                    const mode = ws.mode ?? "conversation";
                    const Icon = MODE_ICONS[mode];
                    const label = automation
                      ? `${MODE_LABELS[mode]} mode, ${automation.by === "schedule" ? "runs on a schedule" : "runs on events"}${automation.paused ? " (paused)" : ""}`
                      : `${MODE_LABELS[mode]} mode`;
                    return (
                      <span data-testid={`ws-mode-${ws.id}`} data-mode={mode} data-automatic={automation?.by} role="img" aria-label={label} title={label} style={{ display: "flex", flexShrink: 0, color: "#7f849c", opacity: automation?.paused ? 0.5 : 1 }}>
                        {automation ? <AutomaticPipelineIcon size={14} /> : <Icon style={{ width: 12, height: 12 }} />}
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
                      {ws.name}
                    </span>
                  )}
                  {automation?.paused && !pipelineHeadlines?.get(ws.id) && (
                    <span data-testid={`ws-automation-paused-${ws.id}`} title="It doesn't run on its own until you resume it" style={{ ...RUN_BADGE_STYLE, background: "#45475a55", color: "#a6adc8" }}>Paused</span>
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
                  onBranchOff={onBranchOff && !archived ? () => onBranchOff(ws.id) : undefined}
                  parent={relatives(ws, workstreams).parent}
                  startedHere={relatives(ws, workstreams).children}
                  onOpenRelated={onSelectWorkstream}
                  onMoveToTopic={onMoveToTopic ? () => onMoveToTopic(ws.id) : undefined}
                  onOpenTopic={onOpenTopic ? () => onOpenTopic(ws.topic_id) : undefined}
                  onFinish={onFinishWorkstream && !archived ? () => onFinishWorkstream(ws.id) : undefined}
                  onArchive={() => onArchiveWorkstream(ws.id)}
                  onCloseWorkstream={onCloseWorkstream ? () => onCloseWorkstream(ws.id) : undefined}
                  isLoaded={!!loadedWsIds && loadedWsIds.has(ws.id)}
                  keepsRunning={(!!automation && !automation.paused) || (pipelineRunningWsIds?.has(ws.id) ?? false)}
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
    const members = row.workstreams;
    const collapsed = collapsedSections[topic.id] === true;
    const target = dragOverTopicId === topic.id;
    const archivedCount = archivedIn.get(topic.id) ?? 0;
    // A workstream whose topic isn't loaded has no header to show: just its row.
    if (isPlaceholderTopic(topic)) return <div key={topic.id} style={{ marginBottom: 2 }}>{members.map((ws) => renderWorkstreamRow(ws))}</div>;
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
                  <ActivityIndicator bell={members.some((w) => finished.has(w.id))} active={members.some((w) => working.has(w.id))} background={members.some((w) => background.has(w.id))} stopped={false} pairing={members.some((w) => pairRunningWsIds?.has(w.id))} pipeline={members.some((w) => pipelineRunningWsIds?.has(w.id))} />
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
              <button type="button" data-testid={`ws-topic-new-${topic.id}`} aria-label={`New workstream in ${topic.name}`} title="New workstream in this topic" onClick={() => onCreateWorkstream(topic.id)} style={sidebarBtnStyle}>
                <PlusIcon style={{ width: 13, height: 13 }} />
              </button>
            </div>
            {!collapsed && <div style={{ marginLeft: 12 }}>{members.map((ws) => renderWorkstreamRow(ws))}</div>}
        </>
      </div>
    );
  };

  if (collapsed) {
    return (
      <div data-testid="sidebar-strip" style={{ width: 30, minWidth: 30, background: "#11111b", borderRight: "1px solid #313244", display: "flex", flexDirection: "column", alignItems: "center", padding: "8px 0", gap: 6 }}>
        <button type="button" data-testid="sidebar-expand" aria-label="Show the left pane" title={`Show the left pane (${shortcutLabel("Alt+Z")})`} onClick={onToggleCollapsed} style={addButtonStyle}>
          <ChevronDoubleRightIcon style={{ width: 14, height: 14 }} />
        </button>
        <div style={{ flex: 1 }} />
        {onOpenInbox && (
          <button type="button" data-testid="strip-inbox" aria-label={inboxMuted ? "Inbox, muted" : `Inbox, ${inboxUnread} unread`} title={inboxMuted ? "Inbox (muted)" : inboxUnread > 0 ? `${inboxUnread} unread in the Inbox` : "Inbox"} onClick={onOpenInbox} style={{ ...addButtonStyle, position: "relative" }}>
            {inboxMuted ? <BellSlashIcon style={{ width: 14, height: 14, color: "#f9e2af" }} /> : <InboxIcon style={{ width: 14, height: 14, color: inboxUnread > 0 ? "#f38ba8" : "inherit" }} />}
            {inboxUnread > 0 && !inboxMuted && <span aria-hidden style={{ position: "absolute", top: 1, right: 1, width: 6, height: 6, borderRadius: "50%", background: "#f38ba8" }} />}
          </button>
        )}
      </div>
    );
  }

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
        <span>Workstreams</span>
        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
        <button
          type="button"
          data-testid="ws-filter-toggle"
          aria-expanded={filterOpen}
          aria-label={filterOpen ? "Hide filters" : "Show filters"}
          data-filtering={filtering ? "true" : "false"}
          onClick={toggleFilter}
          style={{ ...addButtonStyle, color: filtering ? "#89b4fa" : addButtonStyle.color, position: "relative" }}
          title={filtering ? (filterOpen ? "Hide filters (a filter is on)" : "Show filters (a filter is on)") : filterOpen ? "Hide filters" : "Show filters"}
        >
          <FunnelIcon style={{ width: 14, height: 14 }} />
          {filtering && !filterOpen && (
            <span aria-hidden style={{ position: "absolute", top: 2, right: 2, width: 5, height: 5, borderRadius: "50%", background: "#89b4fa" }} />
          )}
        </button>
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
        {onToggleCollapsed && (
          <button type="button" data-testid="sidebar-collapse" aria-label="Hide the left pane" title={`Hide the left pane (${shortcutLabel("Alt+Z")})`} onClick={onToggleCollapsed} style={addButtonStyle}>
            <ChevronDoubleLeftIcon style={{ width: 14, height: 14 }} />
          </button>
        )}
        </div>
      </div>

      {startArea}
      <div role="group" aria-label="Show" data-testid="ws-view" style={{ display: "flex", margin: "2px 8px 6px", border: "1px solid #313244", borderRadius: 5, overflow: "hidden", flexShrink: 0 }}>
        {VIEWS.map(({ id, label, title }) => (
          <button
            key={id}
            type="button"
            data-testid={`ws-view-${id}`}
            aria-pressed={view === id}
            title={title}
            onClick={() => chooseView(id)}
            style={{ flex: 1, padding: "3px 0", background: view === id ? "#89b4fa33" : "transparent", color: view === id ? "#89b4fa" : "#7f849c", border: "none", fontSize: 10, fontWeight: view === id ? 600 : 400, cursor: "pointer", fontFamily: "inherit" }}
          >
            {label}
          </button>
        ))}
      </div>
      <div style={{ flex: 1, overflowY: "auto", padding: "0 4px" }}>
        {activeWorkstreams.length === 0 && (
          <div style={{ padding: "8px 8px", color: "#45475a", fontSize: 11 }}>
            No workstreams yet
          </div>
        )}
        {/* Search sits above the stops because it is the narrower question:
            you pick a stop occasionally and type a name constantly. */}
        {filterOpen && (
        <div data-testid="ws-filter-section">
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
        {/* An empty list under a stop is ambiguous: nothing matches, or nothing
            matches *here*. Only the second is actionable, and only this line
            distinguishes them. */}
        {searching && visibleWorkstreams.length === 0 && elsewhereCount > 0 && (
          <div
            data-testid="ws-search-elsewhere"
            style={{ padding: "4px 6px", color: "#f9e2af", fontSize: 10 }}
          >
            No matches {view === "all" ? "with this tag" : `among ${view} workstreams`} — {elsewhereCount}{" "}
            {view === "loaded" ? "not loaded" : view === "automatic" ? "not automatic" : "under another tag"}
          </div>
        )}
        {(
          <div data-testid="ws-tag-filter" style={{ display: "flex", flexWrap: "wrap", gap: 3, padding: "4px 4px 6px", alignItems: "center" }}>
            {(tags.length > 0 ? [null, ...tags.slice().sort((a, b) => a.name.localeCompare(b.name))] : []).map((tag) => {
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
        </div>
        )}
        {activeWorkstreams.length > 0 && rows.length === 0 && !searching && (
          <div data-testid="ws-view-empty" style={{ padding: "8px 8px", color: "#6c7086", fontSize: 11 }}>
            {tagId !== null ? "Nothing here with this tag" : view === "automatic" ? "No pipeline runs on a schedule or on events" : view === "loaded" ? "No workstream is loaded" : "No workstreams"}
          </div>
        )}
        {rows.map(renderTopic)}
      </div>

      {/* Divider */}
      <div style={{ borderTop: "1px solid #313244", margin: "4px 8px" }} />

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
            title={syncThread ? SYNC_TITLES[syncLevel] : SYNC_NO_THREAD}
            style={{ ...footerButtonStyle, color: syncLevel === "critical" || syncLevel === "warning" ? "#cdd6f4" : "#6c7086" }}
            onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#1e1e2e"; }}
            onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
          >
            <span aria-hidden="true" style={{ width: 9, height: 9, margin: "0 2px", borderRadius: "50%", background: STATUS_COLORS[syncLevel], flexShrink: 0 }} />
            <span style={{ flex: 1, textAlign: "left" }}>Sync server</span>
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
        />
      )}



      {/* Archive confirmation is handled by the parent (App) via
          ArchiveWorkstreamDialog, which also offers worktree deletion. */}
    </div>
  );
}

const VIEWS: readonly { id: SidebarView; label: string; title: string }[] = [
  { id: "all", label: "All", title: "Every workstream that isn't archived" },
  { id: "loaded", label: "Loaded", title: "Workstreams whose tiles are open" },
  { id: "automatic", label: "Automatic", title: "Pipelines that run on their own, on a schedule or on events, loaded or not" },
];
const VIEW_KEY = "ws-sidebar-view";

function readView(): SidebarView {
  try {
    const saved = VIEWS.find((v) => v.id === localStorage.getItem(VIEW_KEY));
    if (saved) return saved.id;
    // The Loaded chip this replaced.
    return localStorage.getItem("ws-sidebar-loaded-only") === "1" ? "loaded" : "all";
  } catch {
    return "all";
  }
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

const FILTER_OPEN_KEY = "ws-sidebar-filter-open";

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

/** Remembers `on` (best-effort) and returns it, so it can be a state updater's result. */
function writeFlag(key: string, on: boolean): boolean {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch { /* persistence is best-effort */ }
  return on;
}
