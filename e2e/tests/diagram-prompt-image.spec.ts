/**
 * Prompt image in the Diagram tile (ADR 048). Covers the browser-build side of
 * AT-1..AT-8 in files/features/diagram-prompt-image/acceptance.md: the
 * in-memory backend stands in for the native runner. It logs each run's argv
 * (`diagram_image_start`) and each kill (`diagram_image_kill`), and its
 * `finishDiagramImage` hook ends a fake run with an image, a failure or a
 * timeout.
 */
import { test, expect, type Page } from "@playwright/test";

type El = { id: string; type: string; x: number; y: number; width: number; height: number; fileId?: string; isDeleted?: boolean; customData?: Record<string, unknown> };
type Scene = { elements: El[]; files: Record<string, { dataURL: string }> };
type Log = Array<{ cmd: string; args: Record<string, unknown> }>;

let pageErrors: string[] = [];
test.beforeEach(() => { pageErrors = []; });
test.afterEach(() => { expect(pageErrors).toEqual([]); });

interface SeedTile { type: string; title: string; boards?: Array<{ name: string; scene?: unknown }> }

async function start(page: Page, opts: { tiles?: SeedTile[]; projects?: Array<{ name: string; directory: string; copilot_command?: string }> } = {}) {
  page.on("pageerror", (e) => pageErrors.push(e.message));
  await page.addInitScript(({ tiles, projects }) => {
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: { get_setting: () => null, set_setting: () => null, list_git_hooks: () => [], git_current_branch: () => "main", watch_directory: () => null, unwatch_directory: () => null },
      __WS_DEMO_SEED__: { projects, workstreams: [{ name: "Draw", directory: "/demo/draw", loaded: true, project: projects[0]?.name, tiles }] },
    });
  }, { tiles: opts.tiles ?? [{ type: "diagram", title: "Diagram" }], projects: opts.projects ?? [] });
  await page.goto("/");
  await page.getByTestId("workstream-item").filter({ hasText: "Draw" }).click();
}

async function canvasBox(page: Page) {
  const canvas = page.getByTestId("diagram-canvas").locator("canvas.interactive");
  await expect(canvas).toBeVisible({ timeout: 15_000 });
  return (await canvas.boundingBox())!;
}

/** The open canvas's live elements and selection. */
async function onScreen(page: Page): Promise<{ elements: El[]; selected: string[] }> {
  const key = await page.getByTestId("diagram-canvas").getAttribute("data-diagram-key");
  return page.evaluate((key) => {
    const api = (window as unknown as { __WS_DIAGRAMS__: Record<string, { getSceneElements(): unknown[]; getAppState(): { selectedElementIds: Record<string, boolean> } }> }).__WS_DIAGRAMS__[key!];
    if (!api) return { elements: [], selected: [] };
    const sel = api.getAppState().selectedElementIds;
    return { elements: JSON.parse(JSON.stringify(api.getSceneElements())), selected: Object.keys(sel).filter((k) => sel[k]) };
  }, key);
}

/** Every board of the (only) Diagram tile, as stored. */
async function stored(page: Page): Promise<Array<{ id: string; name: string; scene: Scene }>> {
  return page.evaluate(async () => {
    const b = (window as unknown as { __WS_BACKEND__: { listWorkstreams(): Promise<Array<{ id: string }>>; listTiles(id: string): Promise<Array<{ id: string; tile_type: string }>>; diagramListBoards(id: string): Promise<Array<{ id: string; name: string; scene_json: string }>> } }).__WS_BACKEND__;
    const [ws] = await b.listWorkstreams();
    const tile = (await b.listTiles(ws.id)).find((t) => t.tile_type === "diagram")!;
    return (await b.diagramListBoards(tile.id)).map((x) => ({ id: x.id, name: x.name, scene: JSON.parse(x.scene_json) }));
  });
}

async function additions(page: Page, boardId: string): Promise<Array<{ id: string; kind: string; status: string; error: string | null }>> {
  return page.evaluate(async (id) => {
    const b = (window as unknown as { __WS_BACKEND__: { diagramAdditions(id: string): Promise<Array<{ id: string; kind: string; status: string; error: string | null }>> } }).__WS_BACKEND__;
    return (await b.diagramAdditions(id)).map(({ id, kind, status, error }) => ({ id, kind, status, error }));
  }, boardId);
}

const invokeLog = (page: Page) => page.evaluate(() => (window as unknown as { __WS_INVOKE_LOG__?: Log }).__WS_INVOKE_LOG__ ?? []);
const spawns = async (page: Page) => (await invokeLog(page)).filter((e) => e.cmd === "diagram_image_start");
const kills = async (page: Page) => (await invokeLog(page)).filter((e) => e.cmd === "diagram_image_kill");

/** A solid PNG data URL of the given size, drawn in the page. */
async function png(page: Page, width: number, height: number, color = "#3b5bdb"): Promise<string> {
  return page.evaluate(({ width, height, color }) => {
    const c = document.createElement("canvas");
    c.width = width;
    c.height = height;
    const g = c.getContext("2d")!;
    g.fillStyle = color;
    g.fillRect(0, 0, width, height);
    return c.toDataURL("image/png");
  }, { width, height, color });
}

async function pngSize(page: Page, dataURL: string): Promise<[number, number]> {
  return page.evaluate(async (url) => {
    const img = new Image();
    img.src = url;
    await img.decode();
    return [img.naturalWidth, img.naturalHeight] as [number, number];
  }, dataURL);
}

/** Ends a fake run (the native runner's outcome). */
async function finish(page: Page, id: string, result: unknown) {
  await page.evaluate(async ({ id, result }) => {
    const b = (window as unknown as { __WS_BACKEND__: { finishDiagramImage(id: string, r: unknown): Promise<void> } }).__WS_BACKEND__;
    await b.finishDiagramImage(id, result);
  }, { id, result });
}

async function prompt(page: Page, text: string, shape: "Square" | "Landscape" | "Portrait" = "Square", quality?: "Auto" | "Low" | "Medium" | "High") {
  await page.getByTestId("diagram-prompt-image-open").click();
  await page.getByTestId("prompt-image-input").fill(text);
  await page.getByTestId("prompt-image-shape").filter({ hasText: shape }).click();
  if (quality) await page.getByTestId("prompt-image-quality").filter({ hasText: quality }).click();
  await page.getByTestId("prompt-image-generate").click();
}

/** Selects elements on the open canvas, as a click would. */
async function select(page: Page, ids: string[]) {
  const key = await page.getByTestId("diagram-canvas").getAttribute("data-diagram-key");
  await page.evaluate(({ key, ids }) => {
    const api = (window as unknown as { __WS_DIAGRAMS__: Record<string, { updateScene(s: unknown): void }> }).__WS_DIAGRAMS__[key!];
    api.updateScene({ appState: { selectedElementIds: Object.fromEntries(ids.map((id) => [id, true])) } });
  }, { key, ids });
}

const isPlaceholder = (e: El) => typeof e.customData?.promptImagePending === "string";
const images = (els: El[]) => els.filter((e) => e.type === "image");

test.describe("Prompt image", () => {
  test("AT-1: the button sits next to Import Mermaid; the dialog generates into a centred, landscape Generating… placeholder", async ({ page }) => {
    await start(page);
    const box = await canvasBox(page);
    const mermaid = (await page.getByTestId("diagram-mermaid-open").boundingBox())!;
    const button = (await page.getByTestId("diagram-prompt-image-open").boundingBox())!;
    expect(button.x - (mermaid.x + mermaid.width)).toBeGreaterThanOrEqual(0);
    expect(button.x - (mermaid.x + mermaid.width)).toBeLessThan(12);
    expect(Math.abs(button.y - mermaid.y)).toBeLessThan(2);
    await expect(page.getByTestId("diagram-prompt-image-open")).toHaveText(/Prompt image/);

    await page.getByTestId("diagram-prompt-image-open").click();
    await expect(page.getByTestId("prompt-image-input")).toBeVisible();
    await expect(page.getByTestId("prompt-image-shape")).toHaveText(["Square", "Landscape", "Portrait"]);
    await expect(page.getByTestId("prompt-image-shape").filter({ hasText: "Square" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("prompt-image-dialog-cancel")).toBeVisible();
    await expect(page.getByTestId("prompt-image-generate")).toBeDisabled();
    await page.getByTestId("prompt-image-input").fill("a red fox, flat icon");
    await page.getByTestId("prompt-image-shape").filter({ hasText: "Landscape" }).click();
    await expect(page.getByTestId("prompt-image-generate")).toBeEnabled();
    await page.getByTestId("prompt-image-generate").click();

    await expect(page.getByTestId("prompt-image-dialog")).toHaveCount(0);
    const card = page.getByTestId("prompt-image-placeholder");
    await expect(card).toHaveCount(1);
    await expect(card.getByTestId("prompt-image-status")).toHaveText(/^Generating… 0:0\d$/);
    const at = (await card.boundingBox())!;
    const cx = at.x + at.width / 2, cy = at.y + at.height / 2;
    expect(Math.abs(cx - (box.x + box.width / 2))).toBeLessThan(box.width * 0.1);
    expect(Math.abs(cy - (box.y + box.height / 2))).toBeLessThan(box.height * 0.1);
    expect(at.width / at.height).toBeCloseTo(1.5, 1);
    const ph = (await onScreen(page)).elements.filter(isPlaceholder);
    expect(ph).toHaveLength(1);
    expect(ph[0]).toMatchObject({ type: "rectangle", strokeStyle: "dashed" });
    await expect(card.getByTestId("prompt-image-status")).toHaveText(/^Generating… 0:0[1-9]$/, { timeout: 4_000 });
  });
  test("AT-2: each generation is one headless run of the configured command, in a temp folder, with the prompt verbatim; --model only when the command has none", async ({ page }) => {
    await start(page, { projects: [{ name: "Repo", directory: "/demo/draw", copilot_command: "my-copilot --yolo" }] });
    await canvasBox(page);
    await prompt(page, "a red fox, flat icon", "Landscape");
    await expect.poll(async () => (await spawns(page)).length).toBe(1);
    const [first] = await spawns(page);
    const args = first.args.args as string[];
    expect(first.args.program).toBe("my-copilot");
    expect(args[0]).toBe("--yolo");
    expect(args[1]).toBe("-p");
    expect(args[3]).toMatch(/^--session-id=[0-9a-f-]{36}$/);
    expect(args.slice(4)).toEqual(["--no-ask-user", "--output-format", "json", "--model", "gpt-6-luna"]);
    expect(String(first.args.cwd)).toMatch(/^\/tmp\/workstreams-image-/);
    const wrapped = args[2];
    expect(wrapped).toContain("<<<PROMPT\na red fox, flat icon\nPROMPT>>>");
    expect(wrapped).toContain("landscape (3:2)");
    expect(wrapped).toContain("image_generation tool exactly once");
    expect(wrapped).toContain("do not create, change or delete any files");
    // Auto quality (the default) leaves the choice to the image tool.
    expect(wrapped).not.toContain("quality");

    await page.evaluate(async () => {
      const b = (window as unknown as { __WS_BACKEND__: { listProjects(): Promise<Array<{ id: string }>>; updateProject(id: string, p: unknown): Promise<unknown> } }).__WS_BACKEND__;
      const [project] = await b.listProjects();
      await b.updateProject(project.id, { copilot_command: "my-copilot --model x" });
    });
    await prompt(page, "a red fox, flat icon", "Landscape");
    await expect.poll(async () => (await spawns(page)).length).toBe(2);
    const second = (await spawns(page))[1].args.args as string[];
    expect(second.slice(0, 2)).toEqual(["--model", "x"]);
    expect(second.filter((a) => a === "--model")).toHaveLength(1);
    expect(second).not.toContain("gpt-6-luna");
  });

  test("AT-3: the image replaces its placeholder on its own board while another shows, selected there, ≤ 1024 stored, and survives a restart", async ({ page }) => {
    await start(page, { tiles: [{ type: "diagram", title: "Diagram", boards: [{ name: "Ideas" }, { name: "Architecture", scene: { elements: [{ id: "arch", type: "ellipse", x: 0, y: 0, width: 80, height: 80 }], files: {} } }] }] });
    const box = await canvasBox(page);
    const [ideas, arch] = await stored(page);
    await prompt(page, "a red fox, flat icon");
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(1);
    const placeholder = (await onScreen(page)).elements.find(isPlaceholder)!;

    // Keep drawing while it generates.
    // Right of the placeholder, clear of the shape properties panel on the left.
    await page.mouse.click(box.x + box.width - 120, box.y + 300);
    await page.keyboard.press("r");
    await page.mouse.move(box.x + box.width - 200, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 150, box.y + 230, { steps: 4 });
    await page.mouse.move(box.x + box.width - 100, box.y + 260, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.press("Escape");
    await expect.poll(async () => (await onScreen(page)).elements.filter((e) => e.type === "rectangle" && !isPlaceholder(e)).length).toBe(1);
    const rect = (await onScreen(page)).elements.find((e) => e.type === "rectangle" && !isPlaceholder(e))!;

    await page.getByTestId("diagram-board-tab").filter({ hasText: "Architecture" }).click();
    await expect(page.getByTestId("diagram-board-tab").filter({ hasText: "Architecture" })).toHaveAttribute("data-active", "true");
    await canvasBox(page);
    const [g] = await additions(page, ideas.id);
    await finish(page, g.id, { image: { dataURL: await png(page, 1254, 1254), width: 1254, height: 1254 }, sentPrompt: "a red fox, flat icon" });
    await expect.poll(async () => (await additions(page, ideas.id)).length, { timeout: 10_000 }).toBe(0);

    const boards = await stored(page);
    const ideasScene = boards.find((b) => b.id === ideas.id)!.scene;
    expect(ideasScene.elements.map((e) => e.type).sort()).toEqual(["image", "rectangle"]);
    expect(ideasScene.elements.some(isPlaceholder)).toBe(false);
    const [img] = images(ideasScene.elements);
    expect(Math.max(img.width, img.height)).toBeLessThanOrEqual(512);
    expect(img.x + img.width / 2).toBeCloseTo(placeholder.x + placeholder.width / 2, 0);
    expect(img.y + img.height / 2).toBeCloseTo(placeholder.y + placeholder.height / 2, 0);
    expect(await pngSize(page, ideasScene.files[img.fileId!].dataURL)).toEqual([1024, 1024]);
    expect(boards.find((b) => b.id === arch.id)!.scene.elements.map((e) => e.id)).toEqual(["arch"]);
    expect(images((await onScreen(page)).elements)).toHaveLength(0);

    await page.getByTestId("diagram-board-tab").filter({ hasText: "Ideas" }).click();
    await canvasBox(page);
    await expect.poll(async () => (await onScreen(page)).selected).toEqual([img.id]);
    expect((await onScreen(page)).elements.map((e) => e.id).sort()).toEqual([img.id, rect.id].sort());

    // Restart: a fresh app whose storage holds what the tile saved.
    await page.waitForTimeout(800);
    const saved = await stored(page);
    const fresh = await page.context().newPage();
    await start(fresh, { tiles: [{ type: "diagram", title: "Diagram", boards: saved.map((b) => ({ name: b.name, scene: b.scene })) }] });
    await canvasBox(fresh);
    await expect.poll(async () => (await onScreen(fresh)).elements.map((e) => e.type).sort()).toEqual(["image", "rectangle"]);
    await expect(fresh.getByTestId("prompt-image-placeholder")).toHaveCount(0);
  });

  test("AT-4: three run at once, a fourth is refused, and Cancel kills its run and inserts nothing", async ({ page }) => {
    await start(page);
    await canvasBox(page);
    const [board] = await stored(page);
    for (const p of ["one", "two", "three"]) await prompt(page, p);
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(3);
    await prompt(page, "four");
    await expect(page.getByTestId("diagram-notice")).toContainText("3 images are already generating");
    expect(await spawns(page)).toHaveLength(3);
    const [first, second, third] = await additions(page, board.id);
    await page.locator(`[data-testid="prompt-image-placeholder"][data-addition-id="${second.id}"]`).getByTestId("prompt-image-cancel").click();
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(2);
    const pid = (await spawns(page))[1].args.pid;
    expect((await kills(page)).map((k) => k.args)).toEqual([{ additionId: second.id, pid }]);
    for (const g of [first, third]) await finish(page, g.id, { image: { dataURL: await png(page, 300, 200), width: 300, height: 200 } });
    await expect.poll(async () => images((await onScreen(page)).elements).length, { timeout: 10_000 }).toBe(2);
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(0);
    expect((await onScreen(page)).elements.filter(isPlaceholder)).toHaveLength(0);
    expect(await additions(page, board.id)).toEqual([]);
  });

  test("AT-5: each failure shows its reason in red with Retry and Dismiss; Retry inserts one image; Dismiss restores the board", async ({ page }) => {
    await start(page, { tiles: [{ type: "diagram", title: "Diagram", boards: [{ name: "Ideas", scene: { elements: [{ id: "mine", type: "rectangle", x: -400, y: -300, width: 100, height: 60 }], files: {} } }] }] });
    await canvasBox(page);
    const [board] = await stored(page);
    const before = (await onScreen(page)).elements.map((e) => e.id);
    await prompt(page, "a", "Square");
    await prompt(page, "b", "Square");
    await prompt(page, "c", "Square");
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(3);
    const [a, b, c] = await additions(page, board.id);
    await finish(page, a.id, { fail: "not_available" });
    await finish(page, b.id, { fail: "blocked", message: "blocked by safety" });
    await finish(page, c.id, { timeout: true });
    await prompt(page, "d", "Portrait");
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(4);
    const d = (await additions(page, board.id))[3];
    await finish(page, d.id, { fail: "error", message: "The run ended with exit code 1: Error: bad flag" });

    const card = (id: string) => page.locator(`[data-testid="prompt-image-placeholder"][data-addition-id="${id}"]`);
    await expect(card(a.id).getByTestId("prompt-image-error")).toContainText("isn't available for this Copilot account (plan or organisation policy)");
    await expect(card(b.id).getByTestId("prompt-image-error")).toContainText("blocked by safety");
    await expect(card(c.id).getByTestId("prompt-image-error")).toContainText("3 minutes");
    await expect(card(d.id).getByTestId("prompt-image-error")).toContainText("exit code 1");
    for (const id of [a.id, b.id, c.id, d.id]) {
      await expect(card(id)).toHaveAttribute("data-state", "failed");
      await expect(card(id)).toHaveCSS("border-top-color", "rgb(224, 49, 49)");
      await expect(card(id).getByTestId("prompt-image-retry")).toBeVisible();
      await expect(card(id).getByTestId("prompt-image-dismiss")).toBeVisible();
    }
    expect((await kills(page)).map((k) => k.args.additionId)).toEqual([c.id]);

    await card(d.id).getByTestId("prompt-image-retry").click();
    await expect.poll(async () => (await spawns(page)).length).toBe(5);
    const retry = (await spawns(page))[4].args.args as string[];
    const sent = retry[retry.indexOf("-p") + 1];
    expect(sent).toContain("<<<PROMPT\nd\nPROMPT>>>");
    expect(sent).toContain("portrait (2:3)");
    await finish(page, d.id, { image: { dataURL: await png(page, 200, 300), width: 200, height: 300 } });
    await expect.poll(async () => images((await onScreen(page)).elements).length, { timeout: 10_000 }).toBe(1);

    for (const id of [a.id, b.id, c.id]) await card(id).getByTestId("prompt-image-dismiss").click();
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(0);
    const after = (await onScreen(page)).elements;
    expect(after.filter((e) => e.type !== "image").map((e) => e.id)).toEqual(before);
    expect(await additions(page, board.id)).toEqual([]);
  });
  test("AT-6: with exactly one image selected the run edits it, and the result sits right of the untouched original", async ({ page }) => {
    await start(page);
    await canvasBox(page);
    const [board] = await stored(page);
    const ref = await png(page, 400, 200, "#e8590c");
    const other = await png(page, 100, 100, "#2f9e44");
    const key = await page.getByTestId("diagram-canvas").getAttribute("data-diagram-key");
    await page.evaluate(({ key, ref, other }) => {
      const api = (window as unknown as { __WS_DIAGRAMS__: Record<string, { addFiles(f: unknown[]): void; updateScene(s: unknown): void }> }).__WS_DIAGRAMS__[key!];
      api.addFiles([{ id: "f-ref", mimeType: "image/png", dataURL: ref, created: 1 }, { id: "f-other", mimeType: "image/png", dataURL: other, created: 1 }]);
      const img = (id: string, fileId: string, x: number, w: number, h: number) => ({ id, type: "image", fileId, x, y: 0, width: w, height: h, angle: 0, strokeColor: "transparent", backgroundColor: "transparent", fillStyle: "solid", strokeWidth: 1, strokeStyle: "solid", roughness: 0, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, status: "saved", scale: [1, 1], crop: null });
      api.updateScene({ elements: [img("fox", "f-ref", -300, 200, 100), img("leaf", "f-other", -500, 100, 100)] });
    }, { key, ref, other });
    await page.waitForTimeout(500);
    const before = await stored(page);
    const original = before[0].scene.elements.find((e) => e.id === "fox")!;

    for (const ids of [[], ["fox", "leaf"]]) {
      await select(page, ids);
      await page.getByTestId("diagram-prompt-image-open").click();
      await expect(page.getByTestId("prompt-image-input")).toBeVisible();
      await expect(page.getByTestId("prompt-image-reference")).toHaveCount(0);
      await page.getByTestId("prompt-image-dialog-cancel").click();
    }
    await select(page, ["fox"]);
    await page.getByTestId("diagram-prompt-image-open").click();
    await expect(page.getByTestId("prompt-image-reference")).toBeVisible();
    await expect(page.getByTestId("prompt-image-reference")).toHaveText("");
    await page.getByTestId("prompt-image-reference").check();
    await page.getByTestId("prompt-image-input").fill("make the background darker");
    await page.getByTestId("prompt-image-generate").click();

    await expect.poll(async () => (await spawns(page)).length).toBe(1);
    const run = (await spawns(page))[0].args;
    expect(run.reference).toBe(before[0].scene.files["f-ref"].dataURL);
    const wrapped = (run.args as string[])[(run.args as string[]).indexOf("-p") + 1];
    expect(wrapped).toContain('input_images [{"path": "/tmp/workstreams-image-');
    expect(wrapped).toContain("<<<PROMPT\nmake the background darker\nPROMPT>>>");
    const [g] = await additions(page, board.id);
    await finish(page, g.id, { image: { dataURL: await png(page, 512, 512, "#862e9c"), width: 512, height: 512 } });
    await expect.poll(async () => images((await onScreen(page)).elements).length, { timeout: 10_000 }).toBe(3);

    await page.waitForTimeout(500);
    const after = (await stored(page))[0].scene;
    const fox = after.elements.find((e) => e.id === "fox")!;
    expect({ x: fox.x, y: fox.y, width: fox.width, height: fox.height, fileId: fox.fileId }).toEqual({ x: original.x, y: original.y, width: original.width, height: original.height, fileId: original.fileId });
    expect(after.files["f-ref"].dataURL).toBe(before[0].scene.files["f-ref"].dataURL);
    const made = images(after.elements).find((e) => !["fox", "leaf"].includes(e.id))!;
    expect(made.x).toBeGreaterThan(fox.x + fox.width);
    expect(Math.abs(made.y - fox.y)).toBeLessThan(fox.height);
  });

  test("AT-7: a generated image shows its prompt, copies it, and Regenerate pre-fills the dialog (shape and quality)", async ({ page }) => {
    await start(page);
    await canvasBox(page);
    const [board] = await stored(page);
    await prompt(page, "a red fox, flat icon", "Landscape", "High");
    const [g] = await additions(page, board.id);
    const argv = (await spawns(page))[0].args.args as string[];
    expect(argv[argv.indexOf("-p") + 1]).toContain('Quality: pass quality "high".');
    await finish(page, g.id, { image: { dataURL: await png(page, 1536, 1024), width: 1536, height: 1024 }, sentPrompt: "a red fox, flat icon (landscape)" });
    await expect.poll(async () => images((await onScreen(page)).elements).length, { timeout: 10_000 }).toBe(1);
    const [img] = images((await onScreen(page)).elements);
    expect(img.customData?.promptImage).toEqual({ prompt: "a red fox, flat icon", sentPrompt: "a red fox, flat icon (landscape)", shape: "landscape", quality: "high", at: expect.any(String), sessionId: expect.any(String) });
    expect(Date.parse((img.customData!.promptImage as { at: string }).at)).toBeGreaterThan(0);

    await expect(page.getByTestId("prompt-image-strip-text")).toHaveText("Prompt image: a red fox, flat icon");
    await page.getByTestId("prompt-image-copy").click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __WS_CLIPBOARD_TEXT__?: string }).__WS_CLIPBOARD_TEXT__)).toBe("a red fox, flat icon");
    await page.getByTestId("prompt-image-regenerate").click();
    await expect(page.getByTestId("prompt-image-input")).toHaveValue("a red fox, flat icon");
    await expect(page.getByTestId("prompt-image-shape").filter({ hasText: "Landscape" })).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByTestId("prompt-image-quality").filter({ hasText: "High" })).toHaveAttribute("aria-pressed", "true");
  });
  test("AT-8: the tile runs an agent's prompt_image like the UI and places an agent's add_image beside the drawing, ≤ 1024 stored", async ({ page }) => {
    await start(page, { tiles: [{ type: "diagram", title: "Diagram", boards: [{ name: "B", scene: { elements: [{ id: "mine", type: "rectangle", x: 0, y: 0, width: 120, height: 60 }], files: {} } }] }] });
    await canvasBox(page);
    const [board] = await stored(page);
    const wide = await png(page, 2000, 1000);
    const ids = await page.evaluate(async ({ id, wide }) => {
      const b = (window as unknown as { __WS_BACKEND__: { queueDiagramPromptImage(id: string, p: string, s: string): { id: string }; queueDiagramImage(id: string, i: unknown, n: string): Promise<{ id: string }> } }).__WS_BACKEND__;
      const g = b.queueDiagramPromptImage(id, "a lighthouse", "portrait");
      const p = await b.queueDiagramImage(id, { dataURL: wide, width: 2000, height: 1000 }, "wide.png");
      return [g.id, p.id];
    }, { id: board.id, wide });
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(1);
    await expect(page.getByTestId("prompt-image-status")).toHaveText(/^Generating…/);
    expect(await spawns(page)).toHaveLength(1);
    await expect.poll(async () => images((await onScreen(page)).elements).length).toBe(1);
    await expect.poll(async () => (await additions(page, board.id)).map((a) => [a.kind, a.status])).toEqual([["prompt_image", "running"]]);
    await finish(page, ids[0], { image: { dataURL: await png(page, 1024, 1536), width: 1024, height: 1536 } });
    await expect.poll(async () => images((await onScreen(page)).elements).length, { timeout: 10_000 }).toBe(2);
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(0);

    await page.waitForTimeout(500);
    const scene = (await stored(page))[0].scene;
    const pics = images(scene.elements);
    expect(pics).toHaveLength(2);
    for (const p of pics) {
      const [w, h] = await pngSize(page, scene.files[p.fileId!].dataURL);
      expect(Math.max(w, h)).toBeLessThanOrEqual(1024);
      expect(Math.max(p.width, p.height)).toBeLessThanOrEqual(512);
    }
    const placed = pics.find((p) => p.customData?.wsAdditionId === ids[1])!;
    expect(placed.x).toBeGreaterThan(120);
    expect(await pngSize(page, scene.files[placed.fileId!].dataURL)).toEqual([1024, 512]);
    expect(scene.elements.find((e) => e.id === "mine")).toMatchObject({ x: 0, y: 0, width: 120, height: 60 });
    expect(await additions(page, board.id)).toEqual([]);
  });
  test("r1-f1: an image applied just before switching boards, inside the save debounce, survives", async ({ page }) => {
    await start(page, { tiles: [{ type: "diagram", title: "Diagram", boards: [{ name: "Ideas" }, { name: "Architecture" }] }] });
    const box = await canvasBox(page);
    const [ideas] = await stored(page);
    await prompt(page, "a red fox");
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(1);
    const [g] = await additions(page, ideas.id);
    const dataURL = await png(page, 300, 300);
    // Draw, then at once place the image and switch: the drawing's save is still pending.
    await page.mouse.click(box.x + box.width - 120, box.y + 300);
    await page.keyboard.press("r");
    await page.mouse.move(box.x + box.width - 200, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 100, box.y + 260, { steps: 4 });
    await page.mouse.up();
    await finish(page, g.id, { image: { dataURL, width: 300, height: 300 } });
    await expect.poll(async () => images((await onScreen(page)).elements).length, { timeout: 5_000, intervals: [10] }).toBe(1);
    await page.getByTestId("diagram-board-tab").filter({ hasText: "Architecture" }).click();
    await page.waitForTimeout(800);
    const scene = (await stored(page)).find((b) => b.id === ideas.id)!.scene;
    expect(scene.elements.map((e) => e.type).sort()).toEqual(["image", "rectangle"]);
    expect(scene.elements.some(isPlaceholder)).toBe(false);
    expect(await additions(page, ideas.id)).toEqual([]);
  });
  test("r3-f8: an image that doesn't decode fails its placeholder and inserts nothing", async ({ page }) => {
    await start(page);
    await canvasBox(page);
    const [board] = await stored(page);
    await prompt(page, "a red fox");
    await expect(page.getByTestId("prompt-image-placeholder")).toHaveCount(1);
    const whole = await png(page, 64, 64);
    const cut = await page.evaluate((url) => {
      const bytes = atob(url.split(",")[1]);
      return `data:image/png;base64,${btoa(bytes.slice(0, Math.floor(bytes.length / 2)))}`;
    }, whole);
    const [g] = await additions(page, board.id);
    await finish(page, g.id, { image: { dataURL: cut, width: 64, height: 64 } });
    const card = page.getByTestId("prompt-image-placeholder");
    await expect(card).toHaveAttribute("data-state", "failed");
    await expect(card.getByTestId("prompt-image-error")).toContainText("could not be read");
    expect(images((await onScreen(page)).elements)).toHaveLength(0);
  });
});
