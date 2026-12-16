/**
 * delete_file (user-requested): the agent deletes a file itself — said why, a
 * "Deleted" step on the timeline, gone from disk — and a rewind shows the file
 * again. Against the dev server with the fake pair agent.
 */
import { test, expect } from "@playwright/test";
import { disk, editorText, openPane, pairTile, start, startPairing, transcriptTexts, trackPageErrors } from "./pair-pilot-harness";

trackPageErrors();

test("the agent deletes a file: a Deleted step, gone from disk, back when rewound", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0, pauseMs: 3000 })], files: { "old.js": "const old = 1;\n" } });
  await startPairing(page, "Delete the old file");
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 30_000 }).toContain("Agent: Old dot js is gone.");
  expect(await disk(page, "old.js")).toBeNull();
  await openPane(page, "changes");
  await expect(page.locator('[data-testid="pp-change"]').filter({ hasText: "Deleted `old.js`" })).toHaveCount(1);
  await expect(page.locator('[data-testid="pp-change"]').filter({ hasText: "Deleted `old.js`" })).toContainText("−1");
  // Rewound to the start of that step, the file shows as it was.
  await page.getByTestId("pp-restart").click();
  await expect(page.getByTestId("pp-behind")).toBeVisible();
  await expect.poll(() => editorText(page), { timeout: 10_000 }).toContain("const old = 1;");
});
