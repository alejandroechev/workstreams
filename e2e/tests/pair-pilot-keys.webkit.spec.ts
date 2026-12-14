/**
 * Pair Pilot's player keys in WebKit, the desktop app's engine on macOS (ADR
 * 052, ADR 054): Option+←/→, Option+Space, Option+−/= and Option+L drive the
 * player and never reach the ask box (no word jump, no typed character).
 */
import { test, expect } from "@playwright/test";
import { pairTile, start, startPairing, trackPageErrors, waitTyping } from "./pair-pilot-harness";

trackPageErrors();

test("Option keys drive the player, not the ask box (WebKit)", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 15 })] });
  await startPairing(page);
  await waitTyping(page, "fizzbuzz.js", 30);
  const ask = page.getByTestId("pp-ask");
  await ask.pressSequentially("why this");
  await ask.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 4));
  // The start of this edit: behind live.
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(page.getByTestId("pp-behind")).toBeVisible();
  // The next edit: past the last one, live.
  await page.keyboard.press("Alt+ArrowRight");
  await expect(page.getByTestId("pp-behind")).toHaveCount(0);
  await page.keyboard.press("Alt+Equal");
  await expect(page.getByTestId("pp-speed-value")).toHaveText("1.25×");
  await page.keyboard.press("Alt+Minus");
  await expect(page.getByTestId("pp-speed-value")).toHaveText("1×");
  await page.keyboard.press("Alt+Space");
  await page.keyboard.press("Alt+Space");
  await page.keyboard.press("Alt+ArrowLeft");
  await page.keyboard.press("Alt+KeyL");
  await expect(page.getByTestId("pp-behind")).toHaveCount(0);
  expect(await ask.evaluate((el: HTMLTextAreaElement) => [el.value, el.selectionStart, el.selectionEnd])).toEqual(["why this", 4, 4]);
});
