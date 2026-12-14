import { beforeEach, describe, expect, it, vi } from "vitest";
import { TauriNativeSpeech, isMacPlatform } from "../tauri-native-speech";

const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));
const listeners = new Map<string, Set<(e: { payload: unknown }) => void>>();
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (name: string, fn: (e: { payload: unknown }) => void) => {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)!.add(fn);
    return () => listeners.get(name)!.delete(fn);
  },
}));
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe("TauriNativeSpeech (ADR 054)", () => {
  beforeEach(() => {
    invoke.mockReset();
    invoke.mockResolvedValue(undefined);
    listeners.clear();
  });

  it("maps the voice list, speak, stop, pause and resume to the speech_* commands", async () => {
    const port = new TauriNativeSpeech();
    invoke.mockResolvedValueOnce([{ id: "a", name: "Ava (Premium)", language: "en-US", quality: "premium" }]);
    expect(await port.listVoices()).toHaveLength(1);
    await port.speak({ utterance: "n1", text: "Hi.", voiceId: "a", rate: 1.2 });
    await port.stop(["n1"]);
    await port.stop();
    await port.pause();
    await port.resume();
    expect(invoke.mock.calls).toEqual([
      ["speech_list_voices"],
      ["speech_speak", { utterance: "n1", text: "Hi.", voiceId: "a", rate: 1.2 }],
      ["speech_stop", { utterances: ["n1"] }],
      ["speech_stop", { utterances: null }],
      ["speech_pause"],
      ["speech_resume"],
    ]);
  });

  it("an engine that answers nothing is not available", async () => {
    invoke.mockResolvedValueOnce(null);
    await expect(new TauriNativeSpeech().listVoices()).rejects.toThrow(/not available/);
  });

  it("relays pair-speech events until unsubscribed", async () => {
    const port = new TauriNativeSpeech();
    const got: unknown[] = [];
    const off = port.onEvent((e) => got.push(e));
    await flush();
    listeners.get("pair-speech")!.forEach((fn) => fn({ payload: { utterance: "n1", kind: "finish" } }));
    off();
    listeners.get("pair-speech")?.forEach((fn) => fn({ payload: { utterance: "n2", kind: "finish" } }));
    expect(got).toEqual([{ utterance: "n1", kind: "finish" }]);
  });

  it("knows a Mac", () => {
    expect(isMacPlatform({ platform: "MacIntel" })).toBe(true);
    expect(isMacPlatform({ platform: "", userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)" })).toBe(true);
    expect(isMacPlatform({ platform: "Win32", userAgent: "Windows" })).toBe(false);
    expect(isMacPlatform(undefined)).toBe(false);
  });
});
