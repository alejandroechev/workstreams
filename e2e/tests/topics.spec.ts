/**
 * Topics and starting workstreams (ADR 063), in the real app over the
 * in-memory backend. The spec plays the agent's side through `memoryTopics`.
 */
import { test, expect, type Page } from "@playwright/test";
import type { MemoryBackend } from "../../src/backend/memory-backend";

type AppWindow = {
  __WS_BACKEND__: MemoryBackend;
  __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, string | null> }>;
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const session = (name: string, id: string) => ({ type: "copilot_session", title: name, config: { copilot_session_id: id, session_name: name, cwd: `/${name}`, pinned: true } });
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: { get_setting: () => null, set_setting: () => null, path_exists: () => true, detect_worktree_info: () => ({ is_worktree: false }), get_copilot_sessions: () => [] },
      __WS_DEMO_SEED__: {
        projects: [{ name: "app", directory: "/app" }, { name: "Kaksin", directory: "/kaksin" }],
        workstreams: [
          { name: "Madrid 2027", directory: "/Madrid", tiles: [session("Madrid", "s-madrid")] },
          { name: "Flights", directory: "/Flights", tiles: [session("Flights", "s-flights")] },
          { name: "Editor", directory: "/Editor", project: "app", tiles: [session("Editor", "s-editor")] },
        ],
      },
    });
  });
  await page.goto("/");
  await expect(page.getByTestId("workstream-item")).toHaveCount(3);
});

const topicRow = (page: Page, name: string) => page.locator(`[data-topic-name="${name}"]`);
const item = (page: Page, name: string) => page.getByTestId("workstream-item").filter({ hasText: name });
/** First messages given to sessions as their processes started. */
const prompts = (page: Page) => page.evaluate(() => ((window as unknown as AppWindow).__WS_INVOKE_LOG__ ?? []).filter((e) => e.cmd === "spawn_copilot_session" && e.args.initialPrompt).map((e) => e.args.initialPrompt!));
/** What was typed into running sessions. */
const typed = (page: Page) => page.evaluate(() => ((window as unknown as AppWindow).__WS_INVOKE_LOG__ ?? []).filter((e) => e.cmd === "write_to_pty").map((e) => e.args.data!));
const lane = /\blanes?\b/i;

async function menu(page: Page, name: string, action: string) {
  await item(page, name).hover();
  await item(page, name).locator('[data-testid^="ws-actions-"]').click();
  await page.getByTestId(action).click();
}

async function branchOff(page: Page, from: string, goal: string) {
  await menu(page, from, "action-branch-off");
  await page.getByTestId("start-goal").fill(goal);
}

test("AT-2: a one-off starts from +, under its own topic's header, already on its text", async ({ page }) => {
  await expect(page.getByTestId("one-box")).toHaveCount(0);
  await page.getByTestId("new-workstream-button").click();
  await page.getByTestId("start-goal").fill("compare three e-readers");
  await page.getByTestId("start-place").selectOption("folder");
  await page.getByTestId("start-submit").click();
  await expect(item(page, "Compare three e-readers")).toHaveAttribute("data-active", "true");
  await expect(topicRow(page, "Compare three e-readers").getByTestId("workstream-item")).toHaveCount(1);
  await expect(topicRow(page, "Compare three e-readers").getByTestId("topic-item")).toHaveCount(1);
  expect(await prompts(page)).toEqual(["compare three e-readers"]);
});

test("AT-3: moving a workstream by drag or menu grows a topic, and its session keeps running", async ({ page }) => {
  await item(page, "Flights").click();
  await expect(item(page, "Flights")).toHaveAttribute("data-active", "true");
  await item(page, "Flights").dragTo(topicRow(page, "Madrid 2027"));
  const madrid = topicRow(page, "Madrid 2027");
  await expect(madrid.getByTestId("workstream-item")).toHaveCount(2);
  await expect(topicRow(page, "Flights")).toHaveCount(0);
  await madrid.locator('[data-testid^="ws-topic-toggle-"]').click();
  await expect(madrid.getByTestId("workstream-item")).toHaveCount(0);
  await madrid.locator('[data-testid^="ws-topic-toggle-"]').click();

  await menu(page, "Editor", "action-move-topic");
  await page.getByTestId("move-topic").selectOption({ label: "Madrid 2027" });
  await page.getByTestId("move-submit").click();
  await expect(madrid.getByTestId("workstream-item")).toHaveCount(3);
  const starts = await page.evaluate(() => (window as unknown as AppWindow).__WS_INVOKE_LOG__!.filter((e) => e.cmd === "spawn_copilot_session" && e.args.resumeSessionId === "s-flights").length);
  expect(starts).toBe(1);
});

test("AT-4: tags narrow the list, and nothing says lane", async ({ page }) => {
  await menu(page, "Editor", "action-open-topic");
  for (const tag of ["Tools", "Personal"]) {
    await page.getByTestId("topic-add-tag").selectOption({ label: "New tag…" });
    await page.getByTestId("topic-new-tag").fill(tag);
    await page.getByTestId("topic-new-tag").press("Enter");
    await expect(page.getByTestId("topic-page").getByLabel(`Remove tag ${tag}`)).toBeVisible();
  }
  await page.getByTestId("topic-close").click();
  await menu(page, "Flights", "action-open-topic");
  await page.getByTestId("topic-add-tag").selectOption({ label: "Personal" });
  await page.getByTestId("topic-close").click();

  await page.getByTestId("ws-filter-toggle").click();
  const filter = (name: string) => page.getByTestId("ws-tag-filter").getByRole("button", { name, exact: true });
  await filter("Tools").click();
  await expect(page.getByTestId("workstream-item")).toHaveText([/Editor/]);
  await filter("Personal").click();
  await expect(page.getByTestId("workstream-item")).toHaveText([/Editor/, /Flights/]);
  await filter("All").click();
  await expect(page.getByTestId("workstream-item")).toHaveCount(3);
  await page.getByTestId("ws-edit-tags").click();
  await expect(page.locator("body")).not.toContainText(lane);
  await page.getByText("Done").click();
  await page.getByTestId("new-workstream-button").click();
  await expect(page.getByTestId("start-dialog")).toBeVisible();
  await expect(page.getByTestId("start-topic")).not.toContainText(lane);
});

test("the + on a topic's header starts a workstream in that topic", async ({ page }) => {
  await topicRow(page, "Madrid 2027").getByRole("button", { name: "New workstream in Madrid 2027" }).click();
  await expect(page.getByTestId("start-topic").locator("option:checked")).toHaveText("Madrid 2027");
  await page.getByTestId("start-goal").fill("Plan day trips");
  await page.getByTestId("start-submit").click();
  await expect(topicRow(page, "Madrid 2027").getByTestId("workstream-item")).toHaveCount(2);
});

test("a topic is renamed on its page, and the sidebar follows", async ({ page }) => {
  await menu(page, "Editor", "action-open-topic");
  await page.getByTestId("topic-rename").click();
  await page.keyboard.type("Writing tools");
  await page.screenshot({ path: "/tmp/ws-topic-edit.png" });
  await page.keyboard.press("Enter");
  await expect(topicRow(page, "Writing tools")).toBeVisible();
  await expect(page.getByTestId("topic-name")).toHaveValue("Writing tools");
  await page.screenshot({ path: "/tmp/ws-topic.png" });
});

test("AT-5: the topic page shows where things stand, and its default repo is used", async ({ page }) => {
  await item(page, "Madrid 2027").click();
  await item(page, "Flights").dragTo(topicRow(page, "Madrid 2027"));
  await menu(page, "Flights", "action-open-topic");
  const topic = page.getByTestId("topic-page");
  await expect(topic.getByTestId("topic-active")).toContainText("Flights");
  await expect(topic.getByTestId("topic-active")).toContainText("Idle");
  await expect(topic.getByTestId("topic-active")).toContainText("Stopped");
  await page.evaluate(async () => {
    const b = (window as unknown as AppWindow).__WS_BACKEND__;
    const id = (await b.listWorkstreams()).find((w) => w.name === "Flights")!.id;
    (window as unknown as { __WS_EMIT__: (e: string, p: unknown) => void }).__WS_EMIT__(`workstream-activity-${id}`, "thinking");
  });
  await expect(topic.getByTestId("topic-active")).toContainText("Working");
  await expect(item(page, "Flights").getByTestId("ws-indicator-working")).toBeVisible();
  await page.evaluate(async () => {
    const b = (window as unknown as AppWindow).__WS_BACKEND__;
    const id = (await b.listWorkstreams()).find((w) => w.name === "Flights")!.id;
    (window as unknown as { __WS_EMIT__: (e: string, p: unknown) => void }).__WS_EMIT__(`workstream-activity-${id}`, "background_task");
  });
  await expect(topic.getByTestId("topic-active")).toContainText("Background agent running");
  await expect(item(page, "Flights").getByTestId("ws-indicator-background")).toBeVisible();

  await topic.getByTestId("topic-add-repo").selectOption({ label: "app" });
  await topic.getByTestId("topic-add-repo").selectOption({ label: "Kaksin" });
  await topic.getByTestId("topic-repos").locator("label", { hasText: "Kaksin" }).getByRole("radio").check();
  await topic.getByTestId("topic-new-workstream").click();
  await expect(page.getByTestId("start-place")).toHaveValue("repo");
  await expect(page.getByTestId("start-repo").locator("option:checked")).toHaveText("Kaksin");
});

test("AT-6/AT-7/AT-9: the log grows, replaces and erases, and a new workstream gets what is current", async ({ page }) => {
  await menu(page, "Madrid 2027", "action-open-topic");
  const add = async (text: string, replaces?: string) => {
    await page.getByTestId("log-text").fill(text);
    if (replaces) await page.getByTestId("log-replaces").selectOption(replaces);
    await page.getByTestId("log-add").click();
    await expect(page.getByTestId("log-text")).toHaveValue("");
  };
  await add("Travel in February");
  await add("Travel in March", "1");
  await add("The password is hunter2");
  await expect(page.getByTestId("log-entry-1")).toContainText("replaced by #2");
  await page.getByTestId("log-erase-3").click();
  await page.getByTestId("log-erase-confirm-3").click();
  await expect(page.getByTestId("log-entry-3")).toContainText("Erased");
  await expect(page.getByTestId("topic-page")).not.toContainText("hunter2");

  await page.getByTestId("topic-new-workstream").click();
  await page.getByTestId("start-goal").fill("Plan day trips");
  await page.getByTestId("start-submit").click();
  await expect(topicRow(page, "Madrid 2027").getByTestId("workstream-item")).toHaveCount(2);
  await expect(item(page, "Plan day trips")).toHaveAttribute("data-active", "true");
  await expect(page.getByTestId("topic-page")).toHaveCount(0);
  const [prompt] = await prompts(page);
  expect(prompt).toContain("Plan day trips");
  expect(prompt).toContain("Travel in March");
  expect(prompt).not.toMatch(/February|hunter2/);
});

test("AT-10: a brief is asked for, with no review, and the child starts from it in the background", async ({ page }) => {
  await item(page, "Editor").click();
  await expect(item(page, "Editor")).toHaveAttribute("data-active", "true");
  await page.evaluate(() => (window as unknown as AppWindow).__WS_BACKEND__.memoryTopics.uncommitted.set("/Editor", 3));
  await page.locator('[data-testid^="tile-branch-off-"]').click();
  await expect(page.getByTestId("start-mode-brief")).toBeChecked();
  await expect(page.getByTestId("start-left-behind")).toContainText("3 files");
  await expect(page.getByTestId("start-place")).toHaveValue("worktree");
  await page.getByTestId("start-goal").fill("Rename the settings page");
  await page.getByTestId("start-submit").click();
  await expect(page.locator('[data-testid^="ask-label-"]')).toContainText("Brief pending, from Editor");
  // Typed into the running session, then sent as its own keystroke.
  await expect.poll(async () => (await typed(page)).slice(-2)).toEqual([expect.stringContaining("Rename the settings page"), "\r"]);
  await page.evaluate(async () => {
    const topics = (window as unknown as AppWindow).__WS_BACKEND__.memoryTopics;
    await topics.startAsked(topics.listAsks()[0].id, "Key file: settings.ts");
  });
  await expect(item(page, "Rename the settings page")).toBeVisible();
  await expect(page.locator('[data-testid^="ask-label-"]')).toHaveCount(0);
  await expect.poll(() => prompts(page)).toEqual([expect.stringContaining("Key file: settings.ts")]);
  await expect(item(page, "Editor")).toHaveAttribute("data-active", "true");
  // Each leads to the other, from its menu and on the topic page.
  await item(page, "Editor").hover();
  await item(page, "Editor").locator('[data-testid^="ws-actions-"]').click();
  await page.getByText("Started “Rename the settings page”").click();
  await expect(item(page, "Rename the settings page")).toHaveAttribute("data-active", "true");
  await menu(page, "Rename the settings page", "action-open-topic");
  await expect(page.getByTestId("topic-active")).toContainText("Started from Editor");
  await expect(page.getByTestId("topic-active")).toContainText("Started Rename the settings page");
  await page.locator('[data-testid^="topic-related-"]').filter({ hasText: "Editor" }).click();
  await expect(item(page, "Editor")).toHaveAttribute("data-active", "true");
});

test("AT-12: a busy agent isn't interrupted, and you can start without a brief", async ({ page }) => {
  await item(page, "Editor").click();
  await page.evaluate(() => (window as unknown as AppWindow).__WS_BACKEND__.memoryTopics.busySessions.add("s-editor"));
  for (const goal of ["First idea", "Second idea"]) {
    await branchOff(page, "Editor", goal);
    await page.getByTestId("start-submit").click();
    await expect(page.getByTestId("start-dialog")).toHaveCount(0);
  }
  const asks = page.locator('[data-kind="brief"]');
  await expect(asks).toHaveCount(2);
  await expect(asks.first()).toContainText("Goes out when its agent finishes its turn");
  await page.waitForTimeout(3000);
  expect((await typed(page)).join("")).not.toContain("idea");
  await asks.filter({ hasText: "First idea" }).getByText("Start without a brief").click();
  await expect(item(page, "First idea")).toBeVisible();
  await expect(asks).toHaveCount(1);
  await expect.poll(() => prompts(page)).toHaveLength(1);
  await page.evaluate(() => (window as unknown as AppWindow).__WS_BACKEND__.memoryTopics.busySessions.clear());
  await expect.poll(async () => (await typed(page)).filter((t) => t.includes("Second idea")).length, { timeout: 8000 }).toBe(1);
});

test("a brief never goes into a message you are typing", async ({ page }) => {
  await item(page, "Editor").click();
  await page.getByRole("textbox", { name: "Terminal input" }).last().focus();
  await page.keyboard.type("half a mess");
  await branchOff(page, "Editor", "Later");
  await page.getByTestId("start-submit").click();
  await page.waitForTimeout(3000);
  expect((await typed(page)).join("")).not.toContain("Later");
  await page.getByRole("textbox", { name: "Terminal input" }).last().focus();
  await page.keyboard.press("Enter");
  await expect.poll(async () => (await typed(page)).filter((t) => t.includes("Later")).length, { timeout: 8000 }).toBe(1);
});

test("an agent that has exited is started again with the request", async ({ page }) => {
  await item(page, "Editor").click();
  await page.evaluate(async () => {
    const backend = (window as unknown as AppWindow).__WS_BACKEND__;
    const ws = (await backend.listWorkstreams()).find((w) => w.name === "Editor")!;
    for (const tile of await backend.listTiles(ws.id)) backend.memoryTopics.endedTiles.add(tile.id);
  });
  await branchOff(page, "Editor", "After exit");
  await page.getByTestId("start-submit").click();
  await expect.poll(() => prompts(page), { timeout: 10_000 }).toEqual([expect.stringContaining("After exit")]);
  expect((await typed(page)).join("")).not.toContain("After exit");
});

test("a stopped agent is started with the request", async ({ page }) => {
  await branchOff(page, "Editor", "Wake up");
  await page.getByTestId("start-submit").click();
  await expect.poll(() => prompts(page)).toEqual([expect.stringContaining("Wake up")]);
  expect(await typed(page)).toEqual([]);
});

test("AT-15: a full fork resumes a copy, not the same conversation", async ({ page }) => {
  await branchOff(page, "Editor", "Another approach");
  await page.getByTestId("start-mode-fork").check();
  await page.getByTestId("start-submit").click();
  await expect(item(page, "Another approach")).toBeVisible();
  const resumed = () => page.evaluate(() => (window as unknown as AppWindow).__WS_INVOKE_LOG__!.filter((e) => e.cmd === "spawn_copilot_session").map((e) => e.args.resumeSessionId));
  await expect.poll(resumed).toEqual([expect.stringMatching(/^s-editor-fork/)]);
});

test("AT-17: a failed full fork says why, leaves nothing, and offers a brief", async ({ page }) => {
  await page.evaluate(() => { (window as unknown as AppWindow).__WS_BACKEND__.memoryTopics.forkError = "The saved conversation can't be read."; });
  await branchOff(page, "Editor", "Try again");
  await page.getByTestId("start-mode-fork").check();
  await page.getByTestId("start-submit").click();
  await expect(page.getByTestId("start-error")).toContainText("couldn't be copied: The saved conversation can't be read. Nothing was changed.");
  await expect(page.getByTestId("workstream-item")).toHaveCount(3);
  await page.getByTestId("start-brief-instead").click();
  await expect(page.getByTestId("start-dialog")).toHaveCount(0);
  await expect(page.locator("[data-kind]")).toHaveCount(1);
  await expect(page.locator('[data-kind="brief"]')).toContainText("Try again");
});

test("AT-18: Finish keeps the whole brief, and cancelling keeps nothing", async ({ page }) => {
  await item(page, "Flights").dragTo(topicRow(page, "Madrid 2027"));
  const propose = async () => {
    await menu(page, "Flights", "action-finish");
    await expect(page.locator('[data-kind="finish"]')).toContainText("Asking what to keep");
    await page.evaluate(() => {
      const topics = (window as unknown as AppWindow).__WS_BACKEND__.memoryTopics;
      topics.propose(topics.listAsks()[0].id, { outcome: "Booked", brief: "Book by January", links: [{ title: "Tracker", url: "https://t.test" }] });
    });
    await page.getByText("Choose what to keep").click();
  };
  await propose();
  await page.getByTestId("finish-cancel").click();
  await expect(page.locator("[data-kind]")).toHaveCount(0);
  await expect(item(page, "Flights")).toBeVisible();
  await propose();
  await page.getByTestId("finish-save").click();
  await expect(item(page, "Flights")).toHaveCount(0);
  await menu(page, "Madrid 2027", "action-open-topic");
  const topic = page.getByTestId("topic-page");
  await expect(topic.getByTestId("topic-log-list").locator('[data-testid^="log-entry-"]')).toHaveCount(1);
  await expect(topic.getByTestId("topic-log")).toContainText("Booked");
  await topic.getByTestId("log-open-1").click();
  await expect(topic.getByTestId("topic-log")).toContainText("Book by January");
  await expect(topic.getByTestId("topic-log")).toContainText("https://t.test");
  await expect(topic.getByTestId("topic-log")).toContainText("Flights");
  await expect(topic.getByTestId("topic-archived")).toContainText("Flights · Booked");
});

test("a topic that remembers by itself finishes without asking, and never deletes unsaved work", async ({ page }) => {
  await page.evaluate(() => Object.assign((window as unknown as { __WS_INVOKE_HANDLERS__: object }).__WS_INVOKE_HANDLERS__, { detect_worktree_info: () => ({ is_worktree: true }), worktree_has_nothing_to_lose: ({ directory }: { directory: string }) => directory !== "/Flights" }));
  for (const name of ["Flights", "Editor"]) await item(page, name).dragTo(topicRow(page, "Madrid 2027"));
  await menu(page, "Madrid 2027", "action-open-topic");
  await page.getByTestId("topic-auto-remember").check();
  await expect(page.getByTestId("topic-auto-remember")).toBeChecked();
  for (const name of ["Flights", "Editor"]) {
    await menu(page, name, "action-finish");
    await expect(page.locator('[data-kind="finish"]')).toHaveCount(1);
    await page.evaluate((outcome) => {
      const topics = (window as unknown as AppWindow).__WS_BACKEND__.memoryTopics;
      topics.propose(topics.listAsks()[0].id, { outcome, brief: "Details", links: [] });
    }, `${name} done`);
    // No git here, so the one whose worktree goes stays on "Removing".
    if (name === "Editor") await expect(item(page, name)).toContainText("Removing worktree");
    else await expect(item(page, name)).toHaveCount(0);
    await expect(page.getByTestId("finish-dialog")).toHaveCount(0);
  }
  await expect(page.getByTestId("topic-log-list")).toContainText("Flights done");
  await expect(page.getByTestId("topic-log-list")).toContainText("Editor done");
  const removed = await page.evaluate(() => (window as unknown as AppWindow).__WS_INVOKE_LOG__!.filter((e) => e.cmd === "remove_worktree").map((e) => e.args.directory));
  expect(removed).toEqual(["/Editor"]);
});

for (const [label, mode] of [
  ["Pipeline", "pipeline"],
  ["Pairing", "pairing"],
] as const) {
  test(`Finish asks the agent of a ${label} workstream, without changing its mode`, async ({ page }) => {
    await page.evaluate(async (mode) => {
      const backend = (window as unknown as AppWindow).__WS_BACKEND__;
      const ws = (await backend.listWorkstreams()).find((w) => w.name === "Editor")!;
      const [tile] = await backend.listTiles(ws.id);
      await backend.setWorkstreamMode(ws.id, tile.id, mode, "{}");
      backend.memoryTopics.busySessions.add("s-editor");
    }, mode);
    await menu(page, "Editor", "action-finish");
    const ask = page.locator('[data-kind="finish"]');
    await expect(ask).toContainText("Goes out when its agent finishes its turn");
    await expect(page.getByTestId("finish-dialog")).toHaveCount(0);
    await page.evaluate(() => (window as unknown as AppWindow).__WS_BACKEND__.memoryTopics.busySessions.clear());
    const asked = () => page.evaluate(() => (window as unknown as AppWindow).__WS_BACKEND__.memoryTopics.headlessTurns);
    await expect.poll(asked).toEqual([expect.objectContaining({ sessionId: "s-editor", prompt: expect.stringContaining("finishing this workstream") })]);
    // It ends without answering: said, and you can still write it yourself.
    await page.evaluate(() => {
      const topics = (window as unknown as AppWindow).__WS_BACKEND__.memoryTopics;
      topics.fail(topics.listAsks()[0].id, "Its agent ended its turn without answering.");
    });
    await expect(ask).toContainText("without answering");
    await page.getByText("Write it yourself").click();
    await expect(page.getByTestId("finish-note")).toContainText("without answering");
    await page.getByTestId("finish-cancel").click();
  });
}

test("AT-19: archived topics leave every list, log or not; an archived workstream of an active topic reopens from its page", async ({ page }) => {
  await page.evaluate(async () => {
    const b = (window as unknown as AppWindow).__WS_BACKEND__;
    const madrid = (await b.listWorkstreams()).find((w) => w.name === "Madrid 2027")!;
    b.memoryTopics.addLog(madrid.topic_id, "Stay near a metro line");
  });
  // Flights joins Madrid's topic; Editor stays alone.
  await item(page, "Flights").dragTo(topicRow(page, "Madrid 2027"));
  await expect(topicRow(page, "Flights")).toHaveCount(0);
  // Archiving one of the two: the topic stays, the archived one is on its page only.
  if (!(await item(page, "Flights").isVisible())) await topicRow(page, "Madrid 2027").locator('[data-testid^="ws-topic-toggle-"]').click();
  await menu(page, "Flights", "action-archive");
  await page.getByTestId("archive-confirm").click();
  await expect(item(page, "Flights")).toHaveCount(0);
  await expect(topicRow(page, "Madrid 2027")).toBeVisible();
  page.on("dialog", (dialog) => void dialog.accept());
  await topicRow(page, "Madrid 2027").locator('[data-testid^="ws-topic-archived-"]').click();
  await page.getByTestId("topic-archived").getByText("Reopen").click();
  await expect(item(page, "Flights")).toHaveAttribute("data-active", "true");
  // Archiving both: the topic is archived, log and all, and leaves every list.
  for (const name of ["Flights", "Madrid 2027"]) {
    await menu(page, name, "action-archive");
    await page.getByTestId("archive-confirm").click();
    await expect(item(page, name)).toHaveCount(0);
  }
  await expect(topicRow(page, "Madrid 2027")).toHaveCount(0);
  await page.getByTestId("ws-filter-toggle").click();
  await page.getByTestId("ws-search-input").fill("madrid");
  await expect(page.getByTestId("workstream-item")).toHaveCount(0);
  await page.getByTestId("ws-search-input").fill("");
  await page.getByTestId("new-workstream-button").click();
  await expect(page.getByTestId("start-topic").locator("option", { hasText: "Madrid 2027" })).toHaveCount(0);
  await page.getByTestId("start-cancel").click();
  await menu(page, "Editor", "action-move-topic");
  await expect(page.getByTestId("move-topic").locator("option", { hasText: "Madrid 2027" })).toHaveCount(0);
});

test("AT-21: no menu offers a fork to a worktree", async ({ page }) => {
  await item(page, "Editor").hover();
  await item(page, "Editor").locator('[data-testid^="ws-actions-"]').click();
  await expect(page.getByTestId("workstream-action-menu")).not.toContainText(/fork/i);
  await expect(page.getByTestId("action-change-worktree")).toBeVisible();
});
