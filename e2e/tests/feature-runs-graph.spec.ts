/**
 * E2E for the live plan graph and its drill-down (ADR 050), M2 of feature
 * runs: AT-23 and AT-24 of files/features/feature-runs/acceptance.md.
 *
 * The memory backend's fake Copilot changes the run session's todos through
 * `featureRunFakeTodoForTests` (a `sql` tool call in the run's events) and
 * says things through `featureRunFakeMessageForTests`; git logs, todo deps and
 * review findings are seeded.
 */
import { test, expect, type Page } from "@playwright/test";
import type { MemoryBackend } from "../../src/backend/memory-backend";
import type { FakeCopilotRule } from "../../src/backend/memory-feature-runs";
import type { SessionTodo, SessionTodoDep } from "../../src/backend/types";
import type { FeatureRunConfig } from "../../src/domain/feature-runs";
import type { FeatureRun } from "../../src/domain/feature-run-engine";

type W = { __WS_BACKEND__: MemoryBackend; __WS_PLAN_GRAPH_POLL_MS__?: number };

const PLAN = "---\nid: run-plan\nreview_status: pending\n---\n# Plan\n";

async function setup(page: Page, pollMs?: number) {
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.addInitScript(({ plan, pollMs }) => {
    if (pollMs) (window as unknown as W).__WS_PLAN_GRAPH_POLL_MS__ = pollMs;
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: {
        get_setting: () => null,
        set_setting: () => null,
        read_text_file: () => { throw new Error("NotFound"); },
        list_directory: () => [],
        canonicalize_path: ({ path }: { path: string }) => path,
        read_session_file: ({ relativePath }: { relativePath: string }) => {
          if (relativePath.endsWith("plan.md")) return plan;
          throw new Error("NotFound");
        },
      },
      __WS_DEMO_SEED__: {
        projects: [{ name: "workstreams", directory: "/repos/workstreams" }],
        workstreams: [{
          name: "workstreams", directory: "/repos/workstreams", project: "workstreams", workstreamType: "base_repo",
          tiles: [
            { type: "copilot_session", title: "Session", config: { pinned: true, copilot_session_id: "e2e-session", cwd: "/repos/workstreams" } },
            { type: "plan", title: "Plan" },
          ],
        }],
      },
    });
  }, { plan: PLAN, pollMs });
  await page.goto("/");
  await expect(page.getByTestId("workstream-item").first()).toBeVisible();
}

/** The nine todos of the mock's plan, with their dependencies. */
const TODOS: Array<[id: string, title: string, deps: string[]]> = [
  ["rust-quality-enum", "Quality enum in Rust", []],
  ["ts-types", "TS types for quality", []],
  ["wrap-prompt", "Wrap the image prompt", []],
  ["queue-payload", "Carry quality in the queue payload", ["rust-quality-enum"]],
  ["dialog-row", "Quality row in the dialog", ["ts-types"]],
  ["agent-cmd", "Agent command takes quality", ["queue-payload"]],
  ["backends", "Backends pass quality", ["queue-payload", "ts-types"]],
  ["retry-reuse", "Retry reuses the quality", ["dialog-row", "wrap-prompt"]],
  ["e2e", "E2E for quality", ["agent-cmd", "backends", "retry-reuse"]],
];

function seedPlan(page: Page, sessionId: string, planId: string) {
  const todos: SessionTodo[] = TODOS.map(([id, title]) => ({ id, title, description: `${title}: RED test first, then the minimum code.`, status: "pending", plan_id: planId }));
  const deps: SessionTodoDep[] = TODOS.flatMap(([id, , on]) => on.map((d) => ({ todo_id: id, depends_on: d })));
  return page.evaluate(({ sessionId, todos, deps }) => {
    const b = (window as unknown as W).__WS_BACKEND__;
    b.seedSessionTodos(sessionId, todos);
    b.seedSessionTodoDeps(sessionId, deps);
  }, { sessionId, todos, deps });
}

const allOff = { grill: false, acceptance: false, plan: false, ship: false };

async function startRun(page: Page): Promise<FeatureRun> {
  const rules: FakeCopilotRule[] = [{ stage: "implement", outcome: "hold" }];
  return page.evaluate(async (rules) => {
    const b = (window as unknown as W).__WS_BACKEND__;
    b.featureRunFakeScriptForTests(rules);
    const ws = (await b.listWorkstreams()).find((w) => w.name === "workstreams")!;
    const plan = (await b.listTiles(ws.id)).find((t) => t.tile_type === "plan")!;
    const config: FeatureRunConfig = {
      idea: "Image quality", name: "run", model: null, stageModels: {}, where: "folder",
      gates: { grill: false, acceptance: false, plan: false, ship: false }, agentMayAsk: true, phone: "none", skip: {}, events: [],
    };
    return b.startFeatureRun(ws.id, plan.id, config);
  }, rules);
}

const runOf = (page: Page, id: string) => page.evaluate((i) => (window as unknown as W).__WS_BACKEND__.getFeatureRun(i), id);
const until = (page: Page, id: string, what: (r: FeatureRun) => boolean) =>
  expect.poll(async () => what((await runOf(page, id)).run), { timeout: 10_000 }).toBe(true);
const fakeTodo = (page: Page, runId: string, todoId: string, status: string) =>
  page.evaluate(({ runId, todoId, status }) => (window as unknown as W).__WS_BACKEND__.featureRunFakeTodoForTests(runId, todoId, status), { runId, todoId, status });

const planTile = (page: Page) => page.locator('[data-testid="plan-tile"]:visible');

async function openGraphOfRun(page: Page) {
  await page.locator('[data-testid="workstream-item"]', { hasText: /^workstreams/ }).first().click();
  await planTile(page).getByTestId("feature-run-switch-run").click();
  await expect(planTile(page)).toHaveAttribute("data-run-id", /.+/);
  await planTile(page).getByTestId("plan-tab-graph").click();
  await expect(planTile(page).locator(".react-flow__node")).toHaveCount(9);
}

const viewport = (page: Page) => planTile(page).locator(".react-flow__viewport").evaluate((el) => (el as HTMLElement).style.transform);

test.describe("feature runs: the plan graph", () => {
  test("AT-23: the plan graph is live and interactive", async ({ page }) => {
    await setup(page);
    const run = await startRun(page);
    await seedPlan(page, run.sessionId, "run-plan");
    await until(page, run.id, (r) => r.engine.running?.stage === "implement");
    for (const id of ["rust-quality-enum", "wrap-prompt"]) await fakeTodo(page, run.id, id, "done");
    await openGraphOfRun(page);
    const tile = planTile(page);
    const node = tile.getByTestId("graph-node-ts-types");
    await expect(node).toHaveAttribute("data-status", "pending");
    await expect(tile.getByTestId("rf__edge-ts-types->dialog-row")).not.toHaveClass(/plan-graph-edge-done/);
    await expect(tile.getByTestId("rf__edge-rust-quality-enum->queue-payload")).toHaveClass(/plan-graph-edge-done/);

    // The fake runner reports ts-types in progress, then done: no tab switch.
    await fakeTodo(page, run.id, "ts-types", "in_progress");
    await expect(node).toHaveAttribute("data-status", "in_progress");
    await expect(node.locator(".plan-graph-pulse")).toBeVisible();
    await expect(node).toContainText("in progress");
    await fakeTodo(page, run.id, "ts-types", "done");
    await expect(node).toHaveAttribute("data-status", "done");
    await expect(node.locator(".plan-graph-pulse")).toHaveCount(0);
    for (const edge of ["ts-types->dialog-row", "ts-types->backends"]) {
      await expect(tile.getByTestId(`rf__edge-${edge}`)).toHaveClass(/plan-graph-edge-done/);
    }
    await expect(tile.getByTestId("plan-tab-graph")).toHaveAttribute("aria-selected", "true");
    await expect(tile.getByTestId("graph-done-count")).toHaveText("3/9 done");

    // Zoom, fit and pan move the viewport.
    const initial = await viewport(page);
    await tile.getByTestId("graph-zoom-in").click();
    await expect.poll(() => viewport(page)).not.toBe(initial);
    const zoomed = await viewport(page);
    await tile.getByTestId("graph-fit").click();
    await expect.poll(() => viewport(page)).not.toBe(zoomed);
    const fitted = await viewport(page);
    const pane = await tile.locator(".react-flow__pane").boundingBox();
    await page.mouse.move(pane!.x + 20, pane!.y + pane!.height - 20);
    await page.mouse.down();
    await page.mouse.move(pane!.x + 120, pane!.y + pane!.height - 60, { steps: 5 });
    await page.mouse.up();
    await expect.poll(() => viewport(page)).not.toBe(fitted);
    await tile.getByTestId("graph-zoom-out").click();

    // No Mermaid in the Graph tab.
    await expect(tile.getByTestId("plan-graph-tab").locator(".mermaid")).toHaveCount(0);
    await expect(tile.getByTestId("plan-graph-tab").locator('svg[id^="mermaid"]')).toHaveCount(0);
  });

  test("AT-23: an interactive session's todo change shows within a minute", async ({ page }) => {
    // The poll is a minute by default (unit-tested); shortened here.
    await setup(page, 3_000);
    await page.evaluate(() => {
      (window as unknown as W).__WS_BACKEND__.seedSessionFeatures("e2e-session", {
        features: [{
          name: "image-quality", hasGrillMe: true, hasPlan: true, grillMePath: "/s/files/features/image-quality/grill-me.md",
          planPath: "/s/files/features/image-quality/plan.md", planId: "iq-plan", planTitle: "Image quality", planStatus: "active",
          planCreatedAt: "2026-12-01T10:00:00.000Z", derivedStatus: "active", todosTotal: 9, todosDone: 0, todosInProgress: 0, todosBlocked: 0,
          lastTouchedAt: "2026-12-01T10:00:00.000Z",
        }],
        currentPlanId: "iq-plan",
      });
    });
    await seedPlan(page, "e2e-session", "iq-plan");
    await page.locator('[data-testid="workstream-item"]', { hasText: /^workstreams/ }).first().click();
    await planTile(page).getByTestId("plan-tab-graph").click();
    const node = planTile(page).getByTestId("graph-node-wrap-prompt");
    await expect(node).toHaveAttribute("data-status", "pending");
    await page.evaluate(() => {
      const b = (window as unknown as W).__WS_BACKEND__;
      return b.listSessionTodos("e2e-session").then((todos) =>
        b.seedSessionTodos("e2e-session", todos.map((t) => (t.id === "wrap-prompt" ? { ...t, status: "done" } : t))));
    });
    await expect(node).toHaveAttribute("data-status", "done", { timeout: 70_000 });
  });

  test("AT-24: clicking a node opens its drill-down", async ({ page }) => {
    await setup(page);
    const run = await startRun(page);
    await seedPlan(page, run.sessionId, "run-plan");
    await page.evaluate(({ sessionId, directory }) => {
      const b = (window as unknown as W).__WS_BACKEND__;
      b.seedGitLog(directory, [
        { hash: "9f1c2d3e4b5a", short_hash: "9f1c2d3", message: "feat: carry quality in the queue payload\n\nTodo: queue-payload", author: "Copilot", date: "1 hour ago" },
        { hash: "1a2b3c4d5e6f", short_hash: "1a2b3c4", message: "feat: quality enum\n\nTodo: rust-quality-enum", author: "Copilot", date: "2 hours ago" },
      ]);
      b.seedSessionReviewFindings(sessionId, [
        { id: "f1", plan_id: "run-plan", severity: "medium", file: "src-tauri/src/queue.rs", line: 42, body: "The payload drops the quality on retry.", status: "fixed", todo_id: "queue-payload" },
        { id: "f2", plan_id: "run-plan", severity: "low", file: "src/a.ts", line: 1, body: "Unrelated nit.", status: "open", todo_id: "ts-types" },
      ]);
    }, { sessionId: run.sessionId, directory: run.directory });
    await until(page, run.id, (r) => r.engine.running?.stage === "implement");
    await fakeTodo(page, run.id, "rust-quality-enum", "in_progress");
    await fakeTodo(page, run.id, "rust-quality-enum", "done");
    await fakeTodo(page, run.id, "queue-payload", "in_progress");
    await page.evaluate((id) => (window as unknown as W).__WS_BACKEND__.featureRunFakeMessageForTests(id, "Adding the quality to the queue payload.", ["edit", "bash"]), run.id);
    await fakeTodo(page, run.id, "queue-payload", "done");
    await fakeTodo(page, run.id, "agent-cmd", "in_progress");
    await page.evaluate((id) => (window as unknown as W).__WS_BACKEND__.featureRunReleaseForTests(id), run.id);
    await until(page, run.id, (r) => r.status === "done");

    await openGraphOfRun(page);
    const tile = planTile(page);
    await tile.getByTestId("graph-node-queue-payload").click();
    const drawer = tile.getByTestId("todo-drawer");
    await expect(drawer).toHaveAttribute("data-todo-id", "queue-payload");
    await expect(tile.getByTestId("graph-node-queue-payload")).toHaveAttribute("data-selected", "true");
    // Beside the graph, not over it.
    const [graphBox, drawerBox] = [await tile.getByTestId("plan-graph").boundingBox(), await drawer.boundingBox()];
    expect(drawerBox!.x).toBeGreaterThanOrEqual(graphBox!.x + graphBox!.width - 1);

    await expect(drawer.getByTestId("drawer-description")).toHaveText("Carry quality in the queue payload: RED test first, then the minimum code.");
    await expect(drawer.getByTestId("drawer-depends-on").getByRole("button")).toHaveText(["rust-quality-enum ✓"]);
    await expect(drawer.getByTestId("drawer-needed-by").getByRole("button")).toHaveText(["agent-cmd", "backends"]);
    const history = drawer.getByTestId("drawer-history-entry");
    await expect(history).toHaveCount(3);
    expect(await history.evaluateAll((els) => els.map((e) => e.getAttribute("data-status")))).toEqual(["pending", "in_progress", "done"]);
    for (const text of await history.allTextContents()) expect(text).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    const activity = drawer.getByTestId("drawer-activity");
    await expect(activity).toContainText("Adding the quality to the queue payload.");
    await expect(activity).toContainText("2 tool calls");
    await expect(activity).toContainText("Set queue-payload to in progress.");
    await expect(activity).not.toContainText("Set rust-quality-enum to done.");
    await expect(activity).not.toContainText("Set agent-cmd to in progress.");
    await expect(drawer.getByTestId("drawer-commits").locator('[data-testid^="drawer-commit-"]:not([data-testid^="drawer-commit-diff"])')).toHaveCount(1);
    await expect(drawer.getByTestId("drawer-commit-9f1c2d3")).toContainText("feat: carry quality in the queue payload");
    await expect(drawer.getByTestId("drawer-findings").locator('[data-testid^="drawer-finding-"]')).toHaveCount(1);
    await expect(drawer.getByTestId("drawer-finding-f1")).toContainText("The payload drops the quality on retry.");

    // A dependency link selects that node.
    await drawer.getByTestId("drawer-link-rust-quality-enum").click();
    await expect(drawer).toHaveAttribute("data-todo-id", "rust-quality-enum");
    await expect(tile.getByTestId("graph-node-rust-quality-enum")).toHaveAttribute("data-selected", "true");
    await expect(tile.getByTestId("graph-node-queue-payload")).toHaveAttribute("data-selected", "false");

    // The diff link opens the commit in the Changes tab.
    await drawer.getByTestId("drawer-link-queue-payload").click();
    await drawer.getByTestId("drawer-commit-diff-9f1c2d3").click();
    await expect(tile.getByTestId("plan-tab-changes")).toHaveAttribute("aria-selected", "true");
    await expect(tile.getByTestId("run-changes-commit")).toContainText("Commit 9f1c2d3");
  });

  test("AT-24: an interactive session's drawer shows its subset and says the log needs a run", async ({ page }) => {
    await setup(page);
    await page.evaluate(() => {
      const b = (window as unknown as W).__WS_BACKEND__;
      b.seedSessionFeatures("e2e-session", {
        features: [{
          name: "image-quality", hasGrillMe: true, hasPlan: true, grillMePath: "/s/files/features/image-quality/grill-me.md",
          planPath: "/s/files/features/image-quality/plan.md", planId: "iq-plan", planTitle: "Image quality", planStatus: "active",
          planCreatedAt: "2026-12-01T10:00:00.000Z", derivedStatus: "active", todosTotal: 9, todosDone: 1, todosInProgress: 0, todosBlocked: 0,
          lastTouchedAt: "2026-12-01T10:00:00.000Z",
        }],
        currentPlanId: "iq-plan",
      });
      b.seedGitLog("/repos/workstreams", [
        { hash: "9f1c2d3e4b5a", short_hash: "9f1c2d3", message: "feat: carry quality in the queue payload (queue-payload)", author: "Dev", date: "1 hour ago" },
      ]);
    });
    await seedPlan(page, "e2e-session", "iq-plan");
    await page.locator('[data-testid="workstream-item"]', { hasText: /^workstreams/ }).first().click();
    const tile = planTile(page);
    await tile.getByTestId("plan-tab-graph").click();
    await tile.getByTestId("graph-node-queue-payload").click();
    const drawer = tile.getByTestId("todo-drawer");
    await expect(drawer.getByTestId("drawer-description")).toContainText("Carry quality in the queue payload");
    await expect(drawer.getByTestId("drawer-depends-on").getByRole("button")).toHaveText(["rust-quality-enum"]);
    await expect(drawer.getByTestId("drawer-needed-by").getByRole("button")).toHaveText(["agent-cmd", "backends"]);
    await expect(drawer.getByTestId("drawer-status")).toHaveText("pending");
    await expect(drawer.getByTestId("drawer-commit-9f1c2d3")).toBeVisible();
    await expect(drawer.getByTestId("drawer-activity-note")).toContainText("needs a feature run");
    await expect(drawer.getByTestId("drawer-history")).toHaveCount(0);
    await expect(drawer.getByTestId("drawer-findings")).toHaveCount(0);
    await drawer.getByTestId("drawer-link-rust-quality-enum").click();
    await expect(drawer).toHaveAttribute("data-todo-id", "rust-quality-enum");
    // The diff link shows the commit over the graph.
    await drawer.getByTestId("drawer-link-queue-payload").click();
    await drawer.getByTestId("drawer-commit-diff-9f1c2d3").click();
    await expect(tile.getByTestId("graph-commit-diff")).toContainText("Commit 9f1c2d3");
    await tile.getByTestId("graph-commit-back").click();
    await expect(tile.getByTestId("plan-graph")).toBeVisible();
  });
});
