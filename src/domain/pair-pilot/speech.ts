/**
 * The agent's voice for Pair Pilot (ADR 051): the WebView's speechSynthesis,
 * per the TTS spike. Sentence by sentence, each waited on `end` *or* `error`
 * (cancel fires `error`, not `end`); English voices without the novelty ones;
 * a clamped rate; a live caption; and mute, which waits a reading-time delay.
 */
import { gatedSleep, type Clock, type PauseGate } from "./pacing";
import { readingTimeMs, splitSentences } from "./sentences";

export const MIN_RATE = 0.7;
export const MAX_RATE = 1.6;
export const DEFAULT_RATE = 1;
/** The voice speaks only at this player speed; every other speed is subtitles only (ADR 054, amended). */
export const VOICE_SPEED = 1;

/** Whether the voice speaks at the player's `speed`. */
export function voiceAt(speed: number): boolean {
  return speed === VOICE_SPEED;
}

const NOVELTY = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Wobble|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Zarvox)$/i;

export function filterEnglishVoices(voices: readonly SpeechSynthesisVoice[]): SpeechSynthesisVoice[] {
  return voices.filter((v) => /^en/i.test(v.lang) && !NOVELTY.test(v.name));
}

export type VoiceQuality = "premium" | "enhanced" | "default";

/** A voice's quality from its name, as macOS labels it (ADR 054). */
export function voiceQuality(name: string): VoiceQuality {
  if (/\(Premium\)/i.test(name)) return "premium";
  if (/\(Enhanced\)/i.test(name)) return "enhanced";
  return "default";
}

const RANK: Record<VoiceQuality, number> = { premium: 0, enhanced: 1, default: 2 };

/** Premium first, then Enhanced, then the rest; each group in the system's own order. */
export function sortVoices<T extends { name: string }>(voices: readonly T[]): T[] {
  return [...voices].sort((a, b) => RANK[voiceQuality(a.name)] - RANK[voiceQuality(b.name)]);
}

export function clampRate(rate: number): number {
  if (!Number.isFinite(rate)) return DEFAULT_RATE;
  return Math.min(MAX_RATE, Math.max(MIN_RATE, rate));
}

/** The parts of an utterance the speaker sets and listens to. */
export interface UtteranceLike {
  text: string;
  rate: number;
  voice: SpeechSynthesisVoice | null;
  lang: string;
  onend?: ((e: SpeechSynthesisEvent) => void) | null;
  onerror?: ((e: SpeechSynthesisErrorEvent) => void) | null;
  /** Ours, not the DOM's: called when the coordinator starts playing it (again, after a park); false: do not play it. */
  onplay?: (() => void | boolean) | null;
  /** Ours: called when the coordinator parks it (its tile paused); it replays later. */
  onpark?: (() => void) | null;
}

/** The parts of `window.speechSynthesis` the speaker uses. */
export interface SynthLike {
  getVoices(): SpeechSynthesisVoice[];
  speak(u: UtteranceLike): void;
  cancel(): void;
  pause(): void;
  resume(): void;
  addEventListener(type: "voiceschanged", fn: () => void): void;
  removeEventListener(type: "voiceschanged", fn: () => void): void;
}

export interface WebSpeakerDeps {
  synth: SynthLike | null;
  makeUtterance: ((text: string) => UtteranceLike) | null;
  clock: Clock;
  gate: PauseGate;
  onCaption(sentence: string | null): void;
}

interface Owned {
  tile: string;
  u: UtteranceLike;
  onend: UtteranceLike["onend"];
  onerror: UtteranceLike["onerror"];
  onplay: UtteranceLike["onplay"];
  onpark: UtteranceLike["onpark"];
  /** Bumped on every play and park, so events of an earlier play are ignored. */
  token: number;
}

const channels = new WeakSet<SynthLike>();

/**
 * The app has one speechSynthesis, and every Pair Pilot tile shares it. The
 * coordinator gives each tile a channel that owns its own utterances: one
 * sentence plays at a time, and a tile's cancel, pause or resume only ever
 * acts on its own speech. A paused owner *parks* its sentence (it is cut and
 * replayed from its start on resume), releasing the slot for other tiles.
 */
export class SharedSpeech {
  private queue: Owned[] = [];
  private current: Owned | null = null;
  private readonly paused = new Set<string>();

  constructor(
    private readonly real: SynthLike,
    /** A fresh utterance for a replay; a played utterance is never reused. */
    private readonly clone: (u: UtteranceLike) => UtteranceLike = (u) => ({ text: u.text, rate: u.rate, voice: u.voice, lang: u.lang }),
  ) {}

  channel(tile: string): SynthLike {
    const channel: SynthLike = {
      getVoices: () => this.real.getVoices(),
      speak: (u) => this.speak(tile, u),
      cancel: () => this.cancel(tile),
      pause: () => this.pause(tile),
      resume: () => this.resume(tile),
      addEventListener: (type, fn) => this.real.addEventListener(type, fn),
      removeEventListener: (type, fn) => this.real.removeEventListener(type, fn),
    };
    channels.add(channel);
    return channel;
  }

  private speak(tile: string, u: UtteranceLike): void {
    this.queue.push({ tile, u, onend: u.onend, onerror: u.onerror, onplay: u.onplay, onpark: u.onpark, token: 0 });
    this.pump();
  }

  private pump(): void {
    if (this.current) return;
    const at = this.queue.findIndex((item) => !this.paused.has(item.tile));
    if (at === -1) return;
    const item = this.queue.splice(at, 1)[0]!;
    this.current = item;
    const token = ++item.token;
    const play = token === 1 ? item.u : this.clone(item.u);
    const finish = (then: () => void) => {
      if (item.token !== token || this.current !== item) return;
      this.current = null;
      then();
      this.pump();
    };
    play.onend = (e) => finish(() => item.onend?.(e));
    play.onerror = (e) => finish(() => item.onerror?.(e));
    // Its owner may refuse to play it now (a speed above the voice's, review #6).
    if (item.onplay?.() === false) {
      this.current = null;
      item.onerror?.({ error: "canceled" } as SpeechSynthesisErrorEvent);
      this.pump();
      return;
    }
    this.real.speak(play);
  }

  /**
   * Cancels a tile's speech. The playing sentence is settled and its slot
   * released at once: the browser's own error event (which a wedged engine
   * may never fire) is ignored, so no tile can hold the voice forever.
   */
  private cancel(tile: string): void {
    const mine = this.queue.filter((item) => item.tile === tile);
    this.queue = this.queue.filter((item) => item.tile !== tile);
    const playing = this.current?.tile === tile ? this.current : null;
    if (playing) {
      playing.token++;
      this.current = null;
      this.real.cancel();
      mine.unshift(playing);
    }
    for (const item of mine) item.onerror?.({ error: "canceled" } as SpeechSynthesisErrorEvent);
    this.pump();
  }

  private pause(tile: string): void {
    this.paused.add(tile);
    const item = this.current;
    if (item?.tile !== tile) return;
    // Park it: cut it now, replay it from its start on resume.
    item.token++;
    this.current = null;
    this.queue.unshift(item);
    this.real.cancel();
    item.onpark?.();
    this.pump();
  }

  private resume(tile: string): void {
    if (!this.paused.delete(tile)) return;
    this.pump();
  }
}

const coordinators = new WeakMap<object, SharedSpeech>();

/** The browser's speechSynthesis, shared through one coordinator, as `tile`'s channel. */
export function browserSpeechDeps(tile = "default"): Pick<WebSpeakerDeps, "synth" | "makeUtterance"> {
  const w = typeof window === "undefined" ? undefined : (window as unknown as { speechSynthesis?: SynthLike; SpeechSynthesisUtterance?: new (t: string) => UtteranceLike });
  if (!w?.speechSynthesis || !w.SpeechSynthesisUtterance) return { synth: null, makeUtterance: null };
  const real = w.speechSynthesis;
  let shared = coordinators.get(real);
  if (!shared) {
    const Make = w.SpeechSynthesisUtterance;
    shared = new SharedSpeech(real, (u) => {
      const c = new Make(u.text);
      c.rate = u.rate;
      c.voice = u.voice;
      c.lang = u.lang;
      return c;
    });
    coordinators.set(real, shared);
  }
  const Utterance = w.SpeechSynthesisUtterance;
  return { synth: shared.channel(tile), makeUtterance: (text) => new Utterance(text) };
}

export class WebSpeaker {
  private rate = DEFAULT_RATE;
  /** The player's speed (ADR 054): the voice speaks only at {@link VOICE_SPEED}; at any other speed it is silent. */
  private playSpeed = 1;
  /** Bumped when the speed leaves 1×: a sentence cut by it is read silently. */
  private silencedEpoch = 0;
  private muted = false;
  private voiceName: string | null = null;
  private voices: SpeechSynthesisVoice[] = [];
  /** Kept alive until their terminal event (a WebKit GC hazard). */
  private readonly live = new Set<UtteranceLike>();
  /** Always a coordinator channel, so playback (and its watchdog) has one slot. */
  private readonly synth: SynthLike | null;

  constructor(private readonly deps: WebSpeakerDeps) {
    this.synth = deps.synth && !channels.has(deps.synth) ? new SharedSpeech(deps.synth).channel("solo") : deps.synth;
  }

  get supported(): boolean {
    return this.synth !== null && this.deps.makeUtterance !== null;
  }

  get isMuted(): boolean {
    return this.muted;
  }

  /** English voices without the novelty ones, Premium and Enhanced first (ADR 054); waits for `voiceschanged` when empty. */
  async loadVoices(timeoutMs = 3000): Promise<SpeechSynthesisVoice[]> {
    const synth = this.synth;
    if (!synth) return [];
    let all = synth.getVoices();
    if (all.length === 0) {
      await new Promise<void>((resolve) => {
        const timeout = new AbortController();
        const done = () => {
          synth.removeEventListener("voiceschanged", done);
          timeout.abort();
          resolve();
        };
        synth.addEventListener("voiceschanged", done);
        void this.deps.clock.sleep(timeoutMs, timeout.signal).then(done);
      });
      all = synth.getVoices();
    }
    this.voices = sortVoices(filterEnglishVoices(all));
    return this.voices;
  }

  /**
   * The chosen voice for an utterance: from this speaker's list, else the
   * engine's own — a channel that never listed the voices itself (the replay
   * and lab channels) still speaks in the chosen voice, not the system's
   * default (user-reported: the wrong voice after a rewind).
   */
  private chosenVoice(): SpeechSynthesisVoice | undefined {
    const id = this.voiceName;
    if (!id) return undefined;
    const find = (list: readonly SpeechSynthesisVoice[]) => list.find((v) => v.voiceURI === id) ?? list.find((v) => v.name === id);
    return find(this.voices) ?? find(this.synth?.getVoices() ?? []);
  }

  /** A voice by its id (voiceURI) or, as v1 stored it, its name. */
  setVoice(idOrName: string | null): void {
    this.voiceName = idOrName;
  }

  /** The player's speed (ADR 054): only 1× speaks; any other speed reads silently, scaled. */
  setPlaybackSpeed(speed: number): void {
    const wasSilent = this.silentForSpeed;
    this.playSpeed = Number.isFinite(speed) && speed > 0 ? speed : 1;
    // Leaving 1×: what is playing, queued or parked stops; its time is kept silently (review #6).
    if (!wasSilent && this.silentForSpeed) {
      this.silencedEpoch++;
      this.synth?.cancel();
    }
  }

  private get silentForSpeed(): boolean {
    return !voiceAt(this.playSpeed);
  }

  setRate(rate: number): void {
    this.rate = clampRate(rate);
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) this.synth?.cancel();
  }

  pause(): void {
    this.synth?.pause();
  }

  resume(): void {
    this.synth?.resume();
  }

  /** Stops whatever is being said now. */
  cancel(): void {
    this.synth?.cancel();
    this.deps.onCaption(null);
  }

  /** Speaks `text`; resolves when it was all said, read silently, or `signal` aborted. */
  async speak(text: string, signal: AbortSignal): Promise<void> {
    const sentences = splitSentences(text);
    try {
      for (const sentence of sentences) {
        if (signal.aborted) return;
        await this.deps.gate.wait(signal);
        if (signal.aborted) return;
        if (this.muted || !this.supported || this.silentForSpeed) {
          this.deps.onCaption(null);
          await gatedSleep(this.deps.clock, this.deps.gate, readingTimeMs(sentence) / this.playSpeed, signal);
          continue;
        }
        const epoch = this.silencedEpoch;
        await this.speakSentence(sentence, signal);
        if (epoch !== this.silencedEpoch && !signal.aborted) await gatedSleep(this.deps.clock, this.deps.gate, readingTimeMs(sentence) / this.playSpeed, signal);
      }
    } finally {
      this.deps.onCaption(null);
    }
  }

  private speakSentence(sentence: string, signal: AbortSignal): Promise<void> {
    const synth = this.synth!;
    const u = this.deps.makeUtterance!(sentence);
    // Spoken only at 1×: the voice's own rate.
    u.rate = clampRate(this.rate);
    const voice = this.chosenVoice();
    if (voice) {
      u.voice = voice;
      u.lang = voice.lang;
    }
    return new Promise<void>((resolve) => {
      let settled = false;
      /** The current play's watchdog; a park stops it and a replay starts a fresh one. */
      let watchdog: AbortController | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        this.live.delete(u);
        watchdog?.abort();
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        synth.cancel();
        done();
      };
      u.onend = done;
      u.onerror = done;
      // The caption and the watchdog start when playback starts (again for a
      // replay), not while the sentence waits for another tile's voice.
      u.onplay = () => {
        if (settled) return;
        if (this.silentForSpeed) return false;
        this.deps.onCaption(sentence);
        watchdog?.abort();
        const mine = new AbortController();
        watchdog = mine;
        const words = sentence.split(/\s+/).length;
        const limit = ((words / 150) * 60_000) / u.rate + 4000;
        void gatedSleep(this.deps.clock, this.deps.gate, limit, mine.signal).then(() => {
          if (settled || mine.signal.aborted) return;
          synth.cancel();
          done();
        });
      };
      u.onpark = () => {
        watchdog?.abort();
        watchdog = null;
        this.deps.onCaption(null);
      };
      this.live.add(u);
      signal.addEventListener("abort", onAbort, { once: true });
      synth.speak(u);
    });
  }
}
