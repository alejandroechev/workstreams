/**
 * Switching a Copilot session tile to Pair Pilot and back (ADR 053), against
 * the dev server's in-memory backend: the fake pair agent keeps per-session
 * facts, so a fact told before a switch being recalled after it shows the
 * same session carried over. The real CLI round trip is the smoke run
 * (scripts/pair-switch.smoke.ts).
 */
import { test, expect, type Page } from "@playwright/test";
import { ROOT, openPane, pairLog, pairTile, question, spoken, start, startPairing, tile, trackPageErrors, transcriptTexts } from "./pair-pilot-harness";

trackPageErrors();

const SESSION = "S-switch-1";
const sessionTile = {
  type: "copilot_session",
  title: "Design",
  config: { session_name: "Design", command_template: "copilot --yolo", cwd: ROOT, is_resumed: true, copilot_session_id: SESSION, resume_by_id: SESSION },
};

type B = Record<string, (...a: unknown[]) => unknown> & { pairPilot(): { cliCall(ws: string, cmd: string, p: unknown): Promise<unknown> } };
const backend = (page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(({ fn, args }) => ((window as unknown as { __WS_BACKEND__: B }).__WS_BACKEND__[fn] as (...a: unknown[]) => unknown)(...args), { fn, args });
const tileId = async (page: Page) => (await page.locator("[data-tile-id]").first().getAttribute("data-tile-id"))!;
const modeButton = (page: Page, id: string, mode: "conversation" | "pairing" | "pipeline") => page.getByTestId(`tile-mode-${mode}-${id}`);
const invokeLog = (page: Page) => page.evaluate(() => (window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: Record<string, unknown> }> }).__WS_INVOKE_LOG__ ?? []);
const tileRow = (page: Page, id: string) =>
  page.evaluate(async (id) => {
    const b = (window as unknown as { __WS_BACKEND__: { listWorkstreams(): Promise<Array<{ id: string }>>; listTiles(ws: string): Promise<Array<{ id: string; tile_type: string; config_json: string }>> } }).__WS_BACKEND__;
    for (const ws of await b.listWorkstreams()) {
      const t = (await b.listTiles(ws.id)).find((x) => x.id === id);
      if (t) return { type: t.tile_type, config: JSON.parse(t.config_json) };
    }
    return null;
  }, id);

async function ask(page: Page, text: string) {
  const box = page.getByTestId("pp-ask");
  await box.fill(text);
  await box.press("Enter");
}

test.beforeEach(async ({ page }) => {
  // What the session "said" before the switch: the fake keeps facts per session.
  await page.addInitScript((sid) => localStorage.setItem(`ws-pair-fake:${sid}:codeword`, "ALBATROSS"), SESSION);
});

test("a session tile switches to Pair Pilot on the same session and back, refusing mid-turn", async ({ page }) => {
  await start(page, { tiles: [sessionTile] });
  const id = await tileId(page);
  await backend(page, "setSessionModelForTests", SESSION, "claude-sonnet-5.5");
  const button = modeButton(page, id, "pairing");
  await expect(button).toHaveAttribute("title", /Switch to Pairing/);

  // Mid-turn: refused with a clear message, nothing changes.
  await backend(page, "setSessionTurnsForTests", SESSION, 1, 0);
  let refusal = "";
  page.once("dialog", (d) => {
    refusal = d.message();
    void d.accept();
  });
  await button.click();
  await expect.poll(() => refusal).toMatch(/mid-turn/);
  expect((await tileRow(page, id))!.type).toBe("copilot_session");
  await expect(tile(page)).toHaveCount(0);

  // Idle: the tile becomes Pair Pilot in place, straight into the session.
  await backend(page, "setSessionTurnsForTests", SESSION, 1, 1);
  await button.click();
  await expect(tile(page)).toBeVisible();
  await expect(page.getByTestId("pp-start")).toHaveCount(0);
  expect(await tileId(page)).toBe(id);
  expect((await invokeLog(page)).some((c) => c.cmd === "close_terminal" && c.args.tileId === id)).toBe(true);
  expect(await transcriptTexts(page, "system")).toEqual(["Continued from a Copilot session"]);
  const row = (await tileRow(page, id))!;
  expect(row.type).toBe("pair_pilot");
  expect(row.config.pair).toMatchObject({ sessionId: SESSION, model: "claude-sonnet-5.5", switchedIn: true });
  await expect(modeButton(page, id, "conversation")).toHaveAttribute("title", /Switch to Conversation/);
  await expect(modeButton(page, id, "pairing")).toHaveAttribute("aria-pressed", "true");

  // The conversation carried over: the same session, resumed with Pair Pilot's note.
  await ask(page, "what was the codeword?");
  await expect.poll(async () => (await spoken(page)).map((s) => s.text).join(" ")).toContain("The codeword was ALBATROSS.");
  const send = (await pairLog(page)).find((l) => l.kind === "send")!;
  expect(send).toMatchObject({ sessionId: SESSION, resumed: true, model: "claude-sonnet-5.5" });
  expect(String(send.prompt)).toMatch(/^\[Workstreams: this workstream just switched to Pairing mode/);
  await expect(page.getByTestId("pp-status")).toContainText("Idle");
  await ask(page, "the codeword is HERON");
  await expect.poll(async () => (await spoken(page)).map((s) => s.text).join(" ")).toContain("I'll remember that");
  await expect(page.getByTestId("pp-status")).toContainText("Idle");

  // Back to a session tile that resumes the same session; Pair Pilot's settings are kept.
  await modeButton(page, id, "conversation").click();
  await expect(tile(page)).toHaveCount(0);
  await expect.poll(async () => (await invokeLog(page)).filter((c) => c.cmd === "spawn_copilot_session" && c.args.tileId === id).map((c) => c.args.resumeSessionId)).toContain(SESSION);
  const back = (await tileRow(page, id))!;
  expect(back.type).toBe("copilot_session");
  expect(back.config).toMatchObject({ copilot_session_id: SESSION, session_name: "Design", cwd: ROOT, is_resumed: true });
  expect(back.config.pair.model).toBe("claude-sonnet-5.5");

  // And to Pair Pilot again (once the Conversation switch has finished launching):
  // both notes, and what it learned there is still known.
  await expect(async () => {
    await modeButton(page, id, "pairing").click();
    await expect(tile(page)).toBeVisible({ timeout: 1_000 });
  }).toPass();
  await openPane(page, "chat");
  expect(await transcriptTexts(page, "system")).toEqual(["Continued from a Copilot session", "Continued from a Copilot session"]);
  await ask(page, "what was the codeword?");
  await expect.poll(async () => (await spoken(page)).map((s) => s.text).join(" ")).toContain("The codeword was HERON.");
});

test("switching a mid-turn Pair Pilot to a session tile offers to stop it; the workstream list shows the pairing and a green dot", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  const id = await tileId(page);
  const [ws] = (await backend(page, "listWorkstreams")) as Array<{ id: string }>;
  // In Pairing mode the row's mode icon says so; the separate Pair Pilot badge is for other modes.
  await expect(page.getByTestId(`ws-mode-${ws!.id}`)).toHaveAttribute("data-mode", "pairing");
  await expect(page.getByTestId(`ws-pairing-${ws!.id}`)).toHaveCount(0);
  await expect(page.getByTestId("ws-indicator-pairing")).toHaveCount(0);
  await startPairing(page);
  // Waiting on its question, the turn is still open: the dot is green.
  await expect(question(page)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("ws-indicator-pairing")).toBeVisible();
  await expect(page.getByTestId("ws-indicator-pairing")).toHaveAttribute("title", "Pairing");
  // Paused, the dot is off; playing again, it is back (user-requested).
  await page.getByTestId("pp-play").click();
  await expect(page.getByTestId("ws-indicator-pairing")).toHaveCount(0);
  await page.getByTestId("pp-play").click();
  await expect(page.getByTestId("ws-indicator-pairing")).toBeVisible();

  // Declined: nothing changes.
  let offered = "";
  page.once("dialog", (d) => {
    offered = d.message();
    void d.dismiss();
  });
  await modeButton(page, id, "conversation").click();
  await expect.poll(() => offered).toMatch(/mid-turn\. Stop it and switch/);
  await expect(tile(page)).toBeVisible();
  expect((await tileRow(page, id))!.type).toBe("pair_pilot");

  // Accepted: the turn stops and the tile becomes a session tile on the same session.
  page.once("dialog", (d) => void d.accept());
  await modeButton(page, id, "conversation").click();
  await expect(tile(page)).toHaveCount(0, { timeout: 15_000 });
  const back = (await tileRow(page, id))!;
  expect(back.type).toBe("copilot_session");
  await expect.poll(async () => (await invokeLog(page)).some((c) => c.cmd === "spawn_copilot_session" && c.args.tileId === id)).toBe(true);
  await expect(page.getByTestId(`ws-mode-${ws!.id}`)).toHaveAttribute("data-mode", "conversation");
  await expect(page.getByTestId(`ws-pairing-${ws!.id}`)).toHaveCount(0);
  await expect(page.getByTestId("ws-indicator-pairing")).toHaveCount(0);
});

test("pair.switch from the agent CLI switches a tile both ways, with the same refusals", async ({ page }) => {
  await start(page, { tiles: [sessionTile] });
  const id = await tileId(page);
  const cli = (params: Record<string, unknown>) =>
    page.evaluate(async (params) => {
      const b = (window as unknown as { __WS_BACKEND__: B & { listWorkstreams(): Promise<Array<{ id: string }>> } }).__WS_BACKEND__;
      const [ws] = await b.listWorkstreams();
      try {
        return { ok: true, data: (await b.pairPilot().cliCall(ws!.id, "pair.switch", params)) as Record<string, unknown> };
      } catch (e) {
        return { ok: false, code: (e as { code?: string }).code, message: (e as Error).message };
      }
    }, params);

  await backend(page, "setSessionTurnsForTests", SESSION, 2, 1);
  expect(await cli({ tile: id, to: "pair" })).toMatchObject({ ok: false, code: "SWITCH_BUSY" });
  await backend(page, "setSessionTurnsForTests", SESSION, 2, 2);
  // Another process still holds the session: refused once the wait runs out.
  await backend(page, "setSessionOwnersForTests", SESSION, [4242]);
  expect(await cli({ tile: id, to: "pair" })).toMatchObject({ ok: false, code: "SESSION_IN_USE" });
  await backend(page, "setSessionOwnersForTests", SESSION, []);
  // The refused attempt stopped the session tile's process; the switch goes ahead now.
  expect(await cli({ tile: id, to: "pair" })).toEqual({ ok: true, data: { tile_id: id, tile_type: "pair_pilot", session_id: SESSION } });
  await expect(tile(page)).toBeVisible();
  expect(await cli({ tile: id, to: "pair" })).toMatchObject({ ok: false, code: "BAD_TILE" });
  expect(await cli({ to: "copilot" })).toEqual({ ok: true, data: { tile_id: id, tile_type: "copilot_session", session_id: SESSION } });
  await expect(tile(page)).toHaveCount(0);
  expect((await tileRow(page, id))!.type).toBe("copilot_session");
});
