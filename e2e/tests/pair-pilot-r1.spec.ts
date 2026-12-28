/**
 * Pair Pilot feedback round 1 (ADR 054), one feature per test, against the
 * dev server with the fake pair agent, mocked speechSynthesis and (for the
 * voices) a mocked native macOS voice: edit transitions, the agent's change
 * marks, chapters and the Changes navigator, minimal typing, the player's
 * controls, the thinking card, the ask box and the native voices.
 */
import { test, expect, type Page } from "@playwright/test";
import {
  FIZZBUZZ,
  disk,
  editorText,
  events,
  nativeSpoken,
  openPane,
  pairLog,
  pairTile,
  question,
  reloadKeepingTiles,
  spoken,
  start,
  startPairing,
  tile,
  trackPageErrors,
  transitions,
  waitTyping,
} from "./pair-pilot-harness";

trackPageErrors();

/** An earlier fizzbuzz.js: no fifteen check, and a TODO line the agent drops. */
const OLD = `function fizzbuzz(n) {
  const out = [];
  // TODO: fifteen
  for (let i = 1; i <= n; i++) {
    if (i % 3 === 0) out.push("Fizz");
    else if (i % 5 === 0) out.push("Buzz");
    else out.push(String(i));
  }
  return out;
}

module.exports = { fizzbuzz };
`;

const status = (page: Page) => page.getByTestId("pp-status");
const behindChip = (page: Page) => page.getByTestId("pp-behind");
const card = (page: Page) => page.getByTestId("pp-edit-card");
const header = (page: Page) => page.getByTestId("pp-file-header");

async function answerYesAndFinish(page: Page) {
  await expect(question(page)).toBeVisible({ timeout: 60_000 });
  await page.getByTestId("pp-ask").fill("yes");
  await page.getByTestId("pp-ask").press("Enter");
  await expect(status(page)).toHaveText(/ · Idle$/, { timeout: 60_000 });
}

test("1: each edit is a chapter card, a camera move with an outline, the narration in full, then typing; a file switch is an interstitial; rewind replays them", async ({ page }) => {
  await start(page, { tiles: [pairTile(transitions({ speed: 30 }))], files: { "fizzbuzz.js": OLD }, msPerChar: 6 });
  await startPairing(page);
  // The card: edit, file, lines and title, with its countdown ring; the target outlined.
  await expect(card(page)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("pp-edit-card-head")).toHaveText(/^Edit 1 of 1 · fizzbuzz\.js · lines \d+–\d+$/);
  await expect(page.getByTestId("pp-edit-card-title")).toHaveText("Create the fizzbuzz function");
  await expect(page.locator('[data-testid="pp-ring"][data-phase="card"]')).toBeVisible();
  await expect(page.locator('[data-testid="pp-editor"] .pp-target-outline').first()).toBeAttached();
  // Then the narration, still on the card, before any typing.
  await expect(page.locator('[data-testid="pp-ring"][data-phase="narrate"]')).toBeVisible({ timeout: 5_000 });
  await expect(card(page)).toHaveCount(0, { timeout: 20_000 });
  await expect.poll(() => disk(page, "fizzbuzz.js"), { timeout: 30_000 }).toBe(FIZZBUZZ);
  const ev = await events(page);
  const chapter = ev.findIndex((e) => e.type === "edit_chapter");
  const phases = ev.filter((e) => e.type === "edit_phase").map((e) => e.phase);
  expect(phases.slice(0, 3)).toEqual(["card", "narrate", "type"]);
  const cardMs = Number(ev.find((e) => e.type === "edit_phase" && e.phase === "card")!.ms);
  expect(cardMs).toBe(1200);
  const typing = ev.findIndex((e, i) => i > chapter && e.type === "edit_phase" && e.phase === "type");
  const firstFrame = ev.findIndex((e, i) => i > chapter && (e.type === "editor_insert" || e.type === "editor_delete"));
  const lastSentence = ev.reduce((n, e, i) => (i < firstFrame && e.type === "sentence_end" ? i : n), -1);
  expect(firstFrame).toBeGreaterThan(typing);
  // The whole explanation was spoken before the first character changed.
  const spokenBeforeTyping = ev.slice(chapter, firstFrame).filter((e) => e.type === "sentence_start").map((e) => e.text);
  expect(spokenBeforeTyping).toEqual(["I'm writing the fizzbuzz function.", "It loops from one to n and checks fifteen first, so FizzBuzz wins over Fizz and Buzz."]);
  expect(lastSentence).toBeGreaterThan(chapter);
  // Rewind replays the beats: ↺ shows the card again.
  await page.getByTestId("pp-restart").click();
  await expect(behindChip(page)).toBeVisible();
  await expect(card(page)).toBeVisible();
  await expect(page.getByTestId("pp-edit-card-head")).toHaveText(/^Edit 1 of 1 · fizzbuzz\.js/);
  await page.getByTestId("pp-behind").click();
});

test("1: the next edit in another file is an interstitial; the pause follows Settings and shrinks with speed", async ({ page }) => {
  await start(page, { tiles: [pairTile(transitions({ speed: 40, pauseMs: 3000, playSpeed: 2 }))] });
  await startPairing(page, "Write two files in parallel");
  const sw = page.getByTestId("pp-file-switch");
  await expect(sw).toBeVisible({ timeout: 30_000 });
  await expect(sw).toHaveAttribute("data-file", "b.js");
  await expect(sw).toContainText("a.js");
  await expect(sw).toContainText("b.js· new file");
  await expect(sw).toContainText("“Then b dot js.”");
  await expect(status(page)).toHaveText(/ · Idle$/, { timeout: 30_000 });
  // 3 s at 2× is 1.5 s; right after the first edit, half of it lingers there and the next card gets the rest.
  const ms = (await events(page)).filter((e) => e.type === "edit_phase" && e.phase === "card").map((e) => Number(e.ms));
  expect(ms).toEqual([1500, 750]);
  // Rewound, the interstitial replays.
  await page.getByTestId("pp-restart").click();
  await expect(behindChip(page)).toBeVisible();
  await expect(page.getByTestId("pp-file-switch")).toBeVisible();
  // Settings: the pause (0–10 s) and narrating first.
  await openPane(page, "settings");
  await expect(page.getByTestId("pp-pause-value")).toHaveText("3.0");
  await expect(page.getByTestId("pp-narrate-first")).toBeChecked();
});

test("2: the agent's changes are marked — gutter bars, a deletion marker with its text, the inline diff, baselines", async ({ page }) => {
  await start(page, { tiles: [pairTile(transitions({ speed: 40, pauseMs: 300 }))], files: { "fizzbuzz.js": OLD } });
  await startPairing(page);
  await expect(question(page)).toBeVisible({ timeout: 60_000 });
  const editor = page.getByTestId("pp-editor");
  // Since the session started: line 4 changed in place, one line added, the TODO line removed.
  await expect(page.getByTestId("pp-file-stat")).toHaveText("+1 −1 ~1 since session start");
  await expect(editor.locator(".pp-mark-modified").first()).toBeVisible();
  const deleted = editor.locator(".pp-mark-deleted");
  await expect(deleted).toHaveCount(1);
  await deleted.hover();
  await expect(page.locator(".monaco-hover").filter({ hasText: "// TODO: fifteen" }).first()).toBeVisible();
  // The inline diff: the removed lines, struck through, between the current ones.
  await page.getByTestId("pp-marks-inline").click();
  const removed = editor.getByTestId("pp-inline-removed");
  await expect(removed).toHaveCount(2);
  await expect(removed.first()).toHaveText("// TODO: fifteen");
  expect(await removed.first().evaluate((e) => getComputedStyle(e).textDecorationLine)).toBe("line-through");
  await page.getByTestId("pp-marks-off").click();
  await expect(editor.locator(".pp-mark-modified")).toHaveCount(0);
  await expect(removed).toHaveCount(0);
  await expect(page.getByTestId("pp-file-stat")).toHaveCount(0);
  await page.getByTestId("pp-marks-marks").click();
  // The second edit adds the main block at the end: added lines are marked as it lands.
  await page.getByTestId("pp-ask").fill("yes");
  await page.getByTestId("pp-ask").press("Enter");
  await expect(status(page)).toHaveText(/ · Idle$/, { timeout: 60_000 });
  await expect(editor.locator(".pp-mark-added").first()).toBeAttached();
  // This edit only: the main block, nothing removed.
  await page.getByTestId("pp-baseline").selectOption("edit");
  await expect(page.getByTestId("pp-file-stat")).toHaveText("+4 −0 ~0 this edit");
  await expect(editor.locator(".pp-mark-deleted")).toHaveCount(0);
  // Next / previous change, by button and Option+↓/↑.
  await page.getByTestId("pp-next-change").click();
  await page.keyboard.press("Alt+ArrowUp");
  await page.keyboard.press("Alt+ArrowDown");
  // The choice is remembered.
  await reloadKeepingTiles(page);
  await expect(tile(page)).toBeVisible();
  await expect(page.getByTestId("pp-baseline")).toHaveValue("edit");
});

test("3: edits are chapters on the timeline and in Changes, open by default; a header and Open file… (the Files pane) replace the tabs", async ({ page }) => {
  await start(page, { tiles: [pairTile(transitions({ speed: 0, pauseMs: 200 }))], files: { "notes.md": "# Notes\n" } });
  await startPairing(page);
  await answerYesAndFinish(page);
  await expect(page.locator('[data-testid="pp-pane"][data-pane="changes"]')).toBeVisible();
  await expect(page.getByTestId("pp-tab")).toHaveCount(0);
  await expect(page.getByTestId("pp-changes-summary")).toHaveText("2 edits · 1 file");
  const rows = page.getByTestId("pp-change");
  await expect(rows.nth(0)).toContainText("1. Create the fizzbuzz function");
  await expect(rows.nth(1)).toContainText("2. Print the first fifteen");
  await expect(rows.nth(1)).toHaveAttribute("data-current", "true");
  await expect(page.getByTestId("pp-change-diff")).toContainText("+ if (require.main === module) {");
  await expect(page.getByTestId("pp-file-edit")).toHaveText("· edit 2 of 2 · Print the first fifteen");
  // The timeline: a segment per edit, with a hover card.
  const segs = page.locator('[data-testid="pp-chapter-seg"]:not([data-chapters=""])');
  await expect(segs).toHaveCount(2);
  await segs.first().hover();
  const hover = page.getByTestId("pp-chapter-hover");
  await expect(hover).toContainText("edit 1");
  await expect(hover).toContainText("Create the fizzbuzz function");
  await expect(hover).toContainText("fizzbuzz.js +12 −0");
  await expect(hover).toContainText("function fizzbuzz(n) {");
  // An edit in Changes plays from its chapter.
  await rows.nth(0).click();
  await expect(behindChip(page)).toBeVisible();
  await expect(page.getByTestId("pp-file-edit")).toHaveText("· edit 1 of 2 · Create the fizzbuzz function");
  await expect(rows.nth(0)).toHaveAttribute("data-current", "true");
  await page.getByTestId("pp-behind").click();
  // In time order by default; grouped by file on request, and files collapse.
  await expect(page.getByTestId("pp-changes-group")).toHaveAttribute("aria-pressed", "false");
  await page.getByTestId("pp-changes-group").click();
  await page.getByTestId("pp-changes-file-toggle").click();
  await expect(rows).toHaveCount(0);
  // Open file…: Cmd+P (Ctrl+P off macOS) opens the Files pane, its search focused; filter, Enter (ADR 061).
  await page.getByTestId("pp-ask").focus();
  await page.keyboard.press("ControlOrMeta+KeyP");
  await expect(page.getByTestId("pp-files-search")).toBeFocused();
  await page.keyboard.type("notes");
  await page.getByTestId("pp-files-search").press("Enter");
  await expect(page.getByTestId("pp-file-path")).toHaveText("notes.md");
  await expect.poll(() => editorText(page)).toBe("# Notes\n");
  await expect(page.getByTestId("pp-follow")).toHaveAttribute("aria-pressed", "false");
  await page.getByTestId("pp-follow").click();
  await expect(page.getByTestId("pp-file-path")).toHaveText("fizzbuzz.js");
});

test("4: rewriting a file types only what differs; unchanged lines never move; the file is byte-identical", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 30 })], files: { "fizzbuzz.js": OLD } });
  await startPairing(page);
  await expect.poll(() => disk(page, "fizzbuzz.js"), { timeout: 30_000 }).toBe(FIZZBUZZ);
  const ev = (await events(page)).filter((e) => String(e.type).startsWith("editor_") && e.path === "fizzbuzz.js");
  // It opened as it was on disk, not blank.
  expect(ev[0]).toMatchObject({ type: "editor_open", content: OLD });
  const inserted = ev.filter((e) => e.type === "editor_insert").map((e) => String(e.text)).join("");
  const removed = ev.filter((e) => e.type === "editor_delete").reduce((n, e) => n + Number(e.to) - Number(e.from), 0);
  expect(inserted).toBe('15 === 0) out.push("FizzBuzz");\n    else if (i % ');
  expect(removed).toBe("  // TODO: fifteen\n".length);
  expect(inserted.length + removed).toBeLessThan(FIZZBUZZ.length / 4);
  // The lines kept as they were never left the editor while it typed.
  const result = String((await pairLog(page)).find((l) => l.kind === "tool_result" && l.name === "type_code")!.result);
  expect(result).toBe(`typed ${FIZZBUZZ.length} chars into fizzbuzz.js`);
});

test("5: Play/Pause, the −/+ stepper, ↺ twice for the previous edit, next edit, Live", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page);
  await answerYesAndFinish(page);
  const edit = page.getByTestId("pp-file-edit");
  await expect(page.getByTestId("pp-live-time")).toContainText("live");
  // ↺, then ↺ again within 1.5 s: the previous edit.
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(edit).toHaveText(/edit 2 of 2/);
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(edit).toHaveText(/edit 1 of 2/);
  await expect(behindChip(page)).toContainText("behind · Back to live");
  await page.keyboard.press("Alt+Space");
  await expect(status(page)).toHaveText("Paused");
  // Option+→: the next edit's start; a move keeps the player paused, Option+Space plays.
  await page.keyboard.press("Alt+ArrowRight");
  await expect(edit).toHaveText(/edit 2 of 2/);
  await expect(status(page)).toHaveText("Paused");
  await page.keyboard.press("Alt+Space");
  await expect(status(page)).toHaveText(/^1× · /);
  await page.keyboard.press("Alt+Equal");
  await page.keyboard.press("Alt+Equal");
  await expect(page.getByTestId("pp-speed-value")).toHaveText("1.5×");
  await expect(status(page)).toHaveText(/^1\.5× · /);
  await page.keyboard.press("Alt+Minus");
  await expect(page.getByTestId("pp-speed-value")).toHaveText("1.25×");
  await page.keyboard.press("Alt+KeyL");
  await expect(behindChip(page)).toHaveCount(0);
  await expect(status(page)).toHaveText("1.25× · Idle");
  // No reverse playback.
  for (const gone of ["pp-rewind", "pp-forward", "pp-step-back", "pp-step-forward"]) await expect(page.getByTestId(gone)).toHaveCount(0);
});

test("6: while the agent thinks, the agent strip shows the time, the last action and its reasoning", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })], thinkMs: 3000 });
  await startPairing(page);
  const thinking = page.getByTestId("pp-thinking");
  await expect(thinking).toBeVisible({ timeout: 10_000 });
  await expect(page.getByTestId("pp-thinking-time")).toHaveText(/^0:0\d$/);
  await expect(page.getByTestId("pp-thinking-shimmer")).toBeAttached();
  // After the greeting: "spoke", and the model's reasoning line.
  await expect(page.getByTestId("pp-thinking-after")).toHaveText("after: spoke", { timeout: 15_000 });
  await expect(page.getByTestId("pp-thinking-reasoning")).toHaveText("Deciding the next step: type code.");
  await expect(page.getByTestId("pp-thinking-hint")).toHaveCount(0);
  // It goes when the agent acts.
  await expect(thinking).toHaveCount(0, { timeout: 15_000 });
});

/** Where line `n` starts in the editor. */
async function lineBox(page: Page, n: number) {
  return page.locator('[data-testid="pp-editor"]').evaluate((root, line) => {
    const number = [...root.querySelectorAll(".line-numbers")].find((e) => e.textContent?.trim() === String(line));
    const text = root.querySelector(".view-lines")!.getBoundingClientRect();
    if (!number) throw new Error(`line ${line} is not on screen`);
    const r = number.getBoundingClientRect();
    return { x: text.x, y: r.y, w: text.width, h: r.height };
  }, n);
}

test("7: a taller ask box that grows, with the chips on their own row above it; Enter sends, Shift+Enter is a new line", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page);
  await expect(question(page)).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-testid="pp-editor"] .view-lines')).toContainText("out.push(String(i));");
  // A chip from a selection.
  await expect(async () => {
    const a = await lineBox(page, 4);
    const b = await lineBox(page, 6);
    await page.mouse.move(a.x + 1, a.y + a.h / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + 1, b.y + b.h / 2, { steps: 4 });
    await page.mouse.up();
    await expect(page.getByTestId("pp-chip")).toHaveCount(1, { timeout: 1500 });
  }).toPass({ timeout: 15_000 });
  const ask = page.getByTestId("pp-ask");
  const chipBox = (await page.getByTestId("pp-chip").boundingBox())!;
  const askBox = (await ask.boundingBox())!;
  // The chips sit above the text box, not beside it, and it keeps the full width.
  expect(chipBox.y + chipBox.height).toBeLessThanOrEqual(askBox.y + 1);
  expect(await ask.evaluate((e) => e.tagName)).toBe("TEXTAREA");
  // Send on the right; no in-app dictation (an external dictation tool types into the box).
  const send = (await page.getByTestId("pp-send").boundingBox())!;
  expect(send.x).toBeGreaterThan(askBox.x + askBox.width - 1);
  await expect(page.getByTestId("pp-mic")).toHaveCount(0);
  // It grows with Shift+Enter lines, from 3 up to 8.
  const h3 = askBox.height;
  await ask.click();
  for (const line of ["why", "are", "these", "two", "different", "here", "and", "there", "really"]) {
    await ask.pressSequentially(line);
    await ask.press("Shift+Enter");
  }
  const tall = (await ask.boundingBox())!.height;
  expect(tall).toBeGreaterThan(h3 * 2);
  expect(tall).toBeLessThanOrEqual(8 * 18 + 10);
  expect((await ask.inputValue()).split("\n").length).toBe(10);
  // Option keys still drive the player, never typing into the box.
  const before = await ask.inputValue();
  await page.keyboard.press("Alt+Equal");
  expect(await ask.inputValue()).toBe(before);
  // Enter sends (the answer, with its chip).
  await ask.press("Enter");
  await expect(ask).toHaveValue("");
  await expect(page.getByTestId("pp-chip")).toHaveCount(0);
  await expect.poll(async () => String((await pairLog(page)).find((l) => l.kind === "tool_result" && l.name === "ask_navigator")?.result ?? ""), { timeout: 15_000 }).toContain("SELECTION fizzbuzz.js:4–5");
});

test("8: macOS voices — Premium first and labelled, the agent speaks natively, the voice lab compares them, the choice is kept", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 20 })], nativeSpeech: true });
  await startPairing(page);
  await waitTyping(page, "fizzbuzz.js", 5);
  await openPane(page, "settings");
  await expect(page.getByTestId("pp-voice-engine")).toHaveText("(macOS voices)");
  await expect.poll(() => page.getByTestId("pp-voice").locator("option").allTextContents()).toEqual(["Ava (Premium)", "Jamie (Premium)", "Zoe (Enhanced)", "Samantha"]);
  await expect(page.getByTestId("pp-voice")).toHaveValue("com.apple.voice.premium.en-US.Ava");
  // The agent's sentences went to the native voice, not the WebView's.
  await expect.poll(async () => (await nativeSpoken(page)).map((s) => s.text)).toContainEqual("I'm writing the fizzbuzz function.");
  expect((await nativeSpoken(page)).every((s) => s.voiceId === "com.apple.voice.premium.en-US.Ava")).toBe(true);
  expect(await spoken(page)).toEqual([]);
  // The voice lab: one sentence, each voice, labelled by quality.
  const lab = page.getByTestId("pp-voice-lab");
  await expect(lab.locator('[data-testid="pp-lab-voice"][data-quality="premium"]')).toHaveCount(2);
  await expect(lab.locator('[data-testid="pp-lab-voice"][data-quality="enhanced"]')).toHaveCount(1);
  await page.getByTestId("pp-lab-text").fill("Testing the Zoe voice.");
  await lab.locator('[data-testid="pp-lab-voice"][data-voice="com.apple.voice.enhanced.en-US.Zoe"] [data-testid="pp-lab-play"]').click();
  await expect.poll(async () => (await nativeSpoken(page)).find((s) => s.text === "Testing the Zoe voice.")?.voiceId).toBe("com.apple.voice.enhanced.en-US.Zoe");
  await page.getByTestId("pp-lab-stop").click();
  // Choose Jamie: the agent speaks with it, and it is kept.
  await page.getByTestId("pp-voice").selectOption("com.apple.voice.premium.en-GB.Jamie");
  await page.getByTestId("pp-ask").fill("why fifteen?");
  await page.getByTestId("pp-ask").press("Enter");
  await expect.poll(async () => (await nativeSpoken(page)).filter((s) => s.voiceId === "com.apple.voice.premium.en-GB.Jamie").length, { timeout: 20_000 }).toBeGreaterThan(0);
  await reloadKeepingTiles(page);
  await openPane(page, "settings");
  await expect(page.getByTestId("pp-voice")).toHaveValue("com.apple.voice.premium.en-GB.Jamie");
});

test("8: the voice speaks only at 1×; any other speed is subtitles only", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 20 })], nativeSpeech: true });
  await startPairing(page);
  await expect.poll(async () => (await nativeSpoken(page)).length, { timeout: 20_000 }).toBeGreaterThan(0);
  expect((await nativeSpoken(page))[0]!.rate).toBe(1);
  await page.getByTestId("pp-faster").click();
  await expect(page.getByTestId("pp-speed-value")).toHaveText("1.25×");
  const before = (await nativeSpoken(page)).length;
  await expect(page.getByTestId("pp-subtitle")).toBeVisible({ timeout: 20_000 });
  await expect.poll(async () => (await events(page)).filter((e) => e.type === "sentence_start").length, { timeout: 20_000 }).toBeGreaterThan(3);
  // Sentences after the change were shown, not spoken.
  const after = (await nativeSpoken(page)).slice(before);
  expect(after.length).toBeLessThanOrEqual(1);
});

test("8: after a rewind the replayed speech is in the chosen voice, not the default; the voice lab does not change it", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 30, voice: "com.apple.voice.premium.en-GB.Jamie" })], nativeSpeech: true });
  await startPairing(page);
  await expect.poll(async () => (await nativeSpoken(page)).map((s) => s.text), { timeout: 20_000 }).toContainEqual("I'm writing the fizzbuzz function.");
  // Compare another voice in the lab: the agent's stays Jamie.
  await openPane(page, "settings");
  await page.getByTestId("pp-lab-text").fill("A Zoe sample.");
  await page.getByTestId("pp-voice-lab").locator('[data-testid="pp-lab-voice"][data-voice="com.apple.voice.enhanced.en-US.Zoe"] [data-testid="pp-lab-play"]').click();
  await expect.poll(async () => (await nativeSpoken(page)).some((s) => s.text === "A Zoe sample.")).toBe(true);
  await expect(page.getByTestId("pp-voice")).toHaveValue("com.apple.voice.premium.en-GB.Jamie");
  // Rewind to the start: the replayed greeting is spoken again, in Jamie's voice.
  const before = (await nativeSpoken(page)).length;
  await page.getByTestId("pp-timeline").click({ position: { x: 1, y: 5 } });
  await expect(page.getByTestId("pp-behind")).toBeVisible();
  await expect.poll(async () => (await nativeSpoken(page)).slice(before).some((s) => /^Hi! I'll drive\./.test(s.text)), { timeout: 15_000 }).toBe(true);
  const replayed = (await nativeSpoken(page)).slice(before).filter((s) => s.text !== "A Zoe sample.");
  expect(replayed.length).toBeGreaterThan(0);
  expect(replayed.every((s) => s.voiceId === "com.apple.voice.premium.en-GB.Jamie")).toBe(true);
});

test("review #3: Enter during a file-switch card clears the overlay; the beat still replays", async ({ page }) => {
  await start(page, { tiles: [pairTile(transitions({ speed: 40, pauseMs: 3000 }))] });
  await startPairing(page, "Write two files in parallel");
  const sw = page.getByTestId("pp-file-switch");
  await expect(sw).toBeVisible({ timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("wait");
  await page.getByTestId("pp-ask").press("Enter");
  await expect(sw).toHaveCount(0, { timeout: 5_000 });
  await expect(card(page)).toHaveCount(0);
  await expect(status(page)).toHaveText(/ · Idle$/, { timeout: 30_000 });
  expect((await events(page)).some((e) => e.type === "edit_phase" && e.phase === "end")).toBe(true);
  // Replayed, the interrupted card shows at its moment, then goes.
  await openPane(page, "changes");
  await page.locator('[data-testid="pp-change"][data-index="2"]').click();
  await expect(sw).toBeVisible();
  await expect(sw).toHaveCount(0, { timeout: 10_000 });
});

test("2: change marks show while the agent is still typing, with the typed line pulsing, before it saves", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 12 })], files: { "fizzbuzz.js": OLD } });
  await startPairing(page);
  const editor = page.getByTestId("pp-editor");
  // Mid-edit: the file on disk is still the old one, yet the changed lines are marked.
  await expect(editor.locator(".pp-mark-typing")).toBeAttached({ timeout: 20_000 });
  await expect(editor.locator(".pp-mark-modified, .pp-mark-added").first()).toBeAttached({ timeout: 10_000 });
  expect(await disk(page, "fizzbuzz.js")).toBe(OLD);
  await expect(page.getByTestId("pp-file-stat")).toHaveText(/since session start/);
  // Once saved, the pulsing bar goes and the exact marks stay.
  await expect.poll(() => disk(page, "fizzbuzz.js"), { timeout: 30_000 }).toBe(FIZZBUZZ);
  await expect(editor.locator(".pp-mark-typing")).toHaveCount(0);
  await expect(editor.locator(".pp-mark-modified").first()).toBeAttached();
  // Off: no live marks while typing either.
  await page.getByTestId("pp-marks-off").click();
  await expect(editor.locator(".pp-mark-modified, .pp-mark-added, .pp-mark-typing")).toHaveCount(0);
});

const scrollTop = async (page: Page) => Number((await page.getByTestId("pp-editor").getAttribute("data-scroll-top")) ?? "0");

/** Scrolls the editor by hand (the wheel), until Monaco reports a new position. */
async function wheelEditor(page: Page, dy: number, times = 1) {
  const box = (await page.getByTestId("pp-editor").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const before = await scrollTop(page);
  for (let i = 0; i < times; i++) {
    await page.mouse.wheel(0, dy);
    await page.waitForTimeout(30);
  }
  await expect.poll(() => scrollTop(page)).not.toBe(before);
  // Smooth scrolling: wait until it has come to rest.
  let last = -1;
  await expect
    .poll(async () => {
      const now = await scrollTop(page);
      const still = now === last;
      last = now;
      return still;
    }, { intervals: [250] })
    .toBe(true);
}

test("Follow scroll: paused, a scroll by hand survives ↺, ⌥←/→, timeline clicks and Changes — at live and behind", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await start(page, { tiles: [pairTile({ speed: 0, pane: "changes" })] });
  await startPairing(page, "Write a long file");
  await expect(status(page)).toHaveText(/ · Idle$/, { timeout: 30_000 });
  await expect(page.getByTestId("pp-file-path")).toHaveText("long.js");
  // Paused at live: scroll by hand, whichever way has room (the view may already be at either end).
  await page.getByTestId("pp-play").click();
  await expect(status(page)).toHaveText("Paused");
  await wheelEditor(page, (await scrollTop(page)) > 0 ? -900 : 900);
  const mine = await scrollTop(page);
  let step = 0;
  const hold = async () => {
    await page.waitForTimeout(400);
    expect(await scrollTop(page), `after step ${++step}`).toBe(mine);
    await expect(status(page)).toHaveText("Paused");
  };
  await page.keyboard.press("Alt+ArrowLeft");
  await expect(behindChip(page)).toBeVisible();
  await hold();
  // ↺ again, later than the "twice" window: the same edit's start.
  await page.waitForTimeout(1600);
  await page.getByTestId("pp-restart").click();
  await hold();
  await page.keyboard.press("Alt+ArrowRight");
  await hold();
  // The first edit's start shows long.js empty (nothing to scroll); back in the second, my position returns.
  await page.locator('[data-testid="pp-change"][data-index="1"]').click();
  await page.locator('[data-testid="pp-change"][data-index="2"]').click();
  await hold();
  // A click on the timeline inside the second edit, while behind.
  const seg = (await page.locator('[data-testid="pp-chapter-seg"][data-chapters="2"]').boundingBox())!;
  await page.mouse.click(seg.x + seg.width * 0.6, seg.y + seg.height / 2);
  await hold();
  // Behind and paused, scrolling again keeps that position too.
  await wheelEditor(page, -400);
  const again = await scrollTop(page);
  await page.getByTestId("pp-restart").click();
  await page.waitForTimeout(400);
  expect(await scrollTop(page)).toBe(again);
  // Follow scroll stayed on: scrolling while paused does not turn it off.
  await expect(page.getByTestId("pp-follow-scroll")).toHaveAttribute("aria-pressed", "true");
});

test("Follow scroll: a scroll by hand keeps it on; only the toggle turns it off; replay then never moves the view; the toggle jumps back", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page, "Write a long file");
  await expect(status(page)).toHaveText(/ · Idle$/, { timeout: 30_000 });
  await page.getByTestId("pp-restart").click();
  await expect(status(page)).toHaveText(/Replaying/);
  await wheelEditor(page, -600, 30);
  await expect(page.getByTestId("pp-follow-scroll")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("pp-follow-scroll").click();
  await expect(page.getByTestId("pp-follow-scroll")).toHaveAttribute("aria-pressed", "false");
  await wheelEditor(page, -600, 30);
  const mine = await scrollTop(page);
  // The replayed edit (line 110) plays out; the view stays where I put it.
  await expect(behindChip(page)).toHaveCount(0, { timeout: 15_000 });
  expect(await scrollTop(page)).toBe(mine);
  // The toggle turns it back on and jumps to the agent's lines.
  await page.getByTestId("pp-follow-scroll").click();
  await expect(page.getByTestId("pp-follow-scroll")).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => scrollTop(page)).toBeGreaterThan(mine + 300);
  await expect(page.locator('[data-testid="pp-editor"] .view-lines')).toContainText("line110 = 1100");
  // Both toggles are kept.
  await page.getByTestId("pp-follow").click();
  await reloadKeepingTiles(page);
  await expect(page.getByTestId("pp-follow")).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByTestId("pp-follow-scroll")).toHaveAttribute("aria-pressed", "true");
});

test("show_file: the agent opens a file, outlines the lines it means in one box and scrolls there; a marker replays it (user-requested)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page, "show me the long file");
  await expect(status(page)).toHaveText(/ · Idle$/, { timeout: 30_000 });
  await expect(page.getByTestId("pp-file-path")).toHaveText("long.js");
  const box = page.locator(".pp-target-outline");
  await expect(box).toHaveCount(3);
  await expect(page.locator(".pp-target-first")).toHaveCount(1);
  await expect(page.locator(".pp-target-last")).toHaveCount(1);
  // Lines 100–102 are on screen (Monaco renders only visible lines).
  await expect(page.locator(".view-line", { hasText: "const line101 = 101" })).toBeVisible();
  const marker = page.locator('[data-testid="pp-tl-marker"][data-kind="tool"]');
  await expect(marker).toHaveCount(1);
  await expect(marker).toHaveAttribute("title", /^tool: Showed long\.js · lines 100–102 /);
  // Nothing was edited by it: one chapter, the long file's.
  if ((await page.getByTestId("pp-pane").getAttribute("data-pane").catch(() => null)) !== "changes") await page.getByTestId("pp-rail-changes").click();
  await expect(page.getByTestId("pp-change")).toHaveCount(1);
});

test("header: two rows, wrapping in a narrow tile", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 700 });
  await start(page, { tiles: [pairTile({ speed: 0, pane: null })] });
  await startPairing(page, "Write a long file");
  await expect(page.getByTestId("pp-file-edit")).toContainText("Change line 110", { timeout: 30_000 });
  const title = (await page.getByTestId("pp-file-header-title").boundingBox())!;
  const actions = (await page.getByTestId("pp-file-header-actions").boundingBox())!;
  expect(actions.y).toBeGreaterThanOrEqual(title.y + title.height - 1);
  const header = (await page.getByTestId("pp-file-header").boundingBox())!;
  const tileBox = (await tile(page).boundingBox())!;
  expect(header.x + header.width).toBeLessThanOrEqual(tileBox.x + tileBox.width + 1);
  for (const id of ["pp-follow", "pp-follow-scroll", "pp-open-files", "pp-next-change"]) {
    const b = (await page.getByTestId(id).boundingBox())!;
    expect(b.x + b.width, id).toBeLessThanOrEqual(tileBox.x + tileBox.width + 1);
  }
});

test("the agent's reasoning shows in full on the thinking card, never as a subtitle or the voice (user-requested)", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 30 })], thinkMs: 1500, msPerChar: 10 });
  await startPairing(page);
  await expect(page.getByTestId("pp-thinking-reasoning")).toHaveText("Deciding the next step: say.", { timeout: 15_000 });
  await expect.poll(async () => (await spoken(page)).map((u) => u.text), { timeout: 20_000 }).toContain("Let's start with a FizzBuzz function.");
  const texts = (await spoken(page)).map((u) => u.text);
  expect(texts.filter((t) => t.startsWith("Deciding the next step"))).toEqual([]);
  await expect(page.locator('[data-testid="pp-subtitle"][data-role="reasoning"]')).toHaveCount(0);
});
