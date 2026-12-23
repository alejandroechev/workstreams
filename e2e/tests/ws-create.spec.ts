/**
 * E2E tests for creating a workstream from the sidebar's "+", which opens the
 * Start dialog (ADR 063). Vite dev server with VITE_E2E=1 (MemoryBackend +
 * Tauri invoke shim); starting goes through `MemoryTopics.start`.
 */
import { test, expect, type Page } from "@playwright/test";
import { chooseStartPlace, openStartDialog, startWorkstream } from "./start-helpers";

const DEMO_DIR = "C:\\repos\\demo";

interface ListedWorkstream {
  name: string;
  directory: string;
  project_id: string | null;
  worktree_branch: string | null;
  workstream_type: string;
}

async function configureInvokeHandlers(page: Page) {
  await page.addInitScript(() => {
    type Args = Record<string, unknown>;
    const settings = new Map<string, string>();
    const handlers: Record<string, (a: Args) => unknown> = {
      // Settings persist for the page's lifetime, like the SQLite table.
      get_setting: (a: Args) => settings.get(String(a.key)) ?? null,
      set_setting: (a: Args) => { settings.set(String(a.key), String(a.value)); return null; },
      derive_worktree_path: (a: Args) => ({
        path: `C:\\worktrees\\${String((a.branchName as string) ?? "branch").replace(/[^a-z0-9-]/gi, "-")}`,
        exists: false,
      }),
      create_worktree: (a: Args) => {
        // Simulate the background thread completing: emit a terminal event so
        // the workstream flips creating -> active.
        const path = `C:\\worktrees\\${String((a.branchName as string) ?? "branch").replace(/[^a-z0-9-]/gi, "-")}`;
        const w = window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void };
        setTimeout(() => {
          w.__WS_EMIT__?.("worktree-progress", {
            workstreamId: a.workstreamId,
            op: "create",
            phase: "created",
            detail: path,
            status: "done",
          });
        }, 0);
        return null;
      },
      detect_worktree_info: () => ({
        is_worktree: true,
        parent_repo_path: "C:\\repos\\demo",
        parent_repo_name: "demo",
        branch: "main",
        git_remote: null,
      }),
      get_copilot_sessions: () => [
        {
          session_id: "11111111-2222-3333-4444-555555555555",
          summary: "Existing demo session",
          cwd: "C:\\repos\\demo",
          updated_at: new Date().toISOString(),
          turn_count: 3,
        },
      ],
      spawn_terminal: () => null,
      write_to_pty: () => null,
      resize_pty: () => null,
      close_terminal: () => null,
      load_scrollback: () => null,
      save_scrollback: () => null,
      watch_session: () => null,
      unwatch_session: () => null,
      watch_directory: () => null,
      unwatch_directory: () => null,
    };
    (window as unknown as { __WS_INVOKE_HANDLERS__: typeof handlers }).__WS_INVOKE_HANDLERS__ = handlers;
    (window as unknown as { __WS_INVOKE_LOG__: unknown[] }).__WS_INVOKE_LOG__ = [];
  });
}

async function readInvokeLog(page: Page): Promise<Array<{ cmd: string; args: Record<string, unknown> }>> {
  return page.evaluate(
    () =>
      (window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> })
        .__WS_INVOKE_LOG__ ?? [],
  );
}

test.beforeEach(async ({ page }) => {
  await configureInvokeHandlers(page);
  await page.goto("/");
  await page.waitForLoadState("networkidle");
});

async function listWorkstreams(page: Page): Promise<ListedWorkstream[]> {
  return page.evaluate(() =>
    (window as unknown as { __WS_BACKEND__: { listWorkstreams(): Promise<ListedWorkstream[]> } }).__WS_BACKEND__.listWorkstreams(),
  );
}

async function workstreamNamed(page: Page, name: string): Promise<ListedWorkstream | undefined> {
  return (await listWorkstreams(page)).find((w) => w.name === name);
}

/** Seeds the Demo repository's existing worktrees (`git worktree list` in the native app). */
async function seedDemoWorktrees(page: Page, worktrees: Array<{ path: string; branch: string | null }>) {
  await page.evaluate(
    ({ dir, worktrees }) => {
      const backend = (window as unknown as { __WS_BACKEND__: { memoryTopics: { worktrees: Map<string, unknown[]> } } }).__WS_BACKEND__;
      backend.memoryTopics.worktrees.set(dir, worktrees);
    },
    { dir: DEMO_DIR, worktrees },
  );
}

const item = (page: Page, name: string) => page.locator('[data-testid="workstream-item"]', { hasText: name });

test.beforeEach(async ({ page }) => {
  await configureInvokeHandlers(page);
  await page.goto("/");
  await page.waitForLoadState("networkidle");
});

test.describe("Workstream creation from +", () => {
  test("+ opens the Start dialog in Conversation mode, with no topic chosen", async ({ page }) => {
    await openStartDialog(page);
    await expect(page.getByTestId("start-work-mode-conversation")).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("start-topic")).toHaveValue("");
    await expect(page.getByTestId("start-submit")).toBeDisabled();
    await page.getByTestId("start-cancel").click();
    await expect(page.getByTestId("start-dialog")).toHaveCount(0);
  });

  test("the repository itself creates a pinned session tile that spawns a session", async ({ page }) => {
    await startWorkstream(page, "Feature A", { place: "repo" });

    await expect(item(page, "Feature A")).toBeVisible();
    await expect(item(page, "Feature A")).toHaveAttribute("data-active", "true");
    await expect(page.locator('[data-testid^="tile-pinned-"]')).toBeVisible();
    // Pinned: its close X is hidden.
    await expect(page.locator('[data-testid^="tile-close-"]')).toHaveCount(0);
    const ws = await workstreamNamed(page, "Feature A");
    expect(ws).toMatchObject({ directory: DEMO_DIR, workstream_type: "base_repo", worktree_branch: null });
    await expect
      .poll(async () => (await readInvokeLog(page)).filter((e) => e.cmd === "spawn_copilot_session").length)
      .toBeGreaterThan(0);
  });

  test("a new worktree creates the worktree workstream on its own branch and opens it", async ({ page }) => {
    await startWorkstream(page, "Feature D", { place: "worktree" });

    const row = item(page, "Feature D");
    await expect(row).toBeVisible();
    await expect(row).toHaveAttribute("data-active", "true");
    await expect(row.locator('[data-testid="ws-indicator-stopped"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="tile-pinned-"]')).toBeVisible();
    const ws = await workstreamNamed(page, "Feature D");
    expect(ws).toMatchObject({
      directory: `${DEMO_DIR}-feature-d`,
      worktree_branch: "alejandroe/feature-d",
      workstream_type: "worktree",
    });
    await expect
      .poll(async () => (await readInvokeLog(page)).filter((e) => e.cmd === "spawn_copilot_session").length)
      .toBeGreaterThan(0);
  });

  test("an existing worktree lists the repository's worktrees and works in the chosen one", async ({ page }) => {
    await seedDemoWorktrees(page, [
      { path: "C:\\repos\\demo-auth", branch: "alejandroe/auth" },
      { path: "C:\\repos\\demo-billing", branch: "alejandroe/billing" },
    ]);
    await openStartDialog(page);
    await page.getByTestId("start-goal").fill("Billing fixes");
    await chooseStartPlace(page, "existing");
    const select = page.getByTestId("start-worktree");
    await expect(select.locator("option")).toHaveText(["alejandroe/auth · demo-auth", "alejandroe/billing · demo-billing"]);
    await select.selectOption({ label: "alejandroe/billing · demo-billing" });
    await expect(page.getByTestId("start-submit")).toBeEnabled();
    await page.getByTestId("start-submit").click();
    await expect(page.getByTestId("start-dialog")).toHaveCount(0);

    await expect(item(page, "Billing fixes")).toHaveAttribute("data-active", "true");
    await expect(page.locator('[data-testid^="tile-pinned-"]')).toBeVisible();
    const ws = await workstreamNamed(page, "Billing fixes");
    expect(ws).toMatchObject({
      directory: "C:\\repos\\demo-billing",
      worktree_branch: "alejandroe/billing",
      workstream_type: "import_worktree",
    });
  });

  test("an existing worktree in a repository without others says so and can't start", async ({ page }) => {
    await openStartDialog(page);
    await page.getByTestId("start-goal").fill("Nowhere to go");
    await chooseStartPlace(page, "existing");
    await expect(page.getByTestId("start-no-worktrees")).toBeVisible();
    await expect(page.getByTestId("start-worktree")).toHaveCount(0);
    await expect(page.getByTestId("start-submit")).toBeDisabled();
  });

  test("new workstreams accumulate and remain visible in the sidebar", async ({ page }) => {
    await startWorkstream(page, "First");
    await startWorkstream(page, "Second");

    await expect(item(page, "First")).toBeVisible();
    await expect(item(page, "Second")).toBeVisible();
  });

  test("invoke log records get_setting on app load (shim active)", async ({ page }) => {
    const log = await readInvokeLog(page);
    expect(log.some((e) => e.cmd === "get_setting")).toBe(true);
  });

  test("Close stops a loaded workstream but keeps it in the active list with the moon indicator", async ({ page }) => {
    // Start one in the repository itself; it becomes the active/loaded workstream.
    await startWorkstream(page, "Closable");

    const row = item(page, "Closable");
    await expect(row).toBeVisible();
    // Loaded → its tile tree is mounted.
    await expect(page.locator('[data-testid^="tile-pinned-"]')).toBeVisible();
    // A loaded workstream is not "stopped".
    await expect(row.locator('[data-testid="ws-indicator-stopped"]')).toHaveCount(0);

    // Open the row's action menu and click Close.
    await row.hover();
    await row.locator('[data-testid^="ws-actions-"]').click();
    await expect(page.locator('[data-testid="action-close"]')).toBeVisible();
    await page.locator('[data-testid="action-close"]').click();

    // The workstream stays in the active list...
    await expect(row).toBeVisible();
    // ...but is now stopped (moon indicator) and its tiles are unmounted.
    await expect(row.locator('[data-testid="ws-indicator-stopped"]')).toBeVisible();
    await expect(page.locator('[data-testid^="tile-pinned-"]')).toHaveCount(0);
  });
});

test.describe("Workstream without a repo", () => {
  test("its own folder makes a new folder of its own, with no repository, and opens it", async ({ page }) => {
    await openStartDialog(page);
    await page.getByTestId("start-goal").fill("Scratch idea");
    await chooseStartPlace(page, "folder");
    // No repository to choose for a folder of its own.
    await expect(page.getByTestId("start-repo")).toHaveCount(0);
    await expect(page.getByTestId("start-submit")).toBeEnabled();
    await page.getByTestId("start-submit").click();
    await expect(page.getByTestId("start-dialog")).toHaveCount(0);

    await expect(item(page, "Scratch idea").first()).toHaveAttribute("data-active", "true");
    await expect(page.locator('[data-testid^="tile-pinned-"]')).toBeVisible();
    const ws = await workstreamNamed(page, "Scratch idea");
    expect(ws).toMatchObject({ directory: "/home/user/Workstreams/scratch-idea", project_id: null, workstream_type: "standalone" });
  });
});
