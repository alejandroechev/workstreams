/**
 * ADO pipeline watch threads (monitors as pipelines, Phase 4; ADR 038's
 * notifications), in the browser build: the in-memory backend plays Azure
 * DevOps and the native poller (`pollPipelines`). The Pipelines dialog is
 * gone (AT-12): a pipeline is watched by a thread made in the Start dialog,
 * which takes a poll's failures as one batch (AT-1, AT-9), and a thread with
 * triage off keeps them in the Inbox's Pipelines section, as before.
 */
import { test, expect, type Page } from "@playwright/test";
import type { MemoryBackend } from "../../src/backend/memory-backend";

const X = "https://dev.azure.com/skype/SCC/_build?definitionId=33770";
const Y = "https://dev.azure.com/skype/SCC/_build?definitionId=33995";
const SNAPSHOT = { timeout: 12_000 };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: { get_setting: () => null, set_setting: () => null },
      __WS_DEMO_SEED__: { projects: [{ name: "ADO repo", directory: "/demo/ado", git_remote: "https://dev.azure.com/skype/SCC/_git/watchdog" }] },
    });
    const w = window as unknown as { __WS_BACKEND__?: { pipelines(): { delayMs: number } } };
    const fast = () => (w.__WS_BACKEND__ ? (w.__WS_BACKEND__.pipelines().delayMs = 5) : setTimeout(fast, 20));
    fast();
  });
  await page.goto("/");
  await call(page, "seedPipelineDefinition", { organization: "skype", project: "SCC", definition_id: 33770, name: "agency_pipeline_watchdog", default_branch: "main",
    repository: { id: "g", kind: "azure", organization: "skype", project: "SCC", name: "watchdog" } });
  await call(page, "seedPipelineDefinition", { organization: "skype", project: "SCC", definition_id: 33995, name: "Agency NgcServer Update", default_branch: "master" });
});

const call = <T = unknown>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => {
    const b = (window as unknown as { __WS_BACKEND__: MemoryBackend }).__WS_BACKEND__ as unknown as Record<string, (...a: unknown[]) => unknown>;
    return b[fn](...args);
  }, { fn, args }) as Promise<T>;
const runsOf = (page: Page, ws: string) =>
  page.evaluate((id) => (window as unknown as { __WS_BACKEND__: MemoryBackend }).__WS_BACKEND__.pipelines().runs(id), ws);
const failed = (pipeline: string, id: number, at: string, branch = "main") =>
  ({ pipeline, run: { id, number: String(id), result: "failed", branch, trigger: "Scheduled", finished_at: at } });

test("AT-12/AT-1/AT-9: no Pipelines dialog; a thread from the Start dialog takes a poll's failures as one batch, polled once per pipeline", async ({ page }) => {
  // AT-12: the dialog and its entry points are gone.
  await expect(page.getByTestId("pipelines-button")).toHaveCount(0);
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId("inbox-pipelines-open")).toHaveCount(0);
  await page.getByTestId("pr-inbox-close").click();

  // A thread for X, made like any pipeline in the Start dialog.
  await page.getByTestId("new-workstream-button").click();
  await page.getByTestId("start-work-mode-pipeline").click();
  await page.getByTestId("start-goal").fill("Watch the watchdog");
  await page.getByTestId("pipeline-template").selectOption("ado-pipeline-watch");
  await page.getByTestId("pipeline-input-pipeline").fill(X);
  await page.getByTestId("pipeline-input-triage").selectOption("off");
  await page.getByTestId("start-place").selectOption("folder");
  await page.getByTestId("start-submit").click();
  await expect(page.getByTestId("start-dialog")).toHaveCount(0);
  const x = (await call<Array<{ id: string; name: string }>>(page, "listWorkstreams")).find((w) => w.name === "Watch the watchdog")!.id;
  const y = await call<string>(page, "startAdoPipelineWatch", Y, { triage: "off" });
  await call(page, "pollPipelines");
  const before = await call<number>(page, "adoRequestCount");

  // One poll: two failures of X (and a success), nothing for Y.
  await call(page, "pollPipelines", [
    failed(X, 90001, "2100-01-01T07:06:00Z"),
    { pipeline: X, run: { id: 90002, number: "90002", result: "succeeded", branch: "main", finished_at: "2100-01-01T08:00:00Z" } },
    failed(X, 90003, "2100-01-01T19:08:00Z"),
  ]);
  expect(await call<number>(page, "adoRequestCount")).toBe(before + 2);
  await expect.poll(async () => (await runsOf(page, x)).length).toBe(1);
  const [run] = await runsOf(page, x);
  expect(run.config.batch?.map((e) => e.title)).toEqual(["Run 90001 failed on main", "Run 90003 failed on main"]);
  expect(await runsOf(page, y)).toEqual([]);

  // Triage off: the Inbox lists them under their pipeline, with its repo; opening one reads it.
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("2", SNAPSHOT);
  await page.getByTestId("pr-inbox-button").click();
  await page.getByTestId("inbox-kind-pipelines").click();
  const runs = page.locator('[data-testid^="pipeline-notification-"]');
  await expect(runs).toHaveCount(2);
  await expect(runs.nth(0)).toContainText("#90003");
  await expect(page.locator('[data-testid^="pipeline-group-repo-"]')).toContainText("ADO repo");
  await expect(page.getByText("Triage now")).toHaveCount(0);
  await page.evaluate(() => { (window as unknown as { __WS_INVOKE_LOG__: unknown[] }).__WS_INVOKE_LOG__ = []; });
  await runs.nth(0).locator('[data-testid^="pipeline-open-"]').click();
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("1", SNAPSHOT);
  const opened = await page.evaluate(() => (window as unknown as { __WS_INVOKE_LOG__: Array<{ cmd: string; args: { url?: string } }> })
    .__WS_INVOKE_LOG__.filter((e) => e.cmd === "open_url").map((e) => e.args.url));
  expect(opened).toEqual(["https://dev.azure.com/skype/SCC/_build/results?buildId=90003"]);
});

test("only the default branch's failures reach a thread until its branches are all, and older runs never replay", async ({ page }) => {
  const ws = await call<string>(page, "startAdoPipelineWatch", X, { triage: "off" });
  await call(page, "pollPipelines", [failed(X, 1, "2000-01-01T00:00:00Z")]);
  await page.waitForTimeout(20);
  const seen = await page.evaluate(() => new Date().toISOString());
  await call(page, "pollPipelines", [failed(X, 2, seen, "users/ana/experiment"), failed(X, 3, seen)]);
  await expect.poll(async () => (await runsOf(page, ws)).length).toBe(1);
  expect((await runsOf(page, ws))[0].config.batch?.map((e) => e.title)).toEqual(["Run 3 failed on main"]);
  // All branches, from now on: the feature-branch run seen before doesn't replay.
  await page.evaluate(async (id) => {
    const p = (window as unknown as { __WS_BACKEND__: MemoryBackend }).__WS_BACKEND__.pipelines();
    const settings = (await p.settings(id))!;
    await p.setSettings(id, { ...settings.config, inputs: { ...settings.config.inputs, branches: "all" } });
  }, ws);
  await call(page, "pollPipelines", [failed(X, 2, seen, "users/ana/experiment"), failed(X, 4, "2999-01-01T00:00:00Z", "users/ana/experiment")]);
  await expect.poll(async () => (await call<{ pipeline_items: Array<{ run_id: number }> }>(page, "getPrInbox")).pipeline_items.map((i) => i.run_id)).toEqual([4, 3]);
});

test("a failed check shows on its pipeline in the Inbox", async ({ page }) => {
  await call(page, "startAdoPipelineWatch", X, { triage: "off" });
  await call(page, "pollPipelines");
  await call(page, "setPipelineAuthError", true);
  await call(page, "pollPipelines");
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.locator('[data-testid^="pipeline-check-error-"]')).toContainText("agency_pipeline_watchdog: Azure CLI authentication failed", SNAPSHOT);
});
