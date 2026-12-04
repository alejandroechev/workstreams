/**
 * Phone replies to a feature run (ADR 049, AT-16 of
 * files/features/feature-runs/acceptance.md). The page talks to the in-memory
 * companion hub (the VITE_E2E seam in main.tsx) and the spec plays the paired
 * phone: it reads each run's published thread and writes signed `message`
 * requests to it, as the phone does when you reply to a notification.
 */
import { test, expect, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import type { CompanionDocument } from "../../src/companion/protocol";
import type { MemoryBackend } from "../../src/backend/memory-backend";
import type { FeatureRunConfig } from "../../src/domain/feature-runs";
import type { FeatureRun } from "../../src/domain/feature-run-engine";

const SECRET: string = JSON.parse(
  readFileSync(new URL("../../src/companion/protocol/fixtures.json", import.meta.url), "utf8"),
).secret;

type PhoneWindow = {
  __WS_COMPANION_PHONE__: {
    read(): CompanionDocument & { laptop: { tiles?: Array<{ tileId: string; linkRevision: string | null }> }; requests: Record<string, { outcome?: { status: string; error?: string } }> };
    change(fn: (d: { requests: Record<string, unknown> }) => void): void;
  };
  __WS_COMPANION_SIGN__: (secret: string, request: unknown) => Promise<string>;
  __WS_BACKEND__: MemoryBackend;
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript((secret) => {
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: { get_setting: () => null, set_setting: () => null },
      __WS_DEMO_SEED__: {
        projects: [{ name: "workstreams", directory: "/repos/workstreams" }],
        workstreams: [{
          name: "workstreams", directory: "/repos/workstreams", project: "workstreams", workstreamType: "base_repo",
          tiles: [{ type: "plan", title: "Plan" }],
        }],
      },
      __WS_COMPANION_E2E__: {
        "companion.enabled": "1",
        "companion.doc_url": "automerge:2CNt9qhcehE1jm8fNB88b6PzuuWh",
        "companion.secret": secret,
        "companion.folder_root": "/phone",
      },
    });
  }, SECRET);
  await page.goto("/");
  await expect(page.getByTestId("workstream-item").first()).toBeVisible();
});

const phone = (page: Page) => page.evaluate(() => (window as unknown as PhoneWindow).__WS_COMPANION_PHONE__.read());

async function startRun(page: Page, over: Partial<FeatureRunConfig>): Promise<FeatureRun> {
  return page.evaluate(async (over) => {
    const b = (window as unknown as PhoneWindow).__WS_BACKEND__;
    const ws = (await b.listWorkstreams())[0];
    const plan = (await b.listTiles(ws.id)).find((t) => t.tile_type === "plan")!;
    const none = { grill: false, acceptance: false, plan: false, ship: false };
    return b.startFeatureRun(ws.id, plan.id, {
      idea: "Phone me", name: "run", model: null, stageModels: {}, where: "folder", gates: none,
      agentMayAsk: true, phone: "every", skip: {}, events: [], ...over,
    });
  }, over);
}

const status = (page: Page, id: string) => page.evaluate(async (i) => (await (window as unknown as PhoneWindow).__WS_BACKEND__.getFeatureRun(i)).run, id);

/** Replies to a run's thread from the phone; resolves once the laptop handled it. */
async function reply(page: Page, requestId: string, run: FeatureRun, text: string) {
  const thread = `feature-run:${run.id}`;
  await expect.poll(async () => (await phone(page)).laptop.tiles?.find((t) => t.tileId === thread)?.linkRevision ?? null, { timeout: 10_000 }).not.toBeNull();
  const linkRevision = (await phone(page)).laptop.tiles!.find((t) => t.tileId === thread)!.linkRevision!;
  await page.evaluate(async ({ secret, request }) => {
    const w = window as unknown as PhoneWindow;
    const full = { ...request, createdAt: Date.now() };
    const signature = await w.__WS_COMPANION_SIGN__(secret, full);
    w.__WS_COMPANION_PHONE__.change((d) => { d.requests[full.id] = { ...full, signature }; });
  }, { secret: SECRET, request: { id: requestId, kind: "message", args: { workstreamId: run.originWorkstreamId, tileId: thread, linkRevision, prompt: text } } });
  await expect.poll(async () => (await phone(page)).requests[requestId]?.outcome?.status ?? "pending", { timeout: 15_000 }).toBe("done");
}

test("AT-16: replying from the phone answers or approves, and stop stops", async ({ page }) => {
  await page.evaluate(() => (window as unknown as PhoneWindow).__WS_BACKEND__.featureRunFakeScriptForTests([
    { run: "run-a", stage: "implement", outcome: "needs_input", text: "NEEDS INPUT: Should Retry reuse the quality?", times: 1 },
  ]));
  const a = await startRun(page, { name: "run-a" });
  const b = await startRun(page, { name: "run-b", gates: { grill: false, acceptance: false, plan: false, ship: true } });
  const c = await startRun(page, { name: "run-c", gates: { grill: true, acceptance: false, plan: false, ship: false } });
  await expect.poll(async () => (await status(page, a.id)).engine.gate?.kind ?? null, { timeout: 10_000 }).toBe("question");
  await expect.poll(async () => (await status(page, b.id)).engine.gate?.kind ?? null, { timeout: 10_000 }).toBe("ship");
  await expect.poll(async () => (await status(page, c.id)).engine.gate?.kind ?? null, { timeout: 10_000 }).toBe("grill");

  await reply(page, "r-a", a, "Reuse it");
  await expect.poll(async () => (await status(page, a.id)).status, { timeout: 10_000 }).toBe("done");
  const spawns = await page.evaluate((id) => (window as unknown as PhoneWindow).__WS_BACKEND__.featureRunSpawnsForTests(id), a.id);
  const resumed = spawns.find((s) => s.prompt.includes("Reuse it"))!;
  expect(resumed.stage).toBe("implement");
  expect(resumed.args).toContain(`--resume=${a.sessionId}`);

  await reply(page, "r-b", b, "approve");
  await expect.poll(async () => (await status(page, b.id)).status, { timeout: 10_000 }).toBe("done");
  expect((await status(page, b.id)).engine.stages.ship).toBe("done");

  await reply(page, "r-c", c, "stop");
  await expect.poll(async () => (await status(page, c.id)).status).toBe("stopped");
});
