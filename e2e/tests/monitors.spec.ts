/**
 * Monitors as topics and threads (ADR 067): AT-1..AT-6 of
 * files/features/monitors-as-pipelines/acceptance.md at the engine and UI
 * level, in the real app over the in-memory backend. Events come through
 * `MemoryPipelines.deliverEvent` (the router the native sources call);
 * triage turns run on its scripted fake Copilot. The sources have their own
 * specs: sync-monitor (AT-7), pr-inbox (AT-8, AT-12, AT-14), pipeline-inbox
 * and pipeline-digest (AT-1, AT-9, AT-13) and pipeline-triage (AT-10); AT-11
 * is monitor_migration.rs.
 */
import { test, expect, type Page } from "@playwright/test";
import { start, trackPageErrors } from "./pair-pilot-harness";

trackPageErrors();

type Json = Record<string, unknown>;
const pipes = <T = unknown>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => {
    const p = (window as unknown as { __WS_BACKEND__: { pipelines(): Record<string, (...a: unknown[]) => unknown> } }).__WS_BACKEND__.pipelines();
    return p[fn](...args) as Promise<unknown>;
  }, { fn, args }) as Promise<T>;
const setPipes = (page: Page, fields: Json) =>
  page.evaluate((f) => Object.assign((window as unknown as { __WS_BACKEND__: { pipelines(): object } }).__WS_BACKEND__.pipelines(), f), fields);
const backend = <T = unknown>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => ((window as unknown as { __WS_BACKEND__: Record<string, (...a: unknown[]) => unknown> }).__WS_BACKEND__[fn])(...args) as Promise<unknown>, { fn, args }) as Promise<T>;
const workstreams = (page: Page) => backend<Array<{ id: string; name: string; mode?: string; topic_id: string }>>(page, "listWorkstreams");
const wsNamed = async (page: Page, name: string) => (await workstreams(page)).find((w) => w.name === name)!;
const tiles = (page: Page, wsId: string) => backend<Array<{ id: string; tile_type: string; config_json: string }>>(page, "listTiles", wsId);
const runs = (page: Page, wsId: string) => pipes<Array<{ id: string; status: string; trigger: string; config: { batch?: Array<{ title: string }> } }>>(page, "runs", wsId);
const spawnLog = (page: Page, runId?: string) => pipes<Array<{ runId: string; prompt: string }>>(page, "spawnLog", runId);
const inbox = async (page: Page, wsId: string) =>
  (await backend<{ agent_messages: Array<{ workstream_id: string; level: string; body: string }> }>(page, "getPrInbox")).agent_messages.filter((m) => m.workstream_id === wsId);
const triages = async (page: Page, wsId: string) =>
  (await backend<{ pipeline_triages: Array<{ thread_id: string | null; status: string; summary: string | null }> }>(page, "getPrInbox")).pipeline_triages.filter((t) => t.thread_id === wsId);
const phone = (page: Page, wsId: string) =>
  page.evaluate((id) => {
    const b = (window as unknown as { __WS_BACKEND__: { companionSessions: Map<string, { messages: Array<{ text: string }> }> } }).__WS_BACKEND__;
    return (b.companionSessions.get(`pipeline:${id}`)?.messages ?? []).map((m) => m.text);
  }, wsId);
const topicName = async (page: Page, wsId: string) => {
  const ws = (await workstreams(page)).find((w) => w.id === wsId)!;
  const topics = await page.evaluate(() => (window as unknown as { __WS_BACKEND__: { topics(): { list(): Promise<Array<{ id: string; name: string }>> } } }).__WS_BACKEND__.topics().list());
  return topics.find((t) => t.id === ws.topic_id)?.name;
};

const LINK_X = "https://dev.azure.com/contoso/app/_build?definitionId=11";
const LINK_Y = "https://dev.azure.com/contoso/app/_build?definitionId=22";
const failed = (definition: string, n: number, at?: number) => ({
  source: "ado_run_failed", subject: definition, dedupKey: `${definition}:${n}`, title: `Run ${n} failed on main`,
  payload: { detail: "Branch: main\nFailing step: Build", url: `https://dev.azure.com/contoso/app/_build/results?buildId=${n}` }, at: at ?? Date.now(),
});

async function openStart(page: Page) {
  await page.getByTestId("new-workstream-button").click();
  await expect(page.getByTestId("start-dialog")).toBeVisible();
}

/** Starts a monitor thread from the Start dialog's Pipeline mode. */
async function startMonitor(page: Page, goal: string, template: string, fill: (page: Page) => Promise<void>) {
  await openStart(page);
  await page.getByTestId("start-work-mode-pipeline").click();
  await page.getByTestId("start-goal").fill(goal);
  await page.getByTestId("pipeline-template").selectOption(template);
  await fill(page);
  await page.getByTestId("start-place").selectOption("folder");
  await expect(page.getByTestId("start-submit")).toBeEnabled();
  await page.getByTestId("start-submit").click();
  await expect(page.getByTestId("start-dialog")).toHaveCount(0);
  return wsNamed(page, goal);
}

const watch = (page: Page, goal: string, link: string) => startMonitor(page, goal, "ado-pipeline-watch", async (p) => p.getByTestId("pipeline-input-pipeline").fill(link));

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __WS_BACKEND__?: { pipelines(): { delayMs: number } } };
    const set = () => (w.__WS_BACKEND__ ? (w.__WS_BACKEND__.pipelines().delayMs = 5) : setTimeout(set, 20));
    set();
  });
});

test("AT-6: the monitor templates are offered with their inputs, and each thread lands in its source's topic", async ({ page }) => {
  await start(page, { projects: true });
  await openStart(page);
  await page.getByTestId("start-work-mode-pipeline").click();
  const options = await page.getByTestId("pipeline-template").locator("option").allTextContents();
  expect(options).toEqual(expect.arrayContaining(["ADO pipeline watch · ado-pipeline-watch (built-in)", "PR reviews · pr-reviews (built-in)", "Sync server · sync-server (built-in)"]));
  await page.getByTestId("pipeline-template").selectOption("ado-pipeline-watch");
  await expect(page.getByTestId("pipeline-input-pipeline")).toBeVisible();
  await expect(page.getByTestId("pipeline-input-branches")).toHaveValue("default");
  await expect(page.getByTestId("start-template-topic")).toHaveText("ADO pipelines");
  await expect(page.getByTestId("pipeline-when-event")).toBeChecked();
  await page.getByTestId("pipeline-template").selectOption("pr-reviews");
  await expect(page.getByTestId("pipeline-input-repository")).toBeVisible();
  await page.getByTestId("pipeline-template").selectOption("sync-server");
  await expect(page.getByTestId("pipeline-input-key")).toHaveAttribute("type", "password");
  await page.getByTestId("start-cancel").click();

  const x = await watch(page, "Watch the app build", LINK_X);
  const y = await watch(page, "Watch the app release", LINK_Y);
  const prs = await startMonitor(page, "App PRs", "pr-reviews", async (p) => { await p.getByTestId("pipeline-input-repository").selectOption({ label: "Demo" }); });
  const sync = await startMonitor(page, "Sync server", "sync-server", async (p) => p.getByTestId("pipeline-input-key").fill("secret-key"));
  for (const ws of [x, y, prs, sync]) expect(ws.mode).toBe("pipeline");
  expect([await topicName(page, x.id), await topicName(page, y.id), await topicName(page, prs.id), await topicName(page, sync.id)])
    .toEqual(["ADO pipelines", "ADO pipelines", "PR reviews", "Sync server"]);
  expect(x.topic_id).toBe(y.topic_id);
  for (const name of ["ADO pipelines", "PR reviews", "Sync server"]) await expect(page.locator(`[data-topic-name="${name}"]`).first()).toBeVisible();
  expect((await pipes<{ config: { trigger: Json } }>(page, "settings", x.id)).config.trigger).toEqual({ source: "ado_run_failed", subject: "contoso/app/11" });
  // Nothing ran: they wait for events.
  expect(await runs(page, x.id)).toEqual([]);
  // The thread's settings show the trigger and today's triage limits.
  await page.getByTestId("workstream-item").filter({ hasText: "Watch the app build" }).click();
  await expect(page.getByTestId("pipeline-schedule").filter({ visible: true })).toContainText("On a failed Azure DevOps pipeline run about contoso/app/11");
  await page.locator('[data-testid="pipeline-settings"]:visible').click();
  await expect(page.getByTestId("pipeline-config-cap")).toHaveValue("10");
  await expect(page.getByTestId("pipeline-config-timeout")).toHaveValue("60");
  await expect(page.getByTestId("pipeline-config-keep")).toHaveValue("10");
  await expect(page.getByTestId("pipeline-config-limits")).toContainText("One run at a time");
});

test("AT-1: an event runs the thread that watches it, and only that one, with the failure as its input", async ({ page }) => {
  await start(page);
  const x = await watch(page, "Watch X", LINK_X);
  const y = await watch(page, "Watch Y", LINK_Y);
  await pipes(page, "setScript", [{ outcome: "ok", text: "NO_ISSUE: flaky agent" }]);
  const delivery = await pipes<{ queued: string[]; started: string[] }>(page, "deliverEvent", failed(LINK_X, 7));
  expect(delivery.queued).toEqual([x.id]);
  await expect.poll(async () => (await runs(page, x.id)).map((r) => r.status)).toEqual(["done"]);
  expect(await runs(page, y.id)).toEqual([]);
  const [turn] = await spawnLog(page, delivery.started[0]);
  expect(turn.prompt).toContain("1. Run 7 failed on main\n   Branch: main");
  await page.getByTestId("workstream-item").filter({ hasText: "Watch X" }).click();
  await expect(page.locator('[data-testid="pipeline-events"]:visible')).toContainText("Run 7 failed on main");
});

test("AT-2: a burst during a run is one batch; events in another mode wait and run once back; a due schedule is skipped", async ({ page }) => {
  await start(page);
  const x = await watch(page, "Watch X", LINK_X);
  await pipes(page, "setScript", [{ outcome: "hold" }]);
  const first = (await pipes<{ started: string[] }>(page, "deliverEvent", failed(LINK_X, 1))).started[0];
  await expect.poll(async () => (await spawnLog(page, first)).length).toBe(1);
  for (const n of [2, 3, 4]) expect((await pipes<{ started: string[] }>(page, "deliverEvent", failed(LINK_X, n))).started).toEqual([]);
  await pipes(page, "setScript", [{ outcome: "ok", text: "NO_ISSUE: same flake" }]);
  await pipes(page, "release", first);
  await expect.poll(async () => (await runs(page, x.id)).map((r) => r.status)).toEqual(["done", "done"]);
  expect((await runs(page, x.id))[0].config.batch?.map((e) => e.title)).toEqual(["Run 2 failed on main", "Run 3 failed on main", "Run 4 failed on main"]);

  const tile = (await tiles(page, x.id))[0];
  await backend(page, "setWorkstreamMode", x.id, tile.id, "conversation", tile.config_json);
  await pipes(page, "setSchedule", x.id, { kind: "interval", minutes: 5 });
  for (const n of [5, 6]) expect((await pipes<{ started: string[] }>(page, "deliverEvent", failed(LINK_X, n))).started).toEqual([]);
  const now = Date.now();
  await pipes(page, "tick", now + 6 * 60 * 1000, now);
  expect((await pipes<{ lastResult: string; lastError: string }>(page, "settings", x.id))).toMatchObject({ lastResult: "skipped", lastError: "Skipped: the workstream was in another mode." });
  expect(await runs(page, x.id)).toHaveLength(2);
  await pipes(page, "setSchedule", x.id, null);
  const back = (await tiles(page, x.id))[0];
  await backend(page, "setWorkstreamMode", x.id, back.id, "pipeline", back.config_json);
  await expect.poll(async () => (await runs(page, x.id)).length).toBe(3);
  expect((await runs(page, x.id))[0].config.batch?.map((e) => e.title)).toEqual(["Run 5 failed on main", "Run 6 failed on main"]);
});

test("AT-3: NO_ISSUE ends quietly; ISSUE posts one Inbox triage entry and one phone message", async ({ page }) => {
  await start(page);
  const x = await watch(page, "Watch X", LINK_X);
  await pipes(page, "setScript", [{ outcome: "ok", times: 1, text: "NO_ISSUE: flaky network" }, { outcome: "ok", text: "ISSUE: the build script broke" }]);
  await pipes(page, "deliverEvent", failed(LINK_X, 1));
  await expect.poll(async () => (await runs(page, x.id)).map((r) => r.status)).toEqual(["done"]);
  expect(await triages(page, x.id)).toEqual([]);
  expect(await phone(page, x.id)).toEqual([]);
  await pipes(page, "deliverEvent", failed(LINK_X, 2));
  await expect.poll(async () => (await runs(page, x.id)).map((r) => r.status)).toEqual(["done", "done"]);
  // ADO triage answers land as the Inbox's triage entries (Phase 4), not as agent messages.
  expect(await inbox(page, x.id)).toEqual([]);
  const items = await triages(page, x.id);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ status: "issue", summary: "the build script broke" });
  const texts = await phone(page, x.id);
  expect(texts).toHaveLength(1);
  expect(texts[0]).toContain("ISSUE: the build script broke");
});

test("AT-4: a Notify step posts the event without a Copilot process", async ({ page }) => {
  await start(page, { projects: true });
  const prs = await startMonitor(page, "App PRs", "pr-reviews", async (p) => { await p.getByTestId("pipeline-input-repository").selectOption({ label: "Demo" }); });
  const repo = (await backend<Array<{ id: string; name: string }>>(page, "listProjects")).find((p) => p.name === "Demo")!.id;
  // PR threads notify as before (the Inbox only) until the phone is turned on.
  expect((await pipes<{ config: { phone: string } }>(page, "settings", prs.id)).config.phone).toBe("none");
  await pipes(page, "setSettings", prs.id, { ...(await pipes<{ config: Json }>(page, "settings", prs.id)).config, phone: "every" });
  // The PR poller's event: the Inbox's Pull requests section keeps the entry,
  // and the thread's Notify step tells the phone.
  await backend(page, "recordPrInboxEvent", {
    id: "c1", project_id: repo, repo_name: "Demo", pr_id: 9, kind: "comment", title: "Fix the README", author: "Me",
    summary: "Ana commented: One nit on the README.", url: "https://dev.azure.com/o/p/_git/demo/pullrequest/9", is_read: false,
    discovered_at: new Date().toISOString(), subject: "Ana", outcome: "",
  });
  await expect.poll(async () => (await runs(page, prs.id)).map((r) => r.status)).toEqual(["done"]);
  expect(await spawnLog(page, (await runs(page, prs.id))[0].id)).toEqual([]);
  const items = (await backend<{ items: Array<{ id: string }> }>(page, "getPrInbox")).items;
  expect(items.map((i) => i.id)).toEqual(["c1"]);
  expect(await inbox(page, prs.id)).toEqual([]);
  const texts = await phone(page, prs.id);
  expect(texts).toHaveLength(1);
  expect(texts[0]).toContain("1. PR #9 Fix the README\n   Ana commented: One nit on the README.");
});

test("AT-5: a thread's 24-hour cap skips the third event with the reason, and a hung step stops at the timeout", async ({ page }) => {
  await start(page);
  const x = await watch(page, "Watch X", LINK_X);
  await page.locator('[data-testid="pipeline-settings"]:visible').click();
  await page.getByTestId("pipeline-config-cap").fill("2");
  await page.getByTestId("pipeline-config-timeout").fill("1");
  await page.getByTestId("pipeline-settings-save").click();
  await expect.poll(async () => (await pipes<{ config: { limits?: Json } }>(page, "settings", x.id)).config.limits).toEqual({ cap24h: 2, timeoutMinutes: 1, keepRuns: 10 });
  await pipes(page, "setScript", [{ outcome: "ok", text: "NO_ISSUE: fine" }]);
  const hour = 60 * 60 * 1000;
  const t0 = Date.now();
  for (const n of [1, 2]) {
    await pipes(page, "deliverEvent", failed(LINK_X, n, t0 + n * hour));
    await expect.poll(async () => (await runs(page, x.id)).filter((r) => r.status === "done").length).toBe(n);
  }
  const third = await pipes<{ started: string[]; skipped: string[] }>(page, "deliverEvent", failed(LINK_X, 3, t0 + 3 * hour));
  expect(third).toMatchObject({ started: [], skipped: [x.id] });
  expect(await runs(page, x.id)).toHaveLength(2);
  const skipped = page.locator('[data-testid="pipeline-events"]:visible [data-status="skipped"]');
  await expect(skipped).toHaveCount(1);
  await expect(skipped).toContainText("cap of 2 event-triggered runs in 24 hours");

  const hung = await watch(page, "Watch Y", LINK_Y);
  await pipes(page, "setSettings", hung.id, { ...(await pipes<{ config: Json }>(page, "settings", hung.id)).config, limits: { cap24h: 10, timeoutMinutes: 1, keepRuns: 10 } });
  await setPipes(page, { minuteMs: 50 });
  await pipes(page, "setScript", [{ outcome: "hang" }]);
  const run = (await pipes<{ started: string[] }>(page, "deliverEvent", failed(LINK_Y, 1))).started[0];
  await expect.poll(async () => (await runs(page, hung.id))[0]?.status).toBe("failed");
  expect((await pipes<Array<{ runId: string }>>(page, "killLog")).map((k) => k.runId)).toContain(run);
  await page.getByTestId("workstream-item").filter({ hasText: "Watch Y" }).click();
  await expect(page.locator('[data-testid="pipeline-gate"]:visible')).toContainText(/its thread's timeout/);
});

test("changing a paused thread's pipeline keeps its settings and pause, and skips what waited from the old one", async ({ page }) => {
  await start(page);
  const x = await watch(page, "Watch X", LINK_X);
  await page.locator('[data-testid="pipeline-settings"]:visible').click();
  await page.getByTestId("pipeline-config-cap").fill("3");
  await page.getByTestId("pipeline-settings-save").click();
  await expect(page.getByTestId("pipeline-settings-panel")).toHaveCount(0);
  await pipes(page, "setScript", [{ outcome: "hold", times: 1 }]);
  const first = (await pipes<{ started: string[] }>(page, "deliverEvent", failed(LINK_X, 1))).started[0];
  await expect.poll(async () => (await spawnLog(page, first)).length).toBe(1);
  await pipes(page, "deliverEvent", failed(LINK_X, 2));
  await page.locator('[data-testid="pipeline-pause-schedule"]:visible').click();
  await expect(page.locator('[data-testid="pipeline-pause-schedule"]:visible')).toContainText("Resume events");
  await pipes(page, "release", first);
  await expect(page.locator('[data-testid="pipeline-edit"]:visible')).toBeEnabled();
  await page.locator('[data-testid="pipeline-edit"]:visible').click();
  await page.locator('[data-testid="pipeline-input-pipeline"]:visible').fill(LINK_Y);
  await page.locator('[data-testid="pipeline-setup-save"]:visible').click();
  await expect(page.locator('[data-testid="pipeline-schedule"]:visible')).toContainText("about contoso/app/22 · paused");
  const skipped = page.locator('[data-testid="pipeline-events"]:visible [data-status="skipped"]');
  await expect(skipped).toHaveCount(1);
  await expect(skipped).toContainText("this thread now watches contoso/app/22, and this was about contoso/app/11");
  await page.locator('[data-testid="pipeline-settings"]:visible').click();
  await expect(page.getByTestId("pipeline-config-cap")).toHaveValue("3");
  await page.locator('[data-testid="pipeline-pause-schedule"]:visible').click();
  expect(await pipes(page, "restart")).toEqual([]);
  expect(await runs(page, x.id)).toHaveLength(1);
});

test("settings that leave no step to run are refused, with what would change that", async ({ page }) => {
  await start(page);
  const x = await watch(page, "Watch X", LINK_X);
  await page.locator('[data-testid="pipeline-settings"]:visible').click();
  await page.getByTestId("pipeline-config-on-triage").uncheck();
  const why = "No step would run with these settings: turn on “Triage”, or set “Triage” to “Off: just tell me”.";
  await expect(page.getByTestId("pipeline-config-no-step")).toHaveText(why);
  await page.getByTestId("pipeline-settings-save").click();
  await expect(page.getByTestId("pipeline-settings-panel")).toBeVisible();
  expect((await pipes<{ config: { skip: Json } }>(page, "settings", x.id)).config.skip).toEqual({});
  await page.getByTestId("pipeline-config-on-triage").check();
  await expect(page.getByTestId("pipeline-config-no-step")).toHaveCount(0);
  await page.getByTestId("pipeline-settings-save").click();
  await expect(page.getByTestId("pipeline-settings-panel")).toHaveCount(0);
});

test("a pipeline that runs on its own is listed under Automatic, loaded or not, and works closed", async ({ page }) => {
  await start(page);
  const x = await watch(page, "Watch X", LINK_X);
  const row = page.locator(`[data-testid="workstream-item"][data-workstream-id="${x.id}"]`);
  await expect(page.getByTestId(`ws-mode-${x.id}`)).toHaveAttribute("data-automatic", "event");

  // Closing it says it goes on.
  await row.hover();
  await page.getByTestId(`ws-actions-${x.id}`).click();
  await page.getByText("Close (its pipeline keeps running)").click();
  await page.getByTestId("ws-view-loaded").click();
  await expect(row).toHaveCount(0);
  await page.getByTestId("ws-view-automatic").click();
  await expect(row).toBeVisible();

  // An event while it's closed: its dot pulses in its own colour, then stops.
  await pipes(page, "setScript", [{ outcome: "hold" }]);
  await pipes(page, "deliverEvent", failed("contoso/app/11", 77));
  await expect(row.getByTestId("ws-indicator-pipeline")).toBeVisible();
  const run = (await runs(page, x.id))[0];
  await pipes(page, "stop", run.id);
  await expect(row.getByTestId("ws-indicator-pipeline")).toHaveCount(0);

  await pipes(page, "pauseSchedule", x.id, true);
  await expect(page.getByTestId(`ws-automation-paused-${x.id}`)).toBeVisible();
  await expect(row).toBeVisible();
});
