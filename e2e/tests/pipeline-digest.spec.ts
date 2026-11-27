/**
 * Failure reports on each pipeline's own schedule (ADR 045, ADR 047), in the
 * browser build: the in-memory backend plays Azure DevOps and the native
 * poller (finishPipelineRun, runDigestPass) on a clock the spec drives.
 * Covers AT-1, AT-2 and AT-3a of
 * files/features/pipeline-failure-reports-and-triage/acceptance.md (and the
 * step fetches of ADR 045); the native halves (DST, the migration, the real
 * timeline request count) are pipeline_digest tests, and the agent CLI half is
 * agent_cli_scenario.rs. Triage is pipeline-triage.spec.ts.
 */
import { test, expect, type Page } from "@playwright/test";
import type { MemoryBackend } from "../../src/backend/memory-backend";
import type { AdoRepoRef } from "../../src/domain/pipeline-inbox";
import type { PipelineDigest } from "../../src/domain/pipeline-digest";

const MC: AdoRepoRef = { id: "mc-guid", kind: "azure", organization: "skype", project: "SCC", name: "media_components" };
const MC_REMOTE = "https://dev.azure.com/skype/SCC/_git/media_components";
const SNAPSHOT = { timeout: 12_000 };
const CONFIGURED = "my-copilot --yolo --model z";

type SpecWindow = { __WS_BACKEND__: MemoryBackend; __DIGEST_NOW__: number; __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> };

async function start(page: Page, projects: Array<{ name: string; git_remote: string | null }> = []) {
  await page.addInitScript((seed) => {
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: {
        get_setting: (args: Record<string, unknown>) => (args.key === "app.copilot_command" ? seed.command : null),
        set_setting: () => null,
      },
      __WS_DEMO_SEED__: {
        projects: seed.projects.map((p, i) => ({ ...p, directory: `/demo/${i}` })),
        workstreams: [{ name: "Read chunks", directory: "/demo/read-chunks", loaded: true }],
      },
    });
  }, { projects, command: CONFIGURED });
  await page.goto("/");
  await page.getByTestId("workstream-item").filter({ hasText: "Read chunks" }).click();
  await useClock(page);
  await setNow(page, 1, 9, 30);
}

/** The digest's clock follows __DIGEST_NOW__, which the spec moves. */
async function useClock(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as SpecWindow;
    w.__DIGEST_NOW__ = Date.now();
    w.__WS_BACKEND__.setDigestClock(() => new Date(w.__DIGEST_NOW__));
  });
}

/** Local time on day `d` of March 2100. */
const setNow = (page: Page, d: number, h: number, m = 0) =>
  page.evaluate(([d, h, m]) => { (window as unknown as SpecWindow).__DIGEST_NOW__ = new Date(2100, 2, d, h, m).getTime(); }, [d, h, m]);

const localIso = (page: Page, d: number, h: number, m = 0) =>
  page.evaluate(([d, h, m]) => new Date(2100, 2, d, h, m).toISOString(), [d, h, m]);

const call = <T,>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => {
    const b = (window as unknown as SpecWindow).__WS_BACKEND__ as unknown as Record<string, (...a: unknown[]) => unknown>;
    return b[fn](...args);
  }, { fn, args }) as Promise<T>;

async function watch(page: Page, id: number, name: string, mode: string, repository: AdoRepoRef | null = null) {
  await call(page, "seedPipelineDefinition", { organization: "skype", project: "SCC", definition_id: id, name, repository, default_branch: "main" });
  return (await call<{ id: string }>(page, "addPipelineWatch", `https://dev.azure.com/skype/SCC/_build?definitionId=${id}`, mode)).id;
}

/** Finishes runs on day `d`, one a minute from 10:00, with commits and steps. */
async function finish(page: Page, watchId: string, d: number, runs: Array<{ id: number; result: string; branch?: string }>) {
  for (const [i, run] of runs.entries()) {
    await call(page, "finishPipelineRun", watchId, {
      id: run.id, number: `2100.${run.id}`, result: run.result, branch: run.branch ?? "main",
      finished_at: await localIso(page, d, 10, i), commit: `sha${run.id}`, step: `Step ${run.id}`,
    });
  }
}

const digests = async (page: Page) => (await call<{ pipeline_digests: PipelineDigest[] }>(page, "getPrInbox")).pipeline_digests;
const snapshotCount = async (page: Page) => {
  const s = await call<{ items: unknown[]; pipeline_items: unknown[]; pipeline_digests: unknown[]; agent_messages: unknown[] }>(page, "getPrInbox");
  return s.items.length + s.pipeline_items.length + s.pipeline_digests.length + s.agent_messages.length;
};

/** CI-Main: 12 runs, 5 failed, newest failed. Deploy-PPE: 6 runs, 1 failed, newest succeeded. Docs: 4 passed. */
async function seedThree(page: Page) {
  const ci = await watch(page, 1, "CI-Main", "failure_report");
  const deploy = await watch(page, 2, "Deploy-PPE", "failure_report");
  const docs = await watch(page, 3, "Docs", "failure_report");
  await finish(page, ci, 1, Array.from({ length: 12 }, (_, i) => ({ id: i + 1, result: [3, 5, 8, 10, 12].includes(i + 1) ? "failed" : "succeeded" })));
  await finish(page, deploy, 1, Array.from({ length: 6 }, (_, i) => ({ id: 21 + i, result: i === 1 ? "failed" : "succeeded" })));
  await finish(page, docs, 1, Array.from({ length: 4 }, (_, i) => ({ id: 31 + i, result: "succeeded" })));
  return { ci, deploy, docs };
}

const schedules = async (page: Page) =>
  Object.fromEntries((await call<{ pipelines: Array<{ name: string; report_schedule: string | null }> }>(page, "getPrInbox")).pipelines.map((p) => [p.name, p.report_schedule]));

test("AT-1: Failure report and a per-pipeline schedule, out-of-range values refused, no digest time", async ({ page }) => {
  await start(page);
  const ci = await watch(page, 1, "CI-Main", "failures");
  const nightly = await watch(page, 2, "Nightly", "failures");
  await page.getByTestId("pipelines-button").click();
  await expect(page.getByTestId(`pipeline-row-${ci}`)).toBeVisible(SNAPSHOT);
  await expect(page.getByTestId("pipeline-digest-time")).toHaveCount(0);
  await expect(page.getByText("Daily digest at")).toHaveCount(0);
  const mode = page.getByTestId(`pipeline-mode-${ci}`);
  await expect(mode.locator("option")).toHaveText(["Off", "Failures", "Successes", "Both", "Failure report"]);
  // A Failures pipeline has no schedule, and its Triage is disabled.
  await expect(page.getByTestId(`pipeline-schedule-${ci}`)).toHaveCount(0);
  await expect(page.getByTestId(`pipeline-triage-${ci}`)).toBeDisabled();

  await mode.selectOption("failure_report");
  await page.getByTestId(`pipeline-schedule-${ci}`).click();
  await page.getByTestId(`pipeline-schedule-kind-${ci}`).selectOption("hours");
  await page.getByTestId(`pipeline-schedule-hours-${ci}`).fill("30");
  await page.getByTestId(`pipeline-schedule-save-${ci}`).click();
  await expect(page.getByTestId(`pipeline-schedule-error-${ci}`)).toContainText("1 to 23");
  expect((await schedules(page))["CI-Main"]).toBe("days:1@09:00");
  await page.getByTestId(`pipeline-schedule-hours-${ci}`).fill("4");
  await page.getByTestId(`pipeline-schedule-save-${ci}`).click();
  await expect(page.getByTestId(`pipeline-schedule-${ci}`)).toHaveText("every 4 h", SNAPSHOT);

  await page.getByTestId(`pipeline-mode-${nightly}`).selectOption("failure_report");
  await page.getByTestId(`pipeline-schedule-${nightly}`).click();
  await page.getByTestId(`pipeline-schedule-kind-${nightly}`).selectOption("days");
  await page.getByTestId(`pipeline-schedule-days-${nightly}`).fill("20");
  await page.getByTestId(`pipeline-schedule-save-${nightly}`).click();
  await expect(page.getByTestId(`pipeline-schedule-error-${nightly}`)).toContainText("1 to 14");
  await page.getByTestId(`pipeline-schedule-kind-${nightly}`).selectOption("weekly");
  await page.getByTestId(`pipeline-schedule-day-${nightly}-mon`).uncheck();
  await page.getByTestId(`pipeline-schedule-day-${nightly}-mon`).check();
  await page.getByTestId(`pipeline-schedule-day-${nightly}-thu`).check();
  await page.getByTestId(`pipeline-schedule-time-${nightly}`).fill("09:00");
  await page.getByTestId(`pipeline-schedule-save-${nightly}`).click();
  await expect(page.getByTestId(`pipeline-schedule-${nightly}`)).toHaveText("Mon, Thu at 09:00", SNAPSHOT);
  expect(await schedules(page)).toEqual({ "CI-Main": "hours:4", Nightly: "weekly:mon,thu@09:00" });
  // Triage can now be set for both.
  await expect(page.getByTestId(`pipeline-triage-${ci}`)).toBeEnabled();
});

test("Failure report notifies no single run and never counts runs from before the switch", async ({ page }) => {
  await start(page);
  const ci = await watch(page, 1, "CI-Main", "failures");
  await setNow(page, 1, 9, 55);
  await page.getByTestId("pipelines-button").click();
  await expect(page.getByTestId(`pipeline-row-${ci}`)).toBeVisible(SNAPSHOT);
  await page.getByTestId(`pipeline-mode-${ci}`).selectOption("failure_report");
  await expect(page.getByTestId(`pipeline-mode-${ci}`)).toHaveValue("failure_report");
  await call(page, "finishPipelineRun", ci, { id: 1, number: "1", result: "failed", branch: "main", finished_at: await localIso(page, 1, 9, 45) });
  await finish(page, ci, 1, [{ id: 2, result: "failed" }, { id: 3, result: "failed" }, { id: 4, result: "succeeded" }, { id: 5, result: "failed", branch: "feature/x" }]);
  expect(await snapshotCount(page)).toBe(0);
  await expect(page.getByTestId(`pipeline-last-${ci}`)).toHaveText("Failed · #2100.5", SNAPSHOT);
  await setNow(page, 2, 9, 0);
  await call(page, "runDigestPass");
  const [digest] = await digests(page);
  expect([digest.failed, digest.total, digest.runs.map((r) => r.run_id)]).toEqual([2, 3, [3, 2]]);
});

test("AT-2: reports post at each pipeline's own slots, titled with their period, with counts, states, links and steps, once", async ({ page }) => {
  await start(page);
  await setNow(page, 1, 8, 0);
  const { ci, deploy } = await seedThree(page);
  // H: every 4 h from 08:00; D: every 2 days at 09:00 (entered day 1 08:00); Docs: daily, never failing.
  await call(page, "setPipelineReportSchedule", ci, "4h");
  await call(page, "setPipelineWatchMode", deploy, "failure_report", "2d@09:00");
  const run = async (id: number, result: string, d: number, h: number, m: number) =>
    call(page, "finishPipelineRun", deploy, { id, number: `2100.${id}`, result, branch: "main", finished_at: await localIso(page, d, h, m), step: `Step ${id}` });
  await run(41, "failed", 1, 8, 30);
  await run(42, "succeeded", 1, 8, 40);
  const posted: string[] = [];
  for (let hour = 8; hour <= 24 + 24 + 10; hour++) {
    const [d, h] = [1 + Math.floor(hour / 24), hour % 24];
    await setNow(page, d, h, 0);
    if (d === 2 && h === 10) await run(43, "failed", 2, 10, 0);
    for (const id of await call<string[]>(page, "runDigestPass")) {
      posted.push(`${(await digests(page)).find((x) => x.id === id)!.pipeline_name} day ${d} ${String(h).padStart(2, "0")}:00`);
    }
  }
  expect(posted).toEqual(["Deploy-PPE day 1 09:00", "CI-Main day 1 12:00", "Deploy-PPE day 3 09:00"]);
  const all = await digests(page);
  const ciReport = all.find((d) => d.pipeline_name === "CI-Main")!;
  const deployReport = all.filter((d) => d.pipeline_name === "Deploy-PPE").pop()!;
  expect([ciReport.period, deployReport.failed, deployReport.total, deployReport.state]).toEqual(["last 4 h", 1, 2, "passed_since"]);
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("3", SNAPSHOT);

  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId(`pipeline-digest-title-${ciReport.id}`)).toHaveText("Failure report — CI-Main · last 4 h");
  await expect(page.getByTestId(`pipeline-digest-counts-${ciReport.id}`)).toHaveText("5 of 12 failed");
  await expect(page.getByTestId(`pipeline-digest-state-${ciReport.id}`)).toHaveText("Still failing");
  await expect(page.getByTestId(`pipeline-digest-state-${deployReport.id}`)).toHaveText("Passed since");
  await expect(page.getByTestId(`pipeline-digest-last-${ciReport.id}`)).toContainText("Last failed: #2100.12");
  expect(ciReport.runs[0].url).toBe("https://dev.azure.com/skype/SCC/_build/results?buildId=12");
  await page.getByTestId(`pipeline-digest-expand-${ciReport.id}`).click();
  const rows = page.getByTestId(`pipeline-digest-runs-${ciReport.id}`).getByRole("listitem");
  await expect(rows).toHaveCount(5);
  for (const [i, id] of [12, 10, 8, 5, 3].entries()) {
    await expect(rows.nth(i)).toContainText(`#2100.${id} · main`);
    await expect(rows.nth(i)).toContainText(`Step ${id}`);
  }
});

test("AT-3a: a missed slot posts once at the next start, covering the gap, at most 7 days", async ({ page }) => {
  await start(page);
  await setNow(page, 1, 8, 0);
  const ci = await watch(page, 1, "CI-Main", "failure_report");
  await call(page, "setPipelineReportSchedule", ci, "4h");
  await finish(page, ci, 1, [{ id: 1, result: "failed" }]);
  await finish(page, ci, 2, [{ id: 2, result: "failed" }, { id: 3, result: "succeeded" }]);
  // Closed from day 1 08:00 for 30 hours.
  await setNow(page, 2, 14, 0);
  await call(page, "runDigestPass");
  let all = await digests(page);
  expect(all.map((d) => [d.failed, d.total, d.runs.map((r) => r.run_id), d.period])).toEqual([[2, 3, [2, 1], "last 30 h"]]);
  for (const [h, m] of [[14, 2], [17, 59]]) {
    await setNow(page, 2, h, m);
    await call(page, "runDigestPass");
  }
  expect(await digests(page)).toHaveLength(1);
  // A 10-day gap: only the last 7 days count.
  await finish(page, ci, 3, [{ id: 5, result: "failed" }]);
  await finish(page, ci, 10, [{ id: 6, result: "failed" }]);
  await setNow(page, 12, 14, 0);
  await call(page, "runDigestPass");
  all = await digests(page);
  expect([all[0].runs.map((r) => r.run_id), all[0].period]).toEqual([[6], "last 7 days"]);
});

test("only Failure report fetches steps, one per failed run, 20 a day, retrying an error", async ({ page }) => {
  await start(page);
  const daily = await watch(page, 1, "CI-Main", "failure_report");
  const failures = await watch(page, 2, "Failures", "failures");
  const both = await watch(page, 3, "Both", "both");
  await finish(page, failures, 1, [{ id: 101, result: "failed" }]);
  await finish(page, both, 1, [{ id: 201, result: "failed" }]);
  await call(page, "failNextTimeline", 3);
  await finish(page, daily, 1, Array.from({ length: 25 }, (_, i) => ({ id: i + 1, result: "failed" })));
  const requests = await call<number[]>(page, "timelineRequests");
  expect(requests).toHaveLength(20);
  expect(requests.every((id) => id <= 25)).toBe(true);
  await call(page, "fetchDigestSteps");
  await call(page, "fetchDigestSteps");
  expect(await call<number[]>(page, "timelineRequests")).toHaveLength(21);
  await setNow(page, 2, 9, 0);
  await call(page, "runDigestPass");
  const [digest] = await digests(page);
  expect(digest.runs.find((r) => r.run_id === 3)!.step).toBe("Step 3");
  expect(digest.runs.filter((r) => r.step_state === "not_fetched").map((r) => r.run_id).sort((a, b) => a - b)).toEqual([21, 22, 23, 24, 25]);
  await page.getByTestId("pr-inbox-button").click();
  await page.getByTestId(`pipeline-digest-expand-${digest.id}`).click();
  await expect(page.getByTestId(`pipeline-digest-run-${digest.id}-25`)).toContainText("step not fetched");
});

test("a pipeline row keeps its name readable next to all its controls", async ({ page }) => {
  await start(page, [{ name: "media_components", git_remote: MC_REMOTE }]);
  const id = await watch(page, 9, "agency_pipeline_watchdog_with_a_long_name", "failure_report", MC);
  await page.getByTestId("pipelines-button").click();
  await expect(page.getByTestId(`pipeline-row-${id}`)).toBeVisible(SNAPSHOT);
  const name = (await page.getByTestId(`pipeline-name-${id}`).boundingBox())!;
  expect(name.width).toBeGreaterThanOrEqual(220);
  const link = (await page.getByTestId(`pipeline-open-${id}`).boundingBox())!;
  expect(link.height).toBeLessThan(60);
  for (const control of ["mode", "schedule", "branches", "triage", "triage-now", "remove"]) {
    await expect(page.getByTestId(`pipeline-${control}-${id}`)).toBeVisible();
  }
});
