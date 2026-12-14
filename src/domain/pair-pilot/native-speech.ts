/**
 * Pair Pilot's native voice (ADR 054): macOS's AVSpeechSynthesizer behind
 * the same {@link SynthLike} the WebView's speechSynthesis offers, so the
 * tile's speech coordinator (one sentence at a time, per-tile channels,
 * parking, mute, captions, replay) works unchanged. WebKit hides the Premium
 * and Enhanced voices; the native engine lists them. When it fails, the
 * WebView's voice takes over.
 */
import { SharedSpeech, type SynthLike, type UtteranceLike, type VoiceQuality, type WebSpeakerDeps } from "./speech";

export { sortVoices, voiceQuality, type VoiceQuality } from "./speech";

/** A voice the native engine offers; `name` carries its quality ("Ava (Premium)"). */
export interface NativeVoice {
  id: string;
  name: string;
  language: string;
  quality: VoiceQuality;
}

export interface NativeSpeechEvent {
  utterance: string;
  kind: "start" | "finish" | "cancel";
}

/** The native engine: Tauri commands and the `pair-speech` event. */
export interface NativeSpeechPort {
  listVoices(): Promise<NativeVoice[]>;
  /** Queues one sentence as `utterance`; its start and its finish (or cancel) come as events. */
  speak(req: { utterance: string; text: string; voiceId: string | null; rate: number }): Promise<void>;
  /** Stops these utterances if one of them is still queued or speaking (never a newer one). */
  stop(utterances?: string[]): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  onEvent(cb: (e: NativeSpeechEvent) => void): () => void;
}

type Listener = () => void;

/** The WebView's voice, for when the native one fails. */
export interface SpeechFallback {
  synth: SynthLike;
  make(text: string): UtteranceLike;
}

/**
 * The native engine as a {@link SynthLike}. Each utterance gets an id; the
 * engine's finish ends it, its cancel errors it (as the WebView's does). A
 * cancel settles what was playing at once, without waiting on the engine.
 */
export class NativeSynth implements SynthLike {
  private voices: SpeechSynthesisVoice[] = [];
  private readonly listeners = new Set<Listener>();
  private readonly live = new Map<string, UtteranceLike>();
  /** Utterances sent to the engine that have not ended. */
  private readonly sent = new Set<string>();
  /** Every command reaches the engine in order, one at a time (review #2). */
  private chain: Promise<void> = Promise.resolve();
  private seq = 0;
  private failed = false;

  constructor(
    private readonly port: NativeSpeechPort,
    private readonly fallback: SpeechFallback | null = null,
  ) {
    port.onEvent((e) => this.onEvent(e));
    port.listVoices().then(
      (list) => {
        this.voices = list.map((v) => ({ name: v.name, lang: v.language, voiceURI: v.id, default: false, localService: true }) as SpeechSynthesisVoice);
        this.announce();
      },
      () => this.fail(),
    );
  }

  /** The native engine failed: the WebView's voice speaks from now on. */
  get usingFallback(): boolean {
    return this.failed;
  }

  private fail(): void {
    if (this.failed) return;
    this.failed = true;
    this.announce();
  }

  private announce(): void {
    for (const l of [...this.listeners]) l();
  }

  getVoices(): SpeechSynthesisVoice[] {
    return this.failed ? (this.fallback?.synth.getVoices() ?? []) : this.voices;
  }

  private enqueue(op: () => Promise<void>): void {
    this.chain = this.chain.then(op).catch(() => {});
  }

  speak(u: UtteranceLike): void {
    if (this.failed) return this.viaFallback(u);
    const id = `n${++this.seq}`;
    this.live.set(id, u);
    this.enqueue(async () => {
      // Cancelled before it was sent: it never is.
      if (!this.live.has(id)) return;
      this.sent.add(id);
      try {
        await this.port.speak({ utterance: id, text: u.text, voiceId: u.voice?.voiceURI ?? null, rate: u.rate });
      } catch {
        this.sent.delete(id);
        if (!this.live.delete(id)) return;
        this.fail();
        this.viaFallback(u);
      }
    });
  }

  private viaFallback(u: UtteranceLike): void {
    const fb = this.fallback;
    if (!fb) {
      u.onerror?.({ error: "synthesis-unavailable" } as SpeechSynthesisErrorEvent);
      return;
    }
    const w = fb.make(u.text);
    w.rate = u.rate;
    const voice = u.voice ? fb.synth.getVoices().find((v) => v.voiceURI === u.voice!.voiceURI || v.name === u.voice!.name) : undefined;
    if (voice) {
      w.voice = voice;
      w.lang = voice.lang;
    }
    w.onend = (e) => u.onend?.(e);
    w.onerror = (e) => u.onerror?.(e);
    fb.synth.speak(w);
  }

  private onEvent(e: NativeSpeechEvent): void {
    if (e.kind === "start") return;
    this.sent.delete(e.utterance);
    const u = this.live.get(e.utterance);
    if (!u) return;
    this.live.delete(e.utterance);
    if (e.kind === "finish") u.onend?.({} as SpeechSynthesisEvent);
    else u.onerror?.({ error: "canceled" } as SpeechSynthesisErrorEvent);
  }

  cancel(): void {
    if (this.failed) {
      this.fallback?.synth.cancel();
      return;
    }
    const playing = [...this.live.values()];
    const sent = [...this.live.keys()].filter((id) => this.sent.has(id));
    this.live.clear();
    // Only what was sent, and only after it was sent: a stop never reaches a newer sentence.
    if (sent.length > 0) this.enqueue(() => this.port.stop(sent));
    for (const u of playing) u.onerror?.({ error: "canceled" } as SpeechSynthesisErrorEvent);
  }

  pause(): void {
    if (this.failed) this.fallback?.synth.pause();
    else this.enqueue(() => this.port.pause());
  }

  resume(): void {
    if (this.failed) this.fallback?.synth.resume();
    else this.enqueue(() => this.port.resume());
  }

  addEventListener(_type: "voiceschanged", fn: Listener): void {
    this.listeners.add(fn);
    this.fallback?.synth.addEventListener("voiceschanged", fn);
  }

  removeEventListener(_type: "voiceschanged", fn: Listener): void {
    this.listeners.delete(fn);
    this.fallback?.synth.removeEventListener("voiceschanged", fn);
  }
}

const coordinators = new WeakMap<NativeSpeechPort, SharedSpeech>();

/** The WebView's speechSynthesis, raw (not a coordinator channel), as the native engine's fallback. */
function webFallback(): SpeechFallback | null {
  const w = typeof window === "undefined" ? undefined : (window as unknown as { speechSynthesis?: SynthLike; SpeechSynthesisUtterance?: new (t: string) => UtteranceLike });
  if (!w?.speechSynthesis || !w.SpeechSynthesisUtterance) return null;
  const Make = w.SpeechSynthesisUtterance;
  return { synth: w.speechSynthesis, make: (text) => new Make(text) };
}

/**
 * The native engine, shared through one coordinator, as `tile`'s channel
 * (the native counterpart of `browserSpeechDeps`).
 */
export function nativeSpeechDeps(tile: string, port: NativeSpeechPort): Pick<WebSpeakerDeps, "synth" | "makeUtterance"> {
  let shared = coordinators.get(port);
  if (!shared) {
    shared = new SharedSpeech(new NativeSynth(port, webFallback()));
    coordinators.set(port, shared);
  }
  return { synth: shared.channel(tile), makeUtterance: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }) };
}
