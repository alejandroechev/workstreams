/**
 * The agent's question as a centred "Needs your input" card with Copy, and the
 * two pause settings (0–10 s), against the dev server with the fake pair agent.
 */
import { test, expect } from "@playwright/test";
import { openPane, pairTile, question, start, startPairing, trackPageErrors } from "./pair-pilot-harness";

trackPageErrors();

test("the question is a centred Needs-your-input card; Copy copies it; Settings has both pauses up to 10 s", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page);
  await expect(question(page)).toBeVisible({ timeout: 20_000 });
  const card = page.getByTestId("pp-question-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("Needs your input");
  await expect(page.getByTestId("pp-question-icon")).toBeVisible();
  // Centred over the editor, like the Thinking card.
  const editor = (await page.getByTestId("pp-editor-area").boundingBox())!;
  const box = (await card.boundingBox())!;
  expect(Math.abs(box.x + box.width / 2 - (editor.x + editor.width / 2))).toBeLessThan(4);
  expect(Math.abs(box.y + box.height / 2 - (editor.y + editor.height / 2))).toBeLessThan(4);
  const text = (await question(page).textContent())!;
  await page.getByTestId("pp-question-copy").click();
  await expect(page.getByTestId("pp-question-copy")).toHaveText("Copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);

  await openPane(page, "settings");
  for (const id of ["pp-pause", "pp-change-pause"]) {
    await expect(page.getByTestId(id)).toHaveAttribute("max", "10000");
  }
  // The command time limit (user-requested): 2 min by default, 10 s – 30 min.
  await expect(page.getByTestId("pp-command-timeout-value")).toHaveText("2:00");
  await page.getByTestId("pp-command-timeout").fill("600");
  await expect(page.getByTestId("pp-command-timeout-value")).toHaveText("10:00");
});
