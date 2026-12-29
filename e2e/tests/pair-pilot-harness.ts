/**
 * Shared Pair Pilot E2E harness (ADR 051, ADR 052): seeds the dev server's
 * in-memory backend, mocks speechSynthesis (recording what is spoken), drives
 * the fake pair agent, and reads the tile.
 */
import { test, expect, type Page } from "@playwright/test";
export const ROOT = "/work/demo";
export const FIZZBUZZ = `function fizzbuzz(n) {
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
export const EXPLANATION_SENTENCES = [
  "I'm writing the fizzbuzz function.",
  "It loops from one to n and checks fifteen first, so FizzBuzz wins over Fizz and Buzz.",
];
export const MODELS = ["claude-opus-5.5", "gpt-6.2-sol", "claude-sonnet-5.5"];

/** Page errors seen by `start`; `trackPageErrors` fails a test that had any. */
const pageErrors: string[] = [];
export function trackPageErrors() {
  test.beforeEach(() => {
    pageErrors.length = 0;
  });
  test.afterEach(() => {
    expect(pageErrors).toEqual([]);
  });
  test.describe.configure({ timeout: 120_000 });
}

export interface SeedTile {
  type: string;
  title: string;
  config?: Record<string, unknown>;
}

export interface StartOpts {
  tiles?: SeedTile[];
  files?: Record<string, string>;
  /** ms the mocked voice takes per character. */
  msPerChar?: number;
  thinkMs?: number;
  projects?: boolean;
  /** A second loaded workstream to switch to. */
  other?: boolean;
  /** The second workstream's tiles (at /work/other). */
  otherTiles?: SeedTile[];
  /** The native macOS voice (ADR 054), mocked through its speech_* commands; off: the WebView's voice. */
  nativeSpeech?: boolean;
}

/** Seeds the app, unless a reload kept the previous tiles (see reloadKeepingTiles). */
export async function start(page: Page, opts: StartOpts = {}) {
  page.on("pageerror", (e) => {
    if (e.message !== "Canceled") pageErrors.push(e.message);
  });
  await page.addInitScript(
    ({ root, tiles, files, msPerChar, thinkMs, models, projects, other, otherTiles, nativeSpeech }) => {
      // The native voice's double (ADR 054): its commands, and pair-speech events after msPerChar per character.
      const native = {
        spoken: [] as Array<{ utterance: string; text: string; voiceId: string | null; rate: number; at: number }>,
        stops: 0,
        timers: new Map<string, ReturnType<typeof setTimeout>>(),
      };
      const emit = (payload: unknown) => (window as unknown as { __WS_EMIT__?: (e: string, p?: unknown) => void }).__WS_EMIT__?.("pair-speech", payload);
      const nativeHandlers = nativeSpeech
        ? {
            speech_list_voices: () => [
              { id: "com.apple.voice.premium.en-US.Ava", name: "Ava (Premium)", language: "en-US", quality: "premium" },
              { id: "com.apple.voice.premium.en-GB.Jamie", name: "Jamie (Premium)", language: "en-GB", quality: "premium" },
              { id: "com.apple.voice.enhanced.en-US.Zoe", name: "Zoe (Enhanced)", language: "en-US", quality: "enhanced" },
              { id: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", language: "en-US", quality: "default" },
            ],
            speech_speak: (a: { utterance: string; text: string; voiceId: string | null; rate: number }) => {
              native.spoken.push({ ...a, at: Date.now() });
              setTimeout(() => emit({ utterance: a.utterance, kind: "start" }), 0);
              native.timers.set(
                a.utterance,
                setTimeout(() => {
                  native.timers.delete(a.utterance);
                  emit({ utterance: a.utterance, kind: "finish" });
                }, 60 + a.text.length * msPerChar),
              );
              return null;
            },
            speech_stop: (a: { utterances?: string[] | null }) => {
              native.stops++;
              // Only the utterances named, if still pending (review #2).
              for (const [id, t] of [...native.timers]) {
                if (a.utterances && !a.utterances.includes(id)) continue;
                clearTimeout(t);
                native.timers.delete(id);
                emit({ utterance: id, kind: "cancel" });
              }
              return null;
            },
            speech_pause: () => null,
            speech_resume: () => null,
          }
        : {};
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
        __nativeSpeech: native,
        __WS_NATIVE_SPEECH__: nativeSpeech,
        __WS_PAIR_FAKE_THINK_MS__: thinkMs,
        __WS_PAIR_MODELS__: models,
        __WS_INVOKE_HANDLERS__: {
          ...nativeHandlers,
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
              workstreams: [{ name: "Pair", directory: root, loaded: true, tiles }, ...(other ? [{ name: "Other", directory: "/work/other", loaded: true, tiles: otherTiles }] : [])],
              files: Object.entries(files).map(([path, content]) => ({ path: `${root}/${path}`, content })),
            },
      });
    },
    { root: ROOT, tiles: opts.tiles ?? [pairTile()], files: opts.files ?? {}, msPerChar: opts.msPerChar ?? 4, thinkMs: opts.thinkMs ?? 80, models: MODELS, projects: opts.projects ?? false, other: opts.other ?? false, otherTiles: opts.otherTiles ?? [], nativeSpeech: opts.nativeSpeech ?? false },
  );
  await page.goto("/");
  await page.getByTestId("workstream-item").filter({ hasText: "Pair" }).first().click();
}

/**
 * A Pair Pilot tile. The v1/v2 specs run without the edit transitions (ADR
 * 054: no card pause, speech while typing) and with the rail's panes closed,
 * unless they ask; the round-1 spec passes `transitions()`.
 */
export function pairTile(pair: Record<string, unknown> = {}, title = "Pair Pilot"): SeedTile {
  return { type: "pair_pilot", title, config: { pair: { pauseMs: 0, narrateFirst: false, pane: null, ...pair } } };
}

/** The pairing as shipped (ADR 054): a 1.2 s card, narration before typing, and the Changes pane open. */
export const transitions = (pair: Record<string, unknown> = {}) => ({ pauseMs: 1200, narrateFirst: true, pane: undefined, ...pair });

/** Simulates an app restart: the tiles (with their saved config) and files survive, the page does not. */
export async function reloadKeepingTiles(page: Page) {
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

export const tile = (page: Page) => page.getByTestId("pp-tile");
export const editorLength = async (page: Page) => Number(await page.getByTestId("pp-editor").getAttribute("data-length"));
export const editorText = async (page: Page) => (await page.getByTestId("pp-editor-text").textContent()) ?? "";
export const editorPath = async (page: Page) => (await page.getByTestId("pp-editor").getAttribute("data-path")) ?? "";
export async function disk(page: Page, rel: string): Promise<string | null> {
  return page.evaluate(async (path) => {
    try {
      return await (window as unknown as { __WS_BACKEND__: { readFile(p: string): Promise<string> } }).__WS_BACKEND__.readFile(path);
    } catch {
      return null;
    }
  }, `${ROOT}/${rel}`);
}
export const spoken = (page: Page) => page.evaluate(() => (window as unknown as { __speech: { spoken: Array<{ text: string; rate: number; voice: string | null }> } }).__speech.spoken);
export const pairLog = (page: Page) => page.evaluate(() => (window as unknown as { __WS_PAIR_LOG__?: Array<Record<string, unknown>> }).__WS_PAIR_LOG__ ?? []);
export const events = (page: Page) => page.evaluate(() => (window as unknown as { __WS_PAIR_EVENTS__?: Array<Record<string, unknown>> }).__WS_PAIR_EVENTS__ ?? []);
/** Opens a rail pane (Chat, Tools or Settings) unless it is open already. */
export async function openPane(page: Page, id: "changes" | "files" | "boards" | "chat" | "tools" | "settings" | "review") {
  if ((await page.locator(`[data-testid="pp-pane"][data-pane="${id}"]`).count()) === 0) await page.getByTestId(`pp-rail-${id}`).click();
  await expect(page.locator(`[data-testid="pp-pane"][data-pane="${id}"]`)).toBeVisible();
}
export const transcriptTexts = async (page: Page, role?: string) => {
  await openPane(page, "chat");
  return page.getByTestId("pp-entry").evaluateAll((els, r) => els.filter((e) => !r || e.getAttribute("data-role") === r).map((e) => e.textContent ?? ""), role);
};
/** The agent's question, shown as a sticky subtitle (ADR 052). */
export const question = (page: Page) => page.locator('[data-testid="pp-subtitle"][data-role="question"]');
export const WAITING = /Waiting for you/;
/** Opens a file with the header's "Open file…": the Files pane, searched (ADR 061; ADR 054: the tabs are gone). */
export async function openFile(page: Page, path: string) {
  await page.getByTestId("pp-open-files").click();
  await page.getByTestId("pp-files-search").fill(path);
  await page.locator(`[data-testid="pp-files-row"][data-kind="file"][data-path="${path}"]`).click();
  await expect(page.getByTestId("pp-file-path")).toHaveText(path);
}
/** The shown file's marker in the header: "typing", "unfinished" or "" (none). */
export const headerMarker = async (page: Page) => ((await page.getByTestId("pp-marker").count()) > 0 ? ((await page.getByTestId("pp-marker").getAttribute("aria-label")) ?? "") : "");
export const nativeSpoken = (page: Page) => page.evaluate(() => (window as unknown as { __nativeSpeech: { spoken: Array<{ text: string; voiceId: string | null; rate: number }> } }).__nativeSpeech.spoken);

export async function startPairing(page: Page, task = "Build FizzBuzz") {
  await page.getByTestId("pp-task").fill(task);
  await page.getByTestId("pp-start").click();
  await expect(tile(page)).toBeVisible();
}

/** Samples a value every `everyMs` for `forMs`. */
export async function sample<T>(page: Page, read: () => Promise<T>, forMs: number, everyMs = 250): Promise<T[]> {
  const out: T[] = [];
  const end = Date.now() + forMs;
  while (Date.now() < end) {
    out.push(await read());
    await page.waitForTimeout(everyMs);
  }
  return out;
}

export async function waitTyping(page: Page, path = "fizzbuzz.js", minLength = 20) {
  await expect.poll(() => editorPath(page), { timeout: 20_000 }).toBe(path);
  await expect.poll(() => editorLength(page), { timeout: 20_000 }).toBeGreaterThan(minLength);
}
