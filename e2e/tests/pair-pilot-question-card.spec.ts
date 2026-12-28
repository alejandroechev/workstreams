/**
 * The agent's question as a "Needs your input" card in the agent strip with Copy, and the
 * two pause settings (0–10 s), against the dev server with the fake pair agent.
 */
import { test, expect } from "@playwright/test";
import { openPane, pairTile, question, start, startPairing, trackPageErrors } from "./pair-pilot-harness";

trackPageErrors();

test("the question is a Needs-your-input card in the agent strip; Copy copies it; Settings has both pauses up to 10 s", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page);
  await expect(question(page)).toBeVisible({ timeout: 20_000 });
  const card = page.getByTestId("pp-question-card");
  await expect(card).toBeVisible();
  await expect(card).toContainText("Needs your input");
  await expect(page.getByTestId("pp-question-icon")).toBeVisible();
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
  const box = (await card.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(strip.y - 1);
  expect(box.y + box.height).toBeLessThanOrEqual(strip.y + strip.height + 1);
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
