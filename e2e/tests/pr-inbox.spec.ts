/**
 * The PR inbox (ADR 030/031/036) through PR reviews threads (monitors as
 * pipelines, Phase 3): the in-memory backend plays the PR poller
 * (`recordPrInboxEvent`, as `pr_inbox::publish`). Each repo is watched by
 * its PR reviews thread, whose settings hold its mutes; the Inbox keeps its
 * per-PR view. Covers AT-8, AT-12 and the UI half of AT-14 of
 * files/features/monitors-as-pipelines/acceptance.md.
 */
import { test, expect, type Page } from "@playwright/test";
import type { MemoryBackend } from "../../src/backend/memory-backend";
import type { PrInboxItem } from "../../src/domain/pr-inbox";

type W = { __WS_BACKEND__: MemoryBackend };

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: { get_setting: () => null, set_setting: () => null },
      __WS_DEMO_SEED__: { projects: [
        { name: "ADO repo", directory: "/demo/ado", git_remote: "https://dev.azure.com/o/p/_git/r" },
        { name: "Other repo", directory: "/demo/other", git_remote: "https://dev.azure.com/o/p/_git/other" },
        { name: "Local repo", directory: "/demo/local" },
      ] },
    });
  });
  await page.goto("/");
});

const backend = <T,>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => {
    const b = (window as unknown as W).__WS_BACKEND__ as unknown as Record<string, (...a: unknown[]) => unknown>;
    return b[fn](...args);
  }, { fn, args }) as Promise<T>;

const repoId = async (page: Page, name: string) =>
  (await backend<Array<{ id: string; name: string }>>(page, "listProjects")).find((p) => p.name === name)!.id;

/** The repo's PR reviews thread, made as the migration makes one. */
const watchRepo = async (page: Page, name: string) => backend<string>(page, "startPrReviewsThread", await repoId(page, name));

const event = (projectId: string, over: Partial<PrInboxItem>): PrInboxItem => ({
  id: "e", project_id: projectId, repo_name: "", pr_id: 42, kind: "comment", title: "Review the race fix", author: "Dev",
  summary: "Dev: this still races on retry", url: "https://dev.azure.com/o/p/_git/r/pullrequest/42", is_read: false,
  discovered_at: new Date().toISOString(), subject: "Dev", outcome: "", ...over,
});

const poll = (page: Page, item: PrInboxItem) => backend(page, "recordPrInboxEvent", item);

test("a repo's PR reviews thread: background arrival, read/unread, browser-open, its thread, and pausing it", async ({ page }) => {
  test.setTimeout(45_000);
  const repo = await repoId(page, "ADO repo");
  const thread = await watchRepo(page, "ADO repo");
  // Arrives while the inbox is closed.
  await poll(page, event(repo, { id: "review-42", kind: "assigned", summary: "Assigned to you as reviewer", discovered_at: new Date(Date.now() - 60_000).toISOString() }));
  await poll(page, event(repo, { id: "comment-42" }));
  // Two unread events on one PR are one thing to look at.
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("1", { timeout: 10_000 });
  await page.getByTestId("pr-inbox-button").click();
  const group = page.getByTestId(/^pr-group-.*-42$/);
  await expect(group).toHaveAttribute("data-unread", "true");
  const assigned = page.getByTestId("pr-notification-review-42");
  const comment = page.getByTestId("pr-notification-comment-42");
  await expect(comment).toContainText("Dev: this still races on retry");
  await expect(page.getByTestId("pr-inbox-filter-unread")).toHaveAttribute("aria-pressed", "true");
  await comment.getByRole("button", { name: "Mark read: Dev: this still races on retry" }).click();
  await expect(comment).toHaveCount(0);
  await expect(assigned).toHaveAttribute("data-read", "false");
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("1");
  await group.getByRole("button", { name: "Mark read", exact: true }).click();
  await expect(group).toHaveCount(0);
  await expect(page.getByTestId("pr-inbox-caught-up")).toHaveText("No unread notifications. 2 read hidden.");
  await page.getByTestId("pr-inbox-filter-all").click();
  await group.getByRole("button", { name: "Mark unread", exact: true }).click();
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("1");
  // The browser build's opener is a no-op; the unit test verifies the exact ADO URL.
  await group.getByRole("button", { name: "#42 Review the race fix" }).click();
  await expect(assigned).toHaveAttribute("data-read", "true");
  await expect(comment).toHaveAttribute("data-read", "true");
  // The repo is configured in its thread.
  await page.getByTestId(`pr-repo-thread-${repo}`).click();
  await expect(page.getByTestId("pr-inbox-panel")).toHaveCount(0);
  await expect(page.locator('[data-testid="pipeline-template-name"]:visible')).toHaveText("PR reviews");
  // Pausing the thread turns the repo's notifications off; its events stay.
  await page.evaluate((id) => (window as unknown as W).__WS_BACKEND__.pipelines().pauseSchedule(id, true), thread);
  await poll(page, event(repo, { id: "while-paused", summary: "Dev: paused" }));
  await page.getByTestId("pr-inbox-button").click();
  await page.getByTestId("pr-inbox-filter-all").click();
  await expect(assigned).toHaveAttribute("data-read", "true");
  await expect(page.getByTestId("pr-notification-while-paused")).toHaveCount(0);
  await expect(page.getByText("Notifications off")).toBeVisible({ timeout: 12_000 });
});

test("connection failures are visible in the inbox and sidebar, not an empty success", async ({ page }) => {
  await watchRepo(page, "ADO repo");
  await backend(page, "failPrPoll", await repoId(page, "ADO repo"), "ADO access denied. Run az login.");
  await expect(page.getByLabel("Inbox connection error")).toBeVisible({ timeout: 10_000 });
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByRole("alert")).toHaveText("ADO access denied. Run az login.");
});

test("Stop tracking mutes a gate outcome in the repo's thread, reads every event like it, and the thread lifts it", async ({ page }) => {
  const repo = await repoId(page, "ADO repo");
  const thread = await watchRepo(page, "ADO repo");
  const gate = (id: string, pr: number, outcome: string, summary: string) =>
    event(repo, { id, pr_id: pr, kind: "policy", title: `PR ${pr}`, summary, subject: "Comment requirements", outcome, url: `https://dev.azure.com/o/p/_git/r/pullrequest/${pr}` });
  await poll(page, gate("g1", 1, "approved", "Comment requirements passed"));
  await poll(page, gate("g2", 2, "approved", "Comment requirements passed"));
  await poll(page, gate("g3", 3, "rejected", "Comment requirements failed"));
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("3", { timeout: 10_000 });
  await page.getByTestId("pr-inbox-button").click();
  await page.getByTestId("pr-notification-g1")
    .getByRole("button", { name: 'Stop tracking: Build gate "Comment requirements" passed' }).click();
  await expect(page.getByTestId("pr-notification-g1")).toHaveCount(0);
  await expect(page.getByTestId("pr-notification-g2")).toHaveCount(0);
  await expect(page.getByTestId("pr-notification-g3")).toHaveAttribute("data-read", "false");
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("1");
  // No app-wide list of mutes: they are in the thread's settings.
  await expect(page.getByTestId("pr-inbox-muted-toggle")).toHaveCount(0);
  await poll(page, gate("g4", 4, "approved", "Comment requirements passed"));
  await expect(page.getByTestId("pr-notification-g4")).toHaveCount(0);
  await page.getByTestId(`pr-repo-thread-${repo}`).click();
  await page.locator('[data-testid="pipeline-settings"]:visible').click();
  const rule = "pipeline-config-mute-policy:Comment requirements:approved";
  await expect(page.getByTestId("pipeline-config-mutes")).toContainText('Build gate "Comment requirements" passed');
  await page.getByTestId(rule).click();
  await page.getByTestId("pipeline-settings-save").click();
  await expect(page.getByTestId("pipeline-settings-panel")).toHaveCount(0);
  await expect.poll(async () => (await page.evaluate((id) => (window as unknown as W).__WS_BACKEND__.pipelines().settings(id), thread))!.config.mutes).toEqual({});
  await poll(page, gate("g5", 5, "approved", "Comment requirements passed"));
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("2", { timeout: 10_000 });
});

test("AT-8: votes muted in repo A's thread; A notifies the comment, B the vote; the phone only once turned on; Mute all posts nothing; no Copilot process", async ({ page }) => {
  const a = await repoId(page, "ADO repo");
  const b = await repoId(page, "Other repo");
  const threadA = await watchRepo(page, "ADO repo");
  const threadB = await watchRepo(page, "Other repo");
  // Mute votes in A's thread's settings.
  await page.getByTestId("workstream-item").filter({ hasText: "ADO repo" }).first().click();
  await page.locator('[data-testid="pipeline-settings"]:visible').click();
  await page.getByTestId("pipeline-config-mute-vote").click();
  await expect(page.getByTestId("pipeline-config-muted-vote")).toHaveText("muted");
  await page.getByTestId("pipeline-settings-save").click();
  await expect(page.getByTestId("pipeline-settings-panel")).toHaveCount(0);

  const vote = (projectId: string, id: string) => event(projectId, { id, kind: "vote", summary: "Dev approved", outcome: "10" });
  await poll(page, vote(a, "a-vote"));
  await poll(page, event(a, { id: "a-comment" }));
  await poll(page, vote(b, "b-vote"));
  const items = async () => (await backend<{ items: Array<{ id: string }> }>(page, "getPrInbox")).items.map((i) => i.id).sort();
  expect(await items()).toEqual(["a-comment", "b-vote"]);
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("2", { timeout: 10_000 });
  // Each thread's Notify step ran, with no Copilot; as before, nothing went
  // to the phone (phone notices are off until turned on in a thread).
  const runs = (ws: string) => page.evaluate((id) => (window as unknown as W).__WS_BACKEND__.pipelines().runs(id), ws);
  await expect.poll(async () => (await runs(threadA)).map((r) => r.status)).toEqual(["done"]);
  await expect.poll(async () => (await runs(threadB)).map((r) => r.status)).toEqual(["done"]);
  const phone = (ws: string) => page.evaluate((id) => {
    const sessions = (window as unknown as { __WS_BACKEND__: { companionSessions: Map<string, { messages: Array<{ text: string }> }> } }).__WS_BACKEND__.companionSessions;
    return (sessions.get(`pipeline:${id}`)?.messages ?? []).map((m) => m.text);
  }, ws);
  expect(await phone(threadA)).toEqual([]);
  expect(await phone(threadB)).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as W).__WS_BACKEND__.pipelines().spawnLog())).toEqual([]);
  // Turned on in B's settings, B's next event reaches the phone.
  await page.getByTestId("workstream-item").filter({ hasText: "Other repo" }).first().click();
  await page.locator('[data-testid="pipeline-settings"]:visible').click();
  await expect(page.getByTestId("pipeline-config-phone-none")).toBeChecked();
  await page.getByTestId("pipeline-config-phone-every").check();
  await page.getByTestId("pipeline-settings-save").click();
  await expect(page.getByTestId("pipeline-settings-panel")).toHaveCount(0);
  await poll(page, event(b, { id: "b-comment-1", summary: "Dev: on the phone" }));
  await expect.poll(async () => (await phone(threadB)).join("\n")).toContain("Dev: on the phone");

  // Mute all on the Inbox still silences every repo.
  await page.getByTestId("pr-inbox-button").click();
  await page.getByTestId("inbox-mute-all").click();
  await page.getByTestId("inbox-mute-confirm").click();
  await expect(page.getByTestId("inbox-muted-banner")).toBeVisible();
  await poll(page, event(b, { id: "b-comment", summary: "Dev: while muted" }));
  expect(await items()).toEqual(["a-comment", "b-comment-1", "b-vote"]);
  expect((await phone(threadB)).join("\n")).not.toContain("while muted");
});

test("AT-12: the PR inbox's repository settings and mute list are gone", async ({ page }) => {
  await page.getByTestId("repo-manager-button").click();
  await expect(page.getByTestId("repo-manager-panel")).toBeVisible();
  await expect(page.getByTestId("repo-inbox-mode")).toHaveCount(0);
  await page.getByTestId("repo-manager-close").click();
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId("pr-inbox-muted-toggle")).toHaveCount(0);
  await expect(page.getByTestId("inbox-mute-all")).toBeVisible();
});

test("AT-12: a thread's settings hold its source, inputs, mutes and limits; the Inbox lists monitor notices and agent messages together, under one Mute all", async ({ page }) => {
  const repo = await repoId(page, "ADO repo");
  const thread = await watchRepo(page, "ADO repo");
  const tile = await page.evaluate(async (ws) => (await (window as unknown as W).__WS_BACKEND__.listTiles(ws))[0].id, thread);
  for (const gone of ["pipelines-button", "sync-panel", "repo-inbox-mode"]) await expect(page.getByTestId(gone)).toHaveCount(0);

  await page.getByTestId("workstream-item").filter({ hasText: "ADO repo" }).first().click();
  await expect(page.locator('[data-testid="pipeline-schedule"]:visible')).toContainText("On a pull request event about ADO repo");
  await page.locator('[data-testid="pipeline-settings"]:visible').click();
  await expect(page.getByTestId("pipeline-config-trigger")).toBeChecked();
  await expect(page.getByTestId("pipeline-config-mutes")).toContainText("Votes");
  await expect(page.getByTestId("pipeline-config-cap")).toHaveValue("10");
  await page.locator('[data-testid="pipeline-edit"]:visible').click();
  await expect(page.locator('[data-testid="pipeline-input-repository"]:visible')).toHaveValue(repo);

  await poll(page, event(repo, { id: "notice" }));
  await backend(page, "postAgentMessage", thread, tile, "done", "Benchmarks finished", "");
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId("pr-notification-notice")).toBeVisible({ timeout: 12_000 });
  await expect(page.locator("[data-testid^='agent-message-']").filter({ hasText: "Benchmarks finished" }).first()).toBeVisible();
  await page.getByTestId("inbox-mute-all").click();
  await page.getByTestId("inbox-mute-confirm").click();
  await expect(page.getByTestId("inbox-muted-banner")).toBeVisible();
  await poll(page, event(repo, { id: "muted", summary: "Dev: while muted" }));
  expect(await backend(page, "postAgentMessage", thread, tile, "done", "Also muted", "")).toBeNull();
  const kept = await backend<{ items: unknown[]; agent_messages: unknown[] }>(page, "getPrInbox");
  expect([kept.items.length, kept.agent_messages.length]).toEqual([1, 1]);
});

test("AT-14: what an agent sets in a monitor thread shows in its settings", async ({ page }) => {
  const thread = await watchRepo(page, "ADO repo");
  await page.getByTestId("workstream-item").filter({ hasText: "ADO repo" }).first().click();
  await expect(page.locator('[data-testid="pipeline-pause-schedule"]:visible')).toContainText("Pause events");
  // What pipeline.update_config and pipeline.schedule save (agent_cli_scenario.rs runs the CLI itself).
  await page.evaluate(async (id) => {
    const p = (window as unknown as W).__WS_BACKEND__.pipelines();
    const { config } = (await p.settings(id))!;
    await p.setSettings(id, { ...config, phone: "every", mutes: { vote: 253_402_300_799_999 }, limits: { cap24h: 3, timeoutMinutes: 60, keepRuns: 10 } });
    await p.pauseSchedule(id, true);
  }, thread);
  await expect(page.locator('[data-testid="pipeline-pause-schedule"]:visible')).toContainText("Resume events");
  await page.locator('[data-testid="pipeline-settings"]:visible').click();
  await expect(page.getByTestId("pipeline-config-muted-vote")).toHaveText("muted");
  await expect(page.getByTestId("pipeline-config-cap")).toHaveValue("3");
  await expect(page.getByTestId("pipeline-config-phone-every")).toBeChecked();
});

test("Review on a PR opens the Start dialog on it, and a closed one has none (ADR 069)", async ({ page }) => {
  const repo = await repoId(page, "ADO repo");
  await watchRepo(page, "ADO repo");
  await poll(page, event(repo, { id: "a" }));
  await poll(page, event(repo, { id: "b", pr_id: 43, kind: "closed", title: "Done", url: "https://dev.azure.com/o/p/_git/r/pullrequest/43" }));
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId(`pr-review-${repo}-43`)).toHaveCount(0);
  await page.getByTestId(`pr-review-${repo}-42`).click();
  await expect(page.getByTestId("pr-inbox-panel")).toHaveCount(0);
  await expect(page.getByTestId("start-pr-url")).toHaveValue("https://dev.azure.com/o/p/_git/r/pullrequest/42");
  await expect(page.getByTestId("start-pr-background")).toBeChecked();
  await expect(page.getByTestId("start-submit")).toBeEnabled();
});
