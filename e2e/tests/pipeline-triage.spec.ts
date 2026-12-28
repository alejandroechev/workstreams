/**
 * Triage in the thread (monitors as pipelines, AT-10; replaces ADR 047's
 * headless triages), in the browser build with the fake Copilot: an ADO
 * pipeline watch thread with triage on triages each batch of failures in its
 * one session and its own worktree of the pipeline's repo (made at the first
 * triage, brought to the tip before each; with local changes the run says
 * so). NO_ISSUE leaves no trace; ISSUE posts one triage entry, whose Fix in a
 * new workstream starts a branch-off from the thread with the triage's answer
 * as its brief, in a worktree of its own, and whose Open thread opens it.
 * Worktree updates against real git are ado_monitor tests.
 */
import { test, expect, type Page } from "@playwright/test";
import type { MemoryBackend } from "../../src/backend/memory-backend";

const LINK = "https://dev.azure.com/skype/SCC/_build?definitionId=9";
const SNAPSHOT = { timeout: 12_000 };
type SpecWindow = { __WS_BACKEND__: MemoryBackend; __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: { get_setting: () => null, set_setting: () => null },
      __WS_DEMO_SEED__: { projects: [{ name: "App", directory: "/demo/app", git_remote: "https://dev.azure.com/skype/SCC/_git/app" }] },
    });
    const w = window as unknown as { __WS_BACKEND__?: { pipelines(): { delayMs: number } } };
    const fast = () => (w.__WS_BACKEND__ ? (w.__WS_BACKEND__.pipelines().delayMs = 5) : setTimeout(fast, 20));
    fast();
  });
  await page.goto("/");
});

const call = <T = unknown>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => {
    const b = (window as unknown as SpecWindow).__WS_BACKEND__ as unknown as Record<string, (...a: unknown[]) => unknown>;
    return b[fn](...args);
  }, { fn, args }) as Promise<T>;
const pipes = <T = unknown>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => {
    const p = (window as unknown as SpecWindow).__WS_BACKEND__.pipelines() as unknown as Record<string, (...a: unknown[]) => unknown>;
    return p[fn](...args);
  }, { fn, args }) as Promise<T>;
const runs = (page: Page, ws: string) => pipes<Array<{ status: string }>>(page, "runs", ws);
const workstreams = (page: Page) => call<Array<{ id: string; name: string; directory: string; workstream_type: string; worktree_branch: string | null; parent_id: string | null }>>(page, "listWorkstreams");
const fail = (page: Page, id: number) =>
  call(page, "finishPipelineRun", LINK, { id, number: String(id), result: "failed", branch: "main", trigger: "CI", finished_at: `2100-01-01T0${id}:00:00Z` });

test("AT-10: triages run in the thread's session and worktree; NO_ISSUE is silent; ISSUE offers Fix in a new workstream and Open thread", async ({ page }) => {
  const repo = (await call<Array<{ id: string; name: string }>>(page, "listProjects")).find((p) => p.name === "App")!;
  const thread = await call<string>(page, "startAdoPipelineWatch", LINK, { triage: "on" }, { name: "Nightly", projectId: repo.id });
  await call(page, "pollPipelines");
  await pipes(page, "setScript", [{ outcome: "ok", times: 1, text: "NO_ISSUE: a flaky agent" }, { outcome: "ok", text: "ISSUE: the build script broke in abc123; start at build.sh" }]);

  // NO_ISSUE: no Inbox entry, no message.
  await fail(page, 1);
  await expect.poll(async () => (await runs(page, thread)).map((r) => r.status)).toEqual(["done"]);
  const quiet = await call<{ pipeline_triages: unknown[]; agent_messages: unknown[]; pipeline_items: unknown[] }>(page, "getPrInbox");
  expect([quiet.pipeline_triages.length, quiet.agent_messages.length, quiet.pipeline_items.length]).toEqual([0, 0, 0]);

  // ISSUE, after the worktree fell behind: one entry.
  await call(page, "setAdoWorktreeState", thread, "behind");
  await fail(page, 2);
  await expect.poll(async () => (await runs(page, thread)).map((r) => r.status)).toEqual(["done", "done"]);
  const spawns = await pipes<Array<{ sessionId: string; cwd: string }>>(page, "spawnLog");
  expect(spawns).toHaveLength(2);
  expect(new Set(spawns.map((s) => s.sessionId)).size).toBe(1);
  expect(spawns.map((s) => s.cwd)).toEqual(["/demo/app-nightly", "/demo/app-nightly"]);
  expect(await call(page, "adoWorktreeRequests")).toEqual([{ workstreamId: thread, repo: "/demo/app", path: "/demo/app-nightly", branch: "monitor/nightly", base: "origin/main" }]);
  const entries = (await call<{ pipeline_triages: Array<{ id: string }> }>(page, "getPrInbox")).pipeline_triages;
  expect(entries).toHaveLength(1);
  const id = entries[0].id;

  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("1", SNAPSHOT);
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId(`pipeline-triage-title-${id}`)).toHaveText("Issue found — Nightly");
  await expect(page.getByTestId(`pipeline-triage-summary-${id}`)).toContainText("the build script broke");
  await expect(page.getByTestId(`pipeline-triage-fix-${id}`)).toHaveText("Fix in a new workstream");
  await expect(page.getByText("Open in new workstream")).toHaveCount(0);

  // Open thread: the pipeline's thread, where the triage ran.
  await page.getByTestId(`pipeline-triage-thread-${id}`).click();
  await expect(page.getByTestId("pr-inbox-panel")).toHaveCount(0);
  await expect(page.locator('[data-testid="workstream-item"][data-active="true"]')).toContainText("Nightly");

  // Fix in a new workstream: a branch-off from the thread, the answer as its brief, in a worktree of its own.
  await page.evaluate(() => { (window as unknown as SpecWindow).__WS_INVOKE_LOG__ = []; });
  await page.getByTestId("pr-inbox-button").click();
  await page.getByTestId(`pipeline-triage-fix-${id}`).click();
  await expect(page.getByTestId("pr-inbox-panel")).toHaveCount(0);
  await expect.poll(async () => (await workstreams(page)).some((w) => w.name === "Fix Nightly")).toBe(true);
  const fix = (await workstreams(page)).find((w) => w.name === "Fix Nightly")!;
  expect(fix).toMatchObject({ parent_id: thread, workstream_type: "worktree", worktree_branch: "alejandroe/fix-nightly" });
  expect(fix.directory).not.toBe("/demo/app-nightly");
  await expect.poll(async () => page.evaluate(() => ((window as unknown as SpecWindow).__WS_INVOKE_LOG__ ?? [])
    .filter((e) => e.cmd === "spawn_copilot_session").map((e) => String(e.args.initialPrompt ?? "")))).toEqual([
    expect.stringContaining("## Brief from the workstream you were started from\nThe triage of the Nightly pipeline found an issue:\n\nthe build script broke in abc123; start at build.sh"),
  ]);
  expect((await call<{ pipeline_triages: Array<{ is_read: boolean }> }>(page, "getPrInbox")).pipeline_triages[0].is_read).toBe(true);
});

test("AT-10: a worktree with local changes is used as it is, and the triage is told", async ({ page }) => {
  const repo = (await call<Array<{ id: string; name: string }>>(page, "listProjects")).find((p) => p.name === "App")!;
  const thread = await call<string>(page, "startAdoPipelineWatch", LINK, { triage: "on" }, { name: "Nightly", projectId: repo.id });
  await call(page, "pollPipelines");
  await pipes(page, "setScript", [{ outcome: "ok", text: "NO_ISSUE: fine" }]);
  await fail(page, 1);
  await expect.poll(async () => (await runs(page, thread)).length).toBe(1);
  await expect.poll(async () => (await runs(page, thread))[0].status).toBe("done");
  await call(page, "setAdoWorktreeState", thread, "dirty");
  await fail(page, 2);
  await expect.poll(async () => (await pipes<unknown[]>(page, "spawnLog")).length).toBe(2);
  const [, second] = await pipes<Array<{ prompt: string }>>(page, "spawnLog");
  expect(second.prompt).toMatch(/^\[Workstreams: This thread's worktree at \/demo\/app-nightly has local changes, so it wasn't brought to origin\/main's tip/);
  await page.getByTestId("workstream-item").filter({ hasText: "Nightly" }).click();
  await expect(page.locator('[data-testid="pipeline-log"]:visible, [data-testid^="pipeline-log"]:visible').first()).toContainText("has local changes", SNAPSHOT);
});
