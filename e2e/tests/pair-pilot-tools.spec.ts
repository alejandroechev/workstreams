/**
 * The opened tool set (ADR 057), against the dev server with the fake pair
 * agent: a web search is a step on the timeline (its args and result shown
 * when replayed), a built-in edit is typed in the shared editor, and a
 * built-in shell command's output shows in the terminal while the file it
 * changed is its own marked step.
 */
import { test, expect } from "@playwright/test";
import { FIZZBUZZ, disk, events, openFile, openPane, pairLog, pairTile, start, startPairing, trackPageErrors } from "./pair-pilot-harness";

trackPageErrors();

test("web, built-in edit and shell: each visible, on the timeline, and replayable", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 60 })], msPerChar: 2 });
  await startPairing(page, "Try the new tools");
  // The web search: a step (a tick on the timeline, a chip).
  await expect(page.locator('[data-testid="pp-tl-marker"][data-kind="tool"]')).toHaveCount(1, { timeout: 20_000 });
  // The built-in edit: typed in the shared editor, then on disk, as a chapter.
  await expect.poll(async () => (await events(page)).filter((e) => e.type === "editor_insert" && e.path === "fizzbuzz.js").length, { timeout: 20_000 }).toBeGreaterThan(3);
  await expect.poll(() => disk(page, "fizzbuzz.js"), { timeout: 20_000 }).toBe(FIZZBUZZ);
  // The shell: its output in the terminal, the file it changed a marked step.
  await expect.poll(() => disk(page, "hello.txt"), { timeout: 20_000 }).toBe("hello\n");
  await openPane(page, "tools");
  await expect(page.getByTestId("pp-terminal")).toContainText("$ echo hello | tee hello.txt", { timeout: 10_000 });
  await expect(page.getByTestId("pp-terminal")).toContainText("hello");
  await expect(page.locator('[data-testid="pp-tool-call"][data-tool="web_search"]')).toContainText("FizzBuzz prints Fizz");
  await openPane(page, "changes");
  await expect(page.locator('[data-testid="pp-change"]').filter({ hasText: "Changed by `echo hello | tee hello.txt`" })).toHaveCount(1);
  await expect.poll(async () => (await pairLog(page)).some((l) => l.kind === "tool_result" && l.name === "say"), { timeout: 20_000 }).toBe(true);
  // The changed file shows its marks.
  await openFile(page, "hello.txt");
  await expect(page.locator('[data-testid="pp-editor"] .pp-mark-added').first()).toBeAttached();
  // The built-in edit was told it worked.
  expect((await pairLog(page)).find((l) => l.kind === "tool_result" && l.name === "edit")?.result).toMatch(/^Applied in the navigator's shared editor/);
  // Replayed (paused there), the web step shows what it asked and returned.
  await page.getByTestId("pp-play").click();
  await expect(page.getByTestId("pp-status")).toHaveText("Paused");
  await page.locator('[data-testid="pp-tl-marker"][data-kind="tool"]').click();
  await expect(page.getByTestId("pp-behind")).toBeVisible();
  await expect(page.getByTestId("pp-tool-step-args")).toHaveText('{"query":"fizzbuzz rules"}', { timeout: 10_000 });
  await expect(page.getByTestId("pp-tool-step-result")).toContainText("FizzBuzz prints Fizz");
});
