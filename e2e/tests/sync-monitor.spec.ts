/**
 * Sync server monitoring (ADR 040) as the Sync server thread (monitors as
 * pipelines, Phase 2): the in-memory backend plays the sync server, and the
 * page clock steps through the two-minute checks. The monitor posts through
 * the thread's Notify step and is configured in the thread's settings.
 * Covers AT-7 and the sync parts of AT-12 of
 * files/features/monitors-as-pipelines/acceptance.md.
 */
import { test, expect, type Page } from "@playwright/test";
import type { MemoryBackend } from "../../src/backend/memory-backend";
import type { SyncEvent, SyncVitals } from "../../src/domain/sync-monitor";
import { cpu, vitals } from "../../src/sync-monitor/__tests__/fixtures";

type W = { __WS_BACKEND__: MemoryBackend };
const TWO_MIN = 2 * 60_000;

async function open(page: Page) {
  await page.clock.install({ time: new Date("2026-10-30T12:00:00Z") });
  await page.addInitScript(() => {
    Object.assign(window, { __WS_INVOKE_HANDLERS__: { get_setting: () => null, set_setting: () => null } });
  });
  await page.goto("/");
  await expect(page.getByTestId("sync-status-button")).toBeVisible();
}

/** The app with a sync server and its Sync server thread (key `key`). */
async function start(page: Page, server: { monitorKey?: string; vitals?: SyncVitals; key?: string } = {}) {
  await open(page);
  // Seed only once the app is up: its mount-time checks must find no server.
  await page.evaluate(async (s) => {
    const b = (window as unknown as W).__WS_BACKEND__;
    b.seedSyncServer({ url: "https://sync.example", monitorKey: s.monitorKey ?? null, vitals: s.vitals ?? null });
    await b.topics().start({
      goal: "Watch the sync server", name: "Sync server", workMode: "pipeline", place: "folder",
      pipeline: { templateId: "sync-server", inputs: { key: s.key ?? "" }, when: "event" },
    });
  }, server);
  await check(page);
}

/** One two-minute step, and the check it triggers. */
async function check(page: Page, steps = 1) {
  for (let i = 0; i < steps; i++) {
    await page.clock.runFor(TWO_MIN);
    await page.waitForTimeout(50);
  }
}

const backend = <T,>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => {
    const b = (window as unknown as W).__WS_BACKEND__ as unknown as Record<string, (...a: unknown[]) => unknown>;
    return b[fn](...args);
  }, { fn, args }) as Promise<T>;

const dot = (page: Page) => page.getByTestId("sync-status-button");
const notified = (page: Page) => backend<SyncEvent[]>(page, "syncNotifications");
const threadId = async (page: Page) => (await backend<{ workstream_id: string | null }>(page, "syncMonitorState")).workstream_id!;
const notices = async (page: Page) => {
  const ws = await threadId(page);
  return (await backend<{ agent_messages: Array<{ workstream_id: string; body: string }> }>(page, "getPrInbox")).agent_messages
    .filter((m) => m.workstream_id === ws);
};

/** Opens the thread from the status dot, then its settings. */
async function openSettings(page: Page) {
  await dot(page).click();
  await expect(page.getByTestId("pipeline-template-name")).toHaveText("Sync server");
  await page.getByTestId("pipeline-settings").click();
}

test("AT-7: an outage posts one alert through the thread, the dot follows it, and recovery resolves it", async ({ page }) => {
  await start(page);
  await expect(dot(page)).toHaveAttribute("data-level", "ok");
  await backend(page, "setSyncHealth", "down");
  await check(page);
  expect(await notified(page)).toEqual([]);
  await expect(dot(page)).toHaveAttribute("data-level", "ok");
  await check(page);
  await expect(dot(page)).toHaveAttribute("data-level", "critical");
  expect((await notified(page)).map((e) => [e.kind, e.event])).toEqual([["unreachable", "started"]]);
  await check(page, 3);
  expect(await notified(page)).toHaveLength(1);
  await expect.poll(async () => (await notices(page)).length).toBe(1);
  expect((await notices(page))[0].body).toContain("docker compose ps");
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.locator("[data-testid^='agent-message-']").filter({ hasText: "Sync server" }).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await backend(page, "setSyncHealth", "ok");
  await check(page);
  await expect(dot(page)).toHaveAttribute("data-level", "ok");
  expect((await notified(page)).map((e) => e.event)).toEqual(["started", "resolved"]);
  await expect.poll(async () => (await notices(page)).length).toBe(2);
});

test("AT-7: a kind muted for 24 hours in the thread's settings posts nothing", async ({ page }) => {
  const big = { ...vitals(), docs: [{ docId: "zzz", appName: "Pagos+", sizeBytes: 3 * 2 ** 20, growthBytes24h: 0, modifiedAt: "" }] };
  await start(page, { monitorKey: "m", key: "m", vitals: vitals() });
  await openSettings(page);
  await page.getByTestId("pipeline-config-mute-doc_size").click();
  await expect(page.getByTestId("pipeline-config-muted-doc_size")).toBeVisible();
  await page.getByTestId("pipeline-settings-save").click();
  await expect(page.getByTestId("pipeline-settings-panel")).toHaveCount(0);
  await backend(page, "setSyncVitals", big);
  await check(page, 2);
  await expect(dot(page)).toHaveAttribute("data-level", "warning");
  expect(await notified(page)).toEqual([]);
  expect(await notices(page)).toEqual([]);
  // The mute is the thread's, not an app-wide panel's.
  const ws = await threadId(page);
  const settings = await page.evaluate((id) => (window as unknown as W).__WS_BACKEND__.pipelines().settings(id), ws);
  expect(Object.keys(settings!.config.mutes ?? {})).toEqual(["doc_size"]);
});

test("the thread's key reads the vitals and its thresholds decide; alerts name the app", async ({ page }) => {
  await start(page, { monitorKey: "m", key: "m", vitals: vitals() });
  await openSettings(page);
  await page.getByTestId("pipeline-config-threshold-cpuPercent").fill("90");
  await page.getByTestId("pipeline-settings-save").click();
  await expect(page.getByTestId("pipeline-settings-panel")).toHaveCount(0);
  await backend(page, "setSyncVitals", cpu(85));
  await check(page, 3);
  expect(await notified(page)).toEqual([]);
  await backend(page, "setSyncVitals", { ...cpu(95), docs: [{ docId: "2kBad", appName: "Workstreams companion", sizeBytes: 1.5e6, growthBytes24h: 1.4 * 2 ** 20, modifiedAt: "" }] });
  await check(page, 3);
  expect((await notified(page)).map((e) => e.kind).sort()).toEqual(["cpu", "doc_growth:2kBad"]);
  expect((await notified(page)).find((e) => e.kind === "doc_growth:2kBad")?.message).toContain("Workstreams companion");
});

test("AT-12: without a Sync server thread nothing is checked, the dot starts one, and the old panel is gone", async ({ page }) => {
  await open(page);
  await backend(page, "seedSyncServer", { url: "https://sync.example" });
  await check(page, 2);
  expect((await backend<{ checks: unknown[] }>(page, "syncMonitorState")).checks).toEqual([]);
  await expect(dot(page)).toHaveAttribute("data-level", "off");
  await expect(dot(page)).toHaveAttribute("title", /start a Sync server thread/);
  await dot(page).click();
  await expect(page.getByTestId("start-dialog")).toBeVisible();
  for (const id of ["sync-panel", "sync-key-input", "sync-thresholds-save", "sync-mute-cpu"]) await expect(page.getByTestId(id)).toHaveCount(0);
});
