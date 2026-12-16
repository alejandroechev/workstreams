import { describe, expect, it } from "vitest";
import { NativeSynth, nativeSpeechDeps, sortVoices, voiceQuality, type NativeSpeechEvent, type NativeSpeechPort, type NativeVoice } from "../native-speech";
import type { SynthLike, UtteranceLike } from "../speech";
import { WebSpeaker } from "../speech";
import { PauseGate } from "../pacing";
import { ManualClock, flush } from "./fake-clock";

const VOICES: NativeVoice[] = [
  { id: "com.apple.voice.premium.en-US.Ava", name: "Ava (Premium)", language: "en-US", quality: "premium" },
  { id: "com.apple.voice.compact.en-US.Samantha", name: "Samantha", language: "en-US", quality: "default" },
];

/** The native engine, driven by the test: it records requests and emits events on demand. */
class FakePort implements NativeSpeechPort {
  spoken: Array<{ utterance: string; text: string; voiceId: string | null; rate: number }> = [];
  stops = 0;
  listeners: Array<(e: NativeSpeechEvent) => void> = [];
  voicesResult: Promise<NativeVoice[]> = Promise.resolve(VOICES);
  speakError: Error | null = null;
  listVoices() {
    return this.voicesResult;
  }
  async speak(req: { utterance: string; text: string; voiceId: string | null; rate: number }) {
    if (this.speakError) throw this.speakError;
    this.spoken.push(req);
  }
  async stop() {
    this.stops++;
  }
  async pause() {}
  async resume() {}
  onEvent(cb: (e: NativeSpeechEvent) => void) {
    this.listeners.push(cb);
    return () => (this.listeners = this.listeners.filter((l) => l !== cb));
  }
  emit(e: NativeSpeechEvent) {
    for (const l of this.listeners) l(e);
  }
}

function utterance(text: string): UtteranceLike & { ended: number; errors: string[] } {
  const u = {
    text,
    rate: 1,
    voice: null as SpeechSynthesisVoice | null,
    lang: "en-US",
    ended: 0,
    errors: [] as string[],
    onend: null as UtteranceLike["onend"],
    onerror: null as UtteranceLike["onerror"],
  };
  u.onend = () => u.ended++;
  u.onerror = (e) => u.errors.push(e.error);
  return u;
}

describe("voice quality and order (ADR 054)", () => {
  it("reads the quality from the voice's name", () => {
    expect(voiceQuality("Ava (Premium)")).toBe("premium");
    expect(voiceQuality("Zoe (Enhanced)")).toBe("enhanced");
    expect(voiceQuality("Samantha")).toBe("default");
  });

  it("sorts Premium, then Enhanced, then the rest, keeping the system's order within each", () => {
    expect(sortVoices([{ name: "Samantha" }, { name: "Zoe (Enhanced)" }, { name: "Jamie (Premium)" }, { name: "Ava (Premium)" }, { name: "Albert" }]).map((v) => v.name)).toEqual([
      "Jamie (Premium)",
      "Ava (Premium)",
      "Zoe (Enhanced)",
      "Samantha",
      "Albert",
    ]);
  });
});

describe("NativeSynth", () => {
  it("lists the native voices as speech voices, announcing them when loaded", async () => {
    const port = new FakePort();
    const synth = new NativeSynth(port);
    let changed = 0;
    synth.addEventListener("voiceschanged", () => changed++);
    expect(synth.getVoices()).toEqual([]);
    await flush();
    expect(changed).toBe(1);
    expect(synth.getVoices().map((v) => [v.name, v.lang, v.voiceURI])).toEqual([
      ["Ava (Premium)", "en-US", "com.apple.voice.premium.en-US.Ava"],
      ["Samantha", "en-US", "com.apple.voice.compact.en-US.Samantha"],
    ]);
  });

  it("speaks an utterance natively and ends it on the engine's finish", async () => {
    const port = new FakePort();
    const synth = new NativeSynth(port);
    await flush();
    const u = utterance("Hello there.");
    u.voice = synth.getVoices()[0]!;
    u.rate = 1.2;
    synth.speak(u);
    await flush();
    expect(port.spoken).toEqual([{ utterance: port.spoken[0]!.utterance, text: "Hello there.", voiceId: "com.apple.voice.premium.en-US.Ava", rate: 1.2 }]);
    port.emit({ utterance: port.spoken[0]!.utterance, kind: "start" });
    expect(u.ended).toBe(0);
    port.emit({ utterance: port.spoken[0]!.utterance, kind: "finish" });
    expect(u.ended).toBe(1);
    // A late duplicate is ignored.
    port.emit({ utterance: port.spoken[0]!.utterance, kind: "finish" });
    expect(u.ended).toBe(1);
  });

  it("cancel stops the engine and settles what it was saying as cancelled, at once", async () => {
    const port = new FakePort();
    const synth = new NativeSynth(port);
    const u = utterance("One.");
    synth.speak(u);
    await flush();
    synth.cancel();
    expect(u.errors).toEqual(["canceled"]);
    await flush();
    expect(port.stops).toBe(1);
    port.emit({ utterance: port.spoken[0]!.utterance, kind: "cancel" });
    expect(u.errors).toEqual(["canceled"]);
  });

  it("falls back to the WebView's voice when the native engine fails", async () => {
    const port = new FakePort();
    port.voicesResult = Promise.reject(new Error("only on macOS"));
    const webSpoken: string[] = [];
    const web: SynthLike = {
      getVoices: () => [{ name: "Samantha", lang: "en-US", voiceURI: "Samantha", default: true, localService: true } as SpeechSynthesisVoice],
      speak: (u) => {
        webSpoken.push(u.text);
        queueMicrotask(() => u.onend?.({} as SpeechSynthesisEvent));
      },
      cancel: () => {},
      pause: () => {},
      resume: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const synth = new NativeSynth(port, { synth: web, make: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }) });
    await flush();
    expect(synth.usingFallback).toBe(true);
    expect(synth.getVoices().map((v) => v.name)).toEqual(["Samantha"]);
    const u = utterance("Hi.");
    synth.speak(u);
    await flush();
    expect(webSpoken).toEqual(["Hi."]);
    expect(u.ended).toBe(1);
  });

  it("a failed native speak replays the sentence through the fallback", async () => {
    const port = new FakePort();
    port.speakError = new Error("engine gone");
    const webSpoken: string[] = [];
    const web = { getVoices: () => [], speak: (u: UtteranceLike) => webSpoken.push(u.text), cancel() {}, pause() {}, resume() {}, addEventListener() {}, removeEventListener() {} };
    const synth = new NativeSynth(port, { synth: web, make: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }) });
    synth.speak(utterance("Again."));
    await flush();
    expect(webSpoken).toEqual(["Again."]);
    expect(synth.usingFallback).toBe(true);
  });
});

describe("native speech through the tile's coordinator", () => {
  it("a WebSpeaker over the native channel speaks each sentence and waits for its end, with the chosen voice id", async () => {
    const port = new FakePort();
    const clock = new ManualClock();
    const speaker = new WebSpeaker({ ...nativeSpeechDeps("t1", port), clock, gate: new PauseGate(), onCaption: () => {} });
    const voices = await speaker.loadVoices();
    expect(voices.map((v) => v.name)).toEqual(["Ava (Premium)", "Samantha"]);
    speaker.setVoice("com.apple.voice.premium.en-US.Ava");
    let done = false;
    void speaker.speak("First. Second.", new AbortController().signal).then(() => (done = true));
    await flush();
    expect(port.spoken.map((s) => [s.text, s.voiceId])).toEqual([["First.", "com.apple.voice.premium.en-US.Ava"]]);
    port.emit({ utterance: port.spoken[0]!.utterance, kind: "finish" });
    await flush();
    expect(port.spoken.map((s) => s.text)).toEqual(["First.", "Second."]);
    port.emit({ utterance: port.spoken[1]!.utterance, kind: "finish" });
    await flush();
    expect(done).toBe(true);
  });
});

describe("NativeSynth controls and fallback", () => {
  function webDouble() {
    const calls: string[] = [];
    const listeners: Array<() => void> = [];
    const web: SynthLike = {
      getVoices: () => [{ name: "Ava (Premium)", lang: "en-US", voiceURI: "ava-web", default: false, localService: true } as SpeechSynthesisVoice],
      speak: (u) => calls.push(`speak:${u.text}:${u.voice?.name ?? "-"}:${u.lang}`),
      cancel: () => calls.push("cancel"),
      pause: () => calls.push("pause"),
      resume: () => calls.push("resume"),
      addEventListener: (_t, fn) => listeners.push(fn),
      removeEventListener: (_t, fn) => void listeners.splice(listeners.indexOf(fn), 1),
    };
    return { web, calls, listeners };
  }

  it("pauses and resumes the native engine, and forwards voice listeners to the fallback too", async () => {
    const port = new FakePort();
    const calls: string[] = [];
    port.pause = async () => void calls.push("pause");
    port.resume = async () => void calls.push("resume");
    const { web, listeners } = webDouble();
    const synth = new NativeSynth(port, { synth: web, make: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }) });
    synth.pause();
    synth.resume();
    await flush();
    expect(calls).toEqual(["pause", "resume"]);
    const fn = () => {};
    synth.addEventListener("voiceschanged", fn);
    expect(listeners).toHaveLength(1);
    synth.removeEventListener("voiceschanged", fn);
    expect(listeners).toHaveLength(0);
  });

  it("in fallback, cancel, pause and resume go to the WebView's voice, which gets the matching voice", async () => {
    const port = new FakePort();
    port.voicesResult = Promise.reject(new Error("no"));
    const { web, calls } = webDouble();
    const synth = new NativeSynth(port, { synth: web, make: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }) });
    await flush();
    const u = utterance("Hi.");
    u.voice = { name: "Ava (Premium)", voiceURI: "com.apple.voice.premium.en-US.Ava" } as SpeechSynthesisVoice;
    synth.speak(u);
    synth.cancel();
    synth.pause();
    synth.resume();
    expect(calls).toEqual(["speak:Hi.:Ava (Premium):en-US", "cancel", "pause", "resume"]);
    expect(port.stops).toBe(0);
  });

  it("without any fallback a failed engine errors the sentence, so the speaker moves on", async () => {
    const port = new FakePort();
    port.speakError = new Error("gone");
    const synth = new NativeSynth(port);
    const u = utterance("Hi.");
    synth.speak(u);
    await flush();
    expect(u.errors).toEqual(["synthesis-unavailable"]);
  });

  it("nativeSpeechDeps falls back to the window's speechSynthesis when there is one", async () => {
    const port = new FakePort();
    port.voicesResult = Promise.reject(new Error("no"));
    const spokenByWindow: string[] = [];
    const w = window as unknown as Record<string, unknown>;
    w.speechSynthesis = { getVoices: () => [], speak: (u: UtteranceLike) => spokenByWindow.push(u.text), cancel() {}, pause() {}, resume() {}, addEventListener() {}, removeEventListener() {} };
    w.SpeechSynthesisUtterance = class {
      rate = 1;
      voice = null;
      lang = "en-US";
      constructor(public text: string) {}
    };
    try {
      const deps = nativeSpeechDeps("t9", port);
      await flush();
      deps.synth!.speak(deps.makeUtterance!("Hello."));
      expect(spokenByWindow).toEqual(["Hello."]);
    } finally {
      delete w.speechSynthesis;
      delete w.SpeechSynthesisUtterance;
    }
  });
});

describe("native commands are serialized and a stop targets its utterances (review #2)", () => {
  /** A port whose commands complete only when the test says so, logging the order they reach the engine. */
  class SlowPort extends FakePort {
    order: string[] = [];
    gates: Array<() => void> = [];
    private hold(label: string) {
      this.order.push(label);
      return new Promise<void>((r) => this.gates.push(r));
    }
    override async speak(req: { utterance: string; text: string; voiceId: string | null; rate: number }) {
      this.spoken.push(req);
      await this.hold(`speak:${req.utterance}`);
    }
    override async stop(utterances?: string[]) {
      this.stops++;
      await this.hold(`stop:${(utterances ?? ["*"]).join(",")}`);
    }
    override async pause() {
      await this.hold("pause");
    }
    async release() {
      while (this.gates.length) {
        this.gates.shift()!();
        await flush();
      }
    }
  }

  it("a cancel's stop reaches the engine before the next sentence, and stops only the cancelled one", async () => {
    const port = new SlowPort();
    const synth = new NativeSynth(port);
    await flush();
    const first = utterance("One.");
    synth.speak(first);
    await flush();
    synth.cancel();
    const second = utterance("Two.");
    synth.speak(second);
    await flush();
    // Nothing else is sent while the first command is in flight.
    expect(port.order).toEqual(["speak:n1"]);
    await port.release();
    expect(port.order).toEqual(["speak:n1", "stop:n1", "speak:n2"]);
    expect(first.errors).toEqual(["canceled"]);
  });

  it("a sentence cancelled before it was sent is never sent", async () => {
    const port = new SlowPort();
    const synth = new NativeSynth(port);
    await flush();
    synth.pause();
    const u = utterance("Never.");
    synth.speak(u);
    synth.cancel();
    await port.release();
    expect(port.order).toEqual(["pause"]);
    expect(port.spoken).toEqual([]);
    expect(u.errors).toEqual(["canceled"]);
  });

  it("a cancel with nothing in flight sends no stop", async () => {
    const port = new SlowPort();
    const synth = new NativeSynth(port);
    await flush();
    synth.cancel();
    await port.release();
    expect(port.stops).toBe(0);
  });
});

describe("the native voice after a rewind (user-reported)", () => {
  it("the replay channel speaks in the chosen voice though only the live channel listed the voices; the voice lab's choice stays its own", async () => {
    const port = new FakePort();
    const mk = (ch: string) => new WebSpeaker({ ...nativeSpeechDeps(ch, port), clock: new ManualClock(), gate: new PauseGate(), onCaption: () => {} });
    const live = mk("t9");
    const replay = mk("t9#replay");
    const lab = mk("t9#lab");
    await live.loadVoices();
    for (const s of [live, replay]) s.setVoice("com.apple.voice.premium.en-US.Ava");
    lab.setVoice("com.apple.voice.compact.en-US.Samantha");
    void lab.speak("Lab sample.", new AbortController().signal);
    await flush();
    await flush();
    port.emit({ utterance: port.spoken[0]!.utterance, kind: "finish" });
    await flush();
    void replay.speak("Replayed sentence.", new AbortController().signal);
    await flush();
    await flush();
    expect(port.spoken.map((s) => [s.text, s.voiceId])).toEqual([
      ["Lab sample.", "com.apple.voice.compact.en-US.Samantha"],
      ["Replayed sentence.", "com.apple.voice.premium.en-US.Ava"],
    ]);
  });
});
