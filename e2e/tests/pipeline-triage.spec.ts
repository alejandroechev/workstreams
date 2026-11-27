/**
 * Headless triage of failure reports (ADR 047), in the browser build: the
 * in-memory backend plays Azure DevOps, git, the native poller
 * (finishPipelineRun, runDigestPass) and the headless Copilot run (each
 * start is logged in triageSpawns; finishTriage ends it with an answer, an
 * exit code or a timeout) on a clock the spec drives. Covers AT-4 to AT-8 of
 * files/features/pipeline-failure-reports-and-triage/acceptance.md; the native
 * halves (the real process, its 60-minute kill, the prompt text, worktree
 * cleanup by path) are pipeline_triage tests, and AT-9 is agent_cli_scenario.rs.
 */
import { test, expect, type Page } from "@playwright/test";
import type { MemoryBackend } from "../../src/backend/memory-backend";
import type { AdoRepoRef } from "../../src/domain/pipeline-inbox";
import type { PipelineDigest } from "../../src/domain/pipeline-digest";
import type { TriageEntry } from "../../src/domain/pipeline-triage";

const MC: AdoRepoRef = { id: "mc-guid", kind: "azure", organization: "skype", project: "SCC", name: "media_components" };
const MC_REMOTE = "https://dev.azure.com/skype/SCC/_git/media_components";
const SNAPSHOT = { timeout: 12_000 };
/** The configured Copilot command; a triage runs it exactly as it is. */
const CONFIGURED = "my-copilot --yolo";

type Spawn = { id: string; program: string; args: string[]; cwd: string };
type SpecWindow = { __WS_BACKEND__: MemoryBackend; __DIGEST_NOW__: number; __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> };

async function start(page: Page, projects: Array<{ name: string; git_remote: string | null }> = [], extraWorkstreams: string[] = []) {
  await page.addInitScript((seed) => {
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: {
        get_setting: (args: Record<string, unknown>) => (args.key === "app.copilot_command" ? seed.command : null),
        set_setting: () => null,
      },
      __WS_DEMO_SEED__: {
        projects: seed.projects.map((p, i) => ({ ...p, directory: `/demo/${i}` })),
        workstreams: [{ name: "Read chunks", directory: "/demo/read-chunks", loaded: true },
          ...seed.extra.map((name) => ({ name, directory: "/demo/old", loaded: false }))],
      },
    });
  }, { projects, command: CONFIGURED, extra: extraWorkstreams });
  await page.goto("/");
  await page.getByTestId("workstream-item").filter({ hasText: "Read chunks" }).click();
  await page.evaluate(() => {
    const w = window as unknown as SpecWindow;
    w.__DIGEST_NOW__ = new Date(2100, 2, 1, 8, 0).getTime();
    w.__WS_BACKEND__.setDigestClock(() => new Date(w.__DIGEST_NOW__));
  });
}

const setNow = (page: Page, d: number, h: number, m = 0) =>
  page.evaluate(([d, h, m]) => { (window as unknown as SpecWindow).__DIGEST_NOW__ = new Date(2100, 2, d, h, m).getTime(); }, [d, h, m]);
const localIso = (page: Page, d: number, h: number, m = 0) =>
  page.evaluate(([d, h, m]) => new Date(2100, 2, d, h, m).toISOString(), [d, h, m]);

const call = <T,>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => {
    const b = (window as unknown as SpecWindow).__WS_BACKEND__ as unknown as Record<string, (...a: unknown[]) => unknown>;
    return b[fn](...args);
  }, { fn, args }) as Promise<T>;

/** A Failure-report pipeline every 4 hours (from day 1 08:00), Triage on unless said. */
async function reporting(page: Page, id: number, name: string, { triage = true, repo = null as AdoRepoRef | null } = {}) {
  await call(page, "seedPipelineDefinition", { organization: "skype", project: "SCC", definition_id: id, name, repository: repo, default_branch: "main" });
  const watch = (await call<{ id: string }>(page, "addPipelineWatch", `https://dev.azure.com/skype/SCC/_build?definitionId=${id}`, "failure_report")).id;
  await call(page, "setPipelineReportSchedule", watch, "4h");
  if (triage) await call(page, "setPipelineTriage", watch, "on");
  return watch;
}

async function fail(page: Page, watchId: string, ids: number[], d = 1, h = 10) {
  for (const [i, id] of ids.entries()) {
    await call(page, "finishPipelineRun", watchId, { id, number: `2100.${id}`, result: "failed", branch: "main", finished_at: await localIso(page, d, h, i), commit: `sha${id}`, step: `Step ${id}` });
  }
}

const inbox = (page: Page) => call<{ pipeline_digests: PipelineDigest[]; pipeline_triages: TriageEntry[]; pipeline_items: Array<{ id: string }>; pipelines: Array<{ id: string; last_triage: { id: string; status: string } | null; triages: unknown[] }> }>(page, "getPrInbox");
const inboxCount = async (page: Page) => { const s = await inbox(page); return s.pipeline_digests.length + s.pipeline_triages.length + s.pipeline_items.length; };
const spawns = (page: Page) => call<Spawn[]>(page, "triageSpawns");
const workstreams = (page: Page) => call<Array<{ id: string; name: string; workstream_type: string; directory: string }>>(page, "listWorkstreams");
const sessionSpawns = (page: Page) =>
  page.evaluate(() => ((window as unknown as SpecWindow).__WS_INVOKE_LOG__ ?? [])
    .filter((e) => e.cmd === "spawn_copilot_session").map((e) => e.args as { tileId: string; cwd: string; resumeSessionId: string | null }));
const activeName = (page: Page) => page.locator('[data-testid="workstream-item"][data-active="true"]');

/** CI-Main (linked to media_components) with a first triage that said NO_ISSUE: agent pool outage. */
async function triagedOnce(page: Page) {
  await start(page, [{ name: "media_components", git_remote: MC_REMOTE }]);
  const ci = await reporting(page, 1, "CI-Main", { repo: MC });
  await fail(page, ci, [1]);
  await setNow(page, 1, 12);
  await call(page, "runDigestPass");
  await call(page, "finishTriage", (await spawns(page))[0].id, { answer: "VERDICT: NO_ISSUE\nagent pool outage" });
  return ci;
}

test("AT-4: with Triage on, a due report becomes one headless run in a hidden worktree, and nothing reaches the Inbox", async ({ page }) => {
  const ci = await triagedOnce(page);
  await call(page, "seedPipelineDefinition", { organization: "skype", project: "SCC", definition_id: 2, name: "Nightly", default_branch: "main" });
  const nightly = (await call<{ id: string }>(page, "addPipelineWatch", "https://dev.azure.com/skype/SCC/_build?definitionId=2", "failures")).id;
  const before = { inbox: await inboxCount(page), workstreams: (await workstreams(page)).length };
  await fail(page, ci, [11, 12, 13], 1, 13);
  await setNow(page, 1, 16);
  await call(page, "runDigestPass");
  expect(await inboxCount(page)).toBe(before.inbox);
  expect((await workstreams(page)).length).toBe(before.workstreams);
  const all = await spawns(page);
  expect(all).toHaveLength(2);
  const spawn = all[1];
  expect(spawn.program).toBe("my-copilot");
  expect(spawn.args.slice(0, 2)).toEqual(["--yolo", "-p"]);
  expect(spawn.args.slice(3)).toEqual([expect.stringMatching(/^--session-id=[0-9a-f-]{36}$/), "--no-ask-user", "--output-format", "json"]);
  expect(spawn.cwd).toBe(`${await page.evaluate(() => (window as unknown as SpecWindow).__WS_BACKEND__.triageRoot)}/${spawn.id}`);
  expect((await workstreams(page)).some((w) => w.directory === spawn.cwd)).toBe(false);
  expect((await call<Array<{ repo: string; base: string }>>(page, "triageWorktreeRequests"))[1]).toMatchObject({ repo: "/demo/0", base: "origin/main" });
  const prompt = spawn.args[2];
  const fence = prompt.slice(prompt.indexOf("```text"), prompt.lastIndexOf("```"));
  for (const id of [11, 12, 13]) expect(fence).toContain(`(id ${id})`);
  expect(fence).toContain("3 of 3 runs failed");
  expect(fence).toContain("VERDICT: NO_ISSUE. Its summary: agent pool outage");
  expect(prompt).toContain("VERDICT: ISSUE\nVERDICT: NO_ISSUE");
  expect(prompt).toContain("NO_ISSUE only when every failure is transient or already resolved");
  expect(prompt).toContain("Change nothing");

  await page.getByTestId("pipelines-button").click();
  await expect(page.getByTestId(`pipeline-triage-chip-${ci}`)).toHaveText("Triaging…", SNAPSHOT);
  await expect(page.getByTestId(`pipeline-triage-${ci}`)).toHaveValue("on");
  await expect(page.getByTestId(`pipeline-triage-${nightly}`)).toBeDisabled();
});

test("AT-5: NO_ISSUE leaves no trace but a green chip with its summary", async ({ page }) => {
  const ci = await triagedOnce(page);
  await fail(page, ci, [11, 12, 13], 1, 13);
  await setNow(page, 1, 16);
  await call(page, "runDigestPass");
  await page.getByTestId("pipelines-button").click();
  await expect(page.getByTestId(`pipeline-triage-chip-${ci}`)).toHaveText("Triaging…", SNAPSHOT);
  const before = { inbox: await inboxCount(page), workstreams: (await workstreams(page)).length };
  const spawn = (await spawns(page))[1];
  await setNow(page, 1, 16, 6);
  await call(page, "finishTriage", spawn.id, { answer: "VERDICT: NO_ISSUE\nAll three failures were the agent pool outage; passed since." });
  const chip = page.getByTestId(`pipeline-triage-chip-${ci}`);
  await expect(chip).toHaveText(/^No issue · /, SNAPSHOT);
  await expect(chip).toHaveAttribute("data-tone", "green");
  await chip.click();
  const summary = page.getByTestId(`pipeline-triage-summary-${spawn.id}`);
  await expect(summary).toHaveText("All three failures were the agent pool outage; passed since.");
  // Actually on screen, not clipped by the panel: the summary's centre hits the summary itself.
  await expect(summary).toBeInViewport({ ratio: 1 });
  expect(await summary.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  })).toBe(true);
  expect(await inboxCount(page)).toBe(before.inbox);
  await expect(page.getByTestId("pr-inbox-unread")).toHaveCount(0);
  expect((await workstreams(page)).length).toBe(before.workstreams);
  expect(await call<string[]>(page, "triageWorktreeRemovals")).toContain(spawn.cwd);
  const row = (await inbox(page)).pipelines.find((p) => p.id === ci)!;
  expect(row.triages).toHaveLength(2);
});

test("AT-6: ISSUE and inconclusive triages reach the Inbox, and Open in new workstream resumes the session, once", async ({ page }) => {
  await start(page, [{ name: "media_components", git_remote: MC_REMOTE }]);
  const ci = await reporting(page, 1, "CI-Main", { repo: MC });
  const outcomes = [
    { answer: "VERDICT: ISSUE\nUnit test FooTest broke in commit abc123" },
    { exitCode: 1 },
    { answer: "The pool was flaky, probably." },
  ];
  for (const [n, outcome] of outcomes.entries()) {
    await fail(page, ci, [n * 10 + 1, n * 10 + 2], 1, 9 + n * 4);
    await setNow(page, 1, 12 + n * 4);
    await call(page, "runDigestPass");
    await call(page, "finishTriage", (await spawns(page))[n].id, outcome);
    if (n === 0) {
      await page.getByTestId("pipelines-button").click();
      const chip = page.getByTestId(`pipeline-triage-chip-${ci}`);
      await expect(chip).toHaveText(/^Issue found · /, SNAPSHOT);
      await expect(chip).toHaveAttribute("data-tone", "red");
      await chip.click();
      await expect(page.getByTestId(`pipeline-triage-show-${(await spawns(page))[0].id}`)).toBeVisible();
      await page.getByTestId("pipelines-close").click();
    }
  }
  const entries = (await inbox(page)).pipeline_triages;
  expect(entries.map((e) => e.status).sort()).toEqual(["inconclusive", "inconclusive", "issue"]);
  const issue = entries.find((e) => e.status === "issue")!;
  await expect(page.getByTestId("pr-inbox-unread")).toHaveText("3", SNAPSHOT);
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId(`pipeline-triage-title-${issue.id}`)).toHaveText("Issue found — CI-Main");
  await expect(page.getByTestId(`pipeline-triage-summary-${issue.id}`)).toHaveText("Unit test FooTest broke in commit abc123");
  await expect(page.getByTestId(`pipeline-digest-runs-${issue.id}`)).toHaveCount(0);
  for (const e of entries.filter((x) => x.status === "inconclusive")) {
    await expect(page.getByTestId(`pipeline-triage-title-${e.id}`)).toHaveText("Triage inconclusive — CI-Main");
    await expect(page.getByTestId(`pipeline-triage-reason-${e.id}`)).toContainText(/exit code 1|didn't start with VERDICT/);
  }
  const before = (await workstreams(page)).length;
  await page.getByTestId(`pipeline-triage-open-${issue.id}`).click();
  await expect(activeName(page)).toContainText("Triage CI-Main", SNAPSHOT);
  const made = (await workstreams(page)).filter((w) => w.name.startsWith("Triage CI-Main"));
  expect(made).toHaveLength(1);
  expect((await workstreams(page)).length).toBe(before + 1);
  expect([made[0].workstream_type, made[0].directory]).toEqual(["worktree", (await spawns(page))[0].cwd]);
  await expect.poll(async () => (await sessionSpawns(page)).filter((s) => s.resumeSessionId === issue.session_id).length, SNAPSHOT).toBe(1);
  // Again: the same workstream, nothing new.
  await page.getByTestId("workstream-item").filter({ hasText: "Read chunks" }).click();
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId(`pipeline-triage-open-${issue.id}`)).toHaveText("Open workstream", SNAPSHOT);
  await page.getByTestId(`pipeline-triage-open-${issue.id}`).click();
  await expect(activeName(page)).toContainText("Triage CI-Main", SNAPSHOT);
  expect((await workstreams(page)).length).toBe(before + 1);
  expect(await call<unknown[]>(page, "listTiles", made[0].id)).toHaveLength(1);
  await page.getByTestId("pipelines-button").click();
  await expect(page.getByTestId(`pipeline-triage-chip-${ci}`)).toHaveText("Inconclusive", SNAPSHOT);
  await expect(page.getByTestId(`pipeline-triage-chip-${ci}`)).toHaveAttribute("data-tone", "amber");
});

test("AT-7: Triage now replaces Investigate on runs, reports and rows, uncapped; old investigations still open", async ({ page }) => {
  // An investigation workstream from before the upgrade.
  await start(page, [], ["Investigate Runs #2100.901"]);
  await call(page, "setPipelineTriageCap", 0);
  await call(page, "seedPipelineDefinition", { organization: "skype", project: "SCC", definition_id: 9, name: "Runs", default_branch: "main" });
  const runs = (await call<{ id: string }>(page, "addPipelineWatch", "https://dev.azure.com/skype/SCC/_build?definitionId=9", "failures")).id;
  await fail(page, runs, [900, 901]);
  const report = await reporting(page, 2, "Report", { triage: false });
  await fail(page, report, [20]);
  await setNow(page, 1, 12);
  await call(page, "runDigestPass");
  const row = await reporting(page, 3, "Row");
  await fail(page, row, [30], 1, 13);
  // Linked from run 901.
  const old = (await workstreams(page)).find((w) => w.name === "Investigate Runs #2100.901")!;
  const s = await inbox(page);
  const [run900, run901] = ["2100.900", "2100.901"].map((n) => s.pipeline_items.find((i) => (i as unknown as { run_number: string }).run_number === n)!.id);
  await call(page, "seedInvestigation", run901, old.id);
  const before = (await workstreams(page)).length;

  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId(`pipeline-triage-now-${run900}`)).toBeVisible(SNAPSHOT);
  await expect(page.getByRole("button", { name: "Investigate", exact: true })).toHaveCount(0);
  await page.getByTestId(`pipeline-triage-now-${run900}`).click();
  await page.getByTestId(`pipeline-triage-now-${s.pipeline_digests[0].id}`).click();
  await expect.poll(async () => (await spawns(page)).length, SNAPSHOT).toBe(2);
  await page.getByTestId("pr-inbox-close").click();
  await page.getByTestId("pipelines-button").click();
  await page.getByTestId(`pipeline-triage-now-${row}`).click();
  await expect.poll(async () => (await spawns(page)).length, SNAPSHOT).toBe(3);
  for (const id of [runs, report, row]) {
    await expect(page.getByTestId(`pipeline-triage-chip-${id}`)).toHaveText("Triaging…", SNAPSHOT);
  }
  const prompts = (await spawns(page)).map((x) => x.args[x.args.indexOf("-p") + 1]);
  expect([prompts[0].includes("(id 900)"), prompts[1].includes("(id 20)"), prompts[2].includes("(id 30)")]).toEqual([true, true, true]);
  expect((await workstreams(page)).length).toBe(before);
  // The old investigation still opens from its entry.
  await page.getByTestId("pipelines-close").click();
  await page.getByTestId("pr-inbox-button").click();
  await expect(page.getByTestId(`pipeline-investigate-${run901}`)).toHaveText("Open investigation", SNAPSHOT);
  await page.getByTestId(`pipeline-investigate-${run901}`).click();
  await expect(activeName(page)).toContainText("Investigate Runs #2100.901", SNAPSHOT);
});

test("AT-8: one triage per pipeline, the cap set in the header, and nothing while muted", async ({ page }) => {
  await start(page);
  const ids: string[] = [];
  for (let n = 1; n <= 12; n++) ids.push(await reporting(page, n, `P${String(n).padStart(2, "0")}`));
  for (const [n, id] of ids.entries()) await fail(page, id, [100 + n]);
  await setNow(page, 1, 12);
  await call(page, "runDigestPass");
  expect(await spawns(page)).toHaveLength(10);
  expect((await inbox(page)).pipeline_digests).toHaveLength(2);
  // A slot while P's triage runs: nothing; its run waits for the next window.
  const first = (await spawns(page))[0];
  const p = (await inbox(page)).pipelines.find((x) => x.last_triage?.id === first.id)!.id;
  await fail(page, p, [500], 1, 14);
  await setNow(page, 1, 16);
  await call(page, "runDigestPass");
  expect(await spawns(page)).toHaveLength(10);
  expect(await call<unknown[]>(page, "digestRunsFor", p)).toHaveLength(1);
  await call(page, "finishTriage", first.id, { answer: "VERDICT: NO_ISSUE\nflake" });
  // The cap is set in the Pipelines header and used.
  await page.getByTestId("pipelines-button").click();
  const cap = page.getByTestId("pipeline-triage-cap");
  await expect(cap).toHaveValue("10", SNAPSHOT);
  await cap.fill("11");
  await cap.press("Enter");
  await expect.poll(async () => (await call<{ triage_cap: number }>(page, "getPrInbox")).triage_cap, SNAPSHOT).toBe(11);
  await setNow(page, 1, 20);
  await call(page, "runDigestPass");
  const after = await spawns(page);
  expect(after).toHaveLength(11);
  expect(after[10].args.join(" ")).toContain("(id 500)");
  // Muted: no triage starts and nothing is posted.
  await call(page, "setInboxMute", true, null);
  const count = await inboxCount(page);
  await fail(page, p, [600], 1, 21);
  await call(page, "finishTriage", after[10].id, { answer: "VERDICT: NO_ISSUE\nflake" });
  await setNow(page, 2, 0);
  await call(page, "runDigestPass");
  expect(await spawns(page)).toHaveLength(11);
  expect(await inboxCount(page)).toBe(count);
});
