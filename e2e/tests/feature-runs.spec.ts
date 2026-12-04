/**
 * E2E for feature runs (ADR 049), M1: AT-1…AT-5 and AT-7…AT-22 of
 * files/features/feature-runs/acceptance.md (AT-16, the phone, is in
 * feature-runs-phone.spec.ts; AT-6 needs the real Copilot CLI).
 *
 * The memory backend drives the run engine with a fake Copilot that replays
 * scripted outcomes per stage or event prompt (`featureRunFakeScriptForTests`)
 * and records every invocation (`featureRunSpawnsForTests`). The grill and
 * acceptance files live in an in-page store behind the `read_text_file` /
 * `write_text_file` invoke handlers.
 */
import { test, expect, type Page } from "@playwright/test";
import type { MemoryBackend } from "../../src/backend/memory-backend";
import type { FakeCopilotRule, FeatureRunSpawn } from "../../src/backend/memory-feature-runs";
import type { FeatureRunConfig } from "../../src/domain/feature-runs";
import type { FeatureRun } from "../../src/domain/feature-run-engine";

type W = { __WS_BACKEND__: MemoryBackend; __RUN_FS__: { files: Record<string, string>; versions: Record<string, number> } };

const GRILL = `# Grill-Me: run

> **Status:** Round 1 open — awaiting answers.

## A. Shape

### A1. Where it lives
**Importance:** High

- (a) laptop
- (b) phone

**Recommendation:** (a)

**Answer:** a

---

### A2. Storage
**Importance:** Medium

**Recommendation:** a file

**Answer:**

---

## When you're done
Tell me **"review"**.
`;

const ACCEPTANCE = `---
feature: run
status: draft
---

# Acceptance

## AT-1 — It works
**Validates:** US-1
**Automation:** agent

**Given** a thing
**When** I do it
**Then** it works

**Status:** ☐ not run
`;

const CONVERGED = "# Grill-Me: diagram-prompt-image\n\n> **Status:** Converged (Round 2).\n";
const APPROVED = "---\nfeature: x\nstatus: approved\n---\n\n# Acceptance\n";
const PLAN = "---\nid: dpi-plan\nreview_status: pending\n---\n# Plan\n";

async function setup(page: Page) {
  page.on("pageerror", (e) => console.log("PAGEERROR", e.message));
  await page.addInitScript(({ grill, acceptance, converged, approved, plan }) => {
    const fs = { files: {} as Record<string, string>, versions: {} as Record<string, number> };
    (window as unknown as W).__RUN_FS__ = fs;
    const content = (path: string) => {
      if (fs.files[path] !== undefined) return fs.files[path];
      if (path.endsWith("/grill-me.md")) return (fs.files[path] = grill);
      if (path.endsWith("/acceptance.md")) return (fs.files[path] = acceptance);
      throw new Error(`NotFound: ${path}`);
    };
    const read = ({ path }: { path: string }) => {
      const text = content(path);
      return { content: text, hash_hex: String(fs.versions[path] ?? 0), mtime_unix_ms: 1, line_ending: "lf", has_trailing_newline: text.endsWith("\n"), sniffed_binary: false, size_bytes: text.length };
    };
    const write = ({ args }: { args: { path: string; content: string; expected_hash_hex: string | null } }) => {
      const current = String(fs.versions[args.path] ?? 0);
      if (args.expected_hash_hex !== null && args.expected_hash_hex !== current) throw JSON.stringify({ kind: "ExternalModified", current_hash_hex: current });
      fs.files[args.path] = args.content;
      fs.versions[args.path] = (fs.versions[args.path] ?? 0) + 1;
      return { mtime_unix_ms: 1, hash_hex: String(fs.versions[args.path]) };
    };
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: {
        get_setting: () => null,
        set_setting: () => null,
        read_text_file: read,
        write_text_file: write,
        read_file_base64: () => { throw new Error("NotFound"); },
        list_directory: () => [],
        canonicalize_path: ({ path }: { path: string }) => path,
        read_session_file: ({ relativePath }: { relativePath: string }) => {
          if (relativePath.endsWith("grill-me.md")) return converged;
          if (relativePath.endsWith("acceptance.md")) return approved;
          if (relativePath.endsWith("plan.md")) return plan;
          throw new Error("NotFound");
        },
      },
      __WS_DEMO_SEED__: {
        projects: [{ name: "workstreams", directory: "/repos/workstreams" }],
        workstreams: [
          {
            name: "workstreams", directory: "/repos/workstreams", project: "workstreams", workstreamType: "base_repo",
            tiles: [
              { type: "copilot_session", title: "Session", config: { pinned: true, copilot_session_id: "e2e-session", cwd: "/repos/workstreams" } },
              { type: "plan", title: "Plan" },
            ],
          },
          {
            name: "other", directory: "/repos/other", project: "workstreams", workstreamType: "base_repo",
            tiles: [
              { type: "copilot_session", title: "Session", config: { pinned: true, copilot_session_id: "e2e-other", cwd: "/repos/other" } },
              { type: "plan", title: "Plan" },
            ],
          },
        ],
      },
    });
  }, { grill: GRILL, acceptance: ACCEPTANCE, converged: CONVERGED, approved: APPROVED, plan: PLAN });
  await page.goto("/");
  await expect(page.getByTestId("workstream-item").first()).toBeVisible();
}

const backendCall = <T,>(page: Page, fn: (b: MemoryBackend, arg: never) => Promise<T> | T, arg?: unknown) =>
  page.evaluate(({ src, arg }) => {
    const b = (window as unknown as W).__WS_BACKEND__;
    return new Function("b", "arg", `return (${src})(b, arg);`)(b, arg);
  }, { src: fn.toString(), arg }) as Promise<T>;

async function ids(page: Page, wsName: string) {
  return page.evaluate(async (name) => {
    const b = (window as unknown as W).__WS_BACKEND__;
    const ws = (await b.listWorkstreams()).find((w) => w.name === name)!;
    const plan = (await b.listTiles(ws.id)).find((t) => t.tile_type === "plan")!;
    return { ws: ws.id, plan: plan.id };
  }, wsName);
}

const script = (page: Page, rules: FakeCopilotRule[]) =>
  page.evaluate((r) => (window as unknown as W).__WS_BACKEND__.featureRunFakeScriptForTests(r), rules);

const allOff = { grill: false, acceptance: false, plan: false, ship: false };

async function startRun(page: Page, over: Partial<FeatureRunConfig>, wsName = "workstreams"): Promise<FeatureRun> {
  const { ws, plan } = await ids(page, wsName);
  return page.evaluate(async ({ ws, plan, over }) => {
    const config: FeatureRunConfig = {
      idea: "Add a CONTRIBUTING.md", name: "run", model: null, stageModels: {}, where: "folder",
      gates: { grill: true, acceptance: true, plan: false, ship: true }, agentMayAsk: true, phone: "every", skip: {}, events: [], ...over,
    };
    return (window as unknown as W).__WS_BACKEND__.startFeatureRun(ws, plan, config);
  }, { ws, plan, over });
}

const run = (page: Page, id: string) => page.evaluate((i) => (window as unknown as W).__WS_BACKEND__.getFeatureRun(i), id);
const spawns = (page: Page, id: string): Promise<FeatureRunSpawn[]> => page.evaluate((i) => (window as unknown as W).__WS_BACKEND__.featureRunSpawnsForTests(i), id);
const until = (page: Page, id: string, what: (r: FeatureRun) => boolean) =>
  expect.poll(async () => what((await run(page, id)).run), { timeout: 10_000 }).toBe(true);
const sessionArg = (s: FeatureRunSpawn) => s.args.find((a) => a.startsWith("--session-id=") || a.startsWith("--resume="))!;

async function openWorkstream(page: Page, name: string) {
  await page.locator('[data-testid="workstream-item"]', { hasText: new RegExp(`^${name}`) }).first().click();
}

const planTile = (page: Page) => page.locator('[data-testid="plan-tile"]:visible');

/** Opens the origin Plan tile and switches to an in-place run. */
async function viewRun(page: Page, name: string) {
  await openWorkstream(page, "workstreams");
  await planTile(page).getByTestId(`feature-run-switch-${name}`).click();
  await expect(planTile(page)).toHaveAttribute("data-run-id", /.+/);
}

const stageState = (page: Page, stage: string) => planTile(page).getByTestId(`stage-${stage}`).getAttribute("data-state");

test.describe("feature runs", () => {
  test.beforeEach(async ({ page }) => setup(page));

  test("AT-1: the start dialog offers the agreed config with the agreed defaults", async ({ page }) => {
    await openWorkstream(page, "workstreams");
    await planTile(page).getByTestId("new-feature-run").click();
    const dialog = page.getByRole("dialog", { name: "New feature run" });
    await expect(dialog.getByLabel("What do you want built?")).toHaveValue("");
    await expect(dialog.getByLabel("Name")).toHaveValue("");
    await expect(dialog.getByLabel("Model", { exact: true })).toHaveAttribute("placeholder", "Project default");
    await expect(dialog.getByLabel("Model for Review")).toBeVisible();
    await expect(dialog.getByRole("radio", { name: "A new worktree and branch" })).toBeChecked();
    await expect(dialog.getByRole("radio", { name: "This workstream's worktree" })).toHaveCount(0);
    for (const [name, on] of [["Grill — I answer it", "true"], ["Acceptance tests — I approve them", "true"], ["Plan — I approve it", "false"], ["Before ship — I approve the result", "true"], ["Let the agent stop and ask me", "true"]]) {
      await expect(dialog.getByRole("switch", { name })).toHaveAttribute("aria-checked", on);
    }
    await expect(dialog.getByRole("radio", { name: "Every gate, question and failure, and when it finishes" })).toBeChecked();
    // Ship can't be skipped: its prompts only run past the before-ship gate.
    await expect(dialog.getByRole("checkbox", { name: /^Skip / })).toHaveCount(5);
    await expect(dialog.getByTestId("feature-run-event-row")).toHaveCount(0);
    for (const id of ["draft-pr", "push", "ready", "deploy", "phone-summary"]) await expect(dialog.getByTestId(`feature-run-quick-${id}`)).toBeVisible();
    await expect(dialog.getByText(/preset/i)).toHaveCount(0);
  });

  test("AT-2: the dialog remembers my last run in this workstream", async ({ page }) => {
    await openWorkstream(page, "workstreams");
    await planTile(page).getByTestId("new-feature-run").click();
    let dialog = page.getByRole("dialog", { name: "New feature run" });
    await dialog.getByLabel("What do you want built?").fill("Remember me");
    await dialog.getByRole("radio", { name: "This workstream's folder" }).check();
    await dialog.getByRole("switch", { name: "Plan — I approve it" }).click();
    await dialog.getByRole("radio", { name: "None" }).check();
    await dialog.getByTestId("feature-run-quick-push").click();
    await dialog.getByTestId("feature-run-start").click();
    await expect(dialog).toHaveCount(0);
    const [started] = await backendCall<FeatureRun[]>(page, (b) => b.listFeatureRuns());
    await page.evaluate((id) => (window as unknown as W).__WS_BACKEND__.featureRunStop(id), started.id);
    await planTile(page).getByTestId("new-feature-run").click();
    dialog = page.getByRole("dialog", { name: "New feature run" });
    await expect(dialog.getByLabel("What do you want built?")).toHaveValue("");
    await expect(dialog.getByLabel("Name")).toHaveValue("");
    await expect(dialog.getByRole("switch", { name: "Plan — I approve it" })).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByRole("radio", { name: "None" })).toBeChecked();
    await expect(dialog.getByLabel("Event prompt id")).toHaveValue("push");
    await expect(dialog.getByLabel("When", { exact: true })).toHaveValue("run:finish");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).last().click();
    await openWorkstream(page, "other");
    await planTile(page).getByTestId("new-feature-run").click();
    dialog = page.getByRole("dialog", { name: "New feature run" });
    await expect(dialog.getByRole("switch", { name: "Plan — I approve it" })).toHaveAttribute("aria-checked", "false");
    await expect(dialog.getByRole("radio", { name: "Every gate, question and failure, and when it finishes" })).toBeChecked();
    await expect(dialog.getByTestId("feature-run-event-row")).toHaveCount(0);
  });

  test("AT-3: a new-worktree run gets a branch, a worktree and a child workstream", async ({ page }) => {
    await script(page, [{ stage: "grill", outcome: "hold" }]);
    await openWorkstream(page, "workstreams");
    const origin = await ids(page, "workstreams");
    await planTile(page).getByTestId("new-feature-run").click();
    const dialog = page.getByRole("dialog", { name: "New feature run" });
    await dialog.getByLabel("What do you want built?").fill("A demo");
    await dialog.getByLabel("Name").fill("demo-run");
    await dialog.getByTestId("feature-run-start").click();
    const child = page.locator('[data-testid="workstream-item"]', { hasText: "feature: demo-run" });
    await expect(child).toHaveAttribute("data-parent-id", origin.ws);
    const childId = (await child.getAttribute("data-workstream-id"))!;
    await expect(page.getByTestId(`ws-run-badge-${childId}`)).toHaveText("running");
    // It opened: a Plan tile on the run and a Repo Explorer on the worktree.
    await expect(child).toHaveAttribute("data-active", "true");
    const tiles = await page.evaluate((id) => (window as unknown as W).__WS_BACKEND__.listTiles(id), childId);
    expect(tiles.map((t) => t.tile_type)).toEqual(["plan", "file_explorer"]);
    await expect(planTile(page)).toHaveAttribute("data-run-id", /.+/);
    expect(await backendCall(page, (b) => b.featureRunWorktreesForTests())).toEqual([{ branch: "feature/demo-run", path: "/repos/workstreams-worktrees/feature-demo-run" }]);
    // The starting Plan tile lists it with its badge and a link.
    await openWorkstream(page, "workstreams");
    await expect(planTile(page).getByTestId("feature-run-item-demo-run")).toContainText("running");
    await planTile(page).getByTestId("feature-run-link-demo-run").click();
    await expect(child).toHaveAttribute("data-active", "true");
  });

  test("AT-4: a run in this workstream's folder stays in the starting Plan tile, with a warning on uncommitted changes", async ({ page }) => {
    await page.evaluate(() => (window as unknown as W).__WS_BACKEND__.setDirtyForTests("/repos/workstreams", true));
    await openWorkstream(page, "workstreams");
    const before = await page.getByTestId("workstream-item").count();
    const start = async (idea: string) => {
      await planTile(page).getByTestId("new-feature-run").click();
      const dialog = page.getByRole("dialog", { name: "New feature run" });
      await dialog.getByLabel("What do you want built?").fill(idea);
      await dialog.getByRole("radio", { name: "This workstream's folder" }).check();
      await dialog.getByTestId("feature-run-start").click();
      return dialog;
    };
    const dialog = await start("Dirty run");
    await expect(dialog.getByTestId("feature-run-dirty-warning")).toContainText("uncommitted changes");
    await dialog.getByTestId("feature-run-dirty-confirm").click();
    await expect(dialog).toHaveCount(0);
    expect(await page.getByTestId("workstream-item").count()).toBe(before);
    const switcher = planTile(page).getByTestId("feature-run-switcher");
    await expect(switcher.getByTestId("feature-run-switch-session")).toHaveText("This session's features");
    await expect(switcher.getByTestId("feature-run-switch-dirty-run")).toContainText("Run: dirty-run");
    await expect(planTile(page).getByTestId("stage-strip")).toBeVisible();
    await switcher.getByTestId("feature-run-switch-session").click();
    await expect(planTile(page).getByTestId("plan-sidebar")).toBeVisible();
    await switcher.getByTestId("feature-run-switch-dirty-run").click();
    await expect(planTile(page).getByTestId("plan-sidebar")).toHaveCount(0);
    await expect(planTile(page).getByTestId("plan-tab-log")).toBeVisible();
    // A clean folder: no warning.
    await page.evaluate(() => (window as unknown as W).__WS_BACKEND__.setDirtyForTests("/repos/workstreams", false));
    const clean = await start("Clean run");
    await expect(clean).toHaveCount(0);
    expect(await page.getByTestId("workstream-item").count()).toBe(before);
  });

  test("AT-5: the stages run in order in one resumed session, and Skip skips", async ({ page }) => {
    const started = await startRun(page, { gates: allOff, skip: { validate: true }, events: [{ id: "after-v", when: "after:validate", text: "Note it." }] });
    await until(page, started.id, (r) => r.status === "done");
    const all = await spawns(page, started.id);
    expect(all.map((s) => s.stage)).toEqual(["grill", "plan", "implement", "review"]);
    expect(all.filter((s) => sessionArg(s).startsWith("--session-id="))).toHaveLength(1);
    expect(all.map(sessionArg)).toEqual([`--session-id=${started.sessionId}`, ...Array(3).fill(`--resume=${started.sessionId}`)]);
    expect(all[0].prompt).toContain("grill-me");
    expect(all[1].prompt).toContain("after-grill");
    expect(all[2].prompt).toContain("todo id in each commit message");
    expect(all[3].prompt).toContain("adversarial-review");
    const detail = await run(page, started.id);
    expect(detail.run.engine.stages.validate).toBe("skipped");
    expect(detail.log.some((e) => e.text.includes("after-v"))).toBe(false);
    await viewRun(page, "run");
    await expect(planTile(page).getByTestId("stage-validate")).toHaveAttribute("data-state", "skipped");
    await planTile(page).getByTestId("plan-tab-log").click();
    await expect(planTile(page).getByTestId("run-log-heading")).toHaveText(["Idea", "Grill", "Spec · Acceptance · Plan", "Implement", "Review", "Validate", "Ship"]);
  });

  test("AT-7: a grill gate waits for me everywhere I look, and Answer mode continues it", async ({ page }) => {
    await script(page, [{ stage: "plan", outcome: "hold" }]);
    await openWorkstream(page, "workstreams");
    await planTile(page).getByTestId("new-feature-run").click();
    const dialog = page.getByRole("dialog", { name: "New feature run" });
    await dialog.getByLabel("What do you want built?").fill("Gate me");
    await dialog.getByTestId("feature-run-start").click();
    await expect(planTile(page).getByTestId("stage-grill")).toHaveAttribute("data-state", "waiting");
    await expect(planTile(page).getByTestId("stage-state-grill")).toHaveText("waiting for you");
    const banner = planTile(page).getByTestId("feature-run-waiting-banner");
    await expect(banner.getByTestId("feature-run-banner-title")).toHaveText("Waiting for you: Grill");
    for (const label of ["Open Answer mode", "Request changes", "Stop run"]) await expect(banner.getByRole("button", { name: label })).toBeVisible();
    const [started] = await backendCall<FeatureRun[]>(page, (b) => b.listFeatureRuns());
    await expect(page.getByTestId(`ws-run-badge-${started.childWorkstreamId}`)).toHaveText("needs you");
    const inbox = await backendCall<{ agent_messages: Array<{ level: string; title: string }> }>(page, (b) => b.getPrInbox());
    expect(inbox.agent_messages.filter((m) => m.level === "needs-you")).toHaveLength(1);
    const threads = await backendCall<Array<{ tileId: string; messages: unknown[] }>>(page, (b) => b.companionListSessions());
    expect(threads.find((t) => t.tileId === `feature-run:${started.id}`)?.messages).toHaveLength(1);
    await banner.getByRole("button", { name: "Open Answer mode" }).click();
    await expect(planTile(page).getByTestId("grill-answer-view")).toBeVisible();
    await planTile(page).getByTestId("grill-finish").click();
    await expect(planTile(page).getByTestId("grill-finish-confirm")).toContainText("The run continues.");
    await planTile(page).getByTestId("grill-finish-ok").click();
    await expect(planTile(page).getByTestId("stage-plan")).toHaveAttribute("data-state", "running");
    await expect(planTile(page).getByTestId("feature-run-waiting-banner")).toHaveCount(0);
  });

  test("AT-8: approving acceptance, requesting changes and stopping", async ({ page }) => {
    await script(page, [{ stage: "implement", outcome: "hold" }]);
    const started = await startRun(page, { gates: { ...allOff, acceptance: true } });
    await until(page, started.id, (r) => r.engine.gate?.kind === "acceptance");
    await viewRun(page, "run");
    const banner = planTile(page).getByTestId("feature-run-waiting-banner");
    await banner.getByRole("button", { name: "Request changes" }).click();
    await banner.getByLabel("What should change?").fill("Add a test for the empty state");
    await banner.getByRole("button", { name: "Send changes" }).click();
    await expect.poll(async () => (await spawns(page, started.id)).length).toBe(3);
    const changed = (await spawns(page, started.id))[2];
    expect(changed.stage).toBe("plan");
    expect(sessionArg(changed)).toBe(`--resume=${started.sessionId}`);
    expect(changed.prompt).toContain("Add a test for the empty state");
    await expect(planTile(page).getByTestId("feature-run-banner-title")).toHaveText("Waiting for you: Acceptance tests");
    await planTile(page).getByRole("button", { name: "Open Acceptance Review" }).click();
    await planTile(page).getByTestId("acceptance-approve-run").click();
    await expect(planTile(page).getByTestId("stage-implement")).toHaveAttribute("data-state", "running");
    // A second run, stopped at a gate: its worktree and branch stay.
    const second = await startRun(page, { name: "second", where: "new_worktree", gates: { ...allOff, grill: true } });
    await until(page, second.id, (r) => r.status === "waiting");
    await page.locator('[data-testid="workstream-item"]', { hasText: "feature: second" }).click();
    await planTile(page).getByRole("button", { name: "Stop run" }).click();
    await until(page, second.id, (r) => r.status === "stopped");
    expect(await backendCall<Array<{ branch: string }>>(page, (b) => b.featureRunWorktreesForTests())).toContainEqual(expect.objectContaining({ branch: "feature/second" }));
  });

  test("AT-9: with the grill gate off, the agent takes every recommendation, Blocking included", async ({ page }) => {
    await script(page, [{ stage: "plan", outcome: "hold" }]);
    const started = await startRun(page, { gates: allOff });
    await until(page, started.id, (r) => r.engine.running?.stage === "plan");
    const [grill, plan] = await spawns(page, started.id);
    expect(grill.prompt).toMatch(/every question yourself with its Recommendation, Blocking questions included/);
    expect(grill.prompt).toContain("`reco (auto)`");
    expect(plan.stage).toBe("plan");
    expect((await run(page, started.id)).run.engine.gate).toBeNull();
  });

  test("AT-10: the agent asks me, or decides by itself when I turned asking off", async ({ page }) => {
    await script(page, ["ask-on", "ask-off"].map((name) => ({ run: name, stage: "implement" as const, outcome: "needs_input" as const, text: "NEEDS INPUT: Should Retry reuse the quality?", times: 1 })));
    const a = await startRun(page, { name: "ask-on", gates: allOff });
    await until(page, a.id, (r) => r.engine.gate?.kind === "question");
    await viewRun(page, "ask-on");
    const banner = planTile(page).getByTestId("feature-run-waiting-banner");
    await expect(banner).toContainText("Should Retry reuse the quality?");
    await banner.getByLabel("Your answer").fill("Reuse it");
    await banner.getByRole("button", { name: "Send answer" }).click();
    await until(page, a.id, (r) => r.status === "done");
    const resumed = (await spawns(page, a.id)).find((s) => s.prompt.includes("Reuse it"))!;
    expect(resumed.stage).toBe("implement");
    expect(sessionArg(resumed)).toBe(`--resume=${a.sessionId}`);

    const b = await startRun(page, { name: "ask-off", gates: allOff, agentMayAsk: false });
    await until(page, b.id, (r) => r.status === "done");
    const detail = await run(page, b.id);
    expect(detail.log.some((e) => e.kind === "assumption" && e.text.includes("Should Retry reuse the quality?"))).toBe(true);
    expect((await spawns(page, b.id)).every((s) => s.prompt.includes("decide and state your assumption"))).toBe(true);
    await planTile(page).getByTestId("feature-run-switch-ask-off").click();
    await expect(planTile(page).getByTestId("feature-run-waiting-banner")).toHaveCount(0);
  });

  test("AT-11: a crash retries once, then stops at a failure gate", async ({ page }) => {
    await script(page, [{ stage: "implement", outcome: "crash", times: 2 }]);
    const started = await startRun(page, { gates: allOff, events: [{ id: "notify-fail", when: "run:fail", text: "Tell me it failed." }] });
    await until(page, started.id, (r) => r.status === "failed");
    await expect.poll(async () => (await spawns(page, started.id)).filter((s) => s.eventId === "notify-fail").length).toBe(1);
    const all = await spawns(page, started.id);
    expect(all.filter((s) => s.stage === "implement" && s.kind === "turn")).toHaveLength(2);
    await viewRun(page, "run");
    const banner = planTile(page).getByTestId("feature-run-failure-banner");
    await expect(banner.getByTestId("feature-run-banner-title")).toHaveText("The Implement stage failed");
    for (const label of ["Retry stage", "Resume with instructions", "Stop run"]) await expect(banner.getByRole("button", { name: label })).toBeVisible();
    await banner.getByLabel("Instructions for the agent").fill("Use the smaller fixture");
    await banner.getByRole("button", { name: "Resume with instructions" }).click();
    await until(page, started.id, (r) => r.status === "done");
    const resumed = (await spawns(page, started.id)).find((s) => s.prompt.includes("Use the smaller fixture"))!;
    expect(sessionArg(resumed)).toBe(`--resume=${started.sessionId}`);
  });

  test("AT-12: Kill stage stops the process and doesn't fire the failure prompts", async ({ page }) => {
    await script(page, [{ stage: "implement", outcome: "hang" }]);
    const started = await startRun(page, { gates: allOff, events: [{ id: "notify-fail", when: "run:fail", text: "Tell me." }] });
    await viewRun(page, "run");
    await expect(planTile(page).getByTestId("stage-implement")).toHaveAttribute("data-state", "running");
    await planTile(page).getByTestId("feature-run-kill").click();
    await expect(planTile(page).getByTestId("stage-implement")).toHaveAttribute("data-state", "failed");
    await expect(planTile(page).getByTestId("feature-run-banner-title")).toHaveText("You killed the Implement stage");
    for (const label of ["Retry stage", "Resume with instructions", "Stop run"]) await expect(planTile(page).getByRole("button", { name: label })).toBeVisible();
    const kills = await backendCall<Array<{ runId: string; pid: number }>>(page, (b) => b.featureRunKillsForTests());
    const implement = (await spawns(page, started.id)).find((s) => s.stage === "implement")!;
    expect(kills).toEqual([{ runId: started.id, pid: implement.pid }]);
    expect((await spawns(page, started.id)).some((s) => s.eventId === "notify-fail")).toBe(false);
    await expect(planTile(page).getByTestId("feature-run-kill")).toHaveCount(0);
  });

  test("AT-13: event prompts run on their triggers, in the run's session, and chain", async ({ page }) => {
    const events: FeatureRunConfig["events"] = [
      { id: "draft-pr", when: "after:plan", text: "Create a draft PR." },
      { id: "push", when: "run:finish", text: "Push the branch." },
      { id: "apk", when: "event:push", text: "Build the APK." },
      { id: "notes", when: "after:implement", text: "Write notes." },
    ];
    const started = await startRun(page, { gates: allOff, events });
    await until(page, started.id, (r) => r.status === "done");
    const all = await spawns(page, started.id);
    expect(all.map((s) => s.eventId ?? s.stage)).toEqual(["grill", "plan", "draft-pr", "implement", "notes", "review", "validate", "push", "apk"]);
    expect(all.slice(1).every((s) => sessionArg(s) === `--resume=${started.sessionId}`)).toBe(true);
    for (const e of events) expect(all.find((s) => s.eventId === e.id)!.prompt.startsWith(e.text)).toBe(true);

    await script(page, [{ eventId: "push", outcome: "crash" }]);
    const failing = await startRun(page, { name: "failing", gates: allOff, events });
    await until(page, failing.id, (r) => r.status === "failed");
    expect((await spawns(page, failing.id)).some((s) => s.eventId === "apk")).toBe(false);
    expect((await run(page, failing.id)).run.engine.gate?.kind).toBe("failure");
  });

  test("AT-14: the config refuses chain cycles and bad ids, and renaming keeps chains", async ({ page }) => {
    await openWorkstream(page, "workstreams");
    await planTile(page).getByTestId("new-feature-run").click();
    const dialog = page.getByRole("dialog", { name: "New feature run" });
    await dialog.getByLabel("What do you want built?").fill("Chains");
    const idAt = (i: number) => dialog.getByLabel("Event prompt id").nth(i);
    const whenAt = (i: number) => dialog.getByLabel("When", { exact: true }).nth(i);
    const textAt = (i: number) => dialog.getByLabel("Prompt", { exact: true }).nth(i);
    for (const [i, id, text] of [[0, "a", "First."], [1, "b", "Second."]] as const) {
      await dialog.getByTestId("feature-run-add-event").click();
      await idAt(i).fill(id);
      await textAt(i).fill(text);
    }
    await whenAt(0).selectOption("run:finish");
    await whenAt(1).selectOption("event:a");
    await whenAt(0).selectOption("event:b");
    await dialog.getByTestId("feature-run-start").click();
    await expect(dialog.getByTestId("feature-run-config-errors")).toContainText("These event prompts chain in a cycle: a → b → a");
    await expect(dialog).toBeVisible();
    await whenAt(0).selectOption("run:finish");
    await dialog.getByTestId("feature-run-add-event").click();
    await idAt(2).fill("");
    await expect(dialog.getByTestId("feature-run-config-errors")).toContainText("Every event prompt needs an id.");
    await idAt(2).fill("b");
    await expect(dialog.getByTestId("feature-run-config-errors")).toContainText("The id b is used twice.");
    await dialog.getByRole("button", { name: "Remove b" }).nth(1).click();
    await idAt(0).fill("first");
    await expect(whenAt(1)).toHaveValue("event:first");
    await expect(whenAt(1).locator("option:checked")).toHaveText("after event prompt first");
    for (const id of ["draft-pr", "push", "ready", "deploy", "phone-summary"]) await dialog.getByTestId(`feature-run-quick-${id}`).click();
    await expect(dialog.getByTestId("feature-run-event-row")).toHaveCount(7);
    for (let i = 2; i < 7; i++) await expect(textAt(i)).not.toHaveValue("");
  });

  test("AT-15: phone notifications follow the setting; the Inbox always gets gates", async ({ page }) => {
    const settings = [["n-none", "none", 0], ["n-finish", "finish", 2], ["n-every", "every", 3]] as const;
    await script(page, settings.map(([name]) => ({ run: name, stage: "implement" as const, outcome: "crash" as const, times: 2 })));
    for (const [name, phone, expected] of settings) {
      const started = await startRun(page, { name, phone, gates: { ...allOff, grill: true } });
      await until(page, started.id, (r) => r.engine.gate?.kind === "grill");
      await page.evaluate(async (id) => { const b = (window as unknown as W).__WS_BACKEND__; return b.featureRunApprove(id, (await b.getFeatureRun(id)).run.engine.gate!.id); }, started.id);
      await until(page, started.id, (r) => r.status === "failed");
      await page.evaluate(async (id) => { const b = (window as unknown as W).__WS_BACKEND__; return b.featureRunRetryStage(id, (await b.getFeatureRun(id)).run.engine.gate!.id); }, started.id);
      await until(page, started.id, (r) => r.status === "done");
      const threads = await backendCall<Array<{ tileId: string; messages: unknown[] }>>(page, (b) => b.companionListSessions());
      expect(threads.find((t) => t.tileId === `feature-run:${started.id}`)?.messages.length ?? 0).toBe(expected);
      const inbox = await backendCall<{ agent_messages: Array<{ level: string; title: string }> }>(page, (b) => b.getPrInbox());
      expect(inbox.agent_messages.filter((m) => m.level === "needs-you" && m.title.includes(`“${name}”`))).toHaveLength(2);
    }
  });

  test("AT-17: editing the config mid-run affects only what hasn't started", async ({ page }) => {
    await script(page, [{ stage: "implement", outcome: "hold" }]);
    const started = await startRun(page, { gates: { ...allOff, ship: true } });
    await until(page, started.id, (r) => r.engine.running?.stage === "implement");
    await viewRun(page, "run");
    await planTile(page).getByTestId("plan-tab-config").click();
    const tab = planTile(page).getByTestId("run-config-tab");
    await tab.getByRole("switch", { name: "Before ship — I approve the result" }).click();
    await tab.getByTestId("feature-run-add-event").click();
    await tab.getByLabel("Event prompt id").fill("review-note");
    await tab.getByLabel("When", { exact: true }).selectOption("after:review");
    await tab.getByLabel("Prompt", { exact: true }).fill("Note the review.");
    await tab.getByTestId("run-config-save").click();
    await expect.poll(async () => (await run(page, started.id)).log.filter((e) => e.kind === "config" && e.stage === "implement").length).toBe(2);
    expect((await spawns(page, started.id)).filter((s) => s.stage === "implement")).toHaveLength(1);
    await page.evaluate((id) => (window as unknown as W).__WS_BACKEND__.featureRunReleaseForTests(id), started.id);
    await until(page, started.id, (r) => r.status === "done");
    const all = await spawns(page, started.id);
    expect(all.map((s) => s.eventId ?? s.stage)).toEqual(["grill", "plan", "implement", "review", "review-note", "validate"]);
    expect((await run(page, started.id)).log.some((e) => e.text.includes("Waiting for you: Before ship"))).toBe(false);
  });

  test("AT-18: the stage strip shows a run's progress and opens the right tab", async ({ page }) => {
    const started = await startRun(page, { gates: { grill: true, acceptance: true, plan: false, ship: true } });
    await until(page, started.id, (r) => r.engine.gate?.kind === "grill");
    await page.evaluate(async (id) => { const b = (window as unknown as W).__WS_BACKEND__; return b.featureRunApprove(id, (await b.getFeatureRun(id)).run.engine.gate!.id); }, started.id);
    await until(page, started.id, (r) => r.engine.gate?.kind === "acceptance");
    await viewRun(page, "run");
    const expected = { idea: "done", grill: "done", plan: "waiting", implement: "not_started", review: "not_started", validate: "not_started", ship: "not_started" };
    for (const [stage, state] of Object.entries(expected)) expect(await stageState(page, stage)).toBe(state);
    await expect(planTile(page).getByTestId("stage-state-plan")).toHaveText("waiting for you");
    await expect(planTile(page).getByTestId("stage-gate-mark-ship")).toBeVisible();
    const tabs = { idea: "overview", grill: "grill", plan: "acceptance", implement: "graph", review: "log", validate: "acceptance", ship: "changes" };
    for (const [stage, tab] of Object.entries(tabs)) {
      await planTile(page).getByTestId(`stage-${stage}`).click();
      await expect(planTile(page).getByTestId(`plan-tab-${tab}`)).toHaveAttribute("aria-selected", "true");
    }
  });

  test("AT-19: the strip is inferred for an interactive feature", async ({ page }) => {
    await page.evaluate(() => {
      const b = (window as unknown as W).__WS_BACKEND__;
      b.seedSessionFeatures("e2e-session", {
        features: [{
          name: "diagram-prompt-image", hasGrillMe: true, hasPlan: true, grillMePath: "/s/files/features/diagram-prompt-image/grill-me.md",
          planPath: "/s/files/features/diagram-prompt-image/plan.md", planId: "dpi-plan", planTitle: "Diagram prompt image", planStatus: "active",
          planCreatedAt: "2026-12-01T10:00:00.000Z", derivedStatus: "active", todosTotal: 23, todosDone: 14, todosInProgress: 1, todosBlocked: 0,
          lastTouchedAt: "2026-12-01T10:00:00.000Z",
        }],
        currentPlanId: "dpi-plan",
      });
    });
    await openWorkstream(page, "workstreams");
    const tile = planTile(page);
    await expect(tile.getByTestId("stage-implement")).toHaveAttribute("data-state", "running");
    await expect(tile.getByTestId("stage-state-implement")).toHaveText("in progress · 14/23");
    const expected = { idea: "done", grill: "done", plan: "done", review: "not_started", validate: "not_started", ship: "not_started" };
    for (const [stage, state] of Object.entries(expected)) await expect(tile.getByTestId(`stage-${stage}`)).toHaveAttribute("data-state", state);
    await expect(tile.getByTestId("feature-run-kill")).toHaveCount(0);
    await expect(tile.locator('[data-testid^="stage-gate-mark-"]')).toHaveCount(0);
  });

  test("AT-20: the Log, Changes and Overview tabs tell the story of a run", async ({ page }) => {
    await page.evaluate(() => (window as unknown as W).__WS_BACKEND__.seedDiffFiles([{ path: "CONTRIBUTING.md", status: "A" }, { path: "README.md", status: "M" }]));
    await script(page, [{ stage: "implement", outcome: "crash", times: 1 }]);
    const started = await startRun(page, { gates: { ...allOff, grill: true }, events: [{ id: "draft-pr", when: "after:plan", text: "Create a draft PR." }] });
    await until(page, started.id, (r) => r.engine.gate?.kind === "grill");
    await page.evaluate(async (id) => {
      const b = (window as unknown as W).__WS_BACKEND__;
      const { run } = await b.getFeatureRun(id);
      await b.featureRunUpdateConfig(id, { ...run.config, phone: "finish" });
      await b.featureRunApprove(id, (await b.getFeatureRun(id)).run.engine.gate!.id);
    }, started.id);
    await until(page, started.id, (r) => r.status === "done");
    await viewRun(page, "run");
    await planTile(page).getByTestId("plan-tab-log").click();
    const log = planTile(page).getByTestId("run-log");
    await expect(log.getByTestId("run-log-heading")).toHaveText(["Idea", "Grill", "Spec · Acceptance · Plan", "Implement", "Review", "Validate", "Ship"]);
    const tools = log.getByTestId("run-log-tools");
    expect(await tools.count()).toBeGreaterThanOrEqual(5);
    expect(await tools.evaluateAll((els) => els.every((e) => !(e as HTMLDetailsElement).open))).toBe(true);
    for (const kind of ["gate", "event", "error", "config", "message"]) await expect(log.locator(`[data-testid="run-log-entry"][data-kind="${kind}"]`).first()).toBeVisible();
    await expect(log.getByText("You approved: Grill.")).toBeVisible();
    await planTile(page).getByTestId("plan-tab-changes").click();
    await expect(planTile(page).getByTestId("run-changes")).toContainText("Repo Explorer diff view");
    await expect(planTile(page).getByTestId("run-changes").getByTestId("diff-file-name")).toHaveText(["CONTRIBUTING.md", "README.md"]);
    await planTile(page).getByTestId("plan-tab-overview").click();
    const overview = planTile(page).getByTestId("run-overview");
    await expect(overview.getByTestId("run-field-idea")).toHaveText("Add a CONTRIBUTING.md");
    await expect(overview.getByTestId("run-field-code")).toContainText("this workstream's folder");
    await expect(overview.getByTestId("run-field-model")).toHaveText("Project default");
    await expect(overview.getByTestId("run-field-session")).toContainText(started.sessionId);
    for (const field of ["todos", "review", "acceptance", "commits"]) await expect(overview.getByTestId(`run-field-${field}`)).toBeVisible();
    await expect(overview.getByTestId("run-field-review")).toHaveText("passed");
    await expect(overview.getByTestId("run-overview-gates")).toContainText("Before ship");
    await expect(overview.getByTestId("run-overview-event-prompts")).toContainText("draft-pr");
  });

  test("AT-21: several runs at once, each with its own model settings", async ({ page }) => {
    await script(page, [{ stage: "grill", outcome: "hold", times: 2 }]);
    const a = await startRun(page, { name: "run-a", gates: allOff });
    const b = await startRun(page, { name: "run-b", gates: allOff, model: "claude-opus-5.5", stageModels: { review: "gpt-6.2-sol" } });
    await until(page, a.id, (r) => r.engine.running?.stage === "grill");
    await until(page, b.id, (r) => r.engine.running?.stage === "grill");
    expect([(await run(page, a.id)).run.status, (await run(page, b.id)).run.status]).toEqual(["running", "running"]);
    for (const id of [a.id, b.id]) await page.evaluate((i) => (window as unknown as W).__WS_BACKEND__.featureRunReleaseForTests(i), id);
    await until(page, a.id, (r) => r.status === "done");
    await until(page, b.id, (r) => r.status === "done");
    const model = (s: FeatureRunSpawn) => (s.args.includes("--model") ? s.args[s.args.indexOf("--model") + 1] : null);
    expect((await spawns(page, a.id)).map(model)).toEqual([null, null, null, null, null]);
    const bSpawns = await spawns(page, b.id);
    expect(bSpawns.map((s) => [s.stage, model(s)])).toEqual([["grill", "claude-opus-5.5"], ["plan", "claude-opus-5.5"], ["implement", "claude-opus-5.5"], ["review", "gpt-6.2-sol"], ["validate", "claude-opus-5.5"]]);
    for (const id of [a.id, b.id]) expect((await spawns(page, id)).find((s) => s.stage === "review")!.prompt).toContain("other model family");
  });

  test("review round 1: a gate's Inbox item is kept while muted and opening it focuses the run", async ({ page }) => {
    await backendCall(page, (b) => b.setInboxMute(true));
    const started = await startRun(page, { name: "focus-me", gates: { ...allOff, plan: true } });
    await until(page, started.id, (r) => r.engine.gate?.kind === "plan");
    await openWorkstream(page, "other");
    const inbox = await backendCall<{ agent_messages: Array<{ id: string; body: string }> }>(page, (b) => b.getPrInbox());
    const item = inbox.agent_messages.find((m) => m.body.includes(`(feature-run:${started.id})`))!;
    expect(item).toBeTruthy();
    await page.getByTestId("pr-inbox-button").click();
    await page.getByTestId(`agent-message-open-${item.id}`).click();
    await expect(planTile(page)).toHaveAttribute("data-run-id", started.id);
    await expect(planTile(page).getByText("Waiting for you").first()).toBeVisible();
  });

  test("review round 2: a CLI-started run's Inbox item opens a new Plan tile on the run", async ({ page }) => {
    // A run started from the CLI in a workstream with no Plan tile.
    const wsId = await page.evaluate(async () => {
      const b = (window as unknown as W).__WS_BACKEND__;
      const ws = (await b.listWorkstreams()).find((w) => w.name === "other")!;
      for (const t of await b.listTiles(ws.id)) if (t.tile_type === "plan") await b.deleteTile(t.id);
      return ws.id;
    });
    const started = await page.evaluate(async (ws) => {
      const config: FeatureRunConfig = {
        idea: "From the CLI", name: "from-cli", model: null, stageModels: {}, where: "folder",
        gates: { grill: true, acceptance: false, plan: false, ship: false }, agentMayAsk: true, phone: "every", skip: {}, events: [],
      };
      return (window as unknown as W).__WS_BACKEND__.startFeatureRun(ws, null, config);
    }, wsId);
    await until(page, started.id, (r) => r.engine.gate?.kind === "grill");
    const inbox = await backendCall<{ agent_messages: Array<{ id: string; body: string; available: boolean }> }>(page, (b) => b.getPrInbox());
    const item = inbox.agent_messages.find((m) => m.body.includes(`(feature-run:${started.id})`))!;
    expect(item.available).toBe(true);
    await openWorkstream(page, "workstreams");
    await page.getByTestId("pr-inbox-button").click();
    await page.getByTestId(`agent-message-open-${item.id}`).click();
    await expect(page.locator(`[data-testid="plan-tile"][data-run-id="${started.id}"]`)).toBeVisible();
    const plans = await page.evaluate(async (ws) => (await (window as unknown as W).__WS_BACKEND__.listTiles(ws)).filter((t) => t.tile_type === "plan").length, wsId);
    expect(plans).toBe(1);
  });

  test("AT-22: stages follow the repo's own rules about pushing", async ({ page }) => {
    const started = await startRun(page, { gates: { grill: true, acceptance: true, plan: true, ship: true }, events: [{ id: "push", when: "run:finish", text: "Push the branch and open a PR." }] });
    for (let i = 0; i < 4; i++) {
      await until(page, started.id, (r) => r.status === "waiting");
      await page.evaluate(async (id) => { const b = (window as unknown as W).__WS_BACKEND__; return b.featureRunApprove(id, (await b.getFeatureRun(id)).run.engine.gate!.id); }, started.id);
    }
    await until(page, started.id, (r) => r.status === "done");
    const stagePrompts = (await spawns(page, started.id)).filter((s) => s.kind === "turn").map((s) => s.prompt);
    expect(stagePrompts.length).toBeGreaterThanOrEqual(6);
    for (const prompt of stagePrompts) expect(prompt).not.toMatch(/\bpush|\bPRs?\b|pull request|deploy/i);
  });
});
