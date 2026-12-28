/**
 * E2E for the workstream list: filtering, archiving and its menu. Topics have
 * their own spec (topics.spec.ts).
 *
 * Vite dev server with VITE_E2E=1 (MemoryBackend + Tauri invoke shim). These
 * flows are here rather than in jsdom because focus and menu placement have no
 * meaningful jsdom equivalent.
 */
import { test, expect, type Page } from "@playwright/test";
import { startWorkstream } from "./start-helpers";

async function configureInvokeHandlers(page: Page, options: { pathExists?: boolean } = {}) {
  const pathExists = options.pathExists ?? true;
  await page.addInitScript(
    ({ pathExists }) => {
      type Args = Record<string, unknown>;
      const handlers: Record<string, (a: Args) => unknown> = {
        get_setting: () => null,
        set_setting: () => null,
        path_exists: () => pathExists,
        detect_worktree_info: () => ({
          is_worktree: false,
          parent_repo_path: null,
          parent_repo_name: null,
          branch: null,
          git_remote: null,
        }),
        get_copilot_sessions: () => [],
      };
      (window as unknown as { __WS_INVOKE_HANDLERS__: typeof handlers }).__WS_INVOKE_HANDLERS__ =
        handlers;
    },
    { pathExists },
  );
}

/** Creates a workstream through the UI so the test exercises the real path. */
async function createWorkstream(page: Page, name: string) {
  await startWorkstream(page, name);
  // The new workstream's terminal takes focus a moment later; wait for it, or
  // it steals focus from (and so closes) whatever the test opens next.
  await expect(page.getByRole("textbox", { name: "Terminal input" }).last()).toBeFocused();
}

test.describe("workstream list", () => {
  test.beforeEach(async ({ page }) => {
    await configureInvokeHandlers(page);
    await page.goto("/");
    await page.waitForLoadState("networkidle");
  });

  test("the filter selection sticks and keeps open work visible", async ({ page }) => {
    await createWorkstream(page, "Open one");

    await page.locator('[data-testid="ws-view-loaded"]').click();
    await expect(page.locator('[data-testid="ws-view-loaded"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // Creating a workstream opens it, so it survives the narrowest filter.
    await expect(
      page.locator('[data-testid="workstream-item"]', { hasText: "Open one" }),
    ).toBeVisible();

    // The choice persists across a reload, so the list does not silently
    // widen again the next time the app starts.
    await page.reload();
    await page.waitForLoadState("networkidle");
    await expect(page.locator('[data-testid="ws-view-loaded"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  test("the left pane hides to give the workspace its room, and comes back", async ({ page }) => {
    await createWorkstream(page, "Wide work");
    const terminal = page.locator(".xterm-screen").first();
    const before = (await terminal.boundingBox())!.width;

    await page.getByTestId("sidebar-collapse").click();
    await expect(page.locator('[data-testid="workstream-item"]')).toHaveCount(0);
    await expect(page.getByTestId("repo-manager-button")).toHaveCount(0);
    await expect.poll(async () => (await terminal.boundingBox())!.width).toBeGreaterThan(before + 150);

    await page.getByTestId("sidebar-expand").click();
    await expect(page.locator('[data-testid="workstream-item"]', { hasText: "Wide work" })).toBeVisible();

    await page.keyboard.press("Alt+z");
    await expect(page.getByTestId("sidebar-strip")).toBeVisible();
    // Looking for a workstream brings the pane back.
    await page.keyboard.press("Alt+k");
    await expect(page.getByTestId("ws-search-input")).toBeFocused();

    await page.keyboard.press("Alt+z");
    await page.reload();
    await expect(page.getByTestId("sidebar-strip")).toBeVisible();
  });

  test("archived workstreams leave the list for good", async ({ page }) => {
    await createWorkstream(page, "Old work");

    const row = page.locator('[data-testid="workstream-item"]', { hasText: "Old work" });
    await row.hover();
    await row.locator('[data-testid^="ws-actions-"]').click();
    await page.locator('[data-testid="action-archive"]').click();
    await page.locator('[data-testid="archive-confirm"]').click();

    await expect(
      page.locator('[data-testid="workstream-item"]', { hasText: "Old work" }),
    ).toHaveCount(0);

    // No filter brings them back: there is no "All" any more.
    await expect(page.locator('[data-testid^="ws-list-filter"]')).toHaveCount(0);
    await page.locator('[data-testid="ws-filter-toggle"]').click();
    await page.locator('[data-testid="ws-search-input"]').fill("old work");
    await expect(page.locator('[data-testid="workstream-item"]', { hasText: "Old work" })).toHaveCount(0);
  });

  test("the actions menu closes on a click in the terminal, or on its own button", async ({ page }) => {
    await createWorkstream(page, "Read chunks");
    const row = page.locator('[data-testid="workstream-item"]', { hasText: "Read chunks" });
    const menu = page.locator('[data-testid="workstream-action-menu"]');
    await row.hover();
    await row.locator('[data-testid^="ws-actions-"]').click();
    await expect(menu).toBeVisible();
    await page.locator(".xterm-screen").last().click();
    await expect(menu).toHaveCount(0);

    await row.hover();
    await row.locator('[data-testid^="ws-actions-"]').click();
    await expect(menu).toBeVisible();
    await row.locator('[data-testid^="ws-actions-"]').click();
    await expect(menu).toHaveCount(0);
  });

  test("the actions menu of a row near the bottom stays fully on screen", async ({ page }) => {
    await createWorkstream(page, "Low row");
    const row = page.locator('[data-testid="workstream-item"]', { hasText: "Low row" });
    const rowBox = (await row.boundingBox())!;
    // Shrink the window so the row sits just above its bottom edge.
    const width = page.viewportSize()!.width;
    const height = Math.ceil(rowBox.y + rowBox.height + 80);
    await page.setViewportSize({ width, height });

    await row.hover();
    await row.locator('[data-testid^="ws-actions-"]').click();
    const menu = page.locator('[data-testid="workstream-action-menu"]');
    await expect(menu).toBeVisible();
    await expect.poll(async () => {
      const box = (await menu.boundingBox())!;
      return box.y >= 0 && box.y + box.height <= height;
    }).toBe(true);
    // A window shorter than the menu makes it scroll; every option stays reachable.
    const archive = page.locator('[data-testid="action-archive"]');
    await archive.scrollIntoViewIfNeeded();
    await expect(archive).toBeInViewport({ ratio: 1 });
  });
});
