import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BackendProvider } from "../../backend/context";
import { MemoryBackend } from "../../backend/memory-backend";
import PairPilotTile, { readPairConfig, writePairConfig } from "../PairPilotTile";
import { FAKE_FIZZBUZZ } from "../../domain/pair-pilot/fake-agent";

vi.mock("@monaco-editor/react", () => ({
  default: ({ defaultValue }: { defaultValue: string }) => <div data-testid="monaco">{defaultValue}</div>,
}));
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

beforeEach(() => {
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
    setup(JSON.stringify({ pair: { speed: 0, muted: true, transcript: [{ id: 1, role: "agent", text: "hi", ts: 1 }] } }), W, { "notes.md": "# Notes" });
    fireEvent.click(await screen.findByTestId("pp-tabs-menu"));
    fireEvent.click(await screen.findByText("notes.md"));
    await waitFor(() => expect(screen.getByTestId("pp-editor-text").textContent).toBe("# Notes"));
    expect(screen.getByTestId("pp-follow").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getAllByTestId("pp-tab").map((t) => t.getAttribute("data-path"))).toEqual(["notes.md"]);
    fireEvent.click(screen.getByTestId("pp-tabs-menu"));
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

describe("PairPilotTile panes (ADR 052)", () => {
  it("opens one pane at a time, closes it on a second click, and restores it from the config", async () => {
    const transcript = [{ id: 1, role: "agent", text: "hi", ts: 1 }];
    const { changes } = setup(JSON.stringify({ pair: { transcript, pane: "chat" } }));
    expect((await screen.findByTestId("pp-pane")).getAttribute("data-pane")).toBe("chat");
    fireEvent.click(screen.getByTestId("pp-rail-tools"));
    expect(screen.getAllByTestId("pp-pane").map((p) => p.getAttribute("data-pane"))).toEqual(["tools"]);
    fireEvent.click(screen.getByTestId("pp-rail-tools"));
    expect(screen.queryByTestId("pp-pane")).toBeNull();
    await waitFor(() => expect(readPairConfig(changes.slice(-1)[0]).pane).toBeNull());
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
