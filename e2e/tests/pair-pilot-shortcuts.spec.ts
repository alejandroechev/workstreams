/**
 * Keyboard shortcuts: every action of Pair Pilot's main view has a key, and
 * the Shortcuts pane rebinds them (globally). Driven by keyboard alone,
 * against the dev server with the fake pair agent.
 */
import { test, expect } from "@playwright/test";
import { pairTile, question, reloadKeepingTiles, start, startPairing, trackPageErrors } from "./pair-pilot-harness";

trackPageErrors();

test("Pair Pilot by keyboard alone: header toggles, panes, voice, the player, and a rebound key", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page);
  await expect(question(page)).toBeVisible({ timeout: 20_000 });
  const pane = page.getByTestId("pp-pane");

  await page.keyboard.press("Shift+Alt+KeyF");
  await expect(page.getByTestId("pp-follow")).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Shift+Alt+KeyS");
  await expect(page.getByTestId("pp-follow-scroll")).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Shift+Alt+KeyM");
  await expect(page.getByTestId("pp-marks-inline")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Shift+Alt+KeyB");
  await expect(page.getByTestId("pp-baseline")).toHaveValue("message");

  await page.keyboard.press("Shift+Alt+KeyT");
  await expect(pane).toHaveAttribute("data-pane", "chat");
  await page.keyboard.press("Shift+Alt+KeyR");
  await expect(pane).toHaveAttribute("data-pane", "tools");
  await page.keyboard.press("Alt+Comma");
  await expect(pane).toHaveAttribute("data-pane", "settings");
  await page.keyboard.press("Shift+Alt+KeyV");
  await expect(page.getByTestId("pp-mute")).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Shift+Alt+KeyV");
  await expect(page.getByTestId("pp-mute")).toHaveAttribute("aria-pressed", "false");

  // The player: pause, then live again.
  await page.keyboard.press("Alt+Space");
  await expect(page.getByTestId("pp-status")).toHaveText("Paused");
  await page.keyboard.press("Alt+Space");
  await expect(page.getByTestId("pp-status")).not.toHaveText("Paused");

  // Away from 1× the voice is off (said so); ⌥0 and the 1× button go back.
  await page.keyboard.press("Alt+Equal");
  await expect(page.getByTestId("pp-speed-value")).not.toHaveText("1×");
  await expect(page.getByTestId("pp-voice-off")).toHaveText("Voice off · 1× only");
  await page.keyboard.press("Alt+Digit0");
  await expect(page.getByTestId("pp-speed-value")).toHaveText("1×");
  await expect(page.getByTestId("pp-voice-off")).toHaveCount(0);
  await page.keyboard.press("Alt+Equal");
  await page.getByTestId("pp-normal-speed").click();
  await expect(page.getByTestId("pp-speed-value")).toHaveText("1×");
  await expect(page.getByTestId("pp-normal-speed")).toHaveCount(0);

  // Rebind Follow file to ⌥J in the Shortcuts pane, by keyboard.
  await page.keyboard.press("Alt+Slash");
  await expect(pane).toHaveAttribute("data-pane", "shortcuts");
  const row = page.getByTestId("pp-shortcut-followFile");
  await row.getByTestId("pp-shortcut-change").focus();
  await page.keyboard.press("Enter");
  await expect(row.getByTestId("pp-shortcut-key")).toHaveText("Press a key…");
  await page.keyboard.press("Alt+KeyJ");
  await expect(row.getByTestId("pp-shortcut-key")).toHaveText(/^(⌥J|Alt\+J)$/);
  await page.keyboard.press("Shift+Alt+KeyA");
  await expect(page.getByTestId("pp-ask")).toBeFocused();
  await page.keyboard.press("Shift+Alt+KeyF");
  await expect(page.getByTestId("pp-follow")).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Alt+KeyJ");
  await expect(page.getByTestId("pp-follow")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("pp-follow")).toHaveAttribute("title", /\((⌥J|Alt\+J)\)$/);

  // Global: kept after a reload (the tile reopens its last pane, Shortcuts).
  await reloadKeepingTiles(page);
  await expect(page.getByTestId("pp-pane")).toHaveAttribute("data-pane", "shortcuts");
  await expect(page.getByTestId("pp-shortcut-followFile").getByTestId("pp-shortcut-key")).toHaveText(/^(⌥J|Alt\+J)$/);
  await page.getByTestId("pp-shortcuts-reset").click();
  await expect(page.getByTestId("pp-shortcut-followFile").getByTestId("pp-shortcut-key")).toHaveText(/^(⇧⌥F|Alt\+Shift\+F)$/);
});
