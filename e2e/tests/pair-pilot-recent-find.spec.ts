/**
 * Recent files first in the Files pane, find in a file (Cmd/Ctrl+F), and what is
 * said shown in the middle (user-requested), against the dev server with the
 * fake pair agent.
 */
import { test, expect } from "@playwright/test";
import { openFile, pairTile, question, start, startPairing, trackPageErrors } from "./pair-pilot-harness";

trackPageErrors();

test("recent files first, find in the file, and the agent's words and mine in the middle", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 30 })], files: { "notes.md": "notes\n", "zeta.js": "z\n" } });
  await startPairing(page);

  // The agent's sentence: a card with a speaker icon, in the strip above the player.
  const speech = page.getByTestId("pp-speech-card");
  await expect(speech).toBeVisible({ timeout: 20_000 });
  await expect(speech).toHaveAttribute("data-role", "agent");
  await expect(speech.getByTestId("pp-speech-icon")).toHaveAttribute("data-icon", "speaking");
  // In the agent strip: full width, between the editor and the player, about the ask box's height.
  const strip = (await page.getByTestId("pp-agent-strip").boundingBox())!;
  const editor = (await page.getByTestId("pp-editor-area").boundingBox())!;
  const player = (await page.getByTestId("pp-player").boundingBox())!;
  const tileBox = (await page.getByTestId("pp-tile").boundingBox())!;
  const ask = (await page.getByTestId("pp-ask").boundingBox())!;
  expect(strip.y).toBeGreaterThanOrEqual(editor.y + editor.height - 1);
  expect(strip.y + strip.height).toBeLessThanOrEqual(player.y + 1);
  expect(Math.abs(strip.width - tileBox.width)).toBeLessThan(2);
  expect(Math.abs(strip.height - ask.height)).toBeLessThan(20);
  const box = (await speech.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(strip.y - 1);
  expect(box.y + box.height).toBeLessThanOrEqual(strip.y + strip.height + 1);
  // Its text size is a setting, applied live.
  await page.getByTestId("pp-rail-settings").click();
  await page.getByTestId("pp-caption-size").fill("22");
  await expect(page.getByTestId("pp-caption-size-value")).toHaveText("22");
  await page.getByTestId("pp-rail-settings").click();

  await expect(question(page)).toBeVisible({ timeout: 60_000 });
  expect(await question(page).evaluate((e) => getComputedStyle(e).fontSize)).toBe("22px");
  // Recent: the file the agent wrote, then the one I opened on top.
  await openFile(page, "notes.md");
  await page.getByTestId("pp-open-files").click();
  await expect(page.getByTestId("pp-files-group").first()).toHaveText("Recent");
  const recent = page.locator('[data-testid="pp-files-row"][data-recent="true"]');
  await expect(recent.nth(0)).toHaveAttribute("data-path", "notes.md");
  await expect(recent.nth(1)).toHaveAttribute("data-path", "fizzbuzz.js");
  await page.keyboard.press("Escape");

  // Find in the file: Cmd/Ctrl+F opens the editor's find bar; Esc closes it and the ask box has focus again.
  await page.getByTestId("pp-ask").focus();
  await page.keyboard.press("ControlOrMeta+KeyF");
  await expect(page.locator('[data-testid="pp-editor"] .find-widget.visible')).toBeVisible();
  await page.keyboard.type("notes");
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-testid="pp-editor"] .find-widget.visible')).toHaveCount(0);
  await expect(page.getByTestId("pp-ask")).toBeFocused();

  // My answer: in the middle as You.
  await page.getByTestId("pp-ask").fill("yes please");
  await page.getByTestId("pp-ask").press("Enter");
  await expect(page.locator('[data-testid="pp-speech-card"][data-role="navigator"], [data-testid="pp-thinking-you"]').first()).toBeVisible({ timeout: 10_000 });
});
