import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackendProvider } from "../../backend/context";
import { MemoryBackend } from "../../backend/memory-backend";
import PairPilotTile, { readPairConfig, writePairConfig } from "../PairPilotTile";
import { FAKE_FIZZBUZZ } from "../../domain/pair-pilot/fake-agent";
import { fakeMonaco } from "../pair-pilot/__tests__/fake-monaco";
import { _resetAppSettingsCacheForTests, getPairDefaults, setPairDefaults } from "../../domain/app-settings";
import { pairRunning } from "../../domain/pair-pilot/running";

vi.mock("@monaco-editor/react", async () => ({ default: (await import("../pair-pilot/__tests__/fake-monaco")).FakeMonacoEditor }));
// Excalidraw itself never loads in jsdom: a Sketch board shows its loading state.
vi.mock("../../diagram/excalidraw-loader", () => ({ loadExcalidraw: () => new Promise(() => {}), mermaidToScene: () => new Promise(() => {}) }));
vi.mock("../RepoExplorerTile", () => ({
  default: ({ configJson }: { configJson: string }) => <div data-testid="explorer">{configJson}</div>,
}));

const W = "/work/demo";

function setup(configJson = "{}", workstreamDir: string | null = W, files: Record<string, string> = {}) {
  const backend = new MemoryBackend();
  for (const [p, c] of Object.entries(files)) void backend.pairPilot().commitFile(W, `${W}/${p}`, c, null, `seed:${p}`);
  const changes: string[] = [];
  let cfg = configJson;
  const utils = render(
    <BackendProvider backend={backend}>
      <PairPilotTile
        tileId="t1"
        workstreamDir={workstreamDir}
        isFocused
        configJson={cfg}
        onConfigChange={(c) => {
          cfg = c;
          changes.push(c);
        }}
      />
    </BackendProvider>,
  );
  return { backend, changes, ...utils };
}

/** speechSynthesis that "speaks" each utterance at once. */
function installSpeech() {
  const synth = {
    spoken: [] as string[],
    getVoices: () => [{ name: "Samantha", lang: "en-US" }, { name: "Zarvox", lang: "en-US" }],
    speak(u: { text: string; onend?: () => void }) {
      synth.spoken.push(u.text);
      setTimeout(() => u.onend?.(), 1);
    },
    cancel() {},
    pause() {},
    resume() {},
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
  return synth;
}

/** Opens a file with the header's "Open file…": the Files pane, searched (ADR 061). */
async function openWithSwitcher(name: string) {
  fireEvent.click(await screen.findByTestId("pp-open-files"));
  fireEvent.change(screen.getByTestId("pp-files-search"), { target: { value: name } });
  fireEvent.click(await screen.findByText(name.slice(name.lastIndexOf("/") + 1), { selector: '[data-testid="pp-files-row"][data-kind="file"] span' }));
}

beforeEach(() => {
  // The Pair Pilot settings are global: each test starts without any.
  _resetAppSettingsCacheForTests();
  (window as unknown as Record<string, unknown>).__WS_PAIR_FAKE_THINK_MS__ = 0;
  installSpeech();
});
afterEach(() => {
  cleanup();
  delete (window as unknown as Record<string, unknown>).speechSynthesis;
  delete (window as unknown as Record<string, unknown>).SpeechSynthesisUtterance;
  delete (window as unknown as Record<string, unknown>).__WS_PAIR_FAKE_THINK_MS__;
  localStorage.clear();
});

describe("PairPilotTile", () => {
  it("needs a workstream folder", () => {
    setup("{}", null);
    expect(screen.getByText(/needs a workstream folder/)).toBeTruthy();
  });

  it("shows the start screen with the workspace, the models defaulting to claude-opus-5.5, and Start", async () => {
    setup();
    expect(await screen.findByTestId("pp-start-screen")).toBeTruthy();
    expect(screen.getByTestId("pp-workspace").textContent).toBe(W);
    await waitFor(() => expect(screen.getByTestId("pp-model").querySelectorAll("option").length).toBe(4));
    expect((screen.getByTestId("pp-model") as HTMLSelectElement).value).toBe("claude-opus-5.5");
    expect((screen.getByTestId("pp-start") as HTMLButtonElement).disabled).toBe(true);
  });

  it("remembers the chosen model in the tile config", async () => {
    const { changes } = setup();
    await waitFor(() => expect(screen.getByTestId("pp-model").querySelectorAll("option").length).toBe(4));
    fireEvent.change(screen.getByTestId("pp-model"), { target: { value: "gpt-6.2-sol" } });
    await waitFor(() => expect(changes.length).toBeGreaterThan(0));
    expect(readPairConfig(changes.slice(-1)[0]).model).toBe("gpt-6.2-sol");
  });

  it("starts a pairing: the agent types fizzbuzz.js into the editor and saves it", async () => {
    const { backend } = setup(JSON.stringify({ pair: { speed: 0 } }));
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    expect(await screen.findByTestId("pp-tile")).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId("pp-editor").getAttribute("data-path")).toBe("fizzbuzz.js"), { timeout: 5000 });
    await waitFor(() => expect(screen.getByTestId("pp-subtitle").getAttribute("data-role")).toBe("question"), { timeout: 5000 });
    expect(screen.getByTestId("pp-subtitle").textContent).toMatch(/runner/);
    expect(await backend.readFile(`${W}/fizzbuzz.js`)).toBe(FAKE_FIZZBUZZ);
    // The focus view: no transcript or terminal until their panes open.
    expect(screen.queryByTestId("pp-transcript")).toBeNull();
    expect(screen.queryByTestId("pp-terminal")).toBeNull();
    fireEvent.click(screen.getByTestId("pp-rail-chat"));
    expect(screen.getAllByTestId("pp-entry").some((e) => e.textContent?.includes("FizzBuzz function"))).toBe(true);
    fireEvent.click(screen.getByTestId("pp-rail-tools"));
    // The ask box answers the question.
    const ask = screen.getByTestId("pp-ask") as HTMLInputElement;
    expect(document.activeElement).toBe(ask);
    fireEvent.change(ask, { target: { value: "yes please" } });
    fireEvent.keyDown(ask, { key: "Enter" });
    expect(ask.value).toBe("");
    await waitFor(() => expect(screen.getByTestId("pp-terminal").textContent).toContain("[exit 0]"), { timeout: 5000 });
    expect(screen.getByTestId("pp-chip-command").textContent).toBe("node fizzbuzz.js → exit 0");
    fireEvent.click(screen.getByTestId("pp-rail-tools"));
    expect(screen.queryByTestId("pp-pane")).toBeNull();
    fireEvent.click(screen.getByTestId("pp-chip-command"));
    expect(screen.getByTestId("pp-pane").getAttribute("data-pane")).toBe("tools");
    expect(screen.getByTestId("pp-terminal").textContent).toContain("$ node fizzbuzz.js");
    await waitFor(() => expect(screen.getByTestId("pp-status").textContent).toBe("1× · Idle"), { timeout: 5000 });
  });

  it("lists files, opens another read-only, and returns to the live file", async () => {
    const { backend } = setup(JSON.stringify({ pair: { speed: 0, muted: true, transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }), W, { "notes.md": "# Notes" });
    await openWithSwitcher("notes.md");
    await waitFor(() => expect(screen.getByTestId("pp-editor-text").textContent).toBe("# Notes"));
    expect(screen.getByTestId("pp-follow").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("pp-file-path").textContent).toBe("notes.md");
    expect(screen.queryByTestId("pp-tab")).toBeNull();
    // Opening the shown file again leaves it as it is (no reload, no flash).
    const reads = vi.spyOn(backend.pairPilot(), "readFile");
    await openWithSwitcher("notes.md");
    expect(reads).not.toHaveBeenCalled();
    expect(screen.getByTestId("pp-editor-text").textContent).toBe("# Notes");
    fireEvent.click(screen.getByTestId("pp-open-explorer"));
    expect(screen.getByTestId("explorer").textContent).toContain(`${W}/notes.md`);
    fireEvent.click(screen.getByTestId("pp-explorer-close"));
    expect(screen.queryByTestId("explorer")).toBeNull();
    fireEvent.click(screen.getByTestId("pp-follow"));
    expect(screen.getByTestId("pp-editor").getAttribute("data-path")).toBe("");
  });

  it("restores a pairing's transcript and controls from the config", async () => {
    const { changes } = setup(JSON.stringify({ pair: { sessionId: "fake-1", transcript: [{ id: 3, role: "navigator", text: "the codeword is PELICAN", ts: 1 }], muted: true, speed: 30 } }));
    expect(await screen.findByTestId("pp-tile")).toBeTruthy();
    fireEvent.click(screen.getByTestId("pp-rail-chat"));
    expect(screen.getByText("the codeword is PELICAN")).toBeTruthy();
    fireEvent.click(screen.getByTestId("pp-rail-settings"));
    expect(screen.getByTestId("pp-mute").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("pp-mute"));
    fireEvent.change(screen.getByTestId("pp-base-speed"), { target: { value: "60" } });
    fireEvent.change(screen.getByTestId("pp-rate"), { target: { value: "1.4" } });
    fireEvent.change(screen.getByTestId("pp-voice"), { target: { value: "Samantha" } });
    await waitFor(() => expect(readPairConfig(changes.slice(-1)[0])).toMatchObject({ muted: false, speed: 60, rate: 1.4, voice: "Samantha", pane: "settings", sessionId: "fake-1" }));
  });

  it("opens straight into a session switched in from a session tile, and says whether it is mid-turn (ADR 053)", async () => {
    const { pairActivity, SWITCH_NOTE } = await import("../../domain/session-switch");
    const { unmount } = setup(JSON.stringify({ pair: { sessionId: "S1", switchedIn: true, speed: 0, transcript: [{ id: 1, role: "system", text: SWITCH_NOTE, ts: 1 }] } }));
    expect(await screen.findByTestId("pp-tile")).toBeTruthy();
    expect(screen.queryByTestId("pp-start")).toBeNull();
    fireEvent.click(screen.getByTestId("pp-rail-chat"));
    expect(screen.getByText(SWITCH_NOTE)).toBeTruthy();
    expect(pairActivity.busy("t1")).toBe(false);
    const ask = screen.getByTestId("pp-ask") as HTMLInputElement;
    fireEvent.change(ask, { target: { value: "what was the codeword?" } });
    fireEvent.keyDown(ask, { key: "Enter" });
    expect(pairActivity.busy("t1")).toBe(true);
    unmount();
    expect(pairActivity.busy("t1")).toBe(false);
  });

  it("pauses on the first keystroke and resumes when the box is cleared", async () => {
    setup(JSON.stringify({ pair: { speed: 5 } }));
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    await waitFor(() => expect(screen.getByTestId("pp-status").textContent).toBe("1× · Typing"), { timeout: 5000 });
    const ask = screen.getByTestId("pp-ask");
    fireEvent.change(ask, { target: { value: "w" } });
    expect(screen.getByTestId("pp-status").textContent).toBe("Paused");
    fireEvent.change(ask, { target: { value: "" } });
    expect(screen.getByTestId("pp-status").textContent).not.toBe("Paused");
    expect(screen.queryByTestId("pp-pause")).toBeNull();
    expect(screen.queryByTestId("pp-stop")).toBeNull();
  });
});

describe("show_file (user-requested)", () => {
  it("the agent shows lines of a file: the editor opens it, outlines them and moves the camera there", async () => {
    setup(JSON.stringify({ pair: { speed: 0, muted: true, pauseMs: 0, narrateFirst: false } }));
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "show me the long file" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    await waitFor(() => expect(fakeMonaco.editor?.revealed ?? []).toContainEqual({ start: 100, end: 102 }), { timeout: 10_000 });
    expect(screen.getByTestId("pp-file-path").textContent).toBe("long.js");
    const outlined = [...fakeMonaco.editor!.collections.values()]
      .flat()
      .filter((d) => String(d.options?.className ?? "").includes("pp-target-outline"))
      .map((d) => d.range.startLineNumber);
    expect(outlined).toEqual([100, 101, 102]);
  });
});

describe("the workstream list's green dot (user-requested)", () => {
  it("is on mid-turn only while the player plays: pausing turns it off, playing turns it back on", async () => {
    setup(JSON.stringify({ pair: { speed: 1, muted: true, pauseMs: 0, narrateFirst: false } }));
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    await waitFor(() => expect(pairRunning.ids().has("t1")).toBe(true), { timeout: 5000 });
    fireEvent.click(screen.getByTestId("pp-play"));
    expect(screen.getByTestId("pp-status").textContent).toBe("Paused");
    await waitFor(() => expect(pairRunning.ids().has("t1")).toBe(false));
    fireEvent.click(screen.getByTestId("pp-play"));
    await waitFor(() => expect(pairRunning.ids().has("t1")).toBe(true));
  });
});

describe("PairPilotTile panes (ADR 052)", () => {
  it("opens one pane at a time, closes it on a second click, and restores it from the config", async () => {
    const transcript = [{ id: 1, role: "agent", text: "hi", ts: 1 }];
    const { changes } = setup(JSON.stringify({ pair: { transcript, pane: "chat" } }));
    expect((await screen.findByTestId("pp-pane")).getAttribute("data-pane")).toBe("chat");
    expect(screen.queryByTestId("pp-changes")).toBeNull();
    fireEvent.click(screen.getByTestId("pp-rail-tools"));
    expect(screen.getAllByTestId("pp-pane").map((p) => p.getAttribute("data-pane"))).toEqual(["tools"]);
    fireEvent.click(screen.getByTestId("pp-rail-tools"));
    expect(screen.queryByTestId("pp-pane")).toBeNull();
    await waitFor(() => expect(readPairConfig(changes.slice(-1)[0]).pane).toBeNull());
  });
});

describe("PairPilotTile player (ADR 054)", () => {
  it("Option+Space and ⏯ play and pause; Option+−/= and −/+ step the speed; Option+← and ↺ replay the edit; Option+L and the chip go live", async () => {
    setup(JSON.stringify({ pair: { speed: 8, muted: true, pauseMs: 0, narrateFirst: false } }));
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    await waitFor(() => expect(Number(screen.getByTestId("pp-editor").getAttribute("data-length"))).toBeGreaterThan(3), { timeout: 5000 });
    const ask = screen.getByTestId("pp-ask") as HTMLTextAreaElement;
    const status = () => screen.getByTestId("pp-status").textContent;
    // The start of this edit: it replays from its card (behind live, playing).
    fireEvent.keyDown(ask, { code: "ArrowLeft", key: "ArrowLeft", altKey: true });
    expect(screen.getByTestId("pp-behind").textContent).toMatch(/behind · Back to live$/);
    expect(status()).toBe("1× · Replaying");
    fireEvent.keyDown(ask, { code: "KeyL", key: "¬", altKey: true });
    expect(screen.queryByTestId("pp-behind")).toBeNull();
    expect(status()).toMatch(/^1× · /);
    fireEvent.keyDown(ask, { code: "Space", key: " ", altKey: true });
    expect(status()).toBe("Paused");
    fireEvent.click(screen.getByTestId("pp-play"));
    expect(status()).not.toBe("Paused");
    fireEvent.keyDown(ask, { code: "Equal", key: "≠", altKey: true });
    expect(screen.getByTestId("pp-speed-value").textContent).toBe("1.25×");
    fireEvent.click(screen.getByTestId("pp-slower"));
    fireEvent.keyDown(ask, { code: "Minus", key: "–", altKey: true });
    expect(screen.getByTestId("pp-speed-value").textContent).toBe("0.75×");
    fireEvent.click(screen.getByTestId("pp-faster"));
    expect(screen.getByTestId("pp-speed-value").textContent).toBe("1×");
    fireEvent.click(screen.getByTestId("pp-restart"));
    expect(screen.getByTestId("pp-behind")).toBeTruthy();
    // Past the last edit, the next edit is live.
    fireEvent.keyDown(ask, { code: "ArrowRight", key: "ArrowRight", altKey: true });
    expect(screen.queryByTestId("pp-behind")).toBeNull();
    fireEvent.click(screen.getByTestId("pp-restart"));
    fireEvent.click(screen.getByTestId("pp-behind"));
    expect(screen.queryByTestId("pp-behind")).toBeNull();
    // Reverse speeds are gone, and other Option keys are not the player's.
    fireEvent.keyDown(ask, { code: "ArrowLeft", key: "ArrowLeft", altKey: true, shiftKey: true });
    expect(screen.queryByTestId("pp-behind")).toBeNull();
    fireEvent.keyDown(ask, { code: "KeyK", key: "˚", altKey: true });
  });

  it("shows each edit's chapter card, and its edits in the Changes pane, open by default", async () => {
    setup(JSON.stringify({ pair: { speed: 0, pauseMs: 400 } }));
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    expect((await screen.findByTestId("pp-pane")).getAttribute("data-pane")).toBe("changes");
    await waitFor(() => expect(screen.getByTestId("pp-edit-card-head").textContent).toMatch(/^Edit 1 of 1 · fizzbuzz\.js · lines 1–12$/), { timeout: 5000 });
    await waitFor(() => expect(screen.getAllByTestId("pp-change").map((c) => c.textContent)).toEqual([expect.stringContaining("1. Create the fizzbuzz function")]), { timeout: 5000 });
    expect(screen.getByTestId("pp-change-file").textContent).toBe("fizzbuzz.js");
    await waitFor(() => expect(screen.getByTestId("pp-subtitle").getAttribute("data-role")).toBe("question"), { timeout: 5000 });
    expect(screen.queryByTestId("pp-edit-card")).toBeNull();
    // The marks: every line is new since the session started.
    expect(screen.getByTestId("pp-file-stat").textContent).toMatch(/^\+12 −0 ~0 since session start$/);
    fireEvent.click(screen.getAllByTestId("pp-change")[0]!);
    expect(screen.getByTestId("pp-behind")).toBeTruthy();
  });

  it("Cmd+P (Ctrl+P off macOS) opens the Files pane with its search focused (ADR 061); Esc clears, then back to the ask box", async () => {
    setup(JSON.stringify({ pair: { speed: 0, transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }), W, { "notes.md": "# Notes", "src/a.js": "a" });
    const ask = await screen.findByTestId("pp-ask");
    fireEvent.keyDown(ask, { code: "KeyP", key: "p", metaKey: true, ctrlKey: false });
    fireEvent.keyDown(ask, { code: "KeyP", key: "p", ctrlKey: true, metaKey: false });
    expect(screen.getByTestId("pp-pane").getAttribute("data-pane")).toBe("files");
    const input = (await screen.findByTestId("pp-files-search")) as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    await waitFor(() => expect(screen.getAllByTestId("pp-files-row").map((i) => i.getAttribute("data-path"))).toEqual(["src", "notes.md"]));
    expect(screen.queryByTestId("pp-switcher")).toBeNull();
    fireEvent.change(input, { target: { value: "a.js" } });
    expect(screen.getAllByTestId("pp-files-row").map((i) => i.getAttribute("data-path"))).toEqual(["src", "src/a.js"]);
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.value).toBe("");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(document.activeElement).toBe(ask);
    // The Files pane is the tile's own view state, saved with the tile.
    expect(screen.getByTestId("pp-rail-files").getAttribute("aria-pressed")).toBe("true");
  });

  it("opening a file from the Files pane shows it, turns Follow file off and marks it as the current file", async () => {
    setup(JSON.stringify({ pair: { speed: 0, pane: "files", transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }), W, { "notes.md": "# Notes", "src/lib/deep.js": "d" });
    fireEvent.click(await screen.findByText("src", { selector: '[data-testid="pp-files-row"] span' }));
    fireEvent.click(await screen.findByText("lib", { selector: '[data-testid="pp-files-row"] span' }));
    fireEvent.click(await screen.findByText("deep.js", { selector: '[data-testid="pp-files-row"] span' }));
    await waitFor(() => expect(screen.getByTestId("pp-editor").getAttribute("data-path")).toBe("src/lib/deep.js"));
    expect(screen.getByTestId("pp-follow").getAttribute("aria-pressed")).toBe("false");
    await waitFor(() => expect(screen.getAllByTestId("pp-files-row").filter((r) => r.getAttribute("data-current") === "true").map((r) => r.getAttribute("data-path"))).toEqual(["src/lib/deep.js", "src/lib/deep.js"]));
    expect(screen.getAllByTestId("pp-files-group").map((g) => g.textContent)).toEqual(["Recent", "All files"]);
  });

  it("speaks with the native voice when the backend has one (ADR 054), Premium voices first, keeping the chosen id", async () => {
    const backend = new MemoryBackend();
    const spoken: string[] = [];
    const listeners: Array<(e: { utterance: string; kind: "start" | "finish" | "cancel" }) => void> = [];
    backend.nativeSpeech = () => ({
      listVoices: async () => [
        { id: "ava", name: "Ava (Premium)", language: "en-US", quality: "premium" as const },
        { id: "sam", name: "Samantha", language: "en-US", quality: "default" as const },
      ],
      speak: async (req) => {
        spoken.push(`${req.voiceId}:${req.text}`);
        setTimeout(() => listeners.forEach((l) => l({ utterance: req.utterance, kind: "finish" })), 1);
      },
      stop: async () => {},
      pause: async () => {},
      resume: async () => {},
      onEvent: (cb) => {
        listeners.push(cb);
        return () => {};
      },
    });
    const changes: string[] = [];
    render(
      <BackendProvider backend={backend}>
        <PairPilotTile tileId="t1" workstreamDir={W} isFocused configJson={JSON.stringify({ pair: { speed: 0, voice: "Samantha", transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } })} onConfigChange={(c) => changes.push(c)} />
      </BackendProvider>,
    );
    fireEvent.click(await screen.findByTestId("pp-rail-settings"));
    await waitFor(() => expect([...screen.getByTestId("pp-voice").querySelectorAll("option")].map((o) => o.textContent)).toEqual(["Ava (Premium)", "Samantha"]));
    // v1 stored a name: it maps to that voice's id.
    expect((screen.getByTestId("pp-voice") as HTMLSelectElement).value).toBe("sam");
    expect(screen.getByTestId("pp-voice-engine").textContent).toBe("(macOS voices)");
    fireEvent.change(screen.getByTestId("pp-voice"), { target: { value: "ava" } });
    await waitFor(() => expect(readPairConfig(changes.slice(-1)[0]).voice).toBe("ava"));
    fireEvent.click(screen.getAllByTestId("pp-lab-play")[0]!);
    await waitFor(() => expect(spoken[0]).toMatch(/^ava:I'm adding a check/));
    fireEvent.click(screen.getByTestId("pp-lab-stop"));
    fireEvent.change(screen.getByTestId("pp-pause"), { target: { value: "2000" } });
    fireEvent.click(screen.getByTestId("pp-narrate-first"));
    await waitFor(() => expect(readPairConfig(changes.slice(-1)[0])).toMatchObject({ pauseMs: 2000, narrateFirst: false }));
  });
});

describe("PairPilotTile selections (ADR 052)", () => {
  it("a selection becomes a chip; ✕ drops one; sending takes them with the message", async () => {
    const { backend } = setup(JSON.stringify({ pair: { speed: 0 } }));
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    await waitFor(() => expect(screen.getByTestId("pp-subtitle").getAttribute("data-role")).toBe("question"), { timeout: 5000 });
    await waitFor(() => expect(fakeMonaco.editor?.model.getValue()).toBe(FAKE_FIZZBUZZ));
    const ed = fakeMonaco.editor!;
    act(() => ed.select(4, 1, 6, 1));
    await waitFor(() => expect(screen.getAllByTestId("pp-chip")).toHaveLength(1), { timeout: 2000 });
    act(() => ed.select(6, 5, 6, 9));
    await waitFor(() => expect(screen.getAllByTestId("pp-chip")).toHaveLength(2), { timeout: 2000 });
    expect(screen.getAllByTestId("pp-chip").map((c) => c.getAttribute("data-label"))).toEqual(["fizzbuzz.js:4–5", "fizzbuzz.js:6"]);
    expect(screen.getByTestId("pp-status").textContent).not.toBe("Paused");
    fireEvent.click(screen.getAllByTestId("pp-chip-remove")[1]!);
    expect(screen.getAllByTestId("pp-chip")).toHaveLength(1);
    const ask = screen.getByTestId("pp-ask");
    fireEvent.change(ask, { target: { value: "is this right?" } });
    fireEvent.keyDown(ask, { key: "Enter" });
    expect(screen.queryAllByTestId("pp-chip")).toHaveLength(0);
    const answer = (backend.pairPilot() as unknown as { log: Array<{ kind: string; name?: string; result?: string }> }).log;
    await waitFor(() => expect(answer.find((l) => l.kind === "tool_result" && l.name === "ask_navigator")?.result).toContain(`<<<SELECTION fizzbuzz.js:4–5\n${FAKE_FIZZBUZZ.split("\n").slice(3, 5).join("\n")}\nSELECTION>>>`), { timeout: 5000 });
  });
});

describe("PairPilotTile review round 1", () => {
  async function untilQuestion() {
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    await waitFor(() => expect(screen.getByTestId("pp-subtitle").getAttribute("data-role")).toBe("question"), { timeout: 5000 });
    await waitFor(() => expect(fakeMonaco.editor?.model.getValue()).toBe(FAKE_FIZZBUZZ));
  }

  it("#5 a selection made just before Enter goes with that message", async () => {
    const { backend } = setup(JSON.stringify({ pair: { speed: 0 } }));
    await untilQuestion();
    act(() => fakeMonaco.editor!.select(1, 1, 2, 1));
    const ask = screen.getByTestId("pp-ask");
    fireEvent.change(ask, { target: { value: "this?" } });
    fireEvent.keyDown(ask, { key: "Enter" });
    const log = (backend.pairPilot() as unknown as { log: Array<{ kind: string; name?: string; result?: string }> }).log;
    await waitFor(() => expect(log.find((l) => l.kind === "tool_result" && l.name === "ask_navigator")?.result).toContain("<<<SELECTION fizzbuzz.js:1\nfunction fizzbuzz(n) {\nSELECTION>>>"), { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 400));
    expect(screen.queryAllByTestId("pp-chip")).toHaveLength(0);
  });

  it("#4 rewound, a file is never shown as today's version in disguise", async () => {
    setup(JSON.stringify({ pair: { speed: 0 } }), W, { "notes.md": "# Notes" });
    await untilQuestion();
    await openWithSwitcher("notes.md");
    await waitFor(() => expect(screen.getByTestId("pp-editor-text").textContent).toBe("# Notes"));
    fireEvent.click(screen.getAllByTestId("pp-tl-marker")[0]!);
    fireEvent.keyDown(screen.getByTestId("pp-ask"), { code: "Space", key: " ", altKey: true });
    expect(screen.getByTestId("pp-behind")).toBeTruthy();
    // No history for notes.md: today's version, said so, and a chip says "now".
    expect(screen.getByTestId("pp-history-note").textContent).toMatch(/No earlier version of notes\.md is known/);
    await waitFor(() => expect(fakeMonaco.editor?.model.getValue()).toBe("# Notes"));
    act(() => fakeMonaco.editor!.select(1, 1, 1, 4));
    await waitFor(() => expect(screen.getAllByTestId("pp-chip").map((c) => c.getAttribute("data-label"))).toEqual(["notes.md:1 (now)"]), { timeout: 2000 });
    // fizzbuzz.js did not exist yet at the start.
    await openWithSwitcher("fizzbuzz.js");
    expect(screen.getByTestId("pp-history-note").textContent).toMatch(/fizzbuzz\.js did not exist at this moment/);
    expect(screen.getByTestId("pp-editor-text").textContent).toBe("");
  });
});

describe("PairPilotTile review round 2", () => {
  it("#5 a slow read of an earlier tab never lands under a later one", async () => {
    const { backend } = setup(JSON.stringify({ pair: { speed: 0, transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }), W, { "a.md": "AAA", "b.md": "BBB" });
    const port = backend.pairPilot();
    const read = port.readFile.bind(port);
    const gates: Record<string, () => void> = {};
    vi.spyOn(port, "readFile").mockImplementation((root, path) => new Promise((r) => (gates[path.split("/").pop()!] = () => r(read(root, path)))));
    await openWithSwitcher("a.md");
    await openWithSwitcher("b.md");
    await act(async () => gates["b.md"]!());
    await act(async () => gates["a.md"]!());
    expect(screen.getByTestId("pp-editor").getAttribute("data-path")).toBe("b.md");
    expect(screen.getByTestId("pp-editor-text").textContent).toBe("BBB");
  });
});

describe("PairPilotTile review round 3", () => {
  it("#5 a pinned tab shows the file as the agent left it, not a stale earlier read", async () => {
    const { backend } = setup(JSON.stringify({ pair: { speed: 0, transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }), W, { "notes.md": "# Notes" });
    const handlers = (backend.pairPilot() as unknown as { handlers: Map<string, { onToolCall(c: unknown): Promise<string> }> }).handlers;
    await openWithSwitcher("notes.md");
    await waitFor(() => expect(screen.getByTestId("pp-editor-text").textContent).toBe("# Notes"));
    // The agent rewrites notes.md, then moves on to another file.
    await act(async () => {
      await handlers.get("t1")!.onToolCall({ callId: "1", name: "type_code", args: { path: "notes.md", code: "# New", explanation: "" } });
      await handlers.get("t1")!.onToolCall({ callId: "2", name: "type_code", args: { path: "other.md", code: "o", explanation: "" } });
    });
    expect(await backend.readFile(`${W}/notes.md`)).toBe("# New");
    await waitFor(() => expect(screen.getByTestId("pp-editor").getAttribute("data-path")).toBe("notes.md"));
    await waitFor(() => expect(screen.getByTestId("pp-editor-text").textContent).toBe("# New"));
  });
});

describe("pair config helpers", () => {
  it("reads and writes the pair part, keeping other keys", () => {
    expect(readPairConfig("not json")).toEqual({});
    expect(readPairConfig('{"pair":null}')).toEqual({});
    expect(writePairConfig('{"icon":"pair"}', { model: "m" })).toBe('{"icon":"pair","pair":{"model":"m"}}');
    expect(writePairConfig("bad", { model: "m" })).toBe('{"pair":{"model":"m"}}');
  });
});

describe("the voice lab never holds the driver (review addendum a)", () => {
  it("samples play on their own channel; a second sample replaces the first; a blank one strands nothing", async () => {
    const backend = new MemoryBackend();
    const sent: string[] = [];
    const listeners: Array<(e: { utterance: string; kind: "start" | "finish" | "cancel" }) => void> = [];
    backend.nativeSpeech = () => ({
      listVoices: async () => [
        { id: "ava", name: "Ava (Premium)", language: "en-US", quality: "premium" as const },
        { id: "zoe", name: "Zoe (Enhanced)", language: "en-US", quality: "enhanced" as const },
      ],
      // The engine never finishes: only a cancel (or the watchdog) ends a sample.
      speak: async (req) => void sent.push(`${req.voiceId}:${req.text}`),
      stop: async (ids) => {
        for (const id of ids ?? []) listeners.forEach((l) => l({ utterance: id, kind: "cancel" }));
      },
      pause: async () => {},
      resume: async () => {},
      onEvent: (cb) => {
        listeners.push(cb);
        return () => {};
      },
    });
    render(
      <BackendProvider backend={backend}>
        <PairPilotTile tileId="t1" workstreamDir={W} isFocused configJson={JSON.stringify({ pair: { speed: 0, transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } })} />
      </BackendProvider>,
    );
    fireEvent.click(await screen.findByTestId("pp-rail-settings"));
    await waitFor(() => expect(screen.getAllByTestId("pp-lab-play")).toHaveLength(2));
    const playing = () => screen.getAllByTestId("pp-lab-voice").map((v) => v.querySelector("[data-testid=pp-lab-play]")!.getAttribute("style")?.includes("rgb(137, 180, 250)"));
    fireEvent.click(screen.getAllByTestId("pp-lab-play")[0]!);
    await waitFor(() => expect(sent).toHaveLength(1));
    fireEvent.click(screen.getAllByTestId("pp-lab-play")[1]!);
    await waitFor(() => expect(sent).toHaveLength(2));
    // The first sample's cancel did not end the second.
    await new Promise((r) => setTimeout(r, 50));
    expect(playing()).toEqual([false, true]);
    // The driver was never paused by the lab.
    expect(screen.getByTestId("pp-status").textContent).not.toBe("Paused");
    // A blank sample ends at once.
    fireEvent.click(screen.getByTestId("pp-lab-stop"));
    fireEvent.change(screen.getByTestId("pp-lab-text"), { target: { value: "   " } });
    fireEvent.click(screen.getAllByTestId("pp-lab-play")[0]!);
    await waitFor(() => expect(playing()).toEqual([false, false]));
    expect(sent).toHaveLength(2);
  });
});

describe("change marks while the agent types (live marks)", () => {
  it("added and modified lines are marked before the edit saves, with the typed line pulsing", async () => {
    const old = "function f() {\n  return 1;\n}\n";
    const { backend } = setup(JSON.stringify({ pair: { speed: 12, pauseMs: 0, narrateFirst: false, transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }), W, { "f.js": old });
    const handlers = (backend.pairPilot() as unknown as { handlers: Map<string, { onToolCall(c: unknown): Promise<string> }> }).handlers;
    await screen.findByTestId("pp-tile");
    await waitFor(() => expect(handlers.get("t1")).toBeDefined());
    fakeMonaco.editor = null;
    const allMarks = () => [...(fakeMonaco.editor?.collections.values() ?? [])].flat().map((d) => String(d.options?.linesDecorationsClassName ?? ""));
    // The agent edits slowly: line 2 changes in place, line 4 is new.
    let done = false;
    // Not inside act(): its frames must render while it types.
    void handlers.get("t1")!.onToolCall({ callId: "1", name: "replace_code", args: { path: "f.js", find: "  return 1;\n}\n", replace: "  return 1 + 2 + 3;\n}\nexport default fff;\n", explanation: "" } }).then(() => (done = true));
    // Bottom-up: the new line 4 is typed first, then line 2 changes; each is marked while it is typed.
    const seenBeforeSave = new Set<string>();
    const watch = setInterval(() => {
      if (!done) for (const m of allMarks()) seenBeforeSave.add(m);
    }, 20);
    await waitFor(() => expect(done).toBe(true), { timeout: 15000 });
    clearInterval(watch);
    expect([...seenBeforeSave]).toEqual(expect.arrayContaining(["pp-mark pp-mark-added", "pp-mark pp-mark-modified", "pp-mark pp-mark-typing"]));
    expect(await backend.readFile(`${W}/f.js`)).not.toBe(old);
    await waitFor(() => expect(allMarks()).not.toContain("pp-mark pp-mark-typing"));
  }, 25_000);
});

describe("Follow file and Follow scroll", () => {
  async function untilQuestionWith(config: Record<string, unknown> = {}) {
    const utils = setup(JSON.stringify({ pair: { speed: 0, ...config } }));
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    await waitFor(() => expect(screen.getByTestId("pp-subtitle").getAttribute("data-role")).toBe("question"), { timeout: 5000 });
    await waitFor(() => expect(fakeMonaco.editor?.model.getValue()).toBe(FAKE_FIZZBUZZ));
    return utils;
  }
  const moves = () => fakeMonaco.editor!.revealed.length;

  it("while paused, seeks (↺, Option+←/→, Changes) never move the editor", async () => {
    await untilQuestionWith();
    const ask = screen.getByTestId("pp-ask");
    fireEvent.keyDown(ask, { code: "Space", key: " ", altKey: true });
    expect(screen.getByTestId("pp-status").textContent).toBe("Paused");
    fakeMonaco.editor!.scrollTop = 777;
    const before = moves();
    fireEvent.keyDown(ask, { code: "ArrowLeft", key: "ArrowLeft", altKey: true });
    expect(screen.getByTestId("pp-behind")).toBeTruthy();
    fireEvent.keyDown(ask, { code: "ArrowRight", key: "ArrowRight", altKey: true });
    fireEvent.keyDown(ask, { code: "ArrowLeft", key: "ArrowLeft", altKey: true });
    fireEvent.click(screen.getByTestId("pp-restart"));
    fireEvent.click(screen.getAllByTestId("pp-change")[0]!);
    expect(screen.getByTestId("pp-status").textContent).toBe("Paused");
    await new Promise((r) => setTimeout(r, 300));
    expect(moves()).toBe(before);
    expect(fakeMonaco.editor!.scrollTop).toBe(777);
  });

  it("scrolling by hand while playing keeps Follow scroll on; only the toggle turns it off, and on again jumps to the agent; both are kept", async () => {
    const { changes } = await untilQuestionWith();
    expect(screen.getByTestId("pp-follow-scroll").getAttribute("aria-pressed")).toBe("true");
    fireEvent.wheel(screen.getByTestId("pp-editor"), { deltaY: 200 });
    expect(screen.getByTestId("pp-follow-scroll").getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByTestId("pp-follow-scroll"));
    expect(screen.getByTestId("pp-follow-scroll").getAttribute("aria-pressed")).toBe("false");
    await waitFor(() => expect(readPairConfig(changes.slice(-1)[0])).toMatchObject({ followScroll: false }));
    const before = moves();
    fireEvent.click(screen.getByTestId("pp-follow-scroll"));
    expect(screen.getByTestId("pp-follow-scroll").getAttribute("aria-pressed")).toBe("true");
    expect(moves()).toBeGreaterThan(before);
    await waitFor(() => expect(readPairConfig(changes.slice(-1)[0])).toMatchObject({ followScroll: true, followFile: true }));
  });

  it("with Follow scroll off, the agent's typing never scrolls the editor", async () => {
    setup(JSON.stringify({ pair: { speed: 8, followScroll: false } }));
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    await waitFor(() => expect(Number(screen.getByTestId("pp-editor").getAttribute("data-length"))).toBeGreaterThan(20), { timeout: 8000 });
    expect(fakeMonaco.editor!.revealed).toEqual([]);
  });

  it("scrolling while paused does not turn Follow scroll off", async () => {
    await untilQuestionWith();
    fireEvent.keyDown(screen.getByTestId("pp-ask"), { code: "Space", key: " ", altKey: true });
    fireEvent.wheel(screen.getByTestId("pp-editor"), { deltaY: 200 });
    expect(screen.getByTestId("pp-follow-scroll").getAttribute("aria-pressed")).toBe("true");
  });
});

describe("take the wheel (ADR 055)", () => {
  it("selecting code while driving makes no chip (the selection is for editing)", async () => {
    setup(JSON.stringify({ pair: { transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }), W, { "f.js": "one\ntwo\nthree\n" });
    const tile = await screen.findByTestId("pp-tile");
    fireEvent.keyDown(tile, { code: "KeyH", altKey: true });
    await waitFor(() => expect(screen.getByTestId("pp-driving-banner")).toBeTruthy());
    await openWithSwitcher("f.js");
    await waitFor(() => expect(screen.getByTestId("pp-editor").getAttribute("data-editable")).toBe("true"));
    act(() => fakeMonaco.editor!.select(1, 1, 3, 1));
    await new Promise((r) => setTimeout(r, 800));
    expect(screen.queryAllByTestId("pp-chip")).toHaveLength(0);
  }, 15_000);

  it("Option+H takes it; you edit a file (saved), the player is off; ⌘+Enter hands back with the note and the agent acknowledges", async () => {
    const { backend } = setup(JSON.stringify({ pair: { transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }), W, { "f.js": "one\ntwo\n" });
    const tile = await screen.findByTestId("pp-tile");
    expect(screen.getByTestId("pp-take-wheel")).toBeTruthy();
    fireEvent.keyDown(tile, { code: "KeyH", altKey: true });
    await waitFor(() => expect(screen.getByTestId("pp-driving-banner").textContent).toContain("You're driving — the agent is waiting. Hand back when done."));
    expect(screen.getByTestId("pp-editor-area").getAttribute("data-driving")).toBe("true");
    expect(screen.getByTestId("pp-player").getAttribute("data-disabled")).toBe("true");
    expect(screen.getByTestId("pp-status").textContent).toBe("You're driving");
    expect(screen.queryByTestId("pp-subtitles")).toBeNull();
    // Player keys are the editor's now (word jumps), not the player's.
    const live = fireEvent.keyDown(tile, { code: "Space", altKey: true });
    expect(live).toBe(true);
    await openWithSwitcher("f.js");
    await waitFor(() => expect(screen.getByTestId("pp-editor").getAttribute("data-editable")).toBe("true"));
    fakeMonaco.editor!.type("one\nTWO\n");
    await waitFor(async () => expect(await backend.readFile(`${W}/f.js`)).toBe("one\nTWO\n"), { timeout: 3000 });
    await waitFor(() => expect(screen.getByTestId("pp-save-state").textContent).toBe("Saved"));
    const ask = screen.getByTestId("pp-ask") as HTMLTextAreaElement;
    expect(ask.placeholder).toBe("Note for the agent (sent when you hand back)…");
    fireEvent.change(ask, { target: { value: "made two loud" } });
    fireEvent.keyDown(ask, { key: "Enter", metaKey: true });
    await waitFor(() => expect(screen.queryByTestId("pp-driving-banner")).toBeNull());
    expect(ask.value).toBe("");
    fireEvent.click(screen.getByTestId("pp-rail-chat"));
    await waitFor(() => expect(screen.getAllByTestId("pp-entry").some((e) => e.textContent?.includes("Thanks for driving. I see you changed f.js. You said: made two loud."))).toBe(true), { timeout: 5000 });
    expect(screen.getByTestId("pp-take-wheel")).toBeTruthy();
  }, 20_000);

  it("creates a file from the Files pane's search while driving", async () => {
    const { backend } = setup(JSON.stringify({ pair: { transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }));
    fireEvent.click(await screen.findByTestId("pp-take-wheel"));
    await screen.findByTestId("pp-driving-banner");
    fireEvent.click(screen.getByTestId("pp-open-files"));
    fireEvent.change(screen.getByTestId("pp-files-search"), { target: { value: "notes/todo.md" } });
    fireEvent.click(screen.getByText("Create notes/todo.md"));
    await waitFor(() => expect(screen.getByTestId("pp-editor").getAttribute("data-path")).toBe("notes/todo.md"));
    expect(await backend.readFile(`${W}/notes/todo.md`)).toBe("");
    await waitFor(() => expect(screen.getByTestId("pp-editor").getAttribute("data-editable")).toBe("true"));
    fireEvent.click(screen.getByTestId("pp-hand-back"));
    await waitFor(() => expect(screen.queryByTestId("pp-driving-banner")).toBeNull());
  });
});

describe("take the wheel: review fixes (ADR 055)", () => {
  it("#3/#4 a conflict keeps your draft and the note: the banner offers Keep mine / Use disk's, and the hand back waits", async () => {
    const { backend } = setup(JSON.stringify({ pair: { transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }), W, { "f.js": "one\n" });
    fireEvent.click(await screen.findByTestId("pp-take-wheel"));
    await screen.findByTestId("pp-driving-banner");
    await openWithSwitcher("f.js");
    await waitFor(() => expect(screen.getByTestId("pp-editor").getAttribute("data-editable")).toBe("true"));
    // Someone else changes the file on disk while you edit it.
    await backend.pairPilot().commitFile(W, `${W}/f.js`, "external\n", (await backend.pairPilot().readFile(W, `${W}/f.js`))!.hash, "ext");
    fakeMonaco.editor!.type("mine\n");
    const ask = screen.getByTestId("pp-ask") as HTMLTextAreaElement;
    fireEvent.change(ask, { target: { value: "my note" } });
    await waitFor(() => expect(screen.getByTestId("pp-drive-error").textContent).toMatch(/f\.js changed on disk/), { timeout: 3000 });
    fireEvent.keyDown(ask, { key: "Enter", metaKey: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.getByTestId("pp-driving-banner")).toBeTruthy();
    expect(ask.value).toBe("my note");
    expect(await backend.readFile(`${W}/f.js`)).toBe("external\n");
    fireEvent.click(screen.getByTestId("pp-drive-keep-mine"));
    await waitFor(async () => expect(await backend.readFile(`${W}/f.js`)).toBe("mine\n"));
    await waitFor(() => expect(screen.queryByTestId("pp-drive-keep-mine")).toBeNull());
    fireEvent.click(screen.getByTestId("pp-hand-back"));
    await waitFor(() => expect(screen.queryByTestId("pp-driving-banner")).toBeNull());
    expect(ask.value).toBe("");
  }, 15_000);
});

describe("Pair Pilot settings are global (user-requested)", () => {
  const started = { transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] };
  beforeEach(() => _resetAppSettingsCacheForTests());

  function two() {
    const backend = new MemoryBackend();
    const tile = (id: string, config: Record<string, unknown>) => (
      <div data-testid={`wrap-${id}`}>
        <PairPilotTile tileId={id} workstreamDir={W} isFocused={false} configJson={JSON.stringify({ pair: config })} onConfigChange={() => {}} />
      </div>
    );
    return { backend, tile };
  }

  it("a setting changed in one tile is used by the others, live, and by a new tile", async () => {
    const { backend, tile } = two();
    const { rerender } = render(
      <BackendProvider backend={backend}>
        {tile("a", started)}
        {tile("b", started)}
      </BackendProvider>,
    );
    const within = (id: string) => screen.getByTestId(`wrap-${id}`);
    await waitFor(() => expect(within("a").querySelector('[data-testid="pp-tile"]')).not.toBeNull());
    fireEvent.click(within("a").querySelector('[data-testid="pp-rail-settings"]')!);
    fireEvent.click(within("a").querySelector('[data-testid="pp-mute"]')!);
    expect(getPairDefaults()).toMatchObject({ muted: true });
    fireEvent.change(within("a").querySelector('[data-testid="pp-caption-size"]')!, { target: { value: "21" } });
    expect(getPairDefaults()).toMatchObject({ captionSize: 21 });
    // Tile b follows at once (its Settings pane opened by hand: the pane is each tile's own).
    fireEvent.click(within("b").querySelector('[data-testid="pp-rail-settings"]')!);
    await waitFor(() => expect(within("b").querySelector('[data-testid="pp-mute"]')?.getAttribute("aria-pressed")).toBe("true"));
    expect(within("b").querySelector('[data-testid="pp-caption-size-value"]')?.textContent).toBe("21");
    // A new tile starts with them.
    rerender(
      <BackendProvider backend={backend}>
        {tile("a", started)}
        {tile("b", started)}
        {tile("c", started)}
      </BackendProvider>,
    );
    fireEvent.click(within("c").querySelector('[data-testid="pp-rail-settings"]')!);
    await waitFor(() => expect(within("c").querySelector('[data-testid="pp-mute"]')?.getAttribute("aria-pressed")).toBe("true"));
  });

  it("Follow file, Follow scroll, the open pane and the marks stay each tile's own: never another tile's, never stored", async () => {
    const { backend, tile } = two();
    render(
      <BackendProvider backend={backend}>
        {tile("a", started)}
        {tile("b", started)}
      </BackendProvider>,
    );
    const within = (id: string) => screen.getByTestId(`wrap-${id}`);
    const q = (id: string, testId: string) => within(id).querySelector(`[data-testid="${testId}"]`)!;
    await waitFor(() => expect(within("b").querySelector('[data-testid="pp-tile"]')).not.toBeNull());
    // The global record already holds the Settings tab's values (as after any change there).
    setPairDefaults({ model: "claude-opus-5.5", voice: "Samantha", rate: 1, muted: false, speed: 18, pauseMs: 1200, changePauseMs: 800, commandTimeoutMs: 120_000, narrateFirst: true, captionSize: 15 });
    await new Promise((r) => setTimeout(r, 20));
    const stored = () => JSON.stringify(getPairDefaults());
    const before = stored();
    fireEvent.click(q("a", "pp-follow"));
    fireEvent.click(q("a", "pp-follow-scroll"));
    fireEvent.click(q("a", "pp-rail-chat"));
    fireEvent.click(q("a", "pp-marks-off"));
    await new Promise((r) => setTimeout(r, 50));
    expect(q("a", "pp-follow").getAttribute("aria-pressed")).toBe("false");
    expect(q("b", "pp-follow").getAttribute("aria-pressed")).toBe("true");
    expect(q("b", "pp-follow-scroll").getAttribute("aria-pressed")).toBe("true");
    expect(q("b", "pp-marks-marks").getAttribute("aria-pressed")).toBe("true");
    expect(within("b").querySelector('[data-testid="pp-pane"]')?.getAttribute("data-pane")).toBe("changes");
    expect(within("a").querySelector('[data-testid="pp-pane"]')?.getAttribute("data-pane")).toBe("chat");
    expect(stored()).toBe(before);
    for (const key of ["followFile", "followScroll", "pane", "marks", "baseline", "playSpeed"]) expect(getPairDefaults() ?? {}).not.toHaveProperty(key);
  });

  it("with no global settings yet, they are seeded from the tile's own saved ones", async () => {
    setup(JSON.stringify({ pair: { ...started, speed: 41, narrateFirst: false, marks: "off", voice: "Daniel" } }));
    await screen.findByTestId("pp-tile");
    await waitFor(() => expect(getPairDefaults()).toMatchObject({ speed: 41, narrateFirst: false, voice: "Daniel" }));
    expect(getPairDefaults()).not.toHaveProperty("marks");
  });
});

describe("keyboard shortcuts (every main-view action has a key)", () => {
  async function started() {
    const utils = setup(JSON.stringify({ pair: { speed: 0 } }));
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    await waitFor(() => expect(screen.getByTestId("pp-subtitle").getAttribute("data-role")).toBe("question"), { timeout: 5000 });
    await waitFor(() => expect(fakeMonaco.editor?.model.getValue()).toBe(FAKE_FIZZBUZZ));
    return utils;
  }
  // The player keys and the Settings/Shortcuts panes are Option+key; the rest Shift+Option+letter.
  const key = (code: string) => fireEvent.keyDown(screen.getByTestId("pp-ask"), { code, altKey: true, shiftKey: /^Key/.test(code) });
  const pane = () => screen.queryByTestId("pp-pane")?.getAttribute("data-pane") ?? null;

  it("drives the header, panes, voice, focus and chips by keyboard alone", async () => {
    await started();
    key("KeyF");
    expect(screen.getByTestId("pp-follow").getAttribute("aria-pressed")).toBe("false");
    key("KeyS");
    expect(screen.getByTestId("pp-follow-scroll").getAttribute("aria-pressed")).toBe("false");
    const marksOn = () => ["marks", "inline", "off"].find((m) => screen.queryByTestId(`pp-marks-${m}`)?.getAttribute("aria-pressed") === "true");
    const before = marksOn();
    key("KeyM");
    expect(marksOn()).not.toBe(before);
    const baseline = (screen.getByTestId("pp-baseline") as HTMLSelectElement).value;
    key("KeyB");
    expect((screen.getByTestId("pp-baseline") as HTMLSelectElement).value).not.toBe(baseline);
    // Panes toggle: open, the same key closes.
    key("KeyT");
    expect(pane()).toBe("chat");
    key("KeyR");
    expect(pane()).toBe("tools");
    key("KeyR");
    expect(pane()).toBeNull();
    key("KeyD");
    expect(pane()).toBe("changes");
    key("Comma");
    expect(pane()).toBe("settings");
    key("KeyV");
    expect(screen.getByTestId("pp-mute").getAttribute("aria-pressed")).toBe("true");
    key("Slash");
    expect(pane()).toBe("shortcuts");
    // Focus the editor, then the ask box.
    const focused = fakeMonaco.editor!.focused;
    key("KeyW");
    expect(fakeMonaco.editor!.focused).toBe(focused + 1);
    key("KeyA");
    expect(document.activeElement).toBe(screen.getByTestId("pp-ask"));
    // A chip, then Option+K drops it.
    act(() => fakeMonaco.editor!.select(2, 1, 3, 1));
    await waitFor(() => expect(screen.getAllByTestId("pp-chip")).toHaveLength(1), { timeout: 2000 });
    key("KeyK");
    expect(screen.queryAllByTestId("pp-chip")).toHaveLength(0);
    // Open in Repo Explorer.
    key("KeyO");
    expect(screen.getByTestId("pp-explorer-overlay")).toBeTruthy();
  }, 20_000);

  it("a key rebound in the Shortcuts pane works at once, is saved globally, and the old key does nothing", async () => {
    await started();
    key("Slash");
    const row = screen.getByTestId("pp-shortcut-followFile");
    const change = row.querySelector('[data-testid="pp-shortcut-change"]') as HTMLButtonElement;
    fireEvent.click(change);
    fireEvent.keyDown(change, { code: "KeyJ", altKey: true });
    // jsdom isn't a Mac: the label is Alt+J there, ⌥J on macOS.
    expect(row.querySelector('[data-testid="pp-shortcut-key"]')!.textContent).toMatch(/^(⌥J|Alt\+J)$/);
    expect(getPairDefaults()?.shortcuts).toEqual({ followFile: { code: "KeyJ", alt: true } });
    key("KeyF");
    expect(screen.getByTestId("pp-follow").getAttribute("aria-pressed")).toBe("true");
    fireEvent.keyDown(screen.getByTestId("pp-ask"), { code: "KeyJ", altKey: true });
    expect(screen.getByTestId("pp-follow").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("pp-follow").getAttribute("title")).toMatch(/\((⌥J|Alt\+J)\)$/);
  }, 20_000);
});

describe("recent files and find (user-requested)", () => {
  async function started() {
    const utils = setup(JSON.stringify({ pair: { speed: 0 } }), W, { "notes.md": "n\n", "z.js": "z\n" });
    fireEvent.change(await screen.findByTestId("pp-task"), { target: { value: "Build FizzBuzz" } });
    fireEvent.click(screen.getByTestId("pp-start"));
    await waitFor(() => expect(screen.getByTestId("pp-subtitle").getAttribute("data-role")).toBe("question"), { timeout: 5000 });
    return utils;
  }

  it("the Files pane lists first the files the agent worked on and the ones I opened, newest first", async () => {
    await started();
    await openWithSwitcher("notes.md");
    fireEvent.click(await screen.findByTestId("pp-open-files"));
    const groups = screen.getAllByTestId("pp-files-group").map((g) => g.textContent);
    expect(groups).toEqual(["Recent", "All files"]);
    const items = screen.getAllByTestId("pp-files-row").filter((b) => b.getAttribute("data-recent") === "true").map((b) => b.getAttribute("data-path"));
    expect(items).toEqual(["notes.md", "fizzbuzz.js"]);
  });

  it("Cmd/Ctrl+F opens the editor's find bar; Esc in the editor gives the ask box its focus back", async () => {
    await started();
    const ask = screen.getByTestId("pp-ask");
    fireEvent.keyDown(ask, { code: "KeyF", metaKey: true });
    fireEvent.keyDown(ask, { code: "KeyF", ctrlKey: true });
    expect(fakeMonaco.editor!.actionsRun).toContain("actions.find");
    fireEvent.keyDown(screen.getByTestId("pp-editor"), { key: "Escape", code: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(ask));
  });
});

describe("PairPilotTile: design boards (ADR 062)", () => {
  const started = JSON.stringify({ pair: { speed: 0, sessionId: "S1", transcript: [{ id: 1, role: "system", text: "Hi", ts: 1 }] } });
  beforeEach(() => localStorage.removeItem("ws-memory-pair-boards"));

  async function newBoard(name: string, type: "notes" | "sketch") {
    if (!screen.queryByTestId("pp-boards")) fireEvent.click(await screen.findByTestId("pp-rail-boards"));
    fireEvent.click(screen.getByTestId("pp-board-new"));
    fireEvent.click(screen.getByTestId(`pp-board-type-${type}`));
    fireEvent.change(screen.getByTestId("pp-board-name"), { target: { value: name } });
    await act(async () => {
      fireEvent.submit(screen.getByTestId("pp-board-form"));
    });
    await waitFor(() => expect(screen.getByTestId("pp-file-path").textContent).toBe(`board:${name}`));
  }

  it("a new Notes board opens as Markdown with its live preview and bar; I edit it (the agent idle) and it is saved in the board store, not the workspace", async () => {
    const { backend } = setup(started);
    await newBoard("plan", "notes");
    expect(screen.getByTestId("pp-board-type").textContent).toBe("Notes board");
    expect(screen.getByTestId("pp-board-preview")).toBeTruthy();
    expect(screen.getByTestId("monaco").getAttribute("data-language")).toBe("markdown");
    await waitFor(() => expect(screen.getByTestId("pp-editor").getAttribute("data-editable")).toBe("true"));
    act(() => fakeMonaco.editor!.type("# Plan\n- login\n"));
    await waitFor(async () => expect((await backend.pairBoards().getBoard(W, "plan"))?.content).toBe("# Plan\n- login\n"), { timeout: 3000 });
    expect((await backend.pairPilot().listFiles(W)).some((k) => k.includes("plan"))).toBe(false);
    // Boards are listed in the Boards pane, not in Files.
    fireEvent.click(screen.getByTestId("pp-rail-files"));
    expect(screen.queryByText("board:plan", { selector: '[data-testid="pp-files-row"] span' })).toBeNull();
  });

  it("a Sketch board shows its canvas (loaded lazily) instead of the editor; rename and delete come from the pane", async () => {
    setup(started);
    await newBoard("login", "sketch");
    expect(screen.getByTestId("pp-board-type").textContent).toBe("Sketch board");
    expect(screen.getByTestId("pp-sketch").getAttribute("data-path")).toBe("board:login");
    expect(screen.queryByTestId("pp-editor")).toBeNull();
    fireEvent.click(screen.getByTestId("pp-board-rename"));
    fireEvent.change(screen.getByTestId("pp-board-rename-input"), { target: { value: "signin" } });
    await act(async () => {
      fireEvent.keyDown(screen.getByTestId("pp-board-rename-input"), { key: "Enter" });
    });
    await waitFor(() => expect(screen.getByTestId("pp-file-path").textContent).toBe("board:signin"));
    fireEvent.click(screen.getByTestId("pp-board-delete"));
    await act(async () => {
      fireEvent.click(screen.getByTestId("pp-board-delete-confirm"));
    });
    await waitFor(() => expect(screen.getByTestId("pp-boards-empty")).toBeTruthy());
    expect(screen.queryByTestId("pp-sketch")).toBeNull();
  });
});
