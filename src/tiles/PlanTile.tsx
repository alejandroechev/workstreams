// @test-skip: tile shell composition; pure helpers + component tests live separately
import { useState, useEffect, useCallback, useMemo, useRef, lazy, Suspense } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { MarkdownView } from "../ui/MarkdownView";
import { FileEditorView, type MarkdownViewState } from "../files/FileEditorView";
import type { BufferSnapshot } from "../files/FileBufferRegistry";
import { MarkdownModeSelector } from "../ui/components/MarkdownModeSelector";
import { GrillAnswerView } from "./grill/GrillAnswerView";
import { AcceptanceReviewView } from "./acceptance/AcceptanceReviewView";
import RepoExplorerTile from "./RepoExplorerTile";
import { NewFeatureRunDialog } from "./feature-run/NewFeatureRunDialog";
import { RunBanner } from "./feature-run/RunBanner";
import { RunConfigTab } from "./feature-run/RunConfigTab";
import { RunLog } from "./feature-run/RunLog";
import { RunOverview } from "./feature-run/RunOverview";
import { RunsBar } from "./feature-run/RunsBar";
import { StageStrip } from "./feature-run/StageStrip";
import { onFocusRun, requestOpenWorkstream, takeFocusRun } from "../domain/open-workstream";
import {
  STAGES,
  STAGE_TAB,
  acceptanceApproval,
  gateMarks,
  grillStatus,
  inferStages,
  planReviewStatus,
  type StageKey,
  type StripStage,
} from "../domain/feature-runs";
import type { FeatureRun, FeatureRunDetail } from "../domain/feature-run-engine";
import { useBackend } from "../backend/context";
import { parseViewState } from "../domain/tile-view-state";
import { activityFor, commitsForTodo, findingsForTodo, graphPollMs, mentionsTodo, type GitCommit } from "../domain/todo-history";
import { todoLinks } from "../domain/plan-graph";
import { TodoDrawer } from "./feature-run/TodoDrawer";
import { useTileViewStatePersist } from "../domain/useTileViewStatePersist";
import {
  applyFilter,
  sortByLastTouchedDesc,
  todosForPlan,
  type FeatureFilter,
} from "../domain/feature-discovery";
import type {
  FeatureSummary,
  SessionFeaturesPayload,
  AcceptanceStatus,
  AcceptanceTest,
  SessionReviewFinding,
  SessionTodo,
  SessionTodoDep,
} from "../backend/types";
import {
  DocumentTextIcon,
  ClipboardDocumentListIcon,
  ShareIcon,
  ChartBarSquareIcon,
  ChatBubbleLeftRightIcon,
  ArrowPathIcon,
  QueueListIcon,
  CodeBracketSquareIcon,
  AdjustmentsHorizontalIcon,
} from "@heroicons/react/24/outline";

/** React Flow and dagre load only when the Graph tab is shown (ADR 050). */
const FeatureGraph = lazy(() => import("./feature-run/FeatureGraph"));

interface Props {
  tileId: string;
  isFocused: boolean;
  linkedSessionIds?: string[];
  configJson?: string;
  onConfigChange?: (configJson: string) => void;
  workstreamVisible?: boolean;
  /** The workstream the tile is in: runs start from it (ADR 049). */
  workstreamId?: string;
  workstreamName?: string;
}

type TabId = "overview" | "grill" | "acceptance" | "graph" | "log" | "changes" | "config";

const TABS: { id: TabId; label: string; icon: React.ComponentType<React.SVGProps<SVGSVGElement>> }[] = [
  { id: "overview", label: "Overview", icon: ChartBarSquareIcon },
  { id: "grill", label: "Grill", icon: ChatBubbleLeftRightIcon },
  { id: "acceptance", label: "Acceptance", icon: ClipboardDocumentListIcon },
  { id: "graph", label: "Graph", icon: ShareIcon },
];

/** A feature run's tabs: the feature's, then its Log, Changes and Config (ADR 049). */
const ALL_TABS: typeof TABS = [
  ...TABS,
  { id: "log", label: "Log", icon: QueueListIcon },
  { id: "changes", label: "Changes", icon: CodeBracketSquareIcon },
  { id: "config", label: "Config", icon: AdjustmentsHorizontalIcon },
];

const STATUS_COLORS: Record<string, { bg: string; fg: string; label: string }> = {
  drafting: { bg: "#3a3a52", fg: "#cdd6f4", label: "Drafting" },
  active: { bg: "#1f4d2b", fg: "#a6e3a1", label: "Active" },
  completed: { bg: "#2e3252", fg: "#89b4fa", label: "Completed" },
  archived: { bg: "#3a3a3a", fg: "#999", label: "Archived" },
  orphan: { bg: "#5a2a2a", fg: "#f38ba8", label: "Orphan" },
};

function StatusPill({ status }: { status: FeatureSummary["derivedStatus"] }) {
  const s = STATUS_COLORS[status] ?? STATUS_COLORS.drafting;
  return (
    <span
      data-testid={`feature-status-pill-${status}`}
      style={{
        background: s.bg,
        color: s.fg,
        padding: "1px 6px",
        borderRadius: 3,
        fontSize: 9,
        textTransform: "uppercase",
        letterSpacing: 0.5,
      }}
    >
      {s.label}
    </span>
  );
}

function ProgressBar({ done, total }: { done: number; total: number }) {
  if (total === 0) {
    return <span style={{ color: "#666", fontSize: 10 }}>—</span>;
  }
  const pct = Math.round((done / total) * 100);
  return (
    <div
      data-testid="feature-progress-bar"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 6,
        fontSize: 10,
        color: "#aaa",
        width: "100%",
      }}
    >
      <div
        style={{
          flex: 1,
          height: 4,
          background: "#1e1e2e",
          borderRadius: 2,
          overflow: "hidden",
        }}
      >
        <div style={{ width: `${pct}%`, height: "100%", background: "#a6e3a1" }} />
      </div>
      <span>
        {done}/{total}
      </span>
    </div>
  );
}

const ACCEPTANCE_STATUSES: AcceptanceStatus[] = [
  "not_run",
  "pass",
  "pass_unverified",
  "fail",
  "blocked",
];

const ACCEPTANCE_LABELS: Record<AcceptanceStatus, string> = {
  not_run: "Not run",
  pass: "Pass",
  pass_unverified: "Pass (unverified)",
  fail: "Fail",
  blocked: "Blocked",
};

/** Only shown where the name alone does not carry the meaning. */
const ACCEPTANCE_HINTS: Partial<Record<AcceptanceStatus, string>> = {
  pass_unverified:
    "Passed on an agent's judgement of a screenshot rather than a mechanical " +
    "signal. Does not count as done until you accept it.",
};

const ACCEPTANCE_COLORS: Record<AcceptanceStatus, string> = {
  not_run: "#6c7086",
  pass: "#a6e3a1",
  // Deliberately not the `pass` green: at a glance this must not read as done.
  pass_unverified: "#94e2d5",
  fail: "#f38ba8",
  blocked: "#f9e2af",
};

/**
 * The acceptance tests a feature will be judged against.
 *
 * Renders the `acceptance_tests` table rather than `acceptance.md`, because the
 * prose does not carry the part you come here for: current status, when it last
 * ran, and why it failed. The file remains the source of truth for the tests
 * themselves — nothing here edits a test's title or body.
 */
function AcceptanceTab({
  tests,
  onSetStatus,
}: {
  tests: AcceptanceTest[];
  onSetStatus: (
    testId: string,
    status: AcceptanceStatus,
    notes: string | null,
  ) => void | Promise<void>;
}) {
  if (tests.length === 0) {
    return (
      <div style={{ padding: 12, opacity: 0.6, fontSize: 12 }}>
        No acceptance tests for this feature.
      </div>
    );
  }

  const counts = tests.reduce<Record<string, number>>((acc, test) => {
    acc[test.status] = (acc[test.status] ?? 0) + 1;
    return acc;
  }, {});

  return (
    <div style={{ padding: 12 }} data-testid="acceptance-list">
      <div
        data-testid="acceptance-summary"
        style={{ display: "flex", gap: 10, marginBottom: 10, fontSize: 11 }}
      >
        {ACCEPTANCE_STATUSES.filter((status) => counts[status]).map((status) => (
          <span key={status} style={{ color: ACCEPTANCE_COLORS[status] }}>
            {counts[status]} {ACCEPTANCE_LABELS[status].toLowerCase()}
          </span>
        ))}
      </div>
      {tests.map((test) => (
        <div
          key={test.id}
          data-testid={`acceptance-test-${test.at_id}`}
          style={{
            border: "1px solid #2a2a2a",
            borderLeft: `3px solid ${ACCEPTANCE_COLORS[test.status]}`,
            borderRadius: 4,
            padding: "8px 10px",
            marginBottom: 6,
          }}
        >
          <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
            <span
              style={{ color: "#89b4fa", fontSize: 11, fontWeight: 600, flexShrink: 0 }}
            >
              {test.at_id}
            </span>
            <span style={{ flex: 1, fontSize: 12, color: "#cdd6f4", minWidth: 0 }}>
              {test.title}
            </span>
          </div>
          <div
            style={{
              display: "flex",
              gap: 8,
              fontSize: 10,
              color: "#6c7086",
              marginTop: 2,
            }}
          >
            {test.validates && <span>validates {test.validates}</span>}
            {test.automation && (
              <span
                data-testid={`acceptance-automation-${test.at_id}`}
                title="How this test is run"
              >
                {test.automation}
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6 }}>
            {ACCEPTANCE_STATUSES.map((status) => (
              <button
                key={status}
                data-testid={`acceptance-set-${test.at_id}-${status}`}
                onClick={() => onSetStatus(test.id, status, test.notes)}
                aria-pressed={test.status === status}
                title={ACCEPTANCE_HINTS[status]}
                style={{
                  background: test.status === status ? "#313244" : "transparent",
                  color: test.status === status ? ACCEPTANCE_COLORS[status] : "#6c7086",
                  border: "1px solid #2a2a2a",
                  borderRadius: 3,
                  padding: "1px 7px",
                  cursor: "pointer",
                  font: "inherit",
                  fontSize: 10,
                }}
              >
                {ACCEPTANCE_LABELS[status]}
              </button>
            ))}
            {test.last_run_at && (
              <span style={{ fontSize: 10, color: "#45475a", marginLeft: "auto" }}>
                {test.last_run_at.slice(0, 16).replace("T", " ")}
              </span>
            )}
          </div>
          {test.notes && (
            <div style={{ fontSize: 10, color: "#a6adc8", marginTop: 4 }}>{test.notes}</div>
          )}
        </div>
      ))}
    </div>
  );
}

function TodoList({ todos }: { todos: SessionTodo[] }) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  if (todos.length === 0) {
    return <div style={{ padding: 12, opacity: 0.6 }}>No todos for this plan.</div>;
  }
  const groups: Record<string, SessionTodo[]> = {};
  for (const t of todos) {
    (groups[t.status] ??= []).push(t);
  }
  const order = ["in_progress", "pending", "blocked", "done", "archived"];
  return (
    <div style={{ padding: 12 }}>
      {order
        .filter((s) => groups[s])
        .map((status) => (
          <div key={status} style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 11, color: "#aaa", marginBottom: 4 }}>
              {status} ({groups[status].length})
            </div>
            {groups[status].map((t) => {
              const isOpen = expanded.has(t.id);
              return (
                <div
                  key={t.id}
                  style={{
                    padding: 6,
                    borderLeft: "2px solid #313244",
                    marginBottom: 4,
                    fontSize: 12,
                    cursor: t.description ? "pointer" : "default",
                  }}
                  onClick={() => {
                    if (!t.description) return;
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(t.id)) next.delete(t.id);
                      else next.add(t.id);
                      return next;
                    });
                  }}
                >
                  <div>
                    <span style={{ opacity: 0.5 }}>{t.id}</span> · {t.title}
                  </div>
                  {isOpen && t.description && (
                    <div style={{ marginTop: 4, fontSize: 11, color: "#aaa", whiteSpace: "pre-wrap" }}>
                      {t.description}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        ))}
    </div>
  );
}

export default function PlanTile({ tileId, linkedSessionIds, configJson, onConfigChange, workstreamVisible = true, workstreamId, workstreamName }: Props) {
  const backend = useBackend();
  /** A child workstream's Plan tile shows one run for life (ADR 049). */
  const runTileId = useMemo(() => {
    try {
      const parsed = JSON.parse(configJson || "{}") as { featureRunId?: unknown };
      return typeof parsed.featureRunId === "string" ? parsed.featureRunId : null;
    } catch {
      return null;
    }
  }, [configJson]);
  const [runs, setRuns] = useState<FeatureRun[]>([]);
  const [shownRunId, setShownRunId] = useState<string | null>(null);
  const [runDetail, setRunDetail] = useState<FeatureRunDetail | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  // The workstream's name for the dialog, read when the host doesn't pass it.
  const [resolvedWorkstreamName, setResolvedWorkstreamName] = useState<string | null>(null);
  useEffect(() => {
    if (workstreamName || !workstreamId) return;
    let cancelled = false;
    backend.listWorkstreams()
      .then((all) => { if (!cancelled) setResolvedWorkstreamName(all.find((w) => w.id === workstreamId)?.name ?? null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [backend, workstreamId, workstreamName]);
  const viewRunId = runTileId ?? shownRunId;
  const viewedRun = viewRunId && runDetail?.run.id === viewRunId ? runDetail.run : null;
  const runMode = viewRunId !== null;
  const sessionId = runMode ? viewedRun?.sessionId : linkedSessionIds?.[0];

  const [payload, setPayload] = useState<SessionFeaturesPayload>({ features: [], currentPlanId: null });
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [filter, setFilter] = useState<FeatureFilter>("active");
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [planMd, setPlanMd] = useState<string | null>(null);
  const [grillMd, setGrillMd] = useState<string | null>(null);
  const [acceptanceMd, setAcceptanceMd] = useState<string | null>(null);
  const [editorSnapshot, setEditorSnapshot] = useState<BufferSnapshot | null>(null);
  const [editorViewState, setEditorViewState] = useState<MarkdownViewState | null>(null);
  // The Grill tab opens in Answer mode (ADR 034); Edit/Preview/Slides are the file itself.
  const [grillAnswering, setGrillAnswering] = useState(true);
  // The Acceptance tab opens in Review mode (ADR 037); List records results.
  const [acceptanceMode, setAcceptanceMode] = useState<"review" | "list">("review");
  const [todos, setTodos] = useState<SessionTodo[]>([]);
  const [acceptanceTests, setAcceptanceTests] = useState<AcceptanceTest[]>([]);
  const [gitCommits, setGitCommits] = useState<GitCommit[]>([]);
  /** The workstream's folder, for an interactive feature's commits. */
  const [workspaceDir, setWorkspaceDir] = useState<string | null>(null);
  /** The graph's selected todo, for the feature it was selected in. */
  const [selectedTodo, setSelectedTodo] = useState<{ feature: string | null; id: string } | null>(null);
  const [findings, setFindings] = useState<SessionReviewFinding[]>([]);
  /** A commit's diff: in the Changes tab for a run, over the graph otherwise. */
  const [changesCommit, setChangesCommit] = useState<string | null>(null);
  const [graphCommit, setGraphCommit] = useState<string | null>(null);
  /** The plan whose tests are loaded, so a refresh does not need `selected`,
   *  which is derived further down the render. */
  const loadedPlanRef = useRef<string | null>(null);
  const [deps, setDeps] = useState<SessionTodoDep[]>([]);
  const effectiveName = runMode ? viewedRun?.name ?? null : selectedName;

  const loadRuns = useCallback(async () => {
    if (runTileId || !workstreamId) return;
    try {
      setRuns(await backend.listFeatureRuns(workstreamId));
    } catch (err) {
      console.error("PlanTile listFeatureRuns failed", err);
    }
  }, [backend, runTileId, workstreamId]);

  /** The run shown now: a read for another (a stale event) is dropped. */
  const viewRunRef = useRef(viewRunId);
  viewRunRef.current = viewRunId;
  const loadRun = useCallback(async () => {
    if (!viewRunId) {
      if (viewRunRef.current === null) setRunDetail(null);
      return;
    }
    try {
      const detail = await backend.getFeatureRun(viewRunId);
      if (viewRunRef.current === viewRunId) setRunDetail(detail);
    } catch (err) {
      console.error("PlanTile getFeatureRun failed", err);
    }
  }, [backend, viewRunId]);

  // Runs move on their own: follow the `feature-run` events.
  useEffect(() => {
    void loadRuns();
    void loadRun();
    let unlisten: UnlistenFn | undefined;
    let disposed = false;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    listen<{ id: string }>("feature-run", () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => { void loadRuns(); void loadRun(); }, 50);
    }).then((fn) => { if (disposed) fn(); else unlisten = fn; }).catch(() => {});
    return () => {
      disposed = true;
      if (debounce) clearTimeout(debounce);
      if (unlisten) unlisten();
    };
  }, [loadRuns, loadRun]);

  /** Re-reads just the tests, so setting a status does not reload the feature. */
  const loadAcceptance = useCallback(async () => {
    const planId = loadedPlanRef.current;
    if (!sessionId || !planId) return;
    const tests = await backend
      .listSessionAcceptanceTests(sessionId, planId)
      .catch(() => [] as AcceptanceTest[]);
    setAcceptanceTests(tests);
  }, [backend, sessionId]);

  /** Re-reads the todos and their dependencies, for the live graph (ADR 050). */
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  const loadTodos = useCallback(async () => {
    if (!sessionId) return;
    const [allTodos, allDeps] = await Promise.all([
      backend.listSessionTodos(sessionId).catch(() => null),
      backend.listSessionTodoDeps(sessionId).catch(() => null),
    ]);
    if (sessionRef.current !== sessionId) return;
    if (allTodos) setTodos(allTodos);
    if (allDeps) setDeps(allDeps);
  }, [backend, sessionId]);

  const load = useCallback(async () => {
    if (!sessionId) return;
    try {
      const p = await backend.listSessionFeatures(sessionId);
      setPayload(p);
    } catch (err) {
      console.error("PlanTile listSessionFeatures failed", err);
    }
  }, [backend, sessionId]);

  // Initial load + subscribe to backend events. A run's own events also
  // re-read its session's features (its files appear as stages finish).
  useEffect(() => {
    if (!sessionId) return;
    let unlisten: UnlistenFn | undefined;
    let unlistenRun: UnlistenFn | undefined;
    let disposed = false;
    let debounce: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => void load(), 200);
    };
    void load();
    void backend.watchSessionFeatures(sessionId).catch(() => {});
    listen<{ sessionId: string }>("session-features-changed", (event) => {
      if (event.payload?.sessionId !== sessionId) return;
      later();
    }).then((fn) => { if (disposed) fn(); else unlisten = fn; }).catch(() => {});
    if (runMode) {
      // A run's events (a tool call that changed a todo, a stage change)
      // refresh the graph straight away.
      listen<{ id: string }>("feature-run", (event) => {
        if (event.payload?.id !== viewRunId) return;
        void loadTodos();
        later();
      }).then((fn) => { if (disposed) fn(); else unlistenRun = fn; }).catch(() => {});
    }
    return () => {
      disposed = true;
      if (debounce) clearTimeout(debounce);
      if (unlisten) unlisten();
      if (unlistenRun) unlistenRun();
      backend.unwatchSessionFeatures(sessionId).catch(() => {});
    };
  }, [backend, sessionId, load, loadTodos, runMode, viewRunId]);

  // The graph's fallback poll, which also serves interactive sessions: their
  // todos change in a session.db no run reports on.
  const graphShown = activeTab === "graph";
  useEffect(() => {
    if (!graphShown || !sessionId || !workstreamVisible) return;
    const timer = setInterval(() => {
      void loadTodos();
      if (viewRunId) void loadRun();
    }, graphPollMs());
    return () => clearInterval(timer);
  }, [graphShown, sessionId, workstreamVisible, loadTodos, loadRun, viewRunId]);

  // Per-feature heavier loads when the selection changes.
  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    const feat = payload.features.find((f) => f.name === effectiveName);
    if (!feat) {
      setPlanMd(null);
      setGrillMd(null);
      setAcceptanceMd(null);
      setTodos([]);
      setDeps([]);
      setAcceptanceTests([]);
      loadedPlanRef.current = null;
      return;
    }
    const readSession = (name: string) =>
      invoke<string>("read_session_file", { sessionId, relativePath: `files/features/${feat.name}/${name}` }).catch(() => null);
    Promise.all([
      feat.hasPlan ? readSession("plan.md") : Promise.resolve(null),
      backend.listSessionTodos(sessionId).catch(() => [] as SessionTodo[]),
      backend.listSessionTodoDeps(sessionId).catch(() => [] as SessionTodoDep[]),
      feat.planId
        ? backend
            .listSessionAcceptanceTests(sessionId, feat.planId)
            .catch(() => [] as AcceptanceTest[])
        : Promise.resolve([] as AcceptanceTest[]),
      feat.hasGrillMe ? readSession("grill-me.md") : Promise.resolve(null),
      readSession("acceptance.md"),
    ]).then(([plan, allTodos, allDeps, tests, grill, acceptance]) => {
      if (cancelled) return;
      setPlanMd(plan);
      setTodos(allTodos);
      setDeps(allDeps);
      setAcceptanceTests(tests);
      setGrillMd(typeof grill === "string" ? grill : null);
      setAcceptanceMd(typeof acceptance === "string" ? acceptance : null);
      loadedPlanRef.current = feat.planId ?? null;
    });
    return () => { cancelled = true; };
  }, [backend, sessionId, effectiveName, payload.features]);

  // View-state hydration (per Q2.9: drop stale keys silently).
  const hydratedRef = useRef(false);
  useEffect(() => {
    if (!workstreamVisible || hydratedRef.current) return;
    hydratedRef.current = true;
    const vs = parseViewState(configJson, "plan");
    if (vs.activeTab && ALL_TABS.some((t) => t.id === vs.activeTab)) {
      setActiveTab(vs.activeTab as TabId);
    }
  }, [workstreamVisible, configJson]);

  useTileViewStatePersist(
    configJson,
    "plan",
    { activeTab },
    onConfigChange,
    { enabled: hydratedRef.current },
  );

  const sortedFiltered = useMemo(
    () => sortByLastTouchedDesc(applyFilter(payload.features, filter)),
    [payload.features, filter],
  );

  // Keep the selection valid: when the filtered list changes and the
  // current selection is no longer visible, snap to the first row.
  useEffect(() => {
    if (sortedFiltered.length === 0) {
      if (selectedName !== null) setSelectedName(null);
      return;
    }
    if (selectedName && sortedFiltered.some((f) => f.name === selectedName)) return;
    setSelectedName(sortedFiltered[0].name);
  }, [sortedFiltered, selectedName]);

  const selected = runMode
    ? payload.features.find((f) => f.name === viewedRun?.name) ?? null
    : sortedFiltered.find((f) => f.name === selectedName) ?? null;
  const planTodos = selected ? todosForPlan(todos, selected.planId) : [];
  const todoKey = planTodos.map((t) => t.id).join(",");

  useEffect(() => {
    if (runMode || !workstreamId) return;
    let cancelled = false;
    backend.featureRunWorkspace(workstreamId)
      .then((w) => { if (!cancelled) setWorkspaceDir(w.directory); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [backend, runMode, workstreamId]);

  // The commits naming one of the plan's todos (whole messages): a run's are
  // those since the commit it started from; an interactive feature's are
  // found by id over the whole history. Re-read as the run moves.
  const commitDir = runMode ? viewedRun?.directory ?? null : workspaceDir;
  const commitRange = runMode && viewedRun?.baseCommit ? `${viewedRun.baseCommit}..HEAD` : null;
  const runUpdatedAt = viewedRun?.updatedAt;
  useEffect(() => {
    if (!commitDir || !todoKey) { setGitCommits([]); return; }
    let cancelled = false;
    backend.gitTodoCommits(commitDir, commitRange, todoKey.split(","))
      .then((log) => { if (!cancelled) setGitCommits(log); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [backend, commitDir, commitRange, todoKey, runUpdatedAt]);
  const commits = gitCommits.filter((c) => planTodos.some((t) => mentionsTodo(c.body ?? c.message, t.id))).length;

  const selectedTodoId = selectedTodo && selectedTodo.feature === effectiveName ? selectedTodo.id : null;
  const drawerTodo = selectedTodoId ? planTodos.find((t) => t.id === selectedTodoId) ?? null : null;
  const selectTodo = useCallback((id: string | null) => {
    setSelectedTodo(id ? { feature: effectiveName, id } : null);
  }, [effectiveName]);
  // A run's review findings, for the todo open in the drawer.
  useEffect(() => {
    if (!runMode || !sessionId || !selectedTodoId) return;
    let cancelled = false;
    backend.listSessionReviewFindings(sessionId)
      .then((rows) => { if (!cancelled) setFindings(rows); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [backend, runMode, sessionId, selectedTodoId, runUpdatedAt]);

  /** `report` off: the caller shows the error itself (the banner does). */
  const act = useCallback(async (action: () => Promise<unknown>, report = true) => {
    setRunError(null);
    try {
      await action();
      await loadRun();
      await loadRuns();
    } catch (err) {
      if (report) setRunError(err instanceof Error ? err.message : String(err));
      throw err;
    }
  }, [loadRun, loadRuns]);

  // An Inbox item about a run focuses it (ADR 049): now, or once its runs load.
  useEffect(() => {
    const owns = (id: string) => id === runTileId || runs.some((run) => run.id === id);
    const focus = () => {
      const id = takeFocusRun(tileId, owns);
      if (id && id !== runTileId) { setShownRunId(id); setChangesCommit(null); setActiveTab("overview"); }
    };
    focus();
    return onFocusRun(focus);
  }, [runs, runTileId, tileId]);

  const runsBar = !runTileId && workstreamId ? (
    <RunsBar
      runs={runs}
      shown={shownRunId}
      onShow={(id) => { setShownRunId(id); setChangesCommit(null); setActiveTab("overview"); }}
      onOpenWorkstream={requestOpenWorkstream}
      onNewRun={() => setDialogOpen(true)}
    />
  ) : null;
  // One stable place for the dialog: the first child of the tile's root in
  // both layouts, keyed, so a session that loads while it is open doesn't
  // remount it and wipe what was typed.
  const dialog = dialogOpen && workstreamId ? (
    <NewFeatureRunDialog
      key="new-feature-run-dialog"
      backend={backend}
      workstreamId={workstreamId}
      workstreamName={workstreamName ?? resolvedWorkstreamName ?? undefined}
      planTileId={tileId}
      lastConfig={runs[0]?.config ?? null}
      onClose={() => setDialogOpen(false)}
      onStarted={(run) => {
        setDialogOpen(false);
        void loadRuns();
        if (run.childWorkstreamId) requestOpenWorkstream(run.childWorkstreamId);
        else { setShownRunId(run.id); setActiveTab("overview"); }
      }}
    />
  ) : null;

  if (!sessionId) {
    return (
      <div data-testid="plan-tile" style={{ display: "flex", flexDirection: "column", height: "100%", color: "#aaa" }}>
        {dialog}
        {runsBar}
        <div style={{ padding: 16 }}>
          {runMode
            ? "Loading the run…"
            : "No Copilot session linked to this workstream. Link a session to see its plans."}
        </div>
      </div>
    );
  }

  // A feature planned before acceptance tests existed has none, and an empty
  // tab is a worse answer than no tab. A run always has its stages' tabs.
  const visibleTabs = runMode
    ? ALL_TABS
    : TABS.filter((tab) => tab.id !== "acceptance" || acceptanceTests.length > 0);
  // Switching to a feature without tests while Acceptance is open would
  // otherwise leave every tab unselected and the pane blank.
  const shownTab: TabId = visibleTabs.some((tab) => tab.id === activeTab)
    ? activeTab
    : "overview";
  const gate = viewedRun?.engine.gate ?? null;
  const openStage = (stage: StageKey) => {
    const tab = STAGE_TAB[stage] as TabId;
    setActiveTab(visibleTabs.some((t) => t.id === tab) ? tab : "overview");
    if (tab === "acceptance") setAcceptanceMode("review");
    if (tab === "grill") setGrillAnswering(true);
  };
  const strip = viewedRun ? (
    <StageStrip
      stages={Object.fromEntries(STAGES.map((s) => [s.key, { state: viewedRun.engine.stages[s.key] }])) as Record<StageKey, StripStage>}
      marks={gateMarks(viewedRun.config.gates, viewedRun.engine.stages)}
      onKill={viewedRun.engine.running
        ? () => { const execution = viewedRun.engine.execution ?? 0; void act(() => backend.featureRunKillStage(viewedRun.id, execution)).catch(() => {}); }
        : undefined}
      onSelect={openStage}
    />
  ) : selected && !runMode ? (
    <StageStrip
      interactive
      stages={inferStages({
        grillStatus: grillMd === null ? null : grillStatus(grillMd),
        acceptance: acceptanceApproval(acceptanceMd),
        todos: { total: selected.todosTotal, done: selected.todosDone, inProgress: selected.todosInProgress },
        reviewStatus: planMd === null ? null : planReviewStatus(planMd),
        validation: {
          total: acceptanceTests.length,
          run: acceptanceTests.filter((t) => t.status !== "not_run").length,
          failed: acceptanceTests.filter((t) => t.status === "fail").length,
        },
        planCompleted: selected.planStatus === "completed",
      })}
      onSelect={openStage}
    />
  ) : null;

  return (
    <div data-testid="plan-tile" data-run-id={viewedRun?.id} style={{ display: "flex", flexDirection: "column", height: "100%", color: "#eee" }}>
      {dialog}
      {runsBar}
      {strip}
      {viewedRun && gate && (
        <RunBanner
          key={`${gate.kind}-${gate.stage}-${gate.title}`}
          gate={gate}
          onOpenTab={(tab) => openStage(tab === "grill" ? "grill" : "plan")}
          onApprove={() => act(() => backend.featureRunApprove(viewedRun.id, gate.id), false)}
          onRequestChanges={(text) => act(() => backend.featureRunRequestChanges(viewedRun.id, text, gate.id), false)}
          onAnswer={(text) => act(() => backend.featureRunAnswer(viewedRun.id, text, gate.id), false)}
          onRetry={() => act(() => backend.featureRunRetryStage(viewedRun.id, gate.id), false)}
          onResume={(text) => act(() => backend.featureRunResume(viewedRun.id, text, gate.id), false)}
          onStop={() => act(() => backend.featureRunStop(viewedRun.id), false)}
        />
      )}
      {runError && <div data-testid="feature-run-error" role="alert" style={{ color: "#f38ba8", fontSize: 12, padding: "4px 10px" }}>{runError}</div>}
      <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
        {/* Sidebar */}
        {!runMode && (
        <div
          data-testid="plan-sidebar"
          style={{
            width: 240,
            borderRight: "1px solid #2a2a2a",
            display: "flex",
            flexDirection: "column",
            background: "#161616",
          }}
        >
          <div
            style={{
              display: "flex",
              gap: 4,
              padding: "6px 8px",
              borderBottom: "1px solid #2a2a2a",
            }}
          >
            {(["active", "completed", "all"] as const).map((f) => (
              <button
                key={f}
                data-testid={`plan-filter-${f}`}
                onClick={() => setFilter(f)}
                style={{
                  background: filter === f ? "#313244" : "transparent",
                  border: "none",
                  color: filter === f ? "#89b4fa" : "#aaa",
                  padding: "3px 8px",
                  fontSize: 11,
                  borderRadius: 3,
                  cursor: "pointer",
                  textTransform: "capitalize",
                }}
              >
                {f}
              </button>
            ))}
            <button
              onClick={() => void load()}
              title="Refresh now"
              style={{
                marginLeft: "auto",
                background: "transparent",
                border: "none",
                color: "#aaa",
                cursor: "pointer",
                padding: 2,
              }}
              data-testid="plan-refresh"
            >
              <ArrowPathIcon style={{ width: 13, height: 13 }} />
            </button>
          </div>
          <div style={{ flex: 1, overflow: "auto" }}>
            {sortedFiltered.length === 0 && (
              <div style={{ padding: 12, opacity: 0.6, fontSize: 11 }}>
                {payload.features.length === 0
                  ? "No features yet. Run grill-me in the linked Copilot session to start planning a feature."
                  : "No features match the current filter."}
              </div>
            )}
            {sortedFiltered.map((f) => {
              const isSelected = f.name === selectedName;
              const isCurrent = f.planId !== null && f.planId === payload.currentPlanId;
              return (
                <button
                  key={f.name}
                  data-testid={`feature-row-${f.name}`}
                  onClick={() => setSelectedName(f.name)}
                  style={{
                    display: "block",
                    width: "100%",
                    textAlign: "left",
                    background: isSelected ? "#2a2a2a" : "transparent",
                    border: "none",
                    borderBottom: "1px solid #222",
                    color: "#eee",
                    padding: "8px 10px",
                    cursor: "pointer",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 4 }}>
                    {isCurrent && (
                      <span
                        data-testid="feature-current-dot"
                        title="Copilot's currently active plan"
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: "50%",
                          background: "#f9e2af",
                          flexShrink: 0,
                        }}
                      />
                    )}
                    <span style={{ fontSize: 12, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {f.name}
                    </span>
                    <StatusPill status={f.derivedStatus} />
                  </div>
                  <ProgressBar done={f.todosDone} total={f.todosTotal} />
                </button>
              );
            })}
          </div>
        </div>
        )}

        {/* Detail pane */}
        <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
          {selected === null && !viewedRun ? (
            <div style={{ padding: 16, color: "#888", fontSize: 12 }}>
              {runMode ? "Loading the run…" : "Select a feature on the left."}
            </div>
          ) : (
            <>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  borderBottom: "1px solid #2a2a2a",
                  background: "#181818",
                }}
              >
                {visibleTabs.map(({ id, label, icon: Icon }) => (
                  <button
                    key={id}
                    data-testid={`plan-tab-${id}`}
                    aria-selected={shownTab === id}
                    onClick={() => setActiveTab(id)}
                    style={{
                      background: shownTab === id ? "#2a2a2a" : "transparent",
                      border: "none",
                      borderBottom: shownTab === id ? "2px solid #89b4fa" : "2px solid transparent",
                      color: "#eee",
                      padding: "8px 12px",
                      cursor: "pointer",
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 12,
                    }}
                  >
                    <Icon style={{ width: 14, height: 14 }} />
                    {label}
                    {id === "log" && runDetail && <span style={{ color: "#6c7086", fontSize: 10 }}>{runDetail.log.length}</span>}
                  </button>
                ))}
              </div>
              <div style={{ flex: 1, overflow: "auto", minHeight: 0 }}>
                {shownTab === "overview" && viewedRun && (
                  <RunOverview
                    run={viewedRun}
                    progress={{
                      todosDone: planTodos.filter((t) => t.status === "done").length,
                      todosTotal: planTodos.length,
                      acceptancePass: acceptanceTests.filter((t) => t.status === "pass" || t.status === "pass_unverified").length,
                      acceptanceFail: acceptanceTests.filter((t) => t.status === "fail").length,
                      acceptanceTotal: acceptanceTests.length,
                      commits,
                    }}
                  />
                )}
                {shownTab === "overview" && !viewedRun && selected && (
                  <OverviewTab
                    feature={selected}
                    todos={planTodos}
                    onComplete={
                      selected.planId && selected.derivedStatus === "active"
                        ? async () => {
                            if (!sessionId || !selected.planId) return;
                            await backend.completeSessionPlan(sessionId, selected.planId).catch(() => {});
                            await load();
                          }
                        : undefined
                    }
                  />
                )}
                {shownTab === "log" && viewedRun && runDetail && (
                  <RunLog entries={runDetail.log} working={!!viewedRun.engine.running} />
                )}
                {shownTab === "config" && viewedRun && (
                  <RunConfigTab run={viewedRun} onSave={(config) => act(() => backend.featureRunUpdateConfig(viewedRun.id, config))} />
                )}
                {shownTab === "changes" && viewedRun && (
                  <div data-testid="run-changes" style={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0 }}>
                    <div style={{ padding: "6px 12px", fontSize: 11, color: "#6c7086", borderBottom: "1px solid #2a2a2a", display: "flex", gap: 8 }}>
                      {changesCommit ? (
                        <>
                          <span data-testid="run-changes-commit">Commit {changesCommit.slice(0, 7)} — the Repo Explorer commit view</span>
                          <button type="button" data-testid="run-changes-all" onClick={() => setChangesCommit(null)}
                            style={{ marginLeft: "auto", background: "transparent", border: "none", color: "#89b4fa", cursor: "pointer", fontSize: 11 }}>
                            All changes
                          </button>
                        </>
                      ) : (
                        <span>Changes{viewedRun.branch ? ` on ${viewedRun.branch}` : ""} since the run started{viewedRun.baseCommit ? ` (${viewedRun.baseCommit.slice(0, 7)})` : ""} — the Repo Explorer diff view</span>
                      )}
                    </div>
                    <div style={{ flex: 1, minHeight: 0 }}>
                      <RepoExplorerTile
                        key={changesCommit ?? "branch"}
                        tileId={`feature-run-changes-${viewedRun.id}`}
                        isFocused={false}
                        rootDir={viewedRun.directory}
                        workstreamVisible={workstreamVisible}
                        configJson={JSON.stringify({ viewState: changesCommit
                          ? { activeTab: "log", commitHash: changesCommit }
                          // Exactly the commit the run started from vs HEAD (no merge base:
                          // a reset or rebase can't hide it); older runs without one, their branch.
                          : viewedRun.baseCommit
                            ? { activeTab: "diff", diffMode: "exact_base", customDiffBranch: viewedRun.baseCommit }
                            : { activeTab: "diff", diffMode: "custom_branch", customDiffBranch: viewedRun.baseBranch ?? "main" } })}
                      />
                    </div>
                  </div>
                )}
                {shownTab === "acceptance" && (() => {
                  const folder = selected ? (selected.grillMePath ?? selected.planPath)?.split("/").slice(0, -1).join("/") : null;
                  // Discovered on its own: a run that skips the grill has no grill-me.md to derive it from.
                  const acceptancePath = selected?.acceptancePath ?? (folder ? `${folder}/acceptance.md` : null);
                  const reviewing = acceptancePath !== null && acceptanceMode === "review";
                  const atGate = viewedRun && gate?.kind === "acceptance";
                  return (
                    <div style={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0 }}>
                      {acceptancePath && (
                        <div role="radiogroup" aria-label="Acceptance view mode" data-testid="acceptance-mode-selector"
                          style={{ display: "flex", gap: 2, padding: "6px 12px", borderBottom: "1px solid #2a2a2a" }}>
                          {(["review", "list"] as const).map((mode) => (
                            <button key={mode} type="button" role="radio" aria-checked={acceptanceMode === mode}
                              data-testid={`acceptance-mode-${mode}`} onClick={() => setAcceptanceMode(mode)}
                              style={{ border: "none", borderRadius: 3, padding: "2px 10px", fontSize: 11, cursor: "pointer",
                                background: acceptanceMode === mode ? "#313244" : "transparent",
                                color: acceptanceMode === mode ? "#cdd6f4" : "#7f849c" }}>
                              {mode === "review" ? "Review" : "List"}
                            </button>
                          ))}
                        </div>
                      )}
                      <div style={{ flex: 1, minHeight: 0, overflow: reviewing ? "hidden" : "auto" }}>
                        {reviewing ? (
                          <AcceptanceReviewView
                            key={acceptancePath}
                            path={acceptancePath}
                            onApprove={atGate ? () => act(() => backend.featureRunApprove(viewedRun.id, gate.id)) : undefined}
                          />
                        ) : (
                          <AcceptanceTab
                            tests={acceptanceTests}
                            onSetStatus={async (testId, status, notes) => {
                              if (!sessionId) return;
                              await backend
                                .setSessionAcceptanceStatus(sessionId, testId, status, notes)
                                .catch(() => {});
                              await loadAcceptance();
                            }}
                          />
                        )}
                      </div>
                    </div>
                  );
                })()}
                {shownTab === "graph" && (
                  <div data-testid="plan-graph-tab" style={{ height: "100%", display: "flex", minHeight: 0 }}>
                    {!selected?.planId ? (
                      <div style={{ padding: 12, opacity: 0.6, fontSize: 12 }}>No plan yet.</div>
                    ) : graphCommit && commitDir ? (
                      <div data-testid="graph-commit-diff" style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
                        <div style={{ padding: "6px 12px", fontSize: 11, color: "#6c7086", borderBottom: "1px solid #2a2a2a", display: "flex", gap: 8 }}>
                          <span>Commit {graphCommit.slice(0, 7)}</span>
                          <button type="button" data-testid="graph-commit-back" onClick={() => setGraphCommit(null)}
                            style={{ marginLeft: "auto", background: "transparent", border: "none", color: "#89b4fa", cursor: "pointer", fontSize: 11 }}>
                            Back to the graph
                          </button>
                        </div>
                        <div style={{ flex: 1, minHeight: 0 }}>
                          <RepoExplorerTile
                            key={graphCommit}
                            tileId={`plan-graph-commit-${tileId}`}
                            isFocused={false}
                            rootDir={commitDir}
                            workstreamVisible={workstreamVisible}
                            configJson={JSON.stringify({ viewState: { activeTab: "log", commitHash: graphCommit } })}
                          />
                        </div>
                      </div>
                    ) : (
                      <>
                        <Suspense fallback={<div style={{ padding: 12, opacity: 0.6, fontSize: 12 }}>Loading the graph…</div>}>
                          <FeatureGraph
                            todos={planTodos}
                            deps={deps}
                            selected={selectedTodoId}
                            onSelect={selectTodo}
                            hint={viewedRun
                              ? "Live from the run's session — refreshed on the run's events and every minute"
                              : "From this session's todos — refreshed every minute"}
                          />
                        </Suspense>
                        {drawerTodo && (() => {
                          const history = runDetail && viewedRun ? runDetail.todoHistory.filter((h) => h.todoId === drawerTodo.id) : null;
                          return (
                            <TodoDrawer
                              todo={drawerTodo}
                              links={todoLinks(drawerTodo.id, planTodos, deps)}
                              statusOf={(id) => planTodos.find((t) => t.id === id)?.status}
                              history={history}
                              activity={runDetail && history ? activityFor(runDetail.log, runDetail.todoHistory, drawerTodo.id, Infinity) : null}
                              commits={commitsForTodo(gitCommits, drawerTodo.id)}
                              findings={viewedRun ? findingsForTodo(findings, drawerTodo.id) : null}
                              onSelect={selectTodo}
                              onClose={() => selectTodo(null)}
                              onOpenDiff={(hash) => {
                                if (viewedRun) { setChangesCommit(hash); setActiveTab("changes"); }
                                else setGraphCommit(hash);
                              }}
                            />
                          );
                        })()}
                      </>
                    )}
                  </div>
                )}
                {shownTab === "grill" && (
                  <div style={{ height: "100%", display: "flex", flexDirection: "column", minHeight: 0 }}>
                    {selected?.grillMePath ? (
                      <>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 12px", borderBottom: "1px solid #2a2a2a" }}>
                          {editorSnapshot?.dirty && (
                            <span data-testid="grill-dirty-dot" style={grillDirtyDotStyle} />
                          )}
                          <span style={{ flex: 1, fontSize: 12, color: "#a6adc8", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            grill-me.md{editorSnapshot?.dirty ? "*" : ""}
                          </span>
                          {editorViewState && (
                            <MarkdownModeSelector
                              viewState={editorViewState}
                              testIdPrefix="grill"
                              answer={{ active: grillAnswering, setActive: setGrillAnswering }}
                            />
                          )}
                        </div>
                        {grillAnswering && (
                          <div style={{ flex: 1, minHeight: 0 }}>
                            <GrillAnswerView
                              key={selected.grillMePath}
                              path={selected.grillMePath}
                              onFinished={viewedRun && gate?.kind === "grill" ? () => act(() => backend.featureRunApprove(viewedRun.id, gate.id)) : undefined}
                              finishHint={viewedRun && gate?.kind === "grill" ? "The run continues." : undefined}
                            />
                          </div>
                        )}
                        <div style={{ flex: 1, minHeight: 0, display: grillAnswering ? "none" : undefined }}>
                          <FileEditorView
                            key={selected.grillMePath}
                            path={selected.grillMePath}
                            onBack={() => setActiveTab("overview")}
                            showHeader={false}
                            renderMarkdownPreview={(content) => <MarkdownView>{content}</MarkdownView>}
                            onSnapshotChange={setEditorSnapshot}
                            onViewStateChange={setEditorViewState}
                          />
                        </div>
                      </>
                    ) : (
                      <div style={{ padding: 12, opacity: 0.6, fontSize: 12 }}>
                        No grill-me.md yet — run the grill-me skill in the linked session.
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const grillDirtyDotStyle: React.CSSProperties = {
  width: 8,
  height: 8,
  borderRadius: "50%",
  background: "#f9e2af",
  flexShrink: 0,
};

function OverviewTab({ feature, todos, onComplete }: { feature: FeatureSummary; todos: SessionTodo[]; onComplete?: () => void }) {
  const doneIds = new Set(todos.filter((t) => t.status === "done").map((t) => t.id));
  const ready = todos.filter((t) => t.status === "pending");
  // We don't filter by deps here (would need todo_deps); a future
  // enhancement can scope to "no incomplete deps".
  const inProgress = todos.filter((t) => t.status === "in_progress");
  const recentlyDone = todos.filter((t) => doneIds.has(t.id)).slice(-3).reverse();
  const openCount = feature.todosTotal - feature.todosDone;

  return (
    <div style={{ padding: 16, color: "#eee", fontSize: 13 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
        <h2 style={{ margin: 0, fontSize: 16 }}>{feature.planTitle ?? feature.name}</h2>
        <StatusPill status={feature.derivedStatus} />
        {onComplete && (
          <button
            data-testid="plan-complete-button"
            onClick={() => {
              const msg = openCount > 0
                ? `Mark this plan completed? ${openCount} todo(s) are still open.`
                : "Mark this plan completed?";
              if (typeof window !== "undefined" && !window.confirm(msg)) return;
              onComplete();
            }}
            style={{
              marginLeft: "auto",
              background: "#1f4d2b",
              color: "#a6e3a1",
              border: "1px solid #2e6b3c",
              borderRadius: 4,
              padding: "4px 10px",
              fontSize: 11,
              cursor: "pointer",
            }}
            title="Flip plan status to completed (mirrors the complete-feature-plan skill)"
          >
            Complete plan
          </button>
        )}
      </div>
      <div style={{ marginBottom: 12 }}>
        <ProgressBar done={feature.todosDone} total={feature.todosTotal} />
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "120px 1fr", rowGap: 4, fontSize: 12, marginBottom: 16 }}>
        <div style={{ color: "#888" }}>Plan id</div><div>{feature.planId ?? <em style={{ opacity: 0.6 }}>—</em>}</div>
        <div style={{ color: "#888" }}>Created</div><div>{feature.planCreatedAt ?? <em style={{ opacity: 0.6 }}>—</em>}</div>
        <div style={{ color: "#888" }}>Last touched</div><div>{feature.lastTouchedAt || <em style={{ opacity: 0.6 }}>—</em>}</div>
        <div style={{ color: "#888" }}>Folder</div>
        <div style={{ fontFamily: "monospace", fontSize: 11 }}>
          {feature.planPath ?? feature.grillMePath ?? <em style={{ opacity: 0.6 }}>orphan</em>}
        </div>
      </div>

      {feature.derivedStatus === "drafting" && (
        <div style={{ padding: 10, background: "#1e1e2e", borderRadius: 4, color: "#888", fontSize: 12, marginBottom: 12 }}>
          No plan yet — run <code style={{ background: "#0d0d12", padding: "1px 4px", borderRadius: 2 }}>feature plan</code> after answering grill-me to materialise it.
        </div>
      )}
      {feature.derivedStatus === "orphan" && (
        <div style={{ padding: 10, background: "#1e1e2e", borderRadius: 4, color: "#f38ba8", fontSize: 12, marginBottom: 12 }}>
          Folder is missing on disk. The plan row still exists in the session DB.
        </div>
      )}

      {inProgress.length > 0 && (
        <Section title={`In progress (${inProgress.length})`} todos={inProgress.slice(0, 5)} />
      )}
      {ready.length > 0 && (
        <Section title={`Ready to start (${ready.length})`} todos={ready.slice(0, 5)} />
      )}
      {recentlyDone.length > 0 && (
        <Section title="Recently completed" todos={recentlyDone} />
      )}
    </div>
  );
}

function Section({ title, todos }: { title: string; todos: SessionTodo[] }) {
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ fontSize: 11, color: "#aaa", marginBottom: 4 }}>{title}</div>
      {todos.map((t) => (
        <div key={t.id} style={{ padding: "4px 8px", fontSize: 12 }}>
          <span style={{ opacity: 0.5 }}>{t.id}</span> · {t.title}
        </div>
      ))}
    </div>
  );
}
