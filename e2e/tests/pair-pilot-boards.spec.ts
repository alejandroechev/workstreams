/**
 * Pair Pilot design boards (ADR 062, ported from Kaksin): Notes and Sketch
 * boards per workspace folder, the agent's board tools at human pace, the
 * timeline, the wheel, chips, show_board and export — the acceptance tests
 * AT-1…AT-18, adapted: a restart is a reload with the memory backend's
 * persistence, another folder is another workstream, and the fake agent runs
 * every board tool through `fake:script [...]` messages.
 */
import { test, expect, type Page } from "@playwright/test";
import { ROOT, events, openPane, pairLog, pairTile, reloadKeepingTiles, start, tile, trackPageErrors } from "./pair-pilot-harness";

trackPageErrors();
test.describe.configure({ timeout: 120_000 });

type Call = { name: string; args: Record<string, unknown> };
const RICH = "\u0000ws-rich-result\u0000";

/** A started, idle tile (no start screen): messages start turns. */
const idle = (pair: Record<string, unknown> = {}, title = "Pair Pilot") => pairTile({ transcript: [{ id: 1, role: "agent", text: "Hi.", ts: 1 }], ...pair }, title);

/** The fake agent runs these tool calls, one at a time (a message from the ask box). */
async function script(page: Page, calls: Call[], nth = 0) {
  const ask = page.getByTestId("pp-ask").nth(nth);
  await ask.fill(`fake:script ${JSON.stringify(calls)}`);
  await ask.press("Enter");
}

const controllers = (page: Page) => page.evaluate(() => Object.keys((window as unknown as { __WS_PAIR_CONTROLLERS__?: Record<string, unknown> }).__WS_PAIR_CONTROLLERS__ ?? {}));

/** Waits until every tile's turn is over. */
async function untilIdle(page: Page, timeout = 60_000) {
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          Object.values((window as unknown as { __WS_PAIR_CONTROLLERS__?: Record<string, { snapshot(): { turnActive: boolean } }> }).__WS_PAIR_CONTROLLERS__ ?? {}).every((c) => !c.snapshot().turnActive),
        ),
      { timeout },
    )
    .toBe(true);
}

/** The tool results the fake agent got for `name`. */
async function results(page: Page, name: string): Promise<string[]> {
  return (await pairLog(page)).filter((l) => l.kind === "tool_result" && l.name === name).map((l) => String(l.result));
}

/** A board as the memory board store holds it. */
async function board(page: Page, name: string, root = ROOT): Promise<{ id: string; name: string; type: string; content: string } | null> {
  return page.evaluate(
    ({ root, name }) => (window as unknown as { __WS_BACKEND__: { pairBoards(): { getBoard(r: string, n: string): Promise<unknown> } } }).__WS_BACKEND__.pairBoards().getBoard(root, name) as Promise<{ id: string; name: string; type: string; content: string } | null>,
    { root, name },
  );
}

/** The workspace's files in the memory backend. */
const workspaceFiles = (page: Page) => page.evaluate((root) => [...(window as unknown as { __WS_BACKEND__: { files: Map<string, string> } }).__WS_BACKEND__.files.keys()].filter((p) => p.startsWith(`${root}/`)).sort(), ROOT);
const fileText = (page: Page, rel: string) => page.evaluate((path) => (window as unknown as { __WS_BACKEND__: { files: Map<string, string> } }).__WS_BACKEND__.files.get(path) ?? null, `${ROOT}/${rel}`);

const boardRows = (page: Page) => page.getByTestId("pp-board-row").evaluateAll((els) => els.map((e) => `${e.getAttribute("data-name")}:${e.getAttribute("data-type")}`));

async function newBoard(page: Page, name: string, type: "notes" | "sketch", nth = 0) {
  const t = tile(page).nth(nth);
  if ((await t.getByTestId("pp-boards").count()) === 0) await t.getByTestId("pp-rail-boards").click();
  await t.getByTestId("pp-board-new").click();
  await t.getByTestId(`pp-board-type-${type}`).click();
  await t.getByTestId("pp-board-name").fill(name);
  await t.getByTestId("pp-board-create").click();
  await expect(t.getByTestId("pp-file-path")).toHaveText(`board:${name}`);
}

/** The Sketch board's canvas: its live elements (Excalidraw's own API). */
const sketchElements = (page: Page, path: string) =>
  page.evaluate((p) => {
    const reg = (window as unknown as { __WS_PAIR_SKETCH__?: Record<string, { api: { getSceneElements(): Array<Record<string, unknown>> } }> }).__WS_PAIR_SKETCH__;
    return (reg?.[p]?.api.getSceneElements() ?? []).map((e) => ({ id: String(e.id), type: String(e.type), text: e.text as string | undefined, x: Number(e.x), y: Number(e.y), width: Number(e.width), height: Number(e.height), groupIds: e.groupIds as string[] }));
  }, path);
const sketchCount = async (page: Page, path: string) => (await sketchElements(page, path)).length;

const scene = (content: string) => JSON.parse(content) as { type: string; elements: Array<Record<string, unknown> & { id: string; type: string; isDeleted?: boolean }>; files: Record<string, unknown> };
const liveEls = (content: string) => scene(content).elements.filter((e) => !e.isDeleted);

test("AT-1 I create a Notes and a Sketch board; they persist across a restart and stay out of the workspace", async ({ page }) => {
  await start(page, { tiles: [idle()], files: { "app.ts": "export {};\n" } });
  await expect(tile(page)).toBeVisible();
  const before = await workspaceFiles(page);
  await page.getByTestId("pp-rail-boards").click();
  await expect(page.getByTestId("pp-boards-empty")).toBeVisible();
  await newBoard(page, "plan", "notes");
  await newBoard(page, "login", "sketch");
  await expect.poll(() => boardRows(page)).toEqual(["login:sketch", "plan:notes"]);
  expect(await workspaceFiles(page)).toEqual(before);
  await reloadKeepingTiles(page);
  await expect(tile(page)).toBeVisible();
  await openPane(page, "boards");
  await expect.poll(() => boardRows(page)).toEqual(["login:sketch", "plan:notes"]);
  await page.locator('[data-testid="pp-board-row"][data-name="plan"] [data-testid="pp-board-open"]').click();
  await expect(page.getByTestId("pp-board-type")).toHaveText("Notes board");
  await expect(page.getByTestId("pp-board-preview")).toBeVisible();
  await page.locator('[data-testid="pp-board-row"][data-name="login"] [data-testid="pp-board-open"]').click();
  await expect(page.getByTestId("pp-board-type")).toHaveText("Sketch board");
  await expect(page.getByTestId("pp-sketch")).toHaveAttribute("data-path", "board:login");
  expect(await workspaceFiles(page)).toEqual(before);
  // The boards live in the app's own storage (the memory backend's, as the app database natively).
  expect(await page.evaluate(() => localStorage.getItem("ws-memory-pair-boards"))).toContain('"login"');
});

test("AT-2 boards belong to the workspace folder: another tile on it sees them, a tile on another folder doesn't", async ({ page }) => {
  await start(page, { tiles: [idle({}, "Pair A"), idle({}, "Pair B")], other: true, otherTiles: [idle({}, "Pair C")] });
  await expect(tile(page)).toHaveCount(2);
  await newBoard(page, "plan", "notes", 0);
  const second = tile(page).nth(1);
  await second.getByTestId("pp-rail-boards").click();
  await expect.poll(() => second.getByTestId("pp-board-row").evaluateAll((els) => els.map((e) => e.getAttribute("data-name")))).toEqual(["plan"]);
  await page.getByTestId("workstream-item").filter({ hasText: "Other" }).first().click();
  const other = page.locator('[data-testid="pp-tile"]:visible');
  await expect(other).toHaveCount(1);
  await other.getByTestId("pp-rail-boards").click();
  await expect(other.getByTestId("pp-boards-empty")).toBeVisible();
});

test("AT-3 rename then delete a board; it stays gone after a restart", async ({ page }) => {
  await start(page, { tiles: [idle()] });
  await newBoard(page, "plan", "notes");
  await page.getByTestId("pp-board-rename").click();
  await page.getByTestId("pp-board-rename-input").fill("roadmap");
  await page.getByTestId("pp-board-rename-input").press("Enter");
  await expect.poll(() => boardRows(page)).toEqual(["roadmap:notes"]);
  await expect(page.getByTestId("pp-file-path")).toHaveText("board:roadmap");
  await page.getByTestId("pp-board-delete").click();
  await page.getByTestId("pp-board-delete-confirm").click();
  await expect(page.getByTestId("pp-boards-empty")).toBeVisible();
  await expect(page.getByTestId("pp-board-bar")).toHaveCount(0);
  await reloadKeepingTiles(page);
  await openPane(page, "boards");
  await expect(page.getByTestId("pp-boards-empty")).toBeVisible();
});

const PLAN = "# Login plan\n\n- Show the form\n- Check the password\n- Open the home page\n\n```mermaid\nflowchart TD\n  Form --> Check\n  Check --> Home\n```\n";

test("AT-4 the agent types a plan into a Notes board at human pace, marked, with a live preview (list and Mermaid)", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })], files: { "app.ts": "export {};\n" } });
  await newBoard(page, "plan", "notes");
  await page.getByTestId("pp-rail-boards").click();
  // Opening the board by hand turned Follow file off: back on, the agent's file shows.
  await page.getByTestId("pp-follow").click();
  await expect(page.getByTestId("pp-follow")).toHaveAttribute("aria-pressed", "true");
  await script(page, [{ name: "show_file", args: { path: "app.ts" } }]);
  await untilIdle(page);
  await expect(page.getByTestId("pp-file-path")).toHaveText("app.ts");
  await script(page, [{ name: "type_code", args: { path: "board:plan", code: PLAN, explanation: "Here's the plan.", title: "The login plan" } }]);
  await expect(page.getByTestId("pp-file-path")).toHaveText("board:plan", { timeout: 20_000 });
  const lengths: number[] = [];
  let marked = false;
  for (let i = 0; i < 40; i++) {
    lengths.push(Number(await page.getByTestId("pp-editor").getAttribute("data-length")));
    if ((await page.locator(".pp-mark-added, .pp-mark-typing").count()) > 0) marked = true;
    if (lengths[lengths.length - 1] === PLAN.length) break;
    await page.waitForTimeout(150);
  }
  const growing = lengths.filter((n, i) => i === 0 || n > lengths[i - 1]!);
  expect(new Set(growing).size).toBeGreaterThanOrEqual(3);
  expect(marked).toBe(true);
  await untilIdle(page);
  const preview = page.getByTestId("pp-board-preview");
  await expect(preview.locator("li")).toHaveText(["Show the form", "Check the password", "Open the home page"]);
  await expect(preview.locator("svg").first()).toBeVisible({ timeout: 20_000 });
  expect((await board(page, "plan"))!.content).toBe(PLAN);
  expect((await workspaceFiles(page)).some((p) => /plan/.test(p))).toBe(false);
});

test("AT-5 the agent creates a board; every prompt then lists it; list_boards has its last change", async ({ page }) => {
  await start(page, { tiles: [idle()] });
  await page.getByTestId("pp-rail-boards").click();
  await script(page, [{ name: "create_board", args: { name: "checkout", type: "sketch", explanation: "Let me sketch that." } }]);
  await expect.poll(() => boardRows(page), { timeout: 20_000 }).toEqual(["checkout:sketch"]);
  await expect(page.getByTestId("pp-file-path")).toHaveText("board:checkout");
  await expect(page.getByTestId("pp-sketch")).toBeVisible();
  await untilIdle(page);
  await script(page, [{ name: "list_boards", args: {} }]);
  await untilIdle(page);
  const sends = (await pairLog(page)).filter((l) => l.kind === "send").map((l) => String(l.prompt));
  expect(sends[sends.length - 1]).toMatch(/\[Boards\] checkout \(sketch, changed (just now|\d+ min ago)\)/);
  expect((await results(page, "list_boards"))[0]).toMatch(/^1 board:\n- checkout \(sketch, changed just now, \d{4}-\d{2}-\d{2}T/);
});

test("AT-7 Excalidraw loads only once a Sketch board is shown", async ({ page }) => {
  const loaded: string[] = [];
  page.on("request", (r) => {
    if (/@excalidraw[_/]excalidraw/.test(r.url())) loaded.push(r.url());
  });
  await start(page, { tiles: [idle()], files: { "app.ts": "export const a = 1;\n" } });
  await expect(tile(page)).toBeVisible();
  await newBoard(page, "plan", "notes");
  await page.getByTestId("pp-rail-files").click();
  await page.locator('[data-testid="pp-files-row"][data-path="app.ts"]').click();
  await expect(page.getByTestId("pp-file-path")).toHaveText("app.ts");
  await page.waitForTimeout(500);
  expect(loaded).toEqual([]);
  await newBoard(page, "login", "sketch");
  await expect(page.locator('[data-testid="pp-sketch"] .excalidraw')).toBeVisible({ timeout: 20_000 });
  expect(loaded.length).toBeGreaterThan(0);
});

/**
 * Adds elements to a Sketch board the way my drawing does (Excalidraw's API,
 * after an input on the canvas): `labelled` rectangles get a bound text.
 */
async function draw(page: Page, path: string, shapes: Array<{ id: string; x: number; y: number; width?: number; height?: number; label?: string }>, moves: Array<{ id: string; dx: number }> = []) {
  await page.evaluate(
    ({ path, shapes, moves }) => {
      const reg = (window as unknown as { __WS_PAIR_SKETCH__: Record<string, { api: { getSceneElementsIncludingDeleted(): Array<Record<string, unknown>>; updateScene(u: unknown): void }; restore(e: unknown[]): unknown[] }> }).__WS_PAIR_SKETCH__[path]!;
      document.querySelector('[data-testid="pp-sketch"]')!.dispatchEvent(new Event("input", { bubbles: true }));
      const now = reg.api.getSceneElementsIncludingDeleted().map((e) => {
        const m = moves.find((x) => x.id === e.id || `${x.id}-label` === e.id);
        return m ? { ...e, x: Number(e.x) + m.dx, version: Number(e.version) + 1 } : e;
      });
      const added: unknown[] = [];
      for (const s of shapes) {
        added.push({ id: s.id, type: "rectangle", x: s.x, y: s.y, width: s.width ?? 160, height: s.height ?? 50, ...(s.label ? { boundElements: [{ id: `${s.id}-label`, type: "text" }] } : {}) });
        if (s.label) added.push({ id: `${s.id}-label`, type: "text", x: s.x + 10, y: s.y + 15, width: 100, height: 20, text: s.label, originalText: s.label, containerId: s.id, fontSize: 20, textAlign: "center", verticalAlign: "middle" });
      }
      reg.api.updateScene({ elements: [...now, ...reg.restore(added)], captureUpdate: "IMMEDIATELY" });
    },
    { path, shapes, moves },
  );
}

/** Seeds a Sketch board through the agent (paced, at full speed): rectangles with ids and labels. */
const rects = (items: Array<{ id: string; label?: string; x?: number; y?: number; width?: number; height?: number }>) => items.map((r) => ({ type: "rectangle", ...r }));

test("AT-6 I draw on a Sketch board: it is saved, there after a reload, and exports as Excalidraw JSON", async ({ page }) => {
  await start(page, { tiles: [idle()] });
  await newBoard(page, "login", "sketch");
  await expect(page.locator('[data-testid="pp-sketch"] .excalidraw')).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("pp-sketch")).toHaveAttribute("data-editable", "true");
  // A rectangle, drawn with the mouse.
  const box = (await page.locator('[data-testid="pp-sketch"] canvas.interactive').boundingBox())!;
  // The canvas takes the keyboard (the ask box has it until then).
  await page.mouse.click(box.x + 60, box.y + 60);
  await page.keyboard.press("r");
  await page.mouse.move(box.x + 200, box.y + 150);
  await page.mouse.down();
  await page.mouse.move(box.x + 380, box.y + 230, { steps: 8 });
  await page.mouse.up();
  // Its label, typed into it.
  await page.keyboard.press("Enter");
  await page.keyboard.type("Sign in");
  await page.keyboard.press("Escape");
  await expect.poll(async () => liveEls((await board(page, "login"))!.content).map((e) => `${e.type}:${e.text ?? ""}`).sort(), { timeout: 10_000 }).toEqual(["rectangle:", "text:Sign in"]);
  await reloadKeepingTiles(page);
  await openPane(page, "boards");
  await page.locator('[data-testid="pp-board-row"][data-name="login"] [data-testid="pp-board-open"]').click();
  await expect.poll(async () => (await sketchElements(page, "board:login")).map((e) => `${e.type}:${e.text ?? ""}`).sort(), { timeout: 20_000 }).toEqual(["rectangle:", "text:Sign in"]);
  await page.getByTestId("pp-board-export").click();
  await page.getByTestId("pp-export-format").selectOption("excalidraw");
  await page.getByTestId("pp-export-go").click();
  await expect(page.getByTestId("pp-export-result")).toHaveText("Exported to design/login.excalidraw");
  const file = JSON.parse((await fileText(page, "design/login.excalidraw"))!);
  expect(file.type).toBe("excalidraw");
  expect(file.elements.some((e: { type: string; text?: string }) => e.type === "text" && e.text === "Sign in")).toBe(true);
});

test("AT-8 the agent draws a Mermaid flow element by element, narrating first; arrows after both ends; a chapter", async ({ page }) => {
  await start(page, { tiles: [idle({ narrateFirst: true, followFile: true })] });
  await newBoard(page, "flow", "sketch");
  await expect(page.locator('[data-testid="pp-sketch"] .excalidraw')).toBeVisible({ timeout: 20_000 });
  await script(page, [{ name: "draw_on_board", args: { board: "flow", title: "Draw the login flow", explanation: "Here is the login flow.", mermaid: "flowchart TD\n  A[Login] --> B[Check]\n  B --> C[Home]\n  C --> D[Done]" } }]);
  const counts: number[] = [];
  for (let i = 0; i < 300; i++) {
    counts.push(await sketchCount(page, "board:flow"));
    if (i > 5 && !(await page.evaluate(() => Object.values((window as unknown as { __WS_PAIR_CONTROLLERS__: Record<string, { snapshot(): { turnActive: boolean } }> }).__WS_PAIR_CONTROLLERS__).some((c) => c.snapshot().turnActive)))) break;
    await page.waitForTimeout(100);
  }
  expect((await results(page, "draw_on_board"))[0]).toMatch(/^drew \d+ elements on board:flow/);
  const distinct = counts.filter((n, i) => i === 0 || n > counts[i - 1]!);
  expect(new Set(distinct.filter((n) => n > 0)).size).toBeGreaterThanOrEqual(4);
  const trace = await events(page);
  const firstSentence = trace.find((e) => e.type === "sentence_start" && e.text === "Here is the login flow.")!;
  const firstScene = trace.find((e) => e.type === "editor_scene")!;
  expect(Number(firstSentence.at)).toBeLessThanOrEqual(Number(firstScene.at));
  expect(trace.indexOf(firstSentence)).toBeLessThan(trace.indexOf(firstScene));
  // Every arrow appears only once both of its ends are on the board.
  const seen = new Set<string>();
  for (const e of trace.filter((x) => x.type === "editor_scene")) {
    const els = liveEls(String(e.content));
    const ids = new Set(els.map((x) => x.id));
    for (const a of els.filter((x) => x.type === "arrow" && !seen.has(x.id))) {
      seen.add(a.id);
      for (const end of [a.startBinding, a.endBinding] as Array<{ elementId: string } | null>) if (end) expect(ids.has(end.elementId)).toBe(true);
    }
  }
  expect(seen.size).toBe(3);
  await openPane(page, "changes");
  await expect(page.getByTestId("pp-change").filter({ hasText: "Draw the login flow" })).toHaveCount(1);
});

test("AT-9 the agent sketches a login form with the wireframe kit: grouped ordinary shapes, labelled, not overlapping", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })] });
  await newBoard(page, "login", "sketch");
  await script(page, [
    {
      name: "draw_on_board",
      args: {
        board: "login",
        explanation: "A login screen.",
        components: [{ component: "navbar", label: "Acme", items: ["Help"] }, { component: "text_input", label: "Email", items: ["you@example.com"] }, { component: "text_input", label: "Password" }, { component: "checkbox", label: "Remember me" }, { component: "button", label: "Sign in" }],
      },
    },
  ]);
  await untilIdle(page);
  const els = liveEls((await board(page, "login"))!.content) as Array<{ id: string; type: string; text?: string; x: number; y: number; width: number; height: number; groupIds: string[] }>;
  const texts = els.filter((e) => e.type === "text").map((e) => e.text);
  for (const label of ["Email", "Password", "Remember me", "Sign in"]) expect(texts).toContain(label);
  expect(new Set(els.map((e) => e.type))).toEqual(new Set(["rectangle", "text"]));
  const groups = new Map<string, typeof els>();
  for (const e of els) for (const g of e.groupIds) groups.set(g, [...(groups.get(g) ?? []), e]);
  expect(groups.size).toBe(5);
  const boxes = [...groups.values()].map((g) => ({ x1: Math.min(...g.map((e) => e.x)), y1: Math.min(...g.map((e) => e.y)), x2: Math.max(...g.map((e) => e.x + e.width)), y2: Math.max(...g.map((e) => e.y + e.height)) }));
  for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) expect(a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2).toBe(false);
  await page.getByTestId("pp-sketch").screenshot({ path: test.info().outputPath("AT-9-login-form.png") });
});

test("AT-10 pause stops the drawing; 2× draws faster than 1×", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })] });
  await newBoard(page, "s", "sketch");
  const ten = Array.from({ length: 10 }, (_, i) => ({ type: "rectangle", label: `Box ${i}` }));
  await script(page, [{ name: "draw_on_board", args: { board: "s", explanation: "", elements: ten } }]);
  await expect.poll(() => sketchCount(page, "board:s"), { timeout: 20_000 }).toBeGreaterThanOrEqual(4);
  await page.getByTestId("pp-play").click();
  await page.waitForTimeout(300);
  const held = await sketchCount(page, "board:s");
  for (let i = 0; i < 8; i++) {
    await page.waitForTimeout(250);
    expect(await sketchCount(page, "board:s")).toBe(held);
  }
  await page.getByTestId("pp-play").click();
  await untilIdle(page);
  const time = async (name: string) => {
    await script(page, [{ name: "draw_on_board", args: { board: name, explanation: "", elements: Array.from({ length: 6 }, (_, i) => ({ type: "rectangle", label: `Card ${i}` })) } }]);
    await untilIdle(page);
    const trace = (await events(page)).filter((e) => (e.type === "editor_scene" || e.type === "editor_saved") && e.path === `board:${name}`);
    return Number(trace[trace.length - 1]!.at) - Number(trace[0]!.at);
  };
  const one = await time("one");
  await page.evaluate(() => Object.values((window as unknown as { __WS_PAIR_CONTROLLERS__: Record<string, { setPlaySpeed(n: number): boolean }> }).__WS_PAIR_CONTROLLERS__)[0]!.setPlaySpeed(2));
  const two = await time("two");
  expect(two).toBeLessThanOrEqual(one * 0.7);
});

test("AT-11 the agent changes elements by id: resize, relabel, delete; an unknown id changes nothing", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })] });
  await newBoard(page, "s", "sketch");
  await script(page, [{ name: "draw_on_board", args: { board: "s", explanation: "", elements: rects([{ id: "sidebar", label: "Sidebar", x: 0, y: 0, width: 300, height: 400 }, { id: "btn", label: "Old", x: 400, y: 0, width: 120, height: 40 }, { id: "third", x: 400, y: 100, width: 50, height: 50 }]) } }]);
  await untilIdle(page);
  await script(page, [
    { name: "update_board_elements", args: { board: "s", explanation: "Making the sidebar narrower.", changes: [{ id: "sidebar", width: 200 }] } },
    { name: "update_board_elements", args: { board: "s", explanation: "Renaming the button.", changes: [{ id: "btn", label: "Save" }] } },
    { name: "delete_board_elements", args: { board: "s", explanation: "Removing the extra box.", ids: ["third"] } },
  ]);
  await untilIdle(page);
  const before = (await board(page, "s"))!.content;
  await script(page, [{ name: "update_board_elements", args: { board: "s", explanation: "Nope.", changes: [{ id: "nope", width: 1 }] } }]);
  await untilIdle(page);
  const els = liveEls((await board(page, "s"))!.content);
  expect(els.find((e) => e.id === "sidebar")!.width).toBe(200);
  expect(els.find((e) => e.type === "text" && e.containerId === "btn")!.text).toBe("Save");
  expect(els.some((e) => e.id === "third")).toBe(false);
  const said = (await events(page)).filter((e) => e.type === "sentence_start").map((e) => e.text);
  for (const s of ["Making the sidebar narrower.", "Renaming the button.", "Removing the extra box."]) expect(said).toContain(s);
  expect((await results(page, "update_board_elements")).slice(-1)[0]).toMatch(/^ERROR: no element with id "nope"/);
  expect((await board(page, "s"))!.content).toBe(before);
});

test("AT-12 read_board: a sketch as text with a PNG for the model, a note as its Markdown", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })] });
  await newBoard(page, "plan", "notes");
  await newBoard(page, "s", "sketch");
  await script(page, [
    { name: "type_code", args: { path: "board:plan", code: "# Plan\n- a\n", explanation: "" } },
    { name: "draw_on_board", args: { board: "s", explanation: "", elements: [...rects([{ id: "a", label: "Cart", x: 0, y: 0, width: 120, height: 60 }, { id: "b", label: "Pay", x: 300, y: 0, width: 120, height: 60 }]), { type: "arrow", id: "a1", from: "a", to: "b", label: "checkout" }] } },
    { name: "read_board", args: { board: "s" } },
    { name: "read_board", args: { board: "plan" } },
  ]);
  await untilIdle(page);
  const [sketch, notes] = await results(page, "read_board");
  expect(sketch!.startsWith(RICH)).toBe(true);
  const rich = JSON.parse(sketch!.slice(RICH.length)) as { text: string; images: Array<{ data: string; mimeType: string }> };
  expect(rich.text).toContain('- a: rectangle "Cart" at (0, 0) size 120×60');
  expect(rich.text).toContain('- b: rectangle "Pay" at (300, 0) size 120×60');
  expect(rich.text).toContain("- a1: Cart → Pay (checkout) — from a to b");
  expect(rich.images[0]!.mimeType).toBe("image/png");
  expect(atob(rich.images[0]!.data.slice(0, 8)).startsWith("\x89PNG")).toBe(true);
  expect(notes).toBe("# Plan\n- a\n");
});

test("AT-13 rewinding shows a board as it was: 3 of 6 elements, the note's first version; live shows the latest", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })] });
  await newBoard(page, "flow", "sketch");
  await page.getByTestId("pp-follow").click();
  await script(page, [
    { name: "draw_on_board", args: { board: "flow", title: "First three", explanation: "", elements: rects([{ id: "a" }, { id: "b" }, { id: "c" }]) } },
    { name: "draw_on_board", args: { board: "flow", title: "Three more", explanation: "", elements: rects([{ id: "d" }, { id: "e" }, { id: "f" }]) } },
    { name: "type_code", args: { path: "board:plan", code: "version one\n", explanation: "", title: "Note one" } },
    { name: "type_code", args: { path: "board:plan", code: "version two\n", explanation: "", title: "Note two" } },
  ]);
  await untilIdle(page);
  await openPane(page, "changes");
  // Paused, a seek stays where it lands.
  await page.getByTestId("pp-play").click();
  await page.getByTestId("pp-change").filter({ hasText: "Three more" }).click();
  await expect(page.getByTestId("pp-file-path")).toHaveText("board:flow");
  await expect.poll(() => sketchCount(page, "board:flow"), { timeout: 10_000 }).toBe(3);
  await page.getByTestId("pp-change").filter({ hasText: "Note two" }).click();
  await expect(page.getByTestId("pp-file-path")).toHaveText("board:plan");
  await expect(page.getByTestId("pp-editor-text")).toHaveText("version one\n");
  await page.getByTestId("pp-behind").click();
  await expect(page.getByTestId("pp-editor-text")).toHaveText("version two\n");
  await openPane(page, "boards");
  await page.locator('[data-testid="pp-board-row"][data-name="flow"] [data-testid="pp-board-open"]').click();
  await expect.poll(() => sketchCount(page, "board:flow"), { timeout: 10_000 }).toBe(6);
});

test("AT-14 Follow file follows the agent onto a board; off, my file stays", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })], files: { "app.ts": "export const a = 1;\n" } });
  await script(page, [{ name: "show_file", args: { path: "app.ts" } }]);
  await untilIdle(page);
  await expect(page.getByTestId("pp-file-path")).toHaveText("app.ts");
  await script(page, [{ name: "draw_on_board", args: { board: "flow", explanation: "", elements: rects([{ id: "a" }]) } }]);
  await expect(page.getByTestId("pp-file-path")).toHaveText("board:flow", { timeout: 20_000 });
  await untilIdle(page);
  await page.getByTestId("pp-rail-files").click();
  await page.locator('[data-testid="pp-files-row"][data-path="app.ts"]').click();
  await expect(page.getByTestId("pp-follow")).toHaveAttribute("aria-pressed", "false");
  await script(page, [{ name: "draw_on_board", args: { board: "flow", explanation: "", elements: rects([{ id: "b" }]) } }]);
  await untilIdle(page);
  await expect(page.getByTestId("pp-file-path")).toHaveText("app.ts");
});

test("AT-15 drawing while the agent works takes the wheel; handing back tells it what I changed", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })], msPerChar: 30 });
  await newBoard(page, "s", "sketch");
  await page.getByTestId("pp-follow").click();
  await script(page, [{ name: "draw_on_board", args: { board: "s", explanation: "", elements: rects([{ id: "header", label: "Header", x: 0, y: 0, width: 300, height: 60 }]) } }]);
  await untilIdle(page);
  await script(page, [{ name: "say", args: { text: "Let me think about the layout of this page for a while, there is a lot to consider here before drawing anything else." } }]);
  await expect(page.getByTestId("pp-status")).toContainText("Speaking", { timeout: 10_000 });
  await draw(page, "board:s", [{ id: "search", x: 0, y: 120, label: "Search" }], [{ id: "header", dx: 80 }]);
  await expect.poll(() => page.evaluate(() => Object.values((window as unknown as { __WS_PAIR_CONTROLLERS__: Record<string, { snapshot(): { wheel: { state: string } } }> }).__WS_PAIR_CONTROLLERS__)[0]!.snapshot().wheel.state), { timeout: 10_000 }).toBe("driving");
  await expect(page.getByTestId("pp-driving-banner")).toBeVisible();
  await expect.poll(async () => liveEls((await board(page, "s"))!.content).some((e) => e.id === "search"), { timeout: 10_000 }).toBe(true);
  await page.getByTestId("pp-ask").fill("add search");
  await page.getByTestId("pp-hand-back").click();
  await expect.poll(async () => (await pairLog(page)).filter((l) => l.kind === "tool_result").map((l) => String(l.result)).find((r) => r.startsWith("NOT RUN")) ?? "", { timeout: 20_000 }).toMatch(/added rectangle "Search" \(search\)[\s\S]*rectangle "Header" \(header\): moved[\s\S]*add search/);
});

test("AT-16 selections on boards travel as chips; a removed chip doesn't", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })] });
  await newBoard(page, "plan", "notes");
  await newBoard(page, "login", "sketch");
  await page.getByTestId("pp-follow").click();
  await script(page, [
    { name: "type_code", args: { path: "board:plan", code: "- one\n- two\n- three\n", explanation: "" } },
    { name: "draw_on_board", args: { board: "login", explanation: "", elements: rects([{ id: "email", label: "Email" }, { id: "password", label: "Password" }, { id: "signin", label: "Sign in" }]) } },
  ]);
  await untilIdle(page);
  const select = (ids: string[]) =>
    page.evaluate((ids) => {
      const reg = (window as unknown as { __WS_PAIR_SKETCH__: Record<string, { api: { updateScene(u: unknown): void } }> }).__WS_PAIR_SKETCH__["board:login"]!;
      reg.api.updateScene({ appState: { selectedElementIds: Object.fromEntries(ids.map((id) => [id, true])) } });
    }, ids);
  await expect(page.getByTestId("pp-file-path")).toHaveText("board:login");
  await select(["signin"]);
  await expect(page.getByTestId("pp-chip")).toHaveAttribute("data-label", "1 element · login");
  await page.getByTestId("pp-chip-remove").click();
  await expect(page.getByTestId("pp-chip")).toHaveCount(0);
  await select(["email", "password"]);
  await expect(page.getByTestId("pp-chip")).toHaveAttribute("data-label", "2 elements · login");
  await page.getByTestId("pp-ask").fill("make these wider");
  await page.getByTestId("pp-ask").press("Enter");
  await untilIdle(page);
  let sent = (await pairLog(page)).filter((l) => l.kind === "send").map((l) => String(l.prompt)).pop()!;
  expect(sent).toContain('They selected 2 elements on board:login:\n- email: rectangle "Email"\n- password: rectangle "Password"');
  expect(sent).not.toContain("signin");
  // Two lines of the note.
  await openPane(page, "boards");
  await page.locator('[data-testid="pp-board-row"][data-name="plan"] [data-testid="pp-board-open"]').click();
  await page.locator('[data-testid="pp-editor"] .view-line').nth(1).click();
  await page.keyboard.press("Home");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+End");
  await expect(page.getByTestId("pp-chip")).toHaveAttribute("data-label", "board:plan:2–3", { timeout: 5_000 });
  await page.getByTestId("pp-ask").fill("shorten");
  await page.getByTestId("pp-ask").press("Enter");
  await untilIdle(page);
  sent = (await pairLog(page)).filter((l) => l.kind === "send").map((l) => String(l.prompt)).pop()!;
  expect(sent).toContain("<<<SELECTION board:plan:2–3\n- two\n- three\nSELECTION>>>");
});

test("AT-17 show_board glides to off-screen elements and outlines them; nothing changes, no chapter; it replays", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })] });
  await newBoard(page, "s", "sketch");
  await page.getByTestId("pp-follow").click();
  await script(page, [{ name: "draw_on_board", args: { board: "s", explanation: "", elements: rects([{ id: "home", x: 0, y: 0 }, { id: "far1", x: 4000, y: 3000 }, { id: "far2", x: 4300, y: 3100 }]) } }]);
  await untilIdle(page);
  const chapters = await page.evaluate(() => Object.values((window as unknown as { __WS_PAIR_CONTROLLERS__: Record<string, { snapshot(): { playback: { chapters: unknown[] } } }> }).__WS_PAIR_CONTROLLERS__)[0]!.snapshot().playback.chapters.length);
  const before = (await board(page, "s"))!.content;
  await script(page, [{ name: "show_board", args: { board: "s", ids: ["far1", "far2"], explanation: "These two are the checkout buttons, far down the page." } }]);
  await expect(page.getByTestId("pp-board-outline")).toBeVisible({ timeout: 10_000 });
  const inView = () =>
    page.evaluate(() => {
      const reg = (window as unknown as { __WS_PAIR_SKETCH__: Record<string, { api: { getAppState(): { scrollX: number; scrollY: number; width: number; height: number; zoom: { value: number } }; getSceneElements(): Array<{ id: string; x: number; y: number; width: number; height: number }> } }> }).__WS_PAIR_SKETCH__["board:s"]!;
      const s = reg.api.getAppState();
      const v = { x: -s.scrollX, y: -s.scrollY, w: s.width / s.zoom.value, h: s.height / s.zoom.value };
      return reg.api.getSceneElements().filter((e) => e.id.startsWith("far")).every((e) => e.x >= v.x && e.y >= v.y && e.x + e.width <= v.x + v.w && e.y + e.height <= v.y + v.h);
    });
  await expect.poll(inView, { timeout: 10_000 }).toBe(true);
  await untilIdle(page);
  expect((await board(page, "s"))!.content).toBe(before);
  expect(await page.evaluate(() => Object.values((window as unknown as { __WS_PAIR_CONTROLLERS__: Record<string, { snapshot(): { playback: { chapters: unknown[] } } }> }).__WS_PAIR_CONTROLLERS__)[0]!.snapshot().playback.chapters.length)).toBe(chapters);
  // The agent's next drawing step ends the outline; rewound to that moment, it shows again.
  await script(page, [{ name: "draw_on_board", args: { board: "s", explanation: "", elements: rects([{ id: "more", x: 0, y: 200 }]) } }]);
  await untilIdle(page);
  await expect(page.getByTestId("pp-board-outline")).toBeHidden();
  await page.evaluate(() => {
    const c = Object.values((window as unknown as { __WS_PAIR_CONTROLLERS__: Record<string, { timeline: { events: Array<{ kind: string; t: number }> }; seek(t: number): Promise<boolean>; pause(): void }> }).__WS_PAIR_CONTROLLERS__)[0]!;
    const t = c.timeline.events.find((e) => e.kind === "point")!.t;
    c.pause();
    return c.seek(t + 1);
  });
  await expect(page.getByTestId("pp-board-outline")).toBeVisible({ timeout: 10_000 });
});

test("AT-18 export into the workspace by me (md, excalidraw, svg, png) and by the agent; each is a file change", async ({ page }) => {
  await start(page, { tiles: [idle({ followFile: true })] });
  await newBoard(page, "plan", "notes");
  await newBoard(page, "login", "sketch");
  await page.getByTestId("pp-follow").click();
  await script(page, [
    { name: "type_code", args: { path: "board:plan", code: "# Plan\n- a\n", explanation: "" } },
    { name: "draw_on_board", args: { board: "login", explanation: "", elements: rects([{ id: "a", label: "Sign in" }]) } },
  ]);
  await untilIdle(page);
  const exportAs = async (name: string, format: string) => {
    await openPane(page, "boards");
    await page.locator(`[data-testid="pp-board-row"][data-name="${name}"] [data-testid="pp-board-open"]`).click();
    await page.getByTestId("pp-board-export").click();
    await page.getByTestId("pp-export-format").selectOption(format);
    await page.getByTestId("pp-export-go").click();
    await expect(page.getByTestId("pp-export-result")).toHaveText(`Exported to design/${name}.${format}`, { timeout: 20_000 });
  };
  await exportAs("plan", "md");
  await exportAs("login", "excalidraw");
  await exportAs("login", "svg");
  await exportAs("login", "png");
  expect(await fileText(page, "design/plan.md")).toBe("# Plan\n- a\n");
  expect(JSON.parse((await fileText(page, "design/login.excalidraw"))!).type).toBe("excalidraw");
  expect((await fileText(page, "design/login.svg"))!.startsWith("<svg")).toBe(true);
  expect((await fileText(page, "design/login.png"))!.slice(0, 4)).toBe("\x89PNG");
  await openPane(page, "changes");
  for (const title of ["Exported board:plan → design/plan.md", "Exported board:login → design/login.excalidraw", "Exported board:login → design/login.svg", "Exported board:login → design/login.png"]) await expect(page.getByTestId("pp-change").filter({ hasText: title })).toHaveCount(1);
  await page.getByTestId("pp-rail-files").click();
  await expect(page.locator('[data-testid="pp-files-row"][data-path="design"]')).toHaveCount(1);
  // The agent, when asked.
  await script(page, [{ name: "export_board", args: { board: "plan", format: "md", folder: "docs", explanation: "Putting the plan in the repo." } }]);
  await untilIdle(page);
  expect(await fileText(page, "docs/plan.md")).toBe("# Plan\n- a\n");
  expect((await results(page, "export_board"))[0]).toBe("exported board:plan to docs/plan.md");
});
