/**
 * Reviewing a PR in Pairing (ADR 069): starting it from the Start dialog and
 * the Inbox, the tour of its changes, notes, the background review's findings,
 * and posting only what was approved.
 */
import { expect, test, type Page } from "@playwright/test";
import { openStartDialog } from "./start-helpers";
import { disk, editorText, events, openPane, pairLog, start, tile, trackPageErrors } from "./pair-pilot-harness";

trackPageErrors();

const PR = "https://dev.azure.com/demo/Demo/_git/Demo/pullrequest/42";
type Posted = Array<{ path: string; text: string; startLine: number; side: string }>;
const posted = (page: Page) => page.evaluate(() => (window as unknown as { __WS_BACKEND__: { prReview(): { posted: unknown } } }).__WS_BACKEND__.prReview().posted) as Promise<Posted>;
const bar = (page: Page, state: string) => page.locator(`[data-testid="pp-review-bar"][data-state="${state}"]`);

async function begin(page: Page, opts: { reviewMs?: number; background?: boolean } = {}) {
  await page.addInitScript((ms) => Object.assign(window, { __WS_REVIEW_MS__: ms }), opts.reviewMs ?? 100);
  await start(page, { projects: true, thinkMs: 10, msPerChar: 0 });
  await openStartDialog(page);
  await page.getByTestId("start-work-mode-pairing").click();
  await page.getByTestId("start-pair-review").click();
  await page.getByTestId("start-pr-watched").selectOption(PR);
  if (opts.background === false) await page.getByTestId("start-pr-background").uncheck();
  await page.getByTestId("start-submit").click();
  await expect(page.getByTestId("start-dialog")).toHaveCount(0);
  await expect(tile(page).last()).toBeVisible();
}

/** Plays the tour as fast as the player goes. */
async function tour(page: Page) {
  await expect(bar(page, "plan")).toBeVisible({ timeout: 20_000 });
  for (let i = 0; i < 9; i++) await page.getByTestId("pp-faster").click();
  await page.getByTestId("pp-review-start").click();
  await expect(page.getByTestId("pp-review-pane")).not.toHaveAttribute("data-phase", "tour", { timeout: 60_000 });
}

test("the tour plays the PR's exact changes once you start it, and says what it skipped", async ({ page }) => {
  await begin(page, { reviewMs: 600_000 });
  await expect(page.getByTestId("pp-take-wheel")).toHaveCount(0);
  await expect(page.getByTestId("pp-rail-boards")).toHaveCount(0);
  const plan = page.getByTestId("pp-review-plan");
  await expect(plan).toContainText("2 chapters, about", { timeout: 20_000 });
  await expect(plan).toContainText("I'm leaving out a deleted file");
  expect((await events(page)).filter((e) => e.type === "editor_insert")).toEqual([]);
  await page.getByTestId("pp-review-shorter").click();
  await expect(plan).toBeVisible({ timeout: 20_000 });

  await tour(page);
  const types = await events(page);
  // The key files are typed; the lockfile appears at once.
  const typed = new Set(types.filter((e) => e.type === "editor_insert").map((e) => e.path));
  expect([...typed].sort()).toEqual(["src/retry.ts", "src/user.ts"]);
  const saved = (path: string) => types.filter((e) => e.type === "editor_saved" && e.path === path).pop()?.content;
  for (const path of ["src/retry.ts", "src/user.ts"]) {
    const real = await page.evaluate((p) => (window as unknown as { __WS_BACKEND__: { files: Map<string, string> } }).__WS_BACKEND__.files.get(`/work/demo-review-pr-42/${p}`), path);
    expect(saved(path)).toBe(real);
  }
  expect(saved("package-lock.json")).toContain('"version": 2');
  await expect(page.getByTestId("pp-review-skipped")).toContainText("src/legacy.ts");
  // Your own checkout has none of it.
  expect(await disk(page, "src/user.ts")).toBeNull();
  // The tour is over first: it says the review still runs, and shows no findings.
  await expect(bar(page, "review-running")).toBeVisible();
  await expect(page.getByTestId("pp-review-finding-row")).toHaveCount(0);
});

test("interrupted mid-typing, the agent answers and then types the rest of that change", async ({ page }) => {
  await begin(page, { background: false });
  await expect(bar(page, "plan")).toBeVisible({ timeout: 20_000 });
  await page.getByTestId("pp-review-start").click();
  const typed = async () => (await events(page)).filter((e) => e.type === "editor_insert" && e.path === "src/retry.ts").map((e) => String(e.text)).join("");
  await expect.poll(async () => (await typed()).length, { timeout: 20_000 }).toBeGreaterThan(10);
  await page.getByTestId("pp-ask").fill("why?");
  await page.getByTestId("pp-ask").press("Enter");
  const results = async () => (await pairLog(page)).filter((e) => e.kind === "tool_result" && e.name === "show_changes").map((e) => String(e.result));
  await expect.poll(async () => (await results()).length, { timeout: 20_000 }).toBeGreaterThan(0);
  expect((await results())[0]).toContain("NOT finished");
  const half = (await typed()).length;
  await expect.poll(async () => (await results())[1] ?? "", { timeout: 30_000 }).toMatch(/^Shown: f2/);
  expect((await typed()).length).toBeGreaterThan(half);
  // Typed once in all: the second half went on from the first.
  expect((await typed()).match(/export async function retry/g)).toHaveLength(1);
});

test("the findings come after the tour, one by one; only approved comments are posted, as written", async ({ page }) => {
  await begin(page);
  await expect(bar(page, "plan")).toBeVisible({ timeout: 20_000 });
  // The review is done by now, and nothing says so during the tour.
  await expect(page.getByTestId("pp-review-pane")).not.toContainText(/finding|ready/i);
  await tour(page);
  await page.getByTestId("pp-review-findings").click();
  const card = page.getByTestId("pp-review-finding");
  // Most serious first.
  await expect(card).toContainText("Retries hide every error", { timeout: 20_000 });
  await expect(card).toContainText("Found by GPT and Claude");
  await expect.poll(() => editorText(page)).toContain("export async function retry");
  await page.getByTestId("pp-ask").fill("are you sure?");
  await page.getByTestId("pp-ask").press("Enter");
  await expect(card).toHaveCount(0);
  await expect(card).toContainText("Retries hide every error", { timeout: 20_000 });
  await page.getByTestId("pp-review-draft").fill("This also retries bugs. Only network errors?");
  await page.getByTestId("pp-review-comment").click();
  await expect(card).toContainText("Owners become admins", { timeout: 20_000 });
  await expect(page.getByTestId("pp-review-doubted").first()).toContainText("The narrator doubts it");
  await page.getByTestId("pp-review-dismiss").click();
  await expect(page.getByTestId("pp-review-pane")).toHaveAttribute("data-phase", "done", { timeout: 20_000 });

  await expect(page.getByTestId("pp-review-post")).toBeDisabled();
  await page.getByTestId("pp-review-approve").check();
  // Changing the text takes the approval back.
  await page.getByTestId("pp-review-comment-text").fill("This also retries bugs.");
  await expect(page.getByTestId("pp-review-approve")).not.toBeChecked();
  expect(await posted(page)).toEqual([]);
  await page.getByTestId("pp-review-approve").check();
  await page.getByTestId("pp-review-post").click();
  await expect(page.getByTestId("pp-review-comment-row")).toHaveAttribute("data-status", "posted");
  expect(await posted(page)).toMatchObject([{ path: "src/retry.ts", startLine: 5, side: "new", text: "This also retries bugs." }]);
});

test("a command runs only after you allow it", async ({ page }) => {
  await begin(page, { background: false });
  await tour(page);
  await page.getByTestId("pp-ask").fill("run the tests");
  await page.getByTestId("pp-ask").press("Enter");
  await expect(page.getByTestId("pp-review-command")).toHaveText("npm test", { timeout: 20_000 });
  await page.getByTestId("pp-review-dont-run").click();
  await expect.poll(async () => (await pairLog(page)).filter((e) => e.kind === "tool_result" && e.name === "run_command").map((e) => String(e.result))).toEqual([expect.stringMatching(/^NOT RUN/)]);
  expect((await events(page)).filter((e) => e.type === "term_start")).toEqual([]);
});

test("a note on selected lines is kept for the end, and the agent isn't told", async ({ page }) => {
  await begin(page, { background: false });
  await tour(page);
  await expect.poll(() => editorText(page)).toContain("version");
  await page.locator('[data-testid="pp-editor"] .view-line').filter({ hasText: "version" }).first().click({ clickCount: 3 });
  await expect(page.getByTestId("pp-chip")).toHaveCount(1);
  const sends = (await pairLog(page)).filter((e) => e.kind === "send").length;
  await page.getByTestId("pp-ask").fill("Why a new version?");
  await page.getByTestId("pp-save-note").click();
  await openPane(page, "review");
  await expect(page.getByTestId("pp-review-comment-text")).toHaveValue("Why a new version?");
  await expect(page.getByTestId("pp-chip")).toHaveCount(0);
  expect((await pairLog(page)).filter((e) => e.kind === "send").length).toBe(sends);
});

test("a PR of a repository you don't have offers to import it", async ({ page }) => {
  await start(page, { projects: true });
  await openStartDialog(page);
  await page.getByTestId("start-work-mode-pairing").click();
  await page.getByTestId("start-pair-review").click();
  await page.getByTestId("start-pr-url").fill("https://github.com/me/other/pull/3");
  await page.getByTestId("start-submit").click();
  await expect(page.getByTestId("start-not-imported")).toContainText("“other” isn't one of your repositories");
  await page.getByTestId("start-import-repo").click();
  await expect(page.getByTestId("start-dialog")).toHaveCount(0);
  await expect(page.getByTestId("repo-manager-panel")).toBeVisible();
});
