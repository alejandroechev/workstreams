/**
 * Pair Pilot v2 (ADR 052). Covers AT-1..AT-13 of
 * files/features/pair-pilot-ui-v2/acceptance.md against the dev server, with
 * the in-memory fake pair agent and a mocked speechSynthesis (see
 * pair-pilot-harness.ts). AT-14 needs the real Copilot (npm run smoke:pair).
 */
import { test, expect, type Page } from "@playwright/test";
import {
  FIZZBUZZ,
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

const status = (page: Page) => page.getByTestId("pp-status");
const behindChip = (page: Page) => page.getByTestId("pp-behind");
const subtitle = (page: Page) => page.getByTestId("pp-subtitle");
const playhead = async (page: Page) => Number(await page.getByTestId("pp-player").getAttribute("data-playhead"));
/** The playhead is at the live edge, both read from one render. */
const atLiveEdge = (page: Page) => page.getByTestId("pp-player").evaluate((e) => e.getAttribute("data-playhead") === e.getAttribute("data-live"));
const liveEdge = async (page: Page) => Number(await page.getByTestId("pp-player").getAttribute("data-live"));
const editorWidth = async (page: Page) => (await page.getByTestId("pp-editor-area").boundingBox())!.width;
const openPanes = (page: Page) => page.getByTestId("pp-pane").evaluateAll((els) => els.map((e) => e.getAttribute("data-pane")));
const markers = (page: Page) => page.getByTestId("pp-tl-marker");

/**
 * The agent's file at timeline time `t`, rebuilt from the traced editor events
 * (independently of the tile's own timeline): the last editor event at or
 * before `t` names the file; its latest snapshot plus the chunks after it give
 * the text.
 */
async function fileAt(page: Page, t: number): Promise<{ path: string; content: string } | null> {
  const ev = (await events(page)).filter((e) => String(e.type).startsWith("editor_") && e.type !== "editor_highlight" && Number(e.tau) <= t);
  const last = ev[ev.length - 1];
  if (!last) return null;
  const path = String(last.path);
  let content = "";
  for (const e of ev.filter((x) => x.path === path)) {
    if (e.type === "editor_open" || e.type === "editor_saved" || e.type === "editor_rollback") content = String(e.content);
    else if (e.type === "editor_insert") content = content.slice(0, Number(e.at)) + String(e.text) + content.slice(Number(e.at));
    else if (e.type === "editor_delete") content = content.slice(0, Number(e.from)) + content.slice(Number(e.to));
  }
  return { path, content };
}

/** Where line `n` (1-based, by its line number in the gutter) starts in the editor. */
async function lineBox(page: Page, n: number) {
  return page.locator('[data-testid="pp-editor"]').evaluate((root, line) => {
    const number = [...root.querySelectorAll(".line-numbers")].find((e) => e.textContent?.trim() === String(line));
    const text = root.querySelector(".view-lines")!.getBoundingClientRect();
    if (!number) throw new Error(`line ${line} is not on screen`);
    const r = number.getBoundingClientRect();
    return { x: text.x, y: r.y, w: text.width, h: r.height };
  }, n);
}

/**
 * Selects lines by dragging until `label` is a chip: Monaco, right after it
 * switched files, can drop a drag that lands before its next layout.
 */
async function selectLines(page: Page, from: number, to: number, label: string) {
  await expect(async () => {
    if (!(await chipLabels(page)).includes(label)) await dragLines(page, from, to);
    expect(await chipLabels(page)).toContain(label);
  }).toPass({ timeout: 15_000, intervals: [600] });
}

/** Drags a selection from the start of line `from` to the start of line `to`. */
async function dragLines(page: Page, from: number, to: number) {
  const a = await lineBox(page, from);
  const b = await lineBox(page, to);
  await page.mouse.move(a.x + 1, a.y + a.h / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + 1, b.y + b.h / 2, { steps: 4 });
  await page.mouse.up();
}

/** Monaco renders on its own schedule: wait until its lines show `fragment` (no spaces). */
const rendered = (page: Page, fragment: string) => expect(page.locator('[data-testid="pp-editor"] .view-lines')).toContainText(fragment);

const chipLabels = (page: Page) => page.getByTestId("pp-chip").evaluateAll((els) => els.map((e) => e.getAttribute("data-label")));

test("AT-1: the default view shows only the present", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 20 })] });
  await startPairing(page);
  await waitTyping(page);
  for (const id of ["pp-file-header", "pp-editor", "pp-player", "pp-ask", "pp-rail-changes", "pp-rail-chat", "pp-rail-tools", "pp-rail-settings"]) await expect(page.getByTestId(id)).toBeVisible();
  // The agent strip sits between the editor and the player, its chips' area empty between commands.
  await expect(page.getByTestId("pp-subtitles")).toBeAttached();
  // ADR 054: one prominent file header instead of tabs.
  await expect(page.getByTestId("pp-file-path")).toHaveText("fizzbuzz.js");
  expect(await headerMarker(page)).toBe("typing");
  await expect(page.getByTestId("pp-tab")).toHaveCount(0);
  for (const id of ["pp-top-bar", "pp-file-list", "pp-transcript", "pp-terminal", "pp-pane"]) await expect(page.getByTestId(id)).toHaveCount(0);
});

test("AT-2: panes open one at a time, push the editor, are remembered, and overlay a narrow tile", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 30 })] });
  await startPairing(page);
  await waitTyping(page);
  const full = await editorWidth(page);
  await page.getByTestId("pp-rail-chat").click();
  expect(await openPanes(page)).toEqual(["chat"]);
  expect(await editorWidth(page)).toBeLessThan(full - 100);
  await page.getByTestId("pp-rail-settings").click();
  expect(await openPanes(page)).toEqual(["settings"]);
  await page.getByTestId("pp-rail-settings").click();
  expect(await openPanes(page)).toEqual([]);
  expect(Math.abs((await editorWidth(page)) - full)).toBeLessThan(2);
  await page.getByTestId("pp-rail-chat").click();
  await reloadKeepingTiles(page);
  await expect(tile(page)).toBeVisible();
  expect(await openPanes(page)).toEqual(["chat"]);
  // A tile narrower than 760 px: the pane sits over the editor, which keeps its width.
  await page.setViewportSize({ width: 900, height: 800 });
  await expect(tile(page)).toHaveAttribute("data-narrow", "true");
  await page.getByTestId("pp-rail-chat").click();
  expect(await openPanes(page)).toEqual([]);
  const narrow = await editorWidth(page);
  await page.getByTestId("pp-rail-tools").click();
  expect(await openPanes(page)).toEqual(["tools"]);
  await expect(page.getByTestId("pp-pane")).toHaveAttribute("data-overlay", "true");
  expect(Math.abs((await editorWidth(page)) - narrow)).toBeLessThan(2);
  const pane = (await page.getByTestId("pp-pane").boundingBox())!;
  const editor = (await page.getByTestId("pp-editor-area").boundingBox())!;
  expect(pane.x).toBeLessThan(editor.x + editor.width);
  expect(pane.x + pane.width).toBeGreaterThan(editor.x);
});

test("AT-3: Settings hold voice, rate, mute, base speed and model; base speed defines 1x", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 8 })] });
  await startPairing(page);
  await waitTyping(page, "fizzbuzz.js", 5);
  await openPane(page, "settings");
  const pane = page.getByTestId("pp-pane");
  for (const id of ["pp-voice", "pp-rate", "pp-mute", "pp-base-speed", "pp-settings-model"]) await expect(pane.getByTestId(id)).toBeVisible();
  // v1's speed slider is gone from Settings (the player's −/+ stepper is ADR 054's).
  await expect(pane.getByTestId("pp-speed")).toHaveCount(0);
  await expect(page.getByTestId("pp-instant")).toHaveCount(0);
  await expect(tile(page).getByText("Instant", { exact: true })).toHaveCount(0);
  const growth = async () => {
    const a = await editorLength(page);
    await page.waitForTimeout(2000);
    return (await editorLength(page)) - a;
  };
  const slow = await growth();
  await page.getByTestId("pp-base-speed").evaluate((el: HTMLInputElement) => {
    const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    set.call(el, "24");
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await expect(page.getByTestId("pp-base-speed-value")).toHaveText("24");
  const fast = await growth();
  expect(slow).toBeGreaterThan(0);
  expect(fast).toBeGreaterThanOrEqual(slow * 1.5);
  await expect(status(page)).toHaveText(/^1× · /);
});

test("AT-4: a command shows as a chip; the chip opens the Tools pane", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page);
  await expect(question(page)).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("yes");
  await page.getByTestId("pp-ask").press("Enter");
  const chip = page.getByTestId("pp-chip-command");
  await expect(chip).toContainText("node fizzbuzz.js", { timeout: 20_000 });
  await expect(chip).toContainText("exit 0");
  expect(await openPanes(page)).toEqual([]);
  await chip.click();
  expect(await openPanes(page)).toEqual(["tools"]);
  await expect(page.getByTestId("pp-terminal")).toContainText("FizzBuzz");
  await expect(page.getByTestId("pp-terminal")).toContainText("[exit 0]");
  await expect(page.locator('[data-testid="pp-tool-call"][data-tool="type_code"]')).toHaveCount(1);
});

test("AT-5: subtitles — the agent's sentence, my message, the agent's question — even muted, never over the caret", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 480 });
  await start(page, { tiles: [pairTile({ speed: 25, muted: true })] });
  await startPairing(page);
  // The agent's sentence, while muted, in the agent strip below the editor.
  await expect(subtitle(page)).toHaveAttribute("data-role", "agent", { timeout: 20_000 });
  const said = (await subtitle(page).textContent()) ?? "";
  // Any sentence of the greeting or the first edit.
  expect(said).toMatch(/^Hi! I'll drive\.|^You asked|^Let's start|^I'm writing the fizzbuzz function\.|^It loops/);
  const box = (await subtitle(page).boundingBox())!;
  const strip = (await page.getByTestId("pp-agent-strip").boundingBox())!;
  expect(box.y + box.height).toBeLessThanOrEqual(strip.y + strip.height + 1);
  expect(await spoken(page)).toEqual([]);
  // The caret stays clear of the subtitles while the agent types.
  await waitTyping(page, "fizzbuzz.js", 10);
  const overlaps = await sample(
    page,
    () =>
      page.evaluate(() => {
        const caret = document.querySelector(".pp-agent-caret")?.getBoundingClientRect();
        const sub = document.querySelector('[data-testid="pp-subtitle"]')?.getBoundingClientRect();
        if (!caret || !sub) return false;
        return caret.bottom > sub.top && caret.top < sub.bottom && caret.right >= sub.left && caret.left <= sub.right;
      }),
    4000,
    100,
  );
  expect(overlaps.filter(Boolean)).toEqual([]);
  // My message, in blue, in the strip until the agent answers — on the Thinking card while it thinks.
  await page.getByTestId("pp-ask").fill("why fifteen first?");
  await page.getByTestId("pp-ask").press("Enter");
  const mine = page.locator('[data-testid="pp-subtitle"][data-role="navigator"], [data-testid="pp-thinking-you"]').first();
  await expect(mine).toContainText("why fifteen first?");
  expect(await mine.evaluate((e) => getComputedStyle(e).color)).toBe("rgb(137, 180, 250)");
  await expect(subtitle(page)).toHaveAttribute("data-role", "agent", { timeout: 20_000 });
  await expect(subtitle(page)).toContainText("why fifteen first?");
  // The agent's question stays up until answered.
  await expect(question(page)).toBeVisible({ timeout: 60_000 });
  await page.waitForTimeout(3000);
  await expect(question(page)).toHaveText("Should I add a little runner that prints the first fifteen values?");
  await page.getByTestId("pp-ask").fill("yes");
  await page.getByTestId("pp-ask").press("Enter");
  // Answered: the question goes; my answer shows until the agent's next sentence (its reasoning is only on the thinking card).
  await expect(question(page)).toHaveCount(0);
  await expect(subtitle(page)).toHaveAttribute("data-role", /^(navigator|agent)$/);
});

test("AT-6: the player bar — icon buttons (play, −/+, start of edit, next edit), no Stop; pause and play; typing still pauses", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 15 })] });
  await startPairing(page);
  await waitTyping(page);
  const buttons = page.getByTestId("pp-player-buttons").locator("button");
  expect(await buttons.evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")))).toEqual(["pp-play", "pp-slower", "pp-faster", "pp-restart", "pp-next-edit"]);
  for (const b of await buttons.all()) {
    await expect(b.locator("svg")).toHaveCount(1);
    expect(await b.textContent()).not.toMatch(/\p{Extended_Pictographic}/u);
  }
  await expect(page.getByTestId("pp-stop")).toHaveCount(0);
  await expect(page.getByTestId("pp-player")).not.toContainText(/Stop/);
  await page.getByTestId("pp-play").click();
  await expect(status(page)).toHaveText("Paused");
  expect(new Set(await sample(page, () => editorLength(page), 1500, 150)).size).toBe(1);
  await page.keyboard.press("Alt+Space");
  await expect(status(page)).not.toHaveText("Paused");
  const before = await editorLength(page);
  await expect.poll(() => editorLength(page), { timeout: 10_000 }).toBeGreaterThan(before);
  await expect(page.getByTestId("pp-ask")).toHaveValue("");
  await page.keyboard.press("w");
  await expect(page.getByTestId("pp-ask")).toHaveValue("w");
  await expect(status(page)).toHaveText("Paused");
});

test("AT-7: the start of this edit shows the past, view-only; Option+→ and Option+L return to live (ADR 054)", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 15 })] });
  await startPairing(page);
  await waitTyping(page, "fizzbuzz.js", 60);
  const ask = page.getByTestId("pp-ask");
  await ask.pressSequentially("hmm");
  await expect(status(page)).toHaveText("Paused");
  await ask.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 1));
  const diskBefore = await disk(page, "fizzbuzz.js");
  const caret = () => ask.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd, el.value]);
  const shown = async () => ({ path: await editorPath(page), content: await editorText(page) });
  const at = async (t: number) => (await fileAt(page, t)) ?? { path: "", content: "" };
  const editStart = Number((await events(page)).find((e) => e.type === "edit_chapter" && e.file === "fizzbuzz.js")!.tau);

  // ↺ goes to the edit's card; paused (the ask box holds it), it stays paused there and shows that moment.
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(behindChip(page)).toBeVisible();
  await expect(status(page)).toHaveText("Paused");
  const first = await playhead(page);
  expect(first).toBeGreaterThanOrEqual(editStart);
  expect(first).toBeLessThan(editStart + 1500);
  expect(await shown()).toEqual(await at(first));
  expect(await caret()).toEqual([1, 1, "hmm"]);
  expect(await disk(page, "fizzbuzz.js")).toBe(diskBefore);
  // Past the last edit, the next edit is live.
  await page.keyboard.press("Alt+ArrowRight");
  await expect(behindChip(page)).toHaveCount(0);
  await page.getByTestId("pp-restart").click();
  await expect(behindChip(page)).toBeVisible();
  await page.keyboard.press("Alt+KeyL");
  await expect(behindChip(page)).toHaveCount(0);
  expect(await atLiveEdge(page)).toBe(true);
  expect(await caret()).toEqual([1, 1, "hmm"]);
  expect(await disk(page, "fizzbuzz.js")).toBe(diskBefore);
});

test("AT-8: the agent waits while I'm rewound", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 12 })] });
  await startPairing(page);
  await waitTyping(page, "fizzbuzz.js", 30);
  // Back to the start of this edit (ADR 054), paused there.
  await page.keyboard.press("Alt+ArrowLeft");
  await page.keyboard.press("Alt+Space");
  await expect(behindChip(page)).toBeVisible();
  await expect(status(page)).toHaveText("Paused");
  const logBefore = (await pairLog(page)).length;
  const diskBefore = await disk(page, "fizzbuzz.js");
  await page.waitForTimeout(5000);
  expect((await pairLog(page)).slice(logBefore)).toEqual([]);
  expect(await disk(page, "fizzbuzz.js")).toBe(diskBefore);
  await page.getByTestId("pp-play").click();
  await expect(behindChip(page)).toHaveCount(0, { timeout: 30_000 });
  await expect.poll(async () => (await pairLog(page)).slice(logBefore).map((l) => `${l.kind}:${l.name}`), { timeout: 60_000 }).toEqual(expect.arrayContaining(["tool_result:type_code", "tool_call:ask_navigator"]));
  expect(await disk(page, "fizzbuzz.js")).toBe(FIZZBUZZ);
});

test("AT-9: speeds, the live edge, and speech only at 1× (ADR 054: no reverse)", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 20 })], msPerChar: 15 });
  await startPairing(page);
  await expect(question(page)).toBeVisible({ timeout: 60_000 });
  // A click on the timeline keeps the player's state: paused first, it stays paused there.
  await page.getByTestId("pp-play").click();
  await expect(status(page)).toHaveText("Paused");
  await markers(page).first().click();
  await expect(behindChip(page)).toBeVisible();
  await expect(status(page)).toHaveText("Paused");
  const labels: string[] = [];
  for (let i = 0; i < 9; i++) {
    await page.getByTestId("pp-faster").click();
    labels.push((await page.getByTestId("pp-speed-value").textContent()) ?? "");
  }
  expect(labels).toEqual(["1.25×", "1.5×", "2×", "3×", "4×", "6×", "8×", "12×", "16×"]);
  await expect(page.getByTestId("pp-faster")).toBeDisabled();
  for (const gone of ["pp-rewind", "pp-forward", "pp-step-back", "pp-step-forward"]) await expect(page.getByTestId(gone)).toHaveCount(0);
  const spokenBefore = (await spoken(page)).length;
  await page.getByTestId("pp-play").click();
  await expect(status(page)).toHaveText("16× · Replaying");
  const subs = new Set<string>();
  const end = Date.now() + 15_000;
  while (Date.now() < end && (await behindChip(page).count()) > 0) {
    expect(await playhead(page)).toBeLessThanOrEqual(await liveEdge(page));
    subs.add((await subtitle(page).textContent({ timeout: 100 }).catch(() => null)) ?? "");
    await page.waitForTimeout(50);
  }
  await expect(behindChip(page)).toHaveCount(0);
  // Live keeps the chosen speed.
  await expect(status(page)).toHaveText(/^16× · /);
  expect(await atLiveEdge(page)).toBe(true);
  expect(subs.size).toBeGreaterThanOrEqual(2);
  // Away from 1× nothing was spoken.
  expect((await spoken(page)).length).toBe(spokenBefore);
  // 1.25× is subtitles only too.
  for (let i = 0; i < 8; i++) await page.getByTestId("pp-slower").click();
  await expect(page.getByTestId("pp-speed-value")).toHaveText("1.25×");
  await markers(page).first().click();
  await expect(status(page)).toHaveText("1.25× · Replaying");
  await page.waitForTimeout(1500);
  expect((await spoken(page)).length).toBe(spokenBefore);
  // At 1× past sentences are spoken again, at the voice's own rate.
  await page.getByTestId("pp-slower").click();
  await expect(page.getByTestId("pp-speed-value")).toHaveText("1×");
  await markers(page).first().click();
  await expect(status(page)).toHaveText("1× · Replaying");
  await expect.poll(async () => (await spoken(page)).slice(spokenBefore).map((u) => u.text), { timeout: 15_000 }).toContainEqual(expect.stringMatching(/^Hi! I'll drive\./));
  expect((await spoken(page)).slice(spokenBefore)[0]!.rate).toBe(1);
});

test("AT-10: timeline markers jump to a moment; the timeline resets on reload", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page);
  await expect(question(page)).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("yes");
  await page.getByTestId("pp-ask").press("Enter");
  await expect(status(page)).toHaveText("1× · Idle", { timeout: 30_000 });
  const kinds = await markers(page).evaluateAll((els) => els.map((e) => [e.getAttribute("data-kind"), (e as HTMLElement).style.background]));
  // ADR 054: edits are chapter segments; commands and messages stay as marks.
  for (const kind of ["command", "question"]) expect(kinds.some(([k]) => k === kind)).toBe(true);
  const colours = new Map(kinds.map(([k, c]) => [k, c]));
  expect(new Set(colours.values()).size).toBe(2);
  expect(await page.getByTestId("pp-chapter-seg").evaluateAll((els) => els.map((e) => e.getAttribute("data-chapters")).filter(Boolean))).toEqual(["1", "2"]);
  await page.locator('[data-testid="pp-tl-marker"][data-kind="command"]').first().click();
  await expect(behindChip(page)).toBeVisible();
  const at = await playhead(page);
  expect(at).toBe(Number(await page.locator('[data-testid="pp-tl-marker"][data-kind="command"]').first().getAttribute("data-t")));
  expect(await editorText(page)).toBe((await fileAt(page, at))!.content);
  expect(await editorText(page)).toBe(await disk(page, "fizzbuzz.js"));
  await expect(page.getByTestId("pp-chip-command")).toContainText("exit 0");
  const before = await transcriptTexts(page);
  await reloadKeepingTiles(page);
  await expect(tile(page)).toBeVisible();
  await expect(markers(page)).toHaveCount(0);
  expect(await transcriptTexts(page)).toEqual(before);
});

test("AT-11: a question asked while rewound carries that moment, then jumps to live", async ({ page }) => {
  // Not instant: the second edit's start must be a moment of its own.
  await start(page, { tiles: [pairTile({ speed: 80 })] });
  await startPairing(page);
  await expect(question(page)).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("yes");
  await page.getByTestId("pp-ask").press("Enter");
  await expect(status(page)).toHaveText("1× · Idle", { timeout: 30_000 });
  // The second edit (its chapter in Changes) starts from the earlier fizzbuzz.js; paused, the player stays there.
  await page.getByTestId("pp-play").click();
  await openPane(page, "changes");
  await page.locator('[data-testid="pp-change"][data-index="2"]').click();
  await expect(behindChip(page)).toBeVisible();
  expect(await editorText(page)).toBe(FIZZBUZZ);
  const sendsBefore = (await pairLog(page)).filter((l) => l.kind === "send").length;
  await page.getByTestId("pp-ask").fill("why this order?");
  await page.getByTestId("pp-ask").press("Enter");
  await expect(behindChip(page)).toHaveCount(0);
  expect(await atLiveEdge(page)).toBe(true);
  await expect.poll(async () => (await pairLog(page)).filter((l) => l.kind === "send").length, { timeout: 10_000 }).toBe(sendsBefore + 1);
  const prompt = String((await pairLog(page)).filter((l) => l.kind === "send").slice(-1)[0]!.prompt);
  expect(prompt).toContain("why this order?");
  expect(prompt).toMatch(/They were looking at fizzbuzz\.js, lines \d+–\d+, as it was \d+:\d\d ago \(it has changed since\)/);
  expect(prompt).toContain(`<<<VIEWING fizzbuzz.js\n${FIZZBUZZ.slice(0, -1)}\nVIEWING>>>`);
  expect(prompt).not.toContain("require.main");
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 15_000 }).toContainEqual(expect.stringContaining("You said: why this order?"));
});

test("AT-12: selected code goes with my message, as chips", async ({ page }) => {
  const TEST_FILE = "const { fizzbuzz } = require('./fizzbuzz');\nconst assert = require('node:assert');\n\ntest('one', () => {\n  assert.equal(1, 1);\n  assert.deepEqual(fizzbuzz(3), ['1', '2', 'Fizz']);\n});\n";
  await start(page, { tiles: [pairTile({ speed: 10 })], files: { "fizzbuzz.test.js": TEST_FILE } });
  await startPairing(page);
  await expect.poll(async () => (await editorText(page)).split("\n").length, { timeout: 60_000 }).toBeGreaterThan(7);
  await rendered(page, "out.push(String(i));");
  // Lines 4–5 of fizzbuzz.js.
  await dragLines(page, 4, 6);
  await expect.poll(() => chipLabels(page)).toEqual(["fizzbuzz.js:4–5"]);
  const statuses = [await status(page).textContent()];
  // A click without selecting keeps the chip.
  const l2 = await lineBox(page, 2);
  await page.mouse.click(l2.x + 5, l2.y + l2.h / 2);
  await page.waitForTimeout(500);
  expect(await chipLabels(page)).toEqual(["fizzbuzz.js:4–5"]);
  statuses.push(await status(page).textContent());
  // Line 6 of fizzbuzz.test.js, opened beside it.
  await openFile(page, "fizzbuzz.test.js");
  await expect.poll(() => editorText(page)).toBe(TEST_FILE);
  await rendered(page, "assert.deepEqual(fizzbuzz(3),");
  await selectLines(page, 6, 7, "fizzbuzz.test.js:6");
  expect(await chipLabels(page)).toEqual(["fizzbuzz.js:4–5", "fizzbuzz.test.js:6"]);
  statuses.push(await status(page).textContent());
  expect(statuses.every((s) => s !== "Paused")).toBe(true);
  await page.getByTestId("pp-ask").fill("are these two consistent?");
  await page.getByTestId("pp-ask").press("Enter");
  await expect(page.getByTestId("pp-chip")).toHaveCount(0);
  const lines = FIZZBUZZ.split("\n");
  await expect
    .poll(async () => String((await pairLog(page)).find((l) => l.kind === "tool_result" && String(l.result).includes("are these two consistent?"))?.result ?? ""), { timeout: 20_000 })
    .toContain(`They selected fizzbuzz.js lines 4–5:\n<<<SELECTION fizzbuzz.js:4–5\n${lines[3]}\n${lines[4]}\nSELECTION>>>`);
  const received = String((await pairLog(page)).find((l) => l.kind === "tool_result" && String(l.result).includes("are these two consistent?"))!.result);
  expect(received).toContain(`<<<SELECTION fizzbuzz.test.js:6\n${TEST_FILE.split("\n")[5]}\nSELECTION>>>`);
  // ✕ drops exactly one chip.
  await openFile(page, "fizzbuzz.test.js");
  await expect.poll(() => editorText(page)).toBe(TEST_FILE);
  await rendered(page, "assert.deepEqual(fizzbuzz(3),");
  await selectLines(page, 1, 2, "fizzbuzz.test.js:1");
  await selectLines(page, 3, 4, "fizzbuzz.test.js:3");
  expect(await chipLabels(page)).toHaveLength(2);
  await page.getByTestId("pp-chip-remove").first().click();
  expect(await chipLabels(page)).toEqual(["fizzbuzz.test.js:3"]);
});

test("AT-13: selecting while rewound attaches the past version", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 15 })] });
  await startPairing(page);
  await expect.poll(async () => (await editorText(page)).split("\n").length, { timeout: 60_000 }).toBeGreaterThan(7);
  // The moment line 4 was half typed.
  const line4 = FIZZBUZZ.split("\n")[3]!;
  const offset = FIZZBUZZ.split("\n").slice(0, 3).join("\n").length + 1 + Math.floor(line4.length / 2);
  // Paused, the live edge stands still while the track is measured.
  await page.getByTestId("pp-play").click();
  await expect(status(page)).toHaveText("Paused");
  const ev = (await events(page)).filter((e) => e.type === "editor_insert" && e.path === "fizzbuzz.js");
  const half = ev.find((e) => Number(e.at) + String(e.text).length >= offset)!;
  const live = await liveEdge(page);
  const track = (await page.getByTestId("pp-timeline").boundingBox())!;
  await page.mouse.click(track.x + (track.width * Number(half.tau)) / live, track.y + track.height / 2);
  await expect(behindChip(page)).toBeVisible();
  const past = (await editorText(page)).split("\n")[3] ?? "";
  expect(past.length).toBeGreaterThan(0);
  expect(past).not.toBe(line4);
  const l4 = await lineBox(page, 4);
  await page.mouse.click(l4.x + 2, l4.y + l4.h / 2, { clickCount: 3 });
  await expect.poll(() => chipLabels(page)).toEqual([expect.stringMatching(/^fizzbuzz\.js:4 \(\d+:\d\d ago\)$/)]);
  await page.getByTestId("pp-ask").fill("what was this line for?");
  await page.getByTestId("pp-ask").press("Enter");
  await expect
    .poll(async () => String((await pairLog(page)).find((l) => l.kind === "tool_result" && String(l.result).includes("what was this line for?"))?.result ?? ""), { timeout: 20_000 })
    .toMatch(/They selected fizzbuzz\.js line 4, as it was \d+:\d\d ago:/);
  const received = String((await pairLog(page)).find((l) => l.kind === "tool_result" && String(l.result).includes("what was this line for?"))!.result);
  const block = /<<<SELECTION fizzbuzz\.js:4\n([\s\S]*?)\nSELECTION>>>/.exec(received)![1];
  expect(block).toBe(past);
  expect(block).not.toBe(line4);
});
