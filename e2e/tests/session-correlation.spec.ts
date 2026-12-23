/**
 * E2E for the PID-based session correlation fix:
 *  - A new workstream (started from "+") gets a fresh session: the picker
 *    never opens and `spawn_copilot_session` is invoked (not `spawn_terminal`
 *    with agency.exe as the command).
 *  - An existing session is attached through a tile: adding a Copilot
 *    session tile opens the SessionPicker, and picking resumes that session.
 */
import { test, expect, type Page } from "@playwright/test";
import { startWorkstream } from "./start-helpers";

async function configureInvokeHandlers(page: Page) {
  await page.addInitScript(() => {
    type Args = Record<string, unknown>;
    const handlers: Record<string, (a: Args) => unknown> = {
      get_setting: () => null,
      set_setting: () => null,
      create_worktree: (a: Args) =>
        `C:\\worktrees\\${String((a.branchName as string) ?? "branch").replace(/[^a-z0-9-]/gi, "-")}`,
      detect_worktree_info: () => ({ is_worktree: true, parent_repo_path: "C:\\repos\\demo", parent_repo_name: "demo", branch: "main", git_remote: null }),
      get_copilot_sessions: () => [
        { session_id: "aaaaaaaa-1111-2222-3333-444444444444", summary: "Existing session A", cwd: "C:\\repos\\demo", updated_at: new Date().toISOString(), turn_count: 1 },
      ],
      spawn_terminal: () => 5555,
      spawn_copilot_session: () => 9999,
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

async function waitForInvoke(page: Page, cmd: string, timeoutMs = 4000): Promise<{ cmd: string; args: Record<string, unknown> } | undefined> {
  return page.waitForFunction(
    (c) => {
      const log = (window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> }).__WS_INVOKE_LOG__ ?? [];
      return log.find((e) => e.cmd === c) ?? null;
    },
    cmd,
    { timeout: timeoutMs },
  ).then((h) => h.jsonValue() as Promise<{ cmd: string; args: Record<string, unknown> } | undefined>);
}

async function readInvokeLog(page: Page) {
  return page.evaluate(() => (window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> }).__WS_INVOKE_LOG__ ?? []);
}

test.beforeEach(async ({ page }) => {
  await configureInvokeHandlers(page);
  await page.goto("/");
  await page.waitForLoadState("networkidle");
});

test.describe("Session correlation fix", () => {
  test("new session → spawn_copilot_session is invoked (not spawn_terminal-with-agency)", async ({ page }) => {
    await startWorkstream(page, "FreshFeature");

    const spawnCopilot = await waitForInvoke(page, "spawn_copilot_session");
    const log = await readInvokeLog(page);
    const spawnTerminalAgency = log.find(
      (e) => e.cmd === "spawn_terminal" && e.args.command === "agency.exe",
    );
    expect(spawnCopilot, "should call spawn_copilot_session").toBeTruthy();
    expect(spawnTerminalAgency, "should NOT call spawn_terminal with agency.exe").toBeFalsy();
    expect(spawnCopilot!.args.resumeSessionId).toBeNull();
    await expect(page.getByText("Existing session A")).toHaveCount(0);
  });

  test("existing session → a session tile resumes the one picked", async ({ page }) => {
    await startWorkstream(page, "PickLater");
    await waitForInvoke(page, "spawn_copilot_session");

    await page.locator('[data-testid="add-tile-button"]').click();
    await page.locator('[data-testid="add-tile-item-session"]').click();
    await expect(page.getByText("Existing session A")).toBeVisible();
    await page.getByText("Existing session A").click();

    await expect
      .poll(async () =>
        (await readInvokeLog(page)).some(
          (e) => e.cmd === "spawn_copilot_session" && e.args.resumeSessionId === "aaaaaaaa-1111-2222-3333-444444444444",
        ),
      )
      .toBe(true);
  });
});
