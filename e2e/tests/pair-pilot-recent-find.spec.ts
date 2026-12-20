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

  // The agent's sentence: a centred card with a speaker icon.
  const speech = page.getByTestId("pp-speech-card");
  await expect(speech).toBeVisible({ timeout: 20_000 });
  await expect(speech).toHaveAttribute("data-role", "agent");
  await expect(speech.getByTestId("pp-speech-icon")).toHaveAttribute("data-icon", "speaking");
  const editor = (await page.getByTestId("pp-editor-area").boundingBox())!;
  const box = (await speech.boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - (editor.x + editor.width / 2))).toBeLessThan(4);
  expect(Math.abs(box.y + box.height / 2 - (editor.y + editor.height / 2))).toBeLessThan(4);

  await expect(question(page)).toBeVisible({ timeout: 60_000 });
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
