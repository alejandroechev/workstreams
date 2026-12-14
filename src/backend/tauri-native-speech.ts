/**
 * The native voice's port (ADR 054): the Rust engine's speech_* commands and
 * its `pair-speech` events. In the dev and E2E harness the same commands are
 * answered by `window.__WS_INVOKE_HANDLERS__`.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { NativeSpeechEvent, NativeSpeechPort, NativeVoice } from "../domain/pair-pilot/native-speech";

export const SPEECH_EVENT = "pair-speech";

export class TauriNativeSpeech implements NativeSpeechPort {
  async listVoices(): Promise<NativeVoice[]> {
    const voices = await invoke<NativeVoice[] | null>("speech_list_voices");
    if (!Array.isArray(voices)) throw new Error("The native voice is not available.");
    return voices;
  }

  async speak(req: { utterance: string; text: string; voiceId: string | null; rate: number }): Promise<void> {
    await invoke("speech_speak", { utterance: req.utterance, text: req.text, voiceId: req.voiceId, rate: req.rate });
  }

  async stop(utterances?: string[]): Promise<void> {
    await invoke("speech_stop", { utterances: utterances ?? null });
  }

  async pause(): Promise<void> {
    await invoke("speech_pause");
  }

  async resume(): Promise<void> {
    await invoke("speech_resume");
  }

  onEvent(cb: (e: NativeSpeechEvent) => void): () => void {
    let off: UnlistenFn | null = null;
    let cancelled = false;
    void listen<NativeSpeechEvent>(SPEECH_EVENT, (e) => {
      if (!cancelled) cb(e.payload);
    }).then((fn) => {
      if (cancelled) fn();
      else off = fn;
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }
}

/** The native voice runs on macOS only (ADR 054); elsewhere the WebView's voice speaks. */
export function isMacPlatform(nav: { platform?: string; userAgent?: string } | undefined = typeof navigator === "undefined" ? undefined : navigator): boolean {
  return /Mac/i.test(nav?.platform ?? "") || /Mac OS X/i.test(nav?.userAgent ?? "");
}
