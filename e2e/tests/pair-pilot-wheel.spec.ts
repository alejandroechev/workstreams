/**
 * Take the wheel (ADR 055), against the dev server with the fake pair agent:
 * the agent finishes its step (or is cut short with Take it now), then waits,
 * held, while you edit files in the tile (autosaved, a new file created from
 * the Files pane), recorded as your chapters and marks; the player is off; hand
 * back with a note and the agent gets a NOT RUN result with your diffs (or a
 * new prompt when it was idle), acknowledges them and carries on.
 */
import { test, expect, type Page } from "@playwright/test";
import { disk, editorPath, openPane, pairLog, pairTile, question, start, startPairing, tile, trackPageErrors, waitTyping } from "./pair-pilot-harness";

trackPageErrors();

const status = (page: Page) => page.getByTestId("pp-status");
const banner = (page: Page) => page.getByTestId("pp-driving-banner");

type LogEntry = { kind: string; name?: string; result?: string; prompt?: string; args?: Record<string, unknown> };
const log = async (page: Page) => (await pairLog(page)) as LogEntry[];
const results = async (page: Page, name: string) => (await log(page)).filter((e) => e.kind === "tool_result" && e.name === name).map((e) => e.result ?? "");
const said = async (page: Page) => (await log(page)).filter((e) => e.kind === "tool_call" && e.name === "say").map((e) => String(e.args?.text ?? ""));

/** Types at the end of line `line` of the editable editor, as you would. */
async function typeAtLineEnd(page: Page, line: number, text: string) {
  const row = page.locator('[data-testid="pp-editor"] .view-line').nth(line - 1);
  await row.click();
  await page.keyboard.press("End");
  await page.keyboard.type(text);
}

test("the agent finishes its step, then waits while you edit; your edit is saved, yours on the timeline and in the marks; the player is off; hand back with a note and the agent re-plans", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 40 })], msPerChar: 5 });
  await startPairing(page);
  await waitTyping(page);
  await page.getByTestId("pp-take-wheel").click();
  // An agreement, not a cut: the step goes on to its end.
  await expect(page.getByTestId("pp-wheel-status")).toHaveText("Handing over after this step…");
  await expect(status(page)).toHaveText("Handing over after this step…");
  await expect(banner(page)).toHaveText(/You're driving — the agent is waiting\. Hand back when done\./, { timeout: 30_000 });
  expect((await results(page, "type_code"))[0]).toMatch(/^typed \d+ chars into fizzbuzz\.js$/);
  // Its next call (the question) is held: not run, not answered.
  await expect.poll(async () => (await log(page)).some((e) => e.kind === "tool_call" && e.name === "ask_navigator"), { timeout: 10_000 }).toBe(true);
  await page.waitForTimeout(800);
  expect(await results(page, "ask_navigator")).toEqual([]);
  await expect(question(page)).toHaveCount(0);
  // The player is off, and live.
  for (const id of ["pp-play", "pp-restart", "pp-slower", "pp-faster"]) await expect(page.getByTestId(id)).toBeDisabled();
  await page.getByTestId("pp-timeline").click({ position: { x: 3, y: 5 } });
  await expect(page.getByTestId("pp-behind")).toHaveCount(0);
  await expect(page.getByTestId("pp-subtitles")).toHaveCount(0);
  // Your edit, in the agent's file: editable, autosaved.
  expect(await editorPath(page)).toBe("fizzbuzz.js");
  await expect(page.getByTestId("pp-editor")).toHaveAttribute("data-editable", "true");
  await expect(page.getByTestId("pp-editor-area")).toHaveAttribute("data-driving", "true");
  await typeAtLineEnd(page, 1, " // yours");
  await expect(page.getByTestId("pp-save-state")).toHaveText("Saved", { timeout: 5_000 });
  await expect.poll(() => disk(page, "fizzbuzz.js")).toContain("function fizzbuzz(n) { // yours\n");
  // Yours on the timeline, in Changes and in the marks.
  await expect(page.locator('[data-testid="pp-chapter-seg"][data-author="navigator"]')).toHaveCount(1);
  await openPane(page, "changes");
  await expect(page.locator('[data-testid="pp-change"][data-author="navigator"]')).toContainText("You");
  await expect(page.locator('[data-testid="pp-editor"] .pp-mark-nav').first()).toBeVisible();
  // Hand back with a note (Cmd/Ctrl+Enter in the note box; Enter is a new line there).
  const ask = page.getByTestId("pp-ask");
  await expect(ask).toHaveAttribute("placeholder", "Note for the agent (sent when you hand back)…");
  await ask.fill("Keep my comment");
  await ask.press("Enter");
  await expect(banner(page)).toBeVisible();
  await ask.press("ControlOrMeta+Enter");
  await expect(banner(page)).toHaveCount(0);
  await expect.poll(async () => (await results(page, "ask_navigator"))[0] ?? "", { timeout: 10_000 }).toMatch(/^NOT RUN: the navigator took the wheel and changed files\./);
  const held = (await results(page, "ask_navigator"))[0]!;
  expect(held).toContain("fizzbuzz.js (modified, +1 −1)");
  expect(held).toContain("+function fizzbuzz(n) { // yours");
  expect(held).toContain('Their note: "Keep my comment"');
  expect(held).toContain("Re-read files before editing");
  // It acknowledges and carries on: the question comes back.
  await expect.poll(() => said(page), { timeout: 10_000 }).toContainEqual(expect.stringMatching(/^Thanks for driving\. I see you changed fizzbuzz\.js\. You said: Keep my comment/));
  await expect(question(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("pp-take-wheel")).toBeVisible();
  expect(await disk(page, "fizzbuzz.js")).toContain("// yours");
});

test("Take it now ends the agent's step at once, through the interrupt path", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 8 })], msPerChar: 5 });
  await startPairing(page);
  await waitTyping(page);
  await page.getByTestId("pp-take-wheel").click();
  await page.getByTestId("pp-take-now").click();
  await expect(banner(page)).toBeVisible({ timeout: 10_000 });
  expect((await results(page, "type_code"))[0]).toMatch(/^INTERRUPTED by the navigator\. Their words: "I'm taking the wheel now\. Wait until I hand it back\."\. The edit to fizzbuzz\.js was PARTLY applied and saved/);
  await page.getByTestId("pp-hand-back").click();
  await expect(banner(page)).toHaveCount(0);
});

test("an idle agent is not held; you create a file from the Files pane; handing back sends it a new prompt with your changes", async ({ page }) => {
  await start(page, { tiles: [pairTile({ transcript: [{ id: 1, role: "agent", text: "Hi.", ts: 1 }] })], files: { "a.js": "const a = 1;\n" } });
  await expect(tile(page)).toBeVisible();
  // Option+H takes the wheel.
  await tile(page).press("Alt+KeyH");
  await expect(banner(page)).toBeVisible();
  await page.getByTestId("pp-open-files").click();
  await page.getByTestId("pp-files-search").fill("notes.md");
  await page.locator('[data-testid="pp-files-row"][data-kind="create"]').click();
  await expect(page.getByTestId("pp-file-path")).toHaveText("notes.md");
  await expect(page.getByTestId("pp-editor")).toHaveAttribute("data-editable", "true");
  await page.locator('[data-testid="pp-editor"] .view-lines').click();
  await page.keyboard.type("todo: tests");
  await expect.poll(() => disk(page, "notes.md"), { timeout: 5_000 }).toBe("todo: tests");
  // Paths are confined to the workspace, like the agent's.
  await page.getByTestId("pp-open-files").click();
  await page.getByTestId("pp-files-search").fill("../outside.md");
  await page.locator('[data-testid="pp-files-row"][data-kind="create"]').click();
  await expect(page.getByTestId("pp-drive-error")).toContainText("outside the workspace");
  await page.getByTestId("pp-hand-back").click();
  await expect(banner(page)).toHaveCount(0);
  await expect.poll(async () => (await log(page)).filter((e) => e.kind === "send").map((e) => e.prompt ?? "").at(-1) ?? "", { timeout: 10_000 }).toMatch(/^The navigator drove and changed:/);
  const prompt = (await log(page)).filter((e) => e.kind === "send").at(-1)!.prompt!;
  expect(prompt).toContain("notes.md (created, +1 −0)");
  await expect.poll(() => said(page), { timeout: 10_000 }).toContainEqual("Thanks for driving. I see you changed notes.md. I'll carry on from there.");
});

test("taking the wheel while rewound goes live first", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 40 })], msPerChar: 5 });
  await startPairing(page);
  await waitTyping(page);
  await page.getByTestId("pp-timeline").click({ position: { x: 2, y: 5 } });
  await expect(page.getByTestId("pp-behind")).toBeVisible();
  await page.getByTestId("pp-take-wheel").click();
  await expect(page.getByTestId("pp-behind")).toHaveCount(0);
  await expect(banner(page)).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("pp-hand-back").click();
  await expect(banner(page)).toHaveCount(0);
});
