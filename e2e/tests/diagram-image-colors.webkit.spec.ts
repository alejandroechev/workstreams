/**
 * Images on a dark Diagram board keep their colours in WebKit (ADR 048).
 *
 * The desktop app runs in WebKit on macOS. Excalidraw's dark mode inverts the
 * whole canvas with a CSS filter and un-inverts each image with the canvas
 * `context.filter`, which WebKit leaves disabled. Without the canvas filter
 * shim every image shows inverted (excalidraw/excalidraw#6516). Chromium supports the
 * filter natively, so this spec runs only in the WebKit project.
 */
import { test, expect, type Page } from "@playwright/test";

type El = { id: string; type: string; x: number; y: number; width: number; height: number };

async function start(page: Page) {
  await page.addInitScript(() => {
    Object.assign(window, {
      __WS_INVOKE_HANDLERS__: { get_setting: () => null, set_setting: () => null, list_git_hooks: () => [], git_current_branch: () => "main", watch_directory: () => null, unwatch_directory: () => null },
      __WS_DEMO_SEED__: { projects: [], workstreams: [{ name: "Draw", directory: "/demo/draw", loaded: true, tiles: [{ type: "diagram", title: "Diagram" }] }] },
    });
  });
  // WebKit may hit a cold dev server (Vite compiles on first load).
  await page.goto("/", { timeout: 90_000 });
  await page.getByTestId("workstream-item").filter({ hasText: "Draw" }).click({ timeout: 60_000 });
  await expect(page.getByTestId("diagram-canvas").locator("canvas.interactive")).toBeVisible({ timeout: 60_000 });
}

async function canvasApi<T>(page: Page, fn: string, arg?: unknown): Promise<T> {
  const key = await page.getByTestId("diagram-canvas").getAttribute("data-diagram-key");
  return page.evaluate(({ key, fn, arg }) => {
    const api = (window as unknown as { __WS_DIAGRAMS__: Record<string, Record<string, (a?: unknown) => unknown>> }).__WS_DIAGRAMS__[key!];
    return JSON.parse(JSON.stringify(api[fn](arg) ?? null));
  }, { key, fn, arg }) as Promise<T>;
}

test("an image on a dark board keeps its colours (white stays light, black stays dark)", async ({ page }) => {
  test.setTimeout(180_000);
  await start(page);
  await page.getByTestId("diagram-prompt-image-open").click({ timeout: 30_000 });
  await page.getByTestId("prompt-image-input").fill("colour probe");
  await page.getByTestId("prompt-image-generate").click();
  const run = await expect
    .poll(async () => page.evaluate(() => ((window as unknown as { __WS_INVOKE_LOG__?: Array<{ cmd: string; args: { additionId?: string } }> }).__WS_INVOKE_LOG__ ?? []).filter((e) => e.cmd === "diagram_image_start").length))
    .toBe(1);
  void run;
  await page.evaluate(async () => {
    const c = document.createElement("canvas");
    c.width = 400;
    c.height = 400;
    const g = c.getContext("2d")!;
    g.fillStyle = "#ffffff";
    g.fillRect(0, 0, 200, 400);
    g.fillStyle = "#000000";
    g.fillRect(200, 0, 200, 400);
    const w = window as unknown as {
      __WS_INVOKE_LOG__: Array<{ cmd: string; args: { additionId: string } }>;
      __WS_BACKEND__: { finishDiagramImage(id: string, r: unknown): Promise<void> };
    };
    const id = w.__WS_INVOKE_LOG__.find((e) => e.cmd === "diagram_image_start")!.args.additionId;
    await w.__WS_BACKEND__.finishDiagramImage(id, { image: { dataURL: c.toDataURL("image/png"), width: 400, height: 400 }, sentPrompt: "colour probe" });
  });
  await expect.poll(async () => (await canvasApi<El[]>(page, "getSceneElements")).filter((e) => e.type === "image").length, { timeout: 15_000 }).toBe(1);
  await canvasApi(page, "updateScene", { appState: { selectedElementIds: {} } });
  await page.waitForTimeout(800);

  const img = (await canvasApi<El[]>(page, "getSceneElements")).find((e) => e.type === "image")!;
  const view = await canvasApi<{ scrollX: number; scrollY: number; zoom: { value: number }; offsetLeft: number; offsetTop: number; theme: string }>(page, "getAppState");
  expect(view.theme).toBe("dark");
  const at = (sx: number, sy: number) => [view.offsetLeft + (sx + view.scrollX) * view.zoom.value, view.offsetTop + (sy + view.scrollY) * view.zoom.value];
  const pts = [at(img.x + img.width * 0.25, img.y + img.height / 2), at(img.x + img.width * 0.75, img.y + img.height / 2)];
  const sample = async () => {
    const shot = (await page.screenshot()).toString("base64");
    return page.evaluate(async ({ b64, pts }) => {
      const im = new Image();
      im.src = "data:image/png;base64," + b64;
      await im.decode();
      const c = document.createElement("canvas");
      c.width = im.width;
      c.height = im.height;
      const g = c.getContext("2d")!;
      g.drawImage(im, 0, 0);
      const scale = im.width / window.innerWidth;
      return pts.map(([x, y]) => Array.from(g.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data));
    }, { b64: shot, pts });
  };
  // Light stays light and dark stays dark; inverted, they swap. Polled while the image decodes.
  await expect
    .poll(async () => {
      const [light, dark] = await sample();
      return Math.min(light[0], light[1], light[2]) > 180 && Math.max(dark[0], dark[1], dark[2]) < 75 ? "correct" : `light=${light.slice(0, 3)} dark=${dark.slice(0, 3)}`;
    }, { timeout: 20_000 })
    .toBe("correct");
});

test("shapes draw where they are placed (the image fix must not move or shrink them)", async ({ page }) => {
  test.setTimeout(180_000);
  await start(page);
  // A filled rectangle at a known scene position, drawn twice so any state a
  // canvas shim leaks between frames would show up as drift.
  const rect = (id: string, x: number, y: number) => ({
    id, type: "rectangle", x, y, width: 160, height: 120, angle: 0, strokeColor: "#e03131", backgroundColor: "#e03131",
    fillStyle: "solid", strokeWidth: 2, strokeStyle: "solid", roughness: 0, opacity: 100, groupIds: [], frameId: null,
    roundness: null, seed: 1, version: 1, versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, index: null,
  });
  await canvasApi(page, "updateScene", { elements: [rect("a", 100, 100)] });
  await page.waitForTimeout(300);
  await canvasApi(page, "updateScene", { elements: [rect("a", 100, 100), rect("b", 400, 100)] });
  await page.waitForTimeout(800);
  const view = await canvasApi<{ scrollX: number; scrollY: number; zoom: { value: number }; offsetLeft: number; offsetTop: number }>(page, "getAppState");
  const at = (sx: number, sy: number) => [view.offsetLeft + (sx + view.scrollX) * view.zoom.value, view.offsetTop + (sy + view.scrollY) * view.zoom.value];
  const shot = (await page.screenshot()).toString("base64");
  const px = await page.evaluate(async ({ b64, pts }) => {
    const im = new Image();
    im.src = "data:image/png;base64," + b64;
    await im.decode();
    const c = document.createElement("canvas");
    c.width = im.width;
    c.height = im.height;
    const g = c.getContext("2d")!;
    g.drawImage(im, 0, 0);
    const scale = im.width / window.innerWidth;
    return pts.map(([x, y]) => Array.from(g.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data).slice(0, 3));
  }, { b64: shot, pts: [at(180, 160), at(480, 160), at(330, 160)] });
  const filled = (p: number[]) => Math.max(...p) - Math.min(...p) > 60;
  expect({ a: filled(px[0]), b: filled(px[1]), gap: filled(px[2]) }, `pixels ${JSON.stringify(px)}`).toEqual({ a: true, b: true, gap: false });
});
