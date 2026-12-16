import { describe, expect, it } from "vitest";
import { PauseGate } from "../pacing";
import { MAX_RATE, MIN_RATE, WebSpeaker, clampRate, filterEnglishVoices, type SynthLike, type UtteranceLike } from "../speech";
import { ManualClock, flush } from "./fake-clock";

type Voice = { name: string; lang: string };

/** speechSynthesis double: utterances finish when the test says so; cancel fires `error`. */
class FakeSynth implements SynthLike {
  queue: UtteranceLike[] = [];
  spoken: Array<{ text: string; rate: number; voice: string | null }> = [];
  paused = false;
  cancels = 0;
  voices: Voice[] = [];
  private listeners: Array<() => void> = [];
  getVoices() {
    return this.voices as unknown as SpeechSynthesisVoice[];
  }
  speak(u: UtteranceLike) {
    this.queue.push(u);
    this.spoken.push({ text: u.text, rate: u.rate, voice: (u.voice as Voice | null)?.name ?? null });
  }
  cancel() {
    this.cancels++;
    const q = this.queue;
    this.queue = [];
    for (const u of q) u.onerror?.({ error: "canceled" } as SpeechSynthesisErrorEvent);
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
  addEventListener(_: string, fn: () => void) {
    this.listeners.push(fn);
  }
  removeEventListener() {}
  fireVoicesChanged() {
    for (const fn of this.listeners) fn();
  }
  finishCurrent() {
    const u = this.queue.shift();
    u?.onend?.({} as SpeechSynthesisEvent);
  }
}

function setup() {
  const synth = new FakeSynth();
  const clock = new ManualClock();
  const gate = new PauseGate();
  const captions: Array<string | null> = [];
  const speaker = new WebSpeaker({
    synth,
    makeUtterance: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }),
    clock,
    gate,
    onCaption: (c) => captions.push(c),
  });
  return { synth, clock, gate, captions, speaker };
}

describe("filterEnglishVoices", () => {
  it("keeps English voices and drops novelty ones", () => {
    const voices = [
      { name: "Samantha", lang: "en-US" },
      { name: "Daniel", lang: "en-GB" },
      { name: "Zarvox", lang: "en-US" },
      { name: "Bells", lang: "en-US" },
      { name: "Bad News", lang: "en-US" },
      { name: "Amélie", lang: "fr-CA" },
    ] as SpeechSynthesisVoice[];
    expect(filterEnglishVoices(voices).map((v) => v.name)).toEqual(["Samantha", "Daniel"]);
  });
});

describe("clampRate", () => {
  it("keeps the rate within 0.7–1.6", () => {
    expect(MIN_RATE).toBe(0.7);
    expect(MAX_RATE).toBe(1.6);
    expect(clampRate(0.1)).toBe(0.7);
    expect(clampRate(3)).toBe(1.6);
    expect(clampRate(1.2)).toBe(1.2);
    expect(clampRate(Number.NaN)).toBe(1);
  });
});

describe("WebSpeaker", () => {
  it("loads voices after voiceschanged when the first list is empty", async () => {
    const t = setup();
    const p = t.speaker.loadVoices(5000);
    t.synth.voices = [{ name: "Samantha", lang: "en-US" }, { name: "Zarvox", lang: "en-US" }];
    t.synth.fireVoicesChanged();
    expect((await p).map((v) => v.name)).toEqual(["Samantha"]);
  });

  it("gives up waiting for voices after the timeout", async () => {
    const t = setup();
    const p = t.speaker.loadVoices(1000);
    await t.clock.advance(1000);
    expect(await p).toEqual([]);
  });

  it("speaks sentence by sentence with captions, waiting for each end", async () => {
    const t = setup();
    t.speaker.setRate(1.3);
    let done = false;
    void t.speaker.speak("First one. Second one!", new AbortController().signal).then(() => (done = true));
    await flush();
    expect(t.synth.spoken.map((s) => s.text)).toEqual(["First one."]);
    expect(t.synth.spoken[0]!.rate).toBe(1.3);
    expect(t.captions.slice(-1)[0]).toBe("First one.");
    t.synth.finishCurrent();
    await flush();
    expect(t.synth.spoken.map((s) => s.text)).toEqual(["First one.", "Second one!"]);
    expect(t.captions.slice(-1)[0]).toBe("Second one!");
    expect(done).toBe(false);
    t.synth.finishCurrent();
    await flush();
    expect(done).toBe(true);
    expect(t.captions.slice(-1)[0]).toBeNull();
  });

  it("uses the chosen voice", async () => {
    const t = setup();
    t.synth.voices = [{ name: "Samantha", lang: "en-US" }, { name: "Daniel", lang: "en-GB" }];
    await t.speaker.loadVoices();
    t.speaker.setVoice("Daniel");
    void t.speaker.speak("Hi there.", new AbortController().signal);
    await flush();
    expect(t.synth.spoken[0]!.voice).toBe("Daniel");
  });

  it("aborting cancels speech and settles even though cancel fires error, not end", async () => {
    const t = setup();
    const ac = new AbortController();
    let done = false;
    void t.speaker.speak("One. Two. Three.", ac.signal).then(() => (done = true));
    await flush();
    ac.abort();
    await flush();
    expect(done).toBe(true);
    expect(t.synth.cancels).toBeGreaterThan(0);
    expect(t.synth.spoken).toHaveLength(1);
    expect(t.captions.slice(-1)[0]).toBeNull();
  });

  it("muted: speaks nothing and waits a reading-time delay instead", async () => {
    const t = setup();
    t.speaker.setMuted(true);
    let done = false;
    void t.speaker.speak("one two three four", new AbortController().signal).then(() => (done = true));
    await t.clock.advance(1000);
    expect(done).toBe(false);
    await t.clock.advance(300);
    await flush();
    expect(done).toBe(true);
    expect(t.synth.spoken).toEqual([]);
  });

  it("muting mid-speech cancels the current sentence and reads the rest silently", async () => {
    const t = setup();
    let done = false;
    void t.speaker.speak("First one. Second one.", new AbortController().signal).then(() => (done = true));
    await flush();
    t.speaker.setMuted(true);
    await t.clock.advance(1000);
    await flush();
    expect(done).toBe(true);
    expect(t.synth.spoken.map((s) => s.text)).toEqual(["First one."]);
  });

  it("pause parks the sentence and resume replays it from its start, then goes on", async () => {
    const t = setup();
    let done = false;
    void t.speaker.speak("First one. Second one.", new AbortController().signal).then(() => (done = true));
    await flush();
    t.gate.pause();
    t.speaker.pause();
    expect(t.synth.cancels).toBe(1);
    expect(t.synth.queue).toEqual([]);
    await flush();
    expect(done).toBe(false);
    t.gate.resume();
    t.speaker.resume();
    await flush();
    expect(t.synth.spoken.map((u) => u.text)).toEqual(["First one.", "First one."]);
    t.synth.finishCurrent();
    await flush();
    expect(t.synth.spoken.map((u) => u.text)).toEqual(["First one.", "First one.", "Second one."]);
  });

  it("a sentence whose end never fires is given up after a watchdog delay", async () => {
    const t = setup();
    let done = false;
    void t.speaker.speak("Stuck sentence.", new AbortController().signal).then(() => (done = true));
    await t.clock.advance(10_000);
    await flush();
    expect(done).toBe(true);
  });

  it("without speechSynthesis it falls back to the reading delay", async () => {
    const speaker = new WebSpeaker({ synth: null, makeUtterance: null, clock: new ManualClock(), gate: new PauseGate(), onCaption: () => {} });
    expect(speaker.supported).toBe(false);
    expect(await speaker.loadVoices()).toEqual([]);
    const clock = new ManualClock();
    const s2 = new WebSpeaker({ synth: null, makeUtterance: null, clock, gate: new PauseGate(), onCaption: () => {} });
    let done = false;
    void s2.speak("Hello.", new AbortController().signal).then(() => (done = true));
    await clock.advance(500);
    await flush();
    expect(done).toBe(true);
  });
});

describe("browser speech and mute", () => {
  it("finds the browser's speechSynthesis, or reports none", async () => {
    const { browserSpeechDeps } = await import("../speech");
    expect(browserSpeechDeps()).toEqual({ synth: null, makeUtterance: null });
    const w = window as unknown as Record<string, unknown>;
    Object.defineProperty(window, "speechSynthesis", { value: new FakeSynth(), configurable: true });
    w.SpeechSynthesisUtterance = class {
      rate = 1;
      voice = null;
      lang = "en-US";
      constructor(public text: string) {}
    };
    const deps = browserSpeechDeps();
    expect(deps.synth).not.toBeNull();
    expect(deps.makeUtterance!("hi").text).toBe("hi");
    delete w.speechSynthesis;
    delete w.SpeechSynthesisUtterance;
  });

  it("unmuting does not cancel, and an aborted signal while paused ends the speech", async () => {
    const t = setup();
    t.speaker.setMuted(false);
    expect(t.synth.cancels).toBe(0);
    expect(t.speaker.isMuted).toBe(false);
    t.gate.pause();
    const ac = new AbortController();
    const p = t.speaker.speak("First one. Second one.", ac.signal);
    ac.abort();
    await p;
    expect(t.synth.spoken).toEqual([]);
    t.speaker.cancel();
    expect(t.captions.slice(-1)[0]).toBeNull();
  });
});

describe("SharedSpeech: one voice, owned per tile (f10)", () => {
  async function shared() {
    const { SharedSpeech } = await import("../speech");
    const real = new FakeSynth();
    const s = new SharedSpeech(real);
    return { real, a: s.channel("a"), b: s.channel("b") };
  }
  const utt = (text: string) => {
    const log: string[] = [];
    const u: UtteranceLike = { text, rate: 1, voice: null, lang: "en-US", onend: () => log.push("end"), onerror: (e) => log.push(`error:${e.error}`) };
    return { u, log };
  };

  it("plays one tile's sentence at a time, in order", async () => {
    const { real, a, b } = await shared();
    const x = utt("from a");
    const y = utt("from b");
    a.speak(x.u);
    b.speak(y.u);
    expect(real.queue.map((u) => u.text)).toEqual(["from a"]);
    real.finishCurrent();
    expect(x.log).toEqual(["end"]);
    expect(real.queue.map((u) => u.text)).toEqual(["from b"]);
  });

  it("one tile's cancel, pause and resume never touch another tile's speech", async () => {
    const { real, a, b } = await shared();
    const x = utt("from a");
    const y = utt("from b");
    const z = utt("b again");
    a.speak(x.u);
    b.speak(y.u);
    b.speak(z.u);
    b.pause();
    expect(real.paused).toBe(false);
    b.cancel();
    expect(real.cancels).toBe(0);
    expect(y.log).toEqual(["error:canceled"]);
    expect(z.log).toEqual(["error:canceled"]);
    expect(x.log).toEqual([]);
    a.pause();
    expect(x.log).toEqual([]);
    a.resume();
    expect(real.queue.map((u) => u.text)).toEqual(["from a"]);
    a.cancel();
    expect(x.log).toEqual(["error:canceled"]);
    expect(real.getVoices()).toEqual(a.getVoices());
  });

  it("a paused tile's queued sentence waits while another tile speaks", async () => {
    const { real, a, b } = await shared();
    const x = utt("from a");
    const y = utt("from b");
    const w = utt("a later");
    b.speak(y.u);
    a.speak(x.u);
    a.pause();
    a.speak(w.u);
    real.finishCurrent();
    expect(real.queue).toEqual([]);
    a.resume();
    expect(real.queue.map((u) => u.text)).toEqual(["from a"]);
  });

  it("muting one tile's speaker leaves the other speaking", async () => {
    const { SharedSpeech } = await import("../speech");
    const real = new FakeSynth();
    const s = new SharedSpeech(real);
    const mk = (tile: string) =>
      new WebSpeaker({ synth: s.channel(tile), makeUtterance: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }), clock: new ManualClock(), gate: new PauseGate(), onCaption: () => {} });
    const one = mk("one");
    const two = mk("two");
    let done = false;
    void one.speak("Speaking for one.", new AbortController().signal).then(() => (done = true));
    await flush();
    two.setMuted(true);
    await flush();
    expect(done).toBe(false);
    expect(real.cancels).toBe(0);
  });

  it("the browser's voice is one coordinator for every tile", async () => {
    const { browserSpeechDeps } = await import("../speech");
    Object.defineProperty(window, "speechSynthesis", { value: new FakeSynth(), configurable: true });
    (window as unknown as Record<string, unknown>).SpeechSynthesisUtterance = class {
      rate = 1;
      voice = null;
      lang = "en-US";
      constructor(public text: string) {}
    };
    const real = window.speechSynthesis as unknown as FakeSynth;
    const a = browserSpeechDeps("a").synth!;
    const b = browserSpeechDeps("b").synth!;
    a.speak({ text: "a", rate: 1, voice: null, lang: "en-US" });
    b.speak({ text: "b", rate: 1, voice: null, lang: "en-US" });
    expect(real.queue.map((u) => u.text)).toEqual(["a"]);
    delete (window as unknown as Record<string, unknown>).speechSynthesis;
    delete (window as unknown as Record<string, unknown>).SpeechSynthesisUtterance;
  });
});

describe("SharedSpeech playback slots (round 2 f9)", () => {
  it("a paused owner releases the slot: the next tile speaks, and the parked sentence replays on resume", async () => {
    const { SharedSpeech } = await import("../speech");
    const real = new FakeSynth();
    const s = new SharedSpeech(real);
    const a = s.channel("a");
    const b = s.channel("b");
    const played: string[] = [];
    const mk = (text: string) => ({ text, rate: 1, voice: null, lang: "en-US", onplay: () => void played.push(text), onend: () => played.push(`end:${text}`) }) as UtteranceLike;
    a.speak(mk("a one"));
    b.speak(mk("b one"));
    a.pause();
    expect(real.queue.map((u) => u.text)).toEqual(["b one"]);
    a.resume();
    expect(real.queue.map((u) => u.text)).toEqual(["b one"]);
    real.finishCurrent();
    expect(real.queue.map((u) => u.text)).toEqual(["a one"]);
    real.finishCurrent();
    expect(played).toEqual(["a one", "b one", "end:b one", "a one", "end:a one"]);
  });

  it("a queued tile's watchdog and caption only start when its sentence plays", async () => {
    const { SharedSpeech } = await import("../speech");
    const real = new FakeSynth();
    const s = new SharedSpeech(real);
    const clock = new ManualClock();
    const captions: Array<string | null> = [];
    const mk = (tile: string, onCaption: (c: string | null) => void) =>
      new WebSpeaker({ synth: s.channel(tile), makeUtterance: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }), clock, gate: new PauseGate(), onCaption });
    const one = mk("one", () => {});
    const two = mk("two", (c) => captions.push(c));
    void one.speak("A long first sentence.", new AbortController().signal);
    let done = false;
    void two.speak("Second tile speaking.", new AbortController().signal).then(() => (done = true));
    await flush();
    expect(captions.filter((c) => c !== null)).toEqual([]);
    // Longer than the second tile's watchdog (5.2 s), shorter than the first's (5.6 s).
    await clock.advance(5400);
    await flush();
    expect(done).toBe(false);
    real.finishCurrent();
    await flush();
    expect(real.queue.map((u) => u.text)).toEqual(["Second tile speaking."]);
    expect(captions.slice(-1)[0]).toBe("Second tile speaking.");
    real.finishCurrent();
    await flush();
    expect(done).toBe(true);
  });
});

describe("SharedSpeech cancel and watchdogs (round 3 f8)", () => {
  /** A browser whose cancel never fires the utterance's error. */
  class WedgedSynth extends FakeSynth {
    cancel() {
      this.cancels++;
    }
  }

  it("a cancel releases the slot without waiting on the browser, so other tiles still speak", async () => {
    const { SharedSpeech } = await import("../speech");
    const real = new WedgedSynth();
    const s = new SharedSpeech(real);
    const clock = new ManualClock();
    const mk = (tile: string) =>
      new WebSpeaker({ synth: s.channel(tile), makeUtterance: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }), clock, gate: new PauseGate(), onCaption: () => {} });
    const one = mk("one");
    const two = mk("two");
    let oneDone = false;
    void one.speak("Never ends.", new AbortController().signal).then(() => (oneDone = true));
    let twoDone = false;
    void two.speak("Then me.", new AbortController().signal).then(() => (twoDone = true));
    await flush();
    // The first sentence's watchdog gives up on it; the browser never confirms.
    await clock.advance(6000);
    await flush();
    expect(oneDone).toBe(true);
    expect(real.queue.map((u) => u.text).slice(-1)).toEqual(["Then me."]);
    real.queue.slice(-1)[0]!.onend?.({} as SpeechSynthesisEvent);
    await flush();
    expect(twoDone).toBe(true);
  });

  it("a channel cancel of the playing sentence settles it at once and plays the next tile", async () => {
    const { SharedSpeech } = await import("../speech");
    const real = new WedgedSynth();
    const s = new SharedSpeech(real);
    const a = s.channel("a");
    const b = s.channel("b");
    const log: string[] = [];
    a.speak({ text: "a", rate: 1, voice: null, lang: "en-US", onerror: (e) => log.push(`a:${e.error}`) });
    b.speak({ text: "b", rate: 1, voice: null, lang: "en-US", onplay: () => void log.push("b:play") });
    a.cancel();
    expect(log).toEqual(["a:canceled", "b:play"]);
  });

  it("a parked sentence's watchdog stops on park and restarts only when its replay plays", async () => {
    const { SharedSpeech } = await import("../speech");
    const real = new FakeSynth();
    const s = new SharedSpeech(real);
    const clock = new ManualClock();
    const gate = new PauseGate();
    const one = new WebSpeaker({ synth: s.channel("one"), makeUtterance: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }), clock, gate, onCaption: () => {} });
    const two = new WebSpeaker({ synth: s.channel("two"), makeUtterance: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }), clock, gate: new PauseGate(), onCaption: () => {} });
    let done = false;
    void one.speak("A short first one.", new AbortController().signal).then(() => (done = true));
    await flush();
    await clock.advance(3000);
    gate.pause();
    one.pause();
    void two.speak(`${"word ".repeat(60)}end.`, new AbortController().signal);
    await flush();
    gate.resume();
    one.resume();
    // The replay waits behind the other tile, longer than the first watchdog's remainder.
    await clock.advance(5000);
    await flush();
    expect(done).toBe(false);
    real.finishCurrent();
    await flush();
    expect(real.queue.map((u) => u.text)).toEqual(["A short first one."]);
    // A fresh watchdog for the replay: not expired yet.
    await clock.advance(3000);
    await flush();
    expect(done).toBe(false);
    real.finishCurrent();
    await flush();
    expect(done).toBe(true);
  });
});

describe("WebSpeaker and the player's speed (ADR 054)", () => {
  it("speaks only at exactly 1×, at the voice's own rate", async () => {
    const t = setup();
    t.speaker.setRate(1.2);
    t.speaker.setPlaybackSpeed(1);
    void t.speaker.speak("One.", new AbortController().signal);
    await flush();
    expect(t.synth.spoken[0]!.rate).toBe(1.2);
    expect(MIN_RATE).toBe(0.7);
  });

  it("at any other speed (slower too) it is silent, reading each sentence in a scaled delay", async () => {
    for (const [speed, ms] of [
      [2, 750],
      [1.25, 1200],
      [0.5, 3000],
    ] as const) {
      const t = setup();
      t.speaker.setPlaybackSpeed(speed);
      let done = false;
      // Five words: 1.5 s of reading at 1×.
      void t.speaker.speak("A short sentence to read.", new AbortController().signal).then(() => (done = true));
      await t.clock.advance(ms - 150);
      expect(t.synth.spoken).toEqual([]);
      expect(done).toBe(false);
      await t.clock.advance(300);
      expect(done).toBe(true);
    }
  });

  it("picks a voice by its id, Premium voices listed first", async () => {
    const t = setup();
    t.synth.voices = [
      { name: "Samantha", lang: "en-US", voiceURI: "s" },
      { name: "Ava (Premium)", lang: "en-US", voiceURI: "com.apple.voice.premium.en-US.Ava" },
    ] as unknown as Voice[];
    expect((await t.speaker.loadVoices()).map((v) => v.name)).toEqual(["Ava (Premium)", "Samantha"]);
    t.speaker.setVoice("com.apple.voice.premium.en-US.Ava");
    void t.speaker.speak("Hi.", new AbortController().signal);
    await flush();
    expect(t.synth.spoken[0]!.voice).toBe("Ava (Premium)");
  });
});

describe("leaving 1× silences what is already playing, queued or parked (review #6; voice only at 1×)", () => {
  async function two() {
    const { SharedSpeech } = await import("../speech");
    const real = new FakeSynth();
    const shared = new SharedSpeech(real);
    const clock = new ManualClock();
    const mk = (tile: string, gate = new PauseGate()) =>
      new WebSpeaker({ synth: shared.channel(tile), makeUtterance: (text) => ({ text, rate: 1, voice: null, lang: "en-US" }), clock, gate, onCaption: () => {} });
    return { real, clock, mk };
  }

  it("a sentence playing when the speed leaves 1× (even for 1.25×) stops, and its time is kept silently", async () => {
    const { real, clock, mk } = await two();
    const s = mk("a");
    let done = false;
    // Five words: 1.5 s of reading, 1.2 s at 1.25×.
    void s.speak("A short sentence to read.", new AbortController().signal).then(() => (done = true));
    await flush();
    expect(real.spoken.map((x) => x.text)).toEqual(["A short sentence to read."]);
    s.setPlaybackSpeed(1.25);
    await flush();
    expect(real.cancels).toBeGreaterThan(0);
    expect(done).toBe(false);
    await clock.advance(1300);
    expect(done).toBe(true);
    expect(real.spoken).toHaveLength(1);
  });

  it("a sentence queued behind another tile never plays after the crossing", async () => {
    const { real, clock, mk } = await two();
    const a = mk("a");
    const b = mk("b");
    void a.speak("Tile a speaks.", new AbortController().signal);
    await flush();
    void b.speak("Tile b waits.", new AbortController().signal);
    await flush();
    b.setPlaybackSpeed(0.75);
    await flush();
    real.finishCurrent();
    await flush();
    await clock.advance(2000);
    expect(real.spoken.map((x) => x.text)).toEqual(["Tile a speaks."]);
  });

  it("a parked sentence does not replay aloud if the speed crossed while it was parked", async () => {
    const { real, clock, mk } = await two();
    const gate = new PauseGate();
    const a = mk("a", gate);
    void a.speak("Parked sentence here.", new AbortController().signal);
    await flush();
    a.pause();
    await flush();
    a.setPlaybackSpeed(4);
    a.resume();
    await flush();
    await clock.advance(2000);
    expect(real.spoken.map((x) => x.text)).toEqual(["Parked sentence here."]);
  });
});

describe("the chosen voice on every channel (user-reported: wrong voice after rewind)", () => {
  it("a speaker that never listed the voices itself (the replay channel) still speaks in the chosen one, by id or name", async () => {
    const t = setup();
    t.synth.voices = [
      { name: "Samantha", lang: "en-US", voiceURI: "id.samantha" },
      { name: "Daniel", lang: "en-GB", voiceURI: "id.daniel" },
    ] as unknown as Voice[];
    t.speaker.setVoice("id.daniel");
    void t.speaker.speak("Replayed.", new AbortController().signal);
    await flush();
    expect(t.synth.spoken[0]).toMatchObject({ text: "Replayed.", voice: "Daniel" });
    t.synth.finishCurrent();
    t.speaker.setVoice("Samantha");
    void t.speaker.speak("Again.", new AbortController().signal);
    await flush();
    expect(t.synth.spoken[1]).toMatchObject({ voice: "Samantha" });
  });
});
