/**
 * The Files pane (ADR 061, ported from Kaksin's file explorer): the workspace
 * as a tree in the right rail, Recent files on top, a search that filters by
 * name and path (↑/↓, Enter opens, Esc clears then back to the ask box), ⌘P /
 * Ctrl+P and Open file… open it with the search focused, and at the wheel the
 * search creates a file. Against the dev server with the fake pair agent.
 */
import { test, expect, type Page } from "@playwright/test";
import { pairTile, reloadKeepingTiles, start, tile, trackPageErrors } from "./pair-pilot-harness";

trackPageErrors();

const FILES = { "README.md": "# Readme\n", "src/app.js": "app\n", "src/lib/deep.js": "deep\n", "src/lib/util.js": "util\n", "test/app.test.js": "t\n" };
const idle = () => pairTile({ transcript: [{ id: 1, role: "agent", text: "Hi.", ts: 1 }] });
const rows = (page: Page) => page.getByTestId("pp-files-row");
const paths = (page: Page) => rows(page).evaluateAll((els) => els.map((e) => `${e.getAttribute("data-kind")}:${e.getAttribute("data-path")}`));
const row = (page: Page, path: string, kind = "file") => page.locator(`[data-testid="pp-files-row"][data-kind="${kind}"][data-path="${path}"]`);

test("browse the tree, expand a folder, open a file by click; the shown file's folders stay open", async ({ page }) => {
  await start(page, { tiles: [idle()], files: FILES });
  await expect(tile(page)).toBeVisible();
  await page.getByTestId("pp-rail-files").click();
  await expect(page.getByTestId("pp-pane")).toHaveAttribute("data-pane", "files");
  // Folders first, then files, alphabetically; folders collapsed.
  await expect.poll(() => paths(page)).toEqual(["dir:src", "dir:test", "file:README.md"]);
  await row(page, "src", "dir").click();
  await expect(row(page, "src", "dir")).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => paths(page)).toEqual(["dir:src", "dir:src/lib", "file:src/app.js", "dir:test", "file:README.md"]);
  await row(page, "src/lib", "dir").click();
  await row(page, "src/lib/deep.js").click();
  // Opened like the switcher did: read-only, Follow file off, recent.
  await expect(page.getByTestId("pp-file-path")).toHaveText("src/lib/deep.js");
  await expect(page.getByTestId("pp-follow")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("pp-editor")).toHaveAttribute("data-editable", "false");
  await expect(page.locator('[data-testid="pp-files-row"][data-current="true"]').last()).toHaveAttribute("data-path", "src/lib/deep.js");
  await expect(page.getByTestId("pp-files-group").first()).toHaveText("Recent");
  await expect(page.locator('[data-testid="pp-files-row"][data-recent="true"]')).toHaveAttribute("data-path", "src/lib/deep.js");
  // Closing src by hand hides the file; the Files pane is the tile's, kept across a restart.
  await row(page, "src", "dir").click();
  await expect(row(page, "src/lib/deep.js")).toHaveCount(1);
  await reloadKeepingTiles(page);
  await expect(page.getByTestId("pp-pane")).toHaveAttribute("data-pane", "files");
});

test("⌘P / Ctrl+P: search focused, matches with their folders open, ↑/↓ and Enter open one; Esc clears, then back to the ask box", async ({ page }) => {
  await start(page, { tiles: [idle()], files: FILES });
  await expect(tile(page)).toBeVisible();
  await page.getByTestId("pp-ask").focus();
  await page.keyboard.press("ControlOrMeta+KeyP");
  const search = page.getByTestId("pp-files-search");
  await expect(search).toBeFocused();
  await page.keyboard.type("app");
  await expect.poll(() => paths(page)).toEqual(["dir:src", "file:src/app.js", "dir:test", "file:test/app.test.js"]);
  await expect(row(page, "src/app.js")).toHaveAttribute("data-selected", "true");
  await page.keyboard.press("ArrowDown");
  await expect(row(page, "test/app.test.js")).toHaveAttribute("data-selected", "true");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("pp-file-path")).toHaveText("test/app.test.js");
  await expect(search).toHaveValue("app");
  await page.keyboard.press("Escape");
  await expect(search).toHaveValue("");
  await expect(row(page, "test", "dir")).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("pp-ask")).toBeFocused();
  // The header's Open file… does the same.
  await page.getByTestId("pp-open-files").click();
  await expect(search).toBeFocused();
});

test("at the wheel, the search creates a file and the tree refreshes with it", async ({ page }) => {
  await start(page, { tiles: [idle()], files: FILES });
  await expect(tile(page)).toBeVisible();
  await tile(page).press("Alt+KeyH");
  await expect(page.getByTestId("pp-driving-banner")).toBeVisible();
  await page.getByTestId("pp-open-files").click();
  await page.getByTestId("pp-files-search").fill("docs/plan.md");
  await expect(row(page, "docs/plan.md", "create")).toHaveText("Create docs/plan.md");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("pp-file-path")).toHaveText("docs/plan.md");
  await page.getByTestId("pp-files-search").fill("");
  await expect(row(page, "docs", "dir")).toHaveAttribute("aria-expanded", "true");
  await expect(row(page, "docs/plan.md").last()).toHaveAttribute("data-current", "true");
  await page.getByTestId("pp-hand-back").click();
  await expect(page.getByTestId("pp-driving-banner")).toHaveCount(0);
});

test("CLI parity: pair.files lists what the Files pane shows, as paths and as its tree, filtered like its search", async ({ page }) => {
  await start(page, { tiles: [idle()], files: FILES });
  await expect(tile(page)).toBeVisible();
  const call = (params: Record<string, unknown>) =>
    page.evaluate(async (params) => {
      type B = { listWorkstreams(): Promise<Array<{ id: string }>>; pairPilot(): { cliCall(ws: string, cmd: string, p: unknown): Promise<unknown> } };
      const b = (window as unknown as { __WS_BACKEND__: B }).__WS_BACKEND__;
      const [ws] = await b.listWorkstreams();
      return (await b.pairPilot().cliCall(ws!.id, "pair.files", params)) as { files: string[]; tree: string };
    }, params);
  expect(await call({})).toEqual({
    files: ["README.md", "src/app.js", "src/lib/deep.js", "src/lib/util.js", "test/app.test.js"],
    tree: ["src/", "  lib/", "    deep.js", "    util.js", "  app.js", "test/", "  app.test.js", "README.md"].join("\n"),
  });
  expect((await call({ query: "lib u" })).files).toEqual(["src/lib/util.js"]);
});
