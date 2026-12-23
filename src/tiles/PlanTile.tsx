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
import { StageStrip } from "./feature-run/StageStrip";
import {
  STAGE_TAB,
  acceptanceApproval,
  grillStatus,
  inferStages,
  planReviewStatus,
  type StageKey,
} from "../domain/feature-files";
import { useBackend } from "../backend/context";
import { parseViewState } from "../domain/tile-view-state";
import { commitsForTodo, graphPollMs, type GitCommit } from "../domain/todo-history";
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
  /** The workstream the tile is in: its folder holds the commits naming the plan's todos. */
  workstreamId?: string;
}

type TabId = "overview" | "grill" | "acceptance" | "graph";

const TABS: { id: TabId; label: string; icon: React.ComponentType<React.SVGProps<SVGSVGElement>> }[] = [
  { id: "overview", label: "Overview", icon: ChartBarSquareIcon },
  { id: "grill", label: "Grill", icon: ChatBubbleLeftRightIcon },
  { id: "acceptance", label: "Acceptance", icon: ClipboardDocumentListIcon },
  { id: "graph", label: "Graph", icon: ShareIcon },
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

export default function PlanTile({ tileId, linkedSessionIds, configJson, onConfigChange, workstreamVisible = true, workstreamId }: Props) {
  const backend = useBackend();
  const sessionId = linkedSessionIds?.[0];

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
  /** A commit's diff, shown over the graph. */
  const [graphCommit, setGraphCommit] = useState<string | null>(null);
  /** The plan whose tests are loaded, so a refresh does not need `selected`,
   *  which is derived further down the render. */
  const loadedPlanRef = useRef<string | null>(null);
  const [deps, setDeps] = useState<SessionTodoDep[]>([]);
  const effectiveName = selectedName;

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

  // Initial load + subscribe to backend events.
  useEffect(() => {
    if (!sessionId) return;
    let unlisten: UnlistenFn | undefined;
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
    return () => {
      disposed = true;
      if (debounce) clearTimeout(debounce);
      if (unlisten) unlisten();
      backend.unwatchSessionFeatures(sessionId).catch(() => {});
    };
  }, [backend, sessionId, load]);

  // The graph's poll: the session's todos change in a session.db that sends no events.
  const graphShown = activeTab === "graph";
  useEffect(() => {
    if (!graphShown || !sessionId || !workstreamVisible) return;
    const timer = setInterval(() => void loadTodos(), graphPollMs());
    return () => clearInterval(timer);
  }, [graphShown, sessionId, workstreamVisible, loadTodos]);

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
    if (vs.activeTab && TABS.some((t) => t.id === vs.activeTab)) {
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

  const selected = sortedFiltered.find((f) => f.name === selectedName) ?? null;
  const planTodos = selected ? todosForPlan(todos, selected.planId) : [];
  const todoKey = planTodos.map((t) => t.id).join(",");

  useEffect(() => {
    if (!workstreamId) return;
    let cancelled = false;
    backend.listWorkstreams()
      .then((all) => { if (!cancelled) setWorkspaceDir(all.find((w) => w.id === workstreamId)?.directory ?? null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [backend, workstreamId]);

  // The commits naming one of the plan's todos (whole messages), found by id
  // over the workstream folder's whole history.
  const commitDir = workspaceDir;
  useEffect(() => {
    if (!commitDir || !todoKey) { setGitCommits([]); return; }
    let cancelled = false;
    backend.gitTodoCommits(commitDir, null, todoKey.split(","))
      .then((log) => { if (!cancelled) setGitCommits(log); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [backend, commitDir, todoKey]);

  const selectedTodoId = selectedTodo && selectedTodo.feature === effectiveName ? selectedTodo.id : null;
  const drawerTodo = selectedTodoId ? planTodos.find((t) => t.id === selectedTodoId) ?? null : null;
  const selectTodo = useCallback((id: string | null) => {
    setSelectedTodo(id ? { feature: effectiveName, id } : null);
  }, [effectiveName]);
  if (!sessionId) {
    return (
      <div data-testid="plan-tile" style={{ display: "flex", flexDirection: "column", height: "100%", color: "#aaa" }}>
        <div style={{ padding: 16 }}>
          No Copilot session linked to this workstream. Link a session to see its plans.
        </div>
      </div>
    );
  }

  // A feature planned before acceptance tests existed has none, and an empty
  // tab is a worse answer than no tab.
  const visibleTabs = TABS.filter((tab) => tab.id !== "acceptance" || acceptanceTests.length > 0);
  // Switching to a feature without tests while Acceptance is open would
  // otherwise leave every tab unselected and the pane blank.
  const shownTab: TabId = visibleTabs.some((tab) => tab.id === activeTab)
    ? activeTab
    : "overview";
  const openStage = (stage: StageKey) => {
    const tab: TabId = STAGE_TAB[stage];
    setActiveTab(visibleTabs.some((t) => t.id === tab) ? tab : "overview");
    if (tab === "acceptance") setAcceptanceMode("review");
    if (tab === "grill") setGrillAnswering(true);
  };
  const strip = selected ? (
    <StageStrip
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
    <div data-testid="plan-tile" style={{ display: "flex", flexDirection: "column", height: "100%", color: "#eee" }}>
      {strip}
      <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
        {/* Sidebar */}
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

        {/* Detail pane */}
        <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
          {selected === null ? (
            <div style={{ padding: 16, color: "#888", fontSize: 12 }}>
              Select a feature on the left.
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
                  </button>
                ))}
              </div>
              <div style={{ flex: 1, overflow: "auto", minHeight: 0 }}>
                {shownTab === "overview" && (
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
                {shownTab === "acceptance" && (() => {
                  const folder = (selected.grillMePath ?? selected.planPath)?.split("/").slice(0, -1).join("/");
                  // Discovered on its own: a feature without a grill has no grill-me.md to derive it from.
                  const acceptancePath = selected.acceptancePath ?? (folder ? `${folder}/acceptance.md` : null);
                  const reviewing = acceptancePath !== null && acceptanceMode === "review";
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
                            hint="From this session's todos — refreshed every minute"
                          />
                        </Suspense>
                        {drawerTodo && (
                          <TodoDrawer
                            todo={drawerTodo}
                            links={todoLinks(drawerTodo.id, planTodos, deps)}
                            statusOf={(id) => planTodos.find((t) => t.id === id)?.status}
                            commits={commitsForTodo(gitCommits, drawerTodo.id)}
                            onSelect={selectTodo}
                            onClose={() => selectTodo(null)}
                            onOpenDiff={setGraphCommit}
                          />
                        )}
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
