/**
 * Pair Pilot (ADR 051). Covers AT-1..AT-15 of
 * files/features/pair-pilot-in-workstreams/acceptance.md against the dev
 * server: the in-memory backend's files are the workspace, the fake pair
 * agent stands in for the Copilot SDK, and speechSynthesis is mocked.
 * AT-5 and AT-16 need the real Copilot (scripts/pair-pilot-smoke).
 * Updated for v2's focus layout (ADR 052): the transcript is in the Chat
 * pane, the terminal in Tools, the voice and speed in Settings, files in
 * tabs, and the agent's question in the subtitles. v2's own ATs are in
 * pair-pilot-v2.spec.ts. Round 1 (ADR 054) replaced the tabs with a file
 * header and "Open file…" (the Files pane, ADR 061); its ATs are in pair-pilot-r1.spec.ts.
 */
import { test, expect, type Page } from "@playwright/test";
import {
  EXPLANATION_SENTENCES,
  FIZZBUZZ,
  MODELS,
  ROOT,
  WAITING,
  disk,
  editorLength,
  editorPath,
  editorText,
  events,
  openPane,
  pairLog,
  pairTile,
  question,
  reloadKeepingTiles,
  sample,
  spoken,
  start,
  startPairing,
  headerMarker,
  openFile,
  tile,
  trackPageErrors,
  transcriptTexts,
  waitTyping,
} from "./pair-pilot-harness";

trackPageErrors();

test("AT-1: Pair Pilot can be added next to a Copilot session tile, with no warning", async ({ page }) => {
  await start(page, { tiles: [{ type: "copilot_session", title: "Pair/1", config: { session_name: "Pair/1", cwd: ROOT } }] });
  await page.getByTestId("add-tile-button").click();
  await page.getByTestId("add-tile-item-pair-pilot").click();
  await expect(page.getByTestId("pp-start-screen")).toBeVisible();
  const types = await page.evaluate(async () => {
    type B = { listWorkstreams(): Promise<Array<{ id: string }>>; listTiles(id: string): Promise<Array<{ tile_type: string }>> };
    const b = (window as unknown as { __WS_BACKEND__: B }).__WS_BACKEND__;
    const [ws] = await b.listWorkstreams();
    return (await b.listTiles(ws!.id)).map((t) => t.tile_type).sort();
  });
  expect(types).toEqual(["copilot_session", "pair_pilot"]);
  await expect(page.locator("[data-tile-id]")).toHaveCount(2);
  await expect(page.getByTestId("pp-task")).toBeVisible();
  await expect(page.getByTestId("pp-model")).toBeVisible();
  await expect(page.getByTestId("pp-start")).toBeVisible();
  await expect(page.locator('[role="alert"], [data-testid*="warning"]')).toHaveCount(0);
});

for (const kind of ["folder", "worktree"] as const) {
  test(`AT-2: New pairing workstream (${kind}) has only a Pair Pilot tile, working in its ${kind}`, async ({ page }) => {
    await start(page, { tiles: [], projects: true });
    await page.getByTestId("new-pairing-workstream-button").click();
    await expect(page.getByTestId("ws-create-title")).toHaveText("New pairing workstream");
    await page.getByTestId("ws-create-project").selectOption({ label: "Demo" });
    await page.locator(`[data-testid="ws-create-repo-${kind === "folder" ? "base_repo" : "worktree"}"] input`).click();
    await page.getByTestId("ws-create-name").fill(`Pairing ${kind}`);
    await page.getByTestId("ws-create-submit").click();
    const item = page.getByTestId("workstream-item").filter({ hasText: `Pairing ${kind}` });
    await expect(item).toHaveAttribute("data-active", "true", { timeout: 10_000 });
    await expect(page.getByTestId("pp-start-screen")).toBeVisible();
    const created = await page.evaluate(async (name) => {
      type B = { listWorkstreams(): Promise<Array<{ id: string; name: string; directory: string }>>; listTiles(id: string): Promise<Array<{ tile_type: string }>> };
      const b = (window as unknown as { __WS_BACKEND__: B }).__WS_BACKEND__;
      const ws = (await b.listWorkstreams()).find((w) => w.name === name)!;
      return { directory: ws.directory, tiles: (await b.listTiles(ws.id)).map((t) => t.tile_type) };
    }, `Pairing ${kind}`);
    expect(created.tiles).toEqual(["pair_pilot"]);
    expect(created.directory).toBe(kind === "folder" ? ROOT : "/work/worktrees/alejandroe-pairing-worktree");
    await expect(page.getByTestId("pp-workspace")).toHaveText(created.directory);
    const spawns = await page.evaluate(() => ((window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string }> }).__WS_INVOKE_LOG__ ?? []).filter((e) => e.cmd === "spawn_copilot_session").length);
    expect(spawns).toBe(0);
  });
}

test("AT-3: the model picker lists the backend's models, defaults to claude-opus-5.5, and remembers the choice for every tile (ADR 056)", async ({ page }) => {
  await start(page, { tiles: [pairTile({}, "Pair A")] });
  const picker = page.getByTestId("pp-model");
  await expect.poll(() => picker.locator("option").allTextContents()).toEqual(MODELS);
  await expect(picker).toHaveValue("claude-opus-5.5");
  await picker.selectOption("gpt-6.2-sol");
  await reloadKeepingTiles(page);
  await expect(page.getByTestId("pp-model")).toHaveValue("gpt-6.2-sol");
  await page.getByTestId("add-tile-button").click();
  await page.getByTestId("add-tile-item-pair-pilot").click();
  await expect(page.getByTestId("pp-model")).toHaveCount(2);
  // The settings are global: a new tile starts with the chosen model, and a change in one is everyone's.
  await expect(page.getByTestId("pp-model").nth(1)).toHaveValue("gpt-6.2-sol");
  await page.getByTestId("pp-model").nth(1).selectOption("claude-sonnet-5.5");
  await expect(page.getByTestId("pp-model").nth(0)).toHaveValue("claude-sonnet-5.5");
});

test("AT-4: code appears gradually, explained and spoken, and is saved when the edit completes", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 30 })] });
  await startPairing(page);
  await expect.poll(() => editorPath(page), { timeout: 20_000 }).toBe("fizzbuzz.js");
  const samples = await sample(page, () => editorLength(page), 3000, 300);
  const typing = samples.filter((n) => n > 0 && n < FIZZBUZZ.length);
  expect(typing.length).toBeGreaterThanOrEqual(4);
  for (let i = 1; i < typing.length; i++) expect(typing[i]).toBeGreaterThan(typing[i - 1]!);
  expect(samples[0]).toBeLessThan(FIZZBUZZ.length);
  await expect(question(page)).toBeVisible({ timeout: 30_000 });
  expect(await disk(page, "fizzbuzz.js")).toBe(FIZZBUZZ);
  expect(await editorText(page)).toBe(FIZZBUZZ);
  const agentLines = await transcriptTexts(page, "agent");
  expect(agentLines.some((t) => t.includes(EXPLANATION_SENTENCES.join(" ")))).toBe(true);
  const said = (await spoken(page)).map((u) => u.text);
  const at = said.indexOf(EXPLANATION_SENTENCES[0]!);
  expect(at).toBeGreaterThanOrEqual(0);
  expect(said.slice(at, at + EXPLANATION_SENTENCES.length)).toEqual(EXPLANATION_SENTENCES);
});

test("AT-6: parallel tool calls run one at a time, in order", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 60 })] });
  await startPairing(page, "Write two files in parallel");
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 30_000 }).toContain("Agent: Both files are written.");
  const ev = await events(page);
  const idx = (pred: (e: Record<string, unknown>) => boolean) => ev.findIndex(pred);
  const lastIdx = (pred: (e: Record<string, unknown>) => boolean) => ev.map(pred).lastIndexOf(true);
  const aSaved = idx((e) => e.type === "editor_saved" && e.path === "a.js");
  const lastAInsert = lastIdx((e) => e.type === "editor_insert" && e.path === "a.js");
  const firstB = idx((e) => (e.type === "editor_insert" || e.type === "editor_open") && e.path === "b.js");
  const bSaved = idx((e) => e.type === "editor_saved" && e.path === "b.js");
  const said = idx((e) => e.type === "transcript" && e.text === "Both files are written.");
  expect(lastAInsert).toBeGreaterThanOrEqual(0);
  expect(lastAInsert).toBeLessThan(aSaved);
  expect(aSaved).toBeLessThan(firstB);
  expect(bSaved).toBeGreaterThan(firstB);
  expect(said).toBeGreaterThan(bSaved);
});

test("AT-7: the voice — picker without novelty voices, clamped rate, subtitles, and mute", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 30 })], msPerChar: 30 });
  await startPairing(page);
  await openPane(page, "settings");
  const voice = page.getByTestId("pp-voice");
  await expect.poll(() => voice.locator("option").allTextContents()).toEqual(["Samantha", "Daniel"]);
  const rate = page.getByTestId("pp-rate");
  expect([await rate.getAttribute("min"), await rate.getAttribute("max")]).toEqual(["0.7", "1.6"]);
  await rate.evaluate((el: HTMLInputElement) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(el, "1.3");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await voice.selectOption("Daniel");
  // While speaking, the subtitle is the sentence being spoken.
  await expect
    .poll(
      async () => {
        const current = await page.evaluate(() => (window as unknown as { __speech: { current: string | null } }).__speech.current);
        const caption = await page.getByTestId("pp-subtitle").textContent({ timeout: 100 }).catch(() => null);
        return current !== null && current === caption && current.startsWith("I'm writing");
      },
      { timeout: 30_000, intervals: [50] },
    )
    .toBe(true);
  const said = await spoken(page);
  const explanation = said.find((u) => u.text === EXPLANATION_SENTENCES[0]);
  expect(explanation).toMatchObject({ rate: 1.3, voice: "Daniel" });
  // Muted: nothing more is spoken, the text still shows, and the agent goes on after a reading delay.
  await page.getByTestId("pp-mute").click();
  const before = (await spoken(page)).length;
  const asked = "Should I add a little runner that prints the first fifteen values?";
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 30_000 }).toContain(`Agent: ${asked}`);
  const shownAt = Date.now();
  await expect(page.getByTestId("pp-status")).toHaveText(WAITING, { timeout: 15_000 });
  const readingMs = Math.max(400, Math.round((asked.split(/\s+/).length / 200) * 60_000));
  expect(Date.now() - shownAt).toBeLessThanOrEqual(readingMs + 2000);
  expect((await spoken(page)).length).toBe(before);
});

test("AT-8: typing in the ask box pauses; clearing it resumes", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 20 })] });
  await startPairing(page);
  await waitTyping(page);
  await page.getByTestId("pp-status").click();
  await page.keyboard.press("w");
  await expect(page.getByTestId("pp-ask")).toHaveValue("w");
  await expect(page.getByTestId("pp-status")).toHaveText("Paused");
  const before = await editorText(page);
  const paused = await sample(page, () => editorLength(page), 2000);
  expect(new Set(paused).size).toBe(1);
  await page.keyboard.press("Backspace");
  await expect(page.getByTestId("pp-ask")).toHaveValue("");
  await expect.poll(() => editorLength(page), { timeout: 10_000 }).toBeGreaterThan(paused[0]!);
  expect((await editorText(page)).startsWith(before)).toBe(true);
  await expect(page.getByTestId("pp-status")).not.toHaveText("Paused");
});

test("AT-9: Enter interrupts — the partial edit is saved, the agent answers, then finishes the file", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 20 })] });
  await startPairing(page);
  await waitTyping(page, "fizzbuzz.js", 40);
  await page.getByTestId("pp-ask").pressSequentially("why check fifteen first?");
  await page.getByTestId("pp-ask").press("Enter");
  await expect.poll(async () => (await disk(page, "fizzbuzz.js")) !== null, { timeout: 10_000 }).toBe(true);
  const partial = (await disk(page, "fizzbuzz.js"))!;
  expect(await editorText(page)).toBe(partial);
  expect(partial.length).toBeGreaterThan(0);
  expect(FIZZBUZZ.startsWith(partial)).toBe(true);
  expect(partial.length).toBeLessThan(FIZZBUZZ.length);
  await expect.poll(() => headerMarker(page)).toBe("unfinished");
  const lengths = await sample(page, () => editorLength(page), 1500, 100);
  await expect(question(page)).toBeVisible({ timeout: 30_000 });
  expect(lengths.every((n) => n > 0)).toBe(true);
  expect(await disk(page, "fizzbuzz.js")).toBe(FIZZBUZZ);
  await expect.poll(() => headerMarker(page)).toBe("");
  const ev = await events(page);
  const interrupt = ev.findIndex((e) => e.type === "transcript" && e.role === "interrupt");
  const answer = ev.findIndex((e, i) => i > interrupt && e.type === "transcript" && e.role === "agent" && String(e.text).includes("why check fifteen first?"));
  const resumed = ev.findIndex((e, i) => i > interrupt && e.type === "editor_insert");
  expect(interrupt).toBeGreaterThan(0);
  expect(answer).toBeGreaterThan(interrupt);
  expect(resumed).toBeGreaterThan(answer);
  expect(ev.filter((e, i) => i > interrupt && e.type === "editor_open").every((e) => String(e.content).length > 0)).toBe(true);
});

test("AT-10: answering the agent's question, then talking to it when idle", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page);
  await expect(page.getByTestId("pp-status")).toHaveText(WAITING, { timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("yes please");
  await page.getByTestId("pp-ask").press("Enter");
  await expect.poll(async () => (await pairLog(page)).find((l) => l.kind === "tool_result" && l.name === "ask_navigator")?.result, { timeout: 10_000 }).toBe('The navigator answered: "yes please"');
  await expect(page.getByTestId("pp-status")).toHaveText("1× · Idle", { timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("what did we build?");
  await page.getByTestId("pp-ask").press("Enter");
  await expect.poll(async () => (await pairLog(page)).filter((l) => l.kind === "send").length).toBe(2);
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 15_000 }).toContainEqual(expect.stringContaining("You said: what did we build?"));
});

test("AT-11: files mid-work — typing before it exists, other files read-only, back to the live file, follow", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 15 })], files: { "notes.md": "# Notes\n" } });
  await startPairing(page);
  await expect.poll(() => headerMarker(page), { timeout: 20_000 }).toBe("typing");
  await expect(page.getByTestId("pp-file-path")).toHaveText("fizzbuzz.js");
  expect(await disk(page, "fizzbuzz.js")).toBeNull();
  await openFile(page, "notes.md");
  await expect.poll(() => editorText(page)).toBe("# Notes\n");
  expect(await editorPath(page)).toBe("notes.md");
  await openFile(page, "fizzbuzz.js");
  await expect.poll(() => editorPath(page)).toBe("fizzbuzz.js");
  const first = await editorText(page);
  expect(FIZZBUZZ.startsWith(first)).toBe(true);
  await expect.poll(() => editorLength(page), { timeout: 10_000 }).toBeGreaterThan(first.length);
  expect(FIZZBUZZ.startsWith(await editorText(page))).toBe(true);
  // Follow agent: from another file, the editor goes back to the agent's.
  await openFile(page, "notes.md");
  await expect(page.getByTestId("pp-follow")).toHaveAttribute("aria-pressed", "false");
  await page.getByTestId("pp-follow").click();
  await expect.poll(() => editorPath(page)).toBe("fizzbuzz.js");
});

test("AT-12: no Stop, and an interrupt resumes on its own", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 20 })] });
  await startPairing(page);
  await waitTyping(page);
  await expect(page.getByTestId("pp-pause")).toHaveCount(0);
  await expect(page.getByTestId("pp-stop")).toHaveCount(0);
  await expect(page.getByTestId("pp-top-bar")).toHaveCount(0);
  const ask = page.getByTestId("pp-ask");
  await ask.pressSequentially("why fifteen?");
  await expect(page.getByTestId("pp-status")).toHaveText("Paused");
  await ask.press("Enter");
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 20_000 }).toContainEqual(expect.stringContaining("why fifteen?"));
  // Nothing else is pressed: the agent carries on typing by itself.
  const after = await editorLength(page);
  await expect.poll(() => editorLength(page), { timeout: 15_000 }).toBeGreaterThan(after);
  await expect(page.getByTestId("pp-status")).not.toHaveText("Paused");
});

test("AT-13: terminal in Tools, the transcript over a narrow tile, and Open in Repo Explorer", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page);
  await expect(page.getByTestId("pp-status")).toHaveText(WAITING, { timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("yes");
  await page.getByTestId("pp-ask").press("Enter");
  await openPane(page, "tools");
  const terminal = page.getByTestId("pp-terminal");
  await expect(terminal).toContainText("$ node fizzbuzz.js", { timeout: 20_000 });
  await expect(terminal).toContainText("FizzBuzz");
  await expect(terminal).toContainText("[exit 0]");
  await page.setViewportSize({ width: 900, height: 800 });
  await expect(tile(page)).toHaveAttribute("data-narrow", "true");
  await openPane(page, "chat");
  await expect(page.getByTestId("pp-pane")).toHaveAttribute("data-overlay", "true");
  await expect(page.getByTestId("pp-pane").getByTestId("pp-entry").first()).toBeVisible();
  await page.getByTestId("pp-rail-chat").click();
  await page.getByTestId("pp-open-explorer").click();
  const overlay = page.getByTestId("pp-explorer-overlay");
  await expect(overlay).toBeVisible();
  await expect(overlay.locator('[data-testid="open-file-tab"][data-path$="fizzbuzz.js"]')).toHaveAttribute("data-active", "true");
});

test("AT-14: a pairing resumes after a restart, in the same session", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page, "Remember this: the codeword is PELICAN");
  await expect(page.getByTestId("pp-status")).toHaveText("1× · Idle", { timeout: 20_000 });
  const before = await transcriptTexts(page);
  const sessionId = (await pairLog(page)).find((l) => l.kind === "send")!.sessionId;
  await reloadKeepingTiles(page);
  await expect(tile(page)).toBeVisible();
  expect(await transcriptTexts(page)).toEqual(before);
  await page.getByTestId("pp-ask").fill("what was the codeword?");
  await page.getByTestId("pp-ask").press("Enter");
  await expect.poll(async () => (await pairLog(page)).find((l) => l.kind === "send"), { timeout: 10_000 }).toMatchObject({ sessionId, resumed: true });
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 15_000 }).toContainEqual(expect.stringContaining("PELICAN"));
});

test("AT-15: CLI parity — pair.start, status, pause, say, resume; no stop", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 20 })] });
  await expect(page.getByTestId("pp-start-screen")).toBeVisible();
  const call = (cmd: string, params: Record<string, unknown> = {}) =>
    page.evaluate(
      async ({ cmd, params }) => {
        type B = { listWorkstreams(): Promise<Array<{ id: string }>>; pairPilot(): { cliCall(ws: string, cmd: string, p: unknown): Promise<unknown> } };
        const b = (window as unknown as { __WS_BACKEND__: B }).__WS_BACKEND__;
        const [ws] = await b.listWorkstreams();
        try {
          return { ok: true, data: (await b.pairPilot().cliCall(ws!.id, cmd, params)) as Record<string, unknown> };
        } catch (e) {
          return { ok: false, data: { error: String(e) } as Record<string, unknown> };
        }
      },
      { cmd, params },
    );
  const started = await call("pair.start", { task: "Build FizzBuzz" });
  expect(started.ok).toBe(true);
  await expect.poll(async () => (await call("pair.status")).data.active_file, { timeout: 20_000 }).toBe("fizzbuzz.js");
  expect((await call("pair.status")).data.state).toBe("running");
  expect((await call("pair.pause")).ok).toBe(true);
  await expect(page.getByTestId("pp-status")).toHaveText("Paused");
  expect((await call("pair.status")).data.state).toBe("paused");
  const said = await call("pair.say", { text: "why fifteen?" });
  expect(said.ok).toBe(true);
  // pair.say resumes on its own, like Enter in the ask box.
  expect(said.data.state).toBe("running");
  await expect(page.getByTestId("pp-status")).not.toHaveText("Paused");
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 20_000 }).toContainEqual(expect.stringContaining("why fifteen?"));
  expect(await transcriptTexts(page, "navigator")).toContain("You: why fifteen?");
  expect((await call("pair.pause")).data.state).toBe("paused");
  expect((await call("pair.resume")).data.state).toBe("running");
  expect((await call("pair.stop")).ok).toBe(false);
  expect((await call("pair.say", {})).ok).toBe(false);
});

test("a pairing keeps working while its workstream is hidden (plan risk: hidden tiles)", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 40 })], other: true });
  await startPairing(page);
  await waitTyping(page, "fizzbuzz.js", 10);
  const before = await editorLength(page);
  await page.getByTestId("workstream-item").filter({ hasText: "Other" }).click();
  await expect(tile(page)).toBeHidden();
  await expect.poll(() => disk(page, "fizzbuzz.js"), { timeout: 30_000 }).toBe(FIZZBUZZ);
  // f9: the hidden tile keeps saving its config (session id and transcript).
  const saved = () =>
    page.evaluate(async () => {
      type B = { listWorkstreams(): Promise<Array<{ id: string; name: string }>>; listTiles(id: string): Promise<Array<{ tile_type: string; config_json: string }>> };
      const b = (window as unknown as { __WS_BACKEND__: B }).__WS_BACKEND__;
      const ws = (await b.listWorkstreams()).find((w) => w.name === "Pair")!;
      const t = (await b.listTiles(ws.id)).find((x) => x.tile_type === "pair_pilot")!;
      return JSON.parse(t.config_json).pair ?? {};
    });
  await expect.poll(async () => JSON.stringify((await saved()).transcript ?? []), { timeout: 20_000 }).toContain("Should I add a little runner");
  expect((await saved()).sessionId).toMatch(/^fake-/);
  await page.getByTestId("workstream-item").filter({ hasText: "Pair" }).first().click();
  await expect(tile(page)).toBeVisible();
  expect(await editorLength(page)).toBeGreaterThan(before);
  await expect(page.getByTestId("pp-status")).toHaveText(WAITING, { timeout: 20_000 });
});

test("an interruption retires queued parallel calls: they never run (f2)", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 10 })] });
  await startPairing(page, "Write two files in parallel");
  await waitTyping(page, "a.js", 5);
  await page.getByTestId("pp-ask").fill("hold on");
  await page.getByTestId("pp-ask").press("Enter");
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 20_000 }).toContainEqual(expect.stringContaining("You said: hold on"));
  const results = (await pairLog(page)).filter((l) => l.kind === "tool_result").map((l) => [l.name, (l.args as { path?: string }).path ?? null, String(l.result).split(":")[0]]);
  expect(results.slice(0, 3)).toEqual([
    ["type_code", "a.js", "INTERRUPTED by the navigator. Their words"],
    ["type_code", "b.js", "SKIPPED"],
    ["say", null, "SKIPPED"],
  ]);
  expect(await disk(page, "b.js")).toBeNull();
  expect(await transcriptTexts(page, "agent")).not.toContain("Agent: Both files are written.");
});

test("AT-5 (offline): a command that writes files is refused, the file is typed, and files a command changed are steps", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 60 })] });
  await startPairing(page, "Create notes.txt with a shell command");
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 30_000 }).toContain("Agent: Notes dot txt is created. The test run also updated a snapshot file.");
  const warnings = await page.getByTestId("pp-warning").allTextContents();
  expect(warnings[0]).toMatch(/^Refused: touch notes\.txt — it uses touch/);
  expect(warnings).toHaveLength(1);
  const results = (await page.evaluate(() => (window as unknown as { __WS_PAIR_LOG__: Array<Record<string, unknown>> }).__WS_PAIR_LOG__)).filter((l) => l.kind === "tool_result");
  expect(String(results[0].result)).toMatch(/^REFUSED/);
  expect(results[1]).toMatchObject({ name: "type_code", args: { path: "notes.txt" } });
  expect(String(results[2].result)).toMatch(/Files it changed \(shown to the navigator as steps\): fizzbuzz\.test\.js\.snapshot \(added\)/);
  expect(String(results[2].result)).not.toMatch(/WARNING/);
  await openPane(page, "changes");
  await expect(page.locator('[data-testid="pp-change"]').filter({ hasText: "Changed by `node --test --test-update-snapshots`" })).toHaveCount(1);
  // The terminal never ran the refused command.
  await openPane(page, "tools");
  await expect(page.getByTestId("pp-terminal")).not.toContainText("touch notes.txt");
});
