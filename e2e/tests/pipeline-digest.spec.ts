/**
 * Failure reports in ADO pipeline watch threads (ADR 045, ADR 047; monitors
 * as pipelines AT-9 and AT-13), in the browser build: the in-memory backend
 * plays Azure DevOps and the native poller (`pollPipelines`, `runDigestPass`)
 * on a clock the spec drives. A thread in Failure report mode, made in the
 * Start dialog with its own schedule, runs once at each slot with a report
 * of the failures since the last one; the Inbox keeps the report (triage
 * off). The native halves (DST, paging back, step-fetch caps) are
 * pipeline_digest tests.
 */
import { test, expect, type Page } from "@playwright/test";
import type { MemoryBackend } from "../../src/backend/memory-backend";
import type { PipelineDigest } from "../../src/domain/pipeline-digest";

const LINK = "https://dev.azure.com/skype/SCC/_build?definitionId=7";
const SNAPSHOT = { timeout: 12_000 };
type SpecWindow = { __WS_BACKEND__: MemoryBackend; __DIGEST_NOW__: number };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __WS_INVOKE_HANDLERS__: { get_setting: () => null, set_setting: () => null } });
    const w = window as unknown as { __WS_BACKEND__?: { pipelines(): { delayMs: number } } };
    const fast = () => (w.__WS_BACKEND__ ? (w.__WS_BACKEND__.pipelines().delayMs = 5) : setTimeout(fast, 20));
    fast();
  });
  await page.goto("/");
  await page.evaluate(() => {
    const w = window as unknown as SpecWindow;
    w.__DIGEST_NOW__ = new Date(2100, 2, 1, 9, 30).getTime();
    w.__WS_BACKEND__.setDigestClock(() => new Date(w.__DIGEST_NOW__));
    w.__WS_BACKEND__.seedPipelineDefinition({ organization: "skype", project: "SCC", definition_id: 7, name: "Nightly", default_branch: "main" });
  });
});

/** Local time on day `d` of March 2100. */
const setNow = (page: Page, d: number, h: number, m = 0) =>
  page.evaluate(([d, h, m]) => { (window as unknown as SpecWindow).__DIGEST_NOW__ = new Date(2100, 2, d, h, m).getTime(); }, [d, h, m]);
const localIso = (page: Page, d: number, h: number, m = 0) =>
  page.evaluate(([d, h, m]) => new Date(2100, 2, d, h, m).toISOString(), [d, h, m]);
const call = <T = unknown>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => {
    const b = (window as unknown as SpecWindow).__WS_BACKEND__ as unknown as Record<string, (...a: unknown[]) => unknown>;
    return b[fn](...args);
  }, { fn, args }) as Promise<T>;
const runsOf = (page: Page, ws: string) =>
  page.evaluate((id) => (window as unknown as SpecWindow).__WS_BACKEND__.pipelines().runs(id), ws);
const digests = async (page: Page) => (await call<{ pipeline_digests: PipelineDigest[] }>(page, "getPrInbox")).pipeline_digests;

/** Failed runs on day `d`, a minute apart from 10:00, each with its failing step. */
async function fail(page: Page, d: number, ids: number[]) {
  const found = [];
  for (const [i, id] of ids.entries()) {
    found.push({ pipeline: LINK, run: { id, number: `2100.${id}`, result: "failed", branch: "main", finished_at: await localIso(page, d, 10, i), step: `Step ${id}` } });
  }
  await call(page, "pollPipelines", found);
}

test("AT-9: a Failure-report thread runs once at its slot with a report of the window's failures, titled with its period", async ({ page }) => {
  await page.getByTestId("new-workstream-button").click();
  await page.getByTestId("start-work-mode-pipeline").click();
  await page.getByTestId("start-goal").fill("Nightly report");
  await page.getByTestId("pipeline-template").selectOption("ado-pipeline-watch");
  await page.getByTestId("pipeline-input-pipeline").fill(LINK);
  await page.getByTestId("pipeline-input-mode").selectOption("failure_report");
  await page.getByTestId("pipeline-input-schedule").fill("30h");
  await expect(page.getByTestId("pipeline-input-schedule-label")).toContainText("1 to 23");
  await page.getByTestId("pipeline-input-schedule").fill("4h");
  await expect(page.getByTestId("pipeline-input-schedule-label")).toHaveText("every 4 h");
  await page.getByTestId("pipeline-input-triage").selectOption("off");
  await page.getByTestId("start-place").selectOption("folder");
  await page.getByTestId("start-submit").click();
  await expect(page.getByTestId("start-dialog")).toHaveCount(0);
  const y = (await call<Array<{ id: string; name: string }>>(page, "listWorkstreams")).find((w) => w.name === "Nightly report")!.id;
  await call(page, "pollPipelines");
  await fail(page, 1, [1, 2, 3]);

  // Not before the window ends.
  await setNow(page, 1, 13, 29);
  expect(await call<string[]>(page, "runDigestPass")).toEqual([]);
  expect(await runsOf(page, y)).toEqual([]);
  await setNow(page, 1, 13, 30);
  expect(await call<string[]>(page, "runDigestPass")).toHaveLength(1);
  await expect.poll(async () => (await runsOf(page, y)).length).toBe(1);
  const [run] = await runsOf(page, y);
  expect(run.config.batch?.map((e) => e.title)).toEqual(["Failure report — Nightly · last 4 h"]);
  const detail = (run.config.batch?.[0].payload as { detail: string }).detail;
  expect(detail).toContain("3 of 3 runs failed in the last 4 h; still failing.");
  for (const n of [1, 2, 3]) expect(detail).toContain(`failing step: Step ${n}`);

  // Triage off: the Inbox shows the report, its failed runs and their failing steps.
  await page.getByTestId("pr-inbox-button").click();
  const [report] = await digests(page);
  await expect(page.getByTestId(`pipeline-digest-title-${report.id}`)).toHaveText("Failure report — Nightly · last 4 h", SNAPSHOT);
  await expect(page.getByTestId(`pipeline-digest-counts-${report.id}`)).toHaveText("3 of 3 failed");
  await page.getByTestId(`pipeline-digest-expand-${report.id}`).click();
  const rows = page.getByTestId(`pipeline-digest-runs-${report.id}`).getByRole("listitem");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("Step 3");
});

test("AT-13: a slot missed while closed is caught up once, covering at most 7 days", async ({ page }) => {
  const y = await call<string>(page, "startAdoPipelineWatch", LINK, { mode: "failure_report", schedule: "4h", triage: "off" });
  await call(page, "pollPipelines");
  // Closed from day 1 until day 11: failures on day 2 (older than 7 days by then) and day 9.
  await fail(page, 2, [10]);
  await fail(page, 9, [11]);
  await setNow(page, 11, 13, 30);
  expect(await call<string[]>(page, "runDigestPass")).toHaveLength(1);
  expect(await call<string[]>(page, "runDigestPass")).toEqual([]);
  const [report] = await digests(page);
  expect(report.runs.map((r) => r.run_id)).toEqual([11]);
  expect(report.period).toBe("last 7 days");
  await expect.poll(async () => (await runsOf(page, y)).length).toBe(1);
});

test("AT-13: after the app was closed, two failures run once, a missed report once, an older one and an ordinary schedule never", async ({ page }) => {
  const x = await call<string>(page, "startAdoPipelineWatch", LINK, { triage: "off" }, { name: "Failures" });
  const y = await call<string>(page, "startAdoPipelineWatch", LINK, { mode: "failure_report", schedule: "4h", triage: "off" }, { name: "Report" });
  const [task] = await page.evaluate(async () => {
    const b = (window as unknown as SpecWindow).__WS_BACKEND__;
    const started = await b.topics().start({
      goal: "Summarise the day", workMode: "pipeline", place: "folder",
      pipeline: { templateId: "one-task", inputs: { prompt: "Summarise the day" }, when: "schedule", frequency: { kind: "interval", minutes: 60 } },
    });
    return [started.workstreamId];
  });
  await call(page, "pollPipelines");
  /** The app starts again `hours` later: its first scheduler pass, the poller's first pass, then the due reports. */
  const reopen = async (found: Array<{ id: number; at: string }>, hours: number) => {
    await page.evaluate((h) => (window as unknown as SpecWindow).__WS_BACKEND__.pipelines().restart(Date.now() + h * 3_600_000), hours);
    await call(page, "pollPipelines", found.map(({ id, at }) => ({ pipeline: LINK, run: { id, number: String(id), result: "failed", branch: "main", finished_at: at } })));
    return call<string[]>(page, "runDigestPass");
  };

  // Closed from 09:30 to 15:00: two failures, and the 13:30 slot missed.
  await setNow(page, 1, 15, 0);
  const missed = [{ id: 1, at: await localIso(page, 1, 10) }, { id: 2, at: await localIso(page, 1, 11) }];
  expect(await reopen(missed, 6)).toHaveLength(1);
  expect(await reopen(missed, 6)).toEqual([]);
  await expect.poll(async () => (await runsOf(page, x)).map((r) => [r.status, r.config.batch?.length])).toEqual([["done", 2]]);
  await expect.poll(async () => (await runsOf(page, y)).map((r) => [r.status, r.config.batch?.[0].title])).toEqual([["done", "Failure report — Nightly · last 6 h"]]);
  expect(await runsOf(page, task)).toEqual([]);

  // Closed for 20 days, with one failure on the first of them: too old to report.
  await setNow(page, 21, 15, 0);
  expect(await reopen([{ id: 3, at: await localIso(page, 2, 10) }], 480)).toEqual([]);
  expect(await runsOf(page, y)).toHaveLength(1);
  expect(await runsOf(page, task)).toEqual([]);
});

test("a pause and resume between two polls drops only what failed during the pause", async ({ page }) => {
  await call(page, "startAdoPipelineWatch", LINK, { triage: "off" }, { name: "Paused a while" });
  await page.getByTestId("workstream-item").filter({ hasText: "Paused a while" }).click();
  const pause = page.locator('[data-testid="pipeline-pause-schedule"]:visible');
  await setNow(page, 2, 9);
  await pause.click();
  await expect(pause).toContainText("Resume events");
  await setNow(page, 2, 10, 1);
  await pause.click();
  await expect(pause).toContainText("Pause events");
  await fail(page, 2, [1, 2, 3]);
  const events = page.locator('[data-testid="pipeline-events"]:visible');
  await expect(events).toContainText("Run 2100.3 failed on main");
  await expect(events.locator("[data-status]")).toHaveCount(1);
});

test("a source that isn't working is named in the Inbox, next to what the others found", async ({ page }) => {
  await call(page, "startAdoPipelineWatch", LINK, { triage: "off" });
  await fail(page, 2, [1]);
  await call(page, "setInboxProblem", "PR reviews", "Couldn't be moved to threads, so nothing is checked.");
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId("inbox-problem")).toHaveText("PR reviews: Couldn't be moved to threads, so nothing is checked.", SNAPSHOT);
  await expect(page.getByTestId("pr-inbox-panel")).toContainText("Nightly");
});

test("a failure waiting for triage reaches the Inbox once when triage is turned off", async ({ page }) => {
  const ws = await call<string>(page, "startAdoPipelineWatch", LINK, { triage: "on" }, { name: "Triaged" });
  await page.evaluate(() => (window as unknown as SpecWindow).__WS_BACKEND__.pipelines().setScript([{ outcome: "hold", times: 1 }]));
  await page.getByTestId("workstream-item").filter({ hasText: "Triaged" }).click();
  await fail(page, 2, [1]);
  await expect(page.locator('[data-testid="pipeline-stop-run"]:visible')).toBeVisible();
  await fail(page, 3, [2]);
  const pause = page.locator('[data-testid="pipeline-pause-schedule"]:visible');
  await pause.click();
  await expect(pause).toContainText("Resume events");
  await page.evaluate(async (id) => {
    const p = (window as unknown as SpecWindow).__WS_BACKEND__.pipelines();
    p.release((await p.runs(id))[0].id);
  }, ws);
  const shown = async () => (await call<{ pipeline_items: Array<{ run_id: number }> }>(page, "getPrInbox")).pipeline_items.map((i) => i.run_id);
  expect(await shown()).toEqual([]);
  await page.locator('[data-testid="pipeline-edit"]:visible').click();
  await page.locator('[data-testid="pipeline-input-triage"]:visible').selectOption("off");
  await page.locator('[data-testid="pipeline-setup-save"]:visible').click();
  await expect.poll(shown).toEqual([2]);
  await pause.click();
  await expect.poll(async () => { await page.evaluate(() => (window as unknown as SpecWindow).__WS_BACKEND__.pipelines().tick(Date.now())); return (await runsOf(page, ws)).length; }).toBe(2);
  expect(await shown()).toEqual([2]);
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId("pr-inbox-panel")).toContainText("2100.2", SNAPSHOT);
});
