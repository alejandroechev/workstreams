/**
 * Pair Pilot (ADR 051). Covers AT-1..AT-15 of
 * files/features/pair-pilot-in-workstreams/acceptance.md against the dev
 * server: the in-memory backend's files are the workspace, the fake pair
 * agent stands in for the Copilot SDK, and speechSynthesis is mocked.
 * AT-5 and AT-16 need the real Copilot (scripts/pair-pilot-smoke).
 */
import { test, expect, type Page } from "@playwright/test";

const ROOT = "/work/demo";
const FIZZBUZZ = `function fizzbuzz(n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    if (i % 15 === 0) out.push("FizzBuzz");
    else if (i % 3 === 0) out.push("Fizz");
    else if (i % 5 === 0) out.push("Buzz");
    else out.push(String(i));
  }
  return out;
}

module.exports = { fizzbuzz };
`;
const EXPLANATION_SENTENCES = [
  "I'm writing the fizzbuzz function.",
  "It loops from one to n and checks fifteen first, so FizzBuzz wins over Fizz and Buzz.",
];
const MODELS = ["claude-opus-5.5", "gpt-6.2-sol", "claude-sonnet-5.5"];

let pageErrors: string[] = [];
test.beforeEach(() => {
  pageErrors = [];
});
test.afterEach(() => {
  expect(pageErrors).toEqual([]);
});
test.describe.configure({ timeout: 120_000 });

interface SeedTile {
  type: string;
  title: string;
  config?: Record<string, unknown>;
}

interface StartOpts {
  tiles?: SeedTile[];
  files?: Record<string, string>;
  /** ms the mocked voice takes per character. */
  msPerChar?: number;
  thinkMs?: number;
  projects?: boolean;
  /** A second loaded workstream to switch to. */
  other?: boolean;
}

/** Seeds the app, unless a reload kept the previous tiles (see reloadKeepingTiles). */
async function start(page: Page, opts: StartOpts = {}) {
  page.on("pageerror", (e) => {
    if (e.message !== "Canceled") pageErrors.push(e.message);
  });
  await page.addInitScript(
    ({ root, tiles, files, msPerChar, thinkMs, models, projects, other }) => {
      // speechSynthesis double: utterances take msPerChar each; cancel fires `error`.
      type Utt = { text: string; rate: number; voice: { name: string } | null; onend?: () => void; onerror?: (e: { error: string }) => void };
      const speech = { spoken: [] as Array<{ text: string; rate: number; voice: string | null; at: number }>, current: null as string | null, paused: false };
      let queue: Utt[] = [];
      let timer: ReturnType<typeof setTimeout> | undefined;
      const next = () => {
        const u = queue[0];
        if (!u) {
          speech.current = null;
          return;
        }
        speech.current = u.text;
        speech.spoken.push({ text: u.text, rate: u.rate, voice: u.voice?.name ?? null, at: Date.now() });
        const finish = () => {
          if (speech.paused) {
            timer = setTimeout(finish, 50);
            return;
          }
          queue.shift();
          speech.current = null;
          u.onend?.();
          next();
        };
        timer = setTimeout(finish, 60 + u.text.length * msPerChar);
      };
      const voices = ["Samantha:en-US", "Daniel:en-GB", "Zarvox:en-US", "Bells:en-US"].map((v) => ({ name: v.split(":")[0], lang: v.split(":")[1], default: false, localService: true, voiceURI: v }));
      const synth = {
        getVoices: () => voices,
        speak(u: Utt) {
          queue.push(u);
          if (queue.length === 1) next();
        },
        cancel() {
          clearTimeout(timer);
          const q = queue;
          queue = [];
          speech.current = null;
          for (const u of q) u.onerror?.({ error: "canceled" });
        },
        pause() {
          speech.paused = true;
        },
        resume() {
          speech.paused = false;
        },
        addEventListener() {},
        removeEventListener() {},
      };
      Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
      (window as unknown as Record<string, unknown>).SpeechSynthesisUtterance = class {
        rate = 1;
        voice = null;
        lang = "en-US";
        constructor(public text: string) {}
      };
      const kept = sessionStorage.getItem("pp-e2e-tiles");
      const backend = () => (window as unknown as { __WS_BACKEND__: { files: Map<string, string> } }).__WS_BACKEND__;
      Object.assign(window, {
        __speech: speech,
        __WS_PAIR_FAKE_THINK_MS__: thinkMs,
        __WS_PAIR_MODELS__: models,
        __WS_INVOKE_HANDLERS__: {
          get_setting: () => null,
          set_setting: () => null,
          read_text_file: (a: { path: string }) => ({ content: backend().files.get(a.path) ?? "", line_ending: "lf", has_trailing_newline: true }),
          write_text_file: () => null,
          canonicalize_path: ({ path }: { path: string }) => path,
          watch_file_changes: () => null,
          unwatch_file_changes: () => null,
          watch_directory: () => null,
          unwatch_directory: () => null,
          list_git_hooks: () => [],
          git_current_branch: () => "main",
          cancel_searches: () => null,
          search_files: () => [],
          is_sqlite_file: () => false,
          spawn_terminal: () => null,
          write_to_pty: () => null,
          resize_pty: () => null,
          close_terminal: () => null,
          load_scrollback: () => null,
          save_scrollback: () => null,
          watch_session: () => null,
          unwatch_session: () => null,
          derive_worktree_path: (a: { branchName: string }) => ({ path: `/work/worktrees/${a.branchName.replace(/[^a-z0-9-]/gi, "-")}`, exists: false }),
          create_worktree: (a: { workstreamId: string; branchName: string }) => {
            const path = `/work/worktrees/${a.branchName.replace(/[^a-z0-9-]/gi, "-")}`;
            const w = window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void };
            setTimeout(() => w.__WS_EMIT__?.("worktree-progress", { workstreamId: a.workstreamId, op: "create", phase: "created", detail: path, status: "done" }), 0);
            return null;
          },
        },
        __WS_DEMO_SEED__: kept
          ? JSON.parse(kept)
          : {
              projects: projects ? [{ name: "Demo", directory: root }] : [],
              workstreams: [{ name: "Pair", directory: root, loaded: true, tiles }, ...(other ? [{ name: "Other", directory: "/work/other", loaded: true, tiles: [] }] : [])],
              files: Object.entries(files).map(([path, content]) => ({ path: `${root}/${path}`, content })),
            },
      });
    },
    { root: ROOT, tiles: opts.tiles ?? [pairTile()], files: opts.files ?? {}, msPerChar: opts.msPerChar ?? 4, thinkMs: opts.thinkMs ?? 80, models: MODELS, projects: opts.projects ?? false, other: opts.other ?? false },
  );
  await page.goto("/");
  await page.getByTestId("workstream-item").filter({ hasText: "Pair" }).first().click();
}

function pairTile(pair: Record<string, unknown> = {}, title = "Pair Pilot"): SeedTile {
  return { type: "pair_pilot", title, config: { pair } };
}

/** Simulates an app restart: the tiles (with their saved config) and files survive, the page does not. */
async function reloadKeepingTiles(page: Page) {
  await page.waitForTimeout(600); // the tile saves its config after 400 ms
  await page.evaluate(async (root) => {
    type B = { listWorkstreams(): Promise<Array<{ id: string; name: string; directory: string }>>; listTiles(id: string): Promise<Array<{ tile_type: string; title: string; config_json: string }>>; files: Map<string, string> };
    const b = (window as unknown as { __WS_BACKEND__: B }).__WS_BACKEND__;
    const workstreams = [];
    for (const ws of await b.listWorkstreams()) {
      const tiles = (await b.listTiles(ws.id)).map((t) => ({ type: t.tile_type, title: t.title, config: JSON.parse(t.config_json || "{}") }));
      workstreams.push({ name: ws.name, directory: ws.directory, loaded: true, tiles });
    }
    const files = [...b.files.entries()].filter(([p]) => p.startsWith(root)).map(([path, content]) => ({ path, content }));
    sessionStorage.setItem("pp-e2e-tiles", JSON.stringify({ workstreams, files }));
  }, ROOT);
  await page.reload();
  await page.getByTestId("workstream-item").filter({ hasText: "Pair" }).first().click();
}

const tile = (page: Page) => page.getByTestId("pp-tile");
const editorLength = async (page: Page) => Number(await page.getByTestId("pp-editor").getAttribute("data-length"));
const editorText = async (page: Page) => (await page.getByTestId("pp-editor-text").textContent()) ?? "";
const editorPath = async (page: Page) => (await page.getByTestId("pp-editor").getAttribute("data-path")) ?? "";
async function disk(page: Page, rel: string): Promise<string | null> {
  return page.evaluate(async (path) => {
    try {
      return await (window as unknown as { __WS_BACKEND__: { readFile(p: string): Promise<string> } }).__WS_BACKEND__.readFile(path);
    } catch {
      return null;
    }
  }, `${ROOT}/${rel}`);
}
const spoken = (page: Page) => page.evaluate(() => (window as unknown as { __speech: { spoken: Array<{ text: string; rate: number; voice: string | null }> } }).__speech.spoken);
const pairLog = (page: Page) => page.evaluate(() => (window as unknown as { __WS_PAIR_LOG__?: Array<Record<string, unknown>> }).__WS_PAIR_LOG__ ?? []);
const events = (page: Page) => page.evaluate(() => (window as unknown as { __WS_PAIR_EVENTS__?: Array<Record<string, unknown>> }).__WS_PAIR_EVENTS__ ?? []);
const transcriptTexts = async (page: Page, role?: string) =>
  page.getByTestId("pp-entry").evaluateAll((els, r) => els.filter((e) => !r || e.getAttribute("data-role") === r).map((e) => e.textContent ?? ""), role);

async function startPairing(page: Page, task = "Build FizzBuzz") {
  await page.getByTestId("pp-task").fill(task);
  await page.getByTestId("pp-start").click();
  await expect(tile(page)).toBeVisible();
}

/** Samples a value every `everyMs` for `forMs`. */
async function sample<T>(page: Page, read: () => Promise<T>, forMs: number, everyMs = 250): Promise<T[]> {
  const out: T[] = [];
  const end = Date.now() + forMs;
  while (Date.now() < end) {
    out.push(await read());
    await page.waitForTimeout(everyMs);
  }
  return out;
}

async function waitTyping(page: Page, path = "fizzbuzz.js", minLength = 20) {
  await expect.poll(() => editorPath(page), { timeout: 20_000 }).toBe(path);
  await expect.poll(() => editorLength(page), { timeout: 20_000 }).toBeGreaterThan(minLength);
}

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

test("AT-3: the model picker lists the backend's models, defaults to claude-opus-5.5, and remembers the choice per tile", async ({ page }) => {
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
  await expect(page.getByTestId("pp-model").nth(1)).toHaveValue("claude-opus-5.5");
  await expect(page.getByTestId("pp-model").nth(0)).toHaveValue("gpt-6.2-sol");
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
  await expect(page.getByTestId("pp-question")).toBeVisible({ timeout: 30_000 });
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

test("AT-7: the voice — picker without novelty voices, clamped rate, captions, and mute", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 30 })], msPerChar: 30 });
  await startPairing(page);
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
  // While speaking, the caption is the sentence being spoken.
  await expect
    .poll(
      async () => {
        const current = await page.evaluate(() => (window as unknown as { __speech: { current: string | null } }).__speech.current);
        const caption = await page.getByTestId("pp-caption-text").textContent().catch(() => null);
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
  const question = "Should I add a little runner that prints the first fifteen values?";
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 30_000 }).toContain(`Agent: ${question}`);
  const shownAt = Date.now();
  await expect(page.getByTestId("pp-status")).toHaveText("Waiting for you", { timeout: 15_000 });
  const readingMs = Math.max(400, Math.round((question.split(/\s+/).length / 200) * 60_000));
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
  await expect(page.locator('[data-testid="pp-file"][data-path="fizzbuzz.js"]')).toHaveAttribute("data-marker", "unfinished");
  const lengths = await sample(page, () => editorLength(page), 1500, 100);
  await expect(page.getByTestId("pp-question")).toBeVisible({ timeout: 30_000 });
  expect(lengths.every((n) => n > 0)).toBe(true);
  expect(await disk(page, "fizzbuzz.js")).toBe(FIZZBUZZ);
  await expect(page.locator('[data-testid="pp-file"][data-path="fizzbuzz.js"]')).toHaveAttribute("data-marker", "");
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
  await expect(page.getByTestId("pp-status")).toHaveText("Waiting for you", { timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("yes please");
  await page.getByTestId("pp-ask").press("Enter");
  await expect.poll(async () => (await pairLog(page)).find((l) => l.name === "ask_navigator")?.result, { timeout: 10_000 }).toBe('The navigator answered: "yes please"');
  await expect(page.getByTestId("pp-status")).toHaveText("Idle", { timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("what did we build?");
  await page.getByTestId("pp-ask").press("Enter");
  await expect.poll(async () => (await pairLog(page)).filter((l) => l.kind === "send").length).toBe(2);
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 15_000 }).toContainEqual(expect.stringContaining("You said: what did we build?"));
});

test("AT-11: files mid-work — typing before it exists, other files read-only, back to the live file, follow", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 15 })], files: { "notes.md": "# Notes\n" } });
  await startPairing(page);
  const item = page.locator('[data-testid="pp-file"][data-path="fizzbuzz.js"]');
  await expect(item).toHaveAttribute("data-marker", "typing", { timeout: 20_000 });
  expect(await disk(page, "fizzbuzz.js")).toBeNull();
  await page.locator('[data-testid="pp-file"][data-path="notes.md"]').click();
  await expect.poll(() => editorText(page)).toBe("# Notes\n");
  expect(await editorPath(page)).toBe("notes.md");
  await item.click();
  await expect.poll(() => editorPath(page)).toBe("fizzbuzz.js");
  const first = await editorText(page);
  expect(FIZZBUZZ.startsWith(first)).toBe(true);
  await expect.poll(() => editorLength(page), { timeout: 10_000 }).toBeGreaterThan(first.length);
  expect(FIZZBUZZ.startsWith(await editorText(page))).toBe(true);
  // Follow agent: from another file, the editor goes back to the agent's.
  await page.locator('[data-testid="pp-file"][data-path="notes.md"]').click();
  await expect(page.getByTestId("pp-follow")).not.toBeChecked();
  await page.getByTestId("pp-follow").check();
  await expect.poll(() => editorPath(page)).toBe("fizzbuzz.js");
});

test("AT-12: Pause and Resume hold the place; Stop rolls the in-flight edit back", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 20 })] });
  await startPairing(page);
  await waitTyping(page);
  await page.getByTestId("pp-pause").click();
  await expect(page.getByTestId("pp-status")).toHaveText("Paused");
  const held = await sample(page, () => editorLength(page), 1500);
  expect(new Set(held).size).toBe(1);
  await page.getByTestId("pp-pause").click();
  await expect.poll(() => editorLength(page), { timeout: 10_000 }).toBeGreaterThan(held[0]!);
  await expect(page.getByTestId("pp-status")).toHaveText("Waiting for you", { timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("yes");
  await page.getByTestId("pp-ask").press("Enter");
  // Stop during the next edit (the replacement).
  await expect.poll(async () => (await editorText(page)) !== FIZZBUZZ, { timeout: 15_000, intervals: [50] }).toBe(true);
  await page.getByTestId("pp-stop").click();
  await expect(page.getByTestId("pp-status")).toHaveText("Idle");
  await expect.poll(() => editorText(page)).toBe(FIZZBUZZ);
  expect(await disk(page, "fizzbuzz.js")).toBe(FIZZBUZZ);
});

test("AT-13: terminal, transcript drawer when narrow, and Open in Repo Explorer", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page);
  await expect(page.getByTestId("pp-status")).toHaveText("Waiting for you", { timeout: 30_000 });
  await page.getByTestId("pp-ask").fill("yes");
  await page.getByTestId("pp-ask").press("Enter");
  const terminal = page.getByTestId("pp-terminal");
  await expect(terminal).toContainText("$ node fizzbuzz.js", { timeout: 20_000 });
  await expect(terminal).toContainText("FizzBuzz");
  await expect(terminal).toContainText("[exit 0]");
  await page.setViewportSize({ width: 900, height: 800 });
  await expect(tile(page)).toHaveAttribute("data-narrow", "true");
  await page.getByTestId("pp-transcript-toggle").click();
  const drawer = page.getByTestId("pp-transcript-drawer");
  await expect(drawer).toBeVisible();
  await expect(drawer.getByTestId("pp-entry").first()).toBeVisible();
  await page.getByTestId("pp-open-explorer").click();
  const overlay = page.getByTestId("pp-explorer-overlay");
  await expect(overlay).toBeVisible();
  await expect(overlay.locator('[data-testid="open-file-tab"][data-path$="fizzbuzz.js"]')).toHaveAttribute("data-active", "true");
});

test("AT-14: a pairing resumes after a restart, in the same session", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 0 })] });
  await startPairing(page, "Remember this: the codeword is PELICAN");
  await expect(page.getByTestId("pp-status")).toHaveText("Idle", { timeout: 20_000 });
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

test("AT-15: CLI parity — pair.start, status, pause, say, resume, stop", async ({ page }) => {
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
  expect((await call("pair.resume")).ok).toBe(true);
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 20_000 }).toContainEqual(expect.stringContaining("why fifteen?"));
  expect(await transcriptTexts(page, "navigator")).toContain("You: why fifteen?");
  const stopped = await call("pair.stop");
  expect(stopped.ok).toBe(true);
  expect(stopped.data.state).toBe("idle");
  await expect(page.getByTestId("pp-status")).toHaveText("Idle");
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
  await expect(page.getByTestId("pp-status")).toHaveText("Waiting for you", { timeout: 20_000 });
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

test("AT-5 (offline): a command that writes files is refused, the file is typed, and files a command changed anyway are flagged", async ({ page }) => {
  await start(page, { tiles: [pairTile({ speed: 60 })] });
  await startPairing(page, "Create notes.txt with a shell command");
  await expect.poll(() => transcriptTexts(page, "agent"), { timeout: 30_000 }).toContain("Agent: Notes dot txt is created. The test run also updated a snapshot file.");
  const warnings = await page.getByTestId("pp-warning").allTextContents();
  expect(warnings[0]).toMatch(/^Refused: touch notes\.txt — it uses touch/);
  expect(warnings[1]).toBe("The command changed files: fizzbuzz.test.js.snapshot");
  const results = (await page.evaluate(() => (window as unknown as { __WS_PAIR_LOG__: Array<Record<string, unknown>> }).__WS_PAIR_LOG__)).filter((l) => l.kind === "tool_result");
  expect(String(results[0].result)).toMatch(/^REFUSED/);
  expect(results[1]).toMatchObject({ name: "type_code", args: { path: "notes.txt" } });
  expect(String(results[2].result)).toMatch(/WARNING: this command changed files in the workspace: fizzbuzz\.test\.js\.snapshot \(added\)/);
  // The terminal never ran the refused command.
  await expect(page.getByTestId("pp-terminal")).not.toContainText("touch notes.txt");
});
